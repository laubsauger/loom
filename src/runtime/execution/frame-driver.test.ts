import { describe, expect, it, vi } from "vitest";
import type {
  BackendCapabilities,
  CompiledExecutionPlan,
  FrameInputs,
} from "../../domain/types/backend.ts";
import type { TransportSource } from "../../domain/types/frame.ts";
import type { BackendStatus, FrameLoopSettings, LoomBackend } from "../backend/backend-types.ts";
import { createFrameDriver } from "./frame-driver.ts";
import { offlineTransport } from "./offline-transport.ts";
import { createPointerSource } from "./pointer.ts";

/**
 * The driver is pure scheduling and input assembly, so it is tested against a recording
 * backend rather than a GPU. What matters here is that time comes from the transport and
 * from nowhere else (§V44, §V49), and that a frame is only ever rendered for a plan.
 */
function recordingBackend(): LoomBackend & {
  readonly calls: FrameInputs[];
  /** Every settings object `loop()` was started with, in order (T933). */
  readonly loopSettings: Array<FrameLoopSettings>;
  tick(): void;
  readonly looping: boolean;
} {
  const calls: FrameInputs[] = [];
  const loopSettings: FrameLoopSettings[] = [];
  let onTick: (() => void) | undefined;

  const status: BackendStatus = {
    initialized: true,
    disposed: false,
    halted: false,
    deviceGeneration: 1,
    temporalResets: 0,
    resourceBuilds: 1,
    framesSubmitted: 0,
    readbacks: 0,
    stale: false,
    estimatedResourceBytes: 0,
  };

  return {
    calls,
    loopSettings,
    status,
    get looping() {
      return onTick !== undefined;
    },
    tick() {
      onTick?.();
    },
    initialize: () => Promise.resolve({} as BackendCapabilities),
    compile: (plan) => Promise.resolve({ id: "plan-1", logical: plan }),
    render(_plan, inputs) {
      calls.push(inputs);
    },
    resize() {},
    readOutput: () =>
      Promise.resolve({ width: 0, height: 0, format: "rgba8unorm" as const, rowStride: 0, bytes: new Uint8Array() }),
    onDiagnostic: () => () => {},
    dispose() {},
    loop(next, settings = {}) {
      loopSettings.push(settings);
      onTick = next;
      return {
        stop() {
          onTick = undefined;
        },
      };
    },
    updateUniforms() {},
    resetTemporalHistory() {},
    recover: () => Promise.resolve(),
    present: (_canvas, options) => ({
      id: "present-1",
      outputId: options.outputId,
      setOutput() {},
      dispose() {},
    }),
    previewHost: () => ({
      setPreviewProgram() {},
      presentPreviews() {},
      dispose() {},
    }),
    onGpuTimings: () => () => {},
    onCpuTimings: () => () => {},
    compileShader: () => Promise.resolve({ ok: false, validated: false, diagnostics: [] }),
    readBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    registerMediaSource: () => () => {},
    registerPassGate: () => () => {},
    setCookPolicy() {},
    setSurfaceResizeHold() {},
  };
}

const plan: CompiledExecutionPlan = {
  id: "plan-1",
  logical: { passes: [], resources: [], diagnostics: [] },
};

describe("frame driver", () => {
  it("feeds every time value from the transport, never from a clock", async () => {
    const backend = recordingBackend();
    const transport = offlineTransport({ fps: 30, seed: 11 });
    const driver = createFrameDriver({
      backend,
      transport,
      pointer: createPointerSource(),
      resolution: () => [320, 180],
    });
    driver.setPlan(plan);

    driver.step();
    driver.step();
    driver.step();

    expect(backend.calls.map((call) => call.frame.frameIndex)).toEqual([0, 1, 2]);
    expect(backend.calls.map((call) => call.frame.timeSeconds)).toEqual([0, 1 / 30, 2 / 30]);
    expect(backend.calls.every((call) => call.frame.randomSeed === 11)).toBe(true);
    expect(backend.calls.every((call) => call.frame.mode === "offline")).toBe(true);
    expect(backend.calls[0]?.resolution).toEqual([320, 180]);
  });

  /**
   * The same driver and the same plan, driven by a different transport. If anything here
   * read wall time the two runs could not be byte-identical.
   */
  it("produces an identical input sequence on a reset and replay", () => {
    const backend = recordingBackend();
    const transport = offlineTransport({ fps: 60, seed: 3 });
    const driver = createFrameDriver({
      backend,
      transport,
      pointer: createPointerSource(),
      resolution: () => [64, 64],
    });
    driver.setPlan(plan);

    for (let index = 0; index < 5; index += 1) driver.step();
    const first = backend.calls.map((call) => ({ ...call.frame }));

    backend.calls.length = 0;
    transport.reset();
    for (let index = 0; index < 5; index += 1) driver.step();

    expect(backend.calls.map((call) => ({ ...call.frame }))).toEqual(first);
  });

  it("renders nothing until a plan is set", () => {
    const backend = recordingBackend();
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 60 }),
      pointer: createPointerSource(),
      resolution: () => [8, 8],
    });

    expect(driver.step()).toBeNull();
    expect(backend.calls).toEqual([]);
    expect(driver.framesRendered).toBe(0);

    driver.setPlan(plan);
    expect(driver.step()).not.toBeNull();
    expect(driver.framesRendered).toBe(1);
  });

  it("passes the live pointer state into the frame inputs", () => {
    const backend = recordingBackend();
    const pointer = createPointerSource();
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 60 }),
      pointer,
      resolution: () => [8, 8],
    });
    driver.setPlan(plan);

    pointer.set({ x: 0.75, buttons: 1 });
    driver.step();
    pointer.reset();
    driver.step();

    expect(backend.calls[0]?.pointer).toEqual({ x: 0.75, y: 0, buttons: 1 });
    expect(backend.calls[1]?.pointer).toEqual({ x: 0, y: 0, buttons: 0 });
  });

  it("runs through the backend's scheduler when started, and stops cleanly", () => {
    const backend = recordingBackend();
    const onFrame = vi.fn();
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 60 }),
      pointer: createPointerSource(),
      resolution: () => [8, 8],
      onFrame,
    });
    driver.setPlan(plan);

    driver.start();
    expect(driver.running).toBe(true);
    backend.tick();
    backend.tick();

    driver.stop();
    expect(driver.running).toBe(false);
    expect(backend.looping).toBe(false);
    backend.tick();

    expect(driver.framesRendered).toBe(2);
    expect(onFrame).toHaveBeenCalledTimes(2);
  });

  /**
   * T933/§V172. The app cannot rebuild the driver to change the project rate — that
   * would reset the transport, and a settings edit is not a seek — so it restarts the
   * LOOP instead. That restart carried whatever fps the driver was BUILT with for as
   * long as the option was a captured number, which made the whole mechanism a no-op:
   * the timeline stepped at the new rate while frames kept arriving at the old one.
   */
  it("reads the fps option at every start(), so a rate change survives a restart", () => {
    const backend = recordingBackend();
    let rate = 60;
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 60 }),
      pointer: createPointerSource(),
      resolution: () => [8, 8],
      fps: () => rate,
    });

    driver.start();
    driver.stop();
    rate = 24;
    driver.start();
    driver.stop();

    expect(backend.loopSettings.map((settings) => settings.fps)).toEqual([60, 24]);
  });

  it("omitting fps hands the backend no cap to read, which now means the default", () => {
    // Not "unpaced" (T933): the backend applies `projectFps` to what it is given, so an
    // omission here and an omission in the document reach the same answer.
    const backend = recordingBackend();
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 60 }),
      pointer: createPointerSource(),
      resolution: () => [8, 8],
    });
    driver.start();
    expect(backend.loopSettings).toEqual([{}]);
  });
});

describe("frame driver — §T1537b: a scheduled frame can wait for its plan", () => {
  /** A driver whose `ready` answers from `allowed`, recording what it was asked. */
  function gated(allowed: (frameIndex: number) => boolean) {
    const backend = recordingBackend();
    const asked: number[] = [];
    const driver = createFrameDriver({
      backend,
      transport: offlineTransport({ fps: 30 }),
      pointer: createPointerSource(),
      resolution: () => [8, 8],
      ready: (frame) => {
        asked.push(frame.frameIndex);
        return allowed(frame.frameIndex);
      },
    });
    driver.setPlan(plan);
    return { backend, asked, driver };
  }

  it("a held frame renders nothing, and the next tick offers the SAME frame — the timeline does not move past it", () => {
    let installed = false;
    const { backend, asked, driver } = gated((frameIndex) => frameIndex < 2 || installed);
    driver.start();
    for (let tick = 0; tick < 5; tick += 1) backend.tick();
    // 0 and 1 render; 2 waits for three ticks.
    expect(backend.calls.map((call) => call.frame.frameIndex)).toEqual([0, 1]);
    expect(asked).toEqual([0, 1, 2, 2, 2]);
    installed = true;
    backend.tick();
    backend.tick();
    // Frame 2 is rendered — exactly once, then 3: nothing was skipped while it waited.
    expect(backend.calls.map((call) => call.frame.frameIndex)).toEqual([0, 1, 2, 3]);
    expect(driver.framesRendered).toBe(4);
  });

  it("a step never asks — the offline and manual paths own their sequencing — and drops a held frame", () => {
    const { backend, asked, driver } = gated(() => false);
    driver.start();
    backend.tick();
    expect(backend.calls).toEqual([]);
    expect(asked).toEqual([0]);
    // The step takes the transport's NEXT frame; the held 0 is not replayed by a later tick.
    driver.step();
    expect(backend.calls.map((call) => call.frame.frameIndex)).toEqual([1]);
    expect(asked).toEqual([0]);
    backend.tick();
    expect(asked).toEqual([0, 2]);
  });

  it("stopping the loop drops a held frame", () => {
    let open = false;
    const { backend, asked, driver } = gated(() => open);
    driver.start();
    backend.tick();
    driver.stop();
    open = true;
    driver.start();
    backend.tick();
    expect(asked).toEqual([0, 1]);
    expect(backend.calls.map((call) => call.frame.frameIndex)).toEqual([1]);
  });
});

describe("offline transport", () => {
  it("emits exact frame times with a zero first delta", () => {
    const transport: TransportSource = offlineTransport({ fps: 24, startFrame: 10, mode: "fixed-step" });

    const first = transport.next();
    const second = transport.next();

    expect(first).toEqual({
      timeSeconds: 10 / 24,
      deltaSeconds: 0,
      // T271/§V44: an offline render has no wall clock, so wall time IS the timeline —
      // anything else would make the same sequence render differently twice.
      wallSeconds: 10 / 24,
      wallDeltaSeconds: 0,
      frameIndex: 10,
      mode: "fixed-step",
      randomSeed: 0,
      // T489: the ABSOLUTE clock, seeded at `startFrame` so it AGREES with the timeline
      // for any sequence that never wraps — which is exactly what the fallback returned
      // when this transport published no pair at all, so no existing take moved. The two
      // diverge only across a `wrapTo`, and there the divergence is the fix (see
      // `loop-continuity.test.ts`).
      absFrameIndex: 10,
      absTimeSeconds: 10 / 24,
      // T1426b/T1435b: the rates an expression reads — the project's, with no accumulation.
      fps: 24,
      subframes: 1,
    });
    expect(second.deltaSeconds).toBeCloseTo(1 / 24, 12);
    expect(second.frameIndex).toBe(11);
  });

  it("reseeds on reset", () => {
    const transport = offlineTransport({ fps: 60, seed: 1 });
    transport.next();
    transport.reset(99);
    const after = transport.next();

    expect(after.frameIndex).toBe(0);
    expect(after.randomSeed).toBe(99);
  });
});
