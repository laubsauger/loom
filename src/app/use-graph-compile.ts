import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { compileGraphRetaining, compileLayerWarmPlan, createCompileMemo, flattenComponents, prepareFrameCompiler, rebaseOnValues, timelineStructureRequest } from "@compiler/index.ts";
import { humanizeDiagnostics } from "@domain/graph/index.ts";
import { classifyGraphChange, isValuesOnly } from "./classify-revision.ts";
import { PRESETS_NODE_TYPE } from "@domain/presets/bank.ts";
import { CUE_LIST_NODE_TYPE } from "@domain/presets/cue-list.ts";
import { lookStates } from "./look-states.ts";
import type {
  ActiveSink,
  CompileGraphResult,
  CompileMemo,
  CompileRequest,
  CompiledGraph,
  FlattenedGraph,
  FrameCompiler,
  ParameterResolution,
} from "@compiler/index.ts";
import { graphChannelResolver, hasAnimatedParameters, nodeHasAnimatedParameters } from "@domain/channels/graph-channels.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import { analyzeReadbacks, nodeCategories, telemetryPlan } from "@runtime/telemetry/index.ts";
import { structuralSettingsKey } from "@domain/project/settings-change.ts";
import {
  buildTimelineStructure,
  DOCUMENT_STRUCTURE,
  playheadFrame,
  timelineRate,
  type TimelineStructureState,
} from "@domain/presets/timeline-cues.ts";
import { buildMorphHolds, mergeStructureStates, type HoldClock, type MorphHolds } from "@domain/presets/morph-holds.ts";
import { projectFps } from "@domain/types/graph.ts";
import type { BackendCapabilities } from "@domain/types/backend.ts";
import type { PreviewSinkStore } from "./preview-sinks.ts";

/**
 * T2008b — what a bank's recall and a cue list's GO write about themselves that the compile
 * does not read: which preset or cue is current, which stands by (`compile-memo.ts`). Not a
 * bank's `morphs`: a fade's record is what the frames fold over, so it is the document's.
 */
const COMPILE_UNREAD_KEYS: Readonly<Record<string, readonly string[]>> = {
  [PRESETS_NODE_TYPE]: ["current"],
  [CUE_LIST_NODE_TYPE]: ["current", "standby"],
};

/** A stable no-op store so the hook's subscription arity never changes. */
const EMPTY_SINKS: ReadonlyArray<ActiveSink> = [];
const NO_STORE = { subscribe: () => () => {}, get: () => EMPTY_SINKS };

/** Shared empty default, so omitting the argument does not re-key the compile memo. */
const NO_CHANNELS: readonly ChannelResolver[] = [];
const NO_SESSION_DIAGNOSTICS: readonly RuntimeDiagnostic[] = [];
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { FlatGraph, GraphDocument, ProjectSettings } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { NodeRunStatus, NodeRuntimeStore } from "@editor/graph-canvas/index.ts";
import type { NodeRegistryView } from "@nodes/registry/registry.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { registerCompileCommand } from "./compile-command.ts";
import type { CompileResultView } from "./compile-command.ts";
import { revisionWatchFor } from "./revision-watch.ts";
import type { ValuesRevision } from "./revision-watch.ts";

/**
 * Compiles the document and routes the result to the two places that need it: the
 * problems tab (whole-graph diagnostics) and each node's badge (§V27).
 *
 * The compiler is pure, and it runs in full on every STRUCTURAL revision. (T1652b: not on a
 * values-only one — "cheap" stopped being true at 150 nodes and 1200 references, where the
 * full compile was 10.8 ms of every moved slider. Such a revision takes `valuesLane` below.)
 * Its diagnostics reach a
 * node through the runtime channel, NOT through the document — per-node status is
 * derived state and must not enter the store or re-render the tree (§V16). Each node
 * component subscribes to its own id, so a diagnostic on one node repaints one node.
 *
 * With no capability report there is no compile: the format rules are validated against
 * the device (§V51), and inventing a device to validate against is exactly what §V12
 * forbids. That state reports itself instead of guessing.
 */

export interface GraphCompileResult {
  readonly graph: GraphDocument;
  /**
   * The SAME document with every component instance inlined (T615, §V82, §V437).
   *
   * Published because the CPU surfaces that run per frame have to read it and must not
   * re-derive it: Analyze's tracked set, the value-history sampler, the media and audio
   * source sets. Every one of those used to read the raw document, so nothing inside a
   * component existed for them — the Analyze resource was ALLOCATED by the plan and the
   * CPU sampler simply never asked for it.
   *
   * The same object `runtime.flattened.current()` returns and the same one this compile
   * was built from, so a consumer cannot end up on a second flattening (§V109).
   */
  readonly flatGraph: FlatGraph;
  /**
   * The channel resolver this compile used — published so the INSPECTOR reads through it
   * too (B46, T374, §V61).
   *
   * §V61 says there is one parameter read path, and the inspector has always been on it.
   * What it did not have was this OPTION, so `resolveParameters` ran there with no
   * channel resolver at all and every `driven` parameter in the panel fell back to its
   * retained static and reported `parameter.driven`: "channel lfo1 is not attached", on a
   * project whose LFO was visibly animating the same parameter a few pixels away. That is
   * B8 with the sides swapped — the inspector showing the fallback while the GPU shows the
   * reference — and the fix B8 recorded is that the two must not be two resolvers.
   *
   * So it is the same object, not an equivalent one. Handing the panel its own merge of
   * the same inputs would be a second resolver that agrees today by inspection.
   *
   * Frameless on the inspector's side: `useValueGraph`'s resolver answers a no-frame read
   * from a THROWAWAY zero-frame session keyed on the document revision, so rendering a
   * panel cannot advance a stateful stage (a Lag must not move because someone opened the
   * inspector). Stable identity, so it does not re-key anything downstream.
   */
  readonly channels: ChannelResolver;
  /** Null while the capability report is missing — see §V12 note above. */
  readonly compiled: CompiledGraph | null;
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly errorCount: number;
  /**
   * Re-resolves this graph AT a frame, for the per-frame values-only push (T259, §V163).
   *
   * NULL when nothing in the document animates — no expression, no driven slot, no bind.
   * That is the gate, and it is why a static project pays literally nothing per frame:
   * the frame loop has no function to call, not a function that returns early.
   *
   * The plan that comes back is the same plan structurally; only its pass uniform VALUES
   * move. The caller pushes those with `updateUniforms` (§V5) — see
   * `animate-parameters.ts`. It never reaches `backend.compile`.
   *
   * T1182: where the compiler can prove that claim from the definitions it is the base
   * plan with only the animating nodes' passes re-emitted (`prepareFrameCompiler`);
   * where it cannot — a structural parameter animates, or a definition's structure moved
   * at this frame — it is the full compile at the frame, exactly as it always was.
   */
  readonly animate: ((frame: FrameEvaluationInput) => CompiledGraph | null) | null;
  /**
   * True when this revision changed VALUES ONLY, so the backend may be handed new
   * uniforms instead of a new plan (T308, §V5).
   *
   * Deliberately a separate channel rather than a suppressed `compiled`: the fresh plan
   * still reaches the telemetry hub, the per-node status badges (§V27), the
   * `project.compile` cache and the preview request builder exactly as before. Only the
   * BACKEND behaves differently, which keeps the blast radius of this optimisation to the
   * one seam it is about.
   *
   * False whenever there is any doubt — see `classify-revision.ts`. And it is a
   * suggestion, not an instruction: the consumer verifies it against the real plans
   * before acting on it.
   */
  readonly valuesOnly: boolean;
  /**
   * True when temporal history can no longer be reused (§V22) — this revision must land
   * on cleared feedback pairs and rings (T519, B106).
   *
   * `RecompileDecision.resetFeedback` has been computed since T31 and read by NOTHING:
   * `grep` finds it produced at eight sites in `recompile.ts` and consumed at zero. So
   * "a resolution change resets feedback" was a documented property of a value nobody
   * looked at. This is the wire, and the case that forced it is the one where being
   * wrong is visible: `backend.compile` carries resources over BY RESOURCE ID and a
   * carried ping-pong keeps its CONTENTS (§V62b, T143) — correct within one document,
   * cross-document contamination the moment two projects share a node name.
   *
   * Acted on AFTER the new plan is installed, never before: `resetTemporalHistory`
   * clears the ACTIVE program's rings, and the active program is still the previous
   * document's until `backend.compile` resolves (`use-frame-loop.ts`).
   */
  readonly resetFeedback: boolean;
  /** T552: a different document is open — zero point storage and land on frame 0. */
  readonly documentBoundary: boolean;
  /**
   * §T1507b — the plan this revision would have with every bypassed Layer on, compiled
   * only when asked (`compileLayerWarmPlan`). The frame loop asks once this revision's plan
   * is installed, off the frame, and hands it to `backend.warmPasses`, so switching a layer
   * on later builds nothing. Present on a structural compile only; null from it means
   * there is nothing to build ahead.
   */
  readonly warmPlan?: ((loop?: WarmLoop | null) => CompiledGraph | null) | undefined;
  /**
   * T2007b — every state this document's banks can switch to (`look-states.ts`), compiled one
   * at a time as the iterator is asked, through the compile memo, so the switch to any of them
   * later finds its plan (T2008b) and the backend, given these plans (`primePasses`), has built
   * their passes. Present only when this revision is a document the memo did not know (a load,
   * an edit) and its banks switch something: a switch to a known state leaves a warm-up that is
   * running alone. Null from the iterator: a state that does not compile.
   */
  readonly warmLooks?: (() => AsyncIterator<CompiledGraph | null>) | undefined;
  /**
   * §T1537b — the timeline's structure, for the frame loop: null when no following cue list
   * cuts a structural setting, and then `compiled` is the document's plan as it always was.
   * Otherwise `compiled` is the plan of ONE SEGMENT — the document with the timeline's
   * structural overrides at the playhead the frame loop last asked for — and this says which.
   */
  readonly timeline?: TimelineStructureLink | null | undefined;
  /**
   * T1652b — where a VALUES-ONLY revision's plan arrives, without a render.
   *
   * `graph`, `flatGraph`, `compiled` and `animate` above are the document and plan AS OF
   * THIS HOOK'S LAST RENDER, and the hook does not render for a revision that only moved
   * values: their VALUES may be older than the store's. What reaches the device is not —
   * the lane hands each such revision's plan and `animate` to whoever attached here (the
   * frame loop), and a surface that shows a value reads the store (`useLiveGraph`).
   * The same object for the life of the hook.
   */
  readonly values?: ValuesHandoff | undefined;
  /**
   * T1652b — the revision `diagnostics` ANSWERS FOR, read when it is asked.
   *
   * `graph.revision` is the revision this hook last RENDERED for. A values-only revision
   * after it was compiled on the lane, which refuses a revision whose diagnostics would
   * differ — so the list above is that later revision's list too, and a reader asking
   * "did you look at my edit" (§V338, the agent's `get_diagnostics`) must be told the later
   * number, not the one of the last render.
   */
  readonly answersFor?: (() => number) | undefined;
}

/** One values-only revision, compiled: its plan and the `animate` bound to it. */
export interface ValuesPlan {
  readonly compiled: CompiledGraph;
  readonly animate: ((frame: FrameEvaluationInput) => CompiledGraph | null) | null;
}

export interface ValuesHandoff {
  /** `sink` answers whether the backend took the plan as a uniform write; false sends the revision down the structural road. */
  attach(sink: (plan: ValuesPlan) => boolean): () => void;
}

/**
 * §T1544b — the range playback is LOOPING, in frames, handed to `warmPlan` by the frame loop
 * (null or absent: not looping). The lap renders frame `end` and wraps to `start`, so a
 * crossing past `end` is never met and the segment at `start` is what comes next.
 */
export interface WarmLoop {
  readonly start: number;
  readonly end: number;
}

/**
 * The frame reading a structure is decided on: its playhead, at its rate, and (T1885b) its
 * place on the absolute clock, which is what a fading recall's hold is judged on. A frame
 * with no epoch (an export's, a seek's) holds nothing.
 */
export type StructureFrame = Pick<FrameEvaluationInput, "timeSeconds" | "fps" | "subframes" | "absTimeSeconds" | "absEpoch">;

const holdClockOf = (frame: StructureFrame): HoldClock => ({ epoch: frame.absEpoch, absTimeSeconds: frame.absTimeSeconds });

/**
 * T1885b — the structure at a frame: the timeline's segment with the holds of running
 * recalls laid over it. One object per key, so the segment request cache and the memos
 * keyed on the state see the same structure as the same thing.
 */
interface ComposedStructure {
  readonly timeline: ReturnType<typeof buildTimelineStructure>;
  readonly holds: MorphHolds | null;
  at(frame: StructureFrame): TimelineStructureState;
  /** The timeline's own state with the holds at `clock`: for a reading that has no frame. */
  over(timeline: TimelineStructureState, clock: HoldClock | null): TimelineStructureState;
}

function composeStructure(timeline: ReturnType<typeof buildTimelineStructure>, holds: MorphHolds | null): ComposedStructure {
  const merged = new Map<string, TimelineStructureState>();
  const over = (state: TimelineStructureState, clock: HoldClock | null): TimelineStructureState => {
    if (holds === null) return state;
    const both = mergeStructureStates(state, holds.at(clock));
    const kept = merged.get(both.key);
    if (kept !== undefined) return kept;
    merged.set(both.key, both);
    return both;
  };
  return {
    timeline,
    holds,
    at: (frame) => over(timeline === null ? DOCUMENT_STRUCTURE : timeline.at(frame), holdClockOf(frame)),
    over,
  };
}

/**
 * §T1537b — what the frame loop needs to switch structure at the cue frames: which segment
 * a frame is in, which segment `compiled` is, and a way to ask for another. Asking re-keys
 * this hook ONLY when the segment changes, so playback re-renders nothing between crossings.
 */
export interface TimelineStructureLink {
  /** The segment `compiled` was built for (`""`: the document's own structure). */
  readonly compiledKey: string;
  /** The segment a frame's playhead is in. */
  keyAt(frame: StructureFrame): string;
  /** Compile the segment `frame` is in — a no-op while it is the one already asked for. */
  request(frame: StructureFrame): void;
}

/**
 * §T1537b: the playhead the frame loop last asked a structure for. Notifies only when the
 * SEGMENT changes, so the hook is not re-rendered per frame (§V16).
 */
interface SegmentStore {
  get(): StructureFrame | null;
  set(frame: StructureFrame, changed: boolean): void;
  subscribe(onChange: () => void): () => void;
}

function createSegmentStore(): SegmentStore {
  let current: StructureFrame | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(frame, changed) {
      current = frame;
      if (changed) for (const listener of [...listeners]) listener();
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
}

/**
 * Every visible texture-producing node previews by default (§V28b) — TD parity: a
 * disconnected node shows its output rather than a blank box until it is wired to an
 * Output. VISIBILITY is what makes a node a preview sink; the DEFAULT is on, so this
 * asks only whether someone has switched a node's preview off (T353, §V297).
 *
 * "Visible" at this layer means "exists in the graph with a texture output" — the
 * compiler has no notion of scroll position, and recompiling on every pan would defeat
 * §V16. On-screen visibility is a presentation-layer concern: §V28's scheduler (already
 * built) suspends offscreen/collapsed previews cheaply, per frame, without touching the
 * compiled plan (§V28c) — that is what makes this affordable for a 200-node graph.
 *
 * §V28a: this list is AUTHORITATIVE and passed on every compile, never partial.
 */
function visiblePreviewSinks(graph: GraphDocument, registry: NodeRegistryView): ActiveSink[] {
  const sinks: ActiveSink[] = [];
  for (const [nodeId, node] of Object.entries(graph.nodes)) {
    const definition = registry.get(node.type);
    if (definition === undefined) continue;
    const texturePort = definition.outputs.find((port) => port.type.kind === "texture2d");
    if (texturePort === undefined) continue;
    // OFF means off everywhere, including on the path that has no scheduler to ask
    // (§V297): a node nobody is previewing must not be materialized for one.
    if (node.ui?.preview === false) continue;
    sinks.push({ nodeId, portId: texturePort.id, kind: "preview" });
  }
  return sinks;
}

/**
 * §V12: with no capability report there is nothing to validate formats against, and
 * inventing a device is exactly what that invariant forbids. A caller is told that,
 * rather than handed an empty plan that reads as "your graph compiles to nothing".
 */
const NO_DEVICE_DIAGNOSTIC: RuntimeDiagnostic = {
  severity: "error",
  code: "compile.noDevice",
  message: "No GPU capability report, so nothing was compiled.",
  suggestion:
    "Compilation validates resolutions and formats against the live device. Open this where WebGPU is available.",
};

function statusFor(errors: number, warnings: number, compiled: boolean): NodeRunStatus {
  if (errors > 0) return "error";
  if (warnings > 0) return "warning";
  return compiled ? "valid" : "idle";
}

/**
 * THE compile request, built in one place for the structural compile, the per-frame
 * fallback and the per-frame values-only compiler (T1182). One builder rather than three
 * literals: the values-only path splices over its own base and is accepted by the frame
 * loop only while that base's `signature` equals the structural plan's, so the two must
 * compile the SAME sink set — B95's lesson, held by construction rather than by copy.
 */
function compileRequest(
  graph: GraphDocument,
  flattened: FlattenedGraph,
  runtime: AppRuntime,
  settings: ProjectSettings,
  capabilities: BackendCapabilities,
  resolution: ParameterResolution,
  previewSinks?: ReadonlyArray<ActiveSink>,
): CompileRequest {
  return {
    graph,
    settings,
    registry: runtime.registry,
    capabilities,
    /**
     * B29 — the component catalogue, which this call did not pass for the whole life of
     * the feature.
     *
     * `compileGraph` flattens ONLY when this field is supplied (§V82), and nothing in
     * `src/` supplied it. So every component instance fell through to the manifest's
     * `component.notFlattened` tripwire and contributed no passes: the starter set
     * (Bloom, FeedbackEcho, Kaleidoscope, DisplacementStack, MediaGrade) was visible in
     * the library, instantiable from it, and produced a graph that did not compile.
     * Measured on a Bloom instance wired between a Solid and an Output — before:
     * `error:component.notFlattened`, 2 passes; after: no errors, 7.
     *
     * `registry` is the component-AWARE node view, so an instance already typed and
     * connected correctly (§V13) — which is exactly why this was invisible until
     * someone tried to render one.
     */
    components: runtime.components.view(),
    /**
     * T615 — the flattening the app ALREADY holds, rather than a fresh one per call.
     *
     * `compileGraph` used to redo it inside every call, including the per-frame
     * values-only compile (§V163). Measured on ten instances of a component holding an
     * LFO, a Lag and a Math: `flattenComponents` alone is 5.1× the value graph it feeds
     * (§V529), and per-frame flattening made the CORRECT version 1.4× slower than the
     * broken one. Passing the memo makes it 1.8× faster than the broken one instead.
     *
     * It is also what keeps the CPU layer and the plan on ONE flattening: the value
     * graph, the pulse watcher and the Analyze sampler read this same object.
     */
    flattened,
    // T252 (§V158, B18): the scheduler's KEPT set when a store is wired — the
    // partition that stops every off-screen node rendering every frame. The old
    // every-texture-node fallback stands only where no scheduler exists (tests,
    // project.compile): over-rendering is safe there; under-rendering never is.
    sinks: previewSinks ?? visiblePreviewSinks(graph, runtime.registry),
    resolution,
  };
}

/**
 * The full compile, RETAINING what the per-frame path needs (T1254): the structural
 * memo's result is the base the frame compiler splices over, so one revision costs one
 * full compile — not the memo's and then the frame compiler's own on the next frame.
 */
function compileSafely(
  request: CompileRequest,
  /** T2008b: the document's compile memo, for a request of the document's own structure. */
  memo?: CompileMemo,
): { result: CompileGraphResult | null; compiled: CompiledGraph | null; diagnostics: RuntimeDiagnostic[]; reused?: boolean } {
  try {
    const answer = memo === undefined ? { result: compileGraphRetaining(request), reused: false } : memo.compile(request);
    const result = answer.result;
    return { result, compiled: result.compiled, diagnostics: [...result.compiled.diagnostics], reused: answer.reused };
  } catch (error) {
    // A compiler crash is a bug, but it is not a reason to unmount the editor: report
    // it where every other problem is reported and keep the document editable.
    return {
      result: null,
      compiled: null,
      diagnostics: [
        {
          severity: "error",
          code: "compiler.crashed",
          message: `The compiler threw: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

/** The structural compile a frame compiler splices over, with the request it was compiled for. */
interface CompileBase {
  readonly request: CompileRequest;
  readonly result: CompileGraphResult;
}

/**
 * `GraphCompileResult.animate` for ONE request: null when nothing in its document animates.
 *
 * A function rather than the body of a memo since T1652b: a values-only revision is
 * compiled on the lane, outside a render, and the frames after it need an `animate` bound
 * to THAT revision's request exactly as a rendered one is. One factory, so the two cannot
 * come to mean different things.
 */
function frameAnimator(input: {
  readonly request: CompileRequest;
  readonly flattened: FlattenedGraph;
  readonly channels: ChannelResolver;
  readonly runtime: AppRuntime;
  /** The newest structural or rebased compile; used only when it is for `request` itself. */
  readonly base: { readonly current: CompileBase | null };
}): ((frame: FrameEvaluationInput) => CompiledGraph | null) | null {
  const { request, flattened, channels, runtime } = input;
  const flatGraph = flattened.graph;
  // T615: the gate reads the FLAT document. This is the largest half of the defect and
  // the least obvious: with a document whose only animation lives inside a component,
  // `hasAnimatedParameters(raw)` answered FALSE, so `animate` was null, so there was no
  // per-frame compile at all — which killed the component's internal EXPRESSIONS too,
  // even though flattening preserves those perfectly. Nothing was broken about the
  // expression; nothing was ever asked to evaluate it.
  // §T1732b: a look moves without a revision, so a document with one is re-resolved at every frame.
  const looking = request.sinks?.some((sink) => sink.kind === "look") === true;
  if (!looking && !hasAnimatedParameters(flatGraph)) return null;
  /**
   * T1497b — A FADE ENDS, AND THEN THE DOCUMENT IS STILL AGAIN (the design doc §5.3).
   *
   * A morph record stays in its bank until the next recall tidies it, so "does this
   * revision hold a record" would keep an otherwise still document re-resolving every
   * frame for the rest of the session. When the records are the ONLY thing that
   * animates, each frame is first asked whether any of them is still fading — and one
   * frame more is compiled after the last, because that is the frame that pushes the
   * END value: the fold never reaches p = 1 on a frame it still calls "running", so
   * stopping with it would leave the GPU one step short of the destination.
   */
  const morphs = flattened.morphs;
  const morphsOnly = !looking && !Object.values(flatGraph.nodes).some(nodeHasAnimatedParameters);
  let landingOwed = false;
  /**
   * T1182 — the per-frame compile is VALUES-ONLY wherever the compiler can prove it.
   *
   * `prepareFrameCompiler` compiles once in full and, when no animated parameter is
   * structural (derived from the definitions: `compileTime`, resolution-policy
   * inputs), re-runs only the animating nodes per frame and splices their passes over
   * that base. Every frame is still verified against the base's structure keys
   * (§V936): a frame it cannot prove returns null and the full compile below is the
   * safety net (§T1176) — the same call as before, unchanged.
   *
   * Built LAZILY, on the first frame that asks, and never more than once per animator:
   * a document that never reaches a frame pays nothing, and a knob drag whose
   * revisions outrun the display rate prepares one compiler per FRAME, not one per
   * revision — the one that was superseded before any frame asked builds nothing.
   * Bound to exactly this request, so a new flat-graph revision (§V935) is a new
   * compiler: the base it splices over IS the plan the structural compile (or, T1652b,
   * the values lane) produced for this same `request` (T1254 — handed over through
   * `base`, so the revision is compiled once, not once per path), which is what
   * `isUniformOnlyChange` in `animate-parameters.ts` checks against — B95's sink-set
   * rule, made by construction through one `compileRequest`.
   *
   * The compiler's `reason` — why frames compile in full, naming node and key — goes
   * to the telemetry hub for the performance pane (T1254), when the compiler is
   * prepared and again when a frame degrades it (§V936).
   */
  let frameCompiler: FrameCompiler | null | undefined;
  const prepare = (): FrameCompiler | null => {
    try {
      const shared = input.base.current;
      return prepareFrameCompiler(request, shared !== null && shared.request === request ? shared.result : undefined);
    } catch {
      // A compiler crash is reported by the full compile's own path below, once per
      // frame as before — not swallowed here, and not thrown into the frame loop.
      return null;
    }
  };
  return (frame: FrameEvaluationInput): CompiledGraph | null => {
    if (morphsOnly) {
      const fading = morphs.activeAt(frame);
      if (!fading && !landingOwed) return null;
      landingOwed = fading;
    }
    if (frameCompiler === undefined) {
      frameCompiler = prepare();
      runtime.telemetry.setFrameCompileReason(frameCompiler?.reason ?? null);
    }
    if (frameCompiler !== null) {
      try {
        const spliced = frameCompiler.compileFrame({ frame, channels });
        if (spliced !== null) return spliced;
        runtime.telemetry.setFrameCompileReason(frameCompiler.reason);
      } catch {
        // The fast path may be wrong as long as it detects that it is and pays the
        // full price (§V936) — a throw is detection; the full compile reports it.
        frameCompiler = null;
      }
    }
    return compileSafely({ ...request, resolution: { frame, channels } }).compiled;
  };
}

/** Publishes per-node diagnostic counts onto the runtime channel (§V16, §V27). */
function publishNodeStatus(
  store: NodeRuntimeStore,
  graph: GraphDocument,
  diagnostics: readonly RuntimeDiagnostic[],
  compiled: boolean,
  previous: Set<NodeId>,
): Set<NodeId> {
  const byNode = new Map<NodeId, { errors: number; warnings: number; message: string | null }>();
  for (const nodeId of Object.keys(graph.nodes)) {
    byNode.set(nodeId, { errors: 0, warnings: 0, message: null });
  }
  for (const diagnostic of diagnostics) {
    const nodeId = diagnostic.nodeId;
    if (nodeId === undefined) continue;
    const entry = byNode.get(nodeId);
    if (entry === undefined) continue;
    if (diagnostic.severity === "error") entry.errors += 1;
    else if (diagnostic.severity === "warning") entry.warnings += 1;
    else continue;
    // Highest severity wins the one line the node badge can show. (Already label-
    // resolved: the T599 boundary rewrote the whole array before it reached here.)
    if (entry.message === null || diagnostic.severity === "error") entry.message = diagnostic.message;
  }

  for (const [nodeId, entry] of byNode) {
    store.publish(nodeId, {
      status: statusFor(entry.errors, entry.warnings, compiled),
      errorCount: entry.errors,
      warningCount: entry.warnings,
      message: entry.message,
    });
  }
  for (const nodeId of previous) {
    if (!byNode.has(nodeId)) store.clear(nodeId);
  }
  return new Set(byNode.keys());
}

/**
 * §V210(c) — a component-catalogue edit is a structural trigger with NO document edit.
 *
 * Editing a component's internal graph changes what flattening produces for every host
 * that instantiates it, while the host document is untouched: same nodes, same edges,
 * same revision. A gate keyed on the document (T308) would classify that as "nothing
 * changed" and keep serving a plan built from the old internals — and it would do it
 * silently, because the host looks exactly the same before and after.
 *
 * This was harmless in the only sense that matters least: it was harmless while components
 * never reached the compiler at all (B29). Fixing that is what makes this necessary, so
 * the two halves land together.
 *
 * The registry notifies but keeps no revision of its own, so one is counted here. A
 * counter rather than `all()`: `useSyncExternalStore` demands a snapshot that is stable
 * when nothing has changed, and `all()` builds a fresh array on every call — which would
 * spin the render loop rather than fix anything.
 */
function useCatalogueRevision(components: AppRuntime["components"]): number {
  const revision = useRef(0);
  const subscribe = useCallback(
    (onChange: () => void) =>
      components.subscribe(() => {
        revision.current += 1;
        onChange();
      }),
    [components],
  );
  const snapshot = useCallback(() => revision.current, []);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useGraphCompile(
  runtime: AppRuntime,
  capabilities: BackendCapabilities | null,
  previewSinks?: PreviewSinkStore,
  /**
   * Channel resolvers consulted BEFORE the graph one, in order (T305, §V144).
   *
   * Analyze publishes its node's name as a channel from a readback, and the graph resolver
   * publishes value-source nodes from their parameters. They share one namespace (§V129:
   * names are identifiers), so the merge order is the contract: an Analyze named `meter1`
   * wins over anything else called `meter1`, because a readback is a measurement of the
   * running program and the other is a computation about it.
   *
   * Each must keep a stable identity — they key the compile memo.
   */
  extraChannels: readonly ChannelResolver[] = NO_CHANNELS,
  /**
   * T1067 — SESSION diagnostics with a nodeId (a Person Mask with no helper, a laser
   * refusal), folded into the per-node badge counts beside the compiler's own. Without
   * this a node could be producing NOTHING for a session-level reason while its badge
   * read clean — the owner met exactly that: a silently black mask whose only warning
   * sat in the problems pane. Re-published whenever the array's identity changes.
   */
  sessionDiagnostics: readonly RuntimeDiagnostic[] = NO_SESSION_DIAGNOSTICS,
  settings: ProjectSettings = runtime.settings,
): GraphCompileResult {
  /**
   * T1652b — THE DOCUMENT THIS HOOK RENDERS FROM: notified for STRUCTURE only.
   *
   * It was `store.subscribe`, so every revision re-rendered `App` — and a moved slider is a
   * revision. A values-only one (`classifyRevision`) is now taken by `valuesLane` below
   * without a render, so the subscription that re-renders the root is the watch's
   * structural one. The SNAPSHOT is still the store's own document: when the root renders
   * for any other reason (a selection, a sink set, a settings edit) it compiles what the
   * store holds, never a document a value has since moved on from.
   */
  const watch = useMemo(() => revisionWatchFor(runtime.bus.store, runtime.registry), [runtime.bus.store, runtime.registry]);
  const graph = useSyncExternalStore<GraphDocument>(
    watch.subscribeStructure,
    runtime.bus.store.getGraph,
    runtime.bus.store.getGraph,
  );
  // T252 (§V158): the scheduler's kept set gates PREVIEW-ONLY materialization. The
  // store notifies only on genuine change, so pans and idle ticks recompile nothing.
  const scheduledPreviews = useSyncExternalStore(
    previewSinks?.subscribe ?? NO_STORE.subscribe,
    previewSinks?.get ?? NO_STORE.get,
    previewSinks?.get ?? NO_STORE.get,
  );
  const catalogueRevision = useCatalogueRevision(runtime.components);

  /**
   * T2008b — THE DOCUMENT'S COMPILE MEMO (`compile-memo.ts`): a look switch recalls a state
   * the session has compiled before, and it is handed that compile instead of making it
   * again (11-14 ms of every switch on the pom-pom show). One per document and catalogue: a
   * runtime is one document (T519), and a catalogue edit changes what every instance
   * flattens to. Holds one compile per state the warm-up enumerates, plus the one on screen.
   */
  const memoCapacity = useRef(1);
  const memo = useMemo(
    () => createCompileMemo({ capacity: () => memoCapacity.current, unread: COMPILE_UNREAD_KEYS }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the catalogue's revision is the key; the memo reads no other input.
    [runtime, catalogueRevision],
  );

  /**
   * THE flattening, for this document revision and this catalogue revision (T615).
   *
   * Memoized in the composition root (`flattened-graph.ts`), read here. Both keys are
   * already subscribed above — the document through the store, the catalogue through
   * `useCatalogueRevision` — so this memo re-runs exactly when the flattening can have
   * changed, and `runtime.flattened.current()` is a map lookup the rest of the time.
   */
  const flattened = useMemo(
    () => runtime.flattened.current(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the two keys ARE graph and catalogueRevision.
    [runtime, graph, catalogueRevision],
  );
  const flatGraph = flattened.graph;

  /**
   * §T1537b — THE TIMELINE'S STRUCTURE, per revision, and the SEGMENT this render compiles.
   *
   * The frame loop asks for a playhead's segment (`TimelineStructureLink.request`) ahead of
   * the frame that reaches a structural cue; the store notifies only when the segment
   * changes, so between crossings nothing here re-renders. With no frame asked yet the
   * segment is frame 0's, where the transport starts.
   */
  const segmentStore = useMemo(createSegmentStore, []);
  const askedFrame = useSyncExternalStore(segmentStore.subscribe, segmentStore.get, segmentStore.get);
  const structure = useMemo(
    // T1541b: with the catalogue, as the morph index the flattening builds has it.
    () => buildTimelineStructure({ document: graph, registry: runtime.registry, components: runtime.components, flattened }),
    [graph, flattened, runtime],
  );
  /**
   * T1885b: the holds this revision's morph records can ask for (null: none can), and the
   * timeline's structure with them laid over it. Before the frame loop has asked for a frame
   * the hold is read on the bus's frame clock, the last frame rendered, which is the clock
   * the recall stamped its record with.
   */
  const holds = useMemo(() => buildMorphHolds(graph), [graph]);
  const composed = useMemo(() => composeStructure(structure, holds), [structure, holds]);
  const segment: TimelineStructureState =
    askedFrame !== null
      ? composed.at(askedFrame)
      : composed.over(
          structure === null ? DOCUMENT_STRUCTURE : structure.atFrame(0, projectFps(settings)),
          holds === null ? null : (runtime.bus.frameClock() ?? null),
        );
  const structureRef = useRef(structure);
  structureRef.current = structure;
  const composedRef = useRef(composed);
  composedRef.current = composed;
  /** T1885b: whether the plan on hand holds a node on for a fade; then a values-only revision is not enough. */
  const holdingRef = useRef(false);
  holdingRef.current = segment.key.includes("hold:");
  /** §T1544b: the document `structureRef` was built from, so `project.compile` can reuse it. */
  const structureGraphRef = useRef(graph);
  structureGraphRef.current = graph;
  /**
   * One request per (base request, segment), so the structural memo, the frame compiler and
   * a precompile made by the warm-up all hold THE SAME object for a segment — the identity
   * `prepareFrameCompiler` proves its base by (T1254) — and a precompiled segment's result
   * is the one the crossing installs.
   */
  const segmentCache = useRef<{
    base: CompileRequest | null;
    requests: Map<string, CompileRequest>;
    results: Map<string, CompileGraphResult>;
  }>({ base: null, requests: new Map(), results: new Map() });
  const segmentRequestFor = (base: CompileRequest, state: TimelineStructureState): CompileRequest => {
    if (state.key === "") return base;
    const cache = segmentCache.current;
    if (cache.base !== base) segmentCache.current = { base, requests: new Map(), results: new Map() };
    const requests = segmentCache.current.requests;
    let held = requests.get(state.key);
    if (held === undefined) {
      held = timelineStructureRequest(base, state);
      requests.set(state.key, held);
    }
    return held;
  };

  // Cache for `project.compile`, keyed by the revision it was produced from. Only a
  // compile that actually ran is cached: "no device report" must stay a live answer, not
  // a remembered empty one.
  /* T764 (§B140): keyed by DOCUMENT and revision — every shipped example is revision 1,
     so a revision-only key was structurally blind across any pair of loads and
     `project.compile` could answer with the previous document's plan (the owner's
     stale-listings symptom from a third seam). Same correction as T726's pin. */
  /* §T1544b: and by the timeline SEGMENT the view was compiled in — a structural cue reached
     by the playhead changes the plan with no revision, so `project.compile` past a crossing
     must not answer with the segment before it. */
  const cacheRef = useRef<{ documentIdentity: string; revision: number; segment: string; view: CompileResultView } | null>(null);

  /**
   * The channel resolver, for BOTH compiles (T238, T259).
   *
   * The structural compile gets it too, with no frame — so a driven parameter resolves at
   * its zero-frame value rather than reporting "channel lfo1 is not attached". It IS
   * attached; only the moment differs. Without this the problems tab tells the user their
   * LFO is unwired on every compile of a graph that animates perfectly well, which is the
   * kind of false alarm that teaches people to ignore the panel.
   */
  const channels = useMemo(() => {
    // T615: the FLAT document. T238's single-channel shorthand is the backstop behind the
    // value graph, and a backstop that cannot see inside a component is not one.
    // T1524b: with the morph index of the same flattening, so a source parameter a bank is
    // fading publishes the fading value here too, not its destination.
    /*
     * T1652b: ONE resolver for the life of the runtime, reading the flattening the store is
     * on when it is ASKED. It used to be rebuilt per revision over that revision's flat
     * graph, which made it one more thing a moved slider replaced — and a values-only
     * revision is compiled on the lane with THIS reader, so it must be the same object the
     * base was compiled with (`rebaseOnValues` refuses a base read through another one).
     * The value graph beside it has always read the live flattening (`use-value-graph.ts`);
     * the shorthand now does too, rebuilt only when the flattening is another object.
     */
    let shorthand: { flattened: FlattenedGraph; resolver: ChannelResolver } | null = null;
    const graphChannels: ChannelResolver = (channel, context) => {
      const live = runtime.flattened.current();
      if (shorthand === null || shorthand.flattened !== live) {
        shorthand = { flattened: live, resolver: graphChannelResolver(live.graph, runtime.registry, live.morphs) };
      }
      return shorthand.resolver(channel, context);
    };
    if (extraChannels.length === 0) return graphChannels;
    const merged: ChannelResolver = (channel, context) => {
      for (const resolver of extraChannels) {
        const value = resolver(channel, context);
        // FIRST NON-UNDEFINED WINS. `undefined` means "not mine", which is different from
        // a channel that exists and is momentarily 0 — collapsing the two would let a
        // silent Analyze fall through to a same-named LFO and animate from the wrong source.
        if (value !== undefined) return value;
      }
      return graphChannels(channel, context);
    };
    return merged;
  }, [extraChannels, runtime]);

  /**
   * The SAME object, published to the bus (T593, B121, §V61).
   *
   * `project.validate` lives in the domain, on the bus, with no handle into this tree. It
   * therefore had no resolver and reported EVERY driven parameter in EVERY document as
   * "not attached" — while this very memo was resolving the same channel for the plan a
   * few lines below. Third instance of B8's class; the second was the inspector, which is
   * why `channels` is published on the result at all (see the docblock above).
   *
   * The publication lives HERE rather than in `app.tsx` on purpose. This is where the one
   * resolver is built, so a future consumer cannot end up reading a different one because
   * the composition root forgot a wire — the property §V437 asks for, held at the source
   * instead of checked off site by site.
   *
   * A REF, read at invocation. This memo is re-keyed per document revision, so an effect
   * that captured today's object would hand tomorrow's command a resolver built from an
   * older graph. Last mount wins, as with `attachStateSources` — the bus has no
   * unregister and React mounts more than once.
   */
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  useEffect(() => {
    runtime.bus.attachChannelResolver(() => channelsRef.current);
  }, [runtime]);

  /**
   * The flattening, published to the bus for the same reason and by the same route (T615).
   *
   * `parameter.pulse` resolves a node out of `context.graph` — the raw document — so a
   * pulse on a node INSIDE a component instance ("no node c1/reset") was unaddressable
   * once the pulse watcher started seeing it. The bus is in the domain and has no handle
   * into this tree, so the flattening reaches it the way the resolver already does: a
   * read function attached from the one place that owns it. Read the canonical CURRENT
   * document, not this hook's last React render: a command may follow another write before
   * React flushes, and the values lane can advance the document without rendering at all.
   * Timeline segment overrides still belong to the compile, not this authored-data reader.
   */
  useEffect(() => {
    runtime.bus.attachFlattenedGraph(() => runtime.flattened.current());
  }, [runtime]);

  /**
   * §V163's gate. `hasAnimatedParameters` is a scan of stored parameter modes — cheap,
   * and run once per document revision rather than once per frame.
   *
   * B95 — the SAME sinks as the structural compile, never the fallback. This call used
   * to omit the sink argument, so `compileSafely` fell back to every-visible-node while
   * the base plan below compiles against the preview SCHEDULER's kept set. The two
   * agreed on a fresh load, so animation worked — until the scheduler suspended one
   * offscreen preview, the base plan lost a pass, and every per-frame plan from here
   * was no longer a values-only variation of it: `push` returned null, one
   * `animation/structuralDrift` warning fired, and every driven parameter in the
   * project sat at its last value for the rest of the session. Measured live (E28: the
   * orbiting caster froze the moment a pane covered part of the graph). The sink set is
   * DERIVED from the one store both compiles read, so they cannot disagree again.
   */
  /**
   * The structural memo's retained compile, for the frame compiler (T1254). Written
   * during render by the `result` memo below, read at the first FRAME — after commit —
   * by the `animate` closure, and only when it was compiled for that closure's own
   * `request` (a discarded render, §V904, or an editor-only revision that reused the
   * previous plan leaves a base for some other request here, and then the frame
   * compiler compiles its own, exactly as before this ref existed).
   *
   * T1652b: and written by the values lane, with the revision it rebased onto.
   */
  const baseRef = useRef<CompileBase | null>(null);
  /** T1652b: where the lane's plan goes — the frame loop attaches itself (`GraphCompileResult.values`). */
  const valuesSink = useRef<((plan: ValuesPlan) => boolean) | null>(null);
  const values = useMemo<ValuesHandoff>(
    () => ({
      attach(sink) {
        valuesSink.current = sink;
        return () => {
          if (valuesSink.current === sink) valuesSink.current = null;
        };
      },
    }),
    [],
  );

  /**
   * THE request, built once per set of inputs for BOTH compiles (T1182, T1254).
   *
   * The structural memo below compiles it in full and keeps the retained form; the
   * per-frame compiler splices over that very result. One object rather than two equal
   * ones is what lets the compiler assert, by identity of every input, that the base it
   * was handed is the compile it would have done itself — B95's sink rule and §V936's
   * verifier both rest on the two paths never compiling different requests.
   */
  const request = useMemo(
    () => {
      if (capabilities === null) return null;
      const sinks = previewSinks === undefined ? undefined : scheduledPreviews;
      /*
       * T1652b: the values lane compiled this very document outside a render, for a request
       * of its own (the last rendered one with the document moved on). When a render then
       * asks for the request of the same inputs, it is THAT object: the retained base in
       * `baseRef` was compiled for it, and a second, equal request would make the next
       * frame's compiler refuse the base and compile the document in full.
       */
      const held = baseRef.current?.request;
      if (
        held !== undefined &&
        held.graph === graph &&
        held.flattened === flattened &&
        held.settings === settings &&
        held.capabilities === capabilities &&
        held.registry === runtime.registry &&
        held.resolution?.channels === channels &&
        (sinks === undefined || held.sinks === sinks)
      ) {
        return held;
      }
      return compileRequest(graph, flattened, runtime, settings, capabilities, { channels }, sinks);
    },
    [capabilities, channels, flattened, graph, runtime, settings, previewSinks, scheduledPreviews],
  );
  /**
   * §T1537b — THE REQUEST THIS RENDER COMPILES: `request` with the segment's structure
   * applied (the request itself while the structure is the document's). Both compiles below
   * read this one, so the frame compiler's base and the structural plan stay one request.
   */
  const segmentRequest = useMemo(
    () => (request === null ? null : segmentRequestFor(request, segment)),
    [request, segment],
  );

  /** §T1537b: the frame loop's handle on the structure; null when the timeline cuts none. */
  const timeline = useMemo<TimelineStructureLink | null>(() => {
    // T1885b: a document whose records can hold a node is asked per frame too, so the hold's
    // end is met on the frame it falls on. Between changes that is one cached lookup.
    if (structure === null && holds === null) return null;
    const keyOf = (frame: StructureFrame): string => composed.at(frame).key;
    return {
      compiledKey: segment.key,
      keyAt: keyOf,
      request(frame) {
        const asked = segmentStore.get();
        const latest = composedRef.current;
        const changed = asked === null || latest.at(asked).key !== latest.at(frame).key;
        segmentStore.set(frame, changed);
      },
    };
  }, [structure, holds, composed, segment, segmentStore]);

  const animate = useMemo(
    () => (segmentRequest === null ? null : frameAnimator({ request: segmentRequest, flattened, channels, runtime, base: baseRef })),
    [segmentRequest, channels, flattened, runtime],
  );

  // Nothing animates: no frame compiler, no reason to show (T1254).
  useEffect(() => {
    if (animate === null) runtime.telemetry.setFrameCompileReason(null);
  }, [animate, runtime]);

  /**
   * The inputs of the LAST compile, for classifying the next one (T308).
   *
   * §V210 is the reason this holds four things and not just the graph: the compile gate
   * has several independent structural triggers and the document revision is only one of
   * them. An input that changes without producing a document edit is invisible to a
   * revision-keyed gate, so each one is compared explicitly and any of them forces a full
   * compile:
   *
   *  (a) the SINK SET — opening or closing a preview is not a document edit at all, so
   *      there is nothing to classify and a document diff would answer "nothing changed"
   *      while the plan needs a sink materialized;
   *  (b) BACKEND CAPABILITIES — a device recovery can hand back a different adapter, and
   *      a plan compiled against the old one is not valid against the new;
   *  (d) SETTINGS — but only the STRUCTURAL ones (§V178, T272). Settings are live now,
   *      and comparing the OBJECT would make every settings edit structural: dragging an
   *      fps field would recompile the graph sixty times a second, and it would do so
   *      BECAUSE the user was adjusting how often it draws. `structuralSettingsKey`
   *      projects the fields a plan actually depends on — resolution, working format,
   *      limits, seed — so a rate change produces an identical key and cannot reach the
   *      compiler.
   *
   * (c), component-catalogue edits, is the one trigger with nothing to do: `compileSafely`
   * passes no `components` to `compileGraph`, so component flattening is not part of this
   * compile path at all and an edit to a component definition cannot reach it. That is a
   * gap worth its own task; it is not one this gate can widen.
   */
  const lastCompile = useRef<{
    graph: GraphDocument;
    /**
     * (e) the DOCUMENT the graph above belongs to (T519, B106).
     *
     * The fifth independent trigger, and the one whose absence was a correctness bug
     * rather than a wasted compile. Every other entry here asks "did an input change";
     * this one asks "is this even the same document", and without it the diff below
     * compared two unrelated projects by NODE ID and answered from whatever their names
     * happened to have in common.
     */
    documentIdentity: string;
    sinks: unknown;
    capabilities: BackendCapabilities | null;
    /** The STRUCTURAL projection, not the object: §V178's gate (T272). */
    settingsKey: string;
    catalogue: number;
    /**
     * (f) §T1537b — the timeline's SEGMENT: a structural cue reached by the playhead changes
     * the graph that compiles with NO document edit, so a revision-keyed gate would answer
     * "nothing changed" and keep the previous segment's plan. By key, not identity: the
     * states are rebuilt per revision, and an unrelated edit must still reuse.
     */
    segment: string;
    view: CompileResultView;
  } | null>(null);

  /**
   * THE MEMO'S OWN ANSWER, REMEMBERED — so that CALLING IT TWICE SAYS THE SAME THING (B185).
   *
   * The body below writes `lastCompile.current` DURING RENDER, which makes it a factory
   * whose answer depends on how many times it has been called: the second invocation
   * classifies the revision against the `previous` the first one just advanced — against
   * ITSELF — so `classifyGraphChange` compares the incoming document with the incoming
   * document and answers "editor-only". A LOAD then reports `documentBoundary: false`.
   *
   * React is explicitly allowed to call a `useMemo` factory more than once for the same
   * inputs, and two things in this app do it. `<StrictMode>` (`main.tsx`) always does in
   * development — MEASURED live on E58-Alembic → E60-Snarl: one `boundary: true`
   * classification followed by two `editor-only` ones, all before a single effect ran. And
   * the §V904 hazard this file already carries is the other: a render pass that React
   * DISCARDS and retries re-runs this factory against a ref that has already moved on,
   * which is how §B106 came back from four files away.
   *
   * ⚠ THIS ALONE DOES NOT FIX §B185, AND THAT WAS MEASURED, NOT ASSUMED. With the guard in
   * and `use-frame-loop`'s latch reverted, the gate is still red: renders that are not
   * rehearsals — a fresh `graph` object arriving between the boundary compile and the
   * effect flush — legitimately classify as in-document edits and legitimately say
   * `documentBoundary: false`. Nothing here can prevent that, which is why the flag is
   * ACCUMULATED at the consumer rather than observed. What this guard fixes is narrower and
   * still worth having: the value this hook COMMITS is now the one it computed, so a reader
   * of `GraphCompileResult.documentBoundary` is told the truth about a load.
   *
   * The guard is idempotence, not a second copy of the classification: identical inputs
   * return the IDENTICAL result object, which is what `useMemo` already promises in
   * production. Nothing here decides what the answer is — only that asking twice cannot
   * change it.
   *
   * ⚠ `deps` MIRRORS THE DEPENDENCY ARRAY AT THE BOTTOM OF THE MEMO AND MUST BE EDITED WITH
   * IT. A dependency added to one and not the other would hold a stale answer past a real
   * input change; `deps.length` catches the arity half of that mistake.
   */
  const memoized = useRef<{ deps: readonly unknown[]; result: GraphCompileResult } | null>(null);
  /** T1652b: `GraphCompileResult.answersFor` — the last revision compiled, by a render or by the lane. */
  const renderedRevision = useRef(graph.revision);
  renderedRevision.current = graph.revision;
  const answersFor = useCallback(() => Math.max(lastCompile.current?.graph.revision ?? 0, renderedRevision.current), []);

  const result = useMemo<GraphCompileResult>(() => {
    const deps: readonly unknown[] = [
      memo,
      animate,
      segmentRequest,
      timeline,
      channels,
      flatGraph,
      flattened,
      graph,
      runtime,
      capabilities,
      previewSinks,
      scheduledPreviews,
      catalogueRevision,
      settings,
    ];
    const remembered = memoized.current;
    if (
      remembered !== null &&
      remembered.deps.length === deps.length &&
      remembered.deps.every((value, index) => value === deps[index])
    ) {
      return remembered.result;
    }
    /** Every exit from the body below goes through here, so none of them can be forgotten. */
    const remember = (answer: GraphCompileResult): GraphCompileResult => {
      memoized.current = { deps, result: answer };
      return answer;
    };

    if (segmentRequest === null) {
      // No device, no plan (§V12) — but the panel still resolves, so the resolver still
      // travels. Dropping it here would make "the inspector says lfo1 is not attached"
      // true again on exactly the machines that cannot compile.
      return remember({
        graph,
        flatGraph,
        channels,
        compiled: null,
        diagnostics: [],
        errorCount: 0,
        animate: null,
        valuesOnly: false,
        resetFeedback: false,
        documentBoundary: false,
        timeline: null,
        values,
        answersFor,
      });
    }
    const previous = lastCompile.current;
    const settingsKey = structuralSettingsKey(settings);
    const sameInputs =
      previous !== null &&
      // T519 — belt and braces with the classifier below. Both gates that can reuse
      // work (`valuesOnly`, and the editor-only plan reuse) hang off this flag, so
      // pinning the document here means neither can span a load even if the
      // classification is later softened.
      previous.documentIdentity === runtime.documentIdentity &&
      previous.sinks === scheduledPreviews &&
      previous.capabilities === capabilities &&
      previous.settingsKey === settingsKey &&
      previous.catalogue === catalogueRevision &&
      previous.segment === segment.key;
    const change =
      previous === null
        ? null
        : classifyGraphChange(
            { identity: previous.documentIdentity, graph: previous.graph },
            { identity: runtime.documentIdentity, graph },
            runtime.registry,
          );
    const valuesOnly = sameInputs && change !== null && isValuesOnly(change);

    // §V178 ENFORCED rather than documented. A non-structural settings edit bumps the
    // revision (§V177) and so hands this memo a NEW graph object — while the document's
    // content is exactly what it was, so there is nothing to compile. Reusing the previous
    // plan is what makes "an fps edit does not recompile" true rather than intended.
    if (sameInputs && previous !== null && change !== null && change.work === "editor-only") {
      cacheRef.current = { documentIdentity: runtime.documentIdentity, revision: graph.revision, segment: previous.segment, view: previous.view };
      lastCompile.current = { ...previous, graph };
      return remember({
        graph,
        flatGraph,
        channels,
        compiled: previous.view.compiled,
        diagnostics: previous.view.diagnostics,
        errorCount: previous.view.diagnostics.filter((entry) => entry.severity === "error").length,
        animate,
        valuesOnly: false,
        // The plan is the one already installed, so there is nothing new to land on.
        resetFeedback: false,
        documentBoundary: false,
        timeline,
        values,
        answersFor,
      });
    }

    // §T1537b: a segment the warm-up already compiled for this very request is not compiled again.
    const precompiled =
      segmentCache.current.base === request ? segmentCache.current.results.get(segment.key) : undefined;
    // T2008b: the document's own structure goes through the memo; a timeline segment's or a
    // hold's is a request with overrides the memo does not compare (`compile-memo.ts`).
    const { result: retained, compiled, diagnostics: rawDiagnostics, reused } =
      precompiled === undefined
        ? compileSafely(segmentRequest, segmentRequest === request ? memo : undefined)
        : { result: precompiled, compiled: precompiled.compiled, diagnostics: [...precompiled.compiled.diagnostics], reused: false };
    // T1254: the base the frame compiler splices over — this compile, not a second one.
    if (retained !== null) baseRef.current = { request: segmentRequest, result: retained };
    // T599: the message boundary. Every UI surface reads THIS array (problems pane,
    // inspector, shader pane, node badges), so quoted node ids resolve to display
    // labels here, once — never in the 90-odd sites that mint the messages. The
    // compiled plan's own diagnostics stay raw: agents address nodes by id.
    const diagnostics = [...humanizeDiagnostics(rawDiagnostics, graph)];
    cacheRef.current = { documentIdentity: runtime.documentIdentity, revision: graph.revision, segment: segment.key, view: { compiled, diagnostics } };
    /**
     * T2007b: each state of this document's banks, compiled as asked, through the memo, with
     * this compile's own inputs, so the switch that later reaches the state is the same request.
     */
    const warmLookPlans = (): AsyncIterator<CompiledGraph | null> => {
      const looks = lookStates({ document: graph, settings, bus: runtime.bus });
      memoCapacity.current = looks.count + 1;
      const base = segmentRequest;
      const states = looks.states;
      return {
        async next() {
          const step = await states.next();
          if (step.done === true) return { done: true, value: undefined };
          try {
            const flat = flattenComponents({ graph: step.value, registry: runtime.registry, components: runtime.components.view() });
            const compiledState = memo.compile({ ...base, graph: step.value, flattened: flat }).result.compiled;
            return { done: false, value: compiledState.ok ? compiledState : null };
          } catch {
            return { done: false, value: null };
          }
        },
      };
    };
    lastCompile.current = {
      graph,
      documentIdentity: runtime.documentIdentity,
      sinks: scheduledPreviews,
      capabilities,
      settingsKey,
      catalogue: catalogueRevision,
      segment: segment.key,
      view: { compiled, diagnostics },
    };
    return remember({
      graph,
      flatGraph,
      channels,
      compiled,
      diagnostics,
      errorCount: diagnostics.filter((diagnostic) => diagnostic.severity === "error").length,
      animate,
      valuesOnly,
      // False on the FIRST compile (`change === null`): there is no history yet, and
      // asking the backend to clear a program it has not been given would be a call
      // into nothing.
      resetFeedback: change?.resetFeedback === true,
      documentBoundary: change?.documentBoundary === true,
      warmPlan: (loop) => {
        /*
         * §T1537b — with a structural timeline, what to build ahead is the NEXT SEGMENT: its
         * plan is compiled here, off the frame, and kept for the crossing (`precompiled`
         * above), and its passes go to `backend.warmPasses`, so the crossing's install
         * builds nothing. Without one — or past the last crossing — §T1507b's layers.
         *
         * §T1544b — while LOOPING, the next segment met may be the wrap's: a crossing past
         * the loop's out point is never reached, and the lap takes the playhead back to the
         * in point, whose segment is then built ahead the same way (unless it is this one).
         */
        if (structure !== null) {
          const asked = segmentStore.get();
          const rate = asked === null ? projectFps(settings) : timelineRate(asked);
          const playhead = asked === null ? 0 : playheadFrame(asked.timeSeconds, rate);
          let next = structure.nextAfter(playhead, rate);
          if (loop !== null && loop !== undefined && (next === null || next.frameIndex > loop.end)) {
            const wrapped = structure.atFrame(loop.start, rate);
            next = wrapped === structure.atFrame(playhead, rate) ? null : { frameIndex: loop.start, state: wrapped };
          }
          if (next !== null && request !== null) {
            const nextRequest = segmentRequestFor(request, next.state);
            const ahead = compileSafely(nextRequest).result;
            if (ahead === null) return null;
            if (segmentCache.current.base === request) segmentCache.current.results.set(next.state.key, ahead);
            return ahead.compiled.ok ? ahead.compiled : null;
          }
        }
        // T1771b: every node that is off, since any node is switched from a preset or a board.
        return compileLayerWarmPlan(segmentRequest, { every: true });
      },
      // T2007b: a state the memo knew is one the running warm-up already covers.
      warmLooks: reused === true || segmentRequest !== request ? undefined : () => warmLookPlans(),
      timeline,
      values,
      answersFor,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `request` is `segmentRequest`'s base; the segment cache and store are refs.
  }, [memo, animate, segmentRequest, timeline, channels, flatGraph, flattened, graph, runtime, capabilities, previewSinks, scheduledPreviews, catalogueRevision, settings]);

  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;

  /**
   * T1652b — THE VALUES LANE: a values-only revision, compiled and handed to the backend
   * WITHOUT A RENDER.
   *
   * `classifyRevision` says a revision moved values only; the watch asks this before it
   * tells anyone else. What a render used to do for such a revision — a structural compile
   * of the whole document, to learn the new uniform values of a handful of passes — is
   * `rebaseOnValues` here: the written nodes and what reads them through a wire or a
   * reference, re-run under the per-frame compile's verifier, spliced over the plan before
   * (what reads them through an EXPRESSION is resolved at every frame anyway, and is left
   * to the frame: it arrives with the next one, as it always did). Then the same things the
   * structural memo leaves behind move to the revision: the retained base the next frame
   * splices over, the document the next revision is classified against, the view
   * `project.compile` answers with, and — through `values` — the uniforms on the device and
   * the `animate` the frame loop calls.
   *
   * It returns WHY whenever it cannot do all of that, and the watch then sends the
   * revision down the structural road, which is this hook rendering as it always did:
   *
   *  - nothing compiled yet, or the compile on hand is for another revision or document;
   *  - the timeline cuts structure (the plan is one segment's; §T1537b's road is the render);
   *  - the compiler could not prove the rebase (its own list, `rebaseOnValues`);
   *  - no frame loop took the plan, or the backend could not take it as a uniform write
   *    (no plan installed yet, or a structural one on its way).
   *
   * Refs only, so it is one function for the life of the runtime and sees what the latest
   * render and the latest lane pass left.
   */
  const channelsNow = useRef(channels);
  channelsNow.current = channels;
  useEffect(() => {
    const lane = (revision: ValuesRevision): string | null => {
      const base = baseRef.current;
      const last = lastCompile.current;
      if (base === null || last === null || last.view.compiled === null) return "No plan has been compiled for this document yet.";
      if (last.documentIdentity !== runtime.documentIdentity) return "The compile on hand belongs to another document.";
      if (structureRef.current !== null) return "A cue list on the timeline cuts structure, so each revision is compiled in its segment.";
      if (holdingRef.current) return "A fading recall holds a switched-off node on, so each revision is compiled with that hold until the fade ends.";
      if (base.request.graph !== revision.previous || last.graph !== revision.previous) return "The compile on hand is not of the revision before this value.";
      const sink = valuesSink.current;
      if (sink === null) return "No frame loop is attached to take the values.";
      const flattened = runtime.flattened.current();
      const request: CompileRequest = { ...base.request, graph: revision.graph, flattened };
      let rebased: CompileGraphResult | string;
      try {
        rebased = rebaseOnValues(base.result, request, revision.written);
      } catch (error) {
        return `The values lane threw: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (typeof rebased === "string") return rebased;
      /*
       * The backend first, and only then what this hook holds: a refusal must leave the
       * hook exactly as the render before left it, because the structural road it is sent
       * down starts from there. `animate` reads `baseRef` when a frame calls it, never here.
       */
      const animate = frameAnimator({ request, flattened, channels: channelsNow.current, runtime, base: baseRef });
      if (!sink({ compiled: rebased.compiled, animate })) {
        return "The backend could not take the values as a uniform write (no plan installed yet, or one on its way).";
      }
      // The verifier held, so the diagnostics are the base's (`rebaseOnValues` refuses a node that says something new).
      const view: CompileResultView = { compiled: rebased.compiled, diagnostics: last.view.diagnostics };
      baseRef.current = { request, result: rebased };
      lastCompile.current = { ...last, graph: revision.graph, view };
      cacheRef.current = { documentIdentity: runtime.documentIdentity, revision: revision.graph.revision, segment: last.segment, view };
      return null;
    };
    return watch.setLane(lane);
  }, [runtime, watch]);

  /**
   * What `project.compile` answers with (T220).
   *
   * Reads the store rather than the rendered `result`: a command handler runs inside
   * `bus.execute`, synchronously after a patch, and React has not necessarily re-rendered
   * yet — so an agent that patched and then compiled would otherwise be handed the plan
   * from before its own edit. When the revision has not moved this returns the very
   * object the UI is rendering, which is what keeps it one compile path and not two.
   */
  const compileNow = useCallback((): CompileResultView => {
    const current = runtime.bus.store.getGraph();
    const flattenedNow = runtime.flattened.current();
    /*
     * §T1544b — the timeline's structure AT THE FRAME ON SCREEN (the bus's frame clock — the
     * last frame the loop rendered; frame 0 with no loop), so an agent compiling past a
     * structural cue is told about the plan that frame renders. The rendered memo's own
     * structure when it is this revision's, otherwise built for the store's revision.
     */
    const structureNow =
      structureGraphRef.current === current
        ? structureRef.current
        : buildTimelineStructure({ document: current, registry: runtime.registry, components: runtime.components, flattened: flattenedNow });
    const clock = runtime.bus.frameClock();
    const timelineNow =
      structureNow === null
        ? DOCUMENT_STRUCTURE
        : clock?.timeSeconds !== undefined && clock.timelineRate !== undefined
          ? structureNow.atFrame(playheadFrame(clock.timeSeconds, clock.timelineRate), clock.timelineRate)
          : structureNow.atFrame(0, projectFps(runtime.settings));
    // T1885b: with the holds of the frame on screen, so an agent compiling mid-fade is told the plan that frame renders.
    const holdsNow = structureGraphRef.current === current ? composedRef.current.holds : buildMorphHolds(current);
    const segmentNow = holdsNow === null ? timelineNow : mergeStructureStates(timelineNow, holdsNow.at(clock ?? null));
    const cached = cacheRef.current;
    if (
      cached !== null &&
      cached.documentIdentity === runtime.documentIdentity &&
      cached.revision === current.revision &&
      cached.segment === segmentNow.key
    ) {
      return cached.view;
    }
    const capability = capabilitiesRef.current;
    if (capability === null) {
      return { compiled: null, diagnostics: [NO_DEVICE_DIAGNOSTIC] };
    }
    // T615: the memo answers for whatever revision the STORE is on, which is the same
    // document `current` was just read from — so this compile and the rendered one are
    // built from one flattening even when React has not caught up yet.
    const { compiled, diagnostics } = compileSafely(
      timelineStructureRequest(compileRequest(current, flattenedNow, runtime, runtime.settings, capability, {}), segmentNow),
    );
    const view: CompileResultView = { compiled, diagnostics };
    cacheRef.current = { documentIdentity: runtime.documentIdentity, revision: current.revision, segment: segmentNow.key, view };
    return view;
  }, [runtime]);

  useEffect(() => {
    const holder = registerCompileCommand(runtime.bus);
    holder.current = { compileNow };
    return () => {
      if (holder.current?.compileNow === compileNow) holder.current = null;
    };
  }, [compileNow, runtime]);

  // The static half of the performance tab and of every node info popup (T41, §V85).
  // Once per compile, never per frame: the plan does not change between frames, and
  // pushing it at frame rate is exactly the §V16 mistake the hub exists to prevent.
  useEffect(() => {
    runtime.telemetry.setPlan(
      result.compiled === null
        ? null
        : telemetryPlan(result.compiled, {
            memoryBudgetBytes: runtime.settings.limits.memoryBudgetBytes,
            // T278/§V185: what this graph costs per frame in readbacks. Derived from the
            // graph the plan was built from, so the count moves the moment an Analyze node
            // is added — which is the point: the cost has to be visible where it is made.
            // T615: the FLAT document. An Analyze inside a component allocates a
            // reduction buffer and reads it back every frame; counted against the raw
            // document that cost was invisible in the budget panel (§V185).
            readbacks: analyzeReadbacks(result.flatGraph, runtime.registry),
            // T256: the rollup dimension — the plan carries node ids and never node
            // types. T629: from the FLAT document, for the same reason as `readbacks`
            // above: the plan's pass ids name flattened inner nodes (`instance/inner`),
            // which the raw document does not, so a component containing an animated
            // subgraph rolled up entirely under "other" while its passes dominated the
            // frame. `nodeCategories`' own docblock said this needed "the flattened
            // graph, which nothing outside the compiler holds today" — T615 changed
            // today.
            categories: nodeCategories(result.flatGraph, runtime.registry),
          }),
    );
    // `result.flatGraph` moves with `result.compiled` — both come out of the same
    // compile — so listing it costs no extra pushes and keeps the dependency honest.
  }, [result.compiled, result.flatGraph, runtime]);

  const publishedRef = useRef<Set<NodeId>>(new Set());
  useEffect(() => {
    publishedRef.current = publishNodeStatus(
      runtime.nodeRuntime,
      result.graph,
      [...result.diagnostics, ...sessionDiagnostics],
      result.compiled !== null,
      publishedRef.current,
    );
  }, [runtime.nodeRuntime, result, sessionDiagnostics]);

  return result;
}
