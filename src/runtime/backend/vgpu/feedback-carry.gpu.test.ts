import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1853b — A FEEDBACK LOOP KEEPS ITS STATE ACROSS A PLAN REBUILD THAT DOES NOT REDEFINE IT.
 *
 * The literal shape from `projects/dancer-mapping`: a `feedback` node naming its `source`,
 * and a Custom WGSL · Multi that reads it on More. The loop COUNTS: each frame its shader
 * adds one byte to what the Feedback held, so the byte read back is the number of frames
 * the state has lived through. A loop that restarted reads 1 on the frame after the edit;
 * one that continued reads N + 1. Exact bytes (§V147).
 *
 * Beside it runs a branch the loop never reads (`side` → `wgsl_side`), joined to the loop
 * only at the Add in front of the output. Every "keeps" case edits that branch, or the
 * loop's own shader text; every "drops" case changes what the state IS.
 */

const COUNT = (step: number): string => `@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@group(0) @binding(4) var inputTexture1: texture_2d<f32>;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let seed = textureSampleLevel(inputTexture, inputSampler, uv, 0.0);
  let held = textureLoad(inputTexture1, vec2i(uv * vec2f(textureDimensions(inputTexture1))), 0);
  let next = (round(held.r * 255.0) + ${step}.0) / 255.0 + seed.r;
  return vec4f(next, next, next, 1.0);
}`;

const SIDE = (gain: string): string => `@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSampleLevel(inputTexture, inputSampler, uv, 0.0) * ${gain};
}`;

interface Shape {
  /** The loop shader's increment per frame. */
  readonly step?: number;
  readonly sideGain?: string;
  readonly sideBypassed?: boolean;
  /** One more node on the side branch, between `wgsl_side` and the Add. */
  readonly extraNode?: boolean;
  /** The Feedback's `reset` state. */
  readonly reset?: boolean;
  /** Which node the Feedback records. */
  readonly source?: string;
  readonly size?: number;
}

const registry = createNodeRegistry(allNodeDefinitions).view();

function plan(shape: Shape = {}) {
  const node = (id: string, type: string, label: string, parameters: Record<string, unknown>, ui?: Record<string, unknown>) => ({
    id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, ...(ui === undefined ? {} : { ui }),
  });
  const edge = (id: string, from: string, to: string, port: string) => ({
    id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port },
  });
  const size = shape.size ?? 8;
  const compiled = compileGraph({
    graph: {
      revision: 1,
      nodes: {
        seed: node("seed", "solid", "solid_seed", { color: [0, 0, 0, 1] }),
        held: node("held", "feedback", "feedback_count", {
          source: shape.source ?? "wgsl_count", persistence: 1, clearColor: [0, 0, 0, 0], substeps: 1, reset: shape.reset === true,
        }),
        count: node("count", "customWgslMulti", "wgsl_count", { source: COUNT(shape.step ?? 1) }),
        side: node("side", "solid", "solid_side", { color: [0, 0, 0, 1] }),
        sideFx: node("sideFx", "customWgsl", "wgsl_side", { source: SIDE(shape.sideGain ?? "1.0") }, shape.sideBypassed === true ? { bypassed: true } : undefined),
        ...(shape.extraNode === true ? { extra: node("extra", "level", "level_extra", {}) } : {}),
        mix: node("mix", "add", "add_mix", {}),
        out: node("out", "output", "output_main", {}),
      },
      edges: {
        e1: edge("e1", "seed", "count", "input"),
        e2: edge("e2", "held", "count", "more"),
        e3: edge("e3", "side", "sideFx", "input"),
        ...(shape.extraNode === true
          ? { e4a: edge("e4a", "sideFx", "extra", "input"), e4b: edge("e4b", "extra", "mix", "in2") }
          : { e4: edge("e4", "sideFx", "mix", "in2") }),
        e5: edge("e5", "count", "mix", "in1"),
        e6: edge("e6", "mix", "out", "input"),
      },
      groups: {},
    } as never,
    settings: {
      outputResolution: { width: size, height: size },
      workingFormat: "rgba8unorm",
      randomSeed: 7,
      previewLongEdge: 192,
      previewFps: 20,
      limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
    } as never,
    registry,
    capabilities: {
      tier: "B",
      features: [],
      formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
      timestampQuery: false,
      limits: { maxTextureDimension2D: 8192 },
    } as never,
  });
  expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return compiled;
}

/** Runs `before` for `frames` frames, installs `after`, runs `more` (one) more, and reads the count. */
async function countAfter(frames: number, before: Shape, after: Shape, between?: (backend: ReturnType<typeof createVgpuBackend>) => void, more = 1): Promise<number> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  try {
    await backend.initialize({});
    let frameIndex = 0;
    const step = (compiled: Awaited<ReturnType<typeof backend.compile>>, size: number): void => {
      backend.render(compiled, {
        frame: { timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "offline", randomSeed: 7 },
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [size, size],
      } as never);
      frameIndex += 1;
    };
    const first = await backend.compile(plan(before));
    for (let frame = 0; frame < frames; frame += 1) step(first, before.size ?? 8);
    // The premise: the state really did count, or "continued" below would mean nothing.
    expect((await backend.readOutput("target:count:out")).bytes[0]).toBe(frames * (before.step ?? 1));
    between?.(backend);
    const second = await backend.compile(plan(after));
    for (let frame = 0; frame < more; frame += 1) step(second, after.size ?? 8);
    return (await backend.readOutput("target:count:out")).bytes[0]!;
  } finally {
    backend.dispose();
  }
}

const N = 5;

describe("a feedback loop keeps its state across a rebuild that does not redefine it (T1853b)", () => {
  it("switching an unrelated node off (a preset's `on` row, §T1770b) continues the count", async () => {
    expect(await countAfter(N, {}, { sideBypassed: true })).toBe(N + 1);
  }, 120_000);

  it("switching it back on continues the count", async () => {
    expect(await countAfter(N, { sideBypassed: true }, {})).toBe(N + 1);
  }, 120_000);

  it("a shader edit on an unrelated node continues the count", async () => {
    expect(await countAfter(N, {}, { sideGain: "0.5" })).toBe(N + 1);
  }, 120_000);

  it("adding and wiring an unrelated node continues the count", async () => {
    expect(await countAfter(N, {}, { extraNode: true })).toBe(N + 1);
  }, 120_000);

  it("a shader edit on the loop's OWN source continues from the state it held: the new text runs on the old count", async () => {
    // 5 frames of +1, then one frame of the edited shader's +3: 8, not 3.
    expect(await countAfter(N, {}, { step: 3 })).toBe(N + 3);
  }, 120_000);
});

describe("and drops it when what the state IS changed (T1853b, §V22)", () => {
  it("a resolution change restarts from the clear colour", async () => {
    expect(await countAfter(N, {}, { size: 16 })).toBe(1);
  }, 120_000);

  it("the Feedback's `reset` holds the loop at its clear colour", async () => {
    // A value, not a rebuild: the node writes its clear colour from this frame on, the loop
    // reads that one frame later (the Feedback is a one-frame delay) and stays there.
    expect(await countAfter(N, {}, { reset: true }, undefined, 3)).toBe(1);
  }, 120_000);

  it("a scoped reset (`reset_feedback`, the node's Reset Pulse) restarts it", async () => {
    expect(await countAfter(N, {}, {}, (backend) => backend.resetTemporalHistory(["pingpong:held:out"]))).toBe(1);
  }, 120_000);

  it("re-pointing `source` at another node restarts it", async () => {
    // The Feedback now records the side branch (black), so the loop reads 0 and writes 1.
    expect(await countAfter(N, {}, { source: "wgsl_side" })).toBe(1);
  }, 120_000);
});
