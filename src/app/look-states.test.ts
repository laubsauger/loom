import { describe, expect, it } from "vitest";

import { compileGraphRetaining, createCompileMemo } from "@compiler/index.ts";
import type { CompileRequest } from "@compiler/index.ts";
import { createDomainBus } from "@domain/commands/index.ts";
import { createGraphStore } from "@domain/graph/store.ts";
import { PRESETS_NODE_TYPE } from "@domain/presets/bank.ts";
import { CUE_LIST_NODE_TYPE } from "@domain/presets/cue-list.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { TIER_B_CAPABILITIES } from "@/examples/runner.ts";
import { allNodeDefinitions } from "@nodes/definitions/index.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { lookStates } from "./look-states.ts";

/**
 * T2007b — THE WARM-UP'S STATES ARE THE DOCUMENTS THE SHOW'S RECALLS LEAVE.
 *
 * What the warm-up builds ahead is only worth anything if it is what the switch will ask
 * for: so each state it compiles must be the document the real recall leaves, and the memo
 * those compiles fill must hand every FIRST switch of the show its plan (T2008b). Held on a
 * look bank of three looks, each switching its own Layer, and a mode bank scoped to the
 * looks (§T1959b) whose two modes switch a node inside one look only.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();
const actor = { actor: { kind: "human" as const, id: "tester" }, projectId: "p", capabilities: [] };
const UNREAD = { [PRESETS_NODE_TYPE]: ["current"], [CUE_LIST_NODE_TYPE]: ["current", "standby"] };

const LOOKS = JSON.stringify({
  version: 1,
  presets: [
    { name: "Red", values: { solid_base: { color: [1, 0, 0, 1] } }, on: { layer_red: true, layer_green: false, layer_green_glow: false, layer_blue: false } },
    { name: "Green", values: { solid_base: { color: [0, 1, 0, 1] } }, on: { layer_red: false, layer_green: true, layer_green_glow: true, layer_blue: false } },
    { name: "Blue", values: { solid_base: { color: [0, 0, 1, 1] } }, on: { layer_red: false, layer_green: false, layer_green_glow: false, layer_blue: true } },
  ],
});
/** Green's modes: the glow over it, or not. Green's own row is the ceiling (it switches the glow on). */
const MODES = JSON.stringify({
  version: 1,
  presets: [
    { name: "Plain", values: {}, on: { layer_green_glow: false } },
    { name: "Glow", values: {}, on: { layer_green_glow: true } },
  ],
});

async function show() {
  const store = createGraphStore();
  const { bus } = createDomainBus({ store, registry });
  const apply = async (operations: GraphPatchOperation[]) => {
    const result = await bus.execute("graph.applyPatch", { baseRevision: store.view.getRevision(), operations, label: "edit" }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
    return result.output.createdIds as Record<string, NodeId>;
  };
  const solid = (ref: string, label: string, color: number[], y: number): GraphPatchOperation =>
    ({ op: "addNode", ref, type: "solid", position: { x: 0, y }, label, parameters: { color } }) as GraphPatchOperation;
  const layer = (ref: string, label: string, picture: string, x: number): GraphPatchOperation =>
    ({ op: "addNode", ref, type: "layer", position: { x, y: 0 }, label, parameters: { picture, opacity: 0.5 } }) as GraphPatchOperation;
  const ids = await apply([
    solid("$base", "solid_base", [0.5, 0.5, 0.5, 1], 0),
    solid("$r", "solid_red", [1, 0, 0, 1], 200),
    solid("$g", "solid_green", [0, 1, 0, 1], 400),
    solid("$glow", "solid_glow", [1, 1, 1, 1], 500),
    solid("$b", "solid_blue", [0, 0, 1, 1], 600),
    layer("$lr", "layer_red", "solid_red", 300),
    layer("$lg", "layer_green", "solid_green", 600),
    layer("$lgg", "layer_green_glow", "solid_glow", 900),
    layer("$lb", "layer_blue", "solid_blue", 1200),
    { op: "addNode", ref: "$out", type: "output", position: { x: 1500, y: 0 }, label: "output_frame" },
    { op: "addNode", ref: "$looks", type: PRESETS_NODE_TYPE, position: { x: 0, y: 800 }, label: "presets_looks", parameters: { presets: LOOKS } },
    { op: "addNode", ref: "$modes", type: PRESETS_NODE_TYPE, position: { x: 300, y: 800 }, label: "presets_green", parameters: { presets: MODES, scope: "presets_looks", current: "Plain" } },
    { op: "connect", source: { nodeId: "$base", portId: "out" }, target: { nodeId: "$lr", portId: "below" } },
    { op: "connect", source: { nodeId: "$lr", portId: "out" }, target: { nodeId: "$lg", portId: "below" } },
    { op: "connect", source: { nodeId: "$lg", portId: "out" }, target: { nodeId: "$lgg", portId: "below" } },
    { op: "connect", source: { nodeId: "$lgg", portId: "out" }, target: { nodeId: "$lb", portId: "below" } },
    { op: "connect", source: { nodeId: "$lb", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
  ] as GraphPatchOperation[]);
  const recall = async (bank: string, name: string): Promise<GraphDocument> => {
    const result = await bus.execute("preset.recall", { nodeId: ids[bank]!, name }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
    return store.view.getGraph();
  };
  await recall("$looks", "Red");
  return { bus, ids, graph: (): GraphDocument => store.view.getGraph(), recall };
}

const settings = { outputResolution: { width: 64, height: 36 }, workingFormat: "rgba8unorm", randomSeed: 1, previewLongEdge: 192, previewFps: 20, limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 } } as never;
const request = (graph: GraphDocument): CompileRequest => ({ graph, settings, registry, capabilities: TIER_B_CAPABILITIES, sinks: [] });

async function all(states: AsyncIterator<GraphDocument>): Promise<GraphDocument[]> {
  const out: GraphDocument[] = [];
  for (let step = await states.next(); step.done !== true; step = await states.next()) out.push(step.value);
  return out;
}

describe("T2007b — lookStates", () => {
  it("yields every look, and the look's modes under it, leaving the document as it was", async () => {
    const { bus, graph } = await show();
    const before = graph();
    const looks = lookStates({ document: before, settings, bus });
    // Three looks; Green's two modes under Green (the only look that switches their nodes on).
    expect(looks.count).toBe(5);
    const states = await all(looks.states);
    expect(states).toHaveLength(5);
    const on = (state: GraphDocument) =>
      ["layer_red", "layer_green", "layer_green_glow", "layer_blue"].filter((name) => Object.values(state.nodes).find((node) => node.label === name)?.ui?.bypassed !== true);
    expect(states.map(on)).toEqual([["layer_red"], ["layer_green"], ["layer_blue"], ["layer_green"], ["layer_green", "layer_green_glow"]]);
    // A scratch bus: the document is untouched.
    expect(graph()).toBe(before);
  });

  it("after the warm-up, the first switch to every look and mode is handed its plan, the cold compile's byte for byte", async () => {
    const { bus, graph, recall } = await show();
    const memo = createCompileMemo({ capacity: 8, unread: UNREAD });
    for (const state of await all(lookStates({ document: graph(), settings, bus }).states)) memo.compile(request(state));

    for (const [bank, name] of [["$looks", "Blue"], ["$looks", "Green"], ["$modes", "Glow"], ["$looks", "Red"], ["$looks", "Green"]] as const) {
      const shown = await recall(bank, name);
      const answer = memo.compile(request(shown));
      expect({ bank, name, reused: answer.reused }).toEqual({ bank, name, reused: true });
      expect(JSON.stringify(answer.result.compiled)).toBe(JSON.stringify(compileGraphRetaining(request(shown)).compiled));
    }
  });
});
