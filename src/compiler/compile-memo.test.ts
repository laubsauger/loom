import { describe, expect, it } from "vitest";

import { createDomainBus } from "../domain/commands/index.ts";
import { createGraphStore } from "../domain/graph/store.ts";
import { PRESETS_NODE_TYPE } from "../domain/presets/bank.ts";
import { CUE_GO_COMMAND, CUE_LIST_NODE_TYPE } from "../domain/presets/cue-list.ts";
import type { GraphDocument } from "../domain/types/graph.ts";
import type { NodeId } from "../domain/types/ids.ts";
import type { GraphPatchOperation } from "../domain/types/patch.ts";
import { TIER_B_CAPABILITIES } from "../examples/runner.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { compileGraphRetaining } from "./compile.ts";
import { createCompileMemo } from "./compile-memo.ts";
import type { CompileRequest } from "./types.ts";

/**
 * T2008b — A LOOK SWITCHED BACK TO IS HANDED THE PLAN IT HAD, AND IT IS THE COLD COMPILE'S, BYTE FOR BYTE.
 *
 * A look switch in a show is a preset recall that flips nodes on and off (`@on`) and writes
 * values: a structural revision, compiled in full every time (11-14 ms on the pom-pom show),
 * to arrive at a plan the session already had. The memo hands back a held compile when the
 * document says what a held one said. What matters is that this is never a different plan
 * from the one the compiler would make: every answer here is held against a cold
 * `compileGraphRetaining` of the same request, serialised, and every answer that should be a
 * held one is asserted to be one (so a memo that compiled every time would fail too).
 *
 * The document: a Solid under a Layer showing a second Solid, a bank `presets_looks` whose
 * two presets switch the Layer (`layer_b.@on`) and write the first Solid's colour, a cue list
 * over the two, and the Output. Day has the Layer on; Night has it off, so its plan has fewer
 * passes and a different colour.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();
const actor = { actor: { kind: "human" as const, id: "tester" }, projectId: "p", capabilities: [] };
/** What a bank and a cue list write about themselves, as the app hands them to its memo. */
const UNREAD = { [PRESETS_NODE_TYPE]: ["current"], [CUE_LIST_NODE_TYPE]: ["current", "standby"] };

const BANK = JSON.stringify({
  version: 1,
  presets: [
    { name: "Day", values: { solid_a: { color: [1, 0.5, 0, 1] } }, on: { layer_b: true } },
    { name: "Night", values: { solid_a: { color: [0, 0, 0.3, 1] } }, on: { layer_b: false } },
  ],
});
const CUES = JSON.stringify({
  version: 1,
  cues: [
    { name: "1 Day", bank: "presets_looks", preset: "Day" },
    { name: "2 Night", bank: "presets_looks", preset: "Night" },
  ],
});

async function show(extra: GraphPatchOperation[] = []) {
  const store = createGraphStore();
  const { bus } = createDomainBus({ store, registry });
  const apply = async (operations: GraphPatchOperation[]) => {
    const result = await bus.execute("graph.applyPatch", { baseRevision: store.view.getRevision(), operations, label: "edit" }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
    return result.output.createdIds as Record<string, NodeId>;
  };
  const ids = await apply([
    { op: "addNode", ref: "$a", type: "solid", position: { x: 0, y: 0 }, label: "solid_a", parameters: { color: [0.2, 0.2, 0.2, 1] } },
    { op: "addNode", ref: "$b", type: "solid", position: { x: 0, y: 200 }, label: "solid_b", parameters: { color: [0, 1, 0, 1] } },
    { op: "addNode", ref: "$layer", type: "layer", position: { x: 300, y: 0 }, label: "layer_b", parameters: { picture: "solid_b", opacity: 0.5 } },
    { op: "addNode", ref: "$out", type: "output", position: { x: 600, y: 0 }, label: "output_frame" },
    { op: "addNode", ref: "$bank", type: PRESETS_NODE_TYPE, position: { x: 0, y: 400 }, label: "presets_looks", parameters: { targets: "solid_a.color layer_b.@on", presets: BANK } },
    { op: "addNode", ref: "$cues", type: CUE_LIST_NODE_TYPE, position: { x: 300, y: 400 }, label: "cuelist_looks", parameters: { cues: CUES, wrap: true } },
    { op: "connect", source: { nodeId: "$a", portId: "out" }, target: { nodeId: "$layer", portId: "below" } },
    { op: "connect", source: { nodeId: "$layer", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
    ...extra,
  ] as GraphPatchOperation[]);
  const recall = async (name: string): Promise<void> => {
    const result = await bus.execute("preset.recall", { nodeId: ids["$bank"]!, name }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
  };
  const go = async (): Promise<void> => {
    const result = await bus.execute(CUE_GO_COMMAND, { nodeId: ids["$cues"]! }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
  };
  return { ids, graph: (): GraphDocument => store.view.getGraph(), recall, go, apply };
}

const settings = { outputResolution: { width: 64, height: 36 }, workingFormat: "rgba8unorm", randomSeed: 1, previewLongEdge: 192, previewFps: 20, limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 } } as never;
const request = (graph: GraphDocument): CompileRequest => ({ graph, settings, registry, capabilities: TIER_B_CAPABILITIES, sinks: [] });
/** The cold compile's plan, as bytes. */
const cold = (graph: GraphDocument): string => JSON.stringify(compileGraphRetaining(request(graph)).compiled);

describe("T2008b — the compile memo", () => {
  it("a recall back to a look is handed the plan it had, and it is the cold compile's byte for byte; the look between is compiled", async () => {
    const { graph, recall } = await show();
    const memo = createCompileMemo({ capacity: 4, unread: UNREAD });
    await recall("Day");
    const day = memo.compile(request(graph()));
    await recall("Night");
    const nightGraph = graph();
    const night = memo.compile(request(nightGraph));
    await recall("Day");
    const dayAgain = memo.compile(request(graph()));

    expect([day.reused, night.reused, dayAgain.reused]).toEqual([false, false, true]);
    // The switch is real: Night drops the Layer's passes, and its colour is another.
    expect(night.result.compiled.passes.length).toBeLessThan(day.result.compiled.passes.length);
    expect(JSON.stringify(night.result.compiled)).toBe(cold(nightGraph));
    expect(JSON.stringify(dayAgain.result.compiled)).toBe(cold(graph()));
    // Bound to the request it was asked for, so a frame compiler or a rebase over it sees that one.
    const asked = request(graph());
    expect(memo.compile(asked).result.retained?.request).toBe(asked);
  });

  it("a GO from the cue list moves the list's own record and the bank's: the plan is still the held one, and still the cold compile's", async () => {
    const { graph, go } = await show();
    const memo = createCompileMemo({ capacity: 4, unread: UNREAD });
    await go(); // 1 Day
    const day = memo.compile(request(graph()));
    await go(); // 2 Night
    memo.compile(request(graph()));
    await go(); // wraps to 1 Day: the list's current and standby are not what they were
    const before = day.result.compiled;
    const again = memo.compile(request(graph()));
    expect(again.reused).toBe(true);
    expect(again.result.compiled).toBe(before);
    expect(JSON.stringify(again.result.compiled)).toBe(cold(graph()));
  });

  it("a key declared unread that an expression reads is the document's: a document that differs there is compiled", async () => {
    // The Layer's opacity reads the bank's Morph through `op()`, and the memo is told Morph is
    // unread: the expression wins, and the key counts.
    const { graph, apply, ids } = await show();
    await apply([
      { op: "setParameters", nodeId: ids["$layer"]!, parameters: { opacity: { mode: "expression", bindings: { expression: { kind: "expression", source: "op('presets_looks').par.morph + 0.5" }, static: { kind: "static", value: 0.5 } } } } },
    ] as GraphPatchOperation[]);
    const read = createCompileMemo({ capacity: 4, unread: { [PRESETS_NODE_TYPE]: ["morph"] } });
    read.compile(request(graph()));
    await apply([{ op: "setParameters", nodeId: ids["$bank"]!, parameters: { morph: 2 } }] as GraphPatchOperation[]);
    const after = read.compile(request(graph()));
    expect(after.reused).toBe(false);
    expect(JSON.stringify(after.result.compiled)).toBe(cold(graph()));
  });

  it("any other difference is compiled: a value no recall wrote, and a node switched by hand", async () => {
    const { graph, recall, apply, ids } = await show();
    const memo = createCompileMemo({ capacity: 4, unread: UNREAD });
    await recall("Day");
    memo.compile(request(graph()));
    await apply([{ op: "setParameters", nodeId: ids["$b"]!, parameters: { color: [1, 0, 1, 1] } }] as GraphPatchOperation[]);
    const moved = memo.compile(request(graph()));
    expect(moved.reused).toBe(false);
    expect(JSON.stringify(moved.result.compiled)).toBe(cold(graph()));
    // The Layer switched off by hand: Day's values with Night's structure, a state no recall made.
    await apply([{ op: "setNodeUi", nodeId: ids["$layer"]!, ui: { bypassed: true } }] as GraphPatchOperation[]);
    const off = memo.compile(request(graph()));
    expect(off.reused).toBe(false);
    expect(off.result.compiled.passes.length).toBeLessThan(moved.result.compiled.passes.length);
    expect(JSON.stringify(off.result.compiled)).toBe(cold(graph()));
  });

  it("holds at most its capacity, the least recently used going first", async () => {
    const { graph, recall } = await show();
    const memo = createCompileMemo({ capacity: 1, unread: UNREAD });
    await recall("Day");
    memo.compile(request(graph()));
    await recall("Night");
    memo.compile(request(graph()));
    await recall("Day");
    expect(memo.compile(request(graph())).reused).toBe(false);
    expect(memo.size).toBe(1);
  });
});
