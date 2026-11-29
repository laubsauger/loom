import type { LoomBackend } from "@runtime/backend/index.ts";
import type { MediaSource } from "@runtime/backend/backend-types.ts";
import { nativeInputTransportSize } from "@runtime/models/native-input-layout.ts";
import { nativeOutputSender } from "./native-output-channel.ts";

export interface NativeVisionMetadata {
  session: string;
  sequence: number;
  width: number;
  height: number;
  coverage: number;
}
/**
 * T1877b — where a result's time goes, in milliseconds, as running means the main process
 * keeps: capture (asked for a capture until the input arrived), queue (the input waited for
 * the worker), infer (the hop to the worker and the model), deliver (the answer until the
 * page has the result), hold (until every GPU reference to it is gone), cycle (answer to
 * answer) and idle (the worker's rest inside a cycle). Absent before the first finished result.
 */
export type NativeInferenceTiming = Readonly<Partial<Record<(typeof NATIVE_TIMING_STAGES)[number], number>>>;
export const NATIVE_TIMING_STAGES = ["captureMs", "queueMs", "inferMs", "deliverMs", "holdMs", "idleMs", "cycleMs"] as const;
export interface DesktopVisionBridge {
  open(name: string, width: number, height: number, outputWidth: number, outputHeight: number,
    consume: (frame: VideoFrame, metadata: NativeVisionMetadata) => Promise<void>): Promise<string>;
  close(name: string): Promise<void>;
  status(name: string): Promise<{ frames: number; busy: boolean; error: string | null; timing?: NativeInferenceTiming | null }>;
}
export function desktopVisionBridge(): DesktopVisionBridge | undefined {
  return (window as Window & { loomDesktop?: { vision?: DesktopVisionBridge } }).loomDesktop?.vision;
}

/**
 * T1818b — the desktop app's Core ML depth service, beside Vision. The same capture and
 * transport (`open` adds the model and its function); `probe`/`prepare` are the native
 * half of model acquisition: a pinned, per-file hash-verified download into the native
 * cache, compiled once. Results are rgbaf16 with R = Core ML's focal-normalised
 * `inverse_depth`, un-letterboxed to the output size; the graph scales it to 1/m.
 */
export type DesktopDepthModelId = "depthpro2-s-coreml" | "depthpro2-b-coreml";
export type DesktopDepthProgress =
  | { readonly phase: "downloading"; readonly received: number; readonly total: number }
  | { readonly phase: "verifying" }
  | { readonly phase: "compiling" };
export interface DesktopDepthBridge {
  probe(): Promise<{ available: boolean; reason?: string; models: { id: DesktopDepthModelId; bytes: number; cached: boolean }[] }>;
  prepare(modelId: DesktopDepthModelId, onProgress: (progress: DesktopDepthProgress) => void): Promise<void>;
  open(name: string, modelId: DesktopDepthModelId, functionName: string, width: number, height: number,
    outputWidth: number, outputHeight: number,
    consume: (frame: VideoFrame, metadata: NativeVisionMetadata) => Promise<void>): Promise<string>;
  close(name: string): Promise<void>;
  status(name: string): Promise<{ frames: number; busy: boolean; error: string | null; timing?: NativeInferenceTiming | null }>;
  reset(name: string): Promise<void>;
}
export function desktopDepthBridge(): DesktopDepthBridge | undefined {
  return typeof window === "undefined" ? undefined
    : (window as Window & { loomDesktop?: { depth?: DesktopDepthBridge } }).loomDesktop?.depth;
}

/** One depth model and function on the depth service, seen through the Vision source's bridge shape. */
export function depthAsVisionBridge(depth: DesktopDepthBridge, modelId: DesktopDepthModelId, functionName: string): DesktopVisionBridge {
  return {
    open: (name, width, height, outputWidth, outputHeight, consume) =>
      depth.open(name, modelId, functionName, width, height, outputWidth, outputHeight, consume),
    close: (name) => depth.close(name),
    status: (name) => depth.status(name),
  };
}

/** How many pictures may be with the service at once: one being inferred, one waiting for it. */
const PICTURES_AHEAD = 2;

/**
 * Graph buffer → GPU capture → Python → GPU media source. One owned result at a time.
 *
 * T1877b: a second picture may leave while the first is still being answered. The service
 * infers one at a time and answers in order, so `run` promises resolve in the order they
 * were made, each with its own picture's result.
 */
export function createNativeVisionSource(backend: LoomBackend, bridge: DesktopVisionBridge, options: {
  inputResourceId: string;
  inputSize: readonly [number, number];
  outputSize: readonly [number, number];
  /** Prior document/session GPU drainage; presentation can attach before it completes. */
  beforeOpen?: Promise<void>;
  /** T1818b: the session name's prefix; the main process validates it per service. */
  namePrefix?: "loom-native-vision-" | "loom-native-depth-";
}) {
  const name = `${options.namePrefix ?? "loom-native-vision-"}${crypto.randomUUID()}`;
  const [width, height] = nativeInputTransportSize(options.inputSize);
  const canvas = new OffscreenCanvas(width, height);
  const presentation = backend.present(canvas, { outputId: options.inputResourceId,
    modelInputSize: options.inputSize, label: "native-vision-input" });
  const sender = nativeOutputSender(name);
  let closed = false;
  let closing: Promise<void> | undefined;
  let image: VideoFrame | undefined;
  let sequence = -1;
  let releaseScheduled = false;
  /** Pictures sent and not yet answered, oldest first. */
  const requests: { resolve(metadata: NativeVisionMetadata): void; reject(error: Error): void }[] = [];
  /** A picture is on its way out: waiting for the capture channel, or being sent. */
  let capturing = false;
  const failAll = (error: Error) => { for (const request of requests.splice(0)) request.reject(error); };
  const discard = () => { image?.close(); image = undefined; };
  const opened = Promise.resolve(options.beforeOpen).then(() => {
    if (closed) return null;
    return bridge.open(name, ...options.inputSize, ...options.outputSize, async (frame, metadata) => {
    if (closed) return;
    const request = requests[0];
    if (!request) throw new Error("Native Vision delivered an unrequested result");
    if (metadata.session !== name || metadata.sequence <= sequence || metadata.width !== options.outputSize[0] ||
      metadata.height !== options.outputSize[1] || !Number.isFinite(metadata.coverage) || metadata.coverage < 0 || metadata.coverage > 1)
      throw new Error("Native Vision returned invalid result metadata");
    // T1877b: a result the graph has not taken yet is superseded by the newer one. With two
    // pictures out, the second answer can land before a render took the first.
    discard();
    image = frame.clone(); sequence = metadata.sequence;
    requests.shift(); request.resolve(metadata);
    });
  });
  const ready: Promise<void> = Promise.all([opened, sender.promise]).then(() => undefined);
  // Acquisition can fail before a graph frame asks to run. Preserve that rejection
  // for ready/run/close without an unhandled rejection during an idle document.
  void ready.catch(() => undefined);
  const source: MediaSource = { currentFrame() {
    const frame = image;
    if (closed || !frame) return undefined;
    if (!releaseScheduled) {
      releaseScheduled = true;
      queueMicrotask(() => { releaseScheduled = false; if (image === frame) discard(); });
    }
    return { image: frame, frameId: sequence + 1 };
  } };
  return { source, ready,
    get available() { return !closed && !capturing && !requests.length && !image && sender.available; },
    /**
     * T1831b: `available` without the held result image. A gate asks during encode, when
     * the image uploaded this frame is still held until a microtask releases it.
     */
    get idle() { return !closed && !capturing && !requests.length && sender.available; },
    /**
     * T1855b: nothing in flight and the last result taken, whether or not the capture
     * channel is back. It comes back a few ms after the graph uploaded the result, and
     * `run` waits for it; asking for both here lost a whole frame per result.
     */
    get free() { return !closed && !capturing && !requests.length && !image; },
    /**
     * T1877b: another picture may leave now, though earlier ones are still being answered.
     * Live only: a result must be uploaded as it lands for the next one to have a place.
     */
    get ahead() { return !closed && !capturing && requests.length < PICTURES_AHEAD; },
    /** T1877b: the session's stage timings, or null before its first finished result. */
    async timing(): Promise<NativeInferenceTiming | null> {
      if (closed || (await opened) === null) return null;
      const status = await bridge.status(name);
      // A failure after the capture was acknowledged has no other way back to its run.
      if (status.error) failAll(new Error(status.error));
      return status.timing ?? null;
    },
    /** `onCapture` fires as the input leaves: the picture is the last frame rendered by then. */
    async run(onCapture?: () => void): Promise<NativeVisionMetadata> {
      if (closed || capturing || requests.length >= PICTURES_AHEAD) throw new Error("Native Vision source is closed or busy");
      capturing = true;
      let result: Promise<NativeVisionMetadata>;
      try {
        await ready; await sender.waitAvailable();
        if (closed) throw new Error("Native Vision source closed before capture");
        if (!presentation.describe?.().presentedFrames) throw new Error("Native Vision input has not been rendered");
        const bitmap = canvas.transferToImageBitmap();
        onCapture?.();
        let request!: (typeof requests)[number];
        result = new Promise<NativeVisionMetadata>((resolve, reject) => { request = { resolve, reject }; });
        requests.push(request);
        try { sender.send(bitmap); }
        catch (error) { bitmap.close(); requests.splice(requests.indexOf(request), 1); throw error; }
      } finally { capturing = false; }
      // The channel comes back when the service has the picture, before its answer. A
      // capture or worker error arrives through it, and one after it through the session's
      // status: either fails every picture still out, since their order is gone.
      void sender.waitAvailable().then(async () => {
        const status = await bridge.status(name);
        if (status.error) throw new Error(status.error);
      }).catch(error => failAll(error instanceof Error ? error : new Error(String(error))));
      return await result;
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true; discard(); presentation.dispose(); sender.close();
      failAll(new Error("Native Vision source closed"));
      closing = opened.then(id => id === null ? undefined : bridge.close(id));
      return closing;
    },
  };
}
