import { describe, expect, it } from "vitest";

import { createDomainBus } from "@domain/commands/index.ts";
import { createSequentialIdFactory } from "@domain/graph/ids.ts";
import { createGraphStore } from "@domain/graph/store.ts";
import { serializePresetBank, type Preset } from "@domain/presets/bank.ts";
import type { Actor } from "@domain/types/commands.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { StoredParameter } from "@domain/types/parameters.ts";
import { customWgslNode } from "@nodes/definitions/custom-wgsl.ts";
import { presetsNode } from "@nodes/definitions/presets.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { testNodeDefinitions } from "@nodes/registry/test-nodes.ts";

import { createAgentToolSurface } from "./surface.ts";

/**
 * T1867b — WHAT THE COMMON CALLS COST, PINNED.
 *
 * A day of live authoring through MCP is a few thousand of these results, and each one is
 * read by a model that pays for every byte. The stage is the measured one in small: a
 * Custom WGSL holding 14 KB of source and forty reflected controls, a bank of 19 scenes
 * over those forty keys, sixty nodes with a texture output.
 *
 * Each bound is the measured size plus a little room, so a field added to a result shows
 * up here as a failing number and gets decided on. Beside every default read is the same
 * read asked for in full: the thing that was left out is still reachable, and that it is
 * as big as it was is the reason it is left out.
 */

const AGENT: Actor = { kind: "agent", id: "claude" };
const FIELDS = Array.from({ length: 40 }, (_, index) => `p${index}`);

const SOURCE = [
  "struct Params {",
  ...FIELDS.map((name, index) => `  ${name}: f32, // @default ${index} @range 0 100  Control ${index} of the scene.`),
  "};",
  "@group(0) @binding(0) var inputSampler: sampler;",
  "@group(0) @binding(1) var inputTexture: texture_2d<f32>;",
  "@group(0) @binding(3) var<uniform> params: Params;",
  ...Array.from({ length: 150 }, (_, index) => `fn stage${index}(p: vec2f, t: f32) -> f32 { return sin(p.x * ${index}.0 + t) * cos(p.y * ${index}.5 - t); }`),
  "@fragment",
  "fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {",
  "  return textureSample(inputTexture, inputSampler, uv) * params.p0;",
  "}",
].join("\n");

const SCENES: readonly Preset[] = Array.from({ length: 19 }, (_, scene) => ({
  name: `scene${scene}`,
  values: { wgsl_body: Object.fromEntries(FIELDS.map((name, index) => [name, scene * 100 + index])) },
}));

function node(id: string, type: string, label: string, parameters: Record<string, StoredParameter>): GraphNode {
  return { id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters };
}

function stage() {
  const nodes: GraphNode[] = [
    node("body", "customWgsl", "wgsl_body", {
      source: SOURCE,
      ...Object.fromEntries(FIELDS.map((name, index) => [name, index])),
      p3: { mode: "expression", bindings: { expression: { kind: "expression", source: "op('slider_gain').par.value * 2" }, static: { kind: "static", value: 3 } } },
    }),
    node("bank", "presets", "presets_scenes", { targets: "wgsl_body", presets: serializePresetBank({ version: 1, presets: SCENES }) }),
    ...Array.from({ length: 60 }, (_, index) => node(`solid${index}`, "test.solid", `solid_${index}`, { amount: index })),
  ];
  const initialGraph: GraphDocument = { revision: 0, nodes: Object.fromEntries(nodes.map((each) => [each.id, each])), edges: {}, groups: {} };
  const store = createGraphStore({ ids: createSequentialIdFactory("t"), now: () => "2026-11-28T00:00:00.000Z", initialGraph });
  const registry = createNodeRegistry([...testNodeDefinitions, customWgslNode, presetsNode]).view();
  const { bus } = createDomainBus({ store, registry });
  const surface = createAgentToolSurface({ bus, actor: AGENT, projectId: "p" });
  const size = async (tool: string, input: Record<string, unknown>): Promise<number> => {
    const outcome = await surface.callTool(tool, input);
    expect(outcome.status, `${tool}: ${outcome.diagnostics.map((each) => each.message).join("; ")}`).toBe("ok");
    return JSON.stringify(outcome).length;
  };
  return { surface, size, store };
}

describe("T1867b — the size of the common results", () => {
  it("the fixture is the measured case: a 14 KB shader and a 10 KB bank", () => {
    expect(SOURCE.length).toBeGreaterThan(14_000);
    expect(serializePresetBank({ version: 1, presets: SCENES }).length).toBeGreaterThan(10_000);
  });

  it("get_node leaves the shader out and names it; the source comes back when asked for", async () => {
    const { surface, size } = stage();
    const terse = await surface.callTool("get_node", { nodeId: "body", includeParameters: true });
    const view = (terse.data as { node: { parameters: Record<string, unknown>; withheld?: Record<string, { length: number; hash: string }> } }).node;
    expect(view.parameters["source"]).toBeUndefined();
    expect(view.withheld).toEqual({ source: { length: SOURCE.length, hash: expect.stringMatching(/^[0-9a-f]{8}$/) } });
    // Every short value is still there, envelopes included.
    expect(view.parameters["p7"]).toBe(7);
    expect(view.parameters["p3"]).toMatchObject({ mode: "expression" });

    const whole = await surface.callTool("get_node", { nodeId: "body", include: ["source"] });
    expect((whole.data as { node: { parameters: Record<string, unknown> } }).node.parameters["source"]).toBe(SOURCE);

    const full = await size("get_node", { nodeId: "body", include: ["source"] });
    const fewer = await size("get_node", { nodeId: "body" });
    expect(full - fewer).toBeGreaterThan(14_000);
  });

  it("parameters: [keys] returns exactly those values, whole, whatever their length", async () => {
    const { surface } = stage();
    const one = await surface.callTool("get_node", { nodeId: "body", parameters: ["p7", "source"] });
    const view = (one.data as { node: { parameters: Record<string, unknown>; withheld?: unknown } }).node;
    expect(view.parameters).toEqual({ p7: 7, source: SOURCE });
    expect(view.withheld).toBeUndefined();

    const bank = await surface.callTool("get_node", { nodeId: "bank" });
    const bankView = (bank.data as { node: { parameters: Record<string, unknown>; withheld?: Record<string, { length: number }> } }).node;
    // A bank's JSON is long, not WGSL: withheld by default and with `source`, returned by key.
    expect(bankView.parameters["presets"]).toBeUndefined();
    expect(bankView.parameters["targets"]).toBe("wgsl_body");
    expect(bankView.withheld?.["presets"]?.length).toBeGreaterThan(10_000);
    const asked = await surface.callTool("get_node", { nodeId: "bank", parameters: ["presets"] });
    expect((asked.data as { node: { parameters: Record<string, string> } }).node.parameters["presets"]).toContain("scene18");
  });

  it("get_graph {includeParameters} over the document costs neither the shader nor the bank", async () => {
    const { size } = stage();
    const terse = await size("get_graph", { includeParameters: true });
    const withSource = await size("get_graph", { include: ["source"] });
    expect(withSource - terse).toBeGreaterThan(14_000);
    expect(terse).toBeLessThan(11_600);
    // One value off one node: what reading a number used to cost 14 KB for.
    expect(await size("get_graph", { nodeIds: ["body"], parameters: ["p7"] })).toBeLessThan(420);
  });

  it("get_project_summary counts the texture outputs and lists them on request", async () => {
    const { surface, size } = stage();
    const summary = await surface.callTool("get_project_summary", {});
    const data = summary.data as { textureOutputs?: unknown[]; textureOutputCount: number };
    expect(data.textureOutputs).toBeUndefined();
    expect(data.textureOutputCount).toBe(61);
    const listed = await surface.callTool("get_project_summary", { include: ["outputs"] });
    expect((listed.data as { textureOutputs: unknown[] }).textureOutputs).toHaveLength(61);
    expect(await size("get_project_summary", {})).toBeLessThan(600);
    expect((await size("get_project_summary", { include: ["outputs"] })) - (await size("get_project_summary", {}))).toBeGreaterThan(2_000);
  });

  it("recall_preset reports forty applied keys as a number", async () => {
    const { surface, size, store } = stage();
    const terse = await size("recall_preset", { nodeId: "bank", name: "scene5" });
    expect(store.view.getGraph().nodes["body"]?.parameters["p7"]).toBe(507);
    const verbose = await surface.callTool("recall_preset", { nodeId: "bank", name: "scene6", verbose: true });
    expect((verbose.data as { applied: string[] }).applied).toHaveLength(40);
    expect(terse).toBeLessThan(330);
    expect(JSON.stringify(verbose).length - terse).toBeGreaterThan(400);
  });

  it("get_bindings lists what is driven, with its source and no values", async () => {
    const { surface, size } = stage();
    const bindings = await surface.callTool("get_bindings", {});
    expect(bindings.data).toEqual({
      nodes: [
        {
          nodeId: "body",
          name: "wgsl_body",
          type: "customWgsl",
          parameters: { p3: { mode: "expression", source: "op('slider_gain').par.value * 2" } },
        },
      ],
      count: 1,
    });
    expect((await surface.callTool("get_bindings", { nodeIds: ["bank"] })).data).toEqual({ nodes: [], count: 0 });
    expect(await size("get_bindings", {})).toBeLessThan(330);
  });

  it("pins the default size of each common call (measured 2026-11-28, with a little room)", async () => {
    const { size } = stage();
    // Before T1867b: 25 380. The 40 reflected controls' schema is most of what is left.
    expect(await size("get_node", { nodeId: "body" })).toBeLessThan(6_300);
    // One number off the shader node, with its schema entry.
    expect(await size("get_node", { nodeId: "body", parameters: ["p7"] })).toBeLessThan(1_050);
    // Before: 38 500 (the shader and the bank both whole).
    expect(await size("get_graph", { includeParameters: true })).toBeLessThan(11_600);
    expect(await size("get_graph", { nodeIds: ["body"], parameters: ["p7"] })).toBeLessThan(330);
    // Before: 2 752.
    expect(await size("get_project_summary", {})).toBeLessThan(600);
    // Before: 877.
    expect(await size("recall_preset", { nodeId: "bank", name: "scene5" })).toBeLessThan(270);
    expect(await size("get_bindings", {})).toBeLessThan(140);
    // T1868b. Before: 13 887 (every key of every preset). Now a count per preset.
    expect(await size("list_presets", {})).toBeLessThan(2_300);
    // Changing one value of one scene. Before: the 10 KB bank resent through set_parameters.
    const edit = { nodeId: "bank", name: "scene5", values: { "wgsl_body.p7": 1 } };
    expect(JSON.stringify(edit).length).toBeLessThan(80);
    expect(await size("update_preset", edit)).toBeLessThan(520);
  });
});
