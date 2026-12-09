import { createContext, useCallback, useContext, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { CommandResult } from "@domain/types/commands.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import type { GraphStoreView } from "@domain/graph/store.ts";
import type { EdgeGeometryStore } from "@editor/edges/edge-geometry.ts";
import type { TieView } from "@editor/edges/tie-view.ts";
import type { RenameSessionStore } from "@editor/nodes/rename-session.ts";
import type { KindLabelRegistry } from "@editor/nodes/kind-label.ts";
import type { NodeRegistryView } from "@nodes/registry/registry.ts";
import type { ComponentRegistryView } from "@domain/components/index.ts";
import type { EdgeFlowStore } from "@editor/edges/edge-flow-command.ts";
import type { NodeTimingScaleSource } from "@editor/nodes/node-timing.ts";
import type { TimingOverlayStore } from "@editor/nodes/timing-overlay-command.ts";
import type {
  AgentActivity,
  NodeRunStatus,
  NodeRuntimeSnapshot,
  NodeRuntimeSource,
} from "./node-runtime.ts";

/**
 * What a node or an edge component needs, handed down once by the canvas instead of
 * threaded through React Flow's `data` on every projection.
 *
 * Keeping the read-only store here (rather than copying node state into `data`) is what
 * makes §V1 and §V16 hold at the same time: React Flow's arrays carry identity and
 * geometry only, each node subscribes to its own document slice, and per-frame metrics
 * arrive on a separate channel that the document never sees.
 */
/** The three per-node flags a TD-style badge toggles, each its own bus command. */
export type NodeToggleCommand = "node.toggleBypass" | "node.toggleDisplay" | "node.toggleRender";

export interface GraphCanvasContextValue {
  /** Read-only document projection. Mutation goes through `dispatch` (§V1, §V29). */
  store: GraphStoreView;
  registry: NodeRegistryView;
  runtime: NodeRuntimeSource;
  /**
   * Where each edge tells the canvas where it is (§V14b, §V14c).
   *
   * Written by `SignalEdge` on every render, read only when a drop lands — so an edge is
   * a target because it is DRAWN, not because something re-derived its geometry. Not
   * React state, deliberately: it changes at pointer rate during a node drag and nothing
   * renders from it (§V16).
   */
  edgeGeometry: EdgeGeometryStore;
  /**
   * T1821b — where each wire tie is drawn: the document's positions, and the tie in the
   * hand while it is dragged (`tie-view.ts`). A wire reads its route's points here, so it
   * follows a dragged tie without the document being written until the drop (§V15).
   */
  ties: TieView;
  /** Every semantic edit the view makes, as one atomic patch on the bus (§V29, §V32). */
  dispatch: GraphDispatch;
  /**
   * Current canvas selection (§V101): a per-node toggle acts on it when the node is in it.
   *
   * ⚑ T1177 — A GETTER, AND THE FUNCTION SIGNATURE IS THE FIX. This was the array, which
   * meant the canvas context value changed identity on every selection change, which meant
   * EVERY `NodeView` AND EVERY `SignalEdge` REPAINTED WHEN YOU CLICKED A NODE — a context
   * read is not something `React.memo` can protect a component from.
   *
   * Splitting selection into a second context (the obvious move) buys nothing: every node
   * consumes it, so every node still wakes. Nothing here RENDERS from the selection —
   * React Flow already hands each node its own `selected` prop, so the highlight repaints
   * exactly the two nodes whose flag moved. The list is read at EVENT time, by the one
   * caller that has ever wanted it, to decide whether a badge press acts on this node or
   * on the whole selection. A read at event time wants a getter, not a subscription.
   */
  selection: () => readonly NodeId[];
  /**
   * Runs a selection-scoped node toggle through the bus command the keymap and the
   * context menu already use, never a raw patch (§V101, §V102, §V29, §V52) — so the
   * badge, the hotkey and the menu item are one implementation, not three.
   */
  toggleUi: (command: NodeToggleCommand, nodeIds: readonly NodeId[]) => void;
  /**
   * Which node's title is currently an input box (T415). Not document state — it produces
   * no patch and reaches no file — so it rides the context beside `selection` rather than
   * the store (§V16).
   */
  renameSession: RenameSessionStore;
  /**
   * Opens the inline editor by running `ui.beginRename` — the same command `n` and the
   * context menu's "Rename…" name. Exactly why `toggleUi` exists beside it: a double-click
   * on the title, the hotkey and the menu row are one implementation, not three (§V78).
   */
  beginRename: (nodeId: NodeId) => void;
  /**
   * Commits an inline rename through the SAME `node.rename` command the bus, the menu and
   * an agent use (§V29, §V61). The node header supplies the argument nothing supplied
   * before (B60); it does not own a second rename, so §V128's reference rewrite and the
   * §V325 collision refusal happen in the one place they already happen.
   *
   * T1593b: `exact` is the command's own flag. The title editor passes it when the person
   * switched the kind prefix off, so the name is stored as typed.
   */
  renameNode: (nodeId: NodeId, label: string, exact?: boolean) => Promise<CommandResult<"node.rename">>;
  /**
   * T1597b: where a node's low-zoom kind label registers, so the canvas can tell it the
   * zoom without rendering anything (`kind-label.ts`).
   */
  kindLabels: KindLabelRegistry;
  /**
   * T599: brings the problems pane to the front — the node's "+N more" chip, when a
   * node carries more diagnostics than its one message line can show.
   */
  showProblems: () => void;
  /**
   * T602: enter a component instance — double-click's door onto the SAME
   * `graph.diveIn` the keymap and the context menu run (§V78, never a second
   * implementation).
   */
  diveIn: (nodeId: NodeId) => void;
  /** T603: catalogue view for instance marks (version, upgrade). Absent in bare fixtures. */
  components?: ComponentRegistryView | undefined;
  /** Preview slot. Track J (T34) fills it; until then the region stays empty. */
  renderPreview?: ((nodeId: NodeId) => ReactNode) | undefined;
  /**
   * Inline control slot — doc §17.2 wants the few important parameters on the node
   * itself, with the full set in the inspector. The control kit is track G (T37), so
   * this is where it plugs in without either track editing the other's files.
   */
  renderControls?: ((nodeId: NodeId) => ReactNode) | undefined;
  /**
   * T1512b — header chrome a node type brings of its own, drawn after P/B/M: the Panel's
   * phone icon. The composition root fills it (`control-bodies.tsx`); absent, nothing.
   */
  renderHeaderControls?: ((nodeId: NodeId) => ReactNode) | undefined;
  /**
   * T892 — THERE IS NO `previewInspect` SEAM ANY MORE, and its removal is the point.
   *
   * The camera toggle used to be handed down here so the node HEADER could draw it, which
   * T675 chose because the shared preview surface (`panes.module.css .previewSurface`) is
   * a full-pane canvas at `--z-canvas-overlay` (30) while everything inside a node is
   * trapped in `.react-flow__viewport`'s stacking context at z-index 2 — the composited
   * tile paints over any chrome inside the slot, and no z-index reachable from in here can
   * beat it.
   *
   * That stacking fact is unchanged and still governs everything this file hands to a
   * node. What changed is the conclusion: the owner asked three times for the control to
   * be ON the picture, and the reason is the node TITLE — a conditional fourth button in
   * the `P B M` row made the header's width depend on whether a node had a camera, and
   * squeezed the name to `ha…`. So the control is no longer node chrome at all. It is
   * drawn by a PANE-level layer that is a sibling of the compositing surface
   * (`editor/viewer/preview-inspect-overlay.tsx`), which is the only place a control on a
   * live tile can live.
   *
   * The rule this file still enforces, for whoever adds the next piece of preview chrome:
   * CHROME THAT MUST BE LEGIBLE OVER A LIVE TILE CANNOT BE RENDERED BY A NODE. Either the
   * node header (`previewLens` below) or that pane-level layer — never the slot.
   */
  /**
   * T685 — the preview LENS marker, moved out of the tile for §V633's reason.
   *
   * It is §V70a's warning: a preview being shown through a lens is NOT the node's real
   * output, and a display transform that outlives the inspection hides which node is
   * wrong. It was drawn in the tile's bottom-right corner, which means it was occluded by
   * the composited tile — invisible EXACTLY when the preview is live, which is the one
   * case it exists to warn about. Strictly worse than the toggle's version of the same
   * bug: a control you cannot find is a nuisance, a warning you cannot see is a wrong
   * answer nobody is told about.
   *
   * A SOURCE, not a rendered node: the marker has to change when the lens does, and the
   * store is the only thing that can say so. Typed structurally rather than by importing
   * the lens store — `@editor/viewer` imports this package, so naming its type here would
   * close a cycle.
   */
  previewLens?: ((nodeId: NodeId) => PreviewLensSource | null) | undefined;
  /**
   * T1010 — is the per-node timing overlay drawn? `ui.toggleTimingOverlay`'s store, OFF by
   * default. A node reads it to decide whether to MOUNT the overlay at all: off has to
   * mean unmounted, because a mounted component that renders nothing still wakes on every
   * 10 Hz sample (§V836).
   */
  timingOverlay: TimingOverlayStore;
  /**
   * T1010 — the graph-wide GPU-ms denominator the overlay's bar is a share OF. Read only
   * by the overlay leaf, which also feeds it; nothing above a node subscribes, which is
   * what keeps a sample from committing the canvas (§V836).
   */
  timingScale: NodeTimingScaleSource;
  /**
   * T1013 — are the animated flow dashes drawn? `ui.toggleEdgeFlow`'s store, OFF by
   * default. An edge reads it to decide whether to MOUNT its flow layer: off has to mean
   * unmounted, because that layer is what holds the per-source-node runtime subscription
   * and a mounted one would wake every edge on screen ten times a second (§V836).
   */
  edgeFlow: EdgeFlowStore;
}

/** T685: the marker text for this node's lens, and a subscription to changes in it. */
export interface PreviewLensSource {
  /** Null while the picture is unaltered — the quiet case stays quiet (§V90). */
  marker(nodeId: NodeId): string | null;
  subscribe(nodeId: NodeId, listener: () => void): () => void;
}

export type GraphDispatch = (operations: GraphPatchOperation[], label: string) => void;

export const GraphCanvasContext = createContext<GraphCanvasContextValue | null>(null);

export function useGraphCanvas(): GraphCanvasContextValue {
  const value = useContext(GraphCanvasContext);
  if (value === null) {
    throw new Error("Graph canvas components must be rendered inside <GraphCanvas>.");
  }
  return value;
}

/**
 * Subscribe one component to one node's runtime slice (§V16). Nothing else re-renders
 * when a metric ticks, and the store coalesces those ticks to <= 10 Hz.
 */
export function useNodeRuntime(source: NodeRuntimeSource, nodeId: NodeId): NodeRuntimeSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(nodeId, listener),
    [source, nodeId],
  );
  const snapshot = useCallback(() => source.get(nodeId), [source, nodeId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * T2082b — the node's PREVIEW alone (which output, its state, its size), for the slot that
 * draws it. The store holds the same `preview` object while it says the same thing
 * (`samePreview`), so a tick that moved only `gpuMs` returns the object this already has and
 * the slot does not render: on a playing show that was ten renders a second of every node
 * whose pass is timed.
 */
export function useNodePreviewRuntime(source: NodeRuntimeSource, nodeId: NodeId): NodeRuntimeSnapshot["preview"] {
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(nodeId, listener),
    [source, nodeId],
  );
  const preview = useCallback(() => source.get(nodeId).preview, [source, nodeId]);
  return useSyncExternalStore(subscribe, preview, preview);
}

/**
 * The half of a node's runtime slice that changes when something MOVED, not when a number
 * ticked — status, diagnostics, agent presence.
 *
 * These are exactly the fields `createNodeRuntimeStore`'s own `isStructural` flushes
 * immediately rather than coalescing behind the 100 ms metric tick, and that is not a
 * coincidence: they are the ones a person must see at once, while `gpuMs`,
 * `resultAgeFrames` and the inference numbers are readouts.
 *
 * T1010/§V836 — WHY THE DISTINCTION IS A HOOK. `useNodeRuntime` hands back the whole
 * snapshot, so a subscriber wakes when ANY field moves. `NodeView` used it to draw a
 * `gpuMs` label in its header, which meant every node on the canvas re-rendered ten times
 * a second, forever, re-measuring all of its handles each time — the shape §V836 measured
 * in the inspector, spread across the whole graph. Moving the number into a leaf
 * (`NodeTimingOverlay`) only pays off if the parent stops listening for it, so this hook
 * is the other half of that fix and not an optimisation on its own.
 *
 * The cached projection is what makes it work: `useSyncExternalStore` bails out of the
 * re-render when `getSnapshot` returns the value it already has, so a tick that moved only
 * a number returns the identical object and the node does not render.
 */
export interface NodeStructuralState {
  status: NodeRunStatus;
  message: string | null;
  /** T1487b — an inference node's run state, drawn on the node. */
  inferenceNote: NodeRuntimeSnapshot["inferenceNote"];
  errorCount: number;
  warningCount: number;
  agent: AgentActivity | null;
}

export function useNodeStructuralState(
  source: NodeRuntimeSource,
  nodeId: NodeId,
): NodeStructuralState {
  const cache = useRef<NodeStructuralState | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(nodeId, listener),
    [source, nodeId],
  );
  const snapshot = useCallback((): NodeStructuralState => {
    const next = source.get(nodeId);
    const previous = cache.current;
    if (
      previous !== null &&
      previous.status === next.status &&
      previous.message === next.message &&
      previous.inferenceNote === next.inferenceNote &&
      previous.errorCount === next.errorCount &&
      previous.warningCount === next.warningCount &&
      previous.agent === next.agent
    ) {
      return previous;
    }
    const projected: NodeStructuralState = {
      status: next.status,
      message: next.message,
      inferenceNote: next.inferenceNote,
      errorCount: next.errorCount,
      warningCount: next.warningCount,
      agent: next.agent,
    };
    cache.current = projected;
    return projected;
  }, [source, nodeId]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
