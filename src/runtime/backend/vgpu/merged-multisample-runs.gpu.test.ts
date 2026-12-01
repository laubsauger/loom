import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import type { CompiledGraph } from "../../../compiler/types.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { CASTERS_GLB } from "../../../nodes/definitions/shadow-casters.fixture.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { meshSourceIdsFor, prepareMesh } from "../../../points/mesh.ts";
import { outputResourceIdOf } from "../../../tests/headless/render-harness.ts";
import { createFrameDriver } from "../../execution/frame-driver.ts";
import { offlineTransport } from "../../execution/offline-transport.ts";
import { createPointerSource } from "../../execution/pointer.ts";
import { renderPassRuns } from "../plan.ts";
import { mixedScene, type MixedScene } from "./mixed-render.fixture.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";

/**
 * T1916b on a REAL device: THE DRAWS INTO A MULTISAMPLED TARGET SHARE ONE DEVICE PASS, AND
 * THE PICTURE IS THE ONE A PASS PER DRAW MADE.
 *
 * Two things changed and both are held here against the frame as it was encoded before:
 *
 *   1. a pair's swap stands behind the run its last reader is in, not inside it
 *      (`compile.ts`), so the run is not cut;
 *   2. a multisampled target's draws are a run like any other (`renderPassRuns`).
 *
 * "As it was encoded before" is rebuilt from the plan the compiler emits now (`asBefore`):
 * every swap back behind the last pass that binds its pair (T297's placement), and a pass
 * boundary between every two draws into the multisampled target. A swap is what ends a run
 * (`render-pass-runs.test.ts`), so the boundary is a swap of a one-word pair nothing reads.
 *
 * WHAT IS EQUAL AND WHAT IS NOT. The Depth, Normal, Albedo and Shadow outputs are
 * single-sampled targets of their own: the same bytes. So is the colour without MSAA. The
 * multisampled colour is the same bytes in every SAMPLE (read one by one, last describe),
 * and its RESOLVE is within one half-float step: this device resolves a texel its pass
 * wrote a sample of by one routine and a texel it only loaded by another, and the two round
 * about one texel in six thousand whose samples differ to neighbouring halves. With a pass
 * per draw the last pass writes only where the last draw is; with one pass the backdrop
 * writes everywhere. One step is the whole of it, and it is asserted as one step.
 */

const SIZE = 192;
const PORTS = ["out", "depth", "normal", "albedo", "shadow"] as const;
type Port = (typeof PORTS)[number];
/** The frame read: the third, so every kernel has moved its points twice and both halves of every pair hold a frame. */
const FRAMES = 3;

const registry = createNodeRegistry(allNodeDefinitions).view();
const SETTINGS = { outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba16float", randomSeed: 7, previewLongEdge: 192, previewFps: 20, limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 } } as never;

async function requireDawn(): Promise<void> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
}

type RawPass = { kind: string; id: string; resourceId?: string; target?: string; clear?: boolean; buffers?: Array<{ resourceId: string }>; textures?: Array<{ resourceId: string }> };
type RawPlan = { passes: RawPass[]; resources: Array<{ kind: string; id: string; msaa?: boolean; stride?: number; capacity?: number }> };

const binds = (pass: RawPass, id: string): boolean =>
  (pass.buffers ?? []).some((buffer) => buffer.resourceId === id) || (pass.textures ?? []).some((texture) => texture.resourceId === id) || pass.target === id;

/**
 * The plan's device passes as they were before T1916b. `swapBeforeItsReader` is the control:
 * each moved swap one place too early, in FRONT of the last draw that binds its pair, which
 * is the mistake a swap placement can make (that draw reads the half written a frame ago).
 */
function asBefore(plan: RawPlan, swapBeforeItsReader = false): void {
  const { passes } = plan;
  for (const swap of passes.filter((pass) => pass.kind === "swap")) {
    const at = passes.indexOf(swap);
    let before = at - 1;
    while (before >= 0 && passes[before]!.kind === "swap") before -= 1;
    if (before < 0 || passes[before]!.kind !== "draw") continue;
    let last = -1;
    for (let index = 0; index <= before; index += 1) if (binds(passes[index]!, swap.resourceId!)) last = index;
    if (last === -1 || (last === before && !swapBeforeItsReader)) continue;
    passes.splice(at, 1);
    passes.splice(swapBeforeItsReader ? last : last + 1, 0, swap);
  }
  const multisampled = new Set(plan.resources.filter((resource) => resource.kind === "target" && resource.msaa === true).map((resource) => resource.id));
  let boundaries = 0;
  for (let index = passes.length - 1; index > 0; index -= 1) {
    const previous = passes[index - 1]!;
    const pass = passes[index]!;
    if (previous.kind === "draw" && pass.kind === "draw" && pass.clear === false && previous.target === pass.target && multisampled.has(pass.target!)) {
      passes.splice(index, 0, { kind: "swap", id: `swap:boundary:${String(boundaries)}`, resourceId: "scratch:test:boundary" });
      boundaries += 1;
    }
  }
  if (boundaries > 0) plan.resources.push({ kind: "bufferPair", id: "scratch:test:boundary", stride: 4, capacity: 1 });
}

interface Rendered {
  readonly ports: Readonly<Record<Port, Uint16Array>>;
  /** How many draws each device pass into the colour holds, in order. */
  readonly colourPasses: ReadonlyArray<number>;
}

async function render(options: MixedScene, edit?: (plan: RawPlan) => void): Promise<Rendered> {
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  try {
    const capabilities = await backend.initialize({});
    const compiled = compileGraph({
      graph: mixedScene(options),
      settings: SETTINGS,
      registry,
      capabilities,
      sinks: PORTS.filter((port) => port !== "out").map((portId) => ({ nodeId: "render_shot", portId, kind: "preview" as const })),
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const plan = structuredClone(compiled) as CompiledGraph;
    edit?.(plan as unknown as RawPlan);
    for (const [nodeId, select, frame] of [["mesh_box", "box", "world"], ["mesh_slab", "lid", "object"]] as const) {
      const prepared = prepareMesh(CASTERS_GLB, select, {}, "", frame);
      if (prepared === null) throw new Error(`the caster fixture has no "${select}"`);
      const ids = meshSourceIdsFor(nodeId);
      backend.registerMediaSource(ids.points, { currentFrame: () => ({ frameId: 1, bytes: prepared.points }) });
      backend.registerMediaSource(ids.indices, { currentFrame: () => ({ frameId: 1, bytes: prepared.indices }) });
    }
    const installed = await backend.compile(plan);
    const driver = createFrameDriver({ backend, transport: offlineTransport({ fps: 60, seed: 7, mode: "fixed-step" }), pointer: createPointerSource(), resolution: () => [SIZE, SIZE] });
    driver.setPlan(installed);
    for (let frame = 0; frame < FRAMES; frame += 1) driver.step();
    const ports = {} as Record<Port, Uint16Array>;
    for (const port of PORTS) {
      const image = await backend.readOutput(outputResourceIdOf(compiled, "render_shot", port));
      expect([port, image.format, image.width, image.height]).toEqual([port, "rgba16float", SIZE, SIZE]);
      ports[port] = new Uint16Array(image.bytes.buffer.slice(image.bytes.byteOffset, image.bytes.byteOffset + image.bytes.byteLength));
    }
    return { ports, colourPasses: renderPassRuns(plan.passes).filter((run) => run.target === "target:render_shot:out").map((run) => run.passIds.length) };
  } finally {
    backend.dispose();
  }
}

/** Texels that differ in any channel, and the largest difference in half-float steps (the bit patterns of two halves of one sign are in value order). */
function difference(a: Uint16Array, b: Uint16Array): { texels: number; steps: number } {
  expect(a.length).toBe(b.length);
  let texels = 0;
  let steps = 0;
  for (let texel = 0; texel < a.length; texel += 4) {
    let worst = 0;
    for (let channel = 0; channel < 4; channel += 1) worst = Math.max(worst, Math.abs(a[texel + channel]! - b[texel + channel]!));
    if (worst > 0) texels += 1;
    steps = Math.max(steps, worst);
  }
  return { texels, steps };
}
/** How many different texels a picture has: one that is flat proves nothing by being equal to itself. */
const distinct = (picture: Uint16Array): number => {
  const seen = new Set<string>();
  for (let texel = 0; texel < picture.length; texel += 4) seen.add(`${String(picture[texel])},${String(picture[texel + 1])},${String(picture[texel + 2])}`);
  return seen.size;
};

describe("T1916b: nine geometries of every kind into one multisampled target, merged against a pass per draw", () => {
  it("resolves twice a frame where it resolved ten times, with every layer the same bytes and the colour within one half-float step", async () => {
    await requireDawn();
    const merged = await render({ render: { antialias: "msaa" } });
    const before = await render({ render: { antialias: "msaa" } }, (plan) => asBefore(plan));
    // The opaque draws with the backdrop, then (after the pyramid that reads them) the glass and the additive surface.
    expect(merged.colourPasses).toEqual([8, 2]);
    expect(before.colourPasses).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);

    // A picture each: none of these is one flat value.
    expect(distinct(merged.ports.out)).toBeGreaterThan(10_000);
    expect(distinct(merged.ports.depth)).toBeGreaterThan(500);
    expect(distinct(merged.ports.normal)).toBeGreaterThan(1_000);
    expect(distinct(merged.ports.albedo)).toBeGreaterThan(3);
    expect(distinct(merged.ports.shadow)).toBe(2);

    for (const port of ["depth", "normal", "albedo", "shadow"] as const) {
      expect([port, difference(merged.ports[port], before.ports[port])]).toEqual([port, { texels: 0, steps: 0 }]);
    }
    // The resolve's two routines (see the last describe): one step at most, on a handful of texels (one, as measured).
    const colour = difference(merged.ports.out, before.ports.out);
    expect(colour.steps).toBeLessThanOrEqual(1);
    expect(colour.texels).toBeLessThan(SIZE * SIZE * 0.001);
  }, 180_000);

  it("draws the same bytes on every output without MSAA: moving the swaps moved no picture", async () => {
    await requireDawn();
    const merged = await render({ render: { antialias: "none" } });
    const before = await render({ render: { antialias: "none" } }, (plan) => asBefore(plan));
    // Single-sampled, the colour was already a run wherever no swap cut it: 6 + 1 + 1 before, 8 now.
    expect(merged.colourPasses).toEqual([8, 2]);
    expect(before.colourPasses).toEqual([6, 1, 1, 1, 1]);
    for (const port of PORTS) {
      expect([port, difference(merged.ports[port], before.ports[port])]).toEqual([port, { texels: 0, steps: 0 }]);
    }
  }, 180_000);

  it("would show a swap on the wrong side of its reader: that frame is another picture", async () => {
    await requireDawn();
    // The comparison above is only worth something if a misplaced swap moves pixels. Every
    // kernel here moves its points each frame, so the half a draw must not read holds the
    // frame before: one place too early, and the lit draws and the shadow layer show it.
    const merged = await render({ render: { antialias: "none" } });
    const wrong = await render({ render: { antialias: "none" } }, (plan) => asBefore(plan, true));
    expect(difference(merged.ports.out, wrong.ports.out).texels).toBeGreaterThan(1_000);
    expect(difference(merged.ports.shadow, wrong.ports.shadow).texels).toBeGreaterThan(100);
  }, 180_000);
});

/*
 * WHY THE RESOLVE CAN DIFFER AT ALL (the cause §T1614b asked for), on the device itself: no
 * engine, a 4× rgba16float target with depth, two draws of flat-coloured triangles.
 */
describe("T1916b: what a pass boundary changes in a multisampled target is the resolve's rounding, never a sample", () => {
  const W = 256;
  const TRIANGLES = 300;
  /* GPUTextureUsage and GPUBufferUsage, which Node does not define: */
  const COPY_SRC = 0x01, TEXTURE_BINDING = 0x04, RENDER_ATTACHMENT = 0x10, MAP_READ = 0x0001, BUFFER_COPY_DST = 0x0008, VERTEX = 0x0020;

  /** `count` triangles of one colour each, at random depths. `exact`: colours a half float holds exactly, all in [0.5, 1). */
  function triangles(seed: number, count: number, exact: boolean): Float32Array<ArrayBuffer> {
    let state = seed;
    const random = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const vertices = new Float32Array(count * 18);
    for (let triangle = 0; triangle < count; triangle += 1) {
      const centre = [random() * 2 - 1, random() * 2 - 1];
      const colour = [random(), random(), random()].map((value) => (exact ? 0.5 + Math.round(value * 511) / 1024 : value * 1.5));
      for (let corner = 0; corner < 3; corner += 1) {
        vertices.set([centre[0]! + (random() - 0.5) * 0.9, centre[1]! + (random() - 0.5) * 0.9, random(), ...colour], (triangle * 3 + corner) * 6);
      }
    }
    return vertices;
  }

  async function rig() {
    const session = await nodeGpuHost().create({});
    const device = (session.gpu as unknown as { gpu: GPUDevice }).gpu;
    const scene = device.createShaderModule({
      code: `struct V { @builtin(position) p: vec4f, @location(0) c: vec3f }
@vertex fn vs(@location(0) p: vec3f, @location(1) c: vec3f) -> V { return V(vec4f(p, 1.0), c); }
@fragment fn fs(v: V) -> @location(0) vec4f { return vec4f(v.c, 1.0); }`,
    });
    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: { module: scene, entryPoint: "vs", buffers: [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" }] }] },
      fragment: { module: scene, entryPoint: "fs", targets: [{ format: "rgba16float" }] },
      primitive: { topology: "triangle-list" },
      depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" },
      multisample: { count: 4 },
    });
    // The four samples of every texel, copied out one by one.
    const samples = device.createShaderModule({
      code: `@group(0) @binding(0) var src: texture_multisampled_2d<f32>;
struct O { @location(0) a: vec4f, @location(1) b: vec4f, @location(2) c: vec4f, @location(3) d: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i32(i & 1u) * 4 - 1), f32(i32(i >> 1u) * 4 - 1), 0.0, 1.0); }
@fragment fn fs(@builtin(position) p: vec4f) -> O { let q = vec2i(p.xy); return O(textureLoad(src, q, 0), textureLoad(src, q, 1), textureLoad(src, q, 2), textureLoad(src, q, 3)); }`,
    });
    const samplePipeline = device.createRenderPipeline({ layout: "auto", vertex: { module: samples, entryPoint: "vs" }, fragment: { module: samples, entryPoint: "fs", targets: [0, 1, 2, 3].map(() => ({ format: "rgba16float" as const })) }, primitive: { topology: "triangle-list" } });
    const single = (): GPUTexture => device.createTexture({ size: [W, W], format: "rgba16float", usage: RENDER_ATTACHMENT | COPY_SRC });
    const read = async (texture: GPUTexture): Promise<Uint16Array> => {
      const buffer = device.createBuffer({ size: W * W * 8, usage: MAP_READ | BUFFER_COPY_DST });
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: W * 8 }, [W, W]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(MAP_READ);
      const copy = new Uint16Array(buffer.getMappedRange().slice(0));
      buffer.unmap();
      return copy;
    };
    /**
     * Draws `draws` in the device passes `passes` names ([[0, 1]] is one pass, [[0], [1]] a
     * pass each, an empty group a pass that only loads, stores and resolves). Returns the
     * resolve and the four samples as the last pass left them.
     */
    const frame = async (draws: ReadonlyArray<Float32Array<ArrayBuffer>>, passes: ReadonlyArray<ReadonlyArray<number>>): Promise<{ resolve: Uint16Array; samples: Uint16Array[] }> => {
      const colour = device.createTexture({ size: [W, W], format: "rgba16float", sampleCount: 4, usage: RENDER_ATTACHMENT | TEXTURE_BINDING });
      const depth = device.createTexture({ size: [W, W], format: "depth24plus", sampleCount: 4, usage: RENDER_ATTACHMENT });
      const resolve = single();
      const buffers = draws.map((vertices) => {
        const buffer = device.createBuffer({ size: vertices.byteLength, usage: VERTEX | BUFFER_COPY_DST });
        device.queue.writeBuffer(buffer, 0, vertices);
        return buffer;
      });
      const encoder = device.createCommandEncoder();
      passes.forEach((group, at) => {
        const pass = encoder.beginRenderPass({
          colorAttachments: [{ view: colour.createView(), resolveTarget: resolve.createView(), loadOp: at === 0 ? "clear" : "load", storeOp: "store", clearValue: [0.1, 0.2, 0.3, 1] }],
          depthStencilAttachment: { view: depth.createView(), depthLoadOp: at === 0 ? "clear" : "load", depthStoreOp: "store", depthClearValue: 1 },
        });
        pass.setPipeline(pipeline);
        for (const index of group) {
          pass.setVertexBuffer(0, buffers[index]!);
          pass.draw(draws[index]!.length / 6);
        }
        pass.end();
      });
      const outs = [single(), single(), single(), single()];
      const copy = encoder.beginRenderPass({ colorAttachments: outs.map((out) => ({ view: out.createView(), loadOp: "clear" as const, storeOp: "store" as const })) });
      copy.setPipeline(samplePipeline);
      copy.setBindGroup(0, device.createBindGroup({ layout: samplePipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: colour.createView() }] }));
      copy.draw(3);
      copy.end();
      device.queue.submit([encoder.finish()]);
      return { resolve: await read(resolve), samples: await Promise.all(outs.map(read)) };
    };
    return { frame, dispose: () => session.dispose() };
  }

  it("leaves every sample the same bytes, and the resolve within one half-float step", async () => {
    await requireDawn();
    const { frame, dispose } = await rig();
    try {
      let mixed = 0;
      let differing = 0;
      for (const seed of [777, 808, 839, 870]) {
        const draws = [triangles(seed, TRIANGLES, false), triangles(seed + 1, TRIANGLES, false)];
        const one = await frame(draws, [[0, 1]]);
        const each = await frame(draws, [[0], [1]]);
        const loaded = await frame(draws, [[0, 1], []]);
        // The samples: one pass, a pass per draw, and after a pass that drew nothing.
        for (let sample = 0; sample < 4; sample += 1) {
          expect([seed, sample, difference(one.samples[sample]!, each.samples[sample]!)]).toEqual([seed, sample, { texels: 0, steps: 0 }]);
          expect([seed, sample, difference(one.samples[sample]!, loaded.samples[sample]!)]).toEqual([seed, sample, { texels: 0, steps: 0 }]);
        }
        // The resolves: at most one step apart, whichever passes made them.
        const perDraw = difference(one.resolve, each.resolve);
        const afterLoad = difference(one.resolve, loaded.resolve);
        expect([seed, perDraw.steps <= 1, afterLoad.steps <= 1]).toEqual([seed, true, true]);
        differing += afterLoad.texels;
        // And the other routine is one routine: resolving loaded samples again changes nothing.
        expect([seed, difference(loaded.resolve, (await frame(draws, [[0, 1], [], []])).resolve)]).toEqual([seed, { texels: 0, steps: 0 }]);
        for (let texel = 0; texel < W * W * 4; texel += 4) {
          if ([0, 1, 2].some((channel) => new Set(one.samples.map((picture) => picture[texel + channel])).size > 1)) mixed += 1;
        }
      }
      // The scene asks the question: tens of thousands of texels whose samples differ. On an
      // M3 Max about one in six thousand of them resolves the other way; another device may
      // have one routine and none, so no difference is asked for, only that it is rare.
      expect(mixed).toBeGreaterThan(40_000);
      expect(differing).toBeLessThan(mixed / 500);
    } finally {
      dispose();
    }
  }, 180_000);

  it("resolves the same bytes either way when the mean of the samples has one rounding: colours a half float holds, in one binade", async () => {
    await requireDawn();
    const { frame, dispose } = await rig();
    try {
      const draws = [triangles(777, TRIANGLES, true), triangles(778, TRIANGLES, true)];
      const one = await frame(draws, [[0, 1]]);
      expect(difference(one.resolve, (await frame(draws, [[0], [1]])).resolve)).toEqual({ texels: 0, steps: 0 });
      expect(difference(one.resolve, (await frame(draws, [[0, 1], []])).resolve)).toEqual({ texels: 0, steps: 0 });
    } finally {
      dispose();
    }
  }, 180_000);
});
