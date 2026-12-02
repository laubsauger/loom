import type { GraphDocument } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import { nodeNames } from "../graph/names.ts";
import { PRESET_ON_TARGET_KEY, parsePresetBank, parsePresetTargets } from "./bank.ts";
import { isPresetsNode } from "./bank-view.ts";

/**
 * T1979b — EVERY NODE A PRESETS BANK SWITCHES ON AND OFF, by id: named by a bank's `@on`
 * target (`geometry_dust.@on`, what Store captures, §T1771b) or by a preset's `on` row (what a
 * recall writes as the bypass flag, however the row got there: Store, `update_preset`, the
 * bank's text).
 *
 * Such a node's bypass is the show's OFF (§T1770b ruling 9): the author asked for it to go
 * dark, not for a wire through it. What reads this is the compiler's `bypass-incoherent`
 * warning, which is for the author who bypassed a node expecting its input to pass and gets
 * silence instead; a geometry a look bank switches off has no input of its output's kind and
 * is silent by design, like a source.
 *
 * Root banks only: a bank's names are root names (`nodeByName` at recall), and a page bank,
 * the one kind of bank inside a component, refuses `@on` (`preset.page.on`).
 */
export function bankSwitchedNodes(graph: GraphDocument): ReadonlySet<NodeId> {
  const named = new Set<string>();
  for (const node of Object.values(graph.nodes)) {
    if (!isPresetsNode(node)) continue;
    for (const target of parsePresetTargets(node.parameters["targets"])) {
      if (target.key === PRESET_ON_TARGET_KEY) named.add(target.node);
    }
    const parsed = parsePresetBank(node.parameters["presets"]);
    if (!parsed.ok) continue;
    for (const preset of parsed.bank.presets) for (const name of Object.keys(preset.on ?? {})) named.add(name);
  }
  const ids = nodeNames(graph);
  return new Set([...named].flatMap((name) => ids.get(name) ?? []));
}
