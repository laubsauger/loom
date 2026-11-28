import { z } from "zod";

import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { NodeId, Revision } from "../types/ids.ts";
import type { StoredParameter } from "../types/parameters.ts";
import type { GraphPatchOperation } from "../types/patch.ts";
import { storedParameterSchema } from "../types/schemas.ts";
import type { CommandContext, CommandOutcome, LoomBus } from "../commands/bus.ts";
import { applyGraphPatch } from "../commands/apply-patch.ts";
import { idInput } from "../commands/input-schema.ts";
import { nodeByName } from "../graph/names.ts";
import {
  PRESET_ON_TARGET_KEY,
  isPresetName,
  parsePresetBank,
  parsePresetTargets,
  serializePresetBank,
  type MorphSpec,
  type Preset,
  type PresetTarget,
} from "./bank.ts";
import { isPresetsNode } from "./bank-view.ts";
import { CUE_LIST_NODE_TYPE, parseCueList, serializeCueList } from "./cue-list.ts";
import { capturePresetValues, morphSpecSchema, presetCatalogueOf, requireBank } from "./commands.ts";

/**
 * T1868b — A BANK EDITED BY ITS PARTS: five commands, each one patch and one undo step.
 *
 * A bank's data is one JSON parameter (`bank.ts`), which is right for undo, copy and
 * save, and wrong as the only way IN: changing one number in one preset meant sending the
 * whole bank back through `set_parameters`, ten kilobytes for nineteen scenes, with every
 * other value retyped and nothing checking them. Store captures the live state only, so
 * it could not do it either. These are the edits a bank actually gets:
 *
 *  - `preset.update`     one preset: values merged by `node.key`, its morph, its on/off rows
 *  - `preset.rename`     a preset's name, and every cue and shot that names it
 *  - `preset.reorder`    the button order, stated whole
 *  - `preset.copy`       one preset under a new name
 *  - `preset.setTargets` targets added or removed, with every preset kept in step
 *
 * Each rewrites the bank's `presets` (and for the last, `targets`) through
 * `applyGraphPatch`, as Delete does (`delete-command.ts`): one revision, one undo group,
 * one audit entry under the command's own name. Values are checked for SHAPE here and
 * against the graph when they are recalled (ruling 4), which is Store's rule too.
 *
 * ## A target added is filled in, a target removed is dropped (owner, 2026-11-28)
 *
 * A bank's targets say what its presets hold. Before this, adding a target left every
 * existing preset without it (so a recall left that parameter wherever it happened to
 * be), and removing one left its values in every preset for good. `preset.setTargets`
 * keeps the two in step: an added target's CURRENT value is captured the way Store
 * captures it (`capturePresetValues`) and written into every preset that does not hold it;
 * a removed target's values are dropped from every preset, except a key another remaining
 * target still names.
 *
 * ## Not on a look's instance
 *
 * A component instance whose component holds a page bank is a bank too (T1505b), and its
 * presets live in the COMPONENT, with no root undo. These five refuse it by name
 * (`preset.edit.componentBank`): "one undo step" is the contract here, and a component
 * write cannot keep it. Edit that bank inside the component.
 */

declare module "../types/commands.ts" {
  interface CommandMap {
    "preset.update": { input: PresetUpdateInput; output: PresetEditOutput };
    "preset.rename": { input: PresetRenameInput; output: PresetEditOutput };
    "preset.reorder": { input: PresetReorderInput; output: PresetEditOutput };
    "preset.copy": { input: PresetCopyInput; output: PresetEditOutput };
    "preset.setTargets": { input: PresetSetTargetsInput; output: PresetSetTargetsOutput };
  }
}

export const PRESET_UPDATE_COMMAND = "preset.update";
export const PRESET_RENAME_COMMAND = "preset.rename";
export const PRESET_REORDER_COMMAND = "preset.reorder";
export const PRESET_COPY_COMMAND = "preset.copy";
export const PRESET_SET_TARGETS_COMMAND = "preset.setTargets";

const presetName = z.string().min(1);

/** §T1556b: THE definitions; each agent tool extends its command's with `dryRun`. */
export const presetUpdateInputSchema = z
  .object({
    nodeId: idInput,
    name: presetName,
    /** `node.key` → the stored form (a bare value or a whole slot). Merged over what the preset holds. */
    values: z.record(storedParameterSchema).optional(),
    /** The preset's own morph. `null` takes it away, so the bank's applies. */
    morph: morphSpecSchema.nullable().optional(),
    /** Node name → on/off, merged. `null` takes that node's row away. */
    on: z.record(z.boolean().nullable()).optional(),
  })
  .strict();
export const presetRenameInputSchema = z.object({ nodeId: idInput, name: presetName, to: presetName }).strict();
export const presetReorderInputSchema = z.object({ nodeId: idInput, names: z.array(presetName).min(1) }).strict();
export const presetCopyInputSchema = z.object({ nodeId: idInput, from: presetName, to: presetName }).strict();
export const presetSetTargetsInputSchema = z
  .object({
    nodeId: idInput,
    /** Targets to add, as written in Targets: a node name, `node.key`, or `node.@on`. */
    add: z.array(z.string().min(1)).optional(),
    remove: z.array(z.string().min(1)).optional(),
  })
  .strict();

export type PresetUpdateInput = z.infer<typeof presetUpdateInputSchema>;
export type PresetRenameInput = z.infer<typeof presetRenameInputSchema>;
export type PresetReorderInput = z.infer<typeof presetReorderInputSchema>;
export type PresetCopyInput = z.infer<typeof presetCopyInputSchema>;
export type PresetSetTargetsInput = z.infer<typeof presetSetTargetsInputSchema>;

export interface PresetEditOutput {
  ok: boolean;
  /** The preset the command wrote, by its name afterwards. `null` on a refusal and for a reorder. */
  preset: string | null;
  /** The bank's preset names after the command, in button order; as they stood on a refusal. */
  presets: readonly string[];
  /** How many `node.key` values the written preset holds afterwards. 0 on a refusal and for a reorder. */
  keyCount: number;
  /** `preset.rename` only: the cue lists and banks whose cues and shots were pointed at the new name, by node name. */
  rewritten?: readonly string[];
}

export interface PresetSetTargetsOutput {
  ok: boolean;
  /** The bank's targets after the command, as written; as they stood on a refusal. */
  targets: readonly string[];
  /** `node.key` (or `node.@on`) for every value filled into the presets, once each. */
  filled: readonly string[];
  /** `node.key` (or `node.@on`) for every value dropped from the presets, once each. */
  dropped: readonly string[];
  /** How many presets the bank holds. Each took every fill it did not already hold, and every drop. */
  presets: number;
}

function refuse(code: string, message: string, nodeId?: NodeId, suggestion?: string): RuntimeDiagnostic {
  return { severity: "error", code, message, ...(nodeId === undefined ? {} : { nodeId }), ...(suggestion === undefined ? {} : { suggestion }) };
}

/** A context whose `apply` always opens a fresh undo group (§V34 "unless explicitly split"). */
function splitUndoContext(context: CommandContext): CommandContext {
  return { ...context, apply: (request) => context.apply({ ...request, splitUndo: true }) };
}

const keyCountOf = (preset: Preset | undefined): number =>
  preset === undefined ? 0 : Object.values(preset.values).reduce((sum, keys) => sum + Object.keys(keys).length, 0);

interface EditableBank {
  readonly node: GraphNode;
  readonly bankName: string;
  readonly presets: readonly Preset[];
}

/** The bank a command edits, or the refusal: not a bank, malformed, or a look's instance. */
function editableBank(bus: LoomBus, graph: GraphDocument, nodeId: unknown): { ok: true; bank: EditableBank } | { ok: false; diagnostic: RuntimeDiagnostic } {
  const found = requireBank(graph, nodeId, presetCatalogueOf(bus));
  if (!found.ok) return found;
  const node = found.view.holder;
  if (found.view.kind !== "node") {
    return {
      ok: false,
      diagnostic: refuse(
        "preset.edit.componentBank",
        `"${node.label ?? node.id}" is an instance of a component, and its presets live in the component: this edit is refused, because it could not be one undo step there.`,
        node.id,
        "Open the component and edit its Presets node, or store the preset again from the instance.",
      ),
    };
  }
  return { ok: true, bank: { node, bankName: node.label ?? node.id, presets: found.bank.presets } };
}

function unknownPreset(bank: EditableBank, name: string): RuntimeDiagnostic {
  const names = bank.presets.map((preset) => preset.name);
  return refuse(
    "preset.edit.unknown",
    `Bank "${bank.bankName}" has no preset "${name}"; nothing was changed.`,
    bank.node.id,
    names.length === 0 ? "The bank is empty." : `Its presets: ${names.join(", ")}.`,
  );
}

function badName(bank: EditableBank, name: string): RuntimeDiagnostic | null {
  if (!isPresetName(name)) {
    return refuse("preset.edit.name", `"${name}" is not a preset name: use letters, digits and _ and do not start with a digit.`, bank.node.id);
  }
  if (bank.presets.some((preset) => preset.name === name)) {
    return refuse(
      "preset.edit.nameTaken",
      `Bank "${bank.bankName}" already has a preset "${name}"; nothing was changed.`,
      bank.node.id,
      "Pick a name the bank does not hold, or delete that preset first.",
    );
  }
  return null;
}

/** Commits `operations` as one patch and projects the outcome of an edit of one bank. */
function commitEdit(
  context: CommandContext,
  revision: Revision,
  bank: EditableBank,
  label: string,
  operations: GraphPatchOperation[],
  after: readonly Preset[],
  written: string | null,
  extra: Partial<PresetEditOutput> = {},
  notes: readonly RuntimeDiagnostic[] = [],
): CommandOutcome<PresetEditOutput> {
  const outcome = applyGraphPatch({ baseRevision: context.graph.revision, label, operations }, splitUndoContext(context));
  const ok = outcome.status === "applied" || outcome.status === "validated";
  const held = ok ? after : bank.presets;
  return {
    status: outcome.status,
    revision: outcome.revision ?? revision,
    diagnostics: [...(outcome.diagnostics ?? []), ...(ok ? notes : [])],
    ...(outcome.undoGroupId === undefined ? {} : { undoGroupId: outcome.undoGroupId }),
    output: {
      ok,
      preset: ok ? written : null,
      presets: held.map((preset) => preset.name),
      keyCount: ok && written !== null ? keyCountOf(after.find((preset) => preset.name === written)) : 0,
      ...(ok ? extra : {}),
    },
  };
}

const presetsOperation = (bank: EditableBank, presets: readonly Preset[]): GraphPatchOperation => ({
  op: "setParameters",
  nodeId: bank.node.id,
  parameters: { presets: serializePresetBank({ version: 1, presets }) },
});

function editRefusal(revision: Revision, diagnostics: RuntimeDiagnostic[], presets: readonly Preset[] = []): CommandOutcome<PresetEditOutput> {
  return { status: "rejected", revision, diagnostics, output: { ok: false, preset: null, presets: presets.map((preset) => preset.name), keyCount: 0 } };
}

const REJECTED_EDIT = (): PresetEditOutput => ({ ok: false, preset: null, presets: [], keyCount: 0 });

/** `node.key`, split at the FIRST dot as Targets splits it (`parsePresetTargets`). */
function splitKey(token: string): { node: string; key: string } | null {
  const dot = token.indexOf(".");
  return dot <= 0 || dot === token.length - 1 ? null : { node: token.slice(0, dot), key: token.slice(dot + 1) };
}

/**
 * Every cue and shot elsewhere that names `from` of this bank, pointed at `to`: the
 * operations, and the names of the nodes they rewrite. Names resolve as GO and the recall
 * planner resolve them (`nodeByName`), so exactly what would have been refused or skipped
 * after the rename is what is rewritten.
 */
function renameReferences(graph: GraphDocument, bank: EditableBank, from: string, to: string): { operations: GraphPatchOperation[]; rewritten: string[] } {
  const operations: GraphPatchOperation[] = [];
  const rewritten: string[] = [];
  const isThisBank = (name: string): boolean => nodeByName(graph, name) === bank.node.id;
  for (const nodeId of Object.keys(graph.nodes).sort()) {
    const node = graph.nodes[nodeId] as GraphNode;
    if (node.id === bank.node.id) continue;
    if (node.type === CUE_LIST_NODE_TYPE) {
      const parsed = parseCueList(node.parameters["cues"]);
      if (!parsed.ok || !parsed.list.cues.some((cue) => cue.preset === from && isThisBank(cue.bank))) continue;
      const cues = parsed.list.cues.map((cue) => (cue.preset === from && isThisBank(cue.bank) ? { ...cue, preset: to } : cue));
      operations.push({ op: "setParameters", nodeId: node.id, parameters: { cues: serializeCueList({ ...parsed.list, cues }) } });
      rewritten.push(node.label ?? node.id);
    } else if (isPresetsNode(node)) {
      const parsed = parsePresetBank(node.parameters["presets"]);
      if (!parsed.ok) continue;
      const names = (preset: Preset): boolean => (preset.recalls ?? []).some((recall) => recall.preset === from && isThisBank(recall.bank));
      if (!parsed.bank.presets.some(names)) continue;
      const presets = parsed.bank.presets.map((preset) =>
        names(preset)
          ? { ...preset, recalls: (preset.recalls ?? []).map((recall) => (recall.preset === from && isThisBank(recall.bank) ? { ...recall, preset: to } : recall)) }
          : preset,
      );
      operations.push({ op: "setParameters", nodeId: node.id, parameters: { presets: serializePresetBank({ version: 1, presets }) } });
      rewritten.push(node.label ?? node.id);
    }
  }
  return { operations, rewritten };
}

/** Does any of `targets` still name `node.key` (a whole-node target names every key but `@on`)? */
function covered(targets: readonly PresetTarget[], node: string, key: string): boolean {
  return targets.some((target) => target.node === node && (target.key === undefined ? key !== PRESET_ON_TARGET_KEY : target.key === key));
}

export function registerPresetEditCommands(bus: LoomBus): void {
  if (bus.hasCommand(PRESET_UPDATE_COMMAND)) return;

  bus.registerCommand({
    name: PRESET_UPDATE_COMMAND,
    inSession: "definition",
    inputSchema: presetUpdateInputSchema,
    description: "Change one preset of a bank: values merged by node.key, its morph, its on/off rows. One patch, one undo step (§T1868b).",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const found = editableBank(bus, context.graph, input?.nodeId);
      if (!found.ok) return editRefusal(revision, [found.diagnostic]);
      const { bank } = found;
      const current = bank.presets.find((preset) => preset.name === input.name);
      if (current === undefined) return editRefusal(revision, [unknownPreset(bank, input.name)], bank.presets);
      if (input.values === undefined && input.morph === undefined && input.on === undefined) {
        return editRefusal(revision, [refuse("preset.edit.nothing", "Nothing to change: give values, morph or on.", bank.node.id)], bank.presets);
      }

      const values: Record<string, Record<string, StoredParameter>> = Object.fromEntries(
        Object.entries(current.values).map(([node, keys]) => [node, { ...keys }]),
      );
      for (const [token, value] of Object.entries(input.values ?? {})) {
        const split = splitKey(token);
        if (split === null) {
          return editRefusal(
            revision,
            [refuse("preset.edit.valueKey", `"${token}" does not name a value: write it node.key (blur_soft.radius).`, bank.node.id)],
            bank.presets,
          );
        }
        (values[split.node] ??= {})[split.key] = value as StoredParameter;
      }
      const on: Record<string, boolean> = { ...current.on };
      for (const [node, flag] of Object.entries(input.on ?? {})) {
        if (flag === null) delete on[node];
        else on[node] = flag;
      }
      const { on: _on, morph: _morph, ...kept } = current;
      const morph: MorphSpec | undefined = input.morph === undefined ? current.morph : (input.morph ?? undefined);
      const next: Preset = {
        ...kept,
        values,
        ...(Object.keys(on).length === 0 ? {} : { on }),
        ...(morph === undefined ? {} : { morph }),
      };
      const after = bank.presets.map((preset) => (preset.name === current.name ? next : preset));
      return commitEdit(context, revision, bank, `Update "${current.name}" (${bank.bankName})`, [presetsOperation(bank, after)], after, current.name);
    },
    rejectionOutput: REJECTED_EDIT,
  });

  bus.registerCommand({
    name: PRESET_RENAME_COMMAND,
    inSession: "definition",
    inputSchema: presetRenameInputSchema,
    description: "Rename one preset of a bank, and point every cue and shot that names it at the new name. One patch, one undo step (§T1868b).",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const found = editableBank(bus, context.graph, input?.nodeId);
      if (!found.ok) return editRefusal(revision, [found.diagnostic]);
      const { bank } = found;
      const to = input.to.trim();
      if (!bank.presets.some((preset) => preset.name === input.name)) return editRefusal(revision, [unknownPreset(bank, input.name)], bank.presets);
      const bad = badName(bank, to);
      if (bad !== null) return editRefusal(revision, [bad], bank.presets);

      const after = bank.presets.map((preset) => (preset.name === input.name ? { ...preset, name: to } : preset));
      // The bank's own Select and Current follow when they hold the old name as plain text.
      const own: Record<string, StoredParameter> = { presets: serializePresetBank({ version: 1, presets: after }) };
      for (const key of ["select", "current"]) {
        if (bank.node.parameters[key] === input.name) own[key] = to;
      }
      const references = renameReferences(context.graph, bank, input.name, to);
      return commitEdit(
        context,
        revision,
        bank,
        `Rename "${input.name}" to "${to}" (${bank.bankName})`,
        [{ op: "setParameters", nodeId: bank.node.id, parameters: own }, ...references.operations],
        after,
        to,
        { rewritten: references.rewritten },
      );
    },
    rejectionOutput: REJECTED_EDIT,
  });

  bus.registerCommand({
    name: PRESET_REORDER_COMMAND,
    inSession: "definition",
    inputSchema: presetReorderInputSchema,
    description: "State a bank's preset order whole: every preset name once. One patch, one undo step (§T1868b).",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const found = editableBank(bus, context.graph, input?.nodeId);
      if (!found.ok) return editRefusal(revision, [found.diagnostic]);
      const { bank } = found;
      const held = bank.presets.map((preset) => preset.name);
      const unknown = input.names.filter((name) => !held.includes(name));
      const missing = held.filter((name) => !input.names.includes(name));
      const repeated = input.names.filter((name, index) => input.names.indexOf(name) !== index);
      if (unknown.length > 0 || missing.length > 0 || repeated.length > 0) {
        const parts = [
          unknown.length === 0 ? "" : `not in the bank: ${unknown.join(", ")}`,
          missing.length === 0 ? "" : `left out: ${missing.join(", ")}`,
          repeated.length === 0 ? "" : `named twice: ${[...new Set(repeated)].join(", ")}`,
        ].filter((part) => part !== "");
        return editRefusal(
          revision,
          [
            refuse(
              "preset.edit.order",
              `The order must name every preset of "${bank.bankName}" exactly once (${parts.join("; ")}); nothing was changed.`,
              bank.node.id,
              `Its presets: ${held.join(", ")}.`,
            ),
          ],
          bank.presets,
        );
      }
      const after = input.names.map((name) => bank.presets.find((preset) => preset.name === name) as Preset);
      return commitEdit(context, revision, bank, `Reorder presets (${bank.bankName})`, [presetsOperation(bank, after)], after, null);
    },
    rejectionOutput: REJECTED_EDIT,
  });

  bus.registerCommand({
    name: PRESET_COPY_COMMAND,
    inSession: "definition",
    inputSchema: presetCopyInputSchema,
    description: "Copy one preset of a bank under a new name, placed after the original. One patch, one undo step (§T1868b).",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const found = editableBank(bus, context.graph, input?.nodeId);
      if (!found.ok) return editRefusal(revision, [found.diagnostic]);
      const { bank } = found;
      const to = input.to.trim();
      const index = bank.presets.findIndex((preset) => preset.name === input.from);
      const source = bank.presets[index];
      if (source === undefined) return editRefusal(revision, [unknownPreset(bank, input.from)], bank.presets);
      const bad = badName(bank, to);
      if (bad !== null) return editRefusal(revision, [bad], bank.presets);
      const after = [...bank.presets.slice(0, index + 1), { ...source, name: to }, ...bank.presets.slice(index + 1)];
      return commitEdit(context, revision, bank, `Copy "${source.name}" to "${to}" (${bank.bankName})`, [presetsOperation(bank, after)], after, to);
    },
    rejectionOutput: REJECTED_EDIT,
  });

  const targetsRefusal = (revision: Revision, diagnostics: RuntimeDiagnostic[], targets: readonly string[] = [], presets = 0): CommandOutcome<PresetSetTargetsOutput> => ({
    status: "rejected",
    revision,
    diagnostics,
    output: { ok: false, targets, filled: [], dropped: [], presets },
  });

  bus.registerCommand({
    name: PRESET_SET_TARGETS_COMMAND,
    inSession: "definition",
    inputSchema: presetSetTargetsInputSchema,
    description:
      "Add or remove targets of a bank and keep its presets in step: an added target's current value is written into every preset that lacks it, a removed target's values are dropped from every preset. One patch, one undo step (§T1868b).",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const found = editableBank(bus, context.graph, input?.nodeId);
      if (!found.ok) return targetsRefusal(revision, [found.diagnostic]);
      const { bank } = found;
      const stored = bank.node.parameters["targets"];
      const text = typeof stored === "string" ? stored : stored === undefined ? "" : null;
      const before = parsePresetTargets(text ?? "");
      const tokens = before.map((target) => target.token);
      const fail = (code: string, message: string, suggestion?: string) =>
        targetsRefusal(revision, [refuse(code, message, bank.node.id, suggestion)], tokens, bank.presets.length);
      if (text === null) {
        return fail("preset.targets.notText", `The Targets of "${bank.bankName}" is not plain text (it is in a mode); nothing was changed.`);
      }
      const add = [...new Set(input.add ?? [])];
      const remove = [...new Set(input.remove ?? [])];
      if (add.length === 0 && remove.length === 0) return fail("preset.edit.nothing", "Nothing to change: give add or remove.");
      const both = add.filter((token) => remove.includes(token));
      if (both.length > 0) return fail("preset.targets.both", `Both added and removed: ${both.join(", ")}; nothing was changed.`);
      const already = add.filter((token) => tokens.includes(token));
      if (already.length > 0) return fail("preset.targets.held", `Already a target of "${bank.bankName}": ${already.join(", ")}; nothing was changed.`);
      const absent = remove.filter((token) => !tokens.includes(token));
      if (absent.length > 0) {
        return fail(
          "preset.targets.unknown",
          `Not a target of "${bank.bankName}": ${absent.join(", ")}; nothing was changed.`,
          tokens.length === 0 ? "The bank has no targets." : `Its targets: ${tokens.join(", ")}.`,
        );
      }

      // What Store would capture for the added targets, now: the fill for every preset.
      const added = parsePresetTargets(add.join(" "));
      const capture = capturePresetValues(context.graph, context.registry, bank.node.id, added);
      if (capture.missing.length > 0) {
        return targetsRefusal(
          revision,
          [
            refuse(
              "preset.targets.uncapturable",
              `Could not read a current value for: ${capture.missing.join(", ")}; nothing was changed.`,
              bank.node.id,
              "An added target must name a node, or a node.key, that exists now.",
            ),
            ...capture.diagnostics,
          ],
          tokens,
          bank.presets.length,
        );
      }

      const after = [...before.filter((target) => !remove.includes(target.token)), ...added];
      const removed = before.filter((target) => remove.includes(target.token));
      const filled = new Set<string>();
      const dropped = new Set<string>();
      const presets = bank.presets.map((preset): Preset => {
        const values: Record<string, Record<string, StoredParameter>> = Object.fromEntries(
          Object.entries(preset.values).map(([node, keys]) => [node, { ...keys }]),
        );
        const on: Record<string, boolean> = { ...preset.on };
        for (const target of removed) {
          if (target.key === PRESET_ON_TARGET_KEY) {
            if (target.node in on && !covered(after, target.node, PRESET_ON_TARGET_KEY)) {
              delete on[target.node];
              dropped.add(target.token);
            }
            continue;
          }
          const held = values[target.node];
          if (held === undefined) continue;
          for (const key of target.key === undefined ? Object.keys(held) : [target.key]) {
            if (!(key in held) || covered(after, target.node, key)) continue;
            delete held[key];
            dropped.add(`${target.node}.${key}`);
          }
          if (Object.keys(held).length === 0) delete values[target.node];
        }
        for (const [node, keys] of Object.entries(capture.values)) {
          for (const [key, value] of Object.entries(keys)) {
            const held = (values[node] ??= {});
            if (key in held) continue;
            held[key] = value;
            filled.add(`${node}.${key}`);
          }
        }
        for (const [node, flag] of Object.entries(capture.on)) {
          if (node in on) continue;
          on[node] = flag;
          filled.add(`${node}.${PRESET_ON_TARGET_KEY}`);
        }
        const { on: _on, ...kept } = preset;
        return { ...kept, values, ...(Object.keys(on).length === 0 ? {} : { on }) };
      });

      const nextTokens = after.map((target) => target.token);
      const outcome = applyGraphPatch(
        {
          baseRevision: context.graph.revision,
          label: `Set targets (${bank.bankName})`,
          operations: [
            {
              op: "setParameters",
              nodeId: bank.node.id,
              parameters: {
                // An add alone keeps the text as written and appends; a remove rewrites it.
                targets: remove.length === 0 ? [text.trim(), ...add].filter((part) => part !== "").join(" ") : nextTokens.join(" "),
                presets: serializePresetBank({ version: 1, presets }),
              },
            },
          ],
        },
        splitUndoContext(context),
      );
      const ok = outcome.status === "applied" || outcome.status === "validated";
      return {
        status: outcome.status,
        revision: outcome.revision ?? revision,
        diagnostics: [...(outcome.diagnostics ?? []), ...(ok ? capture.diagnostics : [])],
        ...(outcome.undoGroupId === undefined ? {} : { undoGroupId: outcome.undoGroupId }),
        output: {
          ok,
          targets: ok ? nextTokens : tokens,
          filled: ok ? [...filled].sort() : [],
          dropped: ok ? [...dropped].sort() : [],
          presets: bank.presets.length,
        },
      };
    },
    rejectionOutput: () => ({ ok: false, targets: [], filled: [], dropped: [], presets: 0 }),
  });
}
