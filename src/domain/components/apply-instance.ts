import type { GraphComponentDefinition } from "../types/components.ts";
import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { ParameterSchema, StoredParameter } from "../types/parameters.ts";
import { resolveStoredSchema, type ResolvedParameters } from "../parameters/resolve.ts";
import { isParameterSlot, storedStaticValue } from "../parameters/slots.ts";
import { effectiveInternalOverrides } from "./flatten.ts";
import { internalChannelMasks, projectInternalChannelMasks } from "./internal-channel-masks.ts";
import { internalResolutions, projectInternalResolutions } from "./internal-resolutions.ts";
import { publishedPage, publishedSchema, type PublishedPage } from "./published-page.ts";
import { COMPONENT_OVERRIDES_STATE_KEY, isComponentInstance, isSwitchTarget, parseInternalParameterPath, readComponentInstance } from "./instance.ts";
import { enteredThrough } from "./addressing.ts";

/**
 * T1553b — WHAT ONE INSTANCE DOES TO ITS DEFINITION, decided once for both of its readers.
 *
 * Flattening (`compiler/flatten.ts`, every compile) and `component.detach` (once, into real
 * nodes) both turn an instance plus its definition into the internal network the instance
 * stands for. They used to assemble that network each from its own parts — flattening
 * re-implemented the resolution overrides `projectInternalResolutions` already applied for
 * detach — and B238, B239, B240 and T1545b were each one part detach dropped that
 * flattening applied. This is the one projection both call:
 *
 *  - `page` — the instance's published page (`publishedPage`, §V80, T1017);
 *  - `overrides` — what lands on each internal parameter, keyed `<nodeId>/<key>`: the page's
 *    fan-out, then the instance's own `componentOverrides` (`effectiveInternalOverrides`);
 *  - `graph` — the definition graph with the instance's internal channel masks and
 *    resolution overrides written onto its nodes; a nested path merges into the nested
 *    instance's own overrides, outer winning, so the nested level applies it in turn;
 *  - `missing` — the mask and resolution paths that name nothing, for the caller to say;
 *  - `switches` — T2040b: the internal nodes its published switches (`@on`) aim at, and the
 *    ones they leave off, which are bypassed in `graph`.
 *
 * The VALUES are not written into `graph`, and that is not an omission: both callers rename
 * colliding labels first (B41) and only then write the values, because a page value may be
 * an expression naming a node at the INSTANCE's level, which the rename must not move.
 *
 * `readPage` reads the page in stored space (§V56, T307) — `STORED_READ`, the document
 * itself (§V529). Flattening passes its own reader only to collect the compiler's
 * diagnostics from the same resolution (`publishedPage.deferred` is identity-keyed).
 *
 * Everything an instance does BESIDE its definition — its own Processing Channels (a
 * boundary pass in flattening, `carryInstanceChannelMask` in detach), `parent.<key>` reads
 * (resolved against the scope where each caller lands) — stays with the caller.
 * `component-instance-projection.test.ts` holds the two callers to one answer.
 */
export interface AppliedInstance {
  readonly page: PublishedPage;
  readonly overrides: Readonly<Record<string, StoredParameter>>;
  readonly graph: GraphDocument;
  readonly missing: { readonly channelMasks: readonly string[]; readonly resolutions: readonly string[] };
  /**
   * T2040b: the internal nodes this instance's published switches aim at (`targeted`), the
   * ones they leave OFF (`off`, already bypassed in `graph`), and the switch keys written as
   * something that moves per frame (`driven`), which a switch cannot follow.
   */
  readonly switches: { readonly targeted: readonly string[]; readonly off: readonly string[]; readonly driven: readonly string[] };
}

export function applyInstance(input: {
  readonly definition: GraphComponentDefinition;
  /** The instance as its own level resolved it (flattening has already applied an outer fan-out). */
  readonly instance: GraphNode;
  readonly readPage?: (instance: GraphNode, schema: ParameterSchema) => ResolvedParameters;
}): AppliedInstance {
  const { definition, instance } = input;
  const read = input.readPage ?? ((node: GraphNode, schema: ParameterSchema) => resolveStoredSchema(node, schema));
  const page = publishedPage(read(instance, publishedSchema(definition)), definition);
  const masked = projectInternalChannelMasks(definition.graph, internalChannelMasks(instance));
  const sized = projectInternalResolutions(masked.graph, internalResolutions(instance));
  const overrides = effectiveInternalOverrides(definition, instance, page.stored);
  const nodes = { ...sized.graph.nodes };
  let nested = false;
  // Only the instance's OWN descendant overrides belong in nested state. Published values
  // remain deferred until the callers rename labels, exactly as direct overrides do.
  for (const [path, value] of Object.entries(readComponentInstance(instance)?.overrides ?? {})) {
    const addressed = parseInternalParameterPath(path);
    if (addressed === null || enteredThrough(addressed.key) === undefined) continue;
    const child = nodes[addressed.nodeId];
    if (child === undefined || !isComponentInstance(child)) continue;
    nodes[addressed.nodeId] = { ...child, state: { ...child.state, [COMPONENT_OVERRIDES_STATE_KEY]: {
      ...readComponentInstance(child)!.overrides, [addressed.key]: value,
    } } };
    delete overrides[path];
    nested = true;
  }
  const switches = publishedSwitches(definition, page);
  for (const nodeId of switches.off) {
    const node = nodes[nodeId];
    if (node !== undefined) nodes[nodeId] = { ...node, ui: { ...node.ui, bypassed: true } };
  }
  return {
    page,
    overrides,
    graph: nested || switches.off.length > 0 ? { ...sized.graph, nodes } : sized.graph,
    missing: { channelMasks: masked.missing, resolutions: sized.missing },
    switches,
  };
}

/**
 * T2040b (§V1050) — THE NODES ONE INSTANCE SWITCHES. A published boolean aimed at `@on`
 * (`SWITCH_TARGET_KEY`) is read off the page as a VALUE of the document: on and off change
 * what the plan holds, and a plan is not rebuilt per frame, so a switch written as an
 * expression is read as its retained value and named in `driven` for the caller to say.
 * A node is off when ANY switch aimed at it is off: two switches on one node AND, which is
 * how a look and a mode of that look both hold one geometry (the rule a scoped bank keeps
 * at the root, `bank-scope.ts`). A node the definition itself bypasses stays bypassed:
 * a switch only ever takes a node away.
 */
function publishedSwitches(definition: GraphComponentDefinition, page: PublishedPage): AppliedInstance["switches"] {
  const targeted = new Set<string>();
  const off = new Set<string>();
  const driven: string[] = [];
  for (const published of definition.parameters) {
    const targets = published.targets.filter(isSwitchTarget);
    if (targets.length === 0) continue;
    const stored = page.stored[published.key];
    const moves = isParameterSlot(stored) && stored.mode !== "static";
    if (moves) driven.push(published.key);
    const value = moves ? storedStaticValue(stored) : page.values[published.key];
    for (const target of targets) {
      if (definition.graph.nodes[target.nodeId] === undefined) continue;
      targeted.add(target.nodeId);
      if (value === false) off.add(target.nodeId);
    }
  }
  return { targeted: [...targeted].sort(), off: [...off].sort(), driven };
}
