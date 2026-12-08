import { describe, expect, it } from "vitest";

import { componentNodeType, createComponentSystem } from "../domain/components/index.ts";
import { countNodeNameReferences, isIndexableName, mentionsOf } from "../domain/graph/names.ts";
import type { GraphComponentDefinition } from "../domain/types/components.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { flattenComponents } from "./flatten.ts";

/**
 * T2041b — THE SECOND INSTANCE OF A COMPONENT STILL READS ITS OWN NODES, AFTER THE RENAME
 * STOPPED WALKING EVERY NODE.
 *
 * B41: two instances of one component carry the same internal names, and a name resolves
 * on the flat graph first-wins, so the flattener renames the second copy's labels and
 * rewrites that copy's references. It did so with one whole-level walk per name. With four
 * instances of a 162-node component that was 220 ms of every flattening, and a flattening
 * is made for every revision of the document, a moved slider included.
 *
 * The rename now asks an index which nodes can hold each name. The index must never leave
 * a holder out: a reference left behind binds the FIRST instance's node silently, which is
 * B41 itself. So this file holds one reference of EVERY kind the rename knows, each
 * written the way that could slip past a word index (after a line break, inside text that
 * is JSON inside JSON, beside a longer name that starts the same), and counts them with
 * the unindexed counter (`countNodeNameReferences`), which walks every node.
 */

const node = (id: string, type: string, label: string, parameters: Record<string, unknown>): GraphNode =>
  ({ id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters }) as never;

const expression = (source: string, retained: number) => ({ mode: "expression", bindings: { expression: { kind: "expression", source }, static: { kind: "static", value: retained } } });

const BANK = JSON.stringify(
  {
    version: 1,
    presets: [
      {
        name: "One",
        values: { blur_soft: { radius: expression("op('lfo_wave').chan.value * 2", 1) }, lfo_wave: { rate: 2 } },
        on: { geometry_bar: true },
        recalls: [{ bank: "presets_other", preset: "A" }],
      },
    ],
  },
  null,
  2,
);

/** Every internal label, in the order the rename meets them. */
const LABELS = ["blur_soft", "channel_meter", "cuelist_set", "geometry_bar", "lfo_wave", "lfo_wave_slow", "material_bar", "odd-name", "panel_desk", "presets_lines", "presets_main", "presets_other"];

const definition: GraphComponentDefinition = {
  componentId: "kit",
  version: 1,
  name: "Kit",
  graph: {
    revision: 1,
    groups: {},
    nodes: {
      // Kind 1, twice: a name beside a longer one that starts the same, and a name the index cannot split.
      blur: node("blur", "blur", "blur_soft", { radius: expression("op('lfo_wave').chan.value + op('lfo_wave_slow').chan.value + op('odd-name').chan.value", 1) }),
      wave: node("wave", "lfo", "lfo_wave", {}),
      slow: node("slow", "lfo", "lfo_wave_slow", {}),
      odd: node("odd", "lfo", "odd-name", {}),
      // Kinds 3 and 4: a material by name.
      mat: node("mat", "materialUnlit", "material_bar", { color: [1, 1, 1, 1] }),
      bar: node("bar", "geometry", "geometry_bar", { material: "material_bar" }),
      // Kind 5: targets on separate LINES (the name follows an escaped line break in the stored text), the bank's JSON, a scope.
      main: node("main", "presets", "presets_main", { targets: "blur_soft.radius\nlfo_wave.rate\ngeometry_bar.@on", presets: BANK }),
      other: node("other", "presets", "presets_other", { targets: "", presets: JSON.stringify({ version: 1, presets: [{ name: "A", values: {} }] }), scope: "presets_main" }),
      // The one that fails first if the index loses a name after a line break: this node holds `lfo_wave_slow` nowhere else.
      lines: node("lines", "presets", "presets_lines", { targets: "blur_soft.radius\nlfo_wave_slow.rate", presets: JSON.stringify({ version: 1, presets: [] }) }),
      // Kind 6: a board's member, in JSON written over lines.
      desk: node("desk", "panel", "panel_desk", { board: JSON.stringify({ columns: 12, items: [{ member: "lfo_wave", rect: { x: 0, y: 0, w: 4, h: 1 } }] }, null, 2) }),
      // Kind 7: a cue's bank.
      set: node("set", "cueList", "cuelist_set", { cues: JSON.stringify({ version: 1, cues: [{ name: "1", bank: "presets_main", preset: "One" }] }, null, 2) }),
      // Kind 8: a channel read by name.
      meter: node("meter", "channelIn", "channel_meter", { channel: "lfo_wave" }),
    },
    edges: {},
  },
  inputs: [],
  outputs: [],
  parameters: [],
} as never;

const system = createComponentSystem(createNodeRegistry(allNodeDefinitions).view(), [definition]);

function flat(instances: number): GraphDocument {
  const nodes: Record<string, GraphNode> = {};
  for (let at = 1; at <= instances; at += 1) nodes[`k${at}`] = node(`k${at}`, componentNodeType("kit", 1), `kit${at}`, {});
  const result = flattenComponents({ graph: { revision: 1, groups: {}, nodes, edges: {} } as never, registry: system.nodes, components: system.components.view() });
  expect(result.diagnostics.filter((each) => each.severity === "error")).toEqual([]);
  return result.graph as never;
}

describe("T2041b — the flattener's rename reaches every reference through the word index", () => {
  it("the fixture holds a reference to every name but the four nothing reads, so no row below passes on an empty count", () => {
    const one = flat(1);
    const counts = Object.fromEntries(LABELS.map((label) => [label, countNodeNameReferences(one, label)]));
    expect(counts).toEqual({
      blur_soft: 3, // the main bank's targets and its values, the second bank's targets
      channel_meter: 0,
      cuelist_set: 0,
      geometry_bar: 2, // the main bank's targets and its `on`
      lfo_wave: 5, // the blur's expression, the main bank's targets and its values, the board, the channel
      lfo_wave_slow: 2, // the blur's expression, and the second line of the second bank's targets (nowhere else in that node)
      material_bar: 1,
      "odd-name": 1,
      panel_desk: 0,
      presets_lines: 0,
      presets_main: 2, // the other bank's scope, the cue
      presets_other: 1, // the recall
    });
  });

  it("each further instance reads its own renamed nodes, and the first instance's names gain no reader", () => {
    const one = flat(1);
    const three = flat(3);
    for (const label of LABELS) {
      const own = countNodeNameReferences(one, label);
      // The first instance keeps its names; nothing in the second or third still reads them.
      expect(countNodeNameReferences(three, label), label).toBe(own);
      for (const instance of [2, 3]) {
        const internal = Object.values(definition.graph.nodes).find((each) => each.label === label)!;
        const renamed = three.nodes[`k${instance}/${internal.id}`]?.label;
        expect(renamed, label).toBeDefined();
        expect(renamed, label).not.toBe(label);
        // Every reference the definition holds to this name is one to the copy's new name.
        expect(countNodeNameReferences(three, renamed!), `${label} -> ${renamed}`).toBe(own);
      }
    }
  });

  it("the index names a word after a line break, inside JSON nested in JSON, and never trusts a name it cannot split", () => {
    expect(mentionsOf({ targets: "blur_soft.radius\nlfo_wave.rate" }).has("lfo_wave")).toBe(true);
    // A bank that stores another node's multi-line text: the break is escaped twice in the stored string.
    const nested = JSON.stringify({ values: { any: { targets: "blur_soft.radius\nlfo_wave.rate\tgeometry_bar.@on" } } });
    const words = mentionsOf({ presets: nested });
    expect(words.has("lfo_wave")).toBe(true);
    expect(words.has("geometry_bar")).toBe(true);
    expect(isIndexableName("lfo_wave")).toBe(true);
    expect(isIndexableName("odd-name")).toBe(false);
    expect(isIndexableName("")).toBe(false);
  });
});
