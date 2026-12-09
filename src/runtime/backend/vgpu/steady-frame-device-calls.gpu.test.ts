import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import type { CompiledGraph } from "../../../compiler/types.ts";
import type { LogicalExecutionPlan } from "../../../domain/types/backend.ts";
import type { GraphDocument } from "../../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { DEFAULT_POINT_ATTRIBUTES } from "../../../nodes/definitions/points.ts";
import { pointRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { probeDawn } from "./node-gpu-host.ts";
import { capturingHost } from "./preview-synthesis-fixture.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";

/**
 * T2053b — A STEADY FRAME CREATES NO BIND GROUP AND OPENS NO ERROR SCOPE PER PASS, on Dawn
 * through the compiler and the backend.
 *
 * Measured on a show of four performers before this: 181 to 290 `createBindGroup` and 330 to
 * 435 `pushErrorScope`/`popErrorScope` pairs on EVERY frame, on the thread that has 33 ms for
 * the whole frame. Three causes, each one case below, each red on the tree before:
 *
 *  - a consumer encoded more than eight times a frame against a ping-pong (the show's kernel
 *    of twelve steps over a pair that swaps once a frame; here nine runs, an odd count, so a
 *    run meets the other half on the next frame) needs more bind groups than the sixteen vgpu
 *    allowed a consumer, so each frame evicted what the next one binds;
 *  - frames encoded back to back (a warm-up, a preview beside the frame) grow vgpu's pool of
 *    frame uniform pages, the pool handed them out in rotation for good, and every consumer
 *    then owed a bind group per page and half;
 *  - every compute pass opened three device error scopes, which on WebGPU catch nothing the
 *    frame's own scope around finish() does not.
 *
 * What the picture and the points read back is asserted beside every count, because a cache
 * that hits when it must not is a stale texture or the wrong half of a pair, and a scope that
 * is gone must not take its diagnostic with it.
 */

const SIZE = 32;

const settingsAt = (edge: number): never =>
  ({
    outputResolution: { width: edge, height: edge },
    workingFormat: "rgba8unorm",
    randomSeed: 7,
    previewLongEdge: 192,
    previewFps: 20,
    limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
  }) as never;

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
} as never;

/** Its value IS its history: 9 on its first run, one more on every run after (held-kernel.gpu.test.ts). */
const KERNEL =
  "fn process(p: Point, ctx: PointCtx) -> Point {\n  var q = p;\n  if (ctx.firstRun == 1u) { q.position = vec3f(9.0, 0.0, 0.0); }\n  else { q.position = p.position + vec3f(1.0, 0.0, 0.0); }\n  return q;\n}";

/** Adds one to the red byte of what it reads, exactly: `textureLoad`, no sampler (substeps.gpu.test.ts). */
const COUNTER_WGSL = `@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(inputTexture));
  let texel = vec2i(clamp(uv * size, vec2f(0.0), size - vec2f(1.0)));
  let previous = textureLoad(inputTexture, texel, 0);
  return vec4f(previous.r + (1.0 / 255.0), 0.0, 0.0, 1.0);
}`;

/** Its input, texel for texel. */
const COPY_WGSL = `@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let size = vec2f(textureDimensions(inputTexture));
  return textureLoad(inputTexture, vec2i(clamp(uv * size, vec2f(0.0), size - vec2f(1.0))), 0);
}`;

const RED = [1, 0, 0, 1] as const;
const GREEN = [0, 1, 0, 1] as const;

/**
 * Three branches, each a sink of the plan:
 *  - `sim` (a Point Kernel of `runs` runs a frame, over its buffer pair) drawn by `draw` into `out`;
 *  - `state` → `count`: a feedback pair and the effect that reads one half and writes the other;
 *  - `fill` → `copy`: a Solid, whose colour is a uniform, and an effect that reads its target.
 */
function graph(runs: { substeps: number; iterations: number }, color: readonly number[]): GraphDocument {
  const node = (id: string, type: string, parameters: Record<string, unknown>, extra: Record<string, unknown> = {}): unknown => ({
    id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, ...extra,
  });
  const edge = (id: string, from: string, to: string, port: string): unknown => ({
    id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port },
  });
  return {
    revision: 1,
    groups: {},
    nodes: {
      sim: node("sim", "pointKernel", {
        capacity: 1, seed: 7, substeps: runs.substeps, iterations: runs.iterations,
        attributes: '[{"name":"position","type":"vec3f","semantic":"position","default":[0,0,0]}]',
        kernel: KERNEL,
      }),
      draw: node("draw", "renderPoints", { count: 1, sizePixels: 4 }),
      out: node("out", "output", {}),
      state: node("state", "feedback", { source: "custom_count", persistence: 1, clearColor: [0, 0, 0, 0], substeps: 1 }, {
        resolution: { mode: "fixed", width: SIZE, height: SIZE },
        format: { mode: "fixed", format: "rgba8unorm" },
      }),
      count: node("count", "customWgsl", { source: COUNTER_WGSL }, { label: "custom_count" }),
      fill: node("fill", "solid", { color: [...color] }),
      copy: node("copy", "customWgsl", { source: COPY_WGSL }),
    },
    edges: {
      e1: edge("e1", "sim", "draw", "points"),
      e2: edge("e2", "draw", "out", "input"),
      e3: edge("e3", "state", "count", "input"),
      e4: edge("e4", "fill", "copy", "input"),
    },
  } as never as GraphDocument;
}

const SINKS = [
  { nodeId: "count", portId: "out", kind: "preview" },
  { nodeId: "copy", portId: "out", kind: "preview" },
] as never;

interface Calls { bindGroups: number; scopes: number }

interface Rig {
  /** Renders one frame and lets it complete, as a loop's frame has by the next one; what the ENCODE asked of the device. */
  frame(): Promise<Calls>;
  /** Renders `count` frames in one turn: none has completed when the next is encoded. */
  burst(count: number): void;
  /** Compiles the document again with these values and this size. */
  compile(color: readonly number[], edge?: number): Promise<void>;
  /** The kernel's value: 9 after its first run, one more a run. */
  simValue(): Promise<number>;
  /** The one colour every pixel of a sink holds, and the edge of its picture. */
  uniformPixel(nodeId: string): Promise<{ rgba: number[]; width: number }>;
  readonly dispatches: number;
}

async function withRig<T>(runs: { substeps: number; iterations: number }, body: (rig: Rig) => Promise<T>): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const registry = createNodeRegistry(allNodeDefinitions).view();
  const planFor = (color: readonly number[], edge: number): CompiledGraph => {
    const plan = compileGraph({ graph: graph(runs, color), settings: settingsAt(edge), registry, capabilities: CAPABILITIES, sinks: SINKS });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    return plan;
  };
  let plan = planFor(RED, SIZE);
  const { host, session } = capturingHost();
  const backend = createVgpuBackend({ host });
  const errors: string[] = [];
  try {
    await backend.initialize({});
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.severity === "error") errors.push(diagnostic.message);
    });
    let compiled = await backend.compile(plan);
    const gpu = session()?.gpu as unknown as { gpu: GPUDevice; settled(): Promise<void> };
    const calls: Calls = { bindGroups: 0, scopes: 0 };
    const device = gpu.gpu as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const [name, key] of [["createBindGroup", "bindGroups"], ["pushErrorScope", "scopes"]] as const) {
      const original = (device[name] as (...args: unknown[]) => unknown).bind(device);
      Object.defineProperty(device, name, {
        configurable: true,
        value: (...args: unknown[]) => {
          calls[key] += 1;
          return original(...args);
        },
      });
    }
    let index = 0;
    const render = (): void => {
      backend.render(compiled, {
        frame: { timeSeconds: index / 60, deltaSeconds: 1 / 60, frameIndex: index, mode: "offline", randomSeed: 7 },
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [SIZE, SIZE],
      });
      index += 1;
    };
    const completed = async (): Promise<void> => {
      await gpu.settled();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const outputOf = (nodeId: string): string => {
      const row = plan.outputs.find((output) => output.nodeId === nodeId);
      if (row === undefined) throw new Error(`the plan has no output for ${nodeId}`);
      return row.resourceId;
    };
    const result = await body({
      frame: async () => {
        const before = { ...calls };
        render();
        const during = { bindGroups: calls.bindGroups - before.bindGroups, scopes: calls.scopes - before.scopes };
        await completed();
        return during;
      },
      burst: (count) => {
        for (let frame = 0; frame < count; frame += 1) render();
      },
      compile: async (color, edge = SIZE) => {
        plan = planFor(color, edge);
        compiled = await backend.compile(plan);
      },
      simValue: async () => pointRegionSlice(await backend.readBuffer(pointStorageId("sim")), DEFAULT_POINT_ATTRIBUTES, 1, "position").floats[0] as number,
      uniformPixel: async (nodeId) => {
        const image = await backend.readOutput(outputOf(nodeId));
        const rgba = [...image.bytes.subarray(0, 4)];
        for (let y = 0; y < image.height; y += 1) {
          for (let x = 0; x < image.width; x += 1) {
            const at = y * image.rowStride + x * 4;
            const here = [...image.bytes.subarray(at, at + 4)];
            if (here.join() !== rgba.join()) throw new Error(`${nodeId} is not uniform: (${x}, ${y}) is ${here.join()}, (0, 0) is ${rgba.join()}`);
          }
        }
        await completed();
        return { rgba, width: image.width };
      },
      dispatches: (plan.passes as ReadonlyArray<{ kind: string }>).filter((pass) => pass.kind === "dispatch").length,
    });
    expect(errors).toEqual([]);
    return result;
  } finally {
    backend.dispose();
  }
}

/** A frame with a dispatch in it scopes its finish() and its submit, once each, whatever it holds. */
const SCOPES_A_FRAME = 2;
const STEADY: Calls = { bindGroups: 0, scopes: SCOPES_A_FRAME };

describe("a steady frame asks the device for no bind group and no scope per pass (T2053b)", () => {
  it("a kernel of nine runs, a feedback pair and a draw: from the third frame on nothing is created, and the pair and the points still advance", async () => {
    await withRig({ substeps: 3, iterations: 3 }, async (rig) => {
      expect(rig.dispatches).toBeGreaterThan(0);
      // Two frames meet both halves of every pair.
      await rig.frame();
      await rig.frame();
      const steady: Calls[] = [];
      for (let frame = 0; frame < 6; frame += 1) steady.push(await rig.frame());
      expect(steady).toEqual(Array.from({ length: 6 }, () => STEADY));
      // Eight frames ran. The feedback effect read the other half each frame: one more a frame.
      expect((await rig.uniformPixel("count")).rgba).toEqual([8, 0, 0, 255]);
      // Nine runs a frame, each reading the half the run before wrote.
      expect(await rig.simValue()).toBe(9 + 9 * 8 - 1);
    });
  });

  it("after nine frames encoded in one turn, a loop settles on one page of frame uniforms: two frames later nothing is created", async () => {
    // One run a frame, so the count of bind groups per consumer is not what this case is about.
    await withRig({ substeps: 1, iterations: 1 }, async (rig) => {
      // Eight, and the first frame below is the ninth: none of the nine has completed when it is
      // encoded, so each took a page of its own. Nine pages in rotation against a pair of two
      // halves are eighteen bind groups a consumer, none met again before eighteen frames.
      rig.burst(8);
      await rig.frame();
      await rig.frame();
      const steady: Calls[] = [];
      for (let frame = 0; frame < 6; frame += 1) steady.push(await rig.frame());
      expect(steady).toEqual(Array.from({ length: 6 }, () => STEADY));
      expect((await rig.uniformPixel("count")).rgba).toEqual([16, 0, 0, 255]);
      expect(await rig.simValue()).toBe(9 + 16 - 1);
    });
  });

  it("a value that changes is in the next picture with no bind group made for it, and a target that was rebuilt is the one its reader samples", async () => {
    await withRig({ substeps: 1, iterations: 1 }, async (rig) => {
      await rig.frame();
      await rig.frame();
      expect(await rig.uniformPixel("copy")).toEqual({ rgba: [255, 0, 0, 255], width: SIZE });

      // The colour is a uniform: the same bind group, other bytes behind it.
      await rig.compile(GREEN);
      expect(await rig.frame()).toEqual(STEADY);
      expect(await rig.uniformPixel("copy")).toEqual({ rgba: [0, 255, 0, 255], width: SIZE });

      // The document grows: the Solid's target is another texture, and `copy` must read that one.
      await rig.compile(RED, 48);
      const rebuilt = await rig.frame();
      expect(rebuilt.bindGroups).toBeGreaterThan(0);
      expect(await rig.uniformPixel("copy")).toEqual({ rgba: [255, 0, 0, 255], width: 48 });
      await rig.frame();
      expect(await rig.frame()).toEqual(STEADY);
      // The feedback pair is fixed at its own size and kept its history through both compiles.
      expect((await rig.uniformPixel("count")).rgba).toEqual([6, 0, 0, 255]);
    });
  });
});

/**
 * A dispatch the device accepts when it is BUILT and refuses when it RUNS: its shader reads an
 * unsigned-integer texture and the target bound to it holds floats, which the device says of
 * the bind group, made at the first encode (error-net.gpu.test.ts has the effect of this shape).
 */
function mistypedDispatch(): LogicalExecutionPlan {
  return {
    id: "mistyped-dispatch",
    resources: [
      { kind: "target", id: "source", size: [8, 8], format: "rgba8unorm" },
      { kind: "buffer", id: "cells", stride: 4, capacity: 64, usage: "storage" },
    ],
    passes: [
      {
        kind: "dispatch",
        id: "mistyped",
        nodeId: "kernel",
        shader: `@group(0) @binding(0) var counts: texture_2d<u32>;
@group(0) @binding(1) var<storage, read_write> cells: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  cells[gid.x] = textureLoad(counts, vec2i(0), 0).r;
}`,
        entryPoint: "main",
        workgroups: [1, 1, 1],
        buffers: [{ binding: "cells", resourceId: "cells" }],
        textures: [{ binding: "counts", resourceId: "source" }],
      },
    ],
  } as unknown as LogicalExecutionPlan;
}

describe("a dispatch the device refuses when it runs is still told, by its own scope (T2053b)", () => {
  it("the bind group's refusal reaches the hub as the dispatch's one row for the frame, not as the device's uncaptured sentences", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
    const { host, session } = capturingHost();
    const backend = createVgpuBackend({ host });
    const errors: string[] = [];
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.severity === "error") errors.push(diagnostic.message);
    });
    try {
      await backend.initialize({});
      const compiled = await backend.compile(mistypedDispatch());
      expect(errors).toEqual([]);
      backend.render(compiled, {
        frame: { timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 7 },
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [8, 8],
      });
      const gpu = session()?.gpu as unknown as { settled(): Promise<void> };
      await gpu.settled();
      await gpu.settled();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // One row, and it is the dispatch's: the scope around the bind group it had to create caught
      // the refusal. Without that scope the device says it on the uncaptured path in its own words,
      // and the finish() of the same frame, which fails of it, is told as a second row. (The row
      // names neither the pass nor the device's sentence, as before T2053b: §T2077b.)
      expect(errors).toEqual(["GPU validation error: VGPU-COMPUTE-VALIDATION: WebGPU compute operation failed validation."]);
    } finally {
      backend.dispose();
    }
  });
});
