import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import type { GraphDocument } from "../../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { DEFAULT_POINT_ATTRIBUTES } from "../../../nodes/definitions/points.ts";
import { pointRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { probeDawn } from "./node-gpu-host.ts";
import { capturingHost, drawSynthesizedPreview } from "./preview-synthesis-fixture.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";

/**
 * T2035b — A SIMULATION NOTHING READS IS HELD, AND ITS STATE WITH IT, on Dawn through the
 * compiler: a stepped Point Kernel (Substeps 2 × Iterations 2: a loop region of four runs with
 * a swap between each, and the pair's own swap pass after its consumer) drawn by one Render
 * Points. Its draw is skipped the way a Geometry's Visible skips one: the per-frame `skip`
 * value, pushed through `updateUniforms`.
 *
 * The kernel's value IS its history: 9 on its first run, one more on every run after. So what
 * the buffer holds says how often the kernel ran and from which half of its pair it read: a
 * swap that ran without its kernel leaves the halves' roles turned, and the next run then
 * counts on from the value before the last. Why it matters: a coat that came back one step
 * behind, or that never seeded because its seeding frame passed while it was held, is a
 * picture that is wrong only after someone walked out and in again.
 */

const SETTINGS = {
  outputResolution: { width: 32, height: 32 },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
} as never;

const KERNEL =
  "fn process(p: Point, ctx: PointCtx) -> Point {\n  var q = p;\n  if (ctx.firstRun == 1u) { q.position = vec3f(9.0, 0.0, 0.0); }\n  else { q.position = p.position + vec3f(1.0, 0.0, 0.0); }\n  return q;\n}";

const GRAPH = {
  revision: 1,
  nodes: {
    sim: {
      id: "sim", type: "pointKernel", definitionVersion: 1, position: { x: 0, y: 0 },
      parameters: {
        capacity: 1, seed: 7, substeps: 2, iterations: 2,
        attributes: '[{"name":"position","type":"vec3f","semantic":"position","default":[0,0,0]}]',
        kernel: KERNEL,
      },
    },
    draw: { id: "draw", type: "renderPoints", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: 1, sizePixels: 4 } },
    out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
  },
  edges: {
    e1: { id: "e1", source: { nodeId: "sim", portId: "out" }, target: { nodeId: "draw", portId: "points" } },
    e2: { id: "e2", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  },
  groups: {},
} as never as GraphDocument;

interface Rig {
  /** Renders the next frame; returns how many of the kernel's runs it encoded. */
  frame(): number;
  /** Skips or draws the kernel's only reader. */
  seen(visible: boolean): void;
  /** The kernel's value, read back. NOTE: a readback is a reader, so the kernel runs from then on. */
  value(): Promise<number>;
  clearBuffers(): void;
  recompileValues(): Promise<void>;
  /** A structural compile that redefines nothing of the kernel's (the output grows), so its buffers are carried. */
  restructure(): Promise<void>;
  /** Opens a preview of the kernel's points (the node's tile, a viewer on it); returns its close. */
  watch(): () => void;
  readonly sweeps: () => number;
  readonly held: () => number;
}

async function withRig<T>(body: (rig: Rig) => Promise<T>): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const registry = createNodeRegistry(allNodeDefinitions).view();
  const plan = compileGraph({ graph: GRAPH, settings: SETTINGS, registry, capabilities: CAPABILITIES, sinks: [{ nodeId: "sim", portId: "out", kind: "preview" }] });
  expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const draws = (plan.passes as ReadonlyArray<{ kind: string; id: string; nodeId?: string }>).filter((pass) => pass.kind === "draw" && pass.nodeId === "draw");
  expect(draws.length).toBeGreaterThan(0);
  const { host, session } = capturingHost();
  const backend = createVgpuBackend({ host });
  const errors: string[] = [];
  try {
    await backend.initialize({});
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.severity === "error") errors.push(diagnostic.message);
    });
    let compiled = await backend.compile(plan);
    let runs = 0;
    backend.onCpuTimings((spans) => {
      runs = Object.keys(spans).filter((name) => name.startsWith("sim")).length;
    });
    let index = 0;
    const result = await body({
      frame: () => {
        runs = 0;
        backend.render(compiled, {
          frame: { timeSeconds: index / 60, deltaSeconds: 1 / 60, frameIndex: index, mode: "offline", randomSeed: 7 },
          pointer: { x: 0, y: 0, buttons: 0 },
          resolution: [32, 32],
        });
        index += 1;
        return runs;
      },
      seen: (visible) => {
        for (const pass of draws) backend.updateUniforms({ passId: pass.id, values: {}, skip: !visible });
      },
      value: async () => pointRegionSlice(await backend.readBuffer(pointStorageId("sim")), DEFAULT_POINT_ATTRIBUTES, 1, "position").floats[0] as number,
      clearBuffers: () => backend.resetTemporalHistory(undefined, { buffers: true, silent: true }),
      recompileValues: async () => {
        await backend.compile(plan);
      },
      restructure: async () => {
        const builds = backend.status.resourceBuilds;
        const larger = { ...(SETTINGS as object), outputResolution: { width: 48, height: 48 } } as never;
        compiled = await backend.compile(compileGraph({ graph: GRAPH, settings: larger, registry, capabilities: CAPABILITIES, sinks: [{ nodeId: "sim", portId: "out", kind: "preview" }] }));
        expect(backend.status.resourceBuilds).toBeGreaterThan(builds);
      },
      watch: () => {
        const device = session()?.gpu.gpu as unknown as GPUDevice;
        return drawSynthesizedPreview({ backend, device, outputs: plan.outputs, nodeId: "sim", portId: "out", tileEdge: 64 }).dispose;
      },
      sweeps: () => backend.status.livenessSweeps ?? -1,
      held: () => backend.status.heldPasses ?? -1,
    });
    expect(errors).toEqual([]);
    return result;
  } finally {
    backend.dispose();
  }
}

/** The value after `frames` frames of a kernel that was never held: 9 on the first run, then one a run, four runs a frame. */
const after = (frames: number): number => 9 + 4 * frames - 1;

describe("a stepped kernel whose only reader is skipped is held with its state (T2035b)", () => {
  it("the fixture counts runs: never held, the value after N frames is 9 + 4N - 1, and every frame encodes the four runs", async () => {
    await withRig(async (rig) => {
      expect([rig.frame(), rig.frame(), rig.frame()]).toEqual([4, 4, 4]);
      expect(rig.held()).toBe(0);
      expect(await rig.value()).toBe(after(3));
    });
  });

  it.each([1, 2, 3])("held for %i frames it encodes no run, and goes on from the value it had: the swap between runs and the pair's swap pass were held with it", async (heldFor) => {
    await withRig(async (rig) => {
      rig.frame();
      rig.frame();
      rig.seen(false);
      for (let frame = 0; frame < heldFor; frame += 1) expect(rig.frame()).toBe(0);
      // The four runs and the pair's swap pass.
      expect(rig.held()).toBe(2);
      rig.seen(true);
      expect([rig.frame(), rig.frame()]).toEqual([4, 4]);
      expect(rig.held()).toBe(0);
      // Four frames were seen: the value is that of four frames, not of 4 + heldFor (stepped
      // unseen), not of two (reset), and not one behind (a swap that ran alone).
      expect(await rig.value()).toBe(after(4));
    });
  });

  it("a kernel that has not run yet takes its first-run path on the first frame it runs: the seeding frame it was held through is owed to it", async () => {
    await withRig(async (rig) => {
      rig.seen(false);
      expect([rig.frame(), rig.frame(), rig.frame()]).toEqual([0, 0, 0]);
      rig.seen(true);
      expect([rig.frame(), rig.frame()]).toEqual([4, 4]);
      // Seeded with 9 on its own first run. Unseeded it would count up from the buffer's zeros: 8.
      expect(await rig.value()).toBe(after(2));
    });
  });

  it("the first run it is owed survives a structural compile that carries its buffers: held from the start, through the rebuild, it still seeds on the frame it first runs", async () => {
    await withRig(async (rig) => {
      rig.seen(false);
      expect([rig.frame(), rig.frame()]).toEqual([0, 0]);
      await rig.restructure();
      // The new plan's draws are skipped as the old one's were (in the app the plan itself says so).
      rig.seen(false);
      expect(rig.frame()).toBe(0);
      rig.seen(true);
      expect([rig.frame(), rig.frame()]).toEqual([4, 4]);
      expect(await rig.value()).toBe(after(2));
    });
  });

  it("a seek's clear while it is held: it starts again on the frame it returns, as a kernel that ran through the clear does", async () => {
    await withRig(async (rig) => {
      rig.frame();
      rig.frame();
      rig.seen(false);
      rig.frame();
      rig.clearBuffers();
      expect([rig.frame(), rig.frame()]).toEqual([0, 0]);
      rig.seen(true);
      expect(rig.frame()).toBe(4);
      expect(await rig.value()).toBe(after(1));
    });
  });

  it("a readback is a reader: the first one returns the state the kernel was held in, and from the next frame it runs though its draw is still skipped", async () => {
    await withRig(async (rig) => {
      rig.frame();
      rig.seen(false);
      expect(rig.frame()).toBe(0);
      expect(await rig.value()).toBe(after(1));
      expect([rig.frame(), rig.frame()]).toEqual([4, 4]);
      expect(await rig.value()).toBe(after(3));
    });
  });

  it("a preview of the kernel's points is a reader: it runs while the preview is open though its draw is skipped, and is held again once the preview closes", async () => {
    await withRig(async (rig) => {
      rig.frame();
      rig.seen(false);
      expect(rig.frame()).toBe(0);
      const close = rig.watch();
      expect([rig.frame(), rig.frame()]).toEqual([4, 4]);
      close();
      expect(rig.frame()).toBe(0);
      rig.seen(true);
      expect(rig.frame()).toBe(4);
      // One frame, two watched, one more: four frames of runs, none for the two it was held in.
      expect(await rig.value()).toBe(after(4));
    });
  });

  it("a steady frame decides nothing again (§V1047): one sweep when the skip moves, none over the frames between, none for a values-only compile that moves no skip", async () => {
    await withRig(async (rig) => {
      rig.frame();
      const first = rig.sweeps();
      expect(first).toBe(1);
      for (let frame = 0; frame < 10; frame += 1) rig.frame();
      expect(rig.sweeps()).toBe(first);
      rig.seen(false);
      rig.frame();
      expect(rig.sweeps()).toBe(first + 1);
      for (let frame = 0; frame < 10; frame += 1) rig.frame();
      rig.seen(false); // the animator pushing the value it already pushed
      rig.frame();
      expect(rig.sweeps()).toBe(first + 1);
      rig.seen(true);
      rig.frame();
      await rig.recompileValues();
      await rig.recompileValues();
      for (let frame = 0; frame < 10; frame += 1) rig.frame();
      expect(rig.sweeps()).toBe(first + 2);
      expect(rig.held()).toBe(0);
    });
  });
});
