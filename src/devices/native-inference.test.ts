import { afterEach, expect, it, vi } from "vitest";
import type { LoomBackend } from "@runtime/backend/index.ts";
import { createNativeVisionSource, type DesktopVisionBridge, type NativeVisionMetadata } from "./native-inference.ts";

const state = vi.hoisted(() => ({ sender: undefined as unknown }));
vi.mock("./native-output-channel.ts", () => ({ nativeOutputSender: () => state.sender }));
afterEach(() => vi.unstubAllGlobals());
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}
function harness() {
  const ack = deferred<void>();
  let busy = false;
  const sender = { promise: Promise.resolve(), available: true, send: vi.fn(() => { busy = true; }),
    waitAvailable: () => busy ? ack.promise : Promise.resolve(), close: vi.fn(() => ack.reject(new Error("closed"))) };
  state.sender = sender;
  const bitmap = { close: vi.fn() };
  const transfer = vi.fn(() => bitmap);
  vi.stubGlobal("OffscreenCanvas", class { transferToImageBitmap = transfer; });
  let consume!: (frame: VideoFrame, metadata: NativeVisionMetadata) => Promise<void>;
  let name = "";
  const bridge: DesktopVisionBridge = {
    open: vi.fn(async (id, _w, _h, _ow, _oh, fn) => { name = id; consume = fn; return id; }),
    close: vi.fn(async () => undefined), status: vi.fn(async () => ({ frames: 1, busy: false, error: null })),
  };
  const dispose = vi.fn();
  const present = vi.fn(() => ({ dispose, describe: () => ({ presentedFrames: 1 }) }));
  const backend = { present } as unknown as LoomBackend;
  const source = createNativeVisionSource(backend, bridge, { inputResourceId: "modelInput", inputSize: [512, 512], outputSize: [1920, 1080] });
  const clone = { close: vi.fn() };
  const frame = { clone: vi.fn(() => clone) } as unknown as VideoFrame;
  const deliver = (metadata = {}) => consume(frame, { session: name, sequence: 0, width: 1920, height: 1080, coverage: 0.2, ...metadata });
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return { source, sender, ack, bridge, clone, frame, deliver, flush, present, dispose, transfer };
}

it("resolves on result delivery; holds a clone until the backend uploads, not until capture ACK", async () => {
  const h = harness(); await h.source.ready;
  const run = h.source.run(); await h.flush();
  expect(h.sender.send).toHaveBeenCalledOnce(); await h.deliver();
  expect((await run).coverage).toBe(0.2);
  expect(h.clone.close).not.toHaveBeenCalled();
  expect(h.source.source.currentFrame()?.image).toBe(h.clone);
  expect(h.clone.close).not.toHaveBeenCalled(); await h.flush();
  expect(h.clone.close).toHaveBeenCalledOnce(); expect(h.source.source.currentFrame()).toBeUndefined();
  h.ack.resolve(); await h.source.close();
  expect(h.bridge.close).toHaveBeenCalledOnce(); expect(h.dispose).toHaveBeenCalledOnce();
});

it("T1855b: is free once the graph took the result, and a run asked for then waits for the capture channel itself", async () => {
  const h = harness(); await h.source.ready;
  const first = h.source.run(); await h.flush();
  expect(h.source.free).toBe(false);
  h.sender.available = false; // the capture channel is busy until its ACK
  await h.deliver(); await first;
  // Landed, not yet uploaded: a second result would have nowhere to go.
  expect(h.source.free).toBe(false);
  h.source.source.currentFrame(); await h.flush();
  // Uploaded. The lease's ACK is still on its way back, and that is not a reason to wait a frame.
  expect(h.source.free).toBe(true);
  // The second capture's own ACK is a different one, and it has not come.
  const later = deferred<void>();
  h.sender.waitAvailable = () => h.sender.send.mock.calls.length < 2 ? h.ack.promise : later.promise;
  const captured = vi.fn();
  const second = h.source.run(captured); await h.flush();
  expect(h.sender.send).toHaveBeenCalledOnce(); expect(captured).not.toHaveBeenCalled();
  h.ack.resolve(); await h.flush();
  expect(h.sender.send).toHaveBeenCalledTimes(2); expect(captured).toHaveBeenCalledOnce();
  await h.deliver({ sequence: 1 }); expect((await second).sequence).toBe(1);
  await h.source.close();
});

it("close discards an unuploaded clone and cannot leak or deliver it after document retirement", async () => {
  const h = harness(); await h.source.ready;
  const run = h.source.run(); await h.flush(); await h.deliver(); await run;
  await h.source.close(); await h.source.close();
  expect(h.clone.close).toHaveBeenCalledOnce(); expect(h.source.source.currentFrame()).toBeUndefined();
  expect(h.bridge.close).toHaveBeenCalledOnce();
  await expect(h.source.run()).rejects.toThrow(/closed/);
});

it("capture refusal rejects the active run instead of waiting forever", async () => {
  const h = harness(); await h.source.ready;
  const run = h.source.run(); const failed = expect(run).rejects.toThrow(/worker refused/); await h.flush();
  h.ack.reject(new Error("worker refused")); await failed; await h.source.close();
});

it("an ACK without a delivered result surfaces the preload consumer error", async () => {
  const h = harness(); await h.source.ready;
  vi.mocked(h.bridge.status).mockRejectedValue(new Error("invalid result metadata"));
  const run = h.source.run(); const failed = expect(run).rejects.toThrow(/invalid result metadata/); await h.flush();
  h.ack.resolve(); await failed; await h.source.close();
});

it("a failed canvas transfer leaves no orphaned result promise for close to reject", async () => {
  const h = harness(); await h.source.ready;
  h.transfer.mockImplementationOnce(() => { throw new Error("surface unavailable"); });
  await expect(h.source.run()).rejects.toThrow(/surface unavailable/);
  expect(h.sender.send).not.toHaveBeenCalled();
  h.ack.resolve(); await h.source.close(); await h.flush();
});

/*
 * T1877b: the page used to send a picture only once the last answer had landed, been
 * uploaded and been given back, which cost two thirds of every cycle. Two pictures may
 * now be out. Each run must still get its own picture's answer, in order.
 */
it("a second picture leaves while the first is unanswered, each run gets its own answer in order, and a third is refused", async () => {
  const h = harness(); await h.source.ready;
  h.sender.waitAvailable = () => Promise.resolve(); // the channel is back as soon as the service has the picture
  const first = h.source.run(); await h.flush();
  expect(h.source.ahead).toBe(true); expect(h.source.free).toBe(false);
  const second = h.source.run(); await h.flush();
  expect(h.sender.send).toHaveBeenCalledTimes(2);
  expect(h.source.ahead).toBe(false);
  await expect(h.source.run()).rejects.toThrow(/busy/);
  await h.deliver({ sequence: 0 }); expect((await first).sequence).toBe(0);
  expect(h.source.ahead).toBe(true);
  h.source.source.currentFrame(); await h.flush();
  await h.deliver({ sequence: 1 }); expect((await second).sequence).toBe(1);
  h.ack.resolve(); await h.source.close();
});

it("a newer answer supersedes one the graph has not taken, and the older picture is closed, not leaked", async () => {
  const h = harness(); await h.source.ready;
  h.sender.waitAvailable = () => Promise.resolve();
  const first = h.source.run(); await h.flush(); const second = h.source.run(); await h.flush();
  await h.deliver({ sequence: 0 }); await first;
  expect(h.clone.close).not.toHaveBeenCalled();
  await h.deliver({ sequence: 1 }); await second;
  expect(h.clone.close).toHaveBeenCalledOnce();
  expect(h.source.source.currentFrame()?.frameId).toBe(2);
  h.ack.resolve(); await h.source.close();
});

it("a failure after the service took the picture fails every run still out, through the session's status", async () => {
  const h = harness(); await h.source.ready;
  h.sender.waitAvailable = () => Promise.resolve();
  const first = h.source.run(), firstFailed = expect(first).rejects.toThrow(/model crashed/); await h.flush();
  const second = h.source.run(), secondFailed = expect(second).rejects.toThrow(/model crashed/); await h.flush();
  vi.mocked(h.bridge.status).mockResolvedValue({ frames: 1, busy: false, error: "model crashed" });
  expect(await h.source.timing()).toBeNull();
  await firstFailed; await secondFailed;
  h.ack.resolve(); await h.source.close();
});
