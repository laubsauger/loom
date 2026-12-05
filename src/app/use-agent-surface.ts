import { useEffect, useMemo, useRef } from "react";
import { createAgentToolSurface } from "@agent/index.ts";
import type {
  AgentPorts,
  AgentRuntimeMetrics,
  AgentToolSurface,
  CapabilityGrantRoute,
} from "@agent/index.ts";
import { frameClockVerdict } from "@runtime/telemetry/frame-clock.ts";
import { performModeFor } from "./perform-mode.ts";
import { attachStateSources } from "@domain/commands/index.ts";
import type { ValueChannelsSnapshot } from "@domain/commands/index.ts";
import type { Actor, CapabilityClass } from "@domain/types/commands.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { NodeId, Revision } from "@domain/types/ids.ts";
import { MCP_GRANT_LIVE_SOURCES_FLAG, MCP_HELPER_GRANT_EXPORT_COMMAND } from "../mcp/client-config.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { readLoomTiming, timingHostOf } from "./loom-timing.ts";

/**
 * The agent tool surface, constructed (B12, T220, §V39, §V42).
 *
 * ## What was wrong
 *
 * `createAgentToolSurface` had no caller anywhere in `src/app/**`. The surface was built,
 * tested and absent from the product: an agent could not read the graph, propose a patch
 * or be seen doing either, and the only visible symptom was an acceptance test whose
 * docblock explained the gap. This hook is the seam that was missing.
 *
 * ## Sources, not ports
 *
 * §V39 says an adapter is transport plus schema. Selection, diagnostics, runtime metrics
 * and the project envelope are state the graph document does not hold, and the surface
 * used to take them as INJECTED PORTS — references to this tree's own objects, which
 * works in-tab and nowhere else. They are bus QUERIES now (T175), so the composition root
 * ATTACHES them: `attachStateSources` publishes `selection.get`, `diagnostics.get`,
 * `runtime.metrics` and `project.get`, and an out-of-process MCP server reads exactly
 * what an in-tab call reads.
 *
 * Registration is honest by construction — a query exists only once a source is attached,
 * so `hasQuery("selection.get")` is the truthful answer to "can anything read the
 * selection right now", which is what the tool's availability check asks.
 *
 * ## Live reads through refs
 *
 * The sources close over refs rather than over render values. A source that captured this
 * render's `selection` would report a stale answer for the rest of the session, and
 * re-attaching on every render would re-register nothing (the bus has no unregister) while
 * churning the surface. One surface per runtime; one set of sources; both read live.
 *
 * ## Transports are not built here (T397)
 *
 * This hook used to call `registerWebMcp` and discard what it returned, which is how the
 * app came to publish twenty-eight document-editing tools while being unable to tell
 * anyone whether it had (§V338). Publication moved to `useMcpTransports`, which registers
 * AND records the result somewhere a human can read it. This hook stays transport-free,
 * which is also what §V192 asks of everything around the surface.
 */

/** The agent this build talks to. §V30: an agent is an actor, never anonymous. */
export const AGENT_ACTOR: Actor = { kind: "agent", id: "assistant", label: "Assistant" };

/**
 * WHAT A BROWSER TAB CAN ACTUALLY GRANT — one thing, since T1220 (T1097, §V38).
 *
 * The finding, live: `render_preview` was published to this page's WebMCP and bridge
 * transports while the `export` grant it checks was issuable ONLY by `--grant-export` on
 * the stdio server's own invocation. There is no in-page grant UI, so no tab could ever
 * hold it. A check with no grant path is not a permission, it is a refusal wearing one —
 * §V38's "permanent denial in a costume" — and the refusal read "ask the user, through the
 * app's confirm flow", sending the caller at a wall that cannot move.
 *
 * Declaring it is the floor, not the fix: the honest resolutions are to BUILD the in-page
 * grant (a page asking to render and read back pixels is a real capability decision and
 * needs a surface that makes the ask legible, not a yes button) or to STOP PUBLISHING these
 * tools to a tab. Until one of those is decided, the caller is told the truth instead of
 * being told to wait for a prompt nobody sends.
 *
 * ## T1220 built one of the two routes, and split the class it needed
 *
 * The owner's reframing: *"in the end what we want is to be able to pass out SNAPSHOTS of
 * different canvases / node outputs"* — which is not `export`. So `render_preview` and
 * `describe_output` moved to `previewSnapshot`, a tile-bounded class this tab CAN hold,
 * issued by `applyBridgeOperatorConsent` while a bridge the human paired is attached to a
 * helper the human started with `--grant-export`. `obtainable: true` is therefore a
 * truthful "not yet" here, not a wall in disguise: the thing that changes the answer is a
 * gesture the person at the keyboard can actually perform, and the guidance names it.
 *
 * `export` and `localFile` are unchanged and still permanent refusals in a tab, and the
 * `export` route now says WHY as well as HOW — T1220's own finding about a refusal that
 * "explains the MECHANISM at length and never says why". `read_points` (export) and
 * `save_project` (localFile) are what still sit behind them.
 */
export const PAGE_GRANT_ROUTES = {
  export: {
    obtainable: false,
    guidance:
      "No surface in this browser tab can issue the export grant, and the reason is not bureaucracy: this live document may contain your camera, and export means full-fidelity pixels of whatever is in it leaving the app — a webcam node at capture resolution is a camera frame. It exists only on the out-of-process Loom MCP server, whose own invocation carried `--grant-export`, and it belongs to that server's headless document; attaching this tab to the bridge does not carry it over. To SEE this document instead of reading it out, render_preview and describe_output need only the tile-bounded `previewSnapshot` capability, which a paired bridge does carry (T1220). For full-fidelity pixels, use the app's own export and record controls, which the person at the keyboard drives.",
  },
  /**
   * T1220. Obtainable, and the guidance is the recipe — both halves, in order, because a
   * caller that has one of them and not the other gets no capability and needs to know
   * which half is missing.
   */
  previewSnapshot: {
    obtainable: true,
    guidance:
      "A snapshot is a tile of a named output at the size this tab already draws it, and this tab CAN hold that capability — but only while it is attached to a local Loom helper whose own invocation carried the export flag, and whose pairing code the person at the keyboard typed into the agent panel's Connections section. Both are that person's to do and neither can be done from here: ask them to run " +
      `\`${MCP_HELPER_GRANT_EXPORT_COMMAND}\`` +
      " in the project and enter the code it prints. Note that a picture of a node fed by a camera or a screen capture is a camera frame, downscaled: it is bounded to a thumb (128 px) unless that helper was also started with " +
      `\`${MCP_GRANT_LIVE_SOURCES_FLAG}\`` +
      ", which no other flag implies.",
  },
  localFile: {
    obtainable: false,
    guidance:
      "No surface in this browser tab can issue the localFile grant. The user saves through the app's own Save control, which opens the browser's file picker — the consent gesture a tool call cannot stand in for. To take the project out without writing a file, call serialize_project: it returns the text Save would write (T1856b).",
  },
  /**
   * T1494b: `import_component`. T1510b: obtainable, by ASKING — the first call that needs it
   * files an Allow/Deny card in the agent pane's pending list (`ask`), and an Allow reaches
   * `onOperatorGrant` below. The grant is the session's: a bridge detach revokes it
   * (`applyBridgeOperatorConsent`), and a new document is a new bus with no grants at all.
   */
  componentInstall: {
    obtainable: true,
    guidance:
      "This tab asks the person at the keyboard: the first call that needs it puts an Allow / Deny card under Pending changes in the agent panel. Call the tool again once they choose Allow; the grant lasts for this session and ends when the bridge detaches. If they choose Deny it stays refused for the session. They can also install a component file themselves by dropping it on the canvas.",
    ask: {
      label: "Allow component install",
      summary: "Lets the agent add component files to this document for this session.",
    },
  },
} satisfies Partial<Record<CapabilityClass, CapabilityGrantRoute>>;

export interface AgentSurfaceState {
  readonly selection: readonly NodeId[];
  /** T304: whether the transport is playing — the frame-clock verdict's first fact. */
  readonly playing: boolean;
  /** Everything the problems surface shows: compile, runtime, autosave, project (§I.diag). */
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /**
   * The document revision the COMPILE-derived diagnostics above were produced from (T596).
   *
   * Not `store.getRevision()`, and the difference is the whole point: the store's revision
   * is what the document is at NOW, so stamping the answer with it would make every list
   * look current — including one taken before the compile that would have found the
   * problem. This is the revision the list actually saw.
   */
  readonly diagnosticsRevision: Revision | (() => Revision);
  /**
   * T1299: the bags the app's one per-frame value evaluation last published (§V275).
   * Absent where no value graph runs, and then `values.channels` is never registered.
   */
  readonly channels?: () => ValueChannelsSnapshot;
  /**
   * T1856b: the app's one unsaved-work flag (`useDocumentDirty().isDirty`), read at the call.
   * Attached as `project.dirty`; absent, the query is never registered.
   */
  readonly dirty?: () => boolean;
}

export function useAgentSurface(
  runtime: AppRuntime,
  state: AgentSurfaceState,
  ports: AgentPorts = {},
): AgentToolSurface {
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    attachStateSources(runtime.bus, {
      selection: () => ({ nodeIds: [...stateRef.current.selection], edgeIds: [] }),
      diagnostics: () => ({
        diagnostics: stateRef.current.diagnostics,
        // T1652b: a function is read HERE, when the surface is asked — the list is also
        // the list of every values-only revision compiled since the root last rendered.
        revision: typeof stateRef.current.diagnosticsRevision === "function" ? stateRef.current.diagnosticsRevision() : stateRef.current.diagnosticsRevision,
      }),
      metrics: (): AgentRuntimeMetrics => {
        // §V16: sampled from the hub on demand. Nothing is pushed, and no per-frame data
        // enters the document store on the way.
        const snapshot = runtime.telemetry.snapshot();
        /*
         * T304: the frame-clock verdict, judged in ONE place (frame-clock.ts) and fed
         * this surface's local facts. The agent is the MORE important reader: a
         * CDP-driven session is hidden by default, and an agent reading zeros here has
         * repeatedly concluded the tool was broken (§V434 x9, §V560).
         */
        const frameClock = frameClockVerdict({
          playing: stateRef.current.playing,
          hidden: typeof document !== "undefined" && document.visibilityState === "hidden",
          settings: runtime.settings,
          recentFrameTimes: runtime.telemetry.recentFrameTimes(),
          now: typeof performance === "undefined" ? Date.now() : performance.now(),
        });
        return {
          frameClock,
          // T1919b: so a frame rate is read knowing whether the editor's tiles were in it.
          performMode: performModeFor(runtime.bus).on(),
          timingAvailable: snapshot.timingAvailable,
          framesRendered: snapshot.framesRendered,
          lastFrameIndex: snapshot.lastFrameIndex,
          frameGpuMs: snapshot.frame.gpuMs,
          passCount: snapshot.plan?.passes.length ?? 0,
          nodeCount: snapshot.plan?.nodeCount ?? 0,
          prunedCount: snapshot.plan?.prunedCount ?? 0,
          estimatedResourceBytes: snapshot.plan?.estimatedResourceBytes ?? null,
          memoryBudgetBytes: snapshot.plan?.memoryBudgetBytes ?? null,
          overBudget: snapshot.overBudget,
          // T1295: the frames this figure is NOT describing, so an agent reading frameGpuMs
          // can tell a partial measurement from a whole one.
          droppedTimingFrames: snapshot.frame.droppedFrames ?? 0,
          // T1882b gap 8: what a scene switch cost in frames, read from outside the frame.
          longestFrameGapMs: runtime.telemetry.takeLongestFrameGap(),
          heldTicks: snapshot.heldTicks,
          lastBuild:
            snapshot.build === null
              ? null
              : {
                  effectsBuilt: snapshot.build.effectsBuilt,
                  effectsReused: snapshot.build.effectsReused,
                  effectsWarmed: snapshot.build.effectsWarmed ?? 0,
                  resourcesCreated: snapshot.build.resourcesCreated,
                  resourcesReused: snapshot.build.resourcesReused,
                  installMs: snapshot.build.installMs ?? null,
                  syncMs: snapshot.build.syncMs ?? null,
                },
          // T1882b: what the Performance pane already shows per node, for an agent to rank.
          nodes: snapshot.nodes.map((row) => ({
            nodeId: row.nodeId,
            label: row.label,
            sourcePath: row.sourcePath,
            passCount: row.passCount,
            gpuMs: row.gpu.ms,
            cpuMs: row.cpu.ms,
          })),
          // T2032b: where a live picture loses time: the render loop, body streams, WHIP sessions.
          timing: readLoomTiming(timingHostOf(runtime)),
        };
      },
      // T1858b: settings from the STORE, as a save reads them (`projectDocument`).
      // `runtime.project` holds the copy the document was opened with (§V177).
      project: () => ({ ...runtime.project, settings: runtime.settings }),
      ...(stateRef.current.dirty === undefined ? {} : { dirty: () => stateRef.current.dirty?.() ?? false }),
      ...(stateRef.current.channels === undefined
        ? {}
        : { channels: () => stateRef.current.channels?.() ?? { nodes: [] } }),
    });
  }, [runtime]);

  const surface = useMemo(
    () =>
      createAgentToolSurface({
        bus: runtime.bus,
        actor: AGENT_ACTOR,
        projectId: runtime.invocation.projectId,
        ports,
        // T1097: what this surface can and cannot ever be granted, as data. See above.
        grantRoutes: PAGE_GRANT_ROUTES,
        // T1510b: the person's Allow on a grant card, written by the grant store's owner.
        // The surface only files cards for the classes the routes above `ask` for (§V38).
        onOperatorGrant: (capability) => {
          runtime.bus.grants.grant(AGENT_ACTOR, capability);
        },
        // T1856b: a person reads this surface's pending list (the agent pane), so a tool
        // that would discard unsaved work files its Allow / Deny card there.
        operatorConfirms: true,
        // No `requireApproval` here on purpose. §V42 requires agent activity to be
        // VISIBLE and revertible, which the presence pane provides; holding every edit
        // for a click is a product policy nobody has asked for, and the surface already
        // supports it the day someone does.
      }),
    [runtime, ports],
  );

  return surface;
}
