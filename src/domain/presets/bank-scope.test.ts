import { describe, expect, it } from "vitest";

import { compileGraph } from "@compiler/index.ts";
import { testCapabilities } from "@compiler/test-support.ts";
import { alice, contextFor } from "@domain/commands/test-support.ts";
import { loadProject } from "@domain/project/load.ts";
import { buildProjectFile } from "@domain/project/project-file.ts";
import { testDocument } from "@domain/project/test-support.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument, GraphEdge, GraphNode, ProjectSettings } from "@domain/types/graph.ts";
import { allNodeDefinitions } from "@nodes/definitions/index.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { parsePresetBank, type Preset } from "./bank.ts";
import { serializeCueList } from "./cue-list.ts";
import { planTimelineCues } from "./timeline-cues.ts";
import { presetBankNode, presetSession, type PresetSession } from "./test-support.ts";

/**
 * T1959b — A MODE BANK SCOPED TO ITS LOOK, through the real bus, planner and compiler.
 *
 * The pom-pom show's fault, in its smallest shape: a stack of three Layers (the Leaves look,
 * the Cables look's two branches), a looks bank that switches all three, and a mode bank
 * (Hanging / Tethered) that switches the two cable branches. Unscoped, Tethered recalled
 * while Leaves is shown switches its branch on OVER Leaves — the show measured 121 → 144
 * passes. Scoped to the looks bank, the same press changes neither a switch nor the plan,
 * and the bank remembers Tethered, so the Cables look comes up in it.
 *
 * What each claim protects on stage:
 *  - nothing moves on screen and nothing costs more when a mode is pressed for a look that
 *    is not up (the performer arms the next look's mode during this one);
 *  - the press is not lost: the look comes up in it, and the Panel shows it held;
 *  - inside its look the mode still switches, and one undo takes it back;
 *  - a shot or a cue reaches the same rule as a press, in either order;
 *  - the scope survives a save and a rename, and a broken one is said, not silent;
 *  - a bank with no Scope recalls exactly as before (the twin that keeps the old bug).
 *
 * The picture, on Dawn, is `src/tests/headless/bank-scope.gpu.test.ts`.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

const settings: ProjectSettings = {
  outputResolution: { width: 8, height: 8 },
  workingFormat: "rgba8unorm",
  randomSeed: 1,
  previewLongEdge: 8,
  previewFps: 30,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const node = (id: string, type: string, parameters: GraphNode["parameters"], label: string, bypassed = false): GraphNode => ({
  id,
  type,
  label,
  definitionVersion: 1,
  position: { x: 0, y: 0 },
  parameters,
  ...(bypassed ? { ui: { bypassed: true } } : {}),
});

const edge = (id: string, from: string, to: string, port: string): GraphEdge => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });

const LAYERS = ["layer_leaves", "layer_hanging", "layer_tethered"] as const;

const LOOKS: Preset[] = [
  { name: "Leaves", values: {}, on: { layer_leaves: true, layer_hanging: false, layer_tethered: false } },
  // The look is the ceiling: it shows every branch its mode chooses between.
  { name: "Cables", values: {}, on: { layer_leaves: false, layer_hanging: true, layer_tethered: true } },
];
const CABLES: Preset[] = [
  { name: "Hanging", values: {}, on: { layer_hanging: true, layer_tethered: false } },
  { name: "Tethered", values: {}, on: { layer_hanging: false, layer_tethered: true } },
];

/** Leaves is up; the mode bank was last on Hanging. `scope` is the mode bank's Scope. */
function show(scope: string, extra: Record<string, GraphNode> = {}): GraphDocument {
  const nodes: Record<string, GraphNode> = {
    base: node("base", "solid", { color: [0, 0, 0, 1] }, "solid_base"),
    leaves: node("leaves", "solid", { color: [0, 1, 0, 1] }, "solid_leaves"),
    hanging: node("hanging", "solid", { color: [1, 0, 0, 1] }, "solid_hanging"),
    tethered: node("tethered", "solid", { color: [0, 0, 1, 1] }, "solid_tethered"),
    lLeaves: node("lLeaves", "layer", { picture: "solid_leaves" }, "layer_leaves"),
    lHanging: node("lHanging", "layer", { picture: "solid_hanging" }, "layer_hanging", true),
    lTethered: node("lTethered", "layer", { picture: "solid_tethered" }, "layer_tethered", true),
    out: node("out", "output", {}, "output_main"),
    looks: presetBankNode("looks", "presets_looks", "layer_leaves.@on layer_hanging.@on layer_tethered.@on", LOOKS, { current: "Leaves" }),
    cables: presetBankNode("cables", "presets_cables", "layer_hanging.@on layer_tethered.@on", CABLES, { current: "Hanging", scope }),
    ...extra,
  };
  const edges: Record<string, GraphEdge> = {
    e1: edge("e1", "base", "lLeaves", "below"),
    e2: edge("e2", "lLeaves", "lHanging", "below"),
    e3: edge("e3", "lHanging", "lTethered", "below"),
    e4: edge("e4", "lTethered", "out", "input"),
  };
  return { revision: 1, nodes, edges, groups: {} };
}

/** Which of the three layers are on, by name. */
const on = (run: PresetSession): string[] =>
  LAYERS.filter((label) => Object.values(run.graph().nodes).some((each) => each.label === label && each.ui?.bypassed !== true));

/** The node ids that own a pass in the compiled plan: what the GPU will do. */
function cooked(graph: GraphDocument): string[] {
  const plan = compileGraph({ graph, settings, registry, capabilities: testCapabilities() });
  expect(plan.diagnostics.filter((each) => each.severity === "error")).toEqual([]);
  return [...new Set(plan.passes.flatMap((pass) => ("nodeId" in pass && typeof pass.nodeId === "string" ? [pass.nodeId] : [])))].sort();
}

async function recall(run: PresetSession, bankId: string, name: string): Promise<readonly RuntimeDiagnostic[]> {
  const result = await run.bus.execute("preset.recall", { nodeId: bankId, name }, contextFor(alice));
  expect(result.status, JSON.stringify(result.diagnostics)).toBe("applied");
  return result.diagnostics ?? [];
}

const currentOf = (run: PresetSession, bankId: string): unknown => run.graph().nodes[bankId]?.parameters["current"];
const codes = (diagnostics: readonly RuntimeDiagnostic[]): string[] => diagnostics.map((each) => each.code);

describe("T1959b — a mode recalled while another look is shown", () => {
  it("unscoped (as before this row): Tethered switches its branch on over Leaves and adds its passes", async () => {
    const run = presetSession(show(""), registry);
    const before = cooked(run.graph());
    await recall(run, "cables", "Tethered");
    expect(on(run)).toEqual(["layer_leaves", "layer_tethered"]);
    const after = cooked(run.graph());
    expect(after).toEqual(expect.arrayContaining(["lTethered", "tethered"]));
    expect(after.length).toBeGreaterThan(before.length);
  });

  it("scoped: changes no switch and no pass, is remembered as current, and says why", async () => {
    const run = presetSession(show("presets_looks"), registry);
    const before = cooked(run.graph());
    const said = await recall(run, "cables", "Tethered");
    expect(on(run)).toEqual(["layer_leaves"]);
    expect(cooked(run.graph())).toEqual(before);
    expect(before).not.toContain("tethered");
    expect(currentOf(run, "cables")).toBe("Tethered");
    expect(codes(said)).toEqual(["preset.scope.held"]);
    expect(said[0]?.message).toContain('"layer_tethered"');
    expect(said[0]?.message).toContain('"presets_looks" is on "Leaves"');
  });

  it("the look then comes up in the remembered mode, and keeps it across another look", async () => {
    const run = presetSession(show("presets_looks"), registry);
    await recall(run, "cables", "Tethered");
    await recall(run, "looks", "Cables");
    expect(on(run)).toEqual(["layer_tethered"]);
    // Cables' own row would show both branches; the mode's row is what keeps Hanging off.
    expect(cooked(run.graph())).not.toContain("hanging");
    await recall(run, "looks", "Leaves");
    expect(on(run)).toEqual(["layer_leaves"]);
    await recall(run, "looks", "Cables");
    expect(on(run)).toEqual(["layer_tethered"]);
    // The look's recall laid the mode's row; it did not recall the mode, so current stays.
    expect(currentOf(run, "cables")).toBe("Tethered");
  });
});

describe("T1959b — a mode recalled while its look is shown", () => {
  it("switches between its branches as before, and one undo takes the switch back", async () => {
    const run = presetSession(show("presets_looks"), registry);
    await recall(run, "looks", "Cables");
    expect(on(run)).toEqual(["layer_hanging"]);
    const said = await recall(run, "cables", "Tethered");
    expect(codes(said)).toEqual([]);
    expect(on(run)).toEqual(["layer_tethered"]);
    await run.bus.execute("graph.undo", {}, contextFor(alice));
    expect(on(run)).toEqual(["layer_hanging"]);
    expect(currentOf(run, "cables")).toBe("Hanging");
  });

  it("can switch a branch OFF under its look, never one the look holds off ON", async () => {
    const run = presetSession(show("presets_looks"), registry);
    await recall(run, "looks", "Cables");
    // A hand-written mode that asks for Leaves too: Cables does not show Leaves, so it stays off.
    const greedy = presetBankNode("greedy", "presets_greedy", "", [{ name: "All", values: {}, on: { layer_leaves: true, layer_hanging: false, layer_tethered: true } }], { scope: "presets_looks" });
    const withGreedy = presetSession({ ...run.graph(), nodes: { ...run.graph().nodes, greedy } }, registry);
    await recall(withGreedy, "greedy", "All");
    expect(on(withGreedy)).toEqual(["layer_tethered"]);
  });
});

describe("T1959b — shots and cues reach the same rule", () => {
  const shots = (recalls: NonNullable<Preset["recalls"]>): Record<string, GraphNode> => ({
    shots: presetBankNode("shots", "presets_shots", "", [{ name: "Go", values: {}, recalls }]),
  });

  it.each([
    ["look, then mode", [{ bank: "presets_looks", preset: "Cables" }, { bank: "presets_cables", preset: "Tethered" }]],
    ["mode, then look", [{ bank: "presets_cables", preset: "Tethered" }, { bank: "presets_looks", preset: "Cables" }]],
  ] as const)("a shot recalling %s shows the look in that mode", async (_order, recalls) => {
    const run = presetSession(show("presets_looks", shots(recalls)), registry);
    await recall(run, "shots", "Go");
    expect(on(run)).toEqual(["layer_tethered"]);
    expect(currentOf(run, "cables")).toBe("Tethered");
    expect(currentOf(run, "looks")).toBe("Cables");
  });

  it("a cue list's GO of the mode while Leaves is up holds it, like a press", async () => {
    const list = node("list", "cueList", { cues: serializeCueList({ version: 1, cues: [{ name: "1", bank: "presets_cables", preset: "Tethered" }] }) }, "cuelist_set");
    const run = presetSession(show("presets_looks", { list }), registry);
    const before = cooked(run.graph());
    const go = await run.bus.execute("cue.go", { nodeId: "list" }, contextFor(alice));
    expect(go.status).toBe("applied");
    expect(on(run)).toEqual(["layer_leaves"]);
    expect(cooked(run.graph())).toEqual(before);
    expect(currentOf(run, "cables")).toBe("Tethered");
  });
});

describe("T1959b — a cue list that follows the timeline", () => {
  it("says that a timed cue of a mode bank is composed with the look the document is on", () => {
    const list = node(
      "list",
      "cueList",
      { follow: "timeline", cues: serializeCueList({ version: 1, cues: [{ name: "1", bank: "presets_cables", preset: "Tethered", at: 2 }] }) },
      "cuelist_set",
    );
    const warned = planTimelineCues(show("presets_looks", { list }), registry).warnings.map((each) => each.diagnostic.code);
    expect(warned).toContain("cue.timeline.scope");
    const unscoped = planTimelineCues(show("", { list }), registry).warnings.map((each) => each.diagnostic.code);
    expect(unscoped).not.toContain("cue.timeline.scope");
  });
});

describe("T1959b — the scope is document state", () => {
  it("survives a save and a reopen, and the reopened show still holds the mode", async () => {
    const document = testDocument({ graph: show("presets_looks") });
    const file = buildProjectFile({ document, now: () => document.updatedAt });
    const loaded = loadProject(file.text, { nodes: registry });
    if (!loaded.ok) throw new Error(loaded.reason);
    expect(loaded.document.graph.nodes["cables"]?.parameters["scope"]).toBe("presets_looks");
    const run = presetSession(loaded.document.graph, registry);
    await recall(run, "cables", "Tethered");
    expect(on(run)).toEqual(["layer_leaves"]);
  });

  it("a rename of the look bank carries the scope", async () => {
    const run = presetSession(show("presets_looks"), registry);
    const renamed = await run.bus.execute("node.rename", { nodeId: "looks", label: "presets_scenes" }, contextFor(alice));
    expect(renamed.status).toBe("applied");
    expect(run.graph().nodes["cables"]?.parameters["scope"]).toBe("presets_scenes");
    await recall(run, "cables", "Tethered");
    expect(on(run)).toEqual(["layer_leaves"]);
  });

  it("a scope that names no bank is said, and the bank switches unscoped", async () => {
    const run = presetSession(show("presets_gone"), registry);
    const said = await recall(run, "cables", "Tethered");
    expect(codes(said)).toEqual(["preset.scope.missing"]);
    expect(on(run)).toEqual(["layer_leaves", "layer_tethered"]);
  });
});

describe("T1959b — Store on a scoped bank", () => {
  const tethered = (run: PresetSession): Preset | undefined => {
    const parsed = parsePresetBank(run.graph().nodes["cables"]?.parameters["presets"]);
    return parsed.ok ? parsed.bank.presets.find((preset) => preset.name === "Tethered") : undefined;
  };

  it("does not capture the switches its scope holds off: Tethered stored while Leaves is up is left as it was", async () => {
    const run = presetSession(show("presets_looks"), registry);
    const stored = await run.bus.execute("preset.store", { nodeId: "cables", name: "Tethered" }, contextFor(alice));
    expect(stored.status).toBe("rejected");
    expect(codes(stored.diagnostics ?? [])).toEqual(["preset.scope.store", "preset.store.nothing"]);
    expect(tethered(run)?.on).toEqual({ layer_hanging: false, layer_tethered: true });
  });

  it("inside its look captures the mode as it stands", async () => {
    const run = presetSession(show("presets_looks"), registry);
    await recall(run, "looks", "Cables");
    await recall(run, "cables", "Tethered");
    const stored = await run.bus.execute("preset.store", { nodeId: "cables", name: "Again" }, contextFor(alice));
    expect(stored.status).toBe("applied");
    const parsed = parsePresetBank(run.graph().nodes["cables"]?.parameters["presets"]);
    expect(parsed.ok && parsed.bank.presets.find((preset) => preset.name === "Again")?.on).toEqual({ layer_hanging: false, layer_tethered: true });
  });
});

describe("T1959b — an unscoped document recalls exactly as before", () => {
  it("a bank as an older file holds it (no Scope key) switches on its own, and a look's recall lays no mode", async () => {
    const older = show("");
    const cables = older.nodes["cables"] as GraphNode;
    const { scope: _dropped, ...withoutScope } = cables.parameters;
    const run = presetSession({ ...older, nodes: { ...older.nodes, cables: { ...cables, parameters: withoutScope } } }, registry);
    expect(await recall(run, "cables", "Tethered")).toEqual([]);
    expect(on(run)).toEqual(["layer_leaves", "layer_tethered"]);
    await recall(run, "looks", "Cables");
    // Cables' own row alone: both branches, as before scopes existed.
    expect(on(run)).toEqual(["layer_hanging", "layer_tethered"]);
  });
});
