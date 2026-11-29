import { expect, it, vi } from "vitest";
import type { LoomBackend, MediaSource } from "@runtime/backend/backend-types.ts";
import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import { createNativeVisionSource, desktopVisionBridge, type NativeInferenceTiming } from "@devices/native-inference.ts";
import { createNativeVisionSources } from "./native-vision-sources.ts";
vi.mock("@devices/native-inference.ts", async (original) => ({
  ...(await original<typeof import("@devices/native-inference.ts")>()), createNativeVisionSource: vi.fn(), desktopVisionBridge: vi.fn(),
}));
const frame = (index: number, mode: FrameEvaluationInput["mode"] = "realtime"): FrameEvaluationInput => ({
  frameIndex: index, timeSeconds: index / 60, deltaSeconds: 1 / 60, mode, randomSeed: 1,
});
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function harness() {
  const media = new Map<string, MediaSource>();
  const backend = { registerMediaSource: (id: string, source: MediaSource) => { media.set(id, source); return () => media.delete(id); } } as unknown as LoomBackend;
  const source = { source: { currentFrame: vi.fn(() => undefined) }, ready: Promise.resolve(), available: true, idle: true, free: true, ahead: true,
    run: vi.fn(async () => ({ session: "test", sequence: 0, width: 4, height: 2, coverage: 0.2 })),
    timing: vi.fn(async (): Promise<NativeInferenceTiming | null> => null), close: vi.fn(async () => {}) };
  vi.mocked(createNativeVisionSource).mockReturnValue(source);
  vi.mocked(desktopVisionBridge).mockReturnValue({} as ReturnType<typeof desktopVisionBridge>);
  const sources = createNativeVisionSources();
  const target = { nodeId: "mask", size: [4, 2] as const, minIntervalSeconds: 1, channel: "mask1" };
  return { sources, source, backend, target, media };
}

it("keeps initial empty mask distinct from delivered data, rate limits live work and retires pruned nodes", async () => {
  const h = harness(); h.sources.track([h.target], h.backend); await flush();
  expect(h.media.values().next().value?.currentFrame()?.bytes?.length).toBe(64);
  h.sources.observe(frame(0)); await flush();
  h.sources.observe(frame(1)); await flush(); expect(h.source.run).toHaveBeenCalledOnce();
  expect(h.media.values().next().value?.currentFrame()).toBeUndefined();
  h.sources.observe(frame(60)); await flush(); expect(h.source.run).toHaveBeenCalledTimes(2);
  h.sources.track([], h.backend); await flush(); expect(h.source.close).toHaveBeenCalledOnce(); expect(h.media.size).toBe(0);
});

it("offline ignores the live rate cap and awaits each rendered frame exactly once", async () => {
  const h = harness(); h.sources.track([h.target], h.backend); await flush();
  for (const index of [0, 1, 2]) { h.sources.observe(frame(index, "offline")); await h.sources.settle(index); await h.sources.settle(index); }
  expect(h.source.run).toHaveBeenCalledTimes(3); h.sources.dispose(); await flush();
});

it("offline starts independent models together but does not settle until both finish", async () => {
  const h = harness();
  let first!: () => void, second!: () => void;
  const result = { session: "test", sequence: 0, width: 4, height: 2, coverage: 0.2 };
  h.source.run.mockImplementationOnce(() => new Promise(resolve => { first = () => resolve(result); }))
    .mockImplementationOnce(() => new Promise(resolve => { second = () => resolve(result); }));
  h.sources.track([h.target, { ...h.target, nodeId: "other" }], h.backend); await flush();
  h.sources.observe(frame(0, "offline"));
  let settled = false;
  const pending = h.sources.settle(0).then(() => { settled = true; });
  await flush();
  try {
    expect(h.source.run).toHaveBeenCalledTimes(2);
    second(); await flush(); expect(settled).toBe(false);
    first(); await pending;
    await h.sources.settle(0); expect(h.source.run).toHaveBeenCalledTimes(2);
  } finally {
    first(); await flush(); second(); await pending; await h.sources.drain();
  }
});

it("backend replacement retires the old media registration and creates a fresh model owner", async () => {
  const h = harness(); h.sources.track([h.target], h.backend); await flush();
  const other = { registerMediaSource: vi.fn(() => vi.fn()) } as unknown as LoomBackend;
  h.sources.track([h.target], other); await flush();
  expect(h.source.close).toHaveBeenCalledOnce(); expect(h.media.size).toBe(0);
  expect(other.registerMediaSource).toHaveBeenCalledOnce(); h.sources.dispose(); await flush();
});

it("offline reports one model's failure only after the other submitted model settles", async () => {
  const h = harness(); let finish!: () => void;
  h.source.run.mockRejectedValueOnce(new Error("model refused"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ session: "other", sequence: 0, width: 4, height: 2, coverage: 0 }); }));
  h.sources.track([h.target, { ...h.target, nodeId: "other" }], h.backend); await flush();
  h.sources.observe(frame(0, "offline"));
  let failed = false;
  const pending = h.sources.settle(0).catch(error => { failed = true; throw error; });
  const failure = expect(pending).rejects.toThrow("model refused");
  await flush();
  try { expect(h.source.run).toHaveBeenCalledTimes(2); expect(failed).toBe(false); }
  finally { finish?.(); await failure; await h.sources.drain(); }
});

it("no Electron bridge reports refusal and never silently runs the helper", async () => {
  const h = harness(); vi.mocked(desktopVisionBridge).mockReturnValue(undefined);
  h.sources.track([h.target], h.backend); h.sources.observe(frame(0, "offline"));
  await expect(h.sources.settle(0)).rejects.toThrow(/requires the Apple Silicon Electron app/);
  expect(h.sources.diagnostics()[0]?.code).toBe("vision.native.refused");
  expect(h.source.run).not.toHaveBeenCalled(); h.sources.dispose();
});

it("failed GPU retirement remains visible and blocks a new document's export", async () => {
  const h = harness(); h.source.close.mockRejectedValue(new Error("GPU lease is uncertain"));
  h.sources.track([h.target], h.backend); await flush();
  h.sources.dispose(); await flush();
  const replacement = createNativeVisionSources(); replacement.track([], h.backend);
  expect(replacement.diagnostics()).toEqual([{ severity: "error", code: "vision.native.retirement",
    message: "Native Vision retirement failed; new sessions and exports remain blocked: Error: GPU lease is uncertain" }]);
  await expect(replacement.drain()).rejects.toThrow(/GPU lease is uncertain/);
});

it("T1831b: with a Picture wired, a run starts only on the frame the capture gate armed and copied", async () => {
  const h = harness();
  const gates = new Map<string, (frame: FrameEvaluationInput) => boolean>();
  const backend = { ...h.backend, registerMediaSource: h.backend.registerMediaSource,
    registerPassGate: vi.fn((id: string, gate: (frame: FrameEvaluationInput) => boolean) => {
      gates.set(id, gate); return () => gates.delete(id);
    }) } as unknown as LoomBackend;
  let finish!: () => void;
  h.source.run.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ session: "test", sequence: 0, width: 4, height: 2, coverage: 0.2 });
  }));
  h.sources.track([{ ...h.target, minIntervalSeconds: 0, picture: { publish: "p", follow: "f", capture: "c" } }], backend);
  await flush();
  const [first, unarmed] = [frame(0), frame(1)];
  // No result: the Picture is the live input.
  expect(gates.get("f")!(first)).toBe(true);
  expect(gates.get("p")!(first)).toBe(false);
  // The gate arms frame 0; a frame it did not arm never starts a run, even when one is due.
  expect(gates.get("c")!(first)).toBe(true);
  h.sources.observe(unarmed); await flush();
  expect(h.source.run).not.toHaveBeenCalled();
  h.sources.observe(first); await flush();
  expect(h.source.run).toHaveBeenCalledOnce();
  // While it is out, nothing is copied over the held frame.
  expect(gates.get("c")!(frame(2))).toBe(false);
  finish(); await flush();
  // The result's upload is what publishes it, once; and the Picture stops following.
  h.source.source.currentFrame.mockReturnValue({ frameId: 1, bytes: new Uint8Array(64) } as never);
  h.media.values().next().value?.currentFrame();
  expect(gates.get("p")!(frame(3))).toBe(true);
  expect(gates.get("p")!(frame(4))).toBe(false);
  expect(gates.get("f")!(frame(4))).toBe(false);
  // Unwiring removes the gates and live scheduling goes back to every due frame.
  h.sources.track([{ ...h.target, minIntervalSeconds: 0 }], backend);
  expect(gates.size).toBe(0);
  h.sources.observe(frame(5)); await flush();
  expect(h.source.run).toHaveBeenCalledTimes(2);
  h.sources.dispose(); await flush();
});

/**
 * T1855b — THE LIVE CADENCE. One result used to cost the model's time plus the frames the
 * loop spent waiting on itself: the result's lease (and the one capture channel behind it)
 * came back only after the NEXT render uploaded it, and the next run was asked for only by
 * the frame AFTER that. A fake source with the real one's rules: a result is held until the
 * backend takes it, the capture channel is busy until then, and nothing runs while one is held.
 */
function live(minIntervalSeconds = 0) {
  const h = harness();
  let held = false, out = 0, sequence = 0;
  const runs: Array<{ capture(): void; land(): void }> = [];
  h.source.source.currentFrame.mockImplementation((() => {
    if (!held) return undefined;
    queueMicrotask(() => { held = false; });
    return { frameId: sequence, image: {} };
  }) as never);
  // `free` does not ask the channel; `idle` and `available` do, and it is the lease's.
  Object.defineProperty(h.source, "free", { get: () => !held && out === 0 });
  // T1877b: a second picture may leave while the first is still being answered.
  Object.defineProperty(h.source, "ahead", { get: () => out < 2 });
  Object.defineProperty(h.source, "idle", { get: () => !held && out === 0 });
  Object.defineProperty(h.source, "available", { get: () => !held && out === 0 });
  h.source.run.mockImplementation(((onCapture?: () => void) => {
    out += 1;
    return new Promise(resolve => runs.push({ capture: () => onCapture?.(), land: () => {
      out -= 1; held = true; sequence += 1; resolve({ session: "test", sequence, width: 4, height: 2, coverage: 0.2 });
    } }));
  }) as never);
  const ingested: string[] = [];
  const gates = new Map<string, (frame: FrameEvaluationInput) => boolean>();
  const backend = Object.assign(h.backend, {
    ingestMediaSource: (id: string): boolean => {
      ingested.push(id);
      return h.media.get(id)?.currentFrame()?.image !== undefined;
    },
    registerPassGate: (id: string, gate: (frame: FrameEvaluationInput) => boolean) => { gates.set(id, gate); return () => gates.delete(id); },
  });
  const target = { ...h.target, minIntervalSeconds };
  const lag = (index: number) => h.sources.resolver("mask1:lagFrames", { frame: frame(index) } as never);
  return { ...h, backend, target, runs, ingested, gates, lag };
}

/*
 * T1877b: a result used to hold the next picture back until it had landed, been uploaded
 * and been given back: 73 ms a result against 24 ms of inference, a third of the frames.
 * A picture now leaves for each new frame while the service has room for it, so those
 * stages run beside the next inference. If a run waited for the one before it again, the
 * rate would fall back and only this test would say so.
 */
it("live: a picture leaves for each new frame while the service has room, not only once the last answer has landed", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.sources.observe(frame(0)); await flush();
  expect(h.runs).toHaveLength(1); h.runs[0]!.capture();
  // Frame 1 renders while frame 0 is still being answered: its picture leaves too.
  h.sources.observe(frame(1)); await flush();
  expect(h.runs).toHaveLength(2); h.runs[1]!.capture();
  // The service has one inferring and one waiting. Frame 2 has nowhere to go.
  h.sources.observe(frame(2)); await flush();
  expect(h.runs).toHaveLength(2);
  h.runs[0]!.land(); await flush();
  expect(h.ingested).toEqual(["infer:mask"]);
  // Room again, and no frame 3 yet: frame 2's picture leaves now, uploaded result or not.
  expect(h.runs).toHaveLength(3); h.runs[2]!.capture();
  expect(h.lag(3)).toBe(3);
  h.runs[1]!.land(); await flush();
  expect(h.lag(3)).toBe(2);
  h.runs[2]!.land(); await flush();
  expect(h.lag(3)).toBe(1);
  h.sources.dispose(); await flush();
});

it("live: the same rendered frame is never sent twice, however much room the service has", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.sources.observe(frame(0)); await flush(); h.runs[0]!.capture();
  h.sources.observe(frame(0)); await flush();
  h.runs[0]!.land(); await flush();
  expect(h.runs).toHaveLength(1);
  h.sources.dispose(); await flush();
});

it("live: no second run for a picture the model has already answered, and none inside Min interval", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.sources.observe(frame(0)); await flush(); h.runs[0]!.capture(); h.runs[0]!.land(); await flush();
  // Frame 0 is still the newest frame rendered: a stopped transport must not spin the model.
  expect(h.runs).toHaveLength(1);
  h.sources.observe(frame(1)); await flush(); expect(h.runs).toHaveLength(2);
  h.sources.dispose(); await flush();

  const limited = live(1); limited.sources.track([limited.target], limited.backend); await flush();
  limited.sources.observe(frame(0)); await flush(); limited.runs[0]!.capture();
  limited.sources.observe(frame(1)); await flush(); limited.runs[0]!.land(); await flush();
  expect(limited.runs).toHaveLength(1);
  limited.sources.observe(frame(60)); await flush(); expect(limited.runs).toHaveLength(2);
  limited.sources.dispose(); await flush();
});

it("live: a result the backend could not take waits for the render, and the frame that shows it asks again", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.backend.ingestMediaSource = () => false;
  h.sources.observe(frame(0)); await flush(); h.runs[0]!.capture();
  h.sources.observe(frame(1)); await flush(); h.runs[1]!.capture();
  h.runs[0]!.land(); await flush();
  // Not taken: landing starts nothing. Only the two pictures already out are out.
  expect(h.runs).toHaveLength(2);
  // Frame 2 renders: the backend takes the result, then the observer runs.
  expect(h.media.get("infer:mask")?.currentFrame()?.image).toBeDefined();
  h.sources.observe(frame(2)); await flush();
  expect(h.runs).toHaveLength(3);
  h.sources.dispose(); await flush();
});

it("live: the lag counts from the frame whose picture left, when the capture waited past a render", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.sources.observe(frame(0)); await flush();
  // The capture channel was still busy: the input leaves after frame 1 rendered.
  h.sources.observe(frame(1)); await flush(); h.runs[0]!.capture();
  h.sources.observe(frame(2)); await flush(); h.runs[0]!.land(); await flush();
  expect(h.lag(3)).toBe(2);
  h.sources.dispose(); await flush();
});

it("live, Picture wired: the early upload frees the frame that shows the result to be the next one captured, and no run starts between frames", async () => {
  const h = live();
  h.sources.track([{ ...h.target, picture: { publish: "p", follow: "f", capture: "c" } }], h.backend); await flush();
  const frames = [frame(0), frame(1), frame(2)] as const;
  expect(h.gates.get("c")!(frames[0])).toBe(true);
  h.sources.observe(frames[0]); await flush(); h.runs[0]!.capture();
  expect(h.gates.get("c")!(frames[1])).toBe(false);
  h.sources.observe(frames[1]); await flush();
  h.runs[0]!.land(); await flush();
  expect(h.ingested).toEqual(["infer:mask"]);
  // Frame 1 is newer than the answered frame 0, but its picture was never held: a run
  // started here would pair frame 1's depth with a Picture of some other frame.
  expect(h.runs).toHaveLength(1);
  // Frame 2 shows the result AND its Picture, and is itself captured: the channel is back.
  expect(h.gates.get("p")!(frames[2])).toBe(true);
  expect(h.gates.get("c")!(frames[2])).toBe(true);
  h.sources.observe(frames[2]); await flush();
  expect(h.runs).toHaveLength(2); h.runs[1]!.capture(); h.runs[1]!.land(); await flush();
  // The depth shown next came from frame 2, the frame the held Picture is.
  expect(h.lag(3)).toBe(1);
  h.sources.dispose(); await flush();
});

it("offline: a result is never uploaded early and never chains a run; each frame's settle asks once", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  for (const index of [0, 1]) {
    h.sources.observe(frame(index, "offline"));
    const settled = h.sources.settle(index); await flush();
    expect(h.runs).toHaveLength(index + 1);
    h.runs[index]!.capture(); h.runs[index]!.land(); await settled; await flush();
    expect(h.runs).toHaveLength(index + 1);
    h.media.get("infer:mask")?.currentFrame(); await flush();
  }
  expect(h.ingested).toEqual([]);
  h.sources.dispose(); await flush();
});

/*
 * T1877b: the stage timings are measured in the main process and are the only way to see
 * why a model that answers in 31 ms gives 11 results a second. They must reach the node's
 * channels, and asking for them must never ride on every frame.
 */
it("publishes the main process's stage timings as channels, asked for once a second, 0 before the first answer", async () => {
  const h = harness();
  h.sources.track([h.target], h.backend); await flush();
  const read = (field: string) => h.sources.resolver(`mask1:${field}`, { frame: frame(0) } as never);
  expect(read("inferMs")).toBe(0);
  h.source.timing.mockResolvedValue({ captureMs: 5, queueMs: 4, inferMs: 31, deliverMs: 2, holdMs: 9, idleMs: 13, cycleMs: 60 });
  for (let index = 1; index < 30; index++) h.sources.observe(frame(index));
  await flush();
  expect(h.source.timing).not.toHaveBeenCalled();
  expect(read("inferMs")).toBe(0);
  h.sources.observe(frame(30)); await flush();
  expect(h.source.timing).toHaveBeenCalledTimes(1);
  expect(["captureMs", "queueMs", "inferMs", "deliverMs", "holdMs", "idleMs", "cycleMs"].map(read)).toEqual([5, 4, 31, 2, 9, 13, 60]);
  expect(read("nonsenseMs")).toBeUndefined();
});

/*
 * T1877b: with a model slower than the frames (60 ms on the Neural Engine at 30 fps), a
 * picture sent as soon as there was room waited 22 ms behind the inference and was two
 * frames older when read. It must leave when the model is about to be free, and a model
 * faster than the frames must still get one every frame.
 */
it("live: the next picture leaves when the model is about to be free, by its measured time, not as early as there is room", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.source.timing.mockResolvedValue({ inferMs: 62 });
  h.sources.observe(frame(0)); await flush();          // asks for the timing, and frame 0's picture leaves
  expect(h.runs).toHaveLength(1); h.runs[0]!.capture();
  // 60 fps frames: 17 and 33 ms later the model is 62 - 20 = 42 ms from being reached. Too early.
  h.sources.observe(frame(1)); await flush(); h.sources.observe(frame(2)); await flush();
  expect(h.runs).toHaveLength(1);
  // 50 ms after the last picture left: this one arrives as the model finishes.
  h.sources.observe(frame(3)); await flush();
  expect(h.runs).toHaveLength(2);
  h.sources.dispose(); await flush();
});

it("live: a model faster than the frames still gets a picture every frame", async () => {
  const h = live(); h.sources.track([h.target], h.backend); await flush();
  h.source.timing.mockResolvedValue({ inferMs: 24 });
  h.sources.observe(frame(0)); await flush(); h.runs[0]!.capture();
  h.sources.observe(frame(1)); await flush();          // 17 ms later, 24 - 20 = 4 ms needed
  expect(h.runs).toHaveLength(2);
  h.sources.dispose(); await flush();
});
