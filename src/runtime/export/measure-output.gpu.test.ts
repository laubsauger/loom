import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { CompiledGraph } from "../../compiler/types.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import { nodeGpuHost, probeDawn } from "../backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../backend/vgpu/vgpu-backend.ts";
import { SHARED_UNIFORMS_WGSL } from "../backend/shared-uniforms.ts";
import { createAgentPorts } from "./agent-ports.ts";
import { ExportDiagnosticCode, ExportError } from "./types.ts";

/**
 * T1869b on a REAL device: MOTION READ AS NUMBERS WHILE THE LOOP RUNS (§V147, §V7).
 *
 * The owner's agent judged flicker from window captures and a paused transport. What has
 * to be true for the numbers to replace that, each asserted as an exact value:
 *
 *  - a source that alternates two known colours per frame reads the exact difference, and
 *    the same source sampled every second frame reads none (so the number follows the
 *    frames, not the call);
 *  - a still source reads 0;
 *  - a region restricts every number to that part of the picture;
 *  - an output that stores display values is measured in linear light, like every other;
 *  - a sample is attributed to the frame it was taken from while frames keep rendering
 *    behind the read, which is the case a paused read never met;
 *  - the tile is what crosses the bus: a full-frame read of the same playing output is
 *    still refused (§V7), and every tile read is counted.
 *
 * The output is 256 × 144 float, so every sample goes through the GPU box average to
 * 128 × 72. The colours are sums of powers of two: a 16-bit float holds them, and the mean
 * of four equal texels, exactly.
 */

const SIZE = { width: 256, height: 144 } as const;

const SETTINGS = {
  outputResolution: SIZE,
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

/** Even frames A = (0.25, 0.5, 1), odd frames B = (0.75, 0.5, 0), on the LEFT half; black on the right. */
const BLINK = `${SHARED_UNIFORMS_WGSL}
@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frameU: SharedFrame;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let keep = textureSampleLevel(inputTexture, inputSampler, uv, 0.0).a * 0.0;
  let odd = (u32(frameU.frameIndex) % 2u) == 1u;
  let lit = select(vec3f(0.25, 0.5, 1.0), vec3f(0.75, 0.5, 0.0), odd);
  return vec4f(select(vec3f(0.0), lit, uv.x < 0.5) + keep, 1.0);
}`;

const A = { r: 0.25, g: 0.5, b: 1 } as const;
const B = { r: 0.75, g: 0.5, b: 0 } as const;

function blinkGraph(): GraphDocument {
  const node = (id: string, type: string, parameters: Record<string, unknown>) => ({
    id,
    type,
    definitionVersion: 1,
    position: { x: 0, y: 0 },
    parameters,
  });
  return {
    revision: 1,
    nodes: Object.fromEntries(
      [
        // 0 and 1 are fixed points of the colour parameter's display decode (§V56).
        node("solid_feed", "solid", { color: [1, 0, 1, 1] }),
        node("wgsl_blink", "customWgsl", { source: BLINK }),
        node("output_out", "output", {}),
      ].map((entry) => [entry.id, entry]),
    ),
    edges: {
      e1: { id: "e1", source: { nodeId: "solid_feed", portId: "out" }, target: { nodeId: "wgsl_blink", portId: "input" } },
      e2: { id: "e2", source: { nodeId: "wgsl_blink", portId: "out" }, target: { nodeId: "output_out", portId: "input" } },
    },
    groups: {},
  } as never;
}

interface Stage {
  readonly ports: ReturnType<typeof createAgentPorts>;
  /** Renders the next frame and returns its index. */
  renderNext(): number;
  /** The index of the last frame rendered, -1 before the first. */
  rendered(): number;
  setPlaying(playing: boolean): void;
  dispose(): void;
}

async function stage(options: { readonly wait: (render: () => number) => Promise<void> }): Promise<Stage> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const registry = createNodeRegistry(allNodeDefinitions).view();
  const graph = blinkGraph();
  const plan: CompiledGraph = compileGraph({
    graph,
    settings: SETTINGS,
    registry,
    capabilities: {
      tier: "B",
      features: [],
      formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
      timestampQuery: false,
      limits: { maxTextureDimension2D: 8192 },
    } as never,
  });
  expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  await backend.initialize({});
  const compiled = await backend.compile(plan);
  let frame = -1;
  let playing = true;
  const renderNext = (): number => {
    frame += 1;
    backend.render(compiled, {
      frame: { timeSeconds: frame / 60, deltaSeconds: 1 / 60, frameIndex: frame, mode: "realtime", randomSeed: 7 },
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [SIZE.width, SIZE.height],
    } as never);
    return frame;
  };
  const ports = createAgentPorts({
    backend,
    compiled: () => plan,
    playing: () => playing,
    graph: () => graph,
    registry,
    now: () => 0,
    frames: {
      frame: () => (frame < 0 ? null : { tick: frame, frameIndex: frame, timeSeconds: frame / 60 }),
      wait: () => options.wait(renderNext),
    },
  });
  return {
    ports,
    renderNext,
    rendered: () => frame,
    setPlaying: (next) => void (playing = next),
    dispose: () => backend.dispose(),
  };
}

const BLINK_REF = { nodeId: "wgsl_blink", portId: "out" } as const;
const SOLID_REF = { nodeId: "solid_feed", portId: "out" } as const;
const LEFT = { x: 0, y: 0, w: 0.5, h: 1 } as const;

const flat = (value: number) => ({ mean: value, min: value, max: value });

describe("measure_output reads motion as exact numbers while frames render (T1869b, §V147)", () => {
  it("an alternating source reads the exact difference frame to frame, none every second frame, and a still source 0", async () => {
    // One rendered frame per wait: consecutive samples are consecutive frames.
    const live = await stage({ wait: (render) => Promise.resolve(void render()) });
    try {
      live.renderNext();
      const measure = live.ports.preview?.measureOutput;
      if (measure === undefined) throw new Error("the preview port has no measureOutput");

      const blinking = await measure({ ref: BLINK_REF, frames: 4, region: LEFT });
      expect(blinking.source).toEqual({ ...SIZE, format: "rgba16float" });
      expect(blinking.region).toEqual({ x: 0, y: 0, width: 128, height: 144 });
      // The bound is on the LONG side, here the height: 144 rows average down to 128.
      expect(blinking.tile).toEqual({ width: 114, height: 128 });
      expect(blinking.playing).toBe(true);
      expect(blinking.samples.map((sample) => sample.frame)).toEqual([0, 1, 2, 3]);
      expect(blinking.samples.map((sample) => sample.time)).toEqual([0, 0.016667, 0.033333, 0.05]);
      expect(blinking.samples.map((sample) => [sample.r, sample.g, sample.b, sample.a])).toEqual([
        [flat(A.r), flat(A.g), flat(A.b), flat(1)],
        [flat(B.r), flat(B.g), flat(B.b), flat(1)],
        [flat(A.r), flat(A.g), flat(A.b), flat(1)],
        [flat(B.r), flat(B.g), flat(B.b), flat(1)],
      ]);
      // (|0.25 − 0.75| + |0.5 − 0.5| + |1 − 0|) / 3, and an alpha that never moves.
      expect(blinking.samples.map((sample) => sample.difference)).toEqual([
        null,
        { rgb: 0.5, a: 0 },
        { rgb: 0.5, a: 0 },
        { rgb: 0.5, a: 0 },
      ]);
      // A's blue and B's red are above 0.5 everywhere on the lit half.
      expect(blinking.samples.map((sample) => sample.above)).toEqual([1, 1, 1, 1]);
      expect(blinking.summary).toEqual({
        sampled: 4,
        requested: 4,
        ended: null,
        frameSpan: 3,
        maxDifference: 0.5,
        meanDifference: 0.5,
      });

      // Every second frame has one parity: the same source now reads as still.
      const everyOther = await measure({ ref: BLINK_REF, frames: 3, every: 2, region: LEFT });
      const frames = everyOther.samples.map((sample) => sample.frame ?? -1);
      expect(frames.map((frame, index) => (index === 0 ? 0 : frame - (frames[index - 1] ?? 0)))).toEqual([0, 2, 2]);
      expect(everyOther.summary.maxDifference).toBe(0);

      // A source that does not move, upstream of the blink, on the same frames.
      const still = await measure({ ref: SOLID_REF, frames: 3 });
      expect(still.samples.map((sample) => sample.difference)).toEqual([null, { rgb: 0, a: 0 }, { rgb: 0, a: 0 }]);
      expect([still.samples[0]?.r, still.samples[0]?.g, still.samples[0]?.b]).toEqual([flat(1), flat(0), flat(1)]);
      expect(still.summary.maxDifference).toBe(0);
    } finally {
      live.dispose();
    }
  }, 120_000);

  it("a region restricts every number to that part of the picture", async () => {
    const live = await stage({ wait: (render) => Promise.resolve(void render()) });
    try {
      live.renderNext();
      const measure = live.ports.preview?.measureOutput;
      if (measure === undefined) throw new Error("the preview port has no measureOutput");

      // Frame 0 is colour A on the left half and black on the right.
      const whole = await measure({ ref: BLINK_REF, frames: 1 });
      expect(whole.tile).toEqual({ width: 128, height: 72 });
      expect(whole.samples[0]?.r).toEqual({ mean: A.r / 2, min: 0, max: A.r });
      expect(whole.samples[0]?.b).toEqual({ mean: A.b / 2, min: 0, max: A.b });
      expect(whole.samples[0]?.above).toBe(0.5);

      const right = await measure({ ref: BLINK_REF, frames: 1, region: { x: 0.5, y: 0, w: 0.5, h: 1 } });
      expect(right.region).toEqual({ x: 128, y: 0, width: 128, height: 144 });
      expect([right.samples[0]?.r, right.samples[0]?.g, right.samples[0]?.b]).toEqual([flat(0), flat(0), flat(0)]);
      expect(right.samples[0]?.above).toBe(0);

      // The level is the caller's: only A's blue (1) is above 0.75, and none of it above 1.
      const high = await measure({ ref: BLINK_REF, frames: 1, region: LEFT, level: 0.75 });
      expect(high.samples[0]?.above).toBe(1);
      const over = await measure({ ref: BLINK_REF, frames: 1, region: LEFT, level: 1 });
      expect(over.samples[0]?.above).toBe(0);
    } finally {
      live.dispose();
    }
  }, 120_000);

  it("measures the Output's own picture in linear light, though its target stores display values", async () => {
    const live = await stage({ wait: (render) => Promise.resolve(void render()) });
    try {
      live.renderNext();
      live.renderNext();
      // Frame 1 is colour B on the left half: brightest channel 0.75 linear, 0.88 once the
      // Output node has encoded it for display. The level sits between the two readings.
      const master = live.ports.preview?.master?.();
      if (master == null) throw new Error("the plan has no master output");
      const measure = live.ports.preview?.measureOutput;
      if (measure === undefined) throw new Error("the preview port has no measureOutput");
      expect(live.ports.exports.describe(master)?.space).toBe("encoded");

      const below = await measure({ ref: master, frames: 1, level: 0.7 });
      expect(below.samples[0]?.above).toBe(0.5);
      // A read of the stored values would count the whole lit half here.
      const between = await measure({ ref: master, frames: 1, level: 0.8 });
      expect(between.samples[0]?.above).toBe(0);
      // 0 and 1 are fixed points of the curve: B's blue, and the black half.
      expect(between.samples[0]?.b).toEqual(flat(0));
      expect(between.samples[0]?.r.min).toBe(0);
      expect(between.samples[0]?.a).toEqual(flat(1));
    } finally {
      live.dispose();
    }
  }, 120_000);

  it("attributes each sample to the frame it was taken from while a loop renders behind the read", async () => {
    // The loop runs on its own timer, as a frame loop does: frames render while a read is
    // in flight, and the measurement only ever waits.
    const live = await stage({ wait: () => new Promise((done) => setTimeout(done, 1)) });
    const loop = setInterval(() => live.renderNext(), 2);
    try {
      live.renderNext();
      const measured = await live.ports.preview?.measureOutput?.({ ref: BLINK_REF, frames: 12, region: LEFT });
      if (measured === undefined) throw new Error("the preview port has no measureOutput");
      expect(measured.summary.sampled).toBe(12);
      expect(measured.summary.ended).toBeNull();
      const frames = measured.samples.map((sample) => sample.frame ?? -1);
      // Strictly later each time, and the loop really did run on underneath the reads.
      expect(frames.every((frame, index) => index === 0 || frame > (frames[index - 1] ?? -1))).toBe(true);
      expect(live.rendered()).toBeGreaterThan(frames[0] ?? 0);
      // The colour of a sample is the colour of ITS frame: a read that picked up a later
      // frame than it reports would show the other parity here.
      for (const sample of measured.samples) {
        const lit = (sample.frame ?? 0) % 2 === 1 ? B : A;
        expect([sample.frame, sample.r, sample.b]).toEqual([sample.frame, flat(lit.r), flat(lit.b)]);
      }
      // And so the difference follows from the two frames' parities, exactly.
      measured.samples.forEach((sample, index) => {
        if (index === 0) return;
        const moved = ((sample.frame ?? 0) - (frames[index - 1] ?? 0)) % 2 === 1;
        expect(sample.difference).toEqual({ rgb: moved ? 0.5 : 0, a: 0 });
      });

      // What crossed the bus was tiles: counted, each one, as a read during playback.
      expect(live.ports.exports.stats.duringPlayback).toBe(12);
      expect(live.ports.exports.stats.bytesRead).toBe(12 * 114 * 128 * 8);
      // The full frame of the same playing output is still refused (§V7).
      const refused = await live.ports.exports.read(BLINK_REF).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(refused).toBeInstanceOf(ExportError);
      expect((refused as ExportError).diagnostic.code).toBe(ExportDiagnosticCode.readbackDuringPlayback);
    } finally {
      clearInterval(loop);
      live.dispose();
    }
  }, 120_000);

  it("describe_output answers for a playing document from the tile, and says so; paused it reads in full", async () => {
    const live = await stage({ wait: (render) => Promise.resolve(void render()) });
    try {
      live.renderNext();
      const playing = await live.ports.preview?.describeOutput?.(BLINK_REF);
      expect(playing).toEqual({
        ref: BLINK_REF,
        ...SIZE,
        format: "rgba16float",
        channels: {
          r: { mean: A.r / 2, min: 0, max: A.r },
          g: { mean: A.g / 2, min: 0, max: A.g },
          b: { mean: A.b / 2, min: 0, max: A.b },
          a: flat(1),
        },
        sampled: { width: 128, height: 72 },
      });

      live.setPlaying(false);
      const paused = await live.ports.preview?.describeOutput?.(BLINK_REF);
      expect((paused as { sampled?: unknown }).sampled).toBeUndefined();
      expect(paused?.channels.r).toEqual({ mean: A.r / 2, min: 0, max: A.r });

      // A paused document has one frame: one sample, and the summary says why.
      const still = await live.ports.preview?.measureOutput?.({ ref: BLINK_REF, frames: 5 });
      expect(still?.playing).toBe(false);
      expect(still?.summary).toMatchObject({ sampled: 1, requested: 5, ended: "paused" });
    } finally {
      live.dispose();
    }
  }, 120_000);
});
