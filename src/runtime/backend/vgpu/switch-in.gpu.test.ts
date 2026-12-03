import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const prepared = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@vgpu/wgsl/prepare", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vgpu/wgsl/prepare")>();
  return {
    prepareShader: (source: string, path?: string) => {
      prepared.calls += 1;
      return actual.prepareShader(source, path);
    },
  };
});

import { compileGraph } from "../../../compiler/index.ts";
import type { CompiledGraph } from "../../../compiler/types.ts";
import type { LogicalExecutionPlan } from "../../../domain/types/backend.ts";
import { frameFromClock } from "../../../domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "../../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import type { GpuHost } from "./gpu-host.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";

/**
 * T2005b — A LOOK SWITCHED ON BUILDS ITS PIPELINES OFF THE FRAME, AND A LOOK SEEN BEFORE BUILDS NOTHING.
 *
 * A look that is off is pruned, so switching it on is a structural compile that builds every
 * pass it brings (`docs/switch-in-cost-2026-12-03.md`). Measured on the pom-pom show, the
 * calling thread paid for all of it: shader reflection, shader modules and every pipeline,
 * compiled synchronously (a look with a big draw: 700-800 ms), and after a round of the
 * show's eighteen looks a switch BACK reflected its shaders again (60-135 ms), because the
 * artifacts were kept in a list of 128 sources and the show switches 243.
 *
 * On Dawn, through the compiler and the backend, with the device's own calls counted:
 *
 *  1. A switch back to a look seen before, after a look of more shaders than that list, asks
 *     the device for no shader module and no pipeline, and reflects no shader.
 *  2. A switch asks for every pipeline it brings through the device's async path, and none
 *     synchronously; the installed look renders, unchanged, until the new one is installed,
 *     and the first frame after the install is the new look's, byte for byte what a backend
 *     that compiled it cold renders.
 *
 * The look: two Point Kernels, each drawn by a Render Points, the second under a Layer that
 * a preset would switch (bypassed = off). Off, the plan holds kernel A and its draw; on, it
 * also holds kernel B, its draw and the layer's composite (a dispatch, a draw and an effect).
 */

let dawnError: string | undefined;
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
}, 60_000);

const SIZE = 32;
const registry = createNodeRegistry(allNodeDefinitions).view();
const SETTINGS = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

const node = (id: string, type: string, parameters: Record<string, unknown>, bypassed = false): GraphNode =>
  ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id, ...(bypassed ? { ui: { bypassed: true } } : {}) }) as GraphNode;
const edge = (id: string, source: [string, string], target: [string, string]) => ({ id, source: { nodeId: source[0], portId: source[1] }, target: { nodeId: target[0], portId: target[1] } });

const POSITION = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
/** Every point at one place: left of centre for A, right for B. Stateless, so a frame is a function of nothing before it. */
const kernelAt = (x: number): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(${x.toFixed(1)}, 0.0, 0.0);
  return q;
}`;

/** Look B's layer on or off. A red point cloud at x = -0.5; with B, a green one at +0.5 added over it. */
function look(withB: boolean, bAt = 0.5): GraphDocument {
  return {
    revision: 1,
    nodes: {
      kernel_a: node("kernel_a", "pointKernel", { capacity: 16, attributes: POSITION, kernel: kernelAt(-0.5) }),
      points_a: node("points_a", "renderPoints", { count: 16, sizePixels: 6, color: [1, 0, 0, 1] }),
      kernel_b: node("kernel_b", "pointKernel", { capacity: 16, attributes: POSITION, kernel: kernelAt(bAt) }),
      points_b: node("points_b", "renderPoints", { count: 16, sizePixels: 6, color: [0, 1, 0, 1] }),
      layer_b: node("layer_b", "layer", { picture: "points_b", opacity: 1, blend: "add" }, !withB),
      output_out: node("output_out", "output", {}),
    },
    edges: {
      e1: edge("e1", ["kernel_a", "out"], ["points_a", "points"]),
      e2: edge("e2", ["kernel_b", "out"], ["points_b", "points"]),
      e3: edge("e3", ["points_a", "out"], ["layer_b", "below"]),
      e4: edge("e4", ["layer_b", "out"], ["output_out", "input"]),
    },
    groups: {},
  } as never;
}

/** A look of more distinct shaders than a fixed list of prepared artifacts would keep. */
function crowd(passes: number): LogicalExecutionPlan {
  const ids = Array.from({ length: passes }, (_, index) => `crowd${index}`);
  return {
    resources: ids.map((id) => ({ kind: "target", id, size: [4, 4], format: "rgba8unorm" })),
    passes: ids.map((id, index) => ({
      kind: "effect",
      id,
      nodeId: `n-${id}`,
      shader: `@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f { return vec4f(${index}.0 / 256.0); }`,
      target: id,
    })),
    diagnostics: [],
  } as unknown as LogicalExecutionPlan;
}

/** What the device was asked for, by method. */
type Calls = Record<string, number>;
const COUNTED = ["createShaderModule", "createComputePipeline", "createRenderPipeline", "createComputePipelineAsync", "createRenderPipelineAsync"] as const;

/** Dawn, with every shader module and pipeline the backend asks the device for counted. */
function countingHost(calls: Calls): GpuHost {
  const base = nodeGpuHost();
  return {
    label: base.label,
    async create(options) {
      const session = await base.create(options);
      const raw = (session.gpu.device as unknown as { gpu: Record<string, unknown> }).gpu;
      for (const name of COUNTED) {
        const original = raw[name] as (...args: unknown[]) => unknown;
        raw[name] = (...args: unknown[]) => {
          calls[name] = (calls[name] ?? 0) + 1;
          return original.apply(raw, args);
        };
      }
      return session;
    },
  };
}

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

async function stage() {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  const calls: Calls = {};
  const backend = createVgpuBackend({ host: countingHost(calls) });
  disposers.push(() => backend.dispose());
  const problems: string[] = [];
  backend.onDiagnostic((entry) => {
    if (entry.severity !== "info") problems.push(`${entry.severity} ${entry.code}: ${entry.message}`);
  });
  const capabilities = await backend.initialize({});
  const plan = (withB: boolean, bAt?: number): CompiledGraph => {
    const compiled = compileGraph({ graph: look(withB, bAt), settings: SETTINGS, registry, capabilities });
    expect(compiled.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    return compiled;
  };
  let frameIndex = 0;
  const render = (compiled: Awaited<ReturnType<typeof backend.compile>>): void => {
    backend.render(compiled, {
      frame: frameFromClock({ timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "offline", randomSeed: 7, fps: 60 }),
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [SIZE, SIZE],
    });
    frameIndex += 1;
  };
  const outputOf = (compiled: CompiledGraph): string => compiled.outputs.find((output) => output.nodeId === "output_out")!.resourceId;
  const reset = (): void => {
    for (const name of Object.keys(calls)) delete calls[name];
    prepared.calls = 0;
  };
  return { backend, calls, problems, plan, render, outputOf, reset };
}

/** The pixel at (x, y), RGBA bytes. */
const pixel = (bytes: Uint8Array, x: number, y: number): number[] => [...bytes.subarray((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 4)];
const LEFT = [SIZE / 4, SIZE / 2] as const;
const RIGHT = [(3 * SIZE) / 4, SIZE / 2] as const;

describe("T2005b — switching a look on", () => {
  it("a look seen before builds no shader module and no pipeline, and reflects no shader, after a look of more shaders than a fixed list keeps", async () => {
    const { backend, calls, problems, plan, render, outputOf, reset } = await stage();
    const off = plan(false);
    const on = plan(true);
    // The look's passes really differ: B brings a dispatch, a draw and an effect.
    const kinds = (compiled: CompiledGraph) => compiled.passes.map((pass) => pass.kind).sort().join(" ");
    expect(kinds(on)).not.toBe(kinds(off));

    render(await backend.compile(off));
    const first = await backend.compile(on);
    render(first);
    const seen = new Uint8Array((await backend.readOutput(outputOf(on))).bytes);
    // A look of 140 other shaders, then the look without B.
    await backend.compile(crowd(140));
    render(await backend.compile(off));

    reset();
    const again = await backend.compile(on);
    expect({ modules: calls["createShaderModule"] ?? 0, reflected: prepared.calls }).toEqual({ modules: 0, reflected: 0 });
    expect(COUNTED.filter((name) => name !== "createShaderModule").map((name) => calls[name] ?? 0)).toEqual([0, 0, 0, 0]);
    render(again);
    // And it renders what it rendered the first time.
    expect(new Uint8Array((await backend.readOutput(outputOf(on))).bytes)).toEqual(seen);
    expect(problems).toEqual([]);
  }, 60_000);

  it("builds every pipeline off the calling thread, the installed look renders until the new one is in, and the first frame after is the new look's", async () => {
    const { backend, calls, problems, plan, render, outputOf } = await stage();
    const off = plan(false);
    const on = plan(true);

    const before = await backend.compile(off);
    render(before);
    const shownOff = new Uint8Array((await backend.readOutput(outputOf(off))).bytes);
    expect(pixel(shownOff, ...LEFT)[0]).toBe(255);
    expect(pixel(shownOff, ...RIGHT)).toEqual([0, 0, 0, 255]);

    for (const name of COUNTED) delete calls[name];
    const switching = backend.compile(on);
    // What the switch asked of the device before its first wait: no pipeline synchronously.
    expect({ sync: (calls["createComputePipeline"] ?? 0) + (calls["createRenderPipeline"] ?? 0) }).toEqual({ sync: 0 });
    expect((calls["createComputePipelineAsync"] ?? 0) + (calls["createRenderPipelineAsync"] ?? 0)).toBeGreaterThan(0);

    // The installed look still renders, unchanged, while the new one's pipelines compile.
    render(before);
    const during = backend.readOutput(outputOf(off));
    const after = await switching;
    expect(new Uint8Array((await during).bytes)).toEqual(shownOff);

    render(after);
    const shownOn = new Uint8Array((await backend.readOutput(outputOf(on))).bytes);
    expect(pixel(shownOn, ...LEFT)[0]).toBe(255);
    expect(pixel(shownOn, ...RIGHT)[1]).toBe(255);

    // Byte for byte what a backend that compiled the look cold renders on the same frame.
    const cold = await stage();
    const coldOff = await cold.backend.compile(cold.plan(false));
    cold.render(coldOff);
    cold.render(coldOff);
    const coldOn = await cold.backend.compile(cold.plan(true));
    cold.render(coldOn);
    expect(new Uint8Array((await cold.backend.readOutput(cold.outputOf(on))).bytes)).toEqual(shownOn);
    expect([...problems, ...cold.problems]).toEqual([]);
  }, 60_000);
});

/**
 * T2007b — AFTER THE WARM-UP, A LOOK'S FIRST SWITCH BUILDS NOTHING.
 *
 * T2005b left a look's FIRST switch preparing its shaders and creating their modules on the
 * calling thread (60-170 ms a look on the pom-pom show). The warm-up hands the backend every
 * state the document's banks switch to (`primePasses`), between frames, and the backend
 * builds those passes on the device before any switch asks. Look B brings a kernel no other
 * look has (its own module and pipeline), its draw and the Layer's composite.
 */
describe("T2007b — a look built ahead", () => {
  it("the first switch to a warmed look asks the device for no module and no pipeline and reflects no shader, and renders what a cold backend renders", async () => {
    const { backend, calls, problems, plan, render, outputOf, reset } = await stage();
    // B at its own place: a kernel no other test here prepared, so its reflection is this test's.
    const off = plan(false, 0.25);
    const on = plan(true, 0.25);
    const installed = await backend.compile(off);
    render(installed);

    reset();
    const plans = [on][Symbol.iterator]();
    const report = await backend.primePasses!({ next: async () => plans.next() }, { slot: async () => 1_000 });
    expect(report).toMatchObject({ plans: 1, complete: true });
    // It built the look: the shaders B brings were reflected and their modules made, ahead.
    expect(prepared.calls).toBeGreaterThan(0);
    expect(calls["createShaderModule"] ?? 0).toBeGreaterThan(0);
    expect((calls["createComputePipelineAsync"] ?? 0) + (calls["createRenderPipelineAsync"] ?? 0)).toBeGreaterThan(0);

    reset();
    const first = await backend.compile(on);
    expect({ modules: calls["createShaderModule"] ?? 0, reflected: prepared.calls }).toEqual({ modules: 0, reflected: 0 });
    expect(COUNTED.filter((name) => name !== "createShaderModule").map((name) => calls[name] ?? 0)).toEqual([0, 0, 0, 0]);

    // Rendering it is the cold backend's frame, byte for byte, on the same frame index.
    render(first);
    const shown = new Uint8Array((await backend.readOutput(outputOf(on))).bytes);
    expect(pixel(shown, (5 * SIZE) / 8, SIZE / 2)[1]).toBe(255);
    const cold = await stage();
    cold.render(await cold.backend.compile(cold.plan(false, 0.25)));
    cold.render(await cold.backend.compile(cold.plan(true, 0.25)));
    expect(new Uint8Array((await cold.backend.readOutput(cold.outputOf(on))).bytes)).toEqual(shown);
    expect([...problems, ...cold.problems]).toEqual([]);
  }, 60_000);
});
