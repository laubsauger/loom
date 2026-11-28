// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { createAppRuntime } from "./app-runtime.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { useRuntimeCommands } from "./runtime-commands.ts";
import { useFrameLoop } from "./use-frame-loop.ts";
import { useGraphCompile } from "./use-graph-compile.ts";
import type { BackendCapabilities, CompiledExecutionPlan, FrameInputs, LogicalExecutionPlan } from "../domain/types/backend.ts";
import type { GraphPatchOperation } from "../domain/types/patch.ts";
import type { ProjectDocument } from "../domain/types/graph.ts";
import { document, edge, graph, node, settings } from "../examples/documents/builders.ts";
import type { LoomBackend } from "../runtime/backend/index.ts";
import { nodeGpuHost, probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../runtime/backend/vgpu/vgpu-backend.ts";

/**
 * T1853b — A FEEDBACK LOOP KEEPS ITS STATE ACROSS A STRUCTURAL EDIT THAT DOES NOT REDEFINE IT,
 * through the app's own wiring: a patch on the bus, `useGraphCompile`, `useFrameLoop`, and a
 * real vgpu backend on Dawn (no scheduler: every render is a step this file asked for, or
 * one an install made).
 *
 * The shape is the one from `projects/dancer-mapping`: a `feedback` naming its `source`, and
 * a Custom WGSL · Multi reading it on More. The loop COUNTS — each frame adds one byte to
 * what the Feedback held — so the byte read back is the number of frames its state has lived
 * through, and it is compared with the number of frames the backend was handed since the
 * state began. A loop that restarted reads fewer. Exact bytes (§V147).
 *
 * `backend/vgpu/feedback-carry.gpu.test.ts` states the same rule one layer down, where the
 * plan is handed to the backend directly.
 */

afterEach(cleanup);

let dawnError: string | undefined;
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
}, 60_000);

const CAPABILITIES: BackendCapabilities = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
};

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

/** The counting loop, and beside it a branch the loop never reads, joined at the Add. */
const COUNTING: ProjectDocument = document(
  "feedback-carry",
  "feedback carry",
  settings({ outputResolution: { width: 8, height: 8 }, workingFormat: "rgba8unorm" }),
  graph(
    [
      node("seed", "solid", [0, 0], { color: [0, 0, 0, 1] }, { label: "solid_seed" }),
      node("held", "feedback", [0, 200], { source: "wgsl_count", persistence: 1, clearColor: [0, 0, 0, 0], substeps: 1, reset: false }, { label: "feedback_count" }),
      node("count", "customWgslMulti", [300, 0], { source: COUNT(1) }, { label: "wgsl_count" }),
      node("side", "solid", [0, 400], { color: [0, 0, 0, 1] }, { label: "solid_side" }),
      node("sideFx", "customWgsl", [300, 400], { source: SIDE("1.0") }, { label: "wgsl_side" }),
      node("mix", "add", [600, 200], {}, { label: "add_mix" }),
      node("out", "output", [900, 200], {}, { label: "output_main" }),
    ],
    [
      edge("e1", ["seed", "out"], ["count", "input"]),
      edge("e2", ["held", "out"], ["count", "more"]),
      edge("e3", ["side", "out"], ["sideFx", "input"]),
      edge("e4", ["sideFx", "out"], ["mix", "in2"]),
      edge("e5", ["count", "out"], ["mix", "in1"]),
      edge("e6", ["mix", "out"], ["out", "input"]),
    ],
  ),
);

interface Rig {
  readonly runtime: AppRuntime;
  /** Frames the backend was handed, in order. Emptied by a test where its state begins. */
  readonly renders: number[];
  step(frames: number): Promise<void>;
  /** One structural patch, and the install it causes. */
  edit(operations: GraphPatchOperation[]): Promise<void>;
  /** A command that changes the plan, and the install it causes. */
  command(name: string, input: unknown): Promise<void>;
  /** The loop's own output: the count. */
  count(): Promise<number>;
  dispose(): void;
}

async function mount(): Promise<Rig> {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  const real = createVgpuBackend({ host: nodeGpuHost() });
  await real.initialize({});
  const renders: number[] = [];
  let installs = 0;
  const backend = new Proxy(real, {
    get(target, property, receiver) {
      if (property === "loop") return () => ({ stop() {} });
      if (property === "compile") {
        return async (plan: LogicalExecutionPlan): Promise<CompiledExecutionPlan> => {
          const compiled = await target.compile(plan);
          installs += 1;
          return compiled;
        };
      }
      if (property === "render") {
        return (compiled: CompiledExecutionPlan, inputs: FrameInputs) => {
          renders.push(inputs.frame.frameIndex);
          target.render(compiled, inputs);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  }) as LoomBackend;

  const runtime = createAppRuntime({
    identityStorage: null,
    actor: { kind: "human", id: "tester", label: "Tester" },
    document: structuredClone(COUNTING),
  });
  const view = renderHook(() => {
    const compiled = useGraphCompile(runtime, CAPABILITIES);
    useRuntimeCommands({ bus: runtime.bus, backend, compiled: compiled.compiled });
    return useFrameLoop({
      bus: runtime.bus,
      backend,
      compiled: compiled.compiled,
      settings: runtime.settings,
      animate: compiled.animate,
      valuesOnly: compiled.valuesOnly,
      resetFeedback: compiled.resetFeedback,
      documentBoundary: compiled.documentBoundary,
      warmPlan: compiled.warmPlan,
      timeline: compiled.timeline,
      telemetry: runtime.telemetry,
    });
  });
  await waitFor(() => expect(view.result.current.installedPlan).not.toBeNull(), { timeout: 20_000 });
  await act(async () => {
    await runtime.bus.execute("transport.pause", {}, runtime.invocation);
  });
  const landed = async (run: () => Promise<{ status: string; diagnostics: ReadonlyArray<{ message: string }> }>): Promise<void> => {
    const before = installs;
    await act(async () => {
      const result = await run();
      expect(result.status, result.diagnostics.map((each) => each.message).join("; ")).toBe("applied");
    });
    // A structural revision reaches the device as a compile; the frame loop installs it.
    await waitFor(() => expect(installs).toBeGreaterThan(before), { timeout: 20_000 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return {
    runtime,
    renders,
    step: async (frames) => {
      await act(async () => {
        await runtime.bus.execute("transport.stepFrame", { frames }, runtime.invocation);
      });
    },
    edit: (operations) =>
      landed(() => runtime.bus.execute("graph.applyPatch", { baseRevision: runtime.bus.store.getRevision(), label: "edit", operations }, runtime.invocation)),
    command: (name, input) => landed(() => runtime.bus.execute(name as "graph.applyPatch", input as never, runtime.invocation)),
    count: async () => (await real.readOutput("target:count:out")).bytes[0]!,
    dispose: () => {
      view.unmount();
      runtime.dispose();
      real.dispose();
    },
  };
}

const N = 5;

/** Mounts, clears, and runs N frames: the state has lived through exactly `renders.length` frames. */
async function counting(): Promise<Rig> {
  const rig = await mount();
  await act(async () => {
    await rig.runtime.bus.execute("runtime.resetFeedback", {}, rig.runtime.invocation);
  });
  rig.renders.length = 0;
  await rig.step(N);
  // The premise: the loop counts the frames it was handed.
  expect(rig.renders.length).toBeGreaterThanOrEqual(N);
  expect(await rig.count()).toBe(rig.renders.length);
  return rig;
}

describe("a feedback loop keeps its state across a structural edit that does not redefine it (T1853b)", () => {
  const keeps = (name: string, operations: GraphPatchOperation[]): void => {
    it(name, async () => {
      const rig = await counting();
      try {
        await rig.edit(operations);
        await rig.step(1);
        // Every frame since the state began, across the rebuild. A restart reads at most the
        // frames since the edit.
        expect(rig.renders.length).toBeGreaterThan(N);
        expect(await rig.count()).toBe(rig.renders.length);
      } finally {
        rig.dispose();
      }
    }, 120_000);
  };

  keeps("switching an unrelated node off (a preset's `on` row, §T1770b)", [{ op: "setNodeUi", nodeId: "sideFx", ui: { bypassed: true } }]);
  keeps("a shader edit on an unrelated node (`set_shader_source`)", [{ op: "setShaderSource", nodeId: "sideFx", source: SIDE("0.5") }]);
  keeps("adding and wiring an unrelated node", [
    { op: "addNode", ref: "$extra", type: "level", position: { x: 450, y: 400 }, label: "level_extra" },
    { op: "disconnect", edgeIds: ["e4"] },
    { op: "connect", source: { nodeId: "sideFx", portId: "out" }, target: { nodeId: "$extra", portId: "input" } },
    { op: "connect", source: { nodeId: "$extra", portId: "out" }, target: { nodeId: "mix", portId: "in2" } },
  ]);

  it("a shader edit on the loop's OWN source: the new text runs on the count the old one left", async () => {
    const rig = await counting();
    try {
      const before = rig.renders.length;
      await rig.edit([{ op: "setShaderSource", nodeId: "count", source: COUNT(3) }]);
      await rig.step(1);
      const since = rig.renders.length - before;
      expect(since).toBeGreaterThan(0);
      // `before` frames of +1, then `since` frames of +3. A restart reads 3 × since.
      expect(await rig.count()).toBe(before + 3 * since);
    } finally {
      rig.dispose();
    }
  }, 120_000);
});

describe("and drops it when what the state IS changed (T1853b, §V22)", () => {
  it("a project resolution change restarts the count", async () => {
    const rig = await counting();
    try {
      const before = rig.renders.length;
      await rig.command("project.setSettings", { settings: { outputResolution: { width: 16, height: 16 } } });
      await rig.step(1);
      const since = rig.renders.length - before;
      expect(since).toBeGreaterThan(0);
      expect(await rig.count()).toBe(since);
    } finally {
      rig.dispose();
    }
  }, 120_000);

  it("re-pointing `source` at another node restarts the count", async () => {
    const rig = await counting();
    try {
      const before = rig.renders.length;
      // The Feedback now records the side branch (black): the loop reads 0 and writes 1,
      // every frame. Carried, it would read the old count once more first.
      await rig.edit([{ op: "setParameters", nodeId: "held", parameters: { source: "wgsl_side" } }]);
      await rig.step(1);
      expect(rig.renders.length).toBeGreaterThan(before);
      expect(await rig.count()).toBe(1);
    } finally {
      rig.dispose();
    }
  }, 120_000);

  it("`reset_feedback` on the Feedback node restarts the count", async () => {
    const rig = await counting();
    try {
      await act(async () => {
        await rig.runtime.bus.execute("runtime.resetFeedback", { nodeIds: ["held"] }, rig.runtime.invocation);
      });
      const before = rig.renders.length;
      await rig.step(1);
      expect(await rig.count()).toBe(rig.renders.length - before);
    } finally {
      rig.dispose();
    }
  }, 120_000);
});
