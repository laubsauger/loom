import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import type { EdgeId, NodeId, Revision } from "../types/ids.ts";
import type { ProjectDocument } from "../types/graph.ts";
import type { LoomBus } from "./bus.ts";
import { sharedForBus } from "./command-holder.ts";

/**
 * Bus queries for state the graph document does not hold (T175, §V39).
 *
 * Selection, diagnostics, runtime telemetry and the project envelope are all real state
 * an agent has to read before it can plan an edit, and `graph.get` answers none of them.
 * The agent surface worked around that with INJECTED PORTS: constructor arguments handed
 * in by whoever built the surface. That works in-tab and nowhere else — an out-of-process
 * MCP server holds a transport, not a reference to the running editor's React tree, so it
 * can only ever see what the bus publishes (§V39: an adapter is transport and schema, and
 * anything it cannot reach through the bus it cannot reach at all).
 *
 * ## Why the owner still supplies the data
 *
 * None of this is document state, so there is nothing for the domain layer to compute:
 * selection lives in the canvas, diagnostics in the compile pipeline, metrics in the
 * telemetry hub, the project envelope in the composition root. Each of those attaches a
 * READ FUNCTION here and the bus publishes it as a query. The domain owns the query
 * contract; the owner of the state owns the state. It is the same holder pattern
 * `project.save` and `graph.selectAll` already use, for the same reason: the bus has no
 * unregister, and React mounts more than once.
 *
 * ## Registration is honest
 *
 * A query is registered only once a source for it is attached. `hasQuery("selection.get")`
 * is therefore the truthful answer to "can anything read the selection right now", which
 * is what an adapter's availability check needs. The alternative — registering all four
 * up front and answering with an empty payload — publishes a tool that appears to work
 * and silently reports "nothing is selected" when the truth is "nobody is watching".
 */
declare module "../types/commands.ts" {
  interface QueryMap {
    /** Editor selection. Ids only: selection is view state, never document state. */
    "selection.get": { input: Record<string, never>; output: SelectionSnapshot };
    /** Compile and runtime diagnostics, newest last (§I.diag). */
    "diagnostics.get": { input: DiagnosticsQueryInput; output: DiagnosticsSnapshot };
    /** Frame and pass timing as last published by the runtime (§V16, §V85, §V86). */
    "runtime.metrics": { input: Record<string, never>; output: RuntimeMetricsSnapshot };
    /** T1299: every value channel bag the last evaluated frame published, by node id (§V275). */
    "values.channels": { input: Record<string, never>; output: ValueChannelsSnapshot };
    /** The open project minus its graph — name, settings, assets (§V10). */
    "project.get": { input: Record<string, never>; output: ProjectSnapshot };
    /** T1856b: whether the open project has changed since it was last saved or opened. */
    "project.dirty": { input: Record<string, never>; output: ProjectDirtySnapshot };
  }
}

export interface SelectionSnapshot {
  readonly nodeIds: readonly NodeId[];
  readonly edgeIds: readonly EdgeId[];
}

export interface DiagnosticsQueryInput {
  severity?: RuntimeDiagnostic["severity"];
  /** Keeps the newest N. Absent returns everything the source published. */
  limit?: number;
}

/**
 * What the diagnostics source publishes: the list, and WHEN it was derived (T596).
 *
 * `diagnostics` alone cannot answer "does this reflect my last edit?", and an agent that
 * cannot ask reads a clean list as approval. The measured behaviour is that everything a
 * command's own compile produces is visible on the very next read — 15 of 15 in the live
 * app, back to back, no delay — while the diagnostics only a RENDERED FRAME can produce
 * (`animation/structuralDrift`, `backend/*`) arrive when a frame arrives, which in a
 * hidden or occluded tab is up to a second later (§V434). Both are correct; neither is
 * distinguishable from a stale answer without a date on it. §V338: a report has to name
 * what it is a report OF.
 */
export interface DiagnosticsReport {
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /** The document revision the compile-derived half was produced from. */
  readonly revision: Revision;
}

export interface DiagnosticsSnapshot {
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /**
   * The document revision these were derived from (T596).
   *
   * Compare it with the revision your last command returned. EQUAL means the list has
   * seen your edit. BEHIND means it has not yet, and nothing in it is about your edit —
   * read again rather than concluding. Frame-produced diagnostics are a separate wait:
   * `runtime.metrics` reports whether frames are running at all.
   */
  readonly revision: Revision;
}

/**
 * The subset of the telemetry hub's snapshot that is useful to a caller which cannot
 * render — restated structurally so `src/domain` does not depend on `src/runtime`.
 *
 * §V86: a null millisecond figure means the device has no timestamp query, NOT zero cost.
 * The flag is carried separately so a consumer can tell "unavailable" from "not yet
 * measured" without inferring it from a null.
 */
/**
 * T1882b — one node's share of the frame, as the Performance pane shows it (T256): the passes
 * it owns and their latest GPU and CPU spans, summed. Null means not measured, never free.
 * GPU spans of different passes can overlap, so these do not add up to `frameGpuMs`; they
 * rank what is expensive.
 */
export interface NodeCostSnapshot {
  readonly nodeId: string;
  /** The node's name where the runtime knows it, else its first pass's label. */
  readonly label: string | null;
  /** `Main / Bloom_1 / blur1` for a node inside a component instance, else null. */
  readonly sourcePath: string | null;
  readonly passCount: number;
  readonly gpuMs: number | null;
  readonly cpuMs: number | null;
}

export interface RuntimeMetricsSnapshot {
  readonly timingAvailable: boolean;
  readonly framesRendered: number;
  readonly lastFrameIndex: number | null;
  readonly frameGpuMs: number | null;
  readonly passCount: number;
  readonly nodeCount: number;
  readonly prunedCount: number;
  readonly estimatedResourceBytes: number | null;
  readonly memoryBudgetBytes: number | null;
  readonly overBudget: boolean;
  /**
   * T1295: frames whose GPU timing was LOST since the current plan was set — never
   * measured, as opposed to not measured yet. Non-zero means `frameGpuMs` and the per-pass
   * figures describe only the frames that got through. Named for what it counts: these are
   * rendered frames whose TIMING went missing, never dropped rendering.
   */
  readonly droppedTimingFrames: number;
  /** T1882b: every node that owns a pass, in node-id order. Absent where nothing measures it. */
  readonly nodes?: ReadonlyArray<NodeCostSnapshot>;
  /** T2032b: where a live picture loses time. Absent where no frame loop runs (the headless server). */
  readonly timing?: RuntimeTimingSnapshot;
}

/** T2032b: a window's spread, milliseconds: its median, 95th percentile and largest, over `n` samples. */
export interface TimingSpreadSnapshot {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/**
 * T2032b — WHERE A LIVE PICTURE LOSES TIME: the render loop, every live body stream and
 * every WHIP session, measured where each happens and read here on demand (§V16: nothing of
 * it is document state). A null figure is one nothing measured, never zero (§V86).
 *
 * Counters (`skipped`, `repeated`, `heldFrames`, …) count since the stream or node opened;
 * the `…PerSec` beside one is its rate over the last five whole seconds. Spreads are over
 * the last `windowSeconds`.
 */
export interface RuntimeTimingSnapshot {
  readonly windowSeconds: number;
  readonly render: {
    /** Frames rendered in the window, a second. */
    readonly fps: number;
    /** The interval the project's frame rate asks for, ms. */
    readonly targetMs: number;
    /** Time between one rendered frame and the next. */
    readonly intervalMs: TimingSpreadSnapshot | null;
    /** The 95th percentile of that interval less its median: how unevenly frames came. */
    readonly jitterMs: number | null;
    /** Frames that came more than 1.5 target intervals after the one before (a missed refresh at least). */
    readonly overBudget: number;
    /** B333: the display's refresh period as the loop's pacing measured it, ms; null where nothing did (a timer loop, the first moments). */
    readonly refreshMs: number | null;
    /**
     * B333: frames of the window by how many refreshes each stayed up: one, two, three, four
     * or more. A loop holding its rate has every frame in the one or two counts either side of
     * refresh rate / frame rate. Null without `refreshMs`.
     */
    readonly refreshes: readonly number[] | null;
    /** Main-thread time of a frame: values, encode, observers. */
    readonly cpuMs: TimingSpreadSnapshot | null;
    /** GPU extent of a frame, from timestamp queries; null where the device has none. */
    readonly gpuMs: TimingSpreadSnapshot | null;
    /** Timed frames in the window whose GPU timing was lost: `gpuMs` is over the others. */
    readonly gpuTimingLost: number;
    /** The passes dearest in GPU time: each one's mean over the frames it was among the three dearest of. */
    readonly topPasses: ReadonlyArray<{ readonly passId: string; readonly ms: number; readonly frames: number }>;
  };
  /** One entry per live Body Mesh In ADDRESS (every node on it shares the socket). */
  readonly bodies: ReadonlyArray<{
    readonly url: string;
    readonly connected: boolean;
    readonly frames: number;
    /** Pulls the sender answered with nothing new within its half second. */
    readonly empties: number;
    /** Frame numbers missing between arrivals: source frames that never reached Loom. */
    readonly skipped: number;
    readonly skippedPerSec: number;
    readonly repeated: number;
    /** Frame numbers that went back (a replay's loop, a restarted sender). */
    readonly restarts: number;
    readonly arrivalMs: TimingSpreadSnapshot | null;
    readonly arrivalJitterMs: number | null;
    /** A pull sent to its frame's bytes received: mostly the wait for the sender's next frame. */
    readonly pullMs: TimingSpreadSnapshot | null;
    /** What Loom does with an arrival on the main thread: parse, slots, every node's copy and smoothing. */
    readonly decodeMs: TimingSpreadSnapshot | null;
    /**
     * Whether the sender's timestamps can be compared with this machine's wall clock: `wall`
     * when one reads within a minute of it (the sender on this machine, or on one with a
     * synchronised clock; an offset between two machines is in `transitMs`, `transportMs` and
     * `bodyAgeMs` one for one), `unrelated` when the sender stamps with a clock of its own,
     * `none` when it sends no timestamp.
     */
    readonly senderClock: "none" | "wall" | "unrelated";
    /** AGE AT ARRIVAL: the camera's capture time (the sender's send or frame time when it sends none) to arrival. Only under `wall`. */
    readonly transitMs: TimingSpreadSnapshot | null;
    /** TRANSPORT: the sender's send time to arrival: the socket, and the page's turn to read it. Only under `wall`. */
    readonly transportMs: TimingSpreadSnapshot | null;
    /** HMR QUEUE: the sender's finish time to its send time, on its own clock: a finished frame waiting to be pulled. */
    readonly queueMs: TimingSpreadSnapshot | null;
    /** Capture to the sender picking the frame up, as it reports it. */
    readonly cameraMs: TimingSpreadSnapshot | null;
    /** Capture to finish on the sender's own clock, when it sends both. */
    readonly senderMs: TimingSpreadSnapshot | null;
    /** The sender's compute total, as it reports it. */
    readonly computeMs: TimingSpreadSnapshot | null;
    readonly nodes: ReadonlyArray<{
      readonly nodeId: string;
      readonly label: string;
      /** Its person is in the newest frame. */
      readonly tracked: boolean;
      /** 1 between two samples, 2 extrapolating, 3 holding, 0 nothing yet. */
      readonly playout: number;
      /** The playout delay asked for (or two periods), and how long before presentation the pose shown arrived. */
      readonly delayMs: number;
      readonly playedMs: number;
      /** How old the body shown is at presentation, by the sender's clock; null unless `senderClock` is `wall`. */
      readonly bodyAgeMs: number | null;
      /** Frames of the stream that came without this node's person while it had a pose to hold. */
      readonly heldFrames: number;
      /**
       * T2060b: rendered frames, while the person was in the stream, drawn past the newest
       * sample (`extrapolatedFrames`), on a pose that stood still or fell behind the frame's
       * own clock by more than half a source period (`stalledFrames`: the stream came later
       * than the delay covers), or on one that leapt ahead by as much (`jumpedFrames`).
       */
      readonly extrapolatedFrames: number;
      readonly stalledFrames: number;
      readonly jumpedFrames: number;
      readonly heldPerSec: number;
    }>;
  }>;
  /** One entry per open WHIP session. Every figure is over its last sampling interval (about a second). */
  readonly whip: ReadonlyArray<{
    readonly nodeId: string;
    readonly label: string;
    readonly state: string;
    /** T2061b: frames the render loop drew into the stream's canvas, a second. */
    readonly drawnFps: number | null;
    /** Frames asked of the canvas (one per frame drawn, thinned to the Frame rate), handed to the encoder, encoded and sent, a second. */
    readonly requestedFps: number | null;
    readonly sourceFps: number | null;
    readonly encodedFps: number | null;
    readonly sentFps: number | null;
    /** Frames handed to the encoder that it did not encode, a second. */
    readonly droppedFps: number | null;
    /** Encoder time per frame, ms. */
    readonly encodeMs: number | null;
    /** WebRTC's `qualityLimitationReason`: none, cpu, bandwidth, other. */
    readonly limitation: string | null;
    /** Round trip to the server, ms. */
    readonly rttMs: number | null;
    readonly kbps: number | null;
    readonly keyFrames: number | null;
  }>;
}

export interface ProjectSnapshot {
  readonly projectId: string;
  /** Author-supplied project name. Untrusted document text (§V37). */
  readonly name: string;
  readonly schemaVersion: number;
  readonly settings: ProjectDocument["settings"];
  readonly assets: ProjectDocument["assets"];
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The graph revision this snapshot was read at, so a caller can pair the two. */
  readonly revision: Revision;
}

/**
 * T1856b: the app's one "unsaved work" flag, as a query. The source is whoever knows what
 * was last written: in a tab the flag the top bar's save-state label shows, in the headless
 * helper the revision at which the project text last left the process.
 */
export interface ProjectDirtySnapshot {
  readonly dirty: boolean;
  /** The graph revision the answer was read at. */
  readonly revision: Revision;
}

/**
 * T1299: the value channels the app's ONE per-frame evaluation last published (§V275).
 *
 * The same bags the node plots draw, so an agent reads what a human sees: root nodes by
 * document id, component instances by the instance's own id (T1297). A node whose bag is
 * silent this frame has no entry — absence reads as absence (§V91), never as zeros.
 */
export interface ValueChannelsSnapshot {
  readonly nodes: readonly { readonly nodeId: NodeId; readonly channels: Readonly<Record<string, number>> }[];
}

/**
 * Read functions the owner of each piece of state attaches. Every one is pull-based and
 * synchronous: a query must never make the owner push, and per-frame data must never
 * enter the document store (§V16).
 */
export interface StateSources {
  selection?: () => SelectionSnapshot;
  /** T596: the list AND the revision it was derived from — see `DiagnosticsReport`. */
  diagnostics?: () => DiagnosticsReport;
  metrics?: () => RuntimeMetricsSnapshot;
  /** T1299: attached only where a value graph evaluates — the headless server has none. */
  channels?: () => ValueChannelsSnapshot;
  /** Everything about the open project except its graph, which the store already has. */
  project?: () => Omit<ProjectDocument, "graph">;
  /** T1856b: true while the project holds work that no save or open covers. */
  dirty?: () => boolean;
}

interface SourceHolder {
  sources: StateSources;
}

function holderFor(bus: LoomBus): SourceHolder {
  /*
   * `sharedForBus`, not `commandHolder`: this holds `{ sources }` rather than a nullable
   * `current`, and it backs several QUERIES rather than one command — so the key is the
   * module's own name. It is still the same bug: a re-executed copy minted a second
   * `sources` object and every query then read an empty one.
   */
  return sharedForBus<SourceHolder>(bus, "domain/state-queries", () => ({ sources: {} }));
}

/** What a bus currently has a source for. Exposed for the composition root and tests. */
export function stateSourcesFor(bus: LoomBus): Readonly<StateSources> {
  return holderFor(bus).sources;
}

/**
 * Attaches read sources and registers the queries they back.
 *
 * Idempotent and additive: calling it again REPLACES the named sources (a remount hands
 * over a new closure) and leaves the others alone. Registration happens once per query,
 * because the bus has no unregister — the holder, not the registration, is what a
 * remount swaps.
 */
export function attachStateSources(bus: LoomBus, sources: StateSources): void {
  const holder = holderFor(bus);
  holder.sources = { ...holder.sources, ...sources };

  if (holder.sources.selection !== undefined && !bus.hasQuery("selection.get")) {
    bus.registerQuery({
      name: "selection.get",
      description: "Node and edge ids currently selected in the editor.",
      handler: (): SelectionSnapshot => {
        const read = holder.sources.selection;
        if (read === undefined) return { nodeIds: [], edgeIds: [] };
        const snapshot = read();
        return { nodeIds: [...snapshot.nodeIds], edgeIds: [...snapshot.edgeIds] };
      },
    });
  }

  if (holder.sources.diagnostics !== undefined && !bus.hasQuery("diagnostics.get")) {
    bus.registerQuery({
      name: "diagnostics.get",
      description: "Current compile and runtime diagnostics, newest last.",
      handler: (input, context): DiagnosticsSnapshot => {
        const read = holder.sources.diagnostics;
        // No source is unreachable (the query is registered only once one is attached),
        // but the store's revision is the honest stand-in rather than a fabricated 0.
        const report = read === undefined ? { diagnostics: [], revision: context.graph.revision } : read();
        const all = [...report.diagnostics];
        const bySeverity =
          input.severity === undefined ? all : all.filter((entry) => entry.severity === input.severity);
        const limit = input.limit;
        return {
          diagnostics: limit === undefined ? bySeverity : bySeverity.slice(-Math.max(0, limit)),
          revision: report.revision,
        };
      },
    });
  }

  if (holder.sources.metrics !== undefined && !bus.hasQuery("runtime.metrics")) {
    bus.registerQuery({
      name: "runtime.metrics",
      description: "Frame and pass timing last published by the runtime (§V16).",
      handler: (): RuntimeMetricsSnapshot => {
        const read = holder.sources.metrics;
        if (read === undefined) return EMPTY_METRICS;
        return read();
      },
    });
  }

  if (holder.sources.channels !== undefined && !bus.hasQuery("values.channels")) {
    bus.registerQuery({
      name: "values.channels",
      description: "Value channel bags the last evaluated frame published, by node id (§V275).",
      handler: (): ValueChannelsSnapshot => {
        const read = holder.sources.channels;
        return read === undefined ? { nodes: [] } : read();
      },
    });
  }

  if (holder.sources.project !== undefined && !bus.hasQuery("project.get")) {
    bus.registerQuery({
      name: "project.get",
      description: "The open project minus its graph: name, settings, assets (§V10).",
      handler: (_input, context): ProjectSnapshot => {
        const read = holder.sources.project;
        const revision = context.graph.revision;
        if (read === undefined) {
          throw new Error("project.get was registered without a project source.");
        }
        const project = read();
        return {
          projectId: project.projectId,
          name: project.name,
          schemaVersion: project.schemaVersion,
          settings: project.settings,
          assets: project.assets,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          revision,
        };
      },
    });
  }

  if (holder.sources.dirty !== undefined && !bus.hasQuery("project.dirty")) {
    bus.registerQuery({
      name: "project.dirty",
      description: "Whether the open project has changed since it was last saved or opened.",
      handler: (_input, context): ProjectDirtySnapshot => {
        const read = holder.sources.dirty;
        if (read === undefined) {
          throw new Error("project.dirty was registered without a source.");
        }
        return { dirty: read(), revision: context.graph.revision };
      },
    });
  }
}

/** Timing is unavailable rather than zero when nothing has been published (§V86). */
const EMPTY_METRICS: RuntimeMetricsSnapshot = Object.freeze({
  timingAvailable: false,
  framesRendered: 0,
  lastFrameIndex: null,
  frameGpuMs: null,
  passCount: 0,
  nodeCount: 0,
  prunedCount: 0,
  estimatedResourceBytes: null,
  memoryBudgetBytes: null,
  overBudget: false,
  droppedTimingFrames: 0,
});
