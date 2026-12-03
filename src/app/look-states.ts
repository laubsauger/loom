import { createDomainBus } from "@domain/commands/index.ts";
import type { LoomBus } from "@domain/commands/bus.ts";
import { PRESET_RECALL_COMMAND, presetCatalogueHolderFor } from "@domain/presets/index.ts";
import { PRESET_ON_TARGET_KEY, parsePresetBank, parsePresetTargets, type Preset } from "@domain/presets/bank.ts";
import { isPresetsNode } from "@domain/presets/bank-view.ts";
import { bankScopes } from "@domain/presets/bank-scope.ts";
import type { GraphDocument, GraphNode, ProjectSettings } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { InvocationContext } from "@domain/types/commands.ts";

/**
 * T2007b — EVERY STATE A DOCUMENT'S BANKS SWITCH TO, AS THE DOCUMENT ITS RECALL LEAVES.
 *
 * A show switches looks by recalling a Presets bank that switches nodes on and off (`@on`
 * targets, a preset's `on` row). What the warm-up builds ahead is what each of those recalls
 * would compile to, so it needs those documents exactly: the recall is run for real, through
 * the recall command, on a SCRATCH bus over a copy of the document, never on the document.
 * Nothing it does reaches the store, the undo history, the audit or another surface; the
 * scratch bus answers to nobody and goes with the iterator.
 *
 * The states, in order:
 *
 *  - every preset of every bank that switches nodes and has no Scope (the looks);
 *  - for a bank scoped to one of those (a look's modes, §T1959b), every preset of it under
 *    every look that switches one of its nodes on (a mode recalled under another look
 *    switches nothing on, so it builds nothing there), and then the mode the bank was on
 *    again, so the looks after it come up the way the document has them.
 *
 * A recall the scratch bus refuses yields nothing for that state. The documents are exactly
 * what the real recall leaves from the document given; a GO from a cue list leaves the same
 * one but for the list's own record (`RECALL_RECORD_KEYS`), which the compile does not read.
 */
export interface LookStates {
  /** How many states the iterator yields at most. */
  readonly count: number;
  /** One document per state, recalled when asked for. */
  readonly states: AsyncIterator<GraphDocument>;
}

export interface LookStatesInput {
  readonly document: GraphDocument;
  readonly settings: ProjectSettings;
  /** The document's own bus: its registry, catalogue, channels and reference-cycle rule are the scratch bus's too. */
  readonly bus: LoomBus;
}

interface SwitchingBank {
  readonly node: GraphNode;
  readonly presets: readonly Preset[];
  /** The names of the nodes this bank switches. */
  readonly switches: ReadonlySet<string>;
}

function switchingBanks(document: GraphDocument): Map<NodeId, SwitchingBank> {
  const banks = new Map<NodeId, SwitchingBank>();
  for (const id of Object.keys(document.nodes).sort() as NodeId[]) {
    const node = document.nodes[id]!;
    if (!isPresetsNode(node)) continue;
    const parsed = parsePresetBank(node.parameters["presets"]);
    if (!parsed.ok || parsed.bank.presets.length === 0) continue;
    const switches = new Set<string>();
    for (const target of parsePresetTargets(node.parameters["targets"])) if (target.key === PRESET_ON_TARGET_KEY) switches.add(target.node);
    for (const preset of parsed.bank.presets) for (const name of Object.keys(preset.on ?? {})) switches.add(name);
    if (switches.size > 0) banks.set(id, { node, presets: parsed.bank.presets, switches });
  }
  return banks;
}

/** The recalls the states are made of, in order; a `null` preset is a restore that yields nothing. */
function plannedRecalls(document: GraphDocument): Array<{ readonly bank: NodeId; readonly preset: string; readonly yields: boolean }> {
  const banks = switchingBanks(document);
  const { scopes } = bankScopes(document);
  const steps: Array<{ bank: NodeId; preset: string; yields: boolean }> = [];
  for (const [id, bank] of banks) {
    if (scopes.has(id)) continue;
    for (const preset of bank.presets) steps.push({ bank: id, preset: preset.name, yields: true });
    for (const [modeId, mode] of banks) {
      if (scopes.get(modeId) !== id) continue;
      const looks = bank.presets.filter((look) => Object.entries(look.on ?? {}).some(([name, on]) => on && mode.switches.has(name)));
      for (const look of looks) {
        steps.push({ bank: id, preset: look.name, yields: false });
        for (const preset of mode.presets) steps.push({ bank: modeId, preset: preset.name, yields: true });
      }
      const current = mode.node.parameters["current"];
      if (looks.length > 0 && typeof current === "string" && mode.presets.some((preset) => preset.name === current)) {
        steps.push({ bank: modeId, preset: current, yields: false });
      }
    }
  }
  return steps;
}

export function lookStates(input: LookStatesInput): LookStates {
  const steps = plannedRecalls(input.document);
  const count = steps.filter((step) => step.yields).length;
  async function* states(): AsyncGenerator<GraphDocument> {
    if (count === 0) return;
    const scratch = createDomainBus({ registry: input.bus.registry, initialGraph: input.document, initialSettings: input.settings }).bus;
    presetCatalogueHolderFor(scratch).current = presetCatalogueHolderFor(input.bus).current;
    scratch.attachChannelResolver(() => input.bus.channelResolver());
    scratch.attachReferenceCycleValidator((graph, nodeId, host) => input.bus.referenceCycles(graph, nodeId, host));
    const context: InvocationContext = { actor: { kind: "system", id: "look-warm-up" }, projectId: "look-warm-up", capabilities: [] };
    for (const step of steps) {
      let result: { readonly status: string };
      try {
        result = await scratch.execute(PRESET_RECALL_COMMAND, { nodeId: step.bank, name: step.preset }, context);
      } catch {
        continue;
      }
      if (!step.yields || (result.status !== "applied" && result.status !== "ok")) continue;
      yield scratch.store.getGraph();
    }
  }
  return { count, states: states() };
}
