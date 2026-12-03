import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { createDomainBus } from "../domain/commands/index.ts";
import { createComponentSystem } from "../domain/components/index.ts";
import { graphChannelResolver } from "../domain/channels/graph-channels.ts";
import { createGraphStore } from "../domain/graph/store.ts";
import { isParameterSlot } from "../domain/parameters/slots.ts";
import { PRESETS_NODE_TYPE } from "../domain/presets/bank.ts";
import { CUE_GO_COMMAND, CUE_LIST_NODE_TYPE } from "../domain/presets/cue-list.ts";
import { loadProject } from "../domain/project/index.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { NodeId } from "../domain/types/ids.ts";
import type { GraphPatchOperation } from "../domain/types/patch.ts";
import { TIER_B_CAPABILITIES } from "../examples/runner.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { compileGraphRetaining } from "./compile.ts";
import { createCompileMemo } from "./compile-memo.ts";
import { flattenComponents } from "./flatten.ts";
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
  return { ids, graph: (): GraphDocument => store.view.getGraph(), recall, go, apply, bus };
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

/**
 * T2009b — A LOOK UNDER ANOTHER COLOURWAY IS THE HELD LOOK REBASED, AND IT IS THE COLD COMPILE'S, BYTE FOR BYTE.
 *
 * The pom-pom show's colourway bank carries its values from look to look, so a look recalled
 * after another colourway is a document no held compile says, and was compiled in full (20 ms)
 * although the memo held that look's structure. The memo now rebases the held compile onto the
 * new values. What must hold is that the answer IS the cold compile, so every answer below is
 * held against a cold `compileGraphRetaining` of the same request, serialised; and that it was
 * a rebase (the held structure's passes kept), so a memo that compiled every time fails too.
 *
 * The document is the one above with a colourway bank `presets_colour` that the looks never
 * write: it sets the second Solid's colour and a Constant that the Layer's opacity reads
 * through an EXPRESSION, so the rebase must follow a read that no wire carries (the values
 * lane leaves such a read to the frame; a plan handed out as a compile cannot).
 */
const COLOURS = JSON.stringify({
  version: 1,
  presets: [
    { name: "Warm", values: { solid_b: { color: [1, 0.4, 0.1, 1] }, constant_tint: { value: 0.25 } } },
    { name: "Cool", values: { solid_b: { color: [0.1, 0.4, 1, 1] }, constant_tint: { value: 0.75 } } },
  ],
});

const opacityReadsTint = { mode: "expression", bindings: { expression: { kind: "expression", source: "op('constant_tint').par.value" }, static: { kind: "static", value: 0.5 } } };

async function colourShow() {
  const opened = await show([
    { op: "addNode", ref: "$tint", type: "constant", position: { x: 0, y: 600 }, label: "constant_tint", parameters: { value: 0.5 } },
    { op: "addNode", ref: "$colour", type: PRESETS_NODE_TYPE, position: { x: 300, y: 600 }, label: "presets_colour", parameters: { targets: "solid_b.color constant_tint.value", presets: COLOURS } },
  ] as GraphPatchOperation[]);
  await opened.apply([{ op: "setParameters", nodeId: opened.ids["$layer"]!, parameters: { opacity: opacityReadsTint } }] as GraphPatchOperation[]);
  const colour = async (name: string): Promise<void> => {
    const result = await opened.bus.execute("preset.recall", { nodeId: opened.ids["$colour"]!, name }, actor);
    expect(result.status, JSON.stringify(result.diagnostics).slice(0, 400)).toBe("applied");
  };
  return { ...opened, colour };
}

const system = createComponentSystem(registry);
const catalogue = system.components.view();
/** The request the app builds: with the flattening of the document in hand (what a rebase compares). */
const flatRequest = (graph: GraphDocument): CompileRequest => ({
  graph,
  settings,
  registry: system.nodes,
  capabilities: TIER_B_CAPABILITIES,
  components: catalogue,
  flattened: flattenComponents({ graph, registry: system.nodes, components: catalogue }),
  sinks: [],
});
const coldOf = (asked: CompileRequest): string => JSON.stringify(compileGraphRetaining(asked).compiled);

describe("T2009b — the memo rebases a held look onto the values it inherits", () => {
  it("a look under another colourway is the held look rebased, byte for byte the cold compile, the Layer's expression read included", async () => {
    const { graph, recall, colour } = await colourShow();
    const memo = createCompileMemo({ capacity: 8, unread: UNREAD });
    await recall("Day");
    const day = memo.compile(flatRequest(graph()));
    await colour("Warm");
    const asked = flatRequest(graph());
    const warm = memo.compile(asked);

    expect([day.reused, day.rebased, warm.reused, warm.rebased]).toEqual([false, false, false, true]);
    expect(JSON.stringify(warm.result.compiled)).toBe(coldOf(asked));
    // The colour reached the plan: the Layer's opacity (read through the expression) and the
    // second Solid's colour are not what Day held, so a stale splice would fail the line above.
    expect(JSON.stringify(warm.result.compiled)).not.toBe(JSON.stringify(day.result.compiled));
    // The held structure was kept: a pass of a node the colourway does not reach is Day's own object.
    const solidA = Object.values(graph().nodes).find((node) => node.label === "solid_a")!.id;
    const untouched = day.result.compiled.passes.find((pass) => (pass as { nodeId?: string }).nodeId === solidA);
    expect(untouched).toBeDefined();
    expect(warm.result.compiled.passes).toContain(untouched);
    expect(warm.result.retained?.request).toBe(asked);
  });

  it("another look is never a rebase of this one; under the next colourway each look rebases its own held structure", async () => {
    const { graph, recall, colour } = await colourShow();
    const memo = createCompileMemo({ capacity: 8, unread: UNREAD });
    const step = async (move: () => Promise<void>): Promise<{ reused: boolean; rebased: boolean }> => {
      await move();
      const asked = flatRequest(graph());
      const answer = memo.compile(asked);
      expect(JSON.stringify(answer.result.compiled)).toBe(coldOf(asked));
      return { reused: answer.reused, rebased: answer.rebased };
    };
    expect(await step(() => recall("Day"))).toEqual({ reused: false, rebased: false });
    expect(await step(() => colour("Warm"))).toEqual({ reused: false, rebased: true });
    // Night switches the Layer off: another structure, compiled in full though its values are near.
    expect(await step(() => recall("Night"))).toEqual({ reused: false, rebased: false });
    expect(await step(() => recall("Day"))).toEqual({ reused: true, rebased: false });
    expect(await step(() => colour("Cool"))).toEqual({ reused: false, rebased: true });
    expect(await step(() => recall("Night"))).toEqual({ reused: false, rebased: true });
  });

  it("a bank that moves a fixed Switch's index is compiled in full: the index chooses which input the plan holds", async () => {
    // T1882b splices a fixed Switch into a wire to the input it shows before any node compiles,
    // so its index is structure though it is a number; a rebase would keep the held input.
    const store = createGraphStore();
    const { bus } = createDomainBus({ store, registry });
    const picks = JSON.stringify({ version: 1, presets: [{ name: "A", values: { switch_pick: { index: 0 } } }, { name: "B", values: { switch_pick: { index: 1 } } }] });
    const built = await bus.execute(
      "graph.applyPatch",
      {
        baseRevision: store.view.getRevision(),
        label: "switch",
        operations: [
          { op: "addNode", ref: "$a", type: "solid", position: { x: 0, y: 0 }, label: "solid_a", parameters: { color: [1, 0, 0, 1] } },
          { op: "addNode", ref: "$b", type: "solid", position: { x: 0, y: 200 }, label: "solid_b", parameters: { color: [0, 0, 1, 1] } },
          { op: "addNode", ref: "$switch", type: "switch", position: { x: 300, y: 0 }, label: "switch_pick", parameters: { index: 0 } },
          { op: "addNode", ref: "$out", type: "output", position: { x: 600, y: 0 }, label: "output_frame" },
          { op: "addNode", ref: "$bank", type: PRESETS_NODE_TYPE, position: { x: 0, y: 400 }, label: "presets_pick", parameters: { targets: "switch_pick.index", presets: picks } },
          { op: "connect", source: { nodeId: "$a", portId: "out" }, target: { nodeId: "$switch", portId: "inputs" } },
          { op: "connect", source: { nodeId: "$b", portId: "out" }, target: { nodeId: "$switch", portId: "inputs" } },
          { op: "connect", source: { nodeId: "$switch", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
        ],
      },
      actor,
    );
    expect(built.status).toBe("applied");
    const bank = (built.output.createdIds as Record<string, NodeId>)["$bank"]!;
    const memo = createCompileMemo({ capacity: 4, unread: UNREAD });
    await bus.execute("preset.recall", { nodeId: bank, name: "A" }, actor);
    const a = memo.compile(flatRequest(store.view.getGraph()));
    await bus.execute("preset.recall", { nodeId: bank, name: "B" }, actor);
    const asked = flatRequest(store.view.getGraph());
    const b = memo.compile(asked);
    expect(b.rebased).toBe(false);
    expect(JSON.stringify(b.result.compiled)).toBe(coldOf(asked));
    // And B shows the other Solid: the plans differ in which fill they hold.
    expect(JSON.stringify(b.result.compiled.passes)).not.toBe(JSON.stringify(a.result.compiled.passes));
  });
});

/**
 * T2009b — DERIVED, NOT LISTED: every movable stored value of three shipped examples, moved in
 * turn, each on top of the last, through the memo; every answer the cold compile's, byte for
 * byte. A value the compile reads anywhere but a node's own passes (a row, a diagnostic, a
 * splice, a count) is found here as a rebase that is not the cold plan, whichever node holds it.
 */
function openExample(fileName: string) {
  const text = readFileSync(new URL(`../../examples/${fileName}`, import.meta.url), "utf8");
  const opened = createComponentSystem(registry);
  const loaded = loadProject(text, { nodes: opened.nodes });
  if (!loaded.ok) throw new Error(`${fileName} does not load`);
  for (const definition of loaded.components) opened.components.register(definition);
  const components = opened.components.view();
  const channels = graphChannelResolver(flattenComponents({ graph: loaded.document.graph, registry: opened.nodes, components }).graph, opened.nodes);
  const requestFor = (graph: GraphDocument): CompileRequest => ({
    graph,
    settings: loaded.document.settings,
    registry: opened.nodes,
    capabilities: TIER_B_CAPABILITIES,
    components,
    flattened: flattenComponents({ graph, registry: opened.nodes, components }),
    resolution: { channels },
  });
  return { graph: loaded.document.graph, requestFor };
}

/** The stored literal moved a little, as a recall moves it; undefined for anything else. */
function nudged(stored: unknown): unknown {
  const literal = isParameterSlot(stored) ? (stored.bindings.static?.kind === "static" ? stored.bindings.static.value : undefined) : stored;
  let next: unknown;
  if (typeof literal === "number") next = literal === 0 ? 0.125 : literal * 1.0625 + 0.03125;
  else if (typeof literal === "boolean") next = !literal;
  else if (Array.isArray(literal) && literal.length > 0 && literal.every((entry) => typeof entry === "number")) next = literal.map((entry) => entry + 0.0625);
  else return undefined;
  return isParameterSlot(stored) ? { ...stored, bindings: { ...stored.bindings, static: { kind: "static", value: next } } } : next;
}

describe("T2009b: every rebase the memo hands out is the cold compile", () => {
  for (const fileName of ["E13-Prism.loom.json", "E79-Crucible.loom.json", "E81-Phone-Desk.loom.json"]) {
    it(`${fileName}: every movable stored value, each on top of the last`, () => {
      const { graph: first, requestFor } = openExample(fileName);
      const memo = createCompileMemo({ capacity: 2, unread: UNREAD });
      let graph = first;
      let previous = JSON.stringify(memo.compile(requestFor(graph)).result.compiled);
      let rebased = 0;
      let moved = 0;
      let full = 0;
      for (const nodeId of Object.keys(graph.nodes).sort() as NodeId[]) {
        for (const key of Object.keys(graph.nodes[nodeId]!.parameters).sort()) {
          const stored = nudged(graph.nodes[nodeId]!.parameters[key]);
          if (stored === undefined) continue;
          const node = graph.nodes[nodeId]!;
          const next: GraphDocument = { ...graph, revision: graph.revision + 1, nodes: { ...graph.nodes, [nodeId]: { ...node, parameters: { ...node.parameters, [key]: stored as GraphNode["parameters"][string] } } } };
          const asked = requestFor(next);
          const answer = memo.compile(asked);
          const cold = compileGraphRetaining(asked);
          const plan = JSON.stringify(answer.result.compiled);
          expect(plan, `${fileName} ${nodeId}.${key} (${answer.rebased ? "rebased" : "compiled"})`).toBe(JSON.stringify(cold.compiled));
          if (answer.rebased) {
            rebased += 1;
            if (plan !== previous) moved += 1;
          } else full += 1;
          // A move that breaks the plan (a count out of its range) is not kept: the walk goes on from before it.
          if (!cold.compiled.ok) continue;
          graph = next;
          previous = plan;
        }
      }
      // Not vacuous: rebases were handed out, and they were other plans than the one before.
      expect({ rebased: rebased > 0, moved: moved > 0 }, `rebased ${String(rebased)}, moved ${String(moved)}, compiled ${String(full)}`).toEqual({ rebased: true, moved: true });
    });
  }
});
