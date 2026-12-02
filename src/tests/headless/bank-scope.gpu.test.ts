import { Buffer } from "node:buffer";

import { beforeAll, describe, expect, it } from "vitest";

import { presetBankNode, presetSession, type PresetSession } from "../../domain/presets/test-support.ts";
import type { Preset } from "../../domain/presets/bank.ts";
import type { GraphDocument, GraphEdge, GraphNode, ProjectSettings } from "../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { renderHeadless } from "./render-harness.ts";

/**
 * T1959b — THE PICTURE WHEN A MODE IS PRESSED FOR A LOOK THAT IS NOT UP, on Dawn.
 *
 * The pom-pom show's fault in its smallest shape: Layers for the Leaves look (green) and the
 * Cables look's two branches (Hanging red, Tethered blue), a looks bank and a Hanging /
 * Tethered mode bank. The presses go through the real `preset.recall` on the real bus; each
 * picture is the document after them, compiled and rendered on the GPU and read back.
 *
 *  - Unscoped (the fault): Tethered pressed under Leaves draws its branch over Leaves.
 *  - Scoped to the looks bank: the same press leaves the picture byte-identical, and the
 *    plan its pass count; then the Cables look comes up in Tethered, the mode remembered.
 *
 * Every expected picture is a render of the same stack, never a colour restated here (§V147).
 * `src/domain/presets/bank-scope.test.ts` holds the switches, shots, cues, Store and save.
 */

let dawnError: string | undefined;
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
}, 60_000);

const settings: ProjectSettings = {
  outputResolution: { width: 8, height: 8 },
  workingFormat: "rgba8unorm",
  randomSeed: 1,
  previewLongEdge: 8,
  previewFps: 30,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const registry = createNodeRegistry(allNodeDefinitions).view();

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

const LOOKS: Preset[] = [
  { name: "Leaves", values: {}, on: { layer_leaves: true, layer_hanging: false, layer_tethered: false } },
  { name: "Cables", values: {}, on: { layer_leaves: false, layer_hanging: true, layer_tethered: true } },
];
const CABLES: Preset[] = [
  { name: "Hanging", values: {}, on: { layer_hanging: true, layer_tethered: false } },
  { name: "Tethered", values: {}, on: { layer_hanging: false, layer_tethered: true } },
];

/** Leaves up, the mode bank last on Hanging; `scope` is the mode bank's Scope. */
function stack(scope: string): GraphDocument {
  return {
    revision: 1,
    groups: {},
    nodes: {
      base: node("base", "solid", { color: [0, 0, 0, 1] }, "solid_base"),
      leaves: node("leaves", "solid", { color: [0, 1, 0, 1] }, "solid_leaves"),
      hanging: node("hanging", "solid", { color: [1, 0, 0, 1] }, "solid_hanging"),
      tethered: node("tethered", "solid", { color: [0, 0, 1, 1] }, "solid_tethered"),
      lLeaves: node("lLeaves", "layer", { picture: "solid_leaves" }, "layer_leaves"),
      lHanging: node("lHanging", "layer", { picture: "solid_hanging" }, "layer_hanging", true),
      lTethered: node("lTethered", "layer", { picture: "solid_tethered" }, "layer_tethered", true),
      out: node("out", "output", {}, "output_main"),
      looks: presetBankNode("looks", "presets_looks", "", LOOKS, { current: "Leaves" }),
      cables: presetBankNode("cables", "presets_cables", "", CABLES, { current: "Hanging", scope }),
    },
    edges: {
      e1: edge("e1", "base", "lLeaves", "below"),
      e2: edge("e2", "lLeaves", "lHanging", "below"),
      e3: edge("e3", "lHanging", "lTethered", "below"),
      e4: edge("e4", "lTethered", "out", "input"),
    },
  };
}

/** The document as it now stands, rendered on Dawn: its bytes and its pass count. */
async function picture(run: PresetSession): Promise<{ readonly bytes: Buffer; readonly passes: number }> {
  const result = await renderHeadless({ host: nodeGpuHost(), graph: run.graph(), settings, frames: 1, capture: [0], outputNodeId: "out" });
  expect(result.diagnostics.filter((each) => each.severity === "error")).toEqual([]);
  return { bytes: Buffer.from(result.frames[0]!.bytes), passes: result.plan.passes.length };
}

describe("T1959b — a mode pressed for a look that is not up, on Dawn", () => {
  it("unscoped draws the mode's branch over the look shown; scoped changes neither the picture nor the passes, and the look comes up in it", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn did not start, so the picture is unverified: ${dawnError}`);

    // THE FAULT, kept by a bank with no Scope: the blue branch over Leaves, at a cost.
    const unscoped = presetSession(stack(""), registry);
    const leaves = await picture(unscoped);
    await unscoped.recall("cables", "Tethered");
    const over = await picture(unscoped);
    expect(Buffer.compare(over.bytes, leaves.bytes)).not.toBe(0);
    expect(over.passes).toBeGreaterThan(leaves.passes);

    // SCOPED: the same press, and the picture is Leaves byte for byte, at the same cost.
    const scoped = presetSession(stack("presets_looks"), registry);
    expect(Buffer.compare((await picture(scoped)).bytes, leaves.bytes)).toBe(0);
    await scoped.recall("cables", "Tethered");
    const held = await picture(scoped);
    expect(Buffer.compare(held.bytes, leaves.bytes)).toBe(0);
    expect(held.passes).toBe(leaves.passes);

    // The Cables look comes up in Tethered: the blue branch alone, which is what the
    // unscoped press drew over Leaves (each layer is opaque, so the top one is the picture).
    await scoped.recall("looks", "Cables");
    const cables = await picture(scoped);
    expect(Buffer.compare(cables.bytes, over.bytes)).toBe(0);

    // And Hanging, pressed inside the look, is a third picture: the mode still switches there.
    await scoped.recall("cables", "Hanging");
    const hanging = await picture(scoped);
    expect(new Set([leaves, cables, hanging].map((each) => each.bytes.toString("hex"))).size).toBe(3);
  }, 120_000);
});
