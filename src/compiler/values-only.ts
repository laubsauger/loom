import type { GraphNode } from "../domain/types/graph.ts";
import type { NodeDefinition } from "../domain/types/node-definition.ts";
import { effectiveParameterSchema, resolveStored } from "../domain/parameters/resolve.ts";
import { isParameterSlot } from "../domain/parameters/slots.ts";

/**
 * WHAT A VALUES-ONLY CHANGE OF ONE STORED PARAMETER IS, said once (T1652b), for the two
 * readers that ask it: `classifyRevision` (the app's values lane, between two revisions of
 * one store) and the compile memo's rebase (T2009b, between a held document and a recalled
 * one). Moved here from `classify-revision.ts` unchanged, but for `same`, which says when
 * two bindings are the same: the lane compares revisions by reference, the memo compares
 * documents that hold equal objects.
 */

/**
 * Whether two pieces of a document (JSON) say the same, keys in the same order, without
 * serialising them: a part that is the same object is the same, so a copy that kept its
 * fields' objects costs a walk of its keys, never a serialisation of its shader text (T2009b;
 * `JSON.stringify` was a third of a rebase on the pom-pom show). Never "the same" where the
 * two serialisations differ. Where they are the same and this says otherwise (a key holding
 * `undefined` beside an absent one, `NaN` beside `null`), it says they differ: the safe way.
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) if (!sameData(a[index], b[index])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Readonly<Record<string, unknown>>;
  const right = b as Readonly<Record<string, unknown>>;
  const keys = Object.keys(left);
  const others = Object.keys(right);
  if (keys.length !== others.length) return false;
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index] as string;
    if (others[index] !== key || !sameData(left[key], right[key])) return false;
  }
  return true;
}

/** A number, a boolean, or a tuple of numbers: the only literals a values-only revision moves. */
function isMovable(value: unknown): value is number | boolean | readonly number[] {
  if (typeof value === "number" || typeof value === "boolean") return true;
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "number");
}

function sameShape(before: number | boolean | readonly number[], after: number | boolean | readonly number[]): boolean {
  if (typeof before !== "object") return typeof before === typeof after;
  return typeof after === "object" && before.length === after.length;
}

/** Why one stored parameter's change is not a static literal moving, or null when it is one. */
export function notAMovedLiteral(before: unknown, after: unknown, same: (a: unknown, b: unknown) => boolean = (a, b) => a === b): string | null {
  let from: unknown = before;
  let to: unknown = after;
  if (isParameterSlot(before) !== isParameterSlot(after)) return "went between a bare value and a slot";
  if (isParameterSlot(before) && isParameterSlot(after)) {
    if (before.mode !== after.mode) return `changed mode (${before.mode} to ${after.mode})`;
    const bindingsBefore = before.bindings as Readonly<Record<string, unknown>>;
    const bindingsAfter = after.bindings as Readonly<Record<string, unknown>>;
    for (const kind of new Set([...Object.keys(bindingsBefore), ...Object.keys(bindingsAfter)])) {
      if (kind !== "static" && !same(bindingsBefore[kind], bindingsAfter[kind])) return `changed its ${kind} binding`;
    }
    const staticBefore = before.bindings.static;
    const staticAfter = after.bindings.static;
    if (staticBefore?.kind !== "static" || staticAfter?.kind !== "static") return "gained or lost its static binding";
    from = staticBefore.value;
    to = staticAfter.value;
  }
  if (!isMovable(from) || !isMovable(to)) return "holds something other than a number, a boolean or a tuple of numbers";
  if (!sameShape(from, to)) return "changed the shape of its value";
  return null;
}

/**
 * Whether two effective schemas are the same schema. Most definitions hand back the same
 * object for the same stored parameters; one that builds its schema per call (a point
 * kernel reflecting its `struct Params`) hands back an equal one, and that is compared
 * field by field. A FUNCTION that is not the same object is never called equal: two
 * closures cannot be proven to answer alike, and a doubt is `structure`.
 */
export function sameSchema(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || depth > 6) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Readonly<Record<string, unknown>>;
  const right = b as Readonly<Record<string, unknown>>;
  const keys = Object.keys(left);
  const others = Object.keys(right);
  if (keys.length !== others.length) return false;
  // Key ORDER is part of a schema: it is the order the inspector and the diagnostics read in.
  return keys.every((key, index) => others[index] === key && sameSchema(left[key], right[key], depth + 1));
}

/** The `inactiveWhen` answers of a node's schema, in key order; null when the schema has none. */
export function appliesOf(node: GraphNode, definition: NodeDefinition, schema: ReturnType<typeof effectiveParameterSchema>): string | null {
  const keys = Object.keys(schema).filter((key) => schema[key]?.inactiveWhen !== undefined);
  if (keys.length === 0) return null;
  const values = resolveStored(node, definition).values;
  return keys.map((key) => `${key}:${schema[key]?.inactiveWhen?.(values) ?? ""}`).join("\u0000");
}
