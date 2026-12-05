import { createRenderCanvasCapture } from "./render-canvas-capture.ts";
import { ControlsPane } from "@editor/controls/controls-pane.tsx";
import { TimelinePane } from "@editor/timeline/timeline-pane.tsx";
import { timelineShows } from "@editor/timeline/timeline-model.ts";
import { createParameterDragService } from "@editor/parameter-drag/parameter-drag-service.ts";
import { ParameterDragContext } from "@ui/controls/parameter-drag-context.ts";
import { ContextMenuHost } from "@editor/menus/index.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { scopeFromFrame } from "@domain/expressions/index.ts";
import type { ExpressionScope } from "@domain/expressions/index.ts";
import type { CompiledGraph } from "@compiler/index.ts";
import type { CommandResult, CommandStatus } from "@domain/types/commands.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { NodeId } from "@domain/types/ids.ts";
import { publishesValueChannels } from "@domain/types/node-definition.ts";
import { buildProjectFile, createIndexedDbSnapshotStore } from "@domain/project/index.ts";
import type { LoadProjectSuccess, SnapshotStore } from "@domain/project/index.ts";
import { HelpHost, OPEN_HELP_COMMAND } from "@editor/help/index.ts";
import { NodeInfoHost } from "@editor/inspect/index.ts";
import { SELECT_NODES_COMMAND } from "@editor/selection/select-created.ts";
import { primaryOf } from "@editor/selection/selection-order.ts";
import { KeymapProvider, KeymapWindowTarget } from "@editor/keymap/index.ts";
import type { KeymapDispatch } from "@editor/keymap/index.ts";
import type { KeymapEnvironment } from "@editor/keymap/index.ts";
import { ComponentLibrary, ExampleLibrary, useDocumentDirty } from "@editor/library/index.ts";
import type { ExampleProject } from "@editor/library/example-catalogue.ts";
import { CommandPalette } from "@editor/palette/index.ts";
import { ProblemsPanel, type ProblemAction } from "@editor/shader-editor/index.ts";
import { Button, ErrorBoundary, PopoverRoot, PopoverTrigger, PopoverContent } from "@ui/index.ts";
import topBarStyles from "./top-bar.module.css";
import { UnsavedChangesDialog } from "@ui/primitives/unsaved-changes-dialog.tsx";
import { AppRuntimeContext } from "./app-context.ts";
import { usePerDocument } from "./use-per-document.ts";
import { createAppRuntime } from "./app-runtime.ts";
import type { AppRuntime } from "./app-runtime.ts";
import type { AgentToolSurface } from "@agent/index.ts";
import { AppShell } from "./app-shell.tsx";
import { AgentPane, PerformancePane, ShaderPane } from "./dock-panes.tsx";
import { TerminalPane } from "./terminal-pane.tsx";
import { useTerminalClient } from "./use-terminal-client.ts";
import {
  OPEN_SETTINGS_COMMAND,
  PipelineHost,
  ProjectSettingsHost,
  starterPreferenceStore,
} from "@editor/inspect/index.ts";
import type { CookPolicyValue } from "@editor/inspect/index.ts";
import type { FrameRange, ProjectSettings } from "@domain/types/graph.ts";
import { projectFps, projectRange } from "@domain/types/graph.ts";
import { ComponentBar } from "./component-bar.tsx";
import { useComponentEditing } from "./use-component-editing.ts";
import { useProblems } from "./use-problems.ts";
import { GraphPane } from "./graph-pane.tsx";
import { createLookStore, createPreviewInterestStore, createPreviewOrbitStore } from "@editor/viewer/index.ts";
import type { GraphActions, PortDragOrigin } from "./graph-pane.tsx";
import type { GpuStatus } from "./gpu-status.ts";
import { sharedGpuProbe } from "./gpu-status.ts";
import { PANE_TITLES } from "./layout-storage.ts";
import type { LayoutStorage, PaneId } from "./layout-storage.ts";
import type { OpenPaneWindow } from "./pane-window.tsx";
import { NoticeStrip } from "./notices.tsx";
import type { Notice } from "./notices.tsx";
import { InspectorPane, LibraryPane, ViewerPane } from "./side-panes.tsx";
import { TimelineMetrics, TimelineReadout } from "./timeline-readout.tsx";
import { frameClockVerdict } from "@runtime/telemetry/frame-clock.ts";
import { TimelineScrubber } from "./timeline-scrubber.tsx";
import { TempoControl } from "./tempo-control.tsx";
import { projectBpm, projectTempoSource } from "@domain/tempo/project-tempo.ts";
import { TopBar } from "./top-bar.tsx";
import { FrameMsReadout } from "./gpu-readout.tsx";
import { useAgentSurface } from "./use-agent-surface.ts";
import { useMcpTransports } from "./use-mcp-transports.ts";
import { BridgeChip } from "@editor/agent/index.ts";
import { useAgentPorts } from "./agent-ports.ts";
import { usePulseFiring } from "./pulse-firing.ts";
import { useRuntimeCommands } from "./runtime-commands.ts";
import { createPreviewSinkStore } from "./preview-sinks.ts";
import { createDisplaySinkStore, mergeSinkStores } from "./display-sinks.ts";
import { usePerformWindows } from "./use-perform-windows.ts";
import { useAutosave } from "./use-autosave.ts";
import { useUnsavedGuard } from "./use-unsaved-guard.ts";
import { useStarterProject } from "./use-starter-project.ts";
import { useDesktopStart } from "./use-desktop-start.ts";
import { useDesktopTiming } from "./use-desktop-timing.ts";
import type { ExampleLinkOutcome, UnrunnableRestore } from "./use-starter-project.ts";
import { consumeExampleLink, currentExampleLink } from "./example-link-boot.ts";
import { lastOpenedStore } from "./last-opened.ts";
import { defaultSessionArea, findSessionRestore, readSessionPointer, writeSessionPointer, writeSessionSnapshot } from "./session-restore.ts";
import type { SessionArea, SessionPointer } from "./session-restore.ts";
import type { LastOpened } from "./last-opened.ts";
import { useGpuStatus } from "./use-gpu-status.ts";
import { useGpuRecovery } from "./use-gpu-recovery.ts";
import { useFrameLoop } from "./use-frame-loop.ts";
import { useFullscreenSurface } from "./fullscreen-commands.ts";
import { usePerformMode } from "./perform-mode.ts";
import { useAudioInput } from "./use-audio-input.ts";
import { useAudioTrack } from "./use-audio-track.ts";
import { absTimeSecondsOf } from "@domain/types/frame.ts";
import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import { createPointerSource } from "@runtime/execution/index.ts";
import { createValueHistoryStore } from "./value-history.ts";
import { instanceValueChannels } from "./instance-value-channels.ts";
import { useAnalyzeChannels } from "./use-analyze-channels.ts";
import { useModelInference } from "./use-model-inference.ts";
import { useGraphCompile } from "./use-graph-compile.ts";
import { compileHolderFor } from "./compile-command.ts";
import { LiveGraph } from "./live-graph.tsx";
import { canvasShows, controlsShow, inspectorShows } from "./use-live-graph.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import { useValueGraph } from "./use-value-graph.ts";
import { useMidiInput } from "./use-midi-input.ts";
import { useHarmonyAudio } from "./use-harmony-audio.ts";
import { transportHolderFor } from "./transport-commands.ts";
import { useOscBridge } from "./use-osc-bridge.ts";
import { useLaserBridge } from "./use-laser-bridge.ts";
import { useVisionBridge } from "./use-vision-bridge.ts";
import { phoneDoorNotices, usePhoneDoor } from "./use-phone-door.ts";
import { helperFactFrom, useRequirementDiagnostics } from "./use-requirement-diagnostics.ts";
import { pageHostFacts } from "@devices/host-shell.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import { useMediaSources } from "./use-media-sources.ts";
import { useFileReferences } from "./use-file-references.ts";
import { useArrivingFiles } from "./use-arriving-files.ts";
import { useScreenSources } from "./use-screen-sources.ts";
import { useMeshSources } from "./use-mesh-sources.ts";
import { useBodyMeshSources } from "./use-body-mesh-sources.ts";
import { useNativeInputs } from "./use-native-inputs.ts";
import { usePhoneCameras } from "./use-phone-cameras.ts";
import { useNativeOutputs } from "./use-native-outputs.ts";
import { useWhipOutputs } from "./use-whip-outputs.ts";
import { drainNativeViewerOutputs } from "./native-viewer-outputs.ts";
import { createMediaControlRegistry, useMediaCommands } from "./media-commands.ts";
import { useProject } from "./use-project.ts";
import { useRenderRange } from "./use-render-range.ts";
import type { RenderJobSettings } from "./use-render-range.ts";
import type { VideoFormatId } from "@runtime/export/index.ts";
import { RenderVideoDialog } from "./render-video-dialog.tsx";
import { AutosavesDialog } from "./autosaves-dialog.tsx";
import { PhotoMappingHost } from "./photo-mapping-host.tsx";
import { useFloatMapSources } from "./use-float-map-sources.ts";
// T949: the ONE synchronous answer to "is a take running", read per frame by the OSC pump.
import { renderRangeHolderFor } from "./render-range.ts";

/**
 * The composition root (T51, T139).
 *
 * This is the map of the system. Read top to bottom it says: there is ONE registry, ONE
 * document store, ONE command bus, ONE telemetry hub and ONE actor identity; every pane
 * receives them from one context; and every edit any pane makes — a dragged connection,
 * an inspector field, a hotkey, the palette, a library drop, a save, an open — becomes a
 * command on that bus (§V29). If a second mutation path is ever introduced, it will be
 * visible here as a second thing being constructed.
 *
 * ## What this file exists to prevent
 *
 * Every subsystem in this repo has passed its own suite while being unreachable from the
 * running app. The seam between a finished track and the product is nobody's task by
 * default, so it is this file's task by construction: the telemetry hub is built here,
 * fed here and read here; the node info popup is hosted here so all three of its routes
 * reach it; autosave is subscribed here because only here is the store; the project I/O
 * commands are registered here because only here is there a window to open a picker in.
 *
 * ## What is NOT here, on purpose
 *  - no timing source on the hub. Timing is a GPU timer span or it is nothing (§V86);
 *    the frame loop (T184, `useFrameLoop`) submits work, but a span only exists once
 *    the device reports timestamp-query (§V12), so the panel still says "unavailable"
 *    rather than showing a number nobody measured.
 *  - no GPU calls made directly. React encodes none (§V2); the device is acquired by the runtime
 *    adapter and only its capability report reaches this tree (§V12).
 *  - no per-frame data in the document. Node status and timings ride the runtime
 *    channel, which repaints one node instead of the tree (§V16).
 */

export interface AppProps {
  /** Injectable for tests; production builds one at mount. */
  runtime?: AppRuntime;
  /** Layout persistence override (`null` disables it). Defaults to `localStorage` (§V18). */
  storage?: LayoutStorage | null;
  /** Capability probe override, so a test can drive the WebGPU-missing path. */
  gpuProbe?: () => Promise<GpuStatus>;
  /**
   * Autosave storage factory. Defaults to the IndexedDB adapter, which answers
   * `undefined` where IndexedDB does not exist — that is surfaced, never swallowed.
   * MUST be stable across renders.
   */
  createSnapshotStore?: () => SnapshotStore | undefined;
  /**
   * §T1872b — where this page session remembers what it has open (`session-restore.ts`),
   * so a reload reopens it. Defaults to `sessionStorage`; `null` switches it off. A caller
   * that overrides `storage` gets none unless it passes one here: it has taken where this
   * app persists into its own hands, and a document reopened from the real `sessionStorage`
   * behind an injected store would be state from outside what it set up.
   */
  sessionArea?: SessionArea | null;
  /**
   * Notified when opening a project REPLACES the runtime. See `project-commands.ts` for
   * why opening rebuilds rather than mutating a store in place.
   */
  onRuntimeChange?: (runtime: AppRuntime) => void;
  /**
   * Notified with the agent tool surface this root constructs (T220).
   *
   * The surface is headless and has no other handle into the tree, so an adapter — a
   * WebMCP bridge, a test asserting that B12 stays closed — needs one place to take it
   * from. Same shape and same reason as `onRuntimeChange`.
   */
  onAgentSurface?: (surface: AgentToolSurface) => void;
  /** Window opener for a floated pane (§V97). Injectable so a test needs no popup. */
  openPaneWindow?: OpenPaneWindow;
}

const NO_DIAGNOSTICS: readonly RuntimeDiagnostic[] = [];
/** T1121: one identity, so "the backend has no plan" does not re-render the preview stack. */
const EMPTY_OUTPUTS: CompiledGraph["outputs"] = [];

function sameIds(a: readonly NodeId[], b: readonly NodeId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function App({
  runtime: providedRuntime,
  storage,
  gpuProbe,
  createSnapshotStore,
  sessionArea: providedSessionArea,
  onRuntimeChange,
  onAgentSurface,
  openPaneWindow,
}: AppProps = {}) {
  // The runtime is STATE, not a constant: opening a project replaces it wholesale.
  const [runtime, setRuntime] = useState<AppRuntime>(() => providedRuntime ?? createAppRuntime());
  // A runtime this component built is a runtime this component disposes; one handed in
  // by a caller is that caller's to dispose. Read when the effect RUNS, so the flag
  // describes the runtime the cleanup will actually be tearing down.
  const owned = useRef(providedRuntime === undefined);
  /**
   * Did the APP build the runtime it mounted with? Frozen at mount, unlike `owned`.
   *
   * The starter network turns on this (see `use-starter-project.ts`): a caller that hands
   * a runtime in has already chosen the open document, and a starter that replaced it
   * would be overruling the only party that knows what it is for.
   */
  const selfBooted = useRef(providedRuntime === undefined);
  /** The document instance the app came up on, for the same starter decision. */
  const bootDocumentIdentity = useRef(runtime.documentIdentity);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;

  /**
   * B172 follow-up — THE RUNTIME MUST SURVIVE `StrictMode`'s REHEARSAL TEARDOWN.
   *
   * `main.tsx` renders inside `<StrictMode>`, which in development mounts, tears down and
   * remounts every effect once. The runtime is a `useState` value, so React KEEPS it
   * across that rehearsal — and this cleanup used to dispose it on the way through. The
   * app then ran the rest of the session on a runtime whose `telemetry`, `flattened` and
   * `nodeRuntime` were already disposed: the hub's `schedule()` early-returns once
   * `disposed`, so its snapshot froze at the mount value and never flushed again.
   *
   * Measured, not inferred: on a fresh dev load `hub.noteFrame(999)` left
   * `framesRendered` at 0. The whole performance pane read `frames 0`, `No plan is
   * compiled` and `no GPU timer is attached` until a New/Open built a fresh runtime —
   * which is why per-pass GPU timing looked dead on first load even once it was wired.
   * Production is unaffected (StrictMode only double-invokes in development), but
   * development is where every session and the owner actually look.
   *
   * The disposal is DEFERRED by one task and cancelled only when the effect re-runs for
   * THE SAME runtime, which is exactly the rehearsal. A replacement runtime (New/Open)
   * re-runs with a different object, does not cancel, and the old one is still disposed;
   * a real unmount has nothing to cancel it. So nothing leaks a device to buy this.
   */
  const pendingDispose = useRef<{ target: AppRuntime; handle: ReturnType<typeof setTimeout> } | null>(
    null,
  );
  useEffect(() => {
    const pending = pendingDispose.current;
    if (pending !== null && pending.target === runtime) {
      clearTimeout(pending.handle);
      pendingDispose.current = null;
    }
    const disposeOnTeardown = owned.current;
    const target = runtime;
    return () => {
      if (!disposeOnTeardown) return;
      const handle = setTimeout(() => {
        if (pendingDispose.current?.handle === handle) pendingDispose.current = null;
        target.dispose();
      }, 0);
      pendingDispose.current = { target, handle };
    };
  }, [runtime]);

  // ---- view state the panes share --------------------------------------------------
  // Selection and hover are not document state — the graph models neither — but the
  // keymap resolves selection-driven command input against them (§T77).
  const [selection, setSelection] = useState<readonly NodeId[]>([]);
  /**
   * THE SELECTION AS OF NOW, for a key pressed before the next commit (T1671b's pass, item 5).
   *
   * `selection` above is what the panes RENDER from, and it lands one `App` commit after the
   * canvas reports a click. The keymap used to read that same state: a key pressed between
   * the click and the commit acted on the selection BEFORE the click. Measured: a click on
   * a node's name and `v` sent with nothing between them opened the viewer on the node
   * selected before, every time, at no load at all; on a loaded machine the gap is wide
   * enough for a hand (two specs failed on it, four tests in one run). The hover below is a
   * ref read at press time for the same reason. Written in the same call as the state, by
   * every writer of it, so the two never disagree for longer than that one commit.
   */
  const selectionNow = useRef<readonly NodeId[]>(selection);
  const writeSelection = useCallback((nodeIds: readonly NodeId[]) => {
    const next = sameIds(selectionNow.current, nodeIds) ? selectionNow.current : [...nodeIds];
    selectionNow.current = next;
    setSelection(next);
  }, []);
  /**
   * T1238 — HOVER IS A REF, NOT STATE. Nothing renders from it: its one reader is the
   * keymap, which resolves `inputFrom: "hoveredNode"` at PRESS time through the getter on
   * `environment` below. As state it re-rendered `App` on every node enter/leave, and
   * §T1235 measured that as the pan/zoom tail on chain-200 — ~40 `App` commits per
   * gesture as the canvas moved nodes under a stationary pointer, 14–17 per node drag —
   * each one a re-render of every pane. Same shape as §T1177's selection fix on the
   * canvas: ref + stable getter, read when a key is pressed.
   */
  const hoveredNodeRef = useRef<NodeId | null>(null);
  const onHoveredNodeChange = useCallback((nodeId: NodeId | null) => {
    hoveredNodeRef.current = nodeId;
  }, []);
  const [portDrag, setPortDrag] = useState<PortDragOrigin | null>(null);
  const [rejection, setRejection] = useState<readonly RuntimeDiagnostic[]>(NO_DIAGNOSTICS);
  /** A pane the browser refused to open a window for (§V97). It is docked again. */
  const [floatBlocked, setFloatBlocked] = useState<PaneId | null>(null);
  const actionsRef = useRef<GraphActions | null>(null);

  const onSelectionChange = writeSelection;

  /**
   * A node created by a pane that is NOT the canvas — placing a component instance, and
   * saving a selection as one — becomes the canvas selection.
   *
   * `onSelectionChange` is the wrong door for it and had been all along: this state is the
   * REPORT the canvas makes, not a way to drive it, so the two callers below set the
   * inspector's idea of the selection while React Flow kept drawing the old one, and the
   * next click on the canvas overwrote it. `graph.selectNodes` reaches the mounted canvas
   * (§V101, §V78), which then reports back through `onSelectionChange` above — one
   * direction, one authority.
   */
  const selectNodes = useCallback(
    (nodeIds: readonly NodeId[]) => {
      void runtime.bus.execute(
        SELECT_NODES_COMMAND,
        { nodeIds: [...nodeIds] },
        runtime.invocation,
      );
    },
    [runtime.bus, runtime.invocation],
  );

  const onPortDragChange = useCallback((next: PortDragOrigin | null) => {
    setPortDrag((previous) => (previous === next ? previous : next));
  }, []);

  const clearPortDrag = useCallback(() => setPortDrag(null), []);

  const graphActions = useCallback(() => actionsRef.current, []);

  /**
   * WHERE THE EDITOR IS (T423, §V82). Empty path = the root document, which is the only
   * state this had before the component editor existed.
   *
   * Only the canvas and the inspector move: `compile`, the frame loop, the viewer and the
   * transport all keep reading `runtime.bus`, because the project keeps rendering while
   * you walk around inside it. `editing.runtime` is the same runtime with its bus swapped
   * for the component session's, handed to those two panes through the context they
   * already read it from.
   */
  const editing = useComponentEditing(runtime);
  const insideComponent = editing.insideComponent;

  /**
   * A refused gesture must say so. The bus rejects an illegal connection (§V13) or a
   * stale patch (§V33) with diagnostics; without this they would vanish and the user
   * would see an edit that simply did not happen.
   */
  const onPatchResult = useCallback((result: CommandResult<"graph.applyPatch">) => {
    // A shared empty array, so a stream of successful edits does not churn state.
    setRejection(result.status === "applied" ? NO_DIAGNOSTICS : result.diagnostics);
  }, []);

  /**
   * The same promise, for every OTHER route to the bus (§V288, B48/T392).
   *
   * `onPatchResult` has said this for the canvas since T51, and nothing said it for a
   * KEY or a BUTTON: the command rejected with a named diagnostic and the promise was
   * dropped on the floor. That is what made B48 read as a broken app rather than an
   * unavailable feature — `space` on a machine with no WebGPU refuses for a good reason,
   * stated in the handler, and the user never saw a word of it.
   *
   * Deliberately generic. Every hotkey refusal lands here, not just transport's: the
   * fullscreen command already refuses when the browser has no Fullscreen API, and
   * `runtime.resetFeedback` when there is no backend, and both were equally silent.
   */
  const reportRefusal = useCallback((result: { status: CommandStatus; diagnostics: RuntimeDiagnostic[] } | null) => {
    if (result === null || result.status === "applied" || result.status === "validated") return;
    if (result.diagnostics.length === 0) return;
    setRejection(result.diagnostics);
  }, []);

  // VN63: a parameter's name drags a reference; a drop on another parameter pastes it.
  const parameterDrag = useMemo(
    () => createParameterDragService({ bus: runtime.bus, invocation: runtime.invocation, onRefused: setRejection }),
    [runtime],
  );

  const onKeyDispatch = useCallback(
    (dispatch: KeymapDispatch) => {
      if (dispatch.status !== "dispatched") return;
      void dispatch.run.then(reportRefusal);
    },
    [reportRefusal],
  );

  // ---- device, compile, diagnostics -------------------------------------------------
  const probe = gpuProbe ?? sharedGpuProbe;
  const status = useGpuStatus(probe);
  const capabilities = status.kind === "ready" ? status.capabilities : null;
  /**
   * T252 (§V158): one store links the preview scheduler's kept set to the compiler's
   * preview sinks — what is watched is what materializes, and nothing else renders.
   *
   * PER DOCUMENT (T733, B106). The set is keyed `${nodeId}:${portId}` and removals wait a
   * second (§T620's grace, so a pan that sweeps a node off screen and back does not
   * recompile twice) — which means that for a second after every load the compiler is
   * handed the CLOSED project's watch list. Names that the new document does not have
   * produce `compiler/sink-unknown`; names it does have get materialized because a
   * project the user closed was looking at them. On the owner's own pair that is eleven
   * shared ids. A grace period is the right rule inside one document and has no meaning
   * across two: the previous document's tiles are not coming back.
   */
  const previewSinks = usePerDocument(runtime.documentIdentity, createPreviewSinkStore);
  // §T1391b: which Window Outs have an open perform window — they render only then.
  const displaySinks = usePerDocument(runtime.documentIdentity, createDisplaySinkStore);
  /* §T1732b: the LOOKS — an orbit around a picture drawn through a camera, which asks the
     compile for a second drawing of its renderer while it is moved off the camera. Shared by
     the tiles and the viewer (one picture, one look), view state, per document. */
  const looks = usePerDocument(runtime.documentIdentity, createLookStore);
  // §T1809b: which WHIP Outs are publishing — they render only then (the pump writes it).
  const streamSinks = usePerDocument(runtime.documentIdentity, createDisplaySinkStore);
  const compileSinks = useMemo(
    () =>
      mergeSinkStores(mergeSinkStores(mergeSinkStores(previewSinks, displaySinks), streamSinks), {
        get: () => looks.sinks,
        subscribe: looks.subscribeSinks,
      }),
    [previewSinks, displaySinks, streamSinks, looks],
  );
  /* T379 — ONE inspection-orbit store, shared by the graph pane's tiles and the viewer
     pane: both surfaces show the SAME preview target per node (the tile's request is
     what renders it), so one camera per node is the truthful model — a viewer drag and
     a tile drag move the same picture. Still view state, still per document (§V255). */
  const previewOrbits = usePerDocument(runtime.documentIdentity, createPreviewOrbitStore);
  /* T756: the viewer's preview INTEREST — which node it is presenting — consumed by the
     graph pane's one request assembler as a pin, so a hidden tile keeps rendering while
     the viewer looks at it. */
  const previewInterest = usePerDocument(runtime.documentIdentity, createPreviewInterestStore);
  const backend = status.kind === "ready" ? status.backend : undefined;

  /*
   * T1525b: what the CPU readers outside the plan resolve their nodes' OWN parameters with —
   * the compile's channel resolver (read late: the compile is built below, from these
   * readers' channels) and the runtime's flattening, whole — its morph index, the one the
   * plan and the value graph resolve with (§T1524b), and its instances (§T1551b).
   */
  const liveReads = {
    registry: runtime.registry,
    channels: () => compileRef.current.channels,
    flattening: () => runtime.flattened.current(),
  };

  /**
   * B25/T305 — the CPU half of Analyze, constructed. Before this, `createAnalyzeChannels`
   * had exactly one construction site in the tree (its own GPU test), so an Analyze node
   * published no channel and the image→parameter loop was not closed in the product.
   *
   * It is built ABOVE the compile because the compile consumes its resolver, and it reads
   * the backend through a ref so a device-loss rebuild does not lose the latest values.
   */
  // T645: the third argument is §V329's staleness sink — the graph canvas's own per-node
  // channel, the same one the telemetry hub mirrors `gpuMs` into. One channel, not two.
  const analyze = useAnalyzeChannels(backend, runtime.registry, runtime.nodeRuntime, liveReads);
  /**
   * T942 tier 3 — the session's ONE device attachment, constructed. It dials NOTHING on
   * mount unless this tab already paired in this browser session (T925's memory), and the
   * helper it reaches binds loopback only; with no helper running every `oscIn` publishes
   * its declared rests and the document renders, degraded and saying so (§T715, §T948).
   * Built above the depth seam since B232: a model the browser cannot fetch comes through it.
   */
  const osc = useOscBridge();
  // T385/T715: the depth seam, beside analyze because it is the same shape — a CPU half
  // outside the plan feeding a GPU half inside it (§V585).
  const depth = useModelInference(backend, runtime.nodeRuntime, runtime.bus, {
    client: osc.deviceClient,
    paired: helperFactFrom(osc.state) === "paired",
  }, liveReads);

  /**
   * B27/T305 — the value graph, constructed. `createValueGraphSession` had no caller, so
   * value EDGES, `valueEvaluate` and every stateful stage were dead in the product:
   * `mouse1 → lag1 → param` did nothing and the `stateful.reset` declarations pointed at
   * nothing. (T238's single-channel shorthand WAS live, so an LFO always worked — the bug
   * is smaller than "the value graph does nothing" and still real.)
   */
  /**
   * T942 tier 1 — the session's ONE Web MIDI access, constructed. It asks for NOTHING on
   * mount: `request()` runs from the MIDI section's button and nowhere else, because
   * Chrome has prompted for all Web MIDI since 124 and a prompt on load is §V476's ambush
   * applied to every document rather than to one example.
   */
  // T1786b: MIDI realtime (clock, start, continue, stop) goes to the project tempo.
  const midi = useMidiInput({ onRealtime: runtime.tempo.midiRealtime });

  /**
   * T950 — the laser pump, §T1005's second registered emission site. In this build it
   * constructs no transport at all (the mechanism, not a policy — see the hook), so
   * what it contributes is the honest per-node status in the problems pane: the
   * refusal sentence when a take blocks emission, "simulation only, no driver yet"
   * when live.
   */
  const backendRef = useRef<LoomBackend | null>(null);
  backendRef.current = backend ?? null;
  const laser = useLaserBridge({
    // ONE device attachment per tab (the bridge's own exclusivity): the laser rides
    // the OSC hook's client rather than dialing a second, refused connection.
    deviceClient: osc.deviceClient,
    backend: () => backendRef.current,
    bus: runtime.bus,
  });
  // T1029: the Person Mask's CPU half — Apple Vision over the same shared client.
  const vision = useVisionBridge({
    scope: runtime.bus,
    deviceClient: osc.deviceClient,
    backend: () => backendRef.current,
    // T1067: the FLAT document, so a coverage spent inside a component resolves too.
    graph: () => runtime.flattened.current().graph,
    ...liveReads,
  });
  // T1396b: the phone door — published Panels to phones on the LAN, over the same client.
  // T1495b: it follows the attachment, so a helper started after the ask still opens it.
  const phoneDoor = usePhoneDoor({
    deviceClient: osc.deviceClient,
    bus: runtime.bus,
    invocation: runtime.invocation,
    attached: osc.state.kind === "attached" || osc.state.kind === "listening",
  });

  /**
   * The value graph's external channels are a MERGE of FOUR now (§T976), and the order
   * still does not matter because no two namespaces can collide:
   *
   *   MIDI       only `midi:` names        (CHECKS the prefix, §V665)
   *   OSC        only `osc:` names         (CHECKS the prefix, §V665)
   *   analyze    a bare node NAME, which can begin with neither and contains no `:`
   *   inference  `<nodeName>:<field>` — a colon, a name it is currently TRACKING on the
   *              left, and one of five known fields on the right; anything else is
   *              `undefined` rather than 0, so `depth1:lagFrmes` stays an unknown channel
   *
   * Stated rather than relied on: a resolver that answered for everything would silently
   * shadow the others, which is why each is written to refuse first.
   */
  const bodyResolverRef = useRef<ChannelResolver>(() => undefined);
  const externalChannels = useCallback<ChannelResolver>(
    (channel, context) =>
      midi.resolver(channel, context) ??
      osc.resolver(channel, context) ??
      analyze.resolver(channel, context) ??
      // §T976: inference answers `<nodeName>:ready | :lagFrames | :delaySeconds | :fps |
      // :realtimeFactor`. LAST, and it can be: it is the only one of the four that
      // requires a colon AND a tracked node name on the left of it, so it cannot shadow
      // anything. Publishing the timing is what lets a downstream lerp be DRIVEN by the
      // measured lag instead of guessing it with a constant.
      depth.resolver(channel, context) ??
      // T1067: the vision seam's channels (`mask1:coverage`), same shape as depth's and
      // equally shadow-proof. Absent from this chain, E52's spent coverage was a
      // PARAMETER ERROR on every machine without a paired helper instead of a dim room.
      vision.resolver(channel, context) ??
      // T1891b: a Body Mesh In's stream (`body_dancer:generation`): a colon, a tracked node
      // name and one of its nine channel names, so it shadows nothing. Through a ref: the
      // hook that answers is built below, from the compile this resolver feeds.
      bodyResolverRef.current(channel, context),
    [analyze.resolver, depth.resolver, midi.resolver, osc.resolver, vision.resolver],
  );

  const valueGraph = useValueGraph(runtime, externalChannels);

  /**
   * The rolling window every value node plots in its body (T344, §V275).
   *
   * Filled from the SINGLE evaluation the value graph already performs, at the same point,
   * with the same numbers a driven parameter reads. Never a second evaluation: a stateful
   * stage evaluated twice per frame would advance twice, so a Lag would run at double rate
   * purely because someone was looking at it.
   *
   * Analyze is the one channel that does not come from the value graph — it is a GPU
   * readback (T305), one frame late by contract (§V144) — so it is sampled through the
   * analyze resolver rather than invented here.
   */
  const valueHistory = useMemo(() => createValueHistoryStore(), []);
  useEffect(() => () => valueHistory.dispose(), [valueHistory]);

  const sampleValueHistory = useCallback(
    (frame: FrameEvaluationInput) => {
      // T615: the FLATTENED document, and the bags keyed by FLAT NODE ID.
      //
      // Both halves matter. The flat document is what brings a value node inside a
      // component into the window at all — a root node's flat id IS its document id, so
      // every existing plot is untouched. The id key is the hazard: B41's
      // `withUniqueNames` makes an instance's inner label depend on what else is in the
      // document, so adding a root node called `wob` renames instance 1's `wob` to `wob1`
      // and shifts the rest along. A name-keyed lookup would then quietly draw a
      // different instance's trajectory. Ids do not move.
      const flattened = runtime.flattened.current();
      const graph = flattened.graph;
      const bags = valueGraph.channels();
      const live = new Set<NodeId>();
      for (const [nodeId, node] of Object.entries(graph.nodes)) {
        // T438 (§V316): sample every DECLARED channel publisher — audio keeps its
        // history from the "input" shelf; a camera never had a channel to sample.
        if (!publishesValueChannels(runtime.registry.get(node.type))) continue;
        live.add(nodeId);
        const bag = bags.get(nodeId);
        if (bag !== undefined) {
          /*
           * T495: the ABSOLUTE clock, not the timeline one, because this stamp is read by
           * exactly one thing — the function plot's playhead — and the curve it marks is
           * evaluated against `absTimeSecondsOf`. The LFO is free-running by design (a
           * timeline lap must not snap its phase), so on `frame.timeSeconds` the marker
           * ran on a clock the curve did not: at frame 0 of a lap the dot sat at the
           * curve's left edge while the node read 0.951. The VALUE was right and the
           * picture of it was keyed to the wrong clock.
           *
           * `absTimeSecondsOf` falls back to `timeSeconds` when the transport publishes no
           * absolute clock, so an unbounded timeline keeps exactly the numbers it had.
           */
          valueHistory.push(nodeId, bag, absTimeSecondsOf(frame));
          continue;
        }
        // Analyze is the exception: its value is a GPU readback published under the
        // node's NAME (§V144), and in the flat document that name is the uniqued one —
        // the same one `analyzeChannelEntries` tracked from this same graph.
        const name = node.label;
        if (name === undefined) continue;
        const measured = analyze.resolver(name, { frame } as never);
        if (typeof measured === "number") valueHistory.push(nodeId, { value: measured }, absTimeSecondsOf(frame));
      }
      /*
       * T1297: the COMPONENT INSTANCES, which the loop above cannot see.
       *
       * Flattening deleted them, so `graph.nodes` has no entry to iterate and no ring was
       * ever written under an instance's id — while its synthesized definition does carry
       * `value` outputs, so the pane drew a plot that said "no signal yet" for the life of
       * the document. Redirected through `instanceOutputs`, the same map a sink pinned on
       * an instance has always been redirected through, and off the SAME `bags` the loop
       * above reads (§V275: one evaluation per frame, never a second one for a display).
       *
       * An instance whose publishers are all silent yields no entry, so it never joins
       * `live` and `retain` drops its ring — absence reads as absence (§V91), not as the
       * window it had when its inner node was muted.
       */
      for (const instance of instanceValueChannels(flattened, runtime.registry, bags)) {
        live.add(instance.nodeId);
        valueHistory.push(instance.nodeId, instance.channels, absTimeSecondsOf(frame));
      }
      // A deleted node frees its ring rather than holding a window nobody can see.
      valueHistory.retain(live);
    },
    [analyze, runtime, valueGraph, valueHistory],
  );

  /**
   * THE pointer (T324, B30, §V182, §V236).
   *
   * `PointerSource.set` had no caller: the frame loop created its own instance, nothing
   * outside that file could reach it, and so `FrameEvaluationInput.pointer` was a frozen
   * zero — every shader reading the shared block's pointer got (0,0), and Mouse, the only
   * wirable value source, read that same zero. Built here so the ONE surface that publishes
   * and the loop that samples hold the same object.
   */
  const pointer = useMemo(() => createPointerSource(), []);

  /**
   * T551: the whole APP as a fullscreen surface — the owner's "use the whole screen
   * without the browser bar in the way". The document element IS the app here (this is
   * the main window; a floated pane fullscreens through its own published viewer
   * surface, §V97), so no ref plumbing: the shell fills the screen, Escape returns,
   * and nothing persists — fullscreen is session state, not document state.
   */
  const appFullscreenSurface = useCallback(
    () => (typeof document === "undefined" ? null : document.documentElement),
    [],
  );
  useFullscreenSurface(runtime.bus, appFullscreenSurface, "app");

  /**
   * The cook policy, CONSTRUCTED (T326, B32, §V157).
   *
   * `setCookPolicy` had no production caller, so T254's static-plan gate was unreachable
   * and the backend sat on its `"always"` default forever — a gate that shipped, was
   * tested, and could not be entered.
   *
   * It defaults to ALWAYS, and the reason has CHANGED since this was written. The
   * one-frame lag that made "auto" unsafe is fixed (T340): values are pushed before the
   * encode that carries them, and `cook-parity.test.ts` holds §V157's real oracle — the
   * value visible at every frame index, identical under both policies.
   *
   * What remains is not a defect but a DECISION. Turning the gate on for everyone changes
   * what every project does per frame, and the evidence for it is the example census
   * (T254: E1 13%, E2-E4 0%, E5 100%, E6 17%, E7 25%) rather than one measured graph. So
   * the switch ships reachable and defaults to the behaviour the product already had;
   * §V157 keeps it forever either way, as the bisect for "is it cooking?".
   */
  /**
   * Project settings (T266). The dialog holds no settings state — every edit leaves
   * through `project.setSettings`, which classifies it per field (§V178) so a target-fps
   * change costs no recompile while a resolution change does. Whether it is OPEN is not
   * here either: T359 moved that behind `ui.openSettings` (§V307).
   */
  const onSettingsChange = useCallback(
    (patch: Partial<ProjectSettings>, label: string) => {
      void runtime.bus.execute("project.setSettings", { settings: patch, label }, runtime.invocation);
    },
    [runtime],
  );

  /**
   * T1329b — the pane-resize GESTURE, handed to the backend so it can hold its surfaces.
   *
   * Through the ref rather than `backend` directly: the callback is handed to the shell
   * once and must not change identity on a device rebuild, and a hold armed against a
   * backend that has since been replaced would never be released on the live one.
   */
  const onResizeGesture = useCallback((active: boolean) => {
    backendRef.current?.setSurfaceResizeHold(active);
  }, []);

  const [cookPolicy, setCookPolicy] = useState<CookPolicyValue>("always");
  useEffect(() => {
    backend?.setCookPolicy(cookPolicy);
  }, [backend, cookPolicy]);

  /**
   * The channel ladder, in order (first non-undefined wins).
   *
   * Analyze is a MEASUREMENT of the running program; the value graph is a computation
   * about it; `graphChannelResolver`, inside `useGraphCompile`, is the shorthand behind
   * both. Names are unique per document (§V129/T221) so they never actually collide —
   * the order states which KIND of answer outranks which, not a tiebreak.
   */
  const driverChannels = useMemo(
    /* T1067 — the WHOLE external chain, not analyze alone: `externalChannels` already
       composes analyze → midi → osc → depth → vision in the ranked order above, and
       every member is colon-gated so nothing here can shadow a value-graph name. With
       only analyze in this list, `op('mask1').chan.coverage` — the exact channel E52
       SPENDS — failed as "publishes no channel" in every expression, on every machine:
       the seam published it and the expression engine had no road to it. */
    () => [externalChannels, valueGraph.resolver],
    [externalChannels, valueGraph.resolver],
  );
  /**
   * T1340b — the machine, as this page can honestly establish it. The helper's fact comes
   * from the device bridge's own state, which has THREE values and not two: on load, and
   * whenever nothing has asked for a device, it is `idle` — NOT PROBED — and that maps to
   * `unknown`, never to "the helper is not running" (§V986).
   */
  const hostFacts = useMemo(() => pageHostFacts(helperFactFrom(osc.state)), [osc.state]);
  /**
   * T1340b — "this node cannot run on this machine", as a REAL diagnostic. It joins both
   * lists below, so the node's badge, the problems pane and the dock's warning tally all
   * count the same warning rather than each drawing a lookalike.
   */
  const requirements = useRequirementDiagnostics(runtime, hostFacts);
  const sessionNodeDiagnostics = useMemo(
    () => [...vision.diagnostics, ...depth.diagnostics, ...laser.diagnostics, ...requirements],
    [vision.diagnostics, depth.diagnostics, laser.diagnostics, requirements],
  );
  const projectRenderDefaults = useCallback((): RenderJobSettings => ({
    resolution: runtime.settings.outputResolution,
    outputFps: projectFps(runtime.settings),
    range: projectRange(runtime.settings),
  }), [runtime.settings]);
  const [renderJobSettings, setRenderJobSettings] = useState<RenderJobSettings>(projectRenderDefaults);
  useEffect(() => {
    setRenderJobSettings(projectRenderDefaults());
  }, [projectRenderDefaults, runtime.documentIdentity]);
  const renderCompileSettings = useMemo(
    () => ({ ...runtime.settings, outputResolution: renderJobSettings.resolution }),
    [renderJobSettings.resolution, runtime.settings],
  );
  const compile = useGraphCompile(
    runtime,
    capabilities,
    // §T1391b: the scheduler's preview sinks plus the display sinks of open perform windows.
    compileSinks,
    driverChannels,
    sessionNodeDiagnostics,
    renderCompileSettings,
  );
  const recovery = useGpuRecovery(status.kind === "ready" ? status.backend : null);

  // The tracked set is a function of the DOCUMENT (which nodes are Analyze) and of the
  // PLAN (whether the reduction buffer was actually allocated), so it is re-derived where
  // both are known — after every compile, never per frame.
  useEffect(() => {
    // T615: the FLAT document. `analyzeChannelEntries` on the raw one returned [] for an
    // Analyze inside a component, so the reduction buffer the plan had ALLOCATED was
    // never read back and the channel never published — the CPU half missing, the GPU
    // half present, and no diagnostic anywhere.
    analyze.track(compile.flatGraph, compile.compiled);
    depth.track(compile.flatGraph, compile.compiled);
    vision.track(compile.flatGraph, compile.compiled);
  }, [analyze, depth, vision, compile.flatGraph, compile.compiled]);

  /**
   * `BackendStatus.lastBuild` → the hub (T41, T143).
   *
   * Reuse accounting for the most recent STRUCTURAL build: which resources and effects
   * were carried rather than recreated (§V62b). `useFrameLoop` below is what actually
   * calls `backend.compile()` (T184); this reads whatever that produced off the backend's
   * own status, so the panel lights up without anyone having to remember this file
   * exists. Re-read on every backend report, since a rebuild after device loss is
   * exactly a structural build (§V23).
   */
  useEffect(() => {
    runtime.telemetry.setBuild(backend?.status.lastBuild ?? null);
    // T278: the OBSERVED half of the readback budget. The plan half says what the graph
    // asks for per frame; this says what has actually crossed the bus. Null when there is
    // no backend — nobody is counting, which is not the same as "none happened" (§V7).
    runtime.telemetry.setReadbacksPerformed(backend?.status.readbacks ?? null);
  }, [backend, recovery.diagnostics, runtime]);

  /**
   * B172 (§V12, §V469, T163) — THE BACKEND'S GPU TIMER → THE HUB. The line that was
   * missing for the entire life of the feature.
   *
   * B172 fixed the device REQUEST: `gpu-host.ts` negotiates `timestamp-query`, the device
   * grants it, `capabilities.timestampQuery` reads true, `vgpu-backend` creates the timer
   * and attaches a span to every encoded pass. All of that worked on the owner's Mac and
   * none of it was visible, because `attachTimingSource` had NO product call site: its
   * only callers were `hub.test.ts` and `cost.test.ts`, which attach a working fake and
   * assert spans flow — a green suite proving a path nothing in the app ever walked. The
   * hub kept its `NO_PASS_TIMING` default, `timingAvailable` was false on a device that
   * had the feature, and the panel said the adapter had withheld it (§V272, again).
   *
   * The source carries the ASK as well as the GRANT so the "unavailable" copy can name
   * which fact is false instead of guessing at the machine (§V469, `timing-note.tsx`).
   */
  useEffect(() => {
    if (backend === undefined || capabilities === null) return;
    return runtime.telemetry.attachTimingSource({
      timestampQuery: capabilities.timestampQuery,
      timestampQueryRequested: capabilities.timestampQueryRequested === true,
      onPassTimings: (listener) => backend.onGpuTimings(listener),
      // T1295: the frames that will never report, so the frame figure can say it is partial.
      onTimingsDropped: (listener) => backend.onGpuTimingsDropped?.(listener) ?? (() => {}),
    });
  }, [backend, capabilities, runtime]);

  /**
   * T256 (§V86, §V844) — THE CPU HALF, WIRED THE SAME DAY AS THE GPU HALF.
   *
   * `attachCpuTimingSource` had no product call site either, forty lines from
   * `attachTimingSource` in the same interface, and `cost by category` read
   * `cpu  unavailable` on every row for the life of T256. The lesson this pair cost:
   * WHEN A GATE CATCHES ONE UNFED SEAM, ENUMERATE ITS SIBLINGS IMMEDIATELY — the GPU one
   * was found and fixed without anyone looking up the file.
   *
   * `available` is true because a backend exists and encodes: this measurement is CPU
   * encode time and needs no device feature, unlike the GPU half (§V12). Its numbers are
   * small and that is the point — a pass that is cheap to encode and expensive to run is
   * exactly what the pair exists to show, and §V86 keeps them in separate columns.
   */
  useEffect(() => {
    if (backend === undefined) return;
    return runtime.telemetry.attachCpuTimingSource({
      available: true,
      onCpuTimings: (listener) => backend.onCpuTimings(listener),
    });
  }, [backend, runtime]);

  /**
   * T1604b — THE THIRD SIBLING: who is looking decides how the frame is encoded.
   *
   * A run of a node's draws is one device render pass by default, with one GPU span its
   * passes share. The performance panel shows a figure per pass, so while it is open it
   * holds a demand on the hub (`demandPassDetail`), and this is where that demand reaches
   * the backend: one pass per draw while anyone holds one. Without this call the panel
   * would ask and nothing would answer.
   */
  useEffect(() => {
    if (backend === undefined) return;
    return runtime.telemetry.attachPassDetailSwitch((exact) => backend.setExactPassTiming?.(exact));
  }, [backend, runtime]);

  // The frame loop (T184): the only caller of `backend.loop()` in the app. Without it
  // the compiler, the backend and the renderer each pass their own suite while zero
  // frames are ever submitted — see `use-frame-loop.ts`.
  // T259/§V163 — `compile.animate` is non-null only when the document has an animated
  // parameter, so a static project pays nothing per frame.
  /**
   * T264/§V135 — a Movie File In or a Webcam node is black until something registers a
   * source behind it. This is that something; the node contract already says a node with
   * no source shows black, and a denied camera reports rather than throwing.
   */
  // T312: the resolved sizes, so a generated source (Text) draws at the node's target
  // extent rather than the project resolution.
  /**
   * T493 — where `media.cue` and `media.reload` find a node. Created here because BOTH
   * media hooks publish into it: the movie node and the audio file node are two doors on
   * one capability, so one command reaches either without knowing which.
   */
  const mediaControls = useMemo(() => createMediaControlRegistry(), []);
  useMediaCommands(runtime.bus, mediaControls);
  const fileReferences = useFileReferences(compile.flatGraph);
  const floatMaps = useFloatMapSources(backend, fileReferences.graph, compile.compiled);
  // T1519b: a file arriving (open, import, paste) that does not open in this browser.
  const unopenedFiles = useArrivingFiles(runtime);
  const fileGraphRef = useRef(fileReferences.graph);
  fileGraphRef.current = fileReferences.graph;
  // T1397b: phones sending their cameras over the phone door — a Webcam whose device is
  // `phone:<name>` opens through this rather than getUserMedia.
  const phoneCameras = usePhoneCameras({ deviceClient: osc.deviceClient, door: phoneDoor.state });
  // The Phone popover lists which phones are sending, beside the door's own state.
  const phoneView = useMemo(() => ({ ...phoneDoor, cameras: phoneCameras.feeds }), [phoneDoor, phoneCameras.feeds]);
  const media = useMediaSources(
    runtime,
    backend ?? null,
    // T615: the FLAT document — the same class of gap as the value graph. A movie or a
    // text node inside a component was never opened, because nothing ever saw it; and
    // the plan's external-texture source id is the FLAT node id, which is the id the
    // element has to be registered under for the upload to land.
    fileReferences.graph,
    compile.compiled,
    undefined,
    mediaControls,
    phoneCameras.opener,
  );
  const nativeInputs = useNativeInputs(runtime, backend ?? null, compile.flatGraph, compile.compiled);
  const screenCapture = useScreenSources(runtime, backend ?? null, compile.flatGraph);
  // T1353b: Mesh File In — reads the file, feeds its buffers, writes its measured size.
  const meshes = useMeshSources(runtime, backend ?? null, fileReferences.graph);
  // T1891b: Body Mesh In — HMR Studio's live body, fed into its buffers, its facts measured.
  const bodies = useBodyMeshSources(runtime, backend ?? null, compile.flatGraph, compile.compiled, liveReads);
  bodyResolverRef.current = bodies.resolver;

  // T214/§V125: an expression on a pulse parameter fires it on its rising edge. The
  // watcher needs a frame, so it rides the frame loop's observer seam.
  const compileRef = useRef(compile);
  compileRef.current = compile;
  // T628: the pulse watcher reads driven parameters through the compile's own resolver
  // (§V61) — without it an LFO wired to a reset pulse never fires.
  const pulses = usePulseFiring(runtime, runtime.invocation, () => compileRef.current.channels);

  /**
   * The frame observer, shared (T214, T305).
   *
   * Two riders, both needing a frame and neither producing a uniform value: the pulse
   * watcher fires on a rising edge, and Analyze queues its between-frames readback. One
   * seam rather than two parameters, so a third rider is a line here and not another
   * argument on the frame loop.
   */
  // T1530b: the perform windows' observer, through a ref — that hook is built below, from
  // the frame loop this observer is handed to.
  const performObserveRef = useRef<(frame: FrameEvaluationInput) => void>(() => {});
  // T2026b: and the desktop app's unattended start, which waits for a frame of what it opened.
  const startObserveRef = useRef<() => void>(() => {});
  const observeFrame = useCallback(
    (frame: FrameEvaluationInput) => {
      pulses.observe(frame);
      analyze.observe(frame);
      depth.observe(frame);
      vision.observe(frame);
      performObserveRef.current(frame);
      startObserveRef.current();
      // T619: the hub's frame counters. `noteFrame` existed since T41 with ZERO product
      // callers (§V220's shape again) — so `get_runtime_metrics` told every agent
      // framesRendered: 0 while the header showed 30fps, and the per-node "frames"
      // readout never moved. The observer seam is exactly the documented home
      // ("from FrameDriver.onFrame", telemetry/index.ts).
      runtime.telemetry.noteFrame(frame.frameIndex);
    },
    [analyze, depth, vision, pulses, runtime],
  );
  // T414: the session's one audio capture, driven by audioIn nodes in the document.
  const audioInput = useAudioInput(
    // T615: the FLAT document, for the same reason — an `audioIn` inside a component
    // declared a capture nothing opened.
    () => fileGraphRef.current,
    runtime.registry,
    mediaControls,
    // T1229: the grid a bound file is pre-analysed on — the same rate the track below records at.
    () => projectFps(runtime.settings),
    // T1524b / §T1559b: that same flattening, whole — a fading volume or speed follows the
    // fade, and an `op('<instance>').chan.<c>` on a transport parameter reads the instance.
    () => runtime.flattened.current(),
  );
  // T452: the recorder WRAPS that read, so the track holds what the engine actually saw.
  const audioTrack = useAudioTrack({
    bus: runtime.bus,
    source: audioInput.read,
    hasSource: () => audioInput.status().kind === "live",
    provenance: audioInput.detector,
    fps: projectFps(runtime.settings),
    name: () => project.fileName ?? runtime.project.name,
  });
  const harmonyAudio = useHarmonyAudio({
    graph: () => fileGraphRef.current,
    registry: runtime.registry,
    documentKey: runtime.documentIdentity,
    flattening: () => runtime.flattened.current(),
  });
  const frameLoop = useFrameLoop({
    now: harmonyAudio.now,
    authoritativeClock: harmonyAudio.ownsClock,
    bus: runtime.bus,
    tempo: runtime.tempo,
    backend: backend ?? null,
    audio: audioTrack.read,
    compiled: compile.compiled,
    // Render resolution is session state: the plan, camera aspect and FrameU.resolution
    // must describe the same target while a take override is active. Rate/range remain
    // the project's, so this does not retime the composition.
    settings: renderCompileSettings,
    animate: compile.animate,
    // Before `animate` reads the channels, every rendered frame (§V179, §V155).
    advanceChannels: (inputs) => {
      valueGraph.evaluate(inputs);
      harmonyAudio.sync(
        inputs.frame,
        valueGraph.resolver,
        transportHolderFor(runtime.bus).current?.isPlaying() === true,
        renderRangeHolderFor(runtime.bus).current?.busy() === true,
      );
      // T493: media positions derive from THIS frame, and after the value graph so a
      // DRIVEN speed or trim reads this frame's channels rather than the last one's
      // (§V179, the same order contract the animator is held to).
      media.sync(inputs.frame, valueGraph.resolver);
      audioInput.sync(inputs.frame, valueGraph.resolver);
      // Immediately after the ONE evaluation, so the plot and the parameter read the same
      // frame's numbers (§V275) and no stateful stage is advanced twice.
      sampleValueHistory(inputs.frame);
      /*
       * T942 tier 3 — OSC egress, and it lives HERE rather than in `oscOut.valueEvaluate`
       * on purpose: this callback runs only in the LIVE session, so an offline render, a
       * headless export and every Dawn gate transmit nothing at all (§T950's fifth gap,
       * answered structurally). After the value graph, so what leaves is this frame's
       * numbers rather than the previous frame's (§V179).
       */
      osc.sync(
        inputs.frame,
        runtime.flattened.current().graph,
        runtime.registry,
        valueGraph.channels(),
        valueGraph.resolver,
        /*
         * T949 — A TAKE IS NOT A LIVE SESSION, and this argument is the whole difference.
         *
         * "An offline render installs no pump" was true of a HEADLESS render and false
         * here: `renderFrameRange` steps this same transport, so this callback runs once
         * per exported frame and `oscOut` was transmitting at encode rate throughout a
         * range render. The holder's `busy()` is set SYNCHRONOUSLY before the first step
         * and cleared in a `finally`, so there is no frame in which a take is running and
         * this reads `"live-session"` — a state flag would have leaked the first frame,
         * and one frame is a real firing for the hardware this axis exists to protect.
         */
        renderRangeHolderFor(runtime.bus).current?.busy() === true ? "blocked" : "live-session",
        // T1524b/§T1551b: the same flattening the value graph above and the plan resolve with.
        runtime.flattened.current(),
      );
      // T950 — the laser pump's assessment, same policy source and the same reasoning
      // as osc.sync above: a take is not a live session, checked per frame.
      laser.sync(
        runtime.flattened.current().graph,
        runtime.registry,
        renderRangeHolderFor(runtime.bus).current?.busy() === true ? "blocked" : "live-session",
        undefined,
        // T1076: the pump reads the planned stream out of the PLAN's own binding regions —
        // point attributes are packed, so an id rebuilt from the node name names nothing.
        compile.compiled?.passes ?? [],
      );
    },
    observe: observeFrame,
    onReset: () => {
      harmonyAudio.pause();
      valueGraph.reset();
      // Audio has one frame of Jacobi state too. A seek/replay must start from the
      // document's retained transport rather than the live frame that preceded it.
      audioInput.reset();
      // The window goes with the state: a replayed seek must not draw a trajectory from
      // the history it just discarded (§V170, §V181).
      valueHistory.clear();
    },
    pointer,
    valuesOnly: compile.valuesOnly,
    // T1652b: a revision that only moved values arrives here, without this component rendering.
    values: compile.values,
    // T519/B106 — a load is a discontinuity: the incoming plan must land on cleared
    // temporal history, because the backend carries feedback pairs and rings over BY
    // RESOURCE ID and two documents share those ids as soon as they share node names.
    resetFeedback: compile.resetFeedback,
    documentBoundary: compile.documentBoundary,
    // §T1507b: a bypassed Layer's passes, built ahead of its switch-on.
    warmPlan: compile.warmPlan,
    // T2007b: every look of a newly known document, built on the device before its first GO.
    warmLooks: compile.warmLooks,
    // §T1537b: a timed cue list's structural settings switch on their cue frames.
    timeline: compile.timeline,
    // §T1544b: held ticks and each install's build stats, for the performance pane.
    telemetry: runtime.telemetry,
  });

  /**
   * THE PLAN THE BACKEND HAS — not the plan this app wanted (T1121, T1163, B179, §V9).
   *
   * `useFrameLoop` refuses to install a plan carrying any compiler error, so the backend
   * keeps the previously installed program. That refusal is §V9 and it is right. What was
   * wrong is that the preview stack was fed `compile.compiled.outputs` UNCONDITIONALLY:
   * the rows of a plan that was never handed over. Every row materialised only in the
   * refused plan became a preview pass binding a resource the installed program does not
   * have, and the backend said so — correctly — once per pass, re-reported every thirty
   * frames by `retryDirtyPreviewHosts` (T311) for as long as the error stood. One node
   * with a required input left unconnected was enough, on a document nobody had closed.
   *
   * T1163 IS THE OTHER HALF OF THAT SAME SENTENCE, AND IT IS WHY THIS NOW READS
   * `frameLoop.installedPlan` RATHER THAN `compile.compiled`. Handing a plan over is not
   * installing it: `backend.compile` is awaited, so there is an interval in which the plan
   * is on its way to the device and the backend still holds the previous program — or, on
   * a FIRST BOOT, none at all. Latched on the compile, this said "the backend has these
   * six rows" while the backend had nothing, and every preview pass pushed in that
   * interval bound a resource that did not exist: the starter's own six
   * `backend/unknown-resource` warnings, one per node, the first thing a new user saw.
   * The interval is normally shorter than a display frame, which is why it only showed up
   * on a cold boot — the first install compiles every pipeline from scratch and outlasts
   * one. `useFrameLoop` writes its answer from inside the install itself, so this cannot
   * be a frame ahead of the device again.
   *
   * So the latch is here rather than on `PreviewHostHandle` or `LoomBackend`: `graph-pane`
   * passes this ONE array to `useNodePreviews`, `useGraphBackground` and the orbit/gizmo
   * sets, and all four are "what the GPU currently holds" consumers. Asking the backend
   * instead would have meant a new query on 34 hand-written `previewHost` fakes.
   *
   * ⚠ AN EFFECT, DELIBERATELY, AND NOT A RENDER-PHASE UPDATE (§V904). `useGraphCompile`'s
   * memo writes `lastCompile.current` DURING RENDER, which makes React's sanctioned
   * "adjust state during render" discard the pass and re-run the component against a ref
   * that has already moved on — that is how §B106 came back from four files away. Nothing
   * in `App` may classify anything during render while that is true.
   */
  const [installedPlan, setInstalledPlan] = useState<CompiledGraph | null>(null);
  /*
   * FIRST, so that when a load and an install land in the same commit the latch below
   * still wins: effects run in declaration order. A document boundary throws the whole
   * program away (B143), so the closed document's rows cannot carry across — and if the
   * INCOMING document is the one with the errors, holding nothing is the honest state.
   *
   * T1163: a stale install cannot slip past this clear. The two effects flush in one
   * commit with nothing awaited between them, and the second of them — `useFrameLoop`'s
   * own — bumps the generation that makes any outstanding install of the closed
   * document's plan a no-op when it lands.
   */
  useEffect(() => {
    setInstalledPlan(null);
  }, [runtime.documentIdentity]);
  useEffect(() => {
    const plan = frameLoop.installedPlan;
    if (plan === null) return;
    setInstalledPlan(plan);
  }, [frameLoop.installedPlan]);
  /**
   * The user-visible fact behind the latch: what is on screen is NOT what was just edited.
   *
   * Gated on there being an installed plan at all, because with none there is no picture
   * to be stale — the viewer is black and the problems tab is the whole story.
   */
  const outputStale = installedPlan !== null && compile.compiled !== null && !compile.compiled.ok;

  /**
   * T493 — a stopped timeline stops the media.
   *
   * `sync` only runs on a RENDERED frame, so with the loop paused nothing would correct
   * the element and it would run on its own clock — the picture frozen and the sound
   * playing on, which is the state a user reads as "pause is broken". An effect rather
   * than a call inside the loop, because "the loop is not running" is precisely the
   * condition the loop cannot report from inside itself.
   */
  useEffect(() => {
    media.setRunning(frameLoop.playing);
    audioInput.setRunning(frameLoop.playing);
    if (!frameLoop.playing) harmonyAudio.pause();
  }, [audioInput, frameLoop.playing, media, harmonyAudio]);

  // §V29/§V52 — the same two commands the keymap binds `space` and `.` to (T184):
  // the button and the hotkey cannot drift into two different code paths for one action.
  const onPlayPause = useCallback(() => {
    void runtime.bus.execute("transport.togglePlay", {}, runtime.invocation).then(reportRefusal);
  }, [reportRefusal, runtime]);
  const onStepFrame = useCallback(() => {
    void runtime.bus
      .execute("transport.stepFrame", { frames: 1 }, runtime.invocation)
      .then(reportRefusal);
  }, [reportRefusal, runtime]);
  // T265/§V170 — the readout's frame field and the bar's reset button are the same
  // command, and it replays rather than jumping a counter.
  const onSeek = useCallback(
    (frameIndex: number) => {
      void runtime.bus.execute("transport.seek", { frameIndex }, runtime.invocation);
    },
    [runtime],
  );
  const onResetTime = useCallback(() => onSeek(0), [onSeek]);
  // T452/§V307: the button is a caller of the command, exactly like play and step. The
  // refusals — no live capture, nothing recorded yet — reach the problems panel through
  // the same `reportRefusal` every other route uses.
  const onToggleAudioTrack = useCallback(() => {
    void runtime.bus
      .execute("audio.toggleTrackRecording", {}, runtime.invocation)
      .then(reportRefusal);
  }, [reportRefusal, runtime]);
  const onSaveAudioTrack = useCallback(() => {
    void runtime.bus.execute("audio.saveTrack", {}, runtime.invocation).then(reportRefusal);
  }, [reportRefusal, runtime]);
  // T433/§V307 — the loop toggle and the render button are callers of their commands,
  // like every other control in this bar. `l` in the keymap and the palette reach the
  // same handlers, so a button and a hotkey cannot drift into two code paths.
  const onToggleLoop = useCallback(() => {
    void runtime.bus.execute("transport.toggleLoop", {}, runtime.invocation).then(reportRefusal);
  }, [reportRefusal, runtime]);
  // T1919b: Perform, the same way: the button, `mod+alt+o`, the menu row and the agent's
  // tool are callers of one command.
  const performing = usePerformMode(runtime.bus);
  const onTogglePerform = useCallback(() => {
    void runtime.bus.execute("perform.mode", {}, runtime.invocation).then(reportRefusal);
  }, [reportRefusal, runtime]);
  const [renderVideoOpen, setRenderVideoOpen] = useState(false);
  /** T1884b: the list of this project's autosaves, from the file menu. */
  const [autosavesOpen, setAutosavesOpen] = useState(false);
  const prepareRenderDestinationRef = useRef<() => Promise<boolean>>(async () => false);
  const onRenderRange = useCallback(() => {
    setRenderJobSettings(projectRenderDefaults());
    setRenderVideoOpen(true);
  }, [projectRenderDefaults]);
  // T1741b: the dialog's format picker is a caller of its command, like the Render button.
  const onRenderFormatChange = useCallback((format: VideoFormatId) => {
    void runtime.bus.execute("export.setRenderFormat", { format }, runtime.invocation).then(reportRefusal);
  }, [reportRefusal, runtime]);
  const onConfirmRenderRange = useCallback(() => {
    void prepareRenderDestinationRef.current().then((ready) => {
      if (ready) void runtime.bus.execute("export.renderRange", {}, runtime.invocation).then(reportRefusal);
    });
  }, [reportRefusal, runtime]);
  /**
   * The timeline's in/out points are DOCUMENT state (§V177), so dragging or typing one
   * goes through `project.setSettings` like every other settings field — one undo entry,
   * one revision, and it is in the saved file. There is no `transport.setRange`: a second
   * command writing the same value would be the second mutation path §V29 forbids.
   */
  const onChangeRange = useCallback(
    (range: FrameRange) => {
      void runtime.bus
        .execute(
          "project.setSettings",
          { settings: { frameRange: range }, label: "Set the timeline range" },
          runtime.invocation,
        )
        .then(reportRefusal);
    },
    [reportRefusal, runtime],
  );

  // ---- persistence ------------------------------------------------------------------
  const autosave = useAutosave(
    runtime,
    createSnapshotStore === undefined ? {} : { createStore: createSnapshotStore },
  );

  /**
   * Adopting a loaded document (§T139).
   *
   * `GraphStore` takes `initialGraph` at construction and has no `replaceGraph`, so a
   * project opens by building a new runtime around the loaded document and dropping the
   * old one. Chosen over reaching into the store because §V29's "one mutation path" is
   * the invariant this whole file exists to make checkable, and because the alternative
   * needs a change in `src/domain/commands` — enumerated in `project-commands.ts`.
   *
   * The cost, stated plainly: undo history does not survive an open. Given §V41 makes
   * history actor-local and entries name node ids from the PREVIOUS document, carrying
   * it across would let undo restore a node into a project that never had one.
   */
  // T792: destructured because these two are the stable useCallbacks — depending on the
  // hook result objects would churn `adoptDocument`'s identity every render.
  const { clearDiagnostics: clearBackendDiagnostics } = recovery;
  const { clearDiagnostics: clearFrameLoopDiagnostics } = frameLoop;

  /**
   * §T1872b — THIS PAGE SESSION'S MEMORY OF WHAT IT HAS OPEN (`session-restore.ts`).
   *
   * A pointer in `sessionStorage` plus, for a document opened on purpose, its at-open bytes
   * in the autosave's own store. Only a runtime the app built for itself takes part: a
   * caller that handed one in has chosen the document.
   */
  const [sessionArea] = useState<SessionArea | null>(() =>
    !selfBooted.current ? null
    : providedSessionArea !== undefined ? providedSessionArea
    : storage !== undefined ? null
    : defaultSessionArea(),
  );
  const [sessionStore] = useState<SnapshotStore | undefined>(() =>
    sessionArea === null ? undefined : (createSnapshotStore ?? createIndexedDbSnapshotStore)(),
  );
  /** What this session had open before the page loaded. Frozen: the boot's question. */
  const [bootSessionPointer] = useState<SessionPointer | null>(() => readSessionPointer(sessionArea));
  const [sessionId] = useState(
    () => bootSessionPointer?.session ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  );
  /** The lookup has answered: reopened, or nothing to reopen. Gates the boot decision. */
  const [sessionChecked, setSessionChecked] = useState(bootSessionPointer === null || sessionStore === undefined);
  const [sessionRestored, setSessionRestored] = useState(false);
  /** When each runtime's document was opened, and whether its at-open bytes were written. */
  const sessionOpened = useRef(new WeakMap<AppRuntime, { openedAt: number; snapshot: boolean }>());
  /**
   * Who asked for the open that is in flight: the boot ladder (`"boot"`: the same boot
   * reproduces it, and a document the boot chose must put nothing in a store, §T1123), the
   * session lookup (the pointer it is reopening), or null for a person or an agent.
   */
  const adoptAs = useRef<"boot" | { pointer: SessionPointer; autosaveKey: string | null } | null>(null);
  /** The reopened runtime still owes its dirty flag; applied once it is on screen. */
  const sessionReopened = useRef<{ runtime: AppRuntime; dirty: boolean; autosaveKey: string | null } | null>(null);
  /** …and its pause, once its frame loop runs. */
  const sessionPause = useRef<{ runtime: AppRuntime; frameIndex: number } | null>(null);
  /** The autosave a reopened document was read from: it is what is open, not an offer. */
  const [reopenedAutosave, setReopenedAutosave] = useState<{ projectId: string; key: string } | null>(null);

  const adoptDocument = useCallback(
    (result: LoadProjectSuccess) => {
      // Built outside the state updater on purpose: an updater must be pure, and React
      // is free to call it twice. Constructing a runtime twice would leave one orphaned
      // with a live telemetry timer and a second identity on the same bus.
      const next = createAppRuntime({
        ...(storage === undefined ? {} : { identityStorage: storage }),
        document: result.document,
        // T627: the file's component library rides into the fresh runtime with its
        // graph — without it every linked instance reports component-missing (§V79).
        components: result.components,
        unknownParameters: result.unknownParameters,
        actor: runtimeRef.current.invocation.actor,
      });
      // §T1872b: an open somebody asked for leaves its bytes for a reload of this session.
      const origin = adoptAs.current;
      adoptAs.current = null;
      const openedAt = Date.now();
      const deliberate = origin !== "boot" && sessionStore !== undefined;
      sessionOpened.current.set(next, { openedAt, snapshot: deliberate });
      sessionPause.current = null;
      if (deliberate) {
        const document = next.projectDocument();
        const body = buildProjectFile({ document, components: next.components.all(), now: () => document.updatedAt }).text;
        // A failed write costs the reload its bytes (it then boots cold), never the open.
        void writeSessionSnapshot(sessionStore, { session: sessionId, openedAt, revision: document.graph.revision, body }).catch(() => undefined);
      }
      if (origin !== null && origin !== "boot") {
        sessionReopened.current = { runtime: next, dirty: origin.pointer.dirty, autosaveKey: origin.autosaveKey };
        if (origin.pointer.pausedAt !== null) sessionPause.current = { runtime: next, frameIndex: origin.pointer.pausedAt };
        // The reopened document is what this boot came up on (the link rule asks about it).
        bootDocumentIdentity.current = next.documentIdentity;
      }
      owned.current = true;
      setRuntime(next);
      writeSelection([]);
      hoveredNodeRef.current = null;
      setRejection(NO_DIAGNOSTICS);
      /*
       * T792 — the ACCUMULATING diagnostic stores are about the outgoing document, so
       * they empty at the boundary. The backend store (recovery) is the one that hurt:
       * every document transition runs one burst of preview passes against the not-yet-
       * adopted program and each warns `backend/unknown-resource` — five opens deep the
       * pane held 51 of them, spanning documents no longer on screen, and the reader
       * learns to ignore the pane (a B155 hunt lost an hour to exactly that). T465's
       * clear-semantics hold: anything still true about the NEW document re-reports on
       * its own and thereby proves it is live. The compile-derived half of `problems`
       * rebuilds from the new runtime untouched.
       */
      clearBackendDiagnostics();
      clearFrameLoopDiagnostics();
      onRuntimeChange?.(next);
    },
    [clearBackendDiagnostics, clearFrameLoopDiagnostics, onRuntimeChange, sessionId, sessionStore, storage, writeSelection],
  );

  /**
   * T1164 — WHAT THIS BROWSER LAST OPENED ON PURPOSE, read once and written from three
   * places (`last-opened.ts` carries the argument).
   *
   * The VALUE is frozen at mount, deliberately. Everything below writes to this store as
   * the session goes on — opening an example, opening a file, File → New — and the boot
   * decision is about what was true BEFORE any of that. A live read would let the app's
   * own boot answer its own question.
   */
  const lastOpened = lastOpenedStore();
  const [bootLastOpened] = useState<LastOpened>(() => lastOpened.get());

  /**
   * T1278 — THE SHAREABLE LINK, read once at mount and answered once at the boot decision.
   *
   * Frozen for the same reason `bootLastOpened` is, and a sharper one: answering the link
   * REWRITES this address (`consumeExampleLink`), so a live read would let the app's own
   * reply erase its own question halfway through the effect that is reading it.
   *
   * The outcome is state rather than a call into a dialog, because three of the four are
   * things the boot has to SAY — an error the recipient of a bad link can read, or the
   * §V93 question when there is work to lose — and the notice strip is where this app
   * already says things that arrive without anybody asking (`notices.tsx`).
   */
  const [bootExampleLink] = useState<string | null>(() => currentExampleLink());
  // `opened` is deliberately not representable here: it has nothing to say.
  const [exampleLinkOutcome, setExampleLinkOutcome] = useState<
    Exclude<ExampleLinkOutcome, { kind: "opened" }> | null
  >(null);
  /**
   * B225 — THE BOOT DECLINED TO PUT YOU BACK WHERE YOU WERE.
   *
   * State rather than a call into a dialog, for the same reason `exampleLinkOutcome` is:
   * this arrives without anybody asking, and the notice strip is where this app says such
   * things. It is null on virtually every boot — the answer only exists when the pointer
   * named an example whose requirements this machine is KNOWN not to meet.
   */
  const [unrunnableRestore, setUnrunnableRestore] = useState<UnrunnableRestore | null>(null);
  const onExampleLink = useCallback((outcome: ExampleLinkOutcome) => {
    /*
     * Consumed as soon as the boot has TAKEN RESPONSIBILITY — including while a
     * confirmation is still on screen. A refresh mid-question is a refusal to answer it,
     * and it should get the ordinary boot rather than the same question again forever.
     * `consumeExampleLink` declines while the hosted build's one-time isolation reload is
     * still pending (T1048), which is what lets the link survive that reload.
     */
    consumeExampleLink();
    /*
     * And NOTHING is written to `lastOpened`, deliberately. That store records what THIS
     * PERSON opened on purpose so a refresh returns them to it; a link is somebody else's
     * choice arriving once, and recording it would make every later refresh — with the
     * param long since stripped — reopen a document the recipient never picked, which is
     * T1164's complaint wearing a new hat. The moment they EDIT the linked example the
     * ordinary path takes over: it autosaves, and an autosave outranks all of this.
     */
    setExampleLinkOutcome(outcome.kind === "opened" ? null : outcome);
  }, []);

  // T189/§V93: "is there unsaved work" is the one thing that makes OPEN ask first. The
  // example library asks it; `markSaved` after a successful write is the other half.
  const dirty = useDocumentDirty(runtime.bus, runtime.components); // §T1540b: definition writes are unsaved work
  // Read through a ref: the command handler asks at the moment it runs, not at the
  // moment it was registered.
  const dirtyRef = useRef(dirty.dirty);
  dirtyRef.current = dirty.dirty;
  // Closing the tab or the desktop window with unsaved changes asks first.
  useUnsavedGuard(dirty.dirty);

  /**
   * A new, empty project (§V165).
   *
   * The same replacement an open performs, minus the file: a fresh runtime, so the new
   * project cannot inherit the old one's undo history, unknown parameters or settings.
   * It keeps the browser-local project id, which is exactly what launching the app fresh
   * does — a new id would orphan the autosave slot this machine has been writing to.
   */
  const startNewProject = useCallback(() => {
    const next = createAppRuntime({
      ...(storage === undefined ? {} : { identityStorage: storage }),
      actor: runtimeRef.current.invocation.actor,
    });
    // §T1872b: an empty project has no bytes to keep; a reload finds only edits made since.
    sessionOpened.current.set(next, { openedAt: Date.now(), snapshot: false });
    sessionPause.current = null;
    owned.current = true;
    setRuntime(next);
    writeSelection([]);
    hoveredNodeRef.current = null;
    setRejection(NO_DIAGNOSTICS);
    /*
     * T1164 — an empty canvas is a DELIBERATE choice, so the next boot honours it.
     * §T1123 already made File → New stick for the rest of the session; without this it
     * came undone on the next reload, because "the user asked for nothing" and "this
     * browser has never been used" looked identical from the boot decision.
     */
    lastOpened.rememberOther();
    // T792: same boundary, same emptying — see `adoptDocument`.
    clearBackendDiagnostics();
    clearFrameLoopDiagnostics();
    onRuntimeChange?.(next);
  }, [clearBackendDiagnostics, clearFrameLoopDiagnostics, lastOpened, onRuntimeChange, storage, writeSelection]);

  const isDirty = useCallback(() => dirtyRef.current, []);

  /*
   * T1164 — a file from the picker is deliberate and UNREPRODUCIBLE: this holds a pointer,
   * not bytes, and re-reading the file would mean a permission prompt on a boot. Recorded
   * so the next boot answers with an empty canvas rather than with the starter, which is
   * the same complaint as the example case wearing different clothes.
   */
  const rememberOpenedFile = useCallback(() => lastOpened.rememberOther(), [lastOpened]);
  /* And an example, by name, because its bytes ship with the app and it CAN be reopened. */
  const rememberOpenedExample = useCallback(
    (example: ExampleProject) => lastOpened.rememberExample(example.fileName),
    [lastOpened],
  );

  const project = useProject(runtime, {
    flushAutosave: autosave.flush,
    onDocumentLoaded: adoptDocument,
    onNewProject: startNewProject,
    isDirty,
    onSaved: dirty.markSaved,
    onOpenedFromFile: rememberOpenedFile,
  });

  /**
   * The starter network, on a boot with nothing to restore — see `use-starter-project.ts`
   * for the whole argument, including why an autosave always wins and why a pristine
   * starter cannot become the user's document.
   *
   * Wired HERE rather than inside `useAutosave` because it needs both halves of the boot:
   * the launch lookup's answer (which autosave owns) and `project.open` on the bus (which
   * `useProject` owns), and neither may reach into the other. `openText` without a file
   * name on purpose: nobody opened a file, so the top bar must not claim one.
   */
  // §T1872b: the boot ladder's own opens, marked so `adoptDocument` leaves no bytes for them.
  const openByBoot = useCallback(
    (text: string) => {
      adoptAs.current = "boot";
      void runtime.bus.execute("project.open", { text }, runtime.invocation).finally(() => {
        if (adoptAs.current === "boot") adoptAs.current = null;
      });
    },
    [runtime],
  );
  // The one per-person store (see `starter-preference.ts`) — the same object the settings
  // dialog reads, so the switch and the boot cannot disagree.
  const starterPreference = starterPreferenceStore();
  const startOnStarter = useSyncExternalStore(
    starterPreference.subscribe,
    starterPreference.get,
  );
  useStarterProject({
    // `owned` is exactly this question at mount, but it FLIPS to true after the first
    // open, so it cannot be read later in the session for "did we boot ourselves". This
    // is the same fact, frozen.
    selfBooted: selfBooted.current,
    // Still the document the app booted with — nobody opened anything while the launch
    // lookup was in flight. `documentIdentity` names the LOADED INSTANCE, which is exactly
    // the question (see its docblock in `app-runtime.ts`).
    atBootDocument: runtime.documentIdentity === bootDocumentIdentity.current,
    // …and nothing is mid-open. `busy` is set before the parse; `documentIdentity` only
    // moves after it, so the two together cover the whole of "somebody chose a document".
    openInFlight: project.busy,
    enabled: startOnStarter,
    restoreChecked: autosave.restoreChecked,
    sessionChecked,
    sessionRestored,
    hasRestore: autosave.restore !== null,
    isDirty,
    // T1164: where the user WAS, frozen at mount — asked after the autosave and before
    // the starter (`use-starter-project.ts`, rule two).
    lastOpened: bootLastOpened,
    // T1278: rule zero — somebody else's explicit request, which is the one thing that
    // outranks this browser's own autosave.
    exampleLink: bootExampleLink,
    onExampleLink,
    // B225: what this machine IS, so rule two cannot put a browser tab back on a
    // desktop-only example. Read at the decision, not frozen: the helper fact moves as the
    // bridge socket settles, and the honest answer is whatever is true when we decide.
    host: hostFacts,
    onUnrunnableRestore: setUnrunnableRestore,
    projectId: runtime.invocation.projectId,
    openText: openByBoot,
  });

  // T2026b: the desktop launcher's start options (a project, recalls, play, full screen),
  // after the boot ladder above has decided, so the project the launcher named lands last.
  const markStartSaved = useRef(dirty.markSaved);
  markStartSaved.current = dirty.markSaved;
  // T2032b: the desktop app's LOOM_TIMING line, while its launcher asked for one.
  useDesktopTiming(runtime);
  startObserveRef.current = useDesktopStart({
    runtime,
    bootSettled: autosave.restoreChecked && sessionChecked,
    onRecalled: () => markStartSaved.current(),
    unsaved: () => (dirty.isDirty() ? (project.fileName ?? runtime.project.name) : null),
  });

  /**
   * §T1872b — A RELOAD OF THIS PAGE SESSION REOPENS WHAT WAS OPEN. Asked once, at mount,
   * before the boot ladder above decides anything (`sessionChecked` holds it back).
   *
   * The bytes come from the autosave's store and go in through `project.open`, the one
   * door a document has; the file name rides along so the top bar and the next save offer
   * it again. No notice asks: the user did not leave, the page did.
   */
  const sessionLookup = useRef(false);
  useEffect(() => {
    if (sessionLookup.current || bootSessionPointer === null || sessionStore === undefined) return;
    sessionLookup.current = true;
    void findSessionRestore(sessionStore, bootSessionPointer)
      .then(async (found) => {
        const current = runtimeRef.current;
        // Nothing to reopen, or somebody opened a document while the lookup was in flight.
        if (found === undefined || current.documentIdentity !== bootDocumentIdentity.current) return;
        const pointer = bootSessionPointer;
        adoptAs.current = { pointer, autosaveKey: found.source === "autosave" ? found.record.key : null };
        await current.bus.execute(
          "project.open",
          pointer.fileName === null ? { text: found.record.body } : { text: found.record.body, fileName: pointer.fileName },
          current.invocation,
        );
      })
      .catch(() => undefined)
      .finally(() => {
        // Still set = the open never adopted (a snapshot this build cannot read): boot cold.
        if (adoptAs.current !== null && adoptAs.current !== "boot") adoptAs.current = null;
        if (sessionReopened.current === null) setSessionChecked(true);
      });
  }, [bootSessionPointer, sessionStore]);

  // The reopened document is on screen: give it back its dirty flag, then let the boot go on.
  const { markUnsaved } = dirty;
  useEffect(() => {
    const reopened = sessionReopened.current;
    if (reopened === null || reopened.runtime !== runtime) return;
    sessionReopened.current = null;
    if (reopened.dirty) markUnsaved();
    setReopenedAutosave(reopened.autosaveKey === null ? null : { projectId: runtime.invocation.projectId, key: reopened.autosaveKey });
    setSessionRestored(true);
    setSessionChecked(true);
  }, [markUnsaved, runtime]);

  // …and its pause, at the frame it was paused on, once its frame loop is running.
  useEffect(() => {
    const pause = sessionPause.current;
    if (pause === null || pause.runtime !== runtime || !frameLoop.playing) return;
    sessionPause.current = null;
    void runtime.bus
      .execute("transport.pause", {}, runtime.invocation)
      .then(() => runtime.bus.execute("transport.seek", { frameIndex: pause.frameIndex }, runtime.invocation));
  }, [frameLoop.playing, runtime]);

  /**
   * The pointer, rewritten whenever one of its facts moves and once more as the page goes.
   * `pausedAt` is a pause somebody made: a loop that has not started yet is not paused.
   */
  const sessionPlayed = useRef(new WeakSet<AppRuntime>());
  const sessionFacts = useRef({ fileName: project.fileName, dirty: dirty.dirty, playing: frameLoop.playing, checked: sessionChecked });
  sessionFacts.current = { fileName: project.fileName, dirty: dirty.dirty, playing: frameLoop.playing, checked: sessionChecked };
  const { latestFrame } = frameLoop;
  const writeSession = useCallback(() => {
    const facts = sessionFacts.current;
    // Not before the lookup has answered: the pointer it is reading is the one this writes.
    if (sessionArea === null || !facts.checked) return;
    const current = runtimeRef.current;
    let opened = sessionOpened.current.get(current);
    if (opened === undefined) {
      opened = { openedAt: Date.now(), snapshot: false };
      sessionOpened.current.set(current, opened);
    }
    const owed = sessionPause.current?.runtime === current ? sessionPause.current.frameIndex : null;
    const pausedAt =
      owed ?? (sessionPlayed.current.has(current) && !facts.playing ? (latestFrame()?.frame.frameIndex ?? 0) : null);
    writeSessionPointer(sessionArea, {
      session: sessionId,
      projectId: current.invocation.projectId,
      openedAt: opened.openedAt,
      snapshot: opened.snapshot,
      fileName: facts.fileName,
      dirty: facts.dirty,
      pausedAt,
    });
  }, [latestFrame, sessionArea, sessionId]);
  useEffect(() => {
    if (frameLoop.playing) sessionPlayed.current.add(runtime);
    writeSession();
  }, [dirty.dirty, frameLoop.playing, project.fileName, runtime, sessionChecked, writeSession]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener("pagehide", writeSession);
    return () => window.removeEventListener("pagehide", writeSession);
  }, [writeSession]);

  // T1531b: the LAST-CLICKED node of a multi-selection — the canvas reports in append order.
  const selectedNodeId = primaryOf(selection);

  /**
   * The agent tool surface (B12/T220), constructed HERE because there is nowhere else it
   * could be: it needs the one bus, and the state sources it publishes — selection,
   * diagnostics, metrics, project — exist only in this file. `attachStateSources` inside
   * the hook is what turns them into bus queries an out-of-process adapter can read
   * (§V39), and `AgentPane` below is what makes the agent's activity visible (§V42).
   */
  // T291: the pixel ports — export interface over the live backend and the CURRENT
  // plan, so render_preview and describe_output work in the product, not only in tests.
  const agentPorts = useAgentPorts({ backend, compiled: compile.compiled, playing: frameLoop.playing, graph: runtime.bus.store.getGraph, registry: runtime.registry, flattened: () => runtime.flattened.current().graph, latestFrame: frameLoop.latestFrame, compileNow: () => compileHolderFor(runtime.bus).current?.compileNow().compiled ?? compile.compiled });
  useRuntimeCommands({ bus: runtime.bus, backend, compiled: compile.compiled });
  /**
   * T433/§V220 — the seam that makes "render the timeline out" real.
   *
   * It takes the export interface the agent ports already built rather than a second one:
   * the readback counters (§V7, §V48) live on the instance, so two would split the
   * accounting and warn twice about the same read.
   */
  const nativeOutputs = useNativeOutputs(runtime, backend ?? null, compile.flatGraph, frameLoop.installedPlan);
  // §T1809b: WHIP Out — the live sessions, their state and the session-only tokens.
  const whipOutputs = useWhipOutputs({
    runtime,
    backend: backend ?? null,
    graph: compile.flatGraph,
    compiled: frameLoop.installedPlan,
    sinks: streamSinks,
  });
  // §T1391b: Window Out perform windows — the commands, the open set, the inspector surface.
  const perform = usePerformWindows({
    bus: runtime.bus,
    backend,
    plan: frameLoop.installedPlan,
    displaySinks,
    ...liveReads,
    // T1525b: opening a window is a moment; its parameters are read at the frame last rendered.
    frame: () => frameLoop.latestFrame()?.frame,
    // §T1536b: a mapping-handle drag on a perform window is the local human's edit.
    invocation: runtime.invocation,
  });
  performObserveRef.current = perform.observe;
  const muteInputMonitorForRender = audioInput.muteMonitorForRender;
  const muteMovieMonitorForRender = media.muteMonitorForRender;
  const muteAudioMonitor = useCallback(() => {
    harmonyAudio.pause();
    const releaseInput = muteInputMonitorForRender();
    const releaseMovies = muteMovieMonitorForRender();
    return () => {
      releaseMovies();
      releaseInput();
    };
  }, [muteInputMonitorForRender, muteMovieMonitorForRender, harmonyAudio]);
  const renderRange = useRenderRange({
    createCapture: output => {
      if (backend === undefined || backend === null) throw new Error("No GPU device for video capture.");
      return createRenderCanvasCapture(backend, output);
    },
    beforeRender: async () => {
      await floatMaps.settle();
      await Promise.all([nativeOutputs.suspend(), drainNativeViewerOutputs(backend ?? null), vision.prepareForRender()]);
      return depth.prepareForRender();
    },
    bus: runtime.bus,
    exports: agentPorts.exports,
    compiled: compile.compiled,
    graph: compile.graph,
    registry: runtime.registry,
    settings: runtime.settings,
    renderSettings: renderJobSettings,
    onRenderSettingsChange: setRenderJobSettings,
    prepareAudio: audioInput.prepareRenderAudio,
    muteAudioMonitor,
    audioRequirement: audioInput.renderAudioRequirement,
    latestFrame: frameLoop.latestFrame,
    name: () => project.fileName ?? runtime.project.name,
    // T747: a take waits for each frame's inference instead of picking up whatever the
    // model happened to have finished.
    // T1029: the mask settles beside the models, so a take's mask belongs to its frame.
    onFrameRendered: async (frameIndex: number) => {
      await depth.settle(frameIndex);
      await vision.settle(frameIndex);
    },
  });
  prepareRenderDestinationRef.current = renderRange.prepareDestination;

  /**
   * Every diagnostic the session has to offer, in one list (§V338: the honest answer has
   * to be OBTAINABLE, which means one place holds it).
   *
   * T1555b: the list is a registry (`problem-sources.ts`). Each source is ONE entry here,
   * read in this order. An entry with `clear` is an ACCUMULATING source, and the Problems
   * pane's Clear empties it (T465). The list rebuilds from the current state on the next
   * render, so live problems come back at once (the proof they are live) and resolved ones
   * do not. There is deliberately no dismissed-set: nothing can be silenced while still
   * true. `problem-sources.test.ts` fails on a hook that hands this file diagnostics
   * without an entry, and `mcp/serve.ts` registers the subset a headless process can have.
   *
   * Declared after `useRenderRange` rather than before it only because it now reads that
   * hook's output — T586's free-run render warning. It is consumed first by the agent
   * surface immediately below, so nothing moved relative to a reader.
   */
  const gpuProblems = useMemo<readonly RuntimeDiagnostic[]>(
    () =>
      status.kind === "unavailable"
        ? [
            {
              severity: "error",
              code: "gpu.unavailable",
              message: status.reason,
              suggestion: "Editing still works. Open this in Chrome or Edge 128+ on a machine with WebGPU to render.",
            },
          ]
        : NO_DIAGNOSTICS,
    [status],
  );
  const harmonyStatus = harmonyAudio.status();
  const harmonyMessage = harmonyStatus.kind === "unavailable" ? harmonyStatus.message : undefined;
  const harmonyProblems = useMemo<readonly RuntimeDiagnostic[]>(() => {
    if (harmonyStatus.kind === "unavailable") return [{ severity: "error", code: "harmony.audioUnavailable", message: harmonyMessage! }];
    if (harmonyStatus.kind === "loading") return [{ severity: "info", code: "harmony.audioLoading", message: "Loading recorded grand piano. Musical time waits until the instrument is ready." }];
    if (harmonyStatus.kind === "suspended") return [{ severity: "info", code: "harmony.audioSuspended", message: "Harmony audio is waiting for a user gesture. Click the editor or press Play to enable sound." }];
    return NO_DIAGNOSTICS;
  }, [harmonyStatus.kind, harmonyMessage]);
  const { problems, clearProblems } = useProblems(
    [
      { id: "gpu", read: () => gpuProblems },
      { id: "compile", read: () => compile.diagnostics },
      { id: "valueGraph", read: () => valueGraph.diagnostics },
      { id: "media", read: () => media.diagnostics, clear: () => media.clearDiagnostics() },
      { id: "harmonyAudio", read: () => harmonyProblems },
      { id: "fileReferences", read: () => fileReferences.diagnostics },
      { id: "floatMaps", read: () => floatMaps.diagnostics },
      { id: "screenCapture", read: () => screenCapture.diagnostics },
      { id: "meshes", read: () => meshes.diagnostics },
      { id: "bodies", read: () => bodies.diagnostics },
      { id: "nativeInputs", read: () => nativeInputs.diagnostics },
      { id: "phoneCameras", read: () => phoneCameras.diagnostics },
      { id: "nativeOutputs", read: () => nativeOutputs.diagnostics },
      { id: "whipOutputs", read: () => whipOutputs.diagnostics },
      // T1340b — the host-level limitation a node declares about itself. Same list as
      // everything else, which is what makes the node badge and this panel agree.
      { id: "requirements", read: () => requirements },
      // T942 tier 3 — why OSC is not working, keyed to the node it concerns. It joins the
      // ONE list rather than growing a panel of its own: the owner's ruling is that a
      // device's interface lives in its NODE, so its degraded reason belongs on the
      // surface every other node-scoped problem already uses (§V365, §V338).
      { id: "osc", read: () => osc.diagnostics },
      // T950 — the laser pump's honest state, on the same one-list rule as OSC's.
      { id: "laser", read: () => laser.diagnostics },
      { id: "vision", read: () => vision.diagnostics },
      // T1818b — Depth on Core ML: its desktop session's own sentences, as Vision's.
      { id: "depth", read: () => depth.diagnostics },
      { id: "rejection", read: () => rejection, clear: () => setRejection(NO_DIAGNOSTICS) },
      { id: "autosave", read: () => autosave.diagnostics, clear: () => autosave.clearDiagnostics() },
      { id: "project", read: () => project.diagnostics, clear: () => project.clearDiagnostics() },
      { id: "backend", read: () => recovery.diagnostics, clear: () => recovery.clearDiagnostics() },
      { id: "frameLoop", read: () => frameLoop.diagnostics, clear: () => frameLoop.clearDiagnostics() },
      // §T1543b — the component editor's held notes: why it put you back out, and the
      // session it reopened over an outside write.
      { id: "componentEditing", read: () => editing.diagnostics, clear: () => editing.clearDiagnostics() },
      // T586 — what the LAST TAKE had to say about itself. A refusal reaches the user
      // through `reportRefusal`, which returns early on `applied`; a take that succeeds
      // and is nonetheless not reproducible had no channel at all before this.
      { id: "renderRange", read: () => renderRange.diagnostics },
    ],
    compile.graph,
  );

  const errorCount = problems.filter((diagnostic) => diagnostic.severity === "error").length;
  /**
   * §T1641b slice 2: what a Problems row can DO. A stored key the node does not declare
   * (`parameter.unknown`) has no row in the inspector to be removed from, because the
   * inspector draws what the node declares. So the row that reports it removes it: every
   * such key on that node, one patch, one undo. Offered for a node of THIS document only;
   * one inside a component is fixed in its definition.
   */
  const problemAction = useCallback(
    (diagnostic: RuntimeDiagnostic): ProblemAction | null => {
      const nodeId = diagnostic.nodeId;
      const node = nodeId === undefined ? undefined : compile.graph.nodes[nodeId];
      if (diagnostic.code !== "parameter.unknown" || nodeId === undefined || node === undefined) return null;
      return {
        label: "remove",
        description: `Remove what "${node.label ?? nodeId}" stores under keys it does not declare`,
        run: () => void runtime.bus.execute("parameter.removeUndeclared", { nodeId }, runtime.invocation).then(reportRefusal),
      };
    },
    [compile.graph, reportRefusal, runtime],
  );
  /**
   * T1299: what `get_channels` reads — the SAME bags the value history sampler above
   * pushes, root nodes and component instances alike, read on demand. Never a second
   * evaluation (§V275).
   */
  const agentChannels = useCallback(() => {
    const bags = valueGraph.channels();
    const nodes = [...bags].map(([nodeId, channels]) => ({ nodeId, channels }));
    nodes.push(...instanceValueChannels(runtime.flattened.current(), runtime.registry, bags));
    return { nodes };
  }, [runtime, valueGraph]);
  const agentSurface = useAgentSurface(
    runtime,
    // T596: the revision the COMPILE half of `problems` was derived from, so a reader can
    // tell "clean at your edit" from "not looked at your edit yet" (§V338).
    {
      selection,
      playing: frameLoop.playing,
      diagnostics: problems,
      // T1652b: asked when the surface is, so a value written since the last render counts as looked at.
      diagnosticsRevision: compile.answersFor ?? compile.graph.revision,
      channels: agentChannels,
      dirty: dirty.isDirty, // T1856b: `project.dirty`, the flag the top bar's label shows
    },
    agentPorts,
  );
  // T397/§V338: publishing the surface to a transport AND reporting what that publication
  // found. The row this produces is the app's only answer to "is an agent attached?".
  const mcpTransports = useMcpTransports(agentSurface, runtime.bus);
  // T1851b: the top bar's agent link chip reads the bridge's own row. Held while only
  // `lastInvocation` moved, which it does on every tool call: the bar must not re-render
  // per call (T1238), and the chip shows none of it.
  const liveBridgeRow = mcpTransports.transports.find((transport) => transport.kind === "bridge");
  const bridgeRowRef = useRef(liveBridgeRow);
  const heldBridgeRow = bridgeRowRef.current;
  if (
    liveBridgeRow === undefined ||
    heldBridgeRow === undefined ||
    liveBridgeRow.state !== heldBridgeRow.state ||
    liveBridgeRow.detail !== heldBridgeRow.detail ||
    liveBridgeRow.connect !== heldBridgeRow.connect ||
    liveBridgeRow.disconnect !== heldBridgeRow.disconnect ||
    liveBridgeRow.takeOver !== heldBridgeRow.takeOver
  ) {
    bridgeRowRef.current = liveBridgeRow;
  }
  const bridgeRow = bridgeRowRef.current;

  /** The installed catalogue, for the library panes and the help panel's node reference. */
  const definitions = useMemo(() => [...runtime.registry.list()], [runtime]);
  const componentsView = useMemo(() => runtime.components.view(), [runtime]);

  /**
   * What an expression sees, SAMPLED at render (§V16, §V71).
   *
   * The help panel lists `time`, `delta` and `frame` with their current values. Those
   * change every frame, so they are read from the frame loop's ref when this renders —
   * never pushed into state, which would re-render the whole tree at 60 Hz. With no frame
   * rendered yet there is no scope, and the panel says so rather than showing zeroes.
   */
  const lastFrame = frameLoop.latestFrame();
  const helpScope: ExpressionScope | undefined =
    lastFrame === null ? undefined : scopeFromFrame(lastFrame.frame);

  const openHelp = useCallback(() => {
    void runtime.bus.execute(OPEN_HELP_COMMAND, {}, runtime.invocation);
  }, [runtime]);
  // T399/§V307: the connections panel's way in to the setup snippet is the same command
  // the palette and `?` use, aimed at a section. Nothing here knows the dialog's state.
  const openAgentHelp = useCallback(() => {
    void runtime.bus.execute(OPEN_HELP_COMMAND, { section: "agents" }, runtime.invocation);
  }, [runtime]);
  // §V307: the button is a caller of the command, exactly like `mod+,` and the palette
  // entry. Nothing here knows whether the dialog is open.
  const openSettings = useCallback(() => {
    void runtime.bus.execute(OPEN_SETTINGS_COMMAND, {}, runtime.invocation);
  }, [runtime]);
  useEffect(() => {
    onAgentSurface?.(agentSurface);
  }, [agentSurface, onAgentSurface]);

  const notices = useMemo<Notice[]>(() => {
    const list: Notice[] = [];

    if (recovery.halted) {
      list.push({
        id: "gpu-halted",
        tone: "error",
        message: "GPU submission is halted — no frames are being rendered.",
        detail:
          "The device was lost and the automatic rebuilds gave up. Your document is untouched.",
        actions: [
          {
            label: recovery.retrying ? "Retrying…" : "Retry GPU",
            onSelect: recovery.retry,
            variant: "outline",
          },
        ],
      });
    }

    /*
     * T1121/B179 — THE STALE RENDER, SAID OUT LOUD.
     *
     * A document with one bad node used to render yesterday's picture forever, silently:
     * the frame counter advanced, the viewer kept moving, and no edit since the last
     * clean compile was on screen. §V9's own `stale` never covered this — it is set for
     * BACKEND pipeline failures, and this plan never reached the backend at all. The
     * owner spent a session unable to tell whether his edits were working.
     *
     * Worded for someone who does not know what a plan is, in the voice of the sentence
     * §V9 already shows in the shader pane ("output stale — last valid shader still
     * rendering"). It carries no action because the action is in the problems tab, which
     * is already listing the errors this is about.
     */
    if (outputStale) {
      list.push({
        id: "output-stale",
        tone: "warn",
        message:
          "Output stale — this document has errors, so the last version that compiled is still rendering.",
        detail: "What you see is not your latest edit. Fix the errors in Problems and it catches up.",
      });
    }

    if (autosave.unavailable) {
      list.push({
        id: "autosave-unavailable",
        tone: "warn",
        message: "Autosave is off: this browser context has no IndexedDB.",
        detail: "Save to a file to keep your work — nothing is being snapshotted in the background.",
      });
    }

    // §T1872b: not while the session lookup may still reopen something, and never for the
    // snapshot the open document was just read from: that one is open, not newer.
    const reopenedFromIt =
      autosave.restore !== null &&
      reopenedAutosave !== null &&
      autosave.restore.record.projectId === reopenedAutosave.projectId &&
      autosave.restore.meta.key === reopenedAutosave.key;
    if (autosave.restore !== null && sessionChecked && !reopenedFromIt) {
      const when = new Date(autosave.restore.meta.savedAt);
      list.push({
        id: "restore-autosave",
        tone: "info",
        message: `An autosave from ${when.toLocaleString()} is newer than what is open.`,
        detail: `Revision ${autosave.restore.meta.revision}. Restoring replaces the open project. Dismissing keeps it: file, Autosaves.`,
        actions: [
          {
            label: "Restore",
            variant: "outline",
            onSelect: () => {
              const record = autosave.restore;
              if (record === null) return;
              autosave.dismissRestore();
              project.openText(record.record.body, "autosave");
            },
          },
          { label: "Dismiss", onSelect: autosave.dismissRestore },
        ],
      });
    }

    if (floatBlocked !== null) {
      list.push({
        id: "float-blocked",
        tone: "warn",
        message: `Your browser blocked the window for the ${PANE_TITLES[floatBlocked]} pane.`,
        detail: "Allow pop-ups for this site to float a pane.",
        actions: [{ label: "Dismiss", onSelect: () => setFloatBlocked(null) }],
      });
    }

    /**
     * T1278 — WHAT A SHAREABLE LINK DID, when it did not simply work.
     *
     * A link that opened says nothing: the document on screen is the message. The other
     * three all reach a person who did not choose to be here and cannot see the URL bar
     * they came in on, so each one names the example it is about.
     *
     * The unknown case is an ERROR and it is the point of the whole feature: a link to a
     * name this build does not ship must not quietly become the starter, because the
     * recipient would have no way to tell they were looking at the wrong document.
     */
    if (exampleLinkOutcome !== null) {
      const dismissLink = { label: "Dismiss", onSelect: () => setExampleLinkOutcome(null) };
      if (exampleLinkOutcome.kind === "unknown") {
        list.push({
          id: "example-link-unknown",
          tone: "error",
          // The caller's own string, never any shipped document text (§V37).
          message: `This link asks for an example this build does not ship: "${exampleLinkOutcome.requested}".`,
          detail: "Nothing was opened. The Examples pane lists what ships here.",
          actions: [dismissLink],
        });
      } else if (exampleLinkOutcome.kind === "unreadable") {
        list.push({
          id: "example-link-unreadable",
          tone: "error",
          message: `This link's example, ${exampleLinkOutcome.example.name}, ships with this build but did not parse.`,
          detail: "Nothing was opened. This is a broken build rather than a broken link.",
          actions: [dismissLink],
        });
      } else {
        const linked = exampleLinkOutcome;
        list.push({
          id: "example-link-confirm",
          tone: "warn",
          message: `A link wants to open the example ${linked.example.name}.`,
          // §V93's rule in the recipient's words, not its number.
          detail: "You have unsaved work here, and opening replaces it.",
          actions: [
            {
              label: "Open example",
              variant: "outline",
              onSelect: () => {
                setExampleLinkOutcome(null);
                project.openText(linked.text);
              },
            },
            { label: "Keep my work", onSelect: () => setExampleLinkOutcome(null) },
          ],
        });
      }
    }

    /**
     * B225 — WE DID NOT PUT YOU BACK WHERE YOU WERE, AND HERE IS WHY AND HERE IS THE WAY
     * BACK.
     *
     * The boot reopens the example this browser last opened on purpose (T1164). When that
     * example is one this machine is KNOWN not to be able to run — a Syphon loopback in a
     * browser tab — it opens the starter instead, and **the substitution may not be
     * silent**: the user chose that document deliberately, and a boot that quietly hands
     * them a different one is indistinguishable from losing their work.
     *
     * So the notice names the example, says which requirement decided it in the same words
     * the Examples pane uses, and carries the bytes — "Open it anyway" is the user's
     * override, because being unable to RUN a graph has never stopped it from opening,
     * reading and saving (§V93's grain).
     */
    if (unrunnableRestore !== null) {
      list.push({
        id: "last-opened-unrunnable",
        tone: "warn",
        // Deliberately does NOT name what was opened instead: the starter preference may
        // be off, in which case the answer was an empty canvas. What the reader needs is
        // which document they did NOT get back and why.
        message: `${unrunnableRestore.example.name} was not reopened — this machine cannot run it.`,
        detail: unrunnableRestore.summary,
        actions: [
          {
            label: "Open it anyway",
            variant: "outline",
            onSelect: () => {
              setUnrunnableRestore(null);
              project.openText(unrunnableRestore.text);
            },
          },
          { label: "Dismiss", onSelect: () => setUnrunnableRestore(null) },
        ],
      });
    }

    if (runtime.unknownParameters.length > 0) {
      list.push({
        id: "newer-version",
        tone: "info",
        message: `This project carries ${runtime.unknownParameters.length} parameter value(s) written by a newer build.`,
        detail: "They are kept exactly as saved and shown read-only rather than edited blind.",
      });
    }

    // T383/T715: model acquisition — consent before 94 MB leaves, real byte counts while
    // it does, and a named failure if it does not. Appended last so a halted GPU or a
    // blocked autosave still reads first.
    list.push(...depth.notices);
    // T1396b: a refused phone write is said, never swallowed.
    list.push(...phoneDoorNotices(phoneDoor));
    if (unopenedFiles !== null) list.push(unopenedFiles);

    return list;
  }, [
    unopenedFiles,
    autosave,
    depth.notices,
    phoneDoor,
    exampleLinkOutcome,
    floatBlocked,
    outputStale,
    project,
    recovery,
    reopenedAutosave,
    runtime.unknownParameters.length,
    sessionChecked,
    unrunnableRestore,
  ]);

  const environment = useMemo<KeymapEnvironment>(
    () => ({
      context: "global",
      // Getters, both: the object is stable, and each answers as of the moment the keymap
      // asks. The selection is the one the canvas last REPORTED, not the one last rendered
      // (see `selectionNow`); the hover is the node under the pointer (T1238).
      get selection() {
        return selectionNow.current;
      },
      get hoveredNodeId() {
        return hoveredNodeRef.current;
      },
    }),
    [],
  );

  /**
   * T1238 — THE PANES THAT DO NOT READ THE DOCUMENT ARE BUILT ONCE PER CHANGE OF WHAT
   * THEY DO READ, NOT ONCE PER RENDER OF `App`.
   *
   * `App` subscribes to the store (`useGraphCompile`) and re-renders on every STRUCTURAL
   * revision (T1652b: no longer for one that only moved a value — `revision-watch.ts`);
   * it also holds selection and port-drag state. That is its job. What it must not do is
   * hand every pane a FRESH ELEMENT each time, because a fresh element is a re-render
   * whatever its props say — and §T1235 measured what that cost: on E24 a 2 s knob drag
   * committed `NodeIdentity×108 CostCell×94 Presence×44` 118 times at 15.7 ms each,
   * 1.85 s of an 8.1 s window, with the 30 ms input latency to match; on chain-200 the
   * same group fired ~40× per pan/zoom gesture (hover was `App` state then — see
   * `hoveredNodeRef`) and 14–17× per node drag. Not one of those panes reads the
   * document: the library renders the registry, the components and examples panes their
   * own catalogues, the performance panel the hub, the agent panel the surface.
   *
   * The profile attributed the pan/zoom commits to "the viewport persists to the
   * document". It does not: nothing in the product emits a `setViewport` patch (the op
   * exists for agents, `apply-patch.ts`), so a wheel step never bumps the revision. The
   * trigger was hover, and it is gone from the render path.
   *
   * So each is memoised on the props it is handed — §V939: the boundary is keyed on what
   * the pane READS, and every key is a value the pane displays or calls. React sees the
   * same element object and skips the subtree. The canvas, inspector, viewer, shader
   * pane and problems pane are NOT here: they read the document and must re-render with
   * it (the inspector's own boundary is §T1177's, on resolved values).
   *
   * Each `ErrorBoundary` is inside its memo on purpose: the boundary's `children` is the
   * pane element, and a boundary rebuilt per render would re-render the pane through it.
   * `pane-render-boundaries.test.tsx` counts the library's renders across revisions and
   * a selection change and fails if any of these memos is lost.
   */
  const nodeLibrary = useMemo(
    () => (
      <ErrorBoundary name="Node library">
        <LibraryPane portDrag={portDrag} onClearPortDrag={clearPortDrag} actions={graphActions} />
      </ErrorBoundary>
    ),
    [clearPortDrag, graphActions, portDrag],
  );
  const componentPosition = useCallback(() => actionsRef.current?.viewportCentre(), []);
  const componentLibrary = useMemo(
    () => (
      <ErrorBoundary name="Components">
        <ComponentLibrary
          // §T1696b: the edit bus. A component placed while the canvas shows a component's
          // inside lands THERE; on the project's bus it landed in the project, out of sight.
          bus={editing.bus}
          context={runtime.invocation}
          components={componentsView}
          selection={selection}
          // §B300: at the viewport's centre, as a node type's click does. With no position
          // the command places at the origin, which a wide project's view does not show.
          position={componentPosition}
          onPlaced={selectNodes}
        />
      </ErrorBoundary>
    ),
    [componentPosition, componentsView, editing.bus, runtime.invocation, selectNodes, selection],
  );
  const exampleLibrary = useMemo(
    () => (
      <ErrorBoundary name="Examples">
        <ExampleLibrary
          bus={runtime.bus}
          context={runtime.invocation}
          dirty={dirty.dirty}
          /*
           * T1164 — the pointer, written only once the open actually LANDED
           * (`example-library.tsx` fires this after the bus reports `opened`). A
           * refused open, or one the unsaved-work guard cancelled, leaves the user
           * where they were and must leave this where it was too.
           */
          onOpened={rememberOpenedExample}
          /* T1341b — the live machine, helper state included, so a row can say whether THIS
             tab will run it before anyone spends a click on finding out. */
          host={hostFacts}
        />
      </ErrorBoundary>
    ),
    [dirty.dirty, hostFacts, rememberOpenedExample, runtime.bus, runtime.invocation],
  );
  const performancePane = useMemo(
    () => (
      <ErrorBoundary name="Performance">
        <PerformancePane status={status} cookPolicy={cookPolicy} onCookPolicyChange={setCookPolicy} />
      </ErrorBoundary>
    ),
    [cookPolicy, status],
  );
  const agentPane = useMemo(
    () => (
      <ErrorBoundary name="Agent">
        <AgentPane surface={agentSurface} transports={mcpTransports} onOpenSetup={openAgentHelp} />
      </ErrorBoundary>
    ),
    [agentSurface, mcpTransports, openAgentHelp],
  );
  /*
   * T1263: ONE terminal client per tab — the socket that holds the helper's `terminal`
   * role — shared by every terminal pane, each of which opens its own shell on it.
   * Building it connects nothing (the (c) rule: a pane asks, or nothing happens).
   *
   * B213: its lifetime is the HOOK's, not a `[]`-memo's. `dispose()` is one-way, and a
   * memo does not re-run for StrictMode's cleanup-and-remount rehearsal — so the tab
   * spent the whole session holding a disposed client and every "Open shell" answered
   * "This tab is going away.". `null` until the mount effect has built one.
   */
  const terminalClient = useTerminalClient();
  const terminalPane = useMemo(
    () => (
      <ErrorBoundary name="Terminal">
        {terminalClient === null ? null : <TerminalPane client={terminalClient} />}
      </ErrorBoundary>
    ),
    [terminalClient],
  );

  /*
   * T1238: the top bar is memoised on what it shows. It carries no document state —
   * transport flags, the render and audio-track status, the project name — yet its
   * fifteen tooltip triggers rendered on every revision because the element was fresh
   * each time. `frameRange` is read outside the memo from `runtime.settings`, the store's
   * live settings (§V177): a graph patch leaves the range's identity alone, a
   * `project.setSettings` replaces it, which is exactly when the scrubber must re-read.
   */
  const frameRange = projectRange(runtime.settings);
  // T1785b: likewise from the live settings, so an undo or an agent's edit shows in the bar.
  const tempoBpm = projectBpm(runtime.settings);
  const tempoSource = projectTempoSource(runtime.settings);
  const topBar = useMemo(
    () => (
      <TopBar
        projectName={project.fileName ?? runtime.project.name}
        dirty={dirty.dirty}
        // B172: the header's GPU number, subscribed to the hub on its own <= 10 Hz
        // tick (§V16). Nothing had ever passed `gpuMs`, so this read "—" forever.
        gpuMetric={<FrameMsReadout telemetry={runtime.telemetry} />}
        cpuMetric={<FrameMsReadout telemetry={runtime.telemetry} metric="cpu" />}
        playing={frameLoop.playing}
        onPlayPause={onPlayPause}
        onStep={onStepFrame}
        onResetTime={onResetTime}
        onToggleLoop={onToggleLoop}
        looping={frameLoop.looping}
        onTogglePerform={onTogglePerform}
        performing={performing}
        tempo={<TempoControl bus={runtime.bus} invocation={runtime.invocation} tempo={runtime.tempo} bpm={tempoBpm} source={tempoSource} onResult={reportRefusal} />}
        scrubber={
          <TimelineScrubber
            latestFrame={frameLoop.latestFrame}
            range={frameRange}
            onSeek={onSeek}
            onChangeRange={onChangeRange}
            playing={frameLoop.playing}
            fps={projectFps(runtime.settings)}
            readout={endPoint => <TimelineReadout latestFrame={frameLoop.latestFrame} onSeek={onSeek} endPoint={endPoint} />}
          />
        }
        onRenderRange={onRenderRange}
        rendering={renderRange.rendering}
        renderFrames={renderRange.frames}
        performance={
          <TimelineMetrics
            latestFrame={frameLoop.latestFrame}
            frameClock={() =>
              frameClockVerdict({
                playing: frameLoop.playing,
                hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
                settings: runtime.settings,
                recentFrameTimes: runtime.telemetry.recentFrameTimes(),
                now: typeof performance === "undefined" ? Date.now() : performance.now(),
              })
            }
          />
        }
        agentLink={bridgeRow === undefined ? undefined : <BridgeChip bridge={bridgeRow} onAllow={mcpTransports.allowHelper} />}
        trailing={
          <ProjectActions
            busy={project.busy}
            onNew={project.create}
            onOpen={project.open}
            onSave={project.save}
            onAutosaves={() => setAutosavesOpen(true)}
            onMapPhoto={() => { void runtime.bus.execute("photoMapping.prepare", {}, runtime.invocation); }}
            onSettings={openSettings}
            onHelp={openHelp}
            onToggleAudioTrack={onToggleAudioTrack}
            onSaveAudioTrack={onSaveAudioTrack}
            recordingAudioTrack={audioTrack.recording}
            audioTrackFrames={audioTrack.frames}
          />
        }
      />
    ),
    [
      audioTrack.frames,
      audioTrack.recording,
      bridgeRow,
      mcpTransports.allowHelper,
      frameLoop.latestFrame,
      frameLoop.looping,
      frameLoop.playing,
      frameRange,
      onChangeRange,
      onPlayPause,
      onRenderRange,
      onResetTime,
      onSaveAudioTrack,
      onSeek,
      onStepFrame,
      onToggleAudioTrack,
      onToggleLoop,
      onTogglePerform,
      performing,
      openHelp,
      openSettings,
      dirty.dirty,
      project.busy,
      project.create,
      project.fileName,
      project.open,
      project.save,
      renderRange.frames,
      renderRange.rendering,
      reportRefusal,
      runtime,
      tempoBpm,
      tempoSource,
    ],
  );

  return (
    <AppRuntimeContext.Provider value={runtime}>
      <KeymapProvider
        /*
         * §T1696b (§B286): the EDIT bus. A key acts on what the canvas shows, and inside a
         * component that is the component's graph, edited through its session's bus. The
         * project's bus here sent the canvas's ids to the project: Cmd+Z undid the project
         * and Delete removed the root node of the same id. A session's bus answers every
         * command (it inherits the app's from this one's parent), so nothing a key reaches
         * is lost by standing inside a component.
         */
        bus={editing.bus}
        invocationContext={runtime.invocation}
        environment={environment}
        onDispatch={onKeyDispatch}
      >
        {/* T950/G7 — THE ALWAYS-VISIBLE E-STOP, present exactly while the laser session
            is armed. Deliberately OUTSIDE the shell's pane tree so no layout, scroll or
            pane float can hide it, and wired straight to the session (the same call the
            `laser.estop` bus command and its key binding reach) — none of which depend
            on the render loop, because a hung graph is precisely when this is needed. */}
        {laser.session.armed ? (
          <button
            type="button"
            onClick={() => void laser.session.estop()}
            style={{
              position: "fixed",
              top: 8,
              right: 8,
              zIndex: 10000,
              background: "var(--estop)",
              color: "var(--estop-fg)",
              border: "2px solid var(--estop-fg)",
              borderRadius: 6,
              font: "700 13px system-ui",
              padding: "10px 16px",
              cursor: "pointer",
              boxShadow: "var(--shadow-raise)",
            }}
            aria-label="Emergency stop the laser output"
          >
            ■ LASER E-STOP
          </button>
        ) : null}
        <ParameterDragContext.Provider value={parameterDrag}>
        <AppShell
          {...(storage === undefined ? {} : { storage })}
          {...(openPaneWindow === undefined ? {} : { openPaneWindow })}
          onFloatBlocked={setFloatBlocked}
          onResizeGesture={onResizeGesture}
          problemCount={errorCount}
          notices={<NoticeStrip notices={notices} />}
          topBar={topBar}
          /*
           * EVERY PANE IS CONTAINED (B79).
           *
           * There was no error boundary anywhere in `src/`, so a throw in any one surface
           * unmounted the whole React root: a WHITE SCREEN, no message, and the user's
           * unsaved graph gone with the tree that was showing it. The cost of a bug has to
           * be the bug, not the document.
           *
           * The wrap is per-PANE and names the pane, because that name is the whole
           * diagnostic: "the Inspector stopped" is a report, a blank window is not. Every
           * other pane keeps rendering, the store is untouched, and "Reload this pane"
           * re-renders just the failed subtree.
           *
           * WHY HERE rather than once inside `AppShell`, where the pane contents are
           * already mapped over: this is the composition root, and it is the only place
           * that knows which surface each element IS — the shell holds them by slot id.
           * A single wrap in the shell's `PaneContent` map would be less repetitive and is
           * the better long-term home; it belongs to whoever owns that map.
           *
           * A boundary catches RENDER and lifecycle throws only. An event handler that
           * throws (a click, a blur) is not caught here — and does not white-screen either,
           * so it is a different failure with a different fix (§V288: say which one this is).
           */
          // T1238: the document-free panes are the memoised elements above.
          nodeLibrary={nodeLibrary}
          componentLibrary={componentLibrary}
          exampleLibrary={exampleLibrary}
          graphCanvas={
            // T145: ONE popup for the pane, opened by ONE command. Middle click is
            // handled inside the host; the `?` binding and the node menu's Info item
            // both execute `ui.showNodeInfo`, so all three routes are the same surface.
            <ErrorBoundary name="Graph">
            <NodeInfoHost
              // §V9/B36: the program-level fact, live from the backend rather than from
              // the per-node channel, which is published at compile while this flips in
              // the frame loop.
              outputStale={backend?.status.stale ?? false}
              bus={runtime.bus}
              registry={runtime.registry}
              compiled={compile.compiled}
              telemetry={runtime.telemetry}
              runtime={runtime.nodeRuntime}
              fallbackNodeId={selectedNodeId}
            >
              <ComponentBar
                // §T1696b: the edit bus. "Save selection as component" inside a component
                // saves THAT graph's selection; the project's bus was handed its ids.
                bus={editing.bus}
                context={runtime.invocation}
                breadcrumbs={editing.breadcrumbs}
                insideComponent={insideComponent}
                onNavigate={editing.navigate}
                onExit={editing.exit}
                onCreated={selectNodes}
              />
              <AppRuntimeContext.Provider value={editing.runtime}>
              {/* T1652b: the pane's document is the store's, live, for a value the pane draws
                  itself (a handle on a tile); a control's value is drawn by its own node. */}
              <LiveGraph store={editing.bus.store} registry={runtime.registry} shows={canvasShows}>{(liveGraph) => (
              <GraphPane
                selection={selection}
                onSelectionChange={onSelectionChange}
                onHoveredNodeChange={onHoveredNodeChange}
                portDrag={portDrag}
                onPortDragChange={onPortDragChange}
                onPatchResult={onPatchResult}
                onCommandRefused={reportRefusal}
                actionsRef={actionsRef}
                /*
                 * T1051 — the SAME backend inside a component: this was `null` inside,
                 * and since the preview hook's loop is keyed on its backend, DIVING
                 * KILLED THE LOOP — the second of the two starvations behind "no signal
                 * inside a component" (the first was the emptied compiledOutputs below).
                 * Both guards predate T1019's flatOf translation, which is what makes
                 * flat plan rows addressable from a dived pane and both guards obsolete.
                 */
                previewBackend={backend ?? null}
                graph={liveGraph}
                /*
                 * T1051 — the SAME outputs inside a component as outside, and the pane's
                 * `flatPrefix` is what makes that safe. This used to be [] inside, from a
                 * real fear: flatten prefixes inner ids (`c1/blurA`), so an UNPREFIXED
                 * inner id that happened to match a root row would put another node's
                 * picture on this node's slot (§V8, B41's shape). T1019 answered that
                 * fear — every plan-facing lookup in the preview hook goes through
                 * `flatOf`, which prepends the dived chain — but this guard survived it,
                 * so the dived pane matched NOTHING: `facts` empty, every tile in the
                 * no-output branch, seventeen of nineteen TimeGrid interiors reading
                 * "no signal" on a live GPU (measured, the owner's third report). The
                 * fix that translates ids is worthless while the feed is cut upstream
                 * of it: starving the pane was the bug wearing the fear's old clothes.
                 */
                /*
                 * T1121/B179 — the outputs of the plan THE BACKEND HAS, latched on the
                 * same predicate `use-frame-loop` installs on. This used to be
                 * `compile.compiled?.outputs`, the plan the app WANTED, and one
                 * unconnected required input was enough to make every tile of the
                 * refused plan bind a resource the installed program never had.
                 */
                compiledOutputs={installedPlan?.outputs ?? EMPTY_OUTPUTS}
                liveOutputs={frameLoop.liveOutputs}
                previewFps={runtime.settings.previewFps}
                previewLongEdge={runtime.settings.previewLongEdge}
                previewSinks={previewSinks}
                valueHistory={valueHistory}
                componentPath={editing.path}
                /*
                 * T1051 follow-up (§V877): the LAST two insideComponent starvations,
                 * ungated now that the pane translates ids — orbits ride the shared
                 * store through the pane's own prefix adapter (an interior node's
                 * orbit keys under its FLAT id, so it can never move a root node's
                 * camera — gated), and interest already matches on either spelling.
                 */
                orbits={previewOrbits}
                looks={looks}
                interest={previewInterest}
                // T1512b: the Panel's header phone icon opens this door's popover.
                phone={phoneView}
              />
              )}</LiveGraph>
              </AppRuntimeContext.Provider>
            </NodeInfoHost>
            </ErrorBoundary>
          }
          inspector={
            <ErrorBoundary name="Inspector">
              <AppRuntimeContext.Provider value={editing.runtime}>
              {/* T1652b: live for what it inspects and what that reads; no other write renders it. */}
              <LiveGraph store={editing.bus.store} registry={runtime.registry} shows={inspectorShows(selection)}>{(liveGraph) => (
              <InspectorPane
                nodeId={selectedNodeId}
                selection={selection}
                components={componentsView}
                {...(editing.definition === null
                  ? {}
                  : {
                      componentPage: {
                        definition: editing.definition,
                        components: componentsView,
                      },
                    })}
                graph={liveGraph}
                /*
                 * T1202/§B189 — THE SAME STARVATION §T1051 FOUND ON THE CANVAS, one pane
                 * over, and the last one of its family.
                 *
                 * This was `insideComponent ? null : compile.compiled` from §T423, the
                 * day the component editor landed, and out of the same real fear §T1051
                 * records: the plan holds FLATTENED ids, so an unprefixed inner id that
                 * happened to match a root row would report another node's size on this
                 * node's readout (§V8). Handing the pane nothing was the safe half of an
                 * answer whose other half — translate the ids — never arrived, so for
                 * every node inside every component the inspector said "— not in the
                 * compiled plan" while the row was there, and the per-input resolution
                 * rows read "connected" with no size.
                 *
                 * `componentPath` is the other half: the pane prefixes with it before it
                 * touches the plan, exactly as the canvas has since §T1019. The plan is
                 * the same one `diagnostics` and `channels` beside it come from, on
                 * purpose — the readout's "clamped" flag is a diagnostic lookup, and two
                 * compiles is two chances to disagree.
                 */
                compiled={compile.compiled}
                componentPath={editing.path}
                {...(editing.instanceParameters === undefined ? {} : { instanceParameters: editing.instanceParameters })}
                diagnostics={compile.diagnostics}
                // B46/§V61: the panel resolves through the resolver the COMPILE used.
                channels={compile.channels}
                // T893: the same accessor the timeline readout samples. A ref read, never
                // a subscription (§V16) — the panel pulls at <=10 Hz and nothing here
                // re-renders because a frame advanced.
                latestFrame={frameLoop.latestFrame}
                // T990: the value graph's own bags, enumerated by NAME, so
                // `op('lfo1').chan.` offers the channels that node is actually
                // publishing. THE supply the completion menu spent its life without
                // (§V272) — `expression-references.test.tsx` fails if it stops.
                channelNames={valueGraph.channelNames}
                // T1485b: which instances `op('…').chan` can name, off the same flattening.
                instanceChannels={valueGraph.instanceChannels}
                status={status}
                unknownParameters={runtime.unknownParameters}
                audioStatus={audioInput.status}
                /* T1043: the camera's REQUEST beside its GRANT, read live per render
                   (§V986) — the media hook is the only thing holding the open track. */
                cameraStatus={media.cameraStatus}
                screenCapture={screenCapture}
                /* T1397b: phones sending now, offered as Webcam devices. */
                phoneCameras={phoneCameras.sending}
                midi={midi}
                laser={laser.session}
                performWindows={perform.surface}
                whip={whipOutputs.surface}
              />
              )}</LiveGraph>
              </AppRuntimeContext.Provider>
            </ErrorBoundary>
          }
          viewer={
            <ErrorBoundary name="Viewer">
              <ViewerPane
                /*
                 * T1126 — THE SAME CONSUMER CLASS §T1121 FIXED, AND THE SAME LATCH.
                 *
                 * The viewer picks the declared sink off this plan's `outputs` and hands
                 * the id to `backend.present`. Fed `compile.compiled` it read the plan the
                 * app WANTED; `use-frame-loop.ts:550` refuses to install a plan carrying a
                 * compiler error, so what the GPU holds is `installedPlan` and only that.
                 *
                 * Low risk while every `$target` id derives from a stable node id — which
                 * is why §T1121 left it out of scope rather than silently widening — but a
                 * refused plan that RENAMES or ADDS the Output node hands the presentation
                 * surface an id the installed program does not carry. With no installed
                 * plan at all the pane now says it has no output, which is the honest
                 * state: the backend has never been given a program to present from.
                 */
                compiled={installedPlan}
                liveOutputs={frameLoop.liveOutputs}
                graph={compile.graph}
                backend={backend ?? null}
                pointer={pointer}
                probe={agentPorts.probe}
                orbits={previewOrbits}
                looks={looks}
                interest={previewInterest}
                /* §B220: the viewer asks for its own preview. `interest` alone was a pin on a
                   tile the GRAPH PANE had already made, so with that pane closed a camera,
                   light, geometry, material or pointset selection reached nothing at all. */
                previewSinks={previewSinks}
                previewFps={runtime.settings.previewFps}
                previewLongEdge={runtime.settings.previewLongEdge}
                /* §T1539b: Edit mapping resolves a driven Corner Pin as the perform window does. */
                liveReads={{ ...liveReads, frame: () => frameLoop.latestFrame()?.frame }}
                /* §T970 inside a component: a camera in the component the canvas is in is flown through its session bus. */
                component={insideComponent ? { path: editing.path, bus: editing.bus, graph: editing.graph } : undefined}
              />
            </ErrorBoundary>
          }
          shaderEditor={
            <ErrorBoundary name="Shader editor">
              <ShaderPane
                nodeId={selectedNodeId}
                graph={compile.graph}
                diagnostics={compile.diagnostics}
                stale={backend?.status.stale ?? false}
              />
            </ErrorBoundary>
          }
          problems={
            <ErrorBoundary name="Problems">
              <ProblemsPanel diagnostics={problems} onClear={clearProblems} actionFor={problemAction} />
            </ErrorBoundary>
          }
          performance={performancePane}
          agent={agentPane}
          terminal={terminalPane}
          timeline={
            <ErrorBoundary name="Timeline">
              {/* VN62: lanes of every automation node; writes through the bus, seeks through transport.seek. */}
              <LiveGraph store={runtime.bus.store} registry={runtime.registry} shows={timelineShows}>{(liveGraph) => (
                <TimelinePane graph={liveGraph} bus={runtime.bus} invocation={runtime.invocation} selection={selection}
                  latestFrame={frameLoop.latestFrame} fps={projectFps(runtime.settings)} range={frameRange}
                  playing={frameLoop.playing} onSeek={onSeek} registry={runtime.registry} />
              )}</LiveGraph>
            </ErrorBoundary>
          }
          controls={
            <ErrorBoundary name="Controls">
              {/* T1619b: the control menu (Reset, Set as default) is mounted HERE for the Controls
                  tab; a Panel's body on the canvas is under the graph pane's host. No fallback
                  surface: a right-click on the tab's chrome opens nothing. */}
              <ContextMenuHost bus={runtime.bus}>
                {/* T1652b: live for a control, a Panel and what a Panel lists; no other write renders it. */}
                <LiveGraph store={runtime.bus.store} registry={runtime.registry} shows={controlsShow}>{(liveGraph) => (
                <ControlsPane graph={liveGraph} registry={runtime.registry} bus={runtime.bus} invocation={runtime.invocation}
                  phone={phoneView} midi={midi} channels={compile.channels} latestFrame={frameLoop.latestFrame} />
                )}</LiveGraph>
              </ContextMenuHost>
            </ErrorBoundary>
          }
        />
        </ParameterDragContext.Provider>
        {/* T359/§V307: opened by `ui.openSettings`, never by a flag set from here. The
            host owns the open state; the top bar, `mod+,` and the palette all execute the
            one command. */}
        <ProjectSettingsHost
          bus={runtime.bus}
          settings={runtime.settings}
          onChange={onSettingsChange}
          onPreparePhoto={() => { void runtime.bus.execute("photoMapping.prepare", {}, runtime.invocation); }}
        />
        <PhotoMappingHost runtime={runtime} />
        <AutosavesDialog
          open={autosavesOpen}
          onOpenChange={setAutosavesOpen}
          list={autosave.snapshots}
          onOpenSnapshot={(key) => {
            void autosave.snapshotText(key).then((text) => {
              if (text !== undefined) project.openText(text, "autosave");
            });
          }}
        />
        <RenderVideoDialog
          open={renderVideoOpen}
          onOpenChange={(next) => {
            setRenderVideoOpen(next);
            if (!next) setRenderJobSettings(projectRenderDefaults());
          }}
          settings={runtime.settings}
          session={renderRange}
          onRender={onConfirmRenderRange}
          onFormatChange={onRenderFormatChange}
        />
        {/* T1188/§V307: the pipeline inspector, opened by `ui.showPipeline`.
            ⚑ `installed` is the latch, NOT `compile.compiled` — §B179 and §T1163 are the
            story of this app describing a plan the backend never installed, and a screen
            that explains the pipeline is opened precisely when those two have diverged.
            `compiled` rides alongside so the panel can SAY they have. The graph is the
            FLAT one (§V82): the plan's ids name flattened inner nodes. */}
        <PipelineHost
          bus={runtime.bus}
          installed={installedPlan}
          compiled={compile.compiled}
          graph={compile.flatGraph}
          registry={runtime.registry}
          telemetry={runtime.telemetry}
          {...(capabilities === null ? {} : { capabilities })}
        />
        {/* §V166: three outcomes, Save first. One dialog for every destructive verb, so
            New and Open cannot drift into asking two different questions. */}
        <UnsavedChangesDialog
          open={project.confirm !== null}
          action={project.confirm?.action ?? ""}
          onSave={() => project.confirm?.save()}
          onDiscard={() => project.confirm?.discard()}
          onCancel={() => project.confirm?.cancel()}
          busy={project.busy}
        />
        <CommandPalette />
        {/* §T1391b: the perform key (and every other binding) works inside a perform window. */}
        {perform.windows.map((child, index) => (
          <KeymapWindowTarget key={index} target={child} />
        ))}
        {/* Inside the KeymapProvider on purpose: the shortcuts tab reads the RESOLVED
            keymap from its context, so mounting it outside would list nothing (T200). */}
        <HelpHost
          bus={runtime.bus}
          nodes={definitions}
          {...(helpScope === undefined ? {} : { scope: helpScope })}
        />
      </KeymapProvider>
    </AppRuntimeContext.Provider>
  );
}

/**
 * File actions in the top bar.
 *
 * Buttons, not handlers: each one executes the bus command the keymap already names, so
 * the button and mod+s cannot drift apart and the palette lists the same two (§V29,
 * §V52, §V55). Native `<button>`s, so they are in tab order with a focus ring (§V19).
 */
function ProjectActions({
  busy,
  onNew,
  onOpen,
  onSave,
  onAutosaves,
  onMapPhoto,
  onSettings,
  onHelp,
  onToggleAudioTrack,
  onSaveAudioTrack,
  recordingAudioTrack,
  audioTrackFrames,
}: {
  busy: boolean;
  onNew: () => void;
  onOpen: () => void;
  onSave: () => void;
  onAutosaves: () => void;
  onMapPhoto: () => void;
  onSettings: () => void;
  onHelp: () => void;
  onToggleAudioTrack: () => void;
  onSaveAudioTrack: () => void;
  recordingAudioTrack: boolean;
  audioTrackFrames: number;
}) {
  const [fileOpen, setFileOpen] = useState(false);
  const choose = (action: () => void): void => { setFileOpen(false); action(); };
  return (
    <>
      <PopoverRoot open={fileOpen} onOpenChange={setFileOpen}>
        <PopoverTrigger asChild><Button aria-label="File" aria-haspopup="menu" disabled={busy}
          onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); setFileOpen(true); } }}>file</Button></PopoverTrigger>
        <PopoverContent align="start" role="menu" aria-label="File actions" className={topBarStyles.fileMenu} onKeyDown={event => {
          const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
          if (items.length === 0) return;
          const current = items.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
            : event.key === "ArrowDown" ? (current + 1) % items.length
              : event.key === "ArrowUp" ? (current - 1 + items.length) % items.length : null;
          if (next !== null) { event.preventDefault(); items[next]?.focus(); }
        }}>
          <div className={topBarStyles.fileMenuRows}>
            <Button role="menuitem" aria-label="New project" onClick={() => choose(onNew)} disabled={busy} data-testid="project-new">New project</Button>
            <Button role="menuitem" aria-label="Open project" onClick={() => choose(onOpen)} disabled={busy} data-testid="project-open">Open project…</Button>
            <Button role="menuitem" aria-label="Save project" onClick={() => choose(onSave)} disabled={busy} data-testid="project-save">Save project</Button>
            <Button role="menuitem" onClick={() => choose(onAutosaves)} disabled={busy} data-testid="project-autosaves">Autosaves…</Button>
            <hr className={topBarStyles.fileMenuSeparator} />
            <Button role="menuitem" onClick={() => choose(onMapPhoto)} disabled={busy}>Map from photo…</Button>
            <hr className={topBarStyles.fileMenuSeparator} />
            <Button role="menuitem" onClick={() => choose(onToggleAudioTrack)} disabled={busy}>
              {recordingAudioTrack ? "Stop recording audio features" : "Record audio features to a track"}
            </Button>
            <Button role="menuitem" onClick={() => choose(onSaveAudioTrack)} disabled={busy || audioTrackFrames === 0}>
              Save audio feature track ({audioTrackFrames} frames)
            </Button>
          </div>
        </PopoverContent>
      </PopoverRoot>
      <Button
        aria-label="Project settings"
        onClick={onSettings}
        data-testid="open-project-settings"
      >
        settings
      </Button>
      {/* The owner looked for help in the top bar and did not find it. Same command as
          mod+/ and the palette entry — one route, three doors (§V29, §V52). */}
      <Button aria-label="Help" onClick={onHelp} data-testid="open-help">
        help
      </Button>
    </>
  );
}
