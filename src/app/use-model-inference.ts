import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CompiledGraph } from "@compiler/index.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import type { FlatGraph } from "@domain/types/graph.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import type { NodeMetricSink } from "@runtime/telemetry/index.ts";
import {
  DEPTH_INPUT_KEY,
  DEPTH_INPUT_SIDE,
  DEPTH_RESULT_KEY,
  MATTE_INPUT_KEY,
  MATTE_RESULT_KEY,
  POSE_INPUT_KEY,
  POSE_RESULT_KEY,
  depthSettingsFor,
  depthDescriptorFor,
  isMetricDepthModel,
  isCoreMlDepthModel,
  DEPTH_COREML_UNAVAILABLE,
  matteDescriptorFor,
  matteInputSideFor,
  matteRatioFor,
  matteSmoothingFor,
} from "@nodes/definitions/index.ts";
import { inferenceProvidersFor } from "@nodes/definitions/inference-node.ts";
import { scratchResourceId } from "@compiler/resources.ts";
import {
  createInferenceSources,
  inferenceSourceIdFor,
  type InferenceEntry,
} from "@runtime/execution/inference-sources.ts";
import {
  createModelAcquisition,
  formatBytes,
  progressText,
  type AcquisitionState,
  type ModelDescriptor,
} from "@runtime/models/model-acquisition.ts";
import { cacheModelStore } from "@runtime/models/cache-model-store.ts";
import { createWorkerRunner, type WorkerRunner } from "@runtime/models/worker-runner.ts";
import type { InferenceNodeType, WorkerLike } from "@runtime/models/inference-protocol.ts";
import {
  isMediaPipeMatte,
  POSE_ACCURATE,
  POSE_LIVE,
} from "@runtime/models/model-catalogue.ts";
import {
  createMediaPipeMatteRunner,
  type MediaPipeMatteRunner,
} from "@runtime/models/mediapipe-matte.ts";
import {
  MATTE_INPUT_SIDE,
  matteCoverage,
  matteToFloats,
  neutralMatte,
  packMatteInput,
} from "@runtime/models/matte-runner.ts";
import { depthToRgba, neutralDepth, noDepthPro2Result, occOf, packModelInput } from "@runtime/models/depth-runner.ts";
import {
  POSE_INPUT_CHANNELS,
  POSE_INPUT_DTYPE,
  POSE_INPUT_SIDE,
  keypointsToTexture,
  neutralPose,
  packPoseInput,
} from "@runtime/models/pose-runner.ts";
import type { LoomBus } from "@domain/commands/bus.ts";
import type { DeviceClient } from "@devices/device-client.ts";
import { MODEL_NEEDS_HELPER } from "@devices/helper.ts";
import { createModelFetch } from "./model-fetch.ts";
import { DEPTH_NATIVE_SOURCES, withNativeDepthAcquisition } from "./native-depth.ts";
import { createNativeVisionSources, type NativeVisionTarget } from "./native-vision-sources.ts";
import {
  inferencePictureDecisions, picturePassesOf, registerPictureGates, samePicturePasses, type PicturePasses,
} from "./picture-gates.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import { inferenceParametersAt, type InferenceParameterReads } from "./inference-parameters.ts";
import type { Notice } from "./notices.tsx";
import type { InferenceNote } from "@editor/graph-canvas/node-runtime.ts";
import { z } from "zod";
import { nodeIdsInput } from "@domain/commands/input-schema.ts";

declare module "@domain/types/commands.ts" {
  interface CommandMap {
    "runtime.resetInference": {
      input: { nodeIds?: readonly string[] };
      output: { reset: number };
    };
  }
}

/**
 * Depth inference, composed (T385, T715, §V205).
 *
 * The seam, the acquisition and the model meet here and nowhere else. Every piece below
 * existed and was tested before this file, and §V205 is why that is not enough: a factory
 * with no construction site is dead in the product, which is how B12, T264, B23 and B25
 * all happened. This is the construction site.
 *
 * ## Nothing here spends bytes on its own
 *
 * Placing a Depth node calls `refresh`, which only reads the cache. The 94 MB download
 * starts when the user presses the button in the notice strip, and not before. That is
 * the whole reason acquisition has no path from `refresh` to the network.
 *
 * ## The runtime is imported LAZILY, and that is load-bearing twice
 *
 * `await import("onnxruntime-web")` rather than a top-level import, so the runtime is a
 * separate chunk that loads only when a Depth node actually runs. §V585 says a
 * disconnected model node must cost zero; a top-level import would put the whole runtime
 * in the main bundle for every document that never mentions depth. It also means the
 * default `ort.bundle.min.mjs` entry — which carries its own wasm — needs no Vite asset
 * configuration at all.
 */

/**
 * What differs between one model node and another — and it is ONLY this.
 *
 * Adding pose to a seam built for depth needed no new resource kind, no new upload route
 * and no change to the async semantics: a second row in this table, and the acquisition,
 * the session cache, the staleness reporting and the notices all applied unchanged. That
 * is the evidence §T736's registry is general rather than a depth-shaped path wearing a
 * general name.
 */
interface InferenceKind {
  readonly nodeType: string;
  /** What to call it in a sentence a user reads. */
  readonly label: string;
  /**
   * What the node PUBLISHES when it has no result, said as a picture (B156) — and said in
   * THREE OR FOUR WORDS (§V852).
   *
   * The notices used to describe the download; the owner needed them to describe the
   * SCREEN. That fix was right and then grew: "flat grey instead of relief" became a
   * clause inside a four-sentence banner nobody read. It is a noun phrase now, because it
   * has to fit inside a one-sentence notice beside the node's name.
   */
  readonly neutralPicture: string;
  readonly inputKey: string;
  readonly resultKey: string;
  /** ONNX tensor element type. Depth wants normalised float; MoveNet wants int32 bytes. */
  readonly tensorType: "float32" | "int32" | "uint8";
  /** NCHW for depth's ViT, NHWC for MoveNet. Getting this backwards runs and lies. */
  dims(side: number): readonly number[];
  /**
   * HOW THIS NODE INSTANCE WANTS TO BE RUN, read from its own stored parameters (§T965).
   *
   * It used to be `descriptor(parameters)` and a constant `inputSide`, which was fine
   * while the only per-node choice was which weights. It is not fine now: the model, the
   * input size, the execution provider and the run cadence are all node parameters, and
   * they are all read HERE because this is the only place that meets a node's stored bag.
   *
   * The reading itself lives with the node definition (`depthSettingsFor`), never here —
   * a second copy of "what does an absent `rateLimit` mean" would be a second answer, and
   * the schema that declares the defaults is the one that should own them.
   */
  settings(parameters: Readonly<Record<string, unknown>>): InferenceRunSettings;
  pack(texels: Float32Array, side: number): Float32Array | Int32Array | Uint8Array;
  /** T992: `sourceSize` is the PICTURE's dims — pose un-letterboxes its joints there. */
  encode(
    output: Float32Array,
    size: readonly [number, number],
    sourceSize: readonly [number, number],
  ): Uint8Array;
  /** T1816b: `descriptor` too — a metric depth model's "no result" is not its relative twin's. */
  fallback(size: readonly [number, number], descriptor: ModelDescriptor): Uint8Array;
  /**
   * HOW MUCH OF THE FRAME A RESULT CLAIMS, or absent for a node where the question has no
   * answer (§V288). Only the matte supplies one — see the row's own note.
   */
  coverage?(bytes: Uint8Array): number;
}

/**
 * T1816b — picture → model box → output for the node's info popup. The box is the node's
 * own (Depth Pro 2's static one, or the square Input Size), and the fill is T974's
 * letterbox rule (`occOf`) for that box: the share of the model's input that is picture.
 */
export function inferenceShapeOf(target: Pick<DepthTarget, "settings" | "sourceSize" | "size">) {
  const box = target.settings.inputBox ?? { width: target.settings.inputSide, height: target.settings.inputSide };
  const [occX, occY] = occOf(target.sourceSize[0], target.sourceSize[1], box.width / box.height);
  return {
    picture: target.sourceSize,
    box: [box.width, box.height] as const,
    fill: occX * occY,
    output: target.size,
  };
}

/** What a node instance's parameters say about running it. */
interface InferenceRunSettings {
  readonly descriptor: ModelDescriptor;
  readonly inputSide: number;
  readonly providers: readonly string[];
  /** T1040 — RVM's `downsample_ratio`; 0 for a model with no scalar input. */
  readonly ratio: number;
  /** T1040 — the temporal EMA's blend toward the new frame; 1 disables it. */
  readonly smoothing: number;
  readonly minIntervalSeconds: number;
  readonly hold: boolean;
  /** T1816b — Depth Pro 2's horizontal field of view, degrees; absent for every other model. */
  readonly fieldOfView?: number;
  /** T1816b — a non-square model box (Depth Pro 2); absent means `inputSide` square. */
  readonly inputBox?: { readonly width: number; readonly height: number };
  /** T1818b — run by the desktop app's Core ML service, this package function; absent for the worker's models. */
  readonly coreml?: { readonly function: string };
}


/**
 * §T957's HANDOFF, taken (the matte session's ~15 lines in this file).
 *
 * The whole entry is a table row, which is the claim §T736 has been making since pose:
 * a third model node needs no new resource kind, no new upload route and no change to
 * the async semantics — the acquisition, the session cache, the staleness reporting, the
 * timing channels and the notices all applied unchanged.
 *
 * ⚠ The handoff was FAILURE-FREE BY CONSTRUCTION and that is §T715's degrade rule paying
 * out rather than a happy accident: until this row existed the Matte node compiled,
 * published its neutral (zero everywhere — "nobody is here") and downloaded nothing. A
 * missing construction site degraded the RATE to zero and never the CONTRACT, so the
 * cross-session dependency could sit unlanded without breaking a document.
 *
 * The model id is the STORED VALUE here — the matte shipped on §V827's chooser from day
 * one, so there is no legacy string to keep parsing (contrast depth and pose below).
 */
function matteSettings(parameters: Readonly<Record<string, unknown>>): InferenceRunSettings {
  return {
    /* T1040 — resolved by the DEFINITION, not by a ternary repeated here. With two models
       a stale copy could only pick the other MODNet; with three it silently resolves a
       stored `rvm-mobilenetv3` to MODNet, so a document would say RVM and download
       something else with nothing disagreeing. */
    descriptor: matteDescriptorFor(parameters),
    // §T965's knob, on the matte: the node's own Input Size, read by the definition that
    // declares its default — never re-derived here, or "absent" would mean one thing in the
    // schema and another in the run. The compile sizes its preprocess buffer from the same call.
    inputSide: matteInputSideFor(parameters),
    // §V827(4): the node's own Backend request, resolved by the shared seam rather than
    // hard-coded here. Measured 2026-09-03 in Chrome: wasm 6323 ms, webgpu 658 ms for the
    // same input and a byte-identical matte, which is why `auto` tries the GPU first.
    providers: inferenceProvidersFor(parameters, matteDescriptorFor(parameters)),
    // T1040: RVM's own dial, 0 for a model with no such input; and the EMA's alpha, whose
    // default is the artefact's rather than a constant in the worker.
    ratio: matteRatioFor(parameters),
    smoothing: matteSmoothingFor(parameters),
    minIntervalSeconds: 0,
    hold: false,
  };
}

/**
 * Pose has no backend or cadence controls yet — the §T715 ladder, uncapped.
 *
 * ⚠ BOTH SPELLINGS, for depth's reason (§V813): `fast` is what documents written before
 * §V827's chooser hold, the model id is what a new choice writes, and reading only one of
 * them would mean picking the cheap model and downloading the expensive one.
 */
function poseSettings(parameters: Readonly<Record<string, unknown>>): InferenceRunSettings {
  const wanted = parameters["model"];
  return {
    descriptor: wanted === "fast" || wanted === POSE_LIVE.id ? POSE_LIVE : POSE_ACCURATE,
    inputSide: POSE_INPUT_SIDE,
    providers: ["webgpu", "wasm"],
    ratio: 0,
    smoothing: 1,
    minIntervalSeconds: 0,
    hold: false,
  };
}

const INFERENCE_KINDS: readonly InferenceKind[] = [
  {
    nodeType: "depth",
    label: "Depth",
    neutralPicture: "flat grey",
    inputKey: DEPTH_INPUT_KEY,
    resultKey: DEPTH_RESULT_KEY,
    tensorType: "float32",
    dims: (side) => [1, 3, side, side],
    settings: (parameters) => {
      const settings = depthSettingsFor(parameters);
      return {
        /* T1816b: resolved by the DEFINITION — the V2-only ternary that stood here would have
           downloaded V2 Small for a node that says Depth Pro 2 (T1040's hazard, again). */
        descriptor: depthDescriptorFor(parameters),
        ...(settings.fieldOfView === undefined ? {} : { fieldOfView: settings.fieldOfView }),
        ...(settings.coreml === undefined ? {} : { coreml: settings.coreml }),
        inputBox: settings.inputBox,
        inputSide: settings.inputSide,
        providers: settings.providers,
        minIntervalSeconds: settings.minIntervalSeconds,
        hold: settings.hold,
        // Neither depth model takes a scalar input, and neither is smoothed (§T1040's
        // table holds the same two facts on the worker side).
        ratio: 0,
        smoothing: 1,
      };
    },
    pack: (texels, side) => packModelInput(texels, side),
    encode: (output, size) => depthToRgba(output, DEPTH_INPUT_SIDE, size[0], size[1]),
    fallback: (size, descriptor) =>
      isMetricDepthModel(descriptor.id) ? noDepthPro2Result(size[0], size[1]) : neutralDepth(size[0], size[1]),
  },
  {
    nodeType: "pose",
    label: "Pose",
    neutralPicture: "an empty keypoint map",
    inputKey: POSE_INPUT_KEY,
    resultKey: POSE_RESULT_KEY,
    // uint8 and FOUR channels, read from the model itself (see POSE_INPUT_DTYPE): the
    // upstream card describes int32 x 3 and the web export is neither.
    tensorType: POSE_INPUT_DTYPE,
    dims: (side) => [1, side, side, POSE_INPUT_CHANNELS],
    settings: poseSettings,
    pack: (texels, side) => packPoseInput(texels, side),
    // The keypoint map is a fixed 17x1 whatever the source is, so the node's OUTPUT size
    // is not consulted — the joints are the data, not a picture of them. The SOURCE size
    // is (T992): the joints come back in letterboxed model uv and map onto the picture.
    encode: (output, _size, sourceSize) => keypointsToTexture(output, sourceSize[0], sourceSize[1]),
    fallback: () => neutralPose(),
  },
  {
    nodeType: "matte",
    label: "Matte",
    neutralPicture: "zero everywhere",
    inputKey: MATTE_INPUT_KEY,
    resultKey: MATTE_RESULT_KEY,
    tensorType: "float32",
    // NCHW, like depth's ViT: MODNet takes normalised planar RGB.
    dims: (side) => [1, 3, side, side],
    settings: matteSettings,
    pack: (texels, side) => packMatteInput(texels, side),
    encode: (output, size) => matteToFloats(output, MATTE_INPUT_SIDE, size[0], size[1]),
    fallback: (size) => neutralMatte(size[0], size[1]),
    /*
     * §V288 — the ONLY node that supplies one, and the reason is its own neutral output.
     * Zero everywhere means "no model", "no result yet", "the run failed" AND "it ran and
     * nobody is in frame", and the first three have notices while the fourth had nothing.
     * A measured coverage is what separates them; see `matteCoverage`.
     */
    coverage: (bytes) => matteCoverage(bytes),
  },
];

function kindFor(nodeType: string): InferenceKind | undefined {
  return INFERENCE_KINDS.find((kind) => kind.nodeType === nodeType);
}

/** One tracked model node: what it needs and how big its output is. */
interface DepthTarget {
  readonly nodeId: string;
  readonly preprocessPassId: string;
  readonly kind: InferenceKind;
  readonly descriptor: ModelDescriptor;
  readonly size: readonly [number, number];
  /**
   * T992: the PICTURE the node reads — the preprocess pass's source texture, looked up
   * in the plan. Distinct from `size` (the OUTPUT), and the distinction is pose's whole
   * defect history: its output is the fixed 17×1 keypoint map, so without this field
   * the source aspect never reached the encoder and the joints could not be
   * un-letterboxed.
   */
  readonly sourceSize: readonly [number, number];
  /** This node's own run settings, resolved from its parameters (§T965). */
  readonly settings: InferenceRunSettings;
  /** The node's NAME — what its timing channels are addressed by (§T976, §V129). */
  readonly channel: string | undefined;
}

/**
 * What the RUN half has to say once ACQUISITION has already said "ready" (B156).
 *
 * Acquisition answers "are the bytes on this machine". It cannot answer "did they run",
 * and the two failures are pixel-for-pixel identical: both leave the node serving its
 * identity fallback. A model that downloaded and then could not start a session used to
 * produce no notice, no diagnostic and no console line — a document reduced to its
 * fallback with nothing anywhere saying why. That is the state §B156 could not be
 * distinguished from, so it gets a name and a surface.
 */
type RunHealth =
  /** Acquired, no result yet, nothing has failed — the first inference is in flight. */
  | { readonly kind: "waiting" }
  /**
   * At least one result has landed. The node is live, at whatever rate the model runs.
   *
   * `claimsNothing` is §V288's half: the node ran, and what it produced covers effectively
   * none of the frame. A BOOLEAN and not the number — coverage changes with every result
   * and this value is React state, so carrying the number here would re-render the notice
   * strip at the model's rate (§V16's own reason). The number itself is on the
   * `<name>:coverage` channel, where a per-frame reading belongs.
   */
  | { readonly kind: "running"; readonly claimsNothing: boolean }
  /** Acquired, never produced a result, and the last attempt failed with this reason. */
  | { readonly kind: "failed"; readonly reason: string };

function sameHealth(a: RunHealth | undefined, b: RunHealth | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.kind === "failed") return b.kind === "failed" && a.reason === b.reason;
  if (a.kind === "running") return b.kind === "running" && a.claimsNothing === b.claimsNothing;
  return a.kind === b.kind;
}

/**
 * The line between "it found something" and "it found nothing", as a fraction of the frame.
 *
 * 0.1% of a 1280x720 frame is about 920 texels of full alpha — far smaller than anything a
 * matte node would call a subject, and comfortably above the floor a segmentation model
 * returns on a frame with nobody in it (measured: MODNet on an empty picture answers a mean
 * in the 1e-4 range, never exactly zero). A strict `=== 0` would therefore never fire and
 * the notice would be dead code; a percent would swallow a distant subject.
 */
const CLAIMS_NOTHING_BELOW = 0.001;

/**
 * T1487b — where "found nothing" CLEARS, above where it sets. Four times the set line: still
 * far under any subject a matte would call one (0.4% of the frame), and clear of the noise an
 * empty frame returns, so the node's note does not blink with every result.
 */
const CLAIMS_SOMETHING_ABOVE = 0.004;

/**
 * T1487b — HYSTERESIS on "found nothing". An empty frame's coverage hovers near the set line,
 * and a single threshold flipped the note on and off with every result — on the node now, in
 * the app-wide strip before, where it shoved the layout. Once "found nothing" is showing, it
 * takes a clearly-claimed subject to clear it; once something is claimed, it takes a truly
 * empty frame to say nothing is.
 */
export function claimsNothingAfter(wasNothing: boolean, claimed: number | undefined): boolean {
  if (claimed === undefined) return false;
  return claimed < (wasNothing ? CLAIMS_SOMETHING_ABOVE : CLAIMS_NOTHING_BELOW);
}

function sameHealthMap(
  a: Readonly<Record<string, RunHealth>>,
  b: Readonly<Record<string, RunHealth>>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (!sameHealth(a[key], b[key])) return false;
  return true;
}

function sameTargets(a: readonly DepthTarget[], b: readonly DepthTarget[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((target, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      target.nodeId === other.nodeId &&
      target.descriptor.id === other.descriptor.id
    );
  });
}

export interface ModelInferenceBinding {
  /** Frame-loop observer. Publishes staleness, then queues the next inference. Stable. */
  readonly observe: (frame: FrameEvaluationInput) => void;
  /** Re-derives the tracked set. Call after each compile. Stable. */
  readonly track: (graph: FlatGraph, compiled: CompiledGraph | null) => void;
  /**
   * T747: awaited by the export path after each frame renders (§V586's blocking half).
   *
   * Live, a result arriving late is correct — §V144's "stale beats stalled". In a TAKE it
   * is a silently wrong file, so the export waits here and the lag becomes a constant.
   * Resolves immediately when no model node is tracked, so a document without one pays
   * nothing for the hook existing.
   */
  readonly settle: (frameIndex: number) => Promise<void>;
  /** Acquire offline ownership; release after success, failure, or cancellation. */
  readonly prepareForRender: () => Promise<() => void>;
  /** Consent, progress and failure, for the notice strip at the foot of the window. */
  readonly notices: readonly Notice[];
  /** T1818b — the Core ML depth sessions' own sentences (starting, refused, retirement), per node. */
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /**
   * §T976 — the fourth resolver in the composition root's `externalChannels` merge.
   *
   * Answers `<nodeName>:ready | :lagFrames | :cacheFrames | :delaySeconds | :fps | :realtimeFactor` and
   * NOTHING else, so it composes in front of the others without shadowing them. Stable
   * identity for the life of the hook, like analyze's, so putting it in the merge does not
   * re-key the compile memo every render.
   */
  readonly resolver: ChannelResolver;
}

/**
 * B232 — the local helper, as this hook needs it: a door for the downloads the browser
 * cannot make, and whether one is paired (the banner says so when it is not).
 */
export interface ModelHelper {
  /** The shared device client. A function: it is rebuilt on reconnect. */
  readonly client: () => DeviceClient | null;
  readonly paired: boolean;
}

export function useModelInference(
  backend: LoomBackend | null | undefined,
  sink?: NodeMetricSink | undefined,
  /**
   * The bus §T978's reset pulse fires through. Optional so a test that only wants the
   * seam can leave it out; the composition root passes the real one.
   */
  bus?: LoomBus | undefined,
  /** B232 — absent in a test that wants no helper; the composition root passes the real one. */
  helper?: ModelHelper | undefined,
  /**
   * T1525b — what each node's own parameters are resolved with (`inferenceParametersAt`).
   * The composition root passes it; absent, the seam reads the stored bag as it always did.
   */
  parameters?: InferenceParameterReads | undefined,
): ModelInferenceBinding {
  const backendRef = useRef(backend);
  backendRef.current = backend;
  /*
   * The metric sink through a REF, for the reason `backendRef` is one: `runnerFor` builds
   * the worker and is memoised on `acquisition` alone. Putting `sink` in its dependency
   * list would tear down and rebuild the inference thread — and every loaded session with
   * it — whenever the composition root handed down a new sink identity.
   */
  const sinkRef = useRef(sink);
  sinkRef.current = sink;
  // B232: through a ref for `sinkRef`'s reason — the acquisition is memoised once, and a
  // pairing change must reach its fetch without rebuilding it (and dropping a download).
  const helperRef = useRef(helper);
  helperRef.current = helper;
  const helperPaired = helper?.paired === true;

  const [states, setStates] = useState<Readonly<Record<string, AcquisitionState>>>({});
  const statesRef = useRef(states);
  statesRef.current = states;
  const offlineLeasesRef = useRef(0);
  const targetsRef = useRef<readonly DepthTarget[]>([]);
  // T1525b: the reads, the graph `track` was handed and the frame last observed — what a
  // RUN resolves its per-run parameters (Detail Ratio, Smoothing) with, in `describe`.
  const parametersRef = useRef(parameters);
  parametersRef.current = parameters;
  const trackedGraphRef = useRef<FlatGraph | null>(null);
  const frameRef = useRef<FrameEvaluationInput | undefined>(undefined);
  /**
   * The tracked set MIRRORED INTO STATE, and the duplication is the fix rather than the
   * sloppiness (B156).
   *
   * `observe` and `settle` read the ref because they run per frame and must not re-render
   * anything. `notices` is a render output and used to read the ref too — so a document
   * that dropped its last Depth node changed no state, the memo never recomputed, and the
   * "no model" row stayed on screen over a document that has no model node in it. A stale
   * notice is tolerable while the notice is a quiet offer and a lie once it is a warning
   * about the picture, which is exactly what this change makes it.
   */
  const [tracked, setTracked] = useState<readonly DepthTarget[]>([]);
  const healthRef = useRef<Readonly<Record<string, RunHealth>>>({});
  const unregisterRef = useRef<Map<string, () => void>>(new Map());
  /**
   * T1831b — the Picture output's gates, per node, on the backend in `registeredOnRef`.
   * `armed` is the render whose model input the preprocess gate captured; `published` the
   * result generation last copied to the Picture output.
   */
  const pictureGatesRef = useRef<Map<string, { readonly passes: PicturePasses; readonly off: () => void }>>(new Map());
  const armedRef = useRef<Map<string, number>>(new Map());
  const publishedRef = useRef<Map<string, number>>(new Map());
  /**
   * WHICH backend the entries in `unregisterRef` were registered on (T1044).
   *
   * The map is keyed by source id, and a source id does not change when the DEVICE does —
   * so without this the "already registered, skip it" test above was true of a backend
   * that no longer exists, and a replaced backend never received the `infer:` source at
   * all. An external texture with no registered source is never uploaded, so the node
   * rendered zero everywhere: pixel-for-pixel the no-model picture, the no-result picture
   * and the empty-room picture, while `ready` read 1, the coverage channel reported a real
   * number and the info popup named a provider and a millisecond figure. Nothing said
   * anything, which is §V856's four-states-one-picture arriving through the one seam that
   * had no way to notice.
   *
   * `use-media-sources.ts` cannot have this bug because its whole open-and-register effect
   * is keyed on `[backend, ...]` and tears down with it. This one registers from a
   * callback, so the backend identity has to be carried by hand.
   */
  const registeredOnRef = useRef<LoomBackend | null>(null);

  const store = useMemo(() => cacheModelStore(), []);

  const acquisition = useMemo(
    () => withNativeDepthAcquisition(
      createModelAcquisition({
        store: store ?? {
          // No Cache API (a non-secure context, or a private mode that withholds it).
          // A store that holds nothing is the honest stand-in: acquisition still reports
          // absent, the node still renders its identity, and nothing throws at compose
          // time — the same shape as a denied camera.
          async get() {
            return undefined;
          },
          async put() {},
          async delete() {},
          async list() {
            return [];
          },
        },
        fetch: createModelFetch({
          browser: (url, init) => globalThis.fetch(url, init),
          helper: () => (helperRef.current?.paired === true ? helperRef.current.client() : null),
        }),
        onStateChange: (id, state) => setStates((prior) => ({ ...prior, [id]: state })),
      }),
      (id, state) => setStates((prior) => ({ ...prior, [id]: state })),
    ),
    [store],
  );

  /* T1818b: Core ML depth nodes, run by the desktop app. A session opens only once its
     package is on the machine (`ready`): opening asks the service for a compiled model, and
     downloading one is the person's decision, made in the node's notice like any other. */
  const native = useMemo(() => createNativeVisionSources(DEPTH_NATIVE_SOURCES), []);
  const nativeTargetsRef = useRef<ReadonlyArray<NativeVisionTarget & { readonly modelId: string }>>([]);
  const [nativeDiagnostics, setNativeDiagnostics] = useState<readonly RuntimeDiagnostic[]>([]);
  const nativeDiagnosticsRef = useRef<readonly RuntimeDiagnostic[]>([]);
  const refreshNative = useCallback(() => {
    const next = native.diagnostics();
    const prior = nativeDiagnosticsRef.current;
    if (prior.length === next.length && prior.every((value, index) =>
      value.code === next[index]?.code && value.nodeId === next[index]?.nodeId &&
      value.severity === next[index]?.severity && value.message === next[index]?.message)) return;
    nativeDiagnosticsRef.current = next;
    setNativeDiagnostics(next);
  }, [native]);
  const trackNative = useCallback(() => {
    const ready = nativeTargetsRef.current.filter((target) => statesRef.current[target.modelId]?.kind === "ready");
    native.track(ready, backendRef.current ?? null);
    refreshNative();
  }, [native, refreshNative]);
  useEffect(() => { trackNative(); }, [states, trackNative]);
  useEffect(() => () => native.dispose(), [native]);

  /**
   * The inference thread (T382), created LAZILY on first need.
   *
   * Measured: Depth Anything at 518² takes 2599 ms under wasm on one thread, and ORT falls
   * back to one thread unless the page is cross-origin isolated, which we are not. A
   * 16.7 ms frame cannot share that — it is not a hitch to tune away, it is structurally
   * impossible. Pose at 18 ms would never have justified this on its own.
   *
   * Lazy because §V585 says a disconnected model node costs zero: a document with no Depth
   * or Pose in it starts no thread and, since the runtime is imported inside the worker,
   * never loads onnxruntime either.
   *
   * Where there is no `Worker` — jsdom, a headless harness — none is made and the runner
   * refuses by name. The seam already treats a refused run as "keep the previous value",
   * so a node shows its identity rather than a hole, and nothing silently falls back to
   * running 2.6 s of inference on the frame loop.
   */
  const workerRef = useRef<WorkerRunner | null>(null);
  const runnerFor = useCallback((): WorkerRunner => {
    const existing = workerRef.current;
    if (existing !== null) return existing;
    if (typeof Worker === "undefined") {
      throw new Error("This environment has no Worker, so inference cannot run off the frame loop.");
    }
    const worker = new Worker(new URL("../runtime/models/inference.worker.ts", import.meta.url), {
      type: "module",
    }) as unknown as WorkerLike;
    const runner = createWorkerRunner({
      worker,
      describe: (nodeId) => {
        const found = targetsRef.current.find((candidate) => candidate.nodeId === nodeId);
        if (found === undefined) return undefined;
        // T1525b: per RUN, at the frame last observed — so a fading Smoothing reaches the
        // worker at the value the picture is at, and an expression on Detail Ratio moves it.
        const node = trackedGraphRef.current?.nodes[nodeId];
        const run =
          node === undefined
            ? found.settings
            : found.kind.settings(inferenceParametersAt(node, trackedGraphRef.current!, parametersRef.current, frameRef.current));
        return {
          modelId: found.descriptor.id,
          // Widened by hand because `InferenceKind.nodeType` is a plain string; the
          // protocol's union is the authority, and a row naming a type it does not
          // declare fails here rather than reaching the worker as an unknown packing.
          nodeType: found.kind.nodeType as InferenceNodeType,
          width: found.size[0],
          height: found.size[1],
          sourceWidth: found.sourceSize[0],
          sourceHeight: found.sourceSize[1],
          // T1040: the worker's plan table is per MODEL now, and these two ride with it.
          ratio: run.ratio,
          smoothing: run.smoothing,
          ...(run.fieldOfView === undefined ? {} : { fieldOfView: run.fieldOfView }),
          side: found.settings.inputSide,
          providers: found.settings.providers,
        };
      },
      weightsFor: async (modelId) => {
        const descriptor = targetsRef.current.find((t) => t.descriptor.id === modelId)?.descriptor;
        if (descriptor === undefined) return undefined;
        return await acquisition.acquire(descriptor);
      },
      /*
       * §T715/§V672 answered on the node itself: what it GOT, and how long that took.
       *
       * Onto the per-node runtime channel rather than a notice, for `resultAgeFrames`'
       * reason exactly — it changes with every run, the channel already coalesces to
       * 10 Hz (§V16), and a permanent banner about a thing that is working is noise. The
       * backend NAME is the api onnxruntime actually built the session with; it is never
       * the value of the node's Backend parameter, which is only ever a request.
       */
      onMeasured: (nodeId, measurement) => {
        const target = targetsRef.current.find((candidate) => candidate.nodeId === nodeId);
        sinkRef.current?.publish(nodeId, {
          inferenceBackend: measurement.backend,
          inferenceMs: measurement.millis,
          inferenceIsolated: measurement.isolated,
          ...(target === undefined ? {} : { inferenceShape: inferenceShapeOf(target) }),
        });
      },
    });
    workerRef.current = runner;
    return runner;
  }, [acquisition]);

  useEffect(
    () => () => {
      workerRef.current?.dispose();
      workerRef.current = null;
    },
    [],
  );

  /**
   * T1088 — the MediaPipe half of the runner seam above.
   *
   * ON THE MAIN THREAD, and unlike the ORT path that is a decision rather than an
   * omission. The worker exists because MODNet spends seconds per frame and packing walks
   * every pixel twice; this model is 3.7 ms of inference on a 250 KB artefact, and the
   * measured DELIVERED cost — mask readable as a WebGPU texture — is 6.05 ms at 512².
   * Moving that to a worker would need MediaPipe's wasm and GL context instantiated
   * there, a second 11 MB runtime load, and the mask copied back across, to hide a cost
   * smaller than the copy. It is still off the frame loop: the seam's `sample` is
   * fire-and-forget from a microtask (§V184) and never awaited inside a frame.
   *
   * The segmenter is opened ONCE and reused — it carries a wasm instance and a GL
   * context. The import is dynamic so a document with no MediaPipe matte in it never
   * loads the runtime, matching the worker's own laziness (§V585: a disconnected model
   * node costs zero).
   */
  const mediaPipeRef = useRef<MediaPipeMatteRunner | null>(null);
  const runMediaPipe = useCallback(
    async (target: DepthTarget, input: ArrayBuffer): Promise<Uint8Array> => {
      const weights = await acquisition.acquire(target.descriptor);
      if (weights === undefined) {
        /* The acquisition already published WHY (not yet consented, download failed,
           hash mismatch) and `buildNotices` shows it with its own action. Throwing here
           keeps the previous value standing and lets the seam report the node as not
           ready, rather than inventing a second, quieter version of that story. */
        throw new Error(`${target.descriptor.label} is not downloaded yet.`);
      }
      let runner = mediaPipeRef.current;
      if (runner === null) {
        const bytes = new Uint8Array(weights);
        runner = createMediaPipeMatteRunner({
          side: target.settings.inputSide,
          openSegmenter: async () => {
            const module = await import("@runtime/models/mediapipe-segmenter.ts");
            const segmenter = await module.openTasksVisionSegmenter(bytes);
            delegateRef.current = segmenter.delegate;
            return segmenter;
          },
        });
        mediaPipeRef.current = runner;
      }
      const started = performance.now();
      const result = await runner.run(input, target.size[0], target.size[1]);
      /* §T715/§V672 on the node itself, the same three fields the worker publishes: what
         actually ran, and how long it took. `delegate` is what OPENED, never what was
         asked for — the ladder falls to CPU on a machine whose WebGL delegate refuses,
         and a node that fell must be able to say so. `isolated` is false because this
         model never touches the cross-origin-isolated wasm-threads question the ORT
         measurement reports on: it is one wasm instance on this thread either way. */
      sinkRef.current?.publish(target.nodeId, {
        inferenceBackend: delegateRef.current ?? "mediapipe",
        inferenceMs: performance.now() - started,
        inferenceIsolated: false,
      });
      return result;
    },
    [acquisition],
  );
  const delegateRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      mediaPipeRef.current?.dispose();
      mediaPipeRef.current = null;
    },
    [],
  );

  const sources = useMemo(
    () =>
      createInferenceSources({
        nextRenderIndex: () => {
          const live = backendRef.current;
          if (live == null) throw new Error("No backend is attached; no render ordinal is available.");
          return live.status.framesSubmitted + 1;
        },
        readBuffer: (resourceId) => {
          const live = backendRef.current;
          if (live === null || live === undefined) {
            return Promise.reject(new Error("No backend is attached; nothing to read."));
          }
          return live.readBuffer(resourceId);
        },
        // Packing, inference and encoding ALL happen on the worker: the two loops that
        // walk every pixel are the ones worth moving, not just the model call.
        /*
         * T1088 — WHICH RUNTIME, decided here and only here.
         *
         * MediaPipe is a second runtime, not a fourth ONNX file: TFLite bytes, its own
         * wasm, its own delegate ladder, a mask rather than a tensor. It rides this seam
         * — `createInferenceSources`' `run` — because that is where a producer plugs in
         * (Apple Vision already rides it from `use-vision-bridge.ts`), and it rides it
         * from INSIDE this hook rather than from a second hook of its own. That was the
         * one real design choice here and it is worth stating: a parallel hook would
         * have needed its own tracking loop over the same matte nodes, and two loops
         * partitioning one node set is how a node ends up run TWICE (two producers
         * racing to fill one media source) or NEVER. One loop tracks each node exactly
         * once; only the execution branches, on `isMediaPipeMatte` and nowhere else.
         *
         * Everything around it is therefore shared rather than reimplemented: the one
         * acquisition (so this artefact gets the same consent prompt, progress, hash
         * check and cache), the notices, the coverage channel, the staleness ages, the
         * media-source registration and the fill policies.
         */
        run: async (nodeId, input) => {
          const target = targetsRef.current.find((candidate) => candidate.nodeId === nodeId);
          if (target !== undefined && isMediaPipeMatte(target.descriptor.id)) {
            return await runMediaPipe(target, input);
          }
          return runnerFor().run(nodeId, input);
        },
      }),
    [runMediaPipe, runnerFor],
  );

  useEffect(() => () => {
    for (const off of unregisterRef.current.values()) off();
    unregisterRef.current.clear();
    for (const gates of pictureGatesRef.current.values()) gates.off();
    pictureGatesRef.current.clear();
    registeredOnRef.current = null;
  }, []);

  const prepareForRender = useCallback(async () => {
    offlineLeasesRef.current += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      offlineLeasesRef.current -= 1;
    };
    try {
      await sources.drain();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }, [sources]);

  /**
   * ═══════════════════════════════════════════════════════════════════════════════════
   * §T978 — `runtime.resetInference`, the command the Depth node's Reset pulse fires
   * ═══════════════════════════════════════════════════════════════════════════════════
   *
   * WHAT IT CLEARS, and the scope is the whole design: the inference THREAD, and with it
   * every model session, every provider ladder and every run in flight; then the named
   * nodes' published results, so each goes back to its identity fallback and computes a
   * fresh first one. §B171's arc produced the case — a rejected session promise cached
   * forever — and while that instance is fixed, a download, a worker, a session and a
   * ladder are four things that can wedge and "reload the tab" recovers none of them.
   *
   * ⚠ WHAT IT DOES NOT CLEAR: the cached weights. `acquire` reads the store before it
   * reaches the network, so the rebuilt session loads from cache and this costs nothing.
   * A reset that re-downloaded 94 MB would be worse than the state it was clearing, and
   * §B175 records the model already re-downloading per origin more than anyone expects.
   * `refresh` is called instead — the READ-ONLY half of acquisition, which is what turns a
   * `failed` download state back into `ready` when the bytes were there all along.
   *
   * ⚠ NO PULSE ON LOAD AND NO AUTO-RESET. A gesture the user did not make is not a
   * gesture — the same reasoning that rules against a completed download writing the
   * user's document.
   *
   * REGISTERED HERE and not in `runtime-commands.ts`, which is the site with the pure
   * `registerResetFeedbackCommand` so the headless MCP server registers the same body
   * (§V39). The headless server has no inference thread at all, so the same registration
   * there would be a command that lies — §V123's "a button that lies" one layer up.
   */
  const resetRef = useRef<(nodeIds: readonly string[] | undefined, dryRun: boolean) => number>(() => 0);
  resetRef.current = (nodeIds, dryRun) => {
    const wanted = nodeIds === undefined ? undefined : new Set(nodeIds);
    const hit = targetsRef.current.filter(
      (candidate) => wanted === undefined || wanted.has(candidate.nodeId),
    );
    // §V36 (§B288): a dry run counts what a reset would restart, and restarts nothing.
    if (dryRun) return hit.length;
    // The THREAD goes first, and unconditionally: it is shared, so a wedged worker is not
    // a per-node fact and refusing to drop it because the named node happens to be gone
    // would leave the one state nothing else can clear.
    workerRef.current?.dispose();
    workerRef.current = null;
    /* T1089 — the OTHER runtime's session, dropped for the same reason and on the same
       terms. This command's own description promises "model sessions", and MediaPipe's
       segmenter is one: a wasm instance holding a GL context, which can be wedged by a
       lost context exactly the way a wedged worker can, and which nothing else clears.
       Leaving it would have made Reset a button that half-lies — §V123's shape, in the
       command that exists to recover from wedged state. Unconditional for the worker's
       reason verbatim: it is shared, so it is not a per-node fact. */
    mediaPipeRef.current?.dispose();
    mediaPipeRef.current = null;
    for (const target of hit) {
      sources.reset(target.nodeId);
      // Re-READ the cache (never the network): a failed download whose bytes are actually
      // present becomes ready again instead of needing the notice's own retry.
      void acquisition.refresh(target.descriptor);
    }
    return hit.length;
  };

  useEffect(() => {
    if (bus === undefined || bus.hasCommand("runtime.resetInference")) return;
    bus.registerCommand({
      name: "runtime.resetInference",
      inSession: "instance",
      inputSchema: z.object({ nodeIds: nodeIdsInput.optional() }).strict(),
      description:
        "Restart inference: the worker thread, model sessions and provider ladders, and the named nodes' results. Keeps the downloaded models.",
      handler: (input, context) => ({
        status: context.dryRun ? "validated" : "applied",
        output: { reset: resetRef.current(input.nodeIds, context.dryRun) },
        diagnostics: [],
      }),
      rejectionOutput: () => ({ reset: 0 }),
    });
  }, [bus]);

  const track = useCallback(
    (graph: FlatGraph, compiled: CompiledGraph | null) => {
      const allocated = new Set((compiled?.resources ?? []).map((resource) => resource.id));
      const sized = new Map<string, readonly [number, number]>();
      for (const resource of compiled?.resources ?? []) {
        const entry = resource as { id?: string; size?: readonly [number, number] };
        if (entry.id !== undefined && entry.size !== undefined) sized.set(entry.id, entry.size);
      }
      // T992: which texture each model node's preprocess actually reads, from the plan
      // itself — the source aspect the un-letterbox needs, never assumed from the output.
      const preprocessOf = new Map<string, { passId: string; sourceId: string }>();
      for (const pass of (compiled?.passes ?? []) as ReadonlyArray<{
        id?: string;
        kind?: string;
        nodeId?: string;
        textures?: ReadonlyArray<{ binding?: string; resourceId?: string }>;
      }>) {
        if (pass.kind !== "dispatch" || pass.id === undefined || pass.nodeId === undefined) continue;
        const source = pass.textures?.find((texture) => texture.binding === "sourceTexture");
        if (source?.resourceId !== undefined) {
          // Compiler pass IDs are namespaced and opaque. Ownership comes from nodeId,
          // and the gate must use the exact ID the backend actually encodes.
          preprocessOf.set(pass.nodeId, { passId: pass.id, sourceId: source.resourceId });
        }
      }
      // T1831b: the nodes whose Picture output is wired, and their copy passes.
      const pictures = picturePassesOf(compiled?.passes as ReadonlyArray<{ id?: string; nodeId?: string }> | undefined);

      const targets: DepthTarget[] = [];
      // T1818b: Core ML depth nodes — tracked for their notices, run by the native manager.
      const nativeTracked: DepthTarget[] = [];
      const nativeTargets: Array<NativeVisionTarget & { readonly modelId: string }> = [];
      for (const nodeId of Object.keys(graph.nodes).sort()) {
        const node = graph.nodes[nodeId];
        if (node === undefined) continue;
        const kind = kindFor(node.type);
        if (kind === undefined) continue;
        // A model node the plan did not allocate resources for is UNWIRED — §V585's
        // pruning. It must not be tracked, must not acquire and must not download.
        const resultId = scratchResourceId(nodeId, kind.resultKey);
        if (!allocated.has(resultId)) continue;
        const preprocess = preprocessOf.get(nodeId);
        if (preprocess === undefined) {
          throw new Error(`Inference node ${nodeId} has a result resource but no compiled preprocess pass.`);
        }
        // The node's OWN parameters, through the resolver at no frame — the read a structural
        // compile makes, so the model and Input Size agree with the plan (T1525b); the node
        // definition still applies its own defaults (§T965). Per-run keys re-read in `describe`,
        // the freshness policy at each frame in the dispatch gate (T1530b).
        const settings = kind.settings(inferenceParametersAt(node, graph, parametersRef.current, undefined));
        if (settings.coreml !== undefined) {
          const box = settings.inputBox ?? { width: settings.inputSide, height: settings.inputSide };
          nativeTracked.push({ nodeId, preprocessPassId: preprocess.passId, kind, descriptor: settings.descriptor,
            size: sized.get(resultId) ?? [1, 1], sourceSize: sized.get(preprocess.sourceId) ?? [1, 1], settings, channel: node.label });
          const picture = pictures.get(nodeId);
          nativeTargets.push({ nodeId, modelId: settings.descriptor.id, size: sized.get(resultId) ?? [1, 1],
            minIntervalSeconds: settings.minIntervalSeconds, ...(node.label === undefined ? {} : { channel: node.label }),
            ...(picture === undefined ? {} : { picture }),
            input: { key: kind.inputKey, size: [box.width, box.height], session: `${settings.descriptor.id}|${settings.coreml.function}` } });
          continue;
        }
        targets.push({
          nodeId,
          preprocessPassId: preprocess.passId,
          kind,
          descriptor: settings.descriptor,
          size: sized.get(resultId) ?? [1, 1],
          sourceSize: sized.get(preprocess.sourceId) ?? [1, 1],
          settings,
          // §T976: the FLAT document's uniqued label, exactly as `analyzeChannelEntries`
          // reads it from the same graph — so `depth1:ready` names the node the canvas
          // shows and two instances of one component never collide.
          channel: node.label,
        });
      }
      targetsRef.current = targets;
      trackedGraphRef.current = graph;
      // Demand pruning is not deletion: retain history for every inference node that
      // still exists in the graph, including nodes with no allocated render resources.
      workerRef.current?.retainNodes(
        Object.keys(graph.nodes).filter(nodeId => kindFor(graph.nodes[nodeId]!.type) !== undefined),
      );
      // Only when the SET changed: a values-only recompile re-derives the same targets
      // sixty times a second and must not re-render the notice strip (§V16).
      const noticed = [...targets, ...nativeTracked];
      setTracked((prior) => (sameTargets(prior, noticed) ? prior : noticed));
      nativeTargetsRef.current = nativeTargets;
      trackNative();

      // T1044: a DIFFERENT backend holds none of these registrations, so the whole map is
      // dropped rather than consulted — every source below then re-registers on the live
      // device. Dropping is unconditional on identity and not on `null`: a rebuilt device
      // is a new object with an empty media registry whether or not one existed before.
      const attached = backendRef.current ?? null;
      if (attached !== registeredOnRef.current) {
        sources.track([]);
        for (const off of unregisterRef.current.values()) off();
        unregisterRef.current.clear();
        for (const gates of pictureGatesRef.current.values()) gates.off();
        pictureGatesRef.current.clear();
        publishedRef.current.clear();
        registeredOnRef.current = attached;
      }

      // Re-register only what changed, so a recompile does not drop and rebuild every
      // source and lose the picture for a frame.
      const wanted = new Set(targets.map((target) => inferenceSourceIdFor(target.nodeId)));
      for (const [sourceId, off] of [...unregisterRef.current.entries()]) {
        if (wanted.has(sourceId)) continue;
        off();
        unregisterRef.current.delete(sourceId);
      }
      const live = backendRef.current;
      if (live !== null && live !== undefined) {
        for (const target of targets) {
          const sourceId = inferenceSourceIdFor(target.nodeId);
          if (unregisterRef.current.has(sourceId)) continue;
          const offMedia = live.registerMediaSource(sourceId, {
            currentFrame: () => sources.currentFrame(target.nodeId),
          });
          const offGate = live.registerPassGate(target.preprocessPassId, (frame, timing) => {
            const current = targetsRef.current.find(candidate => candidate.nodeId === target.nodeId);
            if (current === undefined || statesRef.current[current.descriptor.id]?.kind !== "ready") {
              sources.cancelPreparation(target.nodeId);
              return false;
            }
            // A render-produced input has no valid pixels before its first submission.
            if (timing.source === undefined) {
              sources.cancelPreparation(target.nodeId);
              return false;
            }
            // T1530b: Rate Limit and Refresh AT THIS FRAME — the one being decided — so a
            // fade or a time-varying expression on them is followed frame by frame, as
            // `describe` re-reads Detail Ratio and Smoothing per run. In place, never a
            // re-track (`retune`). Absent reads, the stored bag: what `track` already holds.
            const graph = trackedGraphRef.current;
            const node = graph?.nodes[current.nodeId];
            if (parametersRef.current !== undefined && graph !== null && node !== undefined) {
              const policy = current.kind.settings(inferenceParametersAt(node, graph, parametersRef.current, frame));
              sources.retune(current.nodeId, { minIntervalSeconds: policy.minIntervalSeconds, hold: policy.hold });
            }
            const captured = sources.prepare(target.nodeId, frame,
              offlineLeasesRef.current > 0 || frame.mode !== "realtime", timing.source);
            // T1831b: the Picture output's capture copies on exactly the renders the model input does.
            if (captured) armedRef.current.set(target.nodeId, timing.renderIndex);
            else armedRef.current.delete(target.nodeId);
            return captured;
          });
          unregisterRef.current.set(
            sourceId,
            () => { offGate(); offMedia(); },
          );
        }
      }

      /*
       * T1831b — the Picture output's gates (`inferencePictureDecisions`), kept in step with
       * the plan on their own: wiring Picture after Depth is already running adds three
       * passes but no new source.
       */
      const workerPictures = new Map(targets.flatMap((target) => {
        const passes = pictures.get(target.nodeId);
        return passes === undefined ? [] : [[target.nodeId, passes] as const];
      }));
      for (const [nodeId, gates] of [...pictureGatesRef.current]) {
        if (samePicturePasses(gates.passes, workerPictures.get(nodeId))) continue;
        gates.off();
        pictureGatesRef.current.delete(nodeId);
      }
      if (live !== null && live !== undefined) {
        for (const [nodeId, passes] of workerPictures) {
          if (pictureGatesRef.current.has(nodeId)) continue;
          const off = registerPictureGates(live, passes,
            inferencePictureDecisions(sources, nodeId, armedRef.current, publishedRef.current));
          pictureGatesRef.current.set(nodeId, { passes, off });
        }
      }

      const entries: InferenceEntry[] = targets.map((target) => ({
        nodeId: target.nodeId,
        inputResourceId: scratchResourceId(target.nodeId, target.kind.inputKey),
        sourceId: inferenceSourceIdFor(target.nodeId),
        fallback: target.kind.fallback(target.size, target.descriptor),
        // §T384's freshness policy, carried per node rather than assumed: how often this
        // one is allowed to start, and whether it stops after its first result. At no frame
        // here; the dispatch gate retunes both at each frame it decides (T1530b).
        minIntervalSeconds: target.settings.minIntervalSeconds,
        hold: target.settings.hold,
        ...(target.channel === undefined ? {} : { channel: target.channel }),
        // §V288: only a kind that HAS an answer supplies one. Spread rather than a `null`,
        // so "this node publishes no coverage" stays absence rather than a zero.
        ...(target.kind.coverage === undefined
          ? {}
          : { coverage: (bytes: Uint8Array) => target.kind.coverage!(bytes) }),
      }));
      sources.track(entries);

      // Reading the cache is free and opens no connection, so it is safe to do on every
      // compile. It is what turns "unknown" into a consent prompt or a ready node.
      for (const descriptor of new Set(noticed.map((target) => target.descriptor))) {
        void acquisition.refresh(descriptor);
      }
    },
    [acquisition, sources, trackNative],
  );

  const observe = useCallback(
    (frame: FrameEvaluationInput) => {
      frameRef.current = frame;
      native.observe(frame);
      refreshNative();
      const target = sink;
      if (target !== undefined) {
        for (const age of sources.resultAges(frame.frameIndex)) {
          target.publish(age.nodeId, { resultAgeFrames: age.ageFrames });
        }
      }
      // B156: what the RUN half is doing, from the seam that is the only thing that knows.
      // Recomputed every frame because it is three map lookups, but published to the node
      // ONLY on a transition — waiting → running happens once, and waiting → failed happens
      // once (T1487b: it used to be React state feeding the notice strip).
      const next: Record<string, RunHealth> = {};
      for (const candidate of targetsRef.current) {
        if (states[candidate.descriptor.id]?.kind !== "ready") continue;
        const reason = sources.lastFailure(candidate.nodeId);
        if (sources.ready(candidate.nodeId)) {
          const claimed = sources.lastCoverage(candidate.nodeId);
          const previous = healthRef.current[candidate.nodeId];
          const wasNothing = previous?.kind === "running" && previous.claimsNothing;
          next[candidate.nodeId] = { kind: "running", claimsNothing: claimsNothingAfter(wasNothing, claimed) };
        } else {
          next[candidate.nodeId] = reason === undefined ? { kind: "waiting" } : { kind: "failed", reason };
        }
      }
      if (!sameHealthMap(healthRef.current, next)) {
        // T1487b: the run state goes to the NODE, on the transition only. A node that left
        // the tracked set (or whose model stopped being ready) gets its note cleared.
        if (target !== undefined) {
          for (const nodeId of Object.keys(healthRef.current)) {
            if (!(nodeId in next)) target.publish(nodeId, { inferenceNote: null });
          }
          for (const candidate of targetsRef.current) {
            if (!(candidate.nodeId in next)) continue;
            if (sameHealth(healthRef.current[candidate.nodeId], next[candidate.nodeId])) continue;
            target.publish(candidate.nodeId, { inferenceNote: runNote(candidate, next[candidate.nodeId]) });
          }
        }
        healthRef.current = next;
      }

      // Only once the weights are actually held: `sample` would otherwise call `acquire`
      // through the runner on every frame and start a download nobody agreed to.
      const ready = targetsRef.current.some(
        (candidate) => states[candidate.descriptor.id]?.kind === "ready",
      );
      if (!ready) return;
      /*
       * Between frames, like analyze: `readBuffer` fails the frame guard from inside one.
       *
       * The ABSOLUTE clock (§T461/§T495), not the timeline one and never a wall reading
       * (§V44). Two reasons, and both bite: the timeline clock WRAPS, so a looping
       * document would report an inference rate that collapsed once a lap and a rate limit
       * that reset with it; and a wall reading would make every gate that touches
       * §T976's channels non-reproducible. `absTimeSecondsOf` falls back to `timeSeconds`
       * on a transport that publishes no absolute clock, so an unbounded timeline keeps
       * exactly the numbers it had.
       */
      queueMicrotask(() => {
        // A lease may begin after this observer queued. Its owner alone settles inputs.
        sources.samplePrepared(frame, offlineLeasesRef.current === 0);
      });
    },
    [sink, sources, states, native, refreshNative],
  );

  const settle = useCallback(
    async (frameIndex: number) => {
      // T1818b: a Core ML node waits for its frame too (it has entries only once ready).
      await native.settle(frameIndex);
      refreshNative();
      // Only once weights are held. Otherwise `settle` would call `acquire` through the
      // runner and a take would start a 94 MB download nobody agreed to (§V721), and
      // block on it — the worst possible moment to ask.
      const ready = targetsRef.current.some(
        (candidate) => states[candidate.descriptor.id]?.kind === "ready",
      );
      if (!ready) return;
      await sources.settlePrepared(frameIndex);
    },
    [sources, states, native, refreshNative],
  );

  const notices = useMemo(
    () => buildNotices(tracked, states, acquisition, helperPaired),
    [tracked, states, acquisition, helperPaired],
  );

  /**
   * MEMOISED, and it is load-bearing rather than tidy.
   *
   * The composition root puts this binding in the dependency array of the frame-loop
   * observer. A fresh object literal per render therefore gave `observeFrame` a new
   * identity every render, which re-armed the loop and disturbed the CLOCK — three
   * transport suites went red with nothing to do with depth, and the control at clean
   * HEAD passed. A hook whose consumer keys effects on it must return a stable value.
   */
  const resolver = useCallback<ChannelResolver>(
    (channel, context) => sources.resolver(channel, context) ?? native.resolver(channel, context),
    [sources, native],
  );

  return useMemo(
    () => ({ observe, track, settle, prepareForRender, notices, resolver, diagnostics: nativeDiagnostics }),
    [observe, track, settle, prepareForRender, notices, resolver, nativeDiagnostics],
  );
}

/**
 * §V469: not silent, not fatal. Availability is a DECISION and gets a button; staleness
 * changes every frame and lives on the telemetry channel instead.
 *
 * ## B156 — the notice was true and the owner still could not read the screen
 *
 * The owner reported E44 Sounding as "not really doing anything". The example opens on a
 * FLAT LATTICE by design when no model is held (§T385, §T759), so the correct no-model
 * path and a broken example look identical, and the only thing separating them was one
 * quiet `info` row offering a download. §T743 called that notice load-bearing for a
 * document whose star node is unavailable. This is that warning coming true.
 *
 * Three rules came out of it, and each is a rewrite rather than a restyle:
 *
 * 1. LEAD WITH THE PICTURE, NOT THE DOWNLOAD. "Depth needs Depth Anything V2" is a fact
 *    about a file. "This document is showing flat grey where the relief would be" is a
 *    fact about what is on screen — the same fact, aimed at what the owner is looking at.
 * 2. A DEGRADED DOCUMENT IS A `warn`, NOT AN `info`. It is not an optional extra; the
 *    picture is a placeholder until it is resolved.
 * 3. THE RUN HALF GETS ITS OWN ROWS. Acquisition only knows whether the bytes are on the
 *    machine. "Downloaded and computing its first result" and "downloaded and could not
 *    run" are different states from "not downloaded", they were both SILENT, and all
 *    three previously rendered the identical flat picture. Naming them is what makes
 *    §B156's two candidate diagnoses tellable apart from the app rather than by asking.
 *    (T1487b moved those rows onto the node itself — see `runNote` below. This function
 *    now says only what acquisition has to say.)
 *
 * What is deliberately NOT here: a row for a model that is running WELL. Its rate belongs
 * on the telemetry channel (the node info popup's "N frames behind"), because it changes
 * every frame and §V16 caps that at 10 Hz — and because a permanent row about a thing
 * that is working correctly is the noise §V537 warns about. A healthy running model is
 * therefore identified by the absence of a row plus a picture that moves — refined once,
 * for the node whose correct picture does NOT move; see the `claimsNothing` branch.
 *
 * ═══════════════════════════════════════════════════════════════════════════════════
 * §V852 — ONE SENTENCE. THAT IS THE WHOLE BUDGET.
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * The owner, on the banners these rules produced: "again we have this huge amount of text
 * and prose and blah blah blah for the banners… No one is gonna read half a fucking book
 * when they want to see what's going on. Make that a rule."
 *
 * Every sentence that was here had been added for a real reason and each defended itself
 * in isolation — B156 wanted the picture named, §T754 wanted the rate pointed at, §T965
 * wanted the reason promoted. The LENGTH was an emergent property nobody chose, which is
 * why reviewing it sentence by sentence asking "is this true?" never shrank it: they were
 * all true. The question is "does this belong in a BANNER?", and almost nothing does.
 *
 * So: a message is ONE short sentence, a `detail` is a fragment of data or absent, and
 * everything else moves to where it is asked for — the node info popup, a channel, the
 * parameter's own description. `copy-guard.test.ts` holds the ceiling so it cannot regrow
 * one well-argued clause at a time, which is exactly how it grew.
 */
export function buildNotices(
  targets: readonly DepthTarget[],
  states: Readonly<Record<string, AcquisitionState>>,
  acquisition: { acquire(d: ModelDescriptor): unknown; cancel(id: string): void },
  /** B232 — whether a local helper is paired, for the models only it can fetch. */
  helperPaired = false,
): readonly Notice[] {
  const notices: Notice[] = [];
  const seen = new Set<string>();

  // ACQUISITION is a fact about a MODEL, so one row however many nodes want it: two Depth
  // nodes must not ask twice for the same 94 MB. The RUN half below is a fact about a
  // NODE — one node's session can fail while another's runs — so it is a second pass with
  // no deduplication rather than a branch inside this one.
  for (const target of targets) {
    const { descriptor } = target;
    const { label } = target.kind;
    if (seen.has(descriptor.id)) continue;
    seen.add(descriptor.id);
    const state = states[descriptor.id] ?? { kind: "unknown" };

    if (state.kind === "absent" && descriptor.viaHelper === true && !helperPaired) {
      // B232: its host refuses browsers, so Download cannot work until a helper is paired.
      // The command is the detail — data, not a second sentence (§V852).
      notices.push({
        id: `model-consent-${descriptor.id}`,
        tone: "warn",
        message: `${label}'s ${descriptor.label} downloads only through the local helper.`,
        detail: MODEL_NEEDS_HELPER,
        actions: [
          { label: "Download", onSelect: () => void acquisition.acquire(descriptor), variant: "outline" },
        ],
      });
    } else if (state.kind === "absent") {
      notices.push({
        id: `model-consent-${descriptor.id}`,
        tone: "warn",
        message: `${label} has no model — showing ${target.kind.neutralPicture}.`,
        detail: `${descriptor.label}, ${formatBytes(descriptor.bytes)}, once per machine.`,
        actions: [
          { label: "Download", onSelect: () => void acquisition.acquire(descriptor), variant: "outline" },
        ],
      });
    } else if (state.kind === "downloading") {
      notices.push({
        id: `model-progress-${descriptor.id}`,
        tone: "info",
        message: `Downloading ${descriptor.label}…`,
        detail: progressText(state.received, state.total),
        // T1818b: the desktop service's download cannot be stopped from the page; no button
        // that does nothing.
        actions: isCoreMlDepthModel(descriptor.id) ? []
          : [{ label: "Cancel", onSelect: () => acquisition.cancel(descriptor.id), variant: "ghost" }],
      });
    } else if (state.kind === "failed" && state.reason === DEPTH_COREML_UNAVAILABLE) {
      // T1818b: not a failed download — this page is not the desktop app. Say where it runs;
      // "Try again" would only fail the same way.
      notices.push({
        id: `model-host-${descriptor.id}`,
        tone: "warn",
        message: `${label} runs ${descriptor.label.split(" · ").slice(0, 2).join(" · ")} only in the Loom desktop app — showing ${target.kind.neutralPicture}.`,
        detail: state.reason,
        actions: [],
      });
    } else if (state.kind === "failed") {
      notices.push({
        id: `model-failed-${descriptor.id}`,
        tone: "error",
        message: `${descriptor.label} could not be downloaded.`,
        detail: state.reason,
        actions: [
          { label: "Try again", onSelect: () => void acquisition.acquire(descriptor), variant: "outline" },
        ],
      });
    }
  }

  return notices;
}

/**
 * T1487b — THE RUN HALF, AS A LINE ON THE NODE.
 *
 * B156's three run states (computing the first result, could not run, ran and found
 * nothing — §V288) used to be rows in the app-wide notice strip. They are facts about ONE
 * node, and the found-nothing row follows the camera: a person stepping in and out of frame
 * mounted and unmounted the strip, which pushed the whole app layout down and back up. The
 * owner: "that should probably be rather a warning on the node but not in the global layout
 * of the app". So the sentences are unchanged and the surface is the node itself; the strip
 * keeps only ACQUISITION, which is a one-time decision with a button.
 *
 * `null` for a model that is running and claiming something — a healthy model still says
 * nothing (§V537).
 */
export function runNote(target: Pick<DepthTarget, "kind">, run: RunHealth | undefined): InferenceNote | null {
  const { label, neutralPicture } = target.kind;
  if (run?.kind === "waiting") {
    return { tone: "info", text: `${label} is computing its first result — showing ${neutralPicture}.` };
  }
  if (run?.kind === "failed") {
    // THE REASON IS THE HEADLINE (T965): the grey picture already says it did not run.
    return { tone: "error", text: `${label} could not run: ${run.reason}` };
  }
  if (run?.kind === "running" && run.claimsNothing) {
    return { tone: "info", text: `${label} ran and found nothing — check its input.` };
  }
  return null;
}
