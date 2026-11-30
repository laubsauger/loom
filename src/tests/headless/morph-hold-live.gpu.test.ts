// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { createAppRuntime } from "../../app/app-runtime.ts";
import type { AppRuntime } from "../../app/app-runtime.ts";
import { transportHolderFor, type TransportHandlers } from "../../app/transport-commands.ts";
import { useFrameLoop } from "../../app/use-frame-loop.ts";
import { useGraphCompile } from "../../app/use-graph-compile.ts";
import type { BackendCapabilities, CompiledExecutionPlan, FrameInputs, LogicalExecutionPlan } from "../../domain/types/backend.ts";
import { presetBankNode } from "../../domain/presets/test-support.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { setListDocument } from "../../examples/documents/set-list.ts";
import type { LoomBackend } from "../../runtime/backend/index.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";

/**
 * T1885b — A LOOK THAT FADES OUT IS RENDERED UNTIL ITS FADE ENDS, IN THE LIVE LOOP.
 *
 * The app's own wiring (`useGraphCompile` feeding `useFrameLoop`) over a real vgpu backend
 * on Dawn, stepped by hand. A bank fades a look's level to nothing over 30 frames and
 * switches its Layer off: the owner's fire `off`. Before this the Layer left the plan on
 * the first frame, so the fade was a cut.
 *
 * Read where a person reads it, the plan each frame was rendered with:
 *   - every frame of the fade still renders the look;
 *   - the first frame after the fade does not, and none after it;
 *   - the loop never stops stepping: one frame per step, in order;
 *   - two structural compiles in all: the recall (a revision) and the end of the hold.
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

const FPS = 60;
const FADE_FRAMES = 30;
const SETTINGS = { ...setListDocument.settings, fps: FPS, outputResolution: { width: 160, height: 90 } };

const node = (id: string, type: string, parameters: Record<string, unknown>): GraphNode =>
  ({ id, type, label: id, definitionVersion: 1, position: { x: 0, y: 0 }, parameters }) as GraphNode;

/** blue → layer_fire(below), whose picture is red through level_fade; a bank fades the level and switches the Layer. */
const stage = (): GraphDocument => ({
  revision: 1,
  nodes: {
    blue: node("blue", "solid", { color: [0, 0, 1, 1] }),
    red: node("red", "solid", { color: [1, 0, 0, 1] }),
    level_fade: node("level_fade", "level", { brightness: 1 }),
    layer_fire: node("layer_fire", "layer", { picture: "level_fade", opacity: 1, blend: "replace" }),
    out: node("out", "output", {}),
    presets_fire: presetBankNode("presets_fire", "presets_fire", "level_fade.brightness, layer_fire.@on", [
      { name: "flames", values: { level_fade: { brightness: 1 } }, on: { layer_fire: true } },
      { name: "off", values: { level_fade: { brightness: 0 } }, on: { layer_fire: false } },
    ]),
  },
  edges: {
    e0: { id: "e0", source: { nodeId: "blue", portId: "out" }, target: { nodeId: "layer_fire", portId: "below" } },
    e1: { id: "e1", source: { nodeId: "red", portId: "out" }, target: { nodeId: "level_fade", portId: "input" } },
    e2: { id: "e2", source: { nodeId: "layer_fire", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  },
  groups: {},
});

/**
 * Whether a plan renders the look: a Layer that is off emits no pass (T1498b). Its picture's
 * own chain is no marker here, because the editor previews every node and so keeps it alive.
 */
const rendersLook = (plan: LogicalExecutionPlan | undefined): boolean | null =>
  plan === undefined ? null : plan.passes.some((pass) => (pass as { readonly id: string }).id.startsWith("layer_fire#"));

interface Rig {
  readonly runtime: AppRuntime;
  readonly renders: Array<{ frame: number; plan: LogicalExecutionPlan | undefined }>;
  readonly compiles: LogicalExecutionPlan[];
  /** The scheduled loop's tick, as `backend.loop` was handed it. */
  tick(): void;
  transport(): TransportHandlers;
  readonly reported: string[];
  diagnostics(): readonly unknown[];
  dispose(): void;
}

async function mount(): Promise<Rig> {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  const real = createVgpuBackend({ host: nodeGpuHost() });
  const reported: string[] = [];
  real.onDiagnostic((entry) => {
    if (entry.severity !== "info") reported.push(`${entry.severity} ${entry.code}: ${entry.message}`);
  });
  await real.initialize({});
  let scheduled: (() => void) | null = null;
  const logical = new Map<string, LogicalExecutionPlan>();
  const compiles: LogicalExecutionPlan[] = [];
  const renders: Rig["renders"] = [];
  const backend = new Proxy(real, {
    get(target, property, receiver) {
      if (property === "loop") {
        return (onFrame: () => void) => {
          scheduled = onFrame;
          return {
            stop() {
              if (scheduled === onFrame) scheduled = null;
            },
          };
        };
      }
      if (property === "compile") {
        return async (plan: LogicalExecutionPlan): Promise<CompiledExecutionPlan> => {
          const compiled = await target.compile(plan);
          logical.set(compiled.id, plan);
          compiles.push(plan);
          return compiled;
        };
      }
      if (property === "render") {
        return (compiled: CompiledExecutionPlan, inputs: FrameInputs) => {
          renders.push({ frame: inputs.frame.frameIndex, plan: logical.get(compiled.id) });
          target.render(compiled, inputs);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  }) as LoomBackend;

  const runtime: AppRuntime = createAppRuntime({
    identityStorage: null,
    actor: { kind: "human", id: "tester", label: "Tester" },
    document: { ...structuredClone(setListDocument), graph: stage(), settings: SETTINGS },
  });
  const view = renderHook(() => {
    const compiled = useGraphCompile(runtime, CAPABILITIES);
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
  return {
    runtime,
    renders,
    compiles,
    tick: () => {
      if (scheduled === null) throw new Error("the loop is not running");
      scheduled();
    },
    transport: () => {
      const handlers = transportHolderFor(runtime.bus).current;
      if (handlers === null) throw new Error("no transport");
      return handlers;
    },
    reported,
    diagnostics: () => view.result.current.diagnostics,
    dispose: () => {
      view.unmount();
      runtime.dispose();
      real.dispose();
    },
  };
}

/** A macrotask turn or two, as the gap between display frames gives a compile. */
const gap = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("T1885b — the live loop holds a faded-out look until its fade ends", () => {
  it("renders the look on every frame of the fade, drops it on the frame after, and never stops stepping", async () => {
    const rig = await mount();
    try {
      expect(rendersLook(rig.compiles[0])).toBe(true);
      await act(async () => {
        rig.transport().togglePlay();
        await gap();
      });
      expect(rig.transport().isPlaying()).toBe(false);
      // A few frames first, so the recall is stamped with a moment that is not the clock's zero.
      for (let index = 0; index < 5; index += 1) {
        await act(async () => {
          rig.transport().stepFrame(1);
          await gap();
        });
      }
      const recalledAfter = rig.renders.at(-1)?.frame ?? -1;
      const compilesBefore = rig.compiles.length;

      await act(async () => {
        const result = await rig.runtime.bus.execute(
          "preset.recall",
          { nodeId: "presets_fire", name: "off", morph: { seconds: FADE_FRAMES / FPS, curve: "linear" } },
          rig.runtime.invocation,
        );
        expect(result.status).toBe("applied");
        await gap();
      });
      // The document holds the end state from the recall on.
      expect(rig.runtime.bus.store.getGraph().nodes["layer_fire"]?.ui?.bypassed).toBe(true);

      const from = rig.renders.length;
      for (let index = 0; index < FADE_FRAMES + 12; index += 1) {
        await act(async () => {
          rig.transport().stepFrame(1);
          await gap();
          await gap();
        });
      }
      const after = rig.renders.slice(from);
      // One frame per step, in order: nothing was held back or skipped.
      expect(after.map((entry) => entry.frame)).toEqual(Array.from({ length: FADE_FRAMES + 12 }, (_, index) => recalledAfter + 1 + index));

      const look = after.map((entry) => rendersLook(entry.plan));
      const lastWithLook = look.lastIndexOf(true);
      // Held for the fade: within a frame of its length (the record is stamped with the frame before the recall).
      expect(lastWithLook + 1).toBeGreaterThanOrEqual(FADE_FRAMES - 1);
      expect(lastWithLook + 1).toBeLessThanOrEqual(FADE_FRAMES + 1);
      // And then gone for good: no frame after the hold renders it, none inside the hold lacks it.
      expect(look.slice(0, lastWithLook + 1).every((on) => on === true)).toBe(true);
      expect(look.slice(lastWithLook + 1).every((on) => on === false)).toBe(true);

      // The recall's plan still renders the look; the hold's end is the one further compile.
      const since = rig.compiles.slice(compilesBefore);
      expect(since.map(rendersLook)).toEqual([true, false]);
      expect(rig.diagnostics()).toEqual([]);
      expect(rig.reported).toEqual([]);
    } finally {
      rig.dispose();
    }
  }, 180_000);

  it("while PLAYING, the look is still rendered right after the recall and is gone once the fade has run", async () => {
    const rig = await mount();
    try {
      // Playing from the mount: frames come from the scheduled tick, and the frame before the
      // hold's end asks for the plan after it (`askAhead`), on the absolute clock.
      expect(rig.transport().isPlaying()).toBe(true);
      for (let index = 0; index < 5; index += 1) {
        await act(async () => {
          rig.tick();
          await gap();
        });
      }
      await act(async () => {
        const result = await rig.runtime.bus.execute(
          "preset.recall",
          { nodeId: "presets_fire", name: "off", morph: { seconds: FADE_FRAMES / FPS, curve: "linear" } },
          rig.runtime.invocation,
        );
        expect(result.status).toBe("applied");
        await gap();
      });
      const from = rig.renders.length;
      await act(async () => {
        rig.tick();
        await gap();
      });
      // The first frame after the recall: the document says off, the picture still has the look.
      expect(rig.renders.length).toBeGreaterThan(from);
      expect(rendersLook(rig.renders.at(-1)?.plan)).toBe(true);

      // The live clock follows wall time, so tick until the fade's length has certainly passed.
      const until = performance.now() + (FADE_FRAMES / FPS) * 1000 + 400;
      while (performance.now() < until) {
        await act(async () => {
          rig.tick();
          await gap();
        });
      }
      const after = rig.renders.slice(from).map((entry) => rendersLook(entry.plan));
      expect(after.at(-1)).toBe(false);
      // Once gone it does not come back: no flip between the two plans at the boundary.
      expect(after.slice(after.indexOf(false)).every((on) => on === false)).toBe(true);
      // Frames kept coming the whole time: the loop was never left waiting for a plan.
      expect(after.length).toBeGreaterThan(FADE_FRAMES / 2);
      // And no tick was held for the hold's plan: holding froze the picture for a compile's
      // length at every faded switch (200 ms in the owner's show file).
      expect(rig.runtime.telemetry.snapshot().heldTicks).toBe(0);
      expect(rig.diagnostics()).toEqual([]);
      expect(rig.reported).toEqual([]);
    } finally {
      rig.dispose();
    }
  }, 180_000);
});
