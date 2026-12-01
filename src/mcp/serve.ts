import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { createGraphStore } from "../domain/graph/store.ts";
import { createDomainBus } from "../domain/commands/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createAgentToolSurface, type AgentToolSurface } from "../agent/surface.ts";
import { registerProjectCommands } from "../app/project-commands.ts";
import { buildProjectFile, loadProject, type LoadProjectSuccess } from "../domain/project/index.ts";
import { createComponentSystem } from "../domain/components/index.ts";
import { retainedProjectAssets } from "../domain/media/file-reference.ts";
import { SCHEMA_VERSION } from "../domain/types/schemas.ts";
import { attachStateSources } from "../domain/commands/index.ts";
import { registerCompileCommand } from "../app/compile-command.ts";
import { registerResetFeedbackCommand } from "../app/runtime-commands.ts";
import { registerTransportCommands, type TransportHandlers } from "../app/transport-commands.ts";
import { loadMeshes, meshRequests, meshRequestsKey } from "../app/mesh-loader.ts";
import type { PreparedMesh } from "../points/mesh.ts";
import { localMediaFile } from "../tooling/local-media-file.ts";
import { defaultWarmupFrames, temporalStateOf } from "../runtime/execution/temporal-state.ts";
import { readProblemSources, type ProblemSource } from "../app/problem-sources.ts";
import { retainDiagnostic } from "../app/diagnostic-buffer.ts";
import type { RuntimeDiagnostic } from "../domain/types/diagnostics.ts";
import { compileGraph, flattenComponents, timelineStructureRequest, type CompileRequest } from "../compiler/index.ts";
import { buildTimelineStructure } from "../domain/presets/timeline-cues.ts";
import type { BackendCapabilities } from "../domain/types/backend.ts";
import { frameFromClock, type FrameEvaluationInput } from "../domain/types/frame.ts";
import { DEFAULT_PROJECT_SETTINGS, type ProjectDocument, type ProjectSettings } from "../domain/types/graph.ts";
import { createVgpuBackend } from "../runtime/backend/vgpu/vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createAgentPorts } from "../runtime/export/agent-ports.ts";
import { createNodeLibraryCatalogue } from "../examples/catalogue.ts";
import { createMcpConnection, type McpConnection } from "./server.ts";
import { createBridgeHost, type BridgeStatus } from "./bridge-host.ts";
import { createDeviceDoors, type DeviceDoors } from "@devices/doors.ts";
import type { TerminalHost } from "@devices/terminal-host.ts";
import type { UdpSocketFactory } from "@devices/device-hub.ts";
import {
  HELPER_ALL_BANNER,
  HELPER_ALL_DEVICES_ONLY_REFUSAL,
  HELPER_ALL_FLAG,
  HELPER_DEVICES_ONLY_FLAG,
  HELPER_FORCE_FLAG,
  HELPER_PHONE_BANNER,
  HELPER_PHONE_FLAG,
  HELPER_TERMINAL_FLAG,
  bridgeForceRefused,
  bridgeHeldRemedy,
  bridgeTakenOver,
  pairingCodeBlock,
  type HelperBuildIdentity,
} from "@devices/helper.ts";
import { BRIDGE_PORT } from "@devices/transport/bridge-wire.ts";
import { defaultHandoffDir } from "./bridge-handoff.ts";
import { MCP_GRANT_LIVE_SOURCES_FLAG, MCP_GRANT_PREVIEW_FLAG } from "./client-config.ts";
import { findBridgeHolder, takeOverBridge } from "./bridge-takeover.ts";

/**
 * The out-of-process MCP server (T290, T294): a HEADLESS Loom on stdio — store,
 * bus, full node catalogue, the agent tool surface, and, when Dawn is available, a
 * REAL GPU: the graph compiles on every revision, a frame renders, and
 * `render_preview` / `describe_output` / `read_points` return actual pixels and
 * numbers over the wire. Backend diagnostics stream on the existing notification
 * channel, so an observing client sees failures the moment they happen instead of
 * polling get_diagnostics.
 *
 * Without a GPU everything graph-shaped still works in full and the pixel tools
 * report unavailable-as-data — stated once, loudly, at startup.
 *
 * Frames are OFFLINE mode with a monotonically stepped index (§V44: the frame is the
 * clock; there is no rAF here and no wall time in any evaluation).
 *
 * ## AND IT IS THE BRIDGE (T451)
 *
 * The headless twin was always the gap: an agent talking to this process builds a graph the
 * owner will never see. So this process ALSO listens on loopback, and a Loom tab can
 * attach to it from a button in the agent panel with a pairing code this server prints.
 * While a tab is attached, `tools/list` and `tools/call` are answered by THAT tab's surface,
 * against the live document behind the visible canvas.
 *
 * The owner's MCP client config does not change, which is the constraint the whole design
 * is built around: the same `node … serve.ts --grant-export` invocation, one new listener.
 *
 * ## TWO OF THESE PROCESSES CAN EXIST AT ONCE, AND THAT IS NOT A MISCONFIGURATION (T921)
 *
 * MEASURED: Claude Desktop spawns TWO of this process from ONE config entry, a second apart.
 * The port is a constant, so one binds and one does not — and the one Desktop actually talks
 * to was consistently the second, which is always the loser. It used to keep serving a full
 * catalogue from its own headless document, so the owner's canvas never moved and the
 * pairing code it printed named a listener that had never bound. Now the loser PROXIES the
 * winner, and a server that cannot bind keeps retrying until the port frees. `bridge_status`
 * makes all of it readable on demand. See `bridge-host.ts`.
 *
 * With nothing attached this serves headless exactly as before — that path works and the
 * tests depend on it — but says so in the `instructions`, in every tool description and in
 * every tool result, so "the agent built a graph I cannot see" is never silent (§V338).
 *
 * ## TWO ENTRY POINTS LIVE HERE, AND ONE OF THEM IS NOT AN MCP SERVER (T1111)
 *
 * `serveStdio()` is the above. `serveDevices()` — `pnpm helper --devices-only` — is the
 * loopback DEVICE bridge and nothing else: no store, no bus, no catalogue, no tool surface,
 * no GPU and no JSON-RPC on stdin. It is here rather than under `src/devices/` because the
 * listener it needs is `bridge-host.ts` and §V901 runs mcp → devices, never the reverse;
 * `createDeviceHelper` below carries that trade in full.
 */

/**
 * The settings the document this server STARTS with is seeded with. Only a seed since
 * T1858b: the store holds the settings, `project.setSettings` changes them, and every
 * compile, frame and resolution below reads the store. `new_project` starts from the
 * app's own `DEFAULT_PROJECT_SETTINGS`, as File → New does, and an opened file brings its own.
 */
const HEADLESS_SETTINGS: ProjectSettings = {
  outputResolution: { width: 1280, height: 720 },
  workingFormat: "rgba16float",
  randomSeed: 1,
  previewLongEdge: 192,
  previewFps: 20,
  limits: {
    maxResolution: 4096,
    maxDispatch: 65_535,
    maxBufferBytes: 268_435_456,
    memoryBudgetBytes: 1_073_741_824,
  },
};

/**
 * The rate this server steps its offline frames at when the project states none: frame n is
 * n / 60 s (§T1544b reads the timeline at it). A project `fps` setting replaces it (T1858b).
 */
const HEADLESS_FPS = 60;

export interface HeadlessMcpServer {
  receive(message: unknown): Promise<void>;
  /** Resolves when the GPU decision (attached or degraded) has been made. */
  readonly ready: Promise<void>;
  /**
   * What the loopback bridge is doing, or null when this server was built without one.
   *
   * §V338: the detection result is READABLE, not merely branched on. `serveStdio` prints it;
   * a test asserts on it; nothing has to infer the bridge's state from behaviour.
   */
  bridgeStatus(): BridgeStatus | null;
  dispose(): void;
}

export interface HeadlessMcpServerOptions {
  send: (message: Record<string, unknown>) => void;
  /** T334: pixels/readbacks leave the process only when the INVOCATION said so. */
  grantExport?: boolean;
  /**
   * T1857b part 4: `--grant-preview`, the narrower grant. Issues `previewSnapshot` and
   * never `export`: tile-bounded previews and output numbers, no full-resolution readback.
   */
  grantPreview?: boolean;
  /**
   * §T1871b part c: `--grant-live-sources`. Issues `liveSources`: a picture that depends on
   * a camera, a screen capture or another program's video may be larger than a thumb. No
   * other flag implies it, `--all` included, and it issues no picture by itself.
   */
  grantLiveSources?: boolean;
  /**
   * Open the loopback bridge so a Loom tab can attach and take over execution (T451).
   *
   * Default OFF, and ON in `serveStdio` — which is the only caller that owns a process. A
   * server constructed inside a test suite must not bind a port: several of them run at once
   * and a listener nobody closed outlives the test that made it.
   */
  bridge?: {
    readonly port?: number;
    /**
     * Where the port handoff is published and read (T921). Defaults to `~/.loom`.
     *
     * Injectable for the same reason `port` is: a test must not write into the developer's
     * real home directory, and two servers racing for one port inside one test have to be
     * pointed at one temporary directory.
     */
    readonly handoffDir?: string;
    /** How often a server that lost the bind retries. Injectable so a test does not wait. */
    readonly proxyRetryMs?: number;
    /** T1773b — see `BridgeHostOptions.heldRemedy`. Given by `serveStdio` only. */
    readonly heldRemedy?: (port: number) => string;
    /** T1870b — see `BridgeHostOptions.identity`. Given by `serveStdio` only. */
    readonly identity?: HelperBuildIdentity;
    /**
     * Where a HUMAN reads the bridge's news — the pairing code above all.
     *
     * Separate from the diagnostics notification on purpose: the notification reaches the
     * MCP client's model, this reaches the operator's terminal or log. The pairing code has
     * to arrive on a channel a person can see, or the gate it guards is unusable (§V233:
     * a check with no reachable grant path is a permanent denial in a costume).
     */
    readonly announce?: (message: string) => void;
    /**
     * T950 — the laser door. Defaults to the REAL one (node TCP + UDP discovery + wall
     * clock for the dead-man); injectable so the emulator-backed test drives the whole
     * message path with no network and no timers of its own.
     */
    readonly laser?: import("@devices/laser-host.ts").LaserHost;
    /** T1029 — the vision door. Defaults to the REAL one (swiftc-compiled worker). */
    readonly vision?: import("@devices/vision-host.ts").VisionHost;
    /**
     * T1263 — the terminal door. OFF unless the invocation carried `--terminal`; the
     * flag→enabled mapping is the entry points' below and nowhere else. A gate passes
     * `{ enabled: true, spawn }` to prove the wiring without a real shell.
     */
    readonly terminal?: import("@devices/doors.ts").TerminalDoorOptions;
    /**
     * T1396b — the phone door. OFF unless the invocation carried `--phone`, mapped by the
     * entry points below like the terminal's flag. A gate passes `{ enabled: true, … }`
     * with a loopback address and a temp certificate directory.
     */
    readonly phone?: import("@devices/doors.ts").PhoneDoorEnableOptions;
    /**
     * How the DEVICE role opens UDP sockets (T942 tier 3). Injected ONLY by tests.
     *
     * A gate cannot make a phone send OSC, and binding a real UDP port inside a suite that
     * runs several servers at once is how a test starts depending on the machine. So the
     * ONE call to the operating system is a parameter, defaulting to the real thing — the
     * same shape `useMidiInput` gives `requestMIDIAccess` and `bridge-host` gives
     * `proxySocketFactory`. A fake socket then drives the whole path: subscribe, decode,
     * coalesce, push, encode, send, and every refusal, with only the OS replaced.
     */
    readonly udpSocketFactory?: UdpSocketFactory;
    /** How often coalesced OSC readings are pushed. Injectable so a gate flushes on demand. */
    readonly deviceFlushMs?: number;
    /** Host clock for device timestamps. Injectable so a gate asserts an exact `at`. */
    readonly deviceNow?: () => number;
  };
}

/**
 * One open document and everything built around it (T1856b). `GraphStore` has no replace,
 * so opening a project here does what the app does (`project-commands.ts`): build a new
 * store, bus and surface around the loaded document and drop the old ones.
 */
interface HeadlessSession {
  readonly store: ReturnType<typeof createGraphStore>;
  readonly bus: ReturnType<typeof createDomainBus>["bus"];
  readonly surface: AgentToolSurface;
  /** The project minus its graph and live settings, which the store holds. */
  readonly project: Omit<ProjectDocument, "graph">;
  readonly compileHolder: ReturnType<typeof registerCompileCommand>;
  /** T1900b: `transport.seek` and `transport.stepFrame`, live once a device exists. */
  readonly transportHolder: ReturnType<typeof registerTransportCommands>;
  /**
   * The revision at which this project's text last left the process (`serialize_project`),
   * or at which it was opened. This process writes no file, so that is its only save;
   * `project.dirty` is "the revision is above it".
   */
  savedRevision: number;
}

/** A brand-new project's envelope, as the app's `newProjectDocument` writes one. */
function newHeadlessProject(settings: ProjectSettings): Omit<ProjectDocument, "graph"> {
  const stamp = new Date().toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: "mcp-session",
    name: "untitled",
    settings,
    assets: [],
    createdAt: stamp,
    updatedAt: stamp,
  };
}

function withoutGraph(document: ProjectDocument): Omit<ProjectDocument, "graph"> {
  const { graph: _graph, ...rest } = document;
  return rest;
}

export function createHeadlessMcpServer(options: HeadlessMcpServerOptions): HeadlessMcpServer {
  const registry = createNodeRegistry(allNodeDefinitions).view();
  // Assigned by `openSession` below, before anything reads it.
  let session!: HeadlessSession;

  let backend: ReturnType<typeof createVgpuBackend> | undefined;
  let compiled: ReturnType<typeof compileGraph> | null = null;
  /*
   * B244: the compile last ATTEMPTED, which is what `diagnostics.get` reports. `compiled` is
   * the plan the backend accepted and renders, which the pixel tools and metrics describe;
   * after a backend refusal the two differ, and the problems belong to the refused one.
   */
  let attempted: ReturnType<typeof compileGraph> | null = null;
  // T1555b: why there is no GPU, and what the backend has reported, held for `diagnostics.get`.
  let gpuProblems: readonly RuntimeDiagnostic[] = [];
  let backendProblems: readonly RuntimeDiagnostic[] = [];
  let frameIndex = 0;
  let disposed = false;
  /*
   * T1899b: the mesh loader's state, for the open document. `meshKey` is the request set the
   * registered sources answer (null: none loaded yet); the prepared cache lives as long as
   * one document (VNB8), and an entry is dropped when its file changed on disk since it was
   * read, so a rebuilt export is measured again the next time the loader runs.
   */
  let meshProblems: readonly RuntimeDiagnostic[] = [];
  let meshKey: string | null = null;
  const meshUnregisters: Array<() => void> = [];
  const meshPrepared = new Map<string, PreparedMesh | null>();
  const meshFileTimes = new Map<string, number>();
  const forgetMeshes = (): void => {
    for (const unregister of meshUnregisters.splice(0)) unregister();
    meshKey = null;
    meshProblems = [];
    meshPrepared.clear();
    meshFileTimes.clear();
  };
  /** T1858b: the project's own rate when it states one. */
  const fps = (): number => session.store.view.getSettings().fps ?? HEADLESS_FPS;
  /**
   * §T1544b — the compile request for the frame `at`: the document with the timeline's
   * structural overrides at that playhead applied (`timelineStructureRequest`), so a timed
   * cue that switches a Layer, a picture or a compile-time key renders switched here too.
   * This server steps one offline frame per change at `fps()`.
   *
   * T1858b: the settings are the STORE's. They were the constant above, so a setting
   * written by `project.setSettings`, or carried by an opened file, changed nothing here.
   */
  const requestAt = (at: number, capabilities: BackendCapabilities): CompileRequest => {
    const graph = session.store.view.getGraph();
    const request: CompileRequest = { graph, settings: session.store.view.getSettings(), registry, capabilities };
    const structure = buildTimelineStructure({ document: graph, registry });
    return structure === null
      ? request
      : timelineStructureRequest(request, structure.at({ timeSeconds: at / fps(), fps: fps(), subframes: 1 }));
  };

  // MUTABLE on purpose: the surface reads `ports[name]` at list/call time, so
  // assigning the pixel ports once the GPU is up flips availability live — and
  // refreshTools() turns that flip into a tools/list_changed.
  const ports: Record<string, unknown> = {};
  /*
   * T1211: the shipped corpus, attached from the first call and never conditional on the
   * GPU — an agent talking to a Dawn-less helper still gets the 57 examples and 9 starter
   * components, which are the only two artefacts that show how nodes COMBINE. The browser
   * builds the same catalogue from its own glob; both derive their rows from §T1162's tag
   * table, so the two surfaces cannot describe one file differently.
   */
  ports["library"] = createNodeLibraryCatalogue();
  const mcpActor = { kind: "agent", id: "mcp", label: "MCP client" } as const;
  const buildSurface = (bus: HeadlessSession["bus"], projectId: string): AgentToolSurface => createAgentToolSurface({
    bus,
    actor: mcpActor,
    projectId,
    ports,
    /**
     * T1097 (§V38): here the export grant IS reachable, and the refusal now says how.
     * Unlike a browser tab — which has no in-page grant path at all and says so — this
     * process holds the flag that issues it, so "not granted yet" is the truthful reading
     * and a client that restarts with the flag gets a different answer. `localFile` is
     * declared unobtainable: nothing in this process issues it, so `save_project` is denied
     * here and the refusal names what does work (T1856b).
     */
    grantRoutes: {
      localFile: {
        obtainable: false,
        guidance:
          "This helper writes no project file. Call serialize_project for the project's text and write the .loom.json yourself.",
      },
      export: {
        obtainable: true,
        guidance:
          "Restart this MCP server with the `--grant-export` flag on its own invocation (T334); nothing on the wire can grant it.",
      },
      // T1220: the same flag issues both here, so the same sentence is the truthful route.
      // A reader who sees this on a tile refusal and `export` on a `read_points` refusal is
      // being told the accurate thing: one flag, two capabilities, and the smaller one is
      // also the only one a paired browser tab can ever hold.
      previewSnapshot: {
        obtainable: true,
        guidance:
          `Restart this MCP server with the \`${MCP_GRANT_PREVIEW_FLAG}\` flag on its own invocation, which issues the tile-bounded snapshot capability alone, or with \`--grant-export\`, which issues it alongside export (T334, T1220, T1857b); nothing on the wire can grant it.`,
      },
    },
  });

  /*
   * T597 (§V39): the headless twin registers the SAME commands and queries the page
   * registers, with headless-truthful sources — so an in-page agent and a desktop
   * client are told one story about one product. `selection.get` answers empty (no
   * editor is open, and empty IS the truth); `diagnostics.get` reads `problemSources`
   * below (T1555b); `runtime.metrics` counts the offline frames this server rendered.
   * `project.compile` and `runtime.resetFeedback` come from the same registration
   * modules the app uses, never a re-implementation. What is NOT registered is waived
   * BY NAME in the T597 parity gates: graph.setOutput (a deliberate stub on every surface,
   * see mutate.ts), and component.import/export (T1494b: this twin has no component
   * catalogue at all). T1900b: the transport IS registered (`registerHeadlessTransport`
   * below): seek and stepFrame render here, and play/pause refuse by name, because there is
   * no frame loop — this server renders one offline frame per change.
   *
   * T1856b/T1858b: the project commands ARE registered here now (`registerProjectCommands`,
   * the app's own module): `project.serialize`, `project.open {text}` and `project.new`
   * answer through the handlers below, and `project.get` / `project.dirty` have sources.
   * `project.save` is registered with them and refuses by name: this process has no picker
   * and holds no `localFile` grant, so `save_project` is denied here and the text leaves
   * through `serialize_project` instead.
   *
   * T1555b: `problemSources` is the Problems registry the page reads too
   * (`app/problem-sources.ts`), holding the sources this process actually has. Every other
   * app source is named, with the reason, in `HEADLESS_ABSENT_PROBLEM_SOURCES`, and
   * `problem-sources.test.ts` checks that the two agree.
   */
  const problemSources: readonly ProblemSource[] = [
    { id: "gpu", read: () => gpuProblems },
    { id: "compile", read: () => attempted?.diagnostics ?? [] },
    // T1899b: what the mesh loader found (a file it could not read, a Select that matches nothing).
    { id: "meshes", read: () => meshProblems },
    { id: "backend", read: () => backendProblems },
  ];

  /** `project.compile` for one session, live once a device report exists (§V12). */
  const attachCompile = (target: HeadlessSession): void => {
    const live = backend;
    if (live === undefined) return;
    target.compileHolder.current = {
      compileNow: () => {
        const capabilities = live.capabilities;
        if (capabilities === null || capabilities === undefined) {
          return { compiled: null, diagnostics: [] };
        }
        // §T1544b: in the timeline's structure at the frame last rendered — the plan the
        // backend holds — so the report and the pixels describe one structure.
        const plan = compileGraph(requestAt(Math.max(0, frameIndex - 1), capabilities));
        compiled = plan;
        attempted = plan;
        return { compiled: plan, diagnostics: [...plan.diagnostics] };
      },
    };
  };

  /*
   * T1900b — THE HELPER'S TRANSPORT. `transport.seek` and `transport.stepFrame` are the app's
   * own commands (`registerTransportCommands`: the frame-or-time rule, the range cap), over
   * handlers that render here. There is no frame loop, so the three verbs that start or stop
   * one are registered FIRST, refusing by name with what to use instead; the shared module
   * then leaves them alone.
   */
  const NO_PLAYBACK = {
    severity: "warning" as const,
    code: "transport.noPlayback",
    message: "This helper has no frame loop, so nothing plays or pauses: it renders one frame per change to the document.",
    suggestion: "Call seek (a frame or a time) to render one frame and step to render the frames after it; `pnpm render <file> --clip S` renders a clip.",
  };
  const registerHeadlessTransport = (bus: HeadlessSession["bus"]): HeadlessSession["transportHolder"] => {
    for (const name of ["transport.togglePlay", "transport.play", "transport.pause"] as const) {
      bus.registerCommand<"transport.play">({
        name: name as "transport.play",
        inSession: "app",
        inputSchema: z.object({}).strict(),
        description: "Refused here: this helper has no frame loop. Use transport.seek and transport.stepFrame.",
        handler: (_input, context) => ({ status: "rejected", revision: context.store.getRevision(), diagnostics: [NO_PLAYBACK], output: { playing: false } }),
        rejectionOutput: () => ({ playing: false }),
      });
    }
    return registerTransportCommands(bus);
  };
  /** The transport for one session, live once a device exists (as `attachCompile`). */
  const attachTransport = (target: HeadlessSession): void => {
    if (backend === undefined) return;
    const handlers: TransportHandlers = {
      isPlaying: () => false,
      togglePlay: () => undefined,
      // The command has answered by the time the frames land; `receive` waits for them.
      stepFrame: (frames) => {
        const last = frameIndex + frames - 1;
        enqueue(() => stepFrames(frames));
        return last;
      },
      stepOnce: () => null,
      seek: (target) => {
        enqueue(() => seekTo(target));
        return target;
      },
      resetState: () => backend?.resetTemporalHistory(undefined, { buffers: true, silent: true }),
      resetAbsoluteClock: () => undefined,
      isLooping: () => false,
      toggleLoop: () => undefined,
    };
    target.transportHolder.current = handlers;
  };

  /**
   * Builds the store, bus and surface for one document (T1856b): the empty one this server
   * starts with, the one `project.new` asks for, or a loaded file.
   */
  const openSession = (loaded?: LoadProjectSuccess, seed: ProjectSettings = DEFAULT_PROJECT_SETTINGS): HeadlessSession => {
    const store = createGraphStore(
      loaded === undefined
        ? { initialSettings: seed }
        : { initialGraph: loaded.document.graph, initialSettings: loaded.document.settings },
    );
    const { bus } = createDomainBus({ store, registry });
    const project: Omit<ProjectDocument, "graph"> =
      loaded === undefined ? newHeadlessProject(seed) : withoutGraph(loaded.document);
    const next: HeadlessSession = {
      store,
      bus,
      surface: buildSurface(bus, project.projectId),
      project,
      compileHolder: registerCompileCommand(bus),
      transportHolder: registerHeadlessTransport(bus),
      savedRevision: store.view.getRevision(),
    };
    /** The project as a save would write it: settings and assets as they are NOW (§V177). */
    const projectNow = (): Omit<ProjectDocument, "graph"> => ({
      ...project,
      settings: store.view.getSettings(),
      assets: retainedProjectAssets(project.assets, [store.view.getGraph()]),
    });

    attachStateSources(bus, {
      selection: () => ({ nodeIds: [], edgeIds: [] }),
      diagnostics: () => ({
        diagnostics: readProblemSources(problemSources),
        revision: store.view.getGraph().revision,
      }),
      metrics: () => ({
        timingAvailable: false,
        framesRendered: frameIndex,
        lastFrameIndex: frameIndex - 1,
        frameGpuMs: null,
        passCount: compiled?.passes.length ?? 0,
        nodeCount: compiled?.order.length ?? 0,
        prunedCount: compiled?.pruned.length ?? 0,
        estimatedResourceBytes: compiled?.estimatedResourceBytes ?? null,
        memoryBudgetBytes: store.view.getSettings().limits.memoryBudgetBytes,
        overBudget: false,
        // T1295: this server has no GPU timer at all (`timingAvailable: false` above), so no
        // frame's timing can be lost. Zero is the honest count, not a stub.
        droppedTimingFrames: 0,
      }),
      // T1858b: the envelope `get_project_summary` reports.
      project: projectNow,
      // T1856b: see `savedRevision`.
      dirty: () => store.view.getRevision() > next.savedRevision,
    });
    registerResetFeedbackCommand(bus, {
      backend: () => backend,
      compiled: () => compiled,
      // This surface has no CPU ValueGraphSession; the backend owns all its temporal state.
      resetState: () => {
        if (backend === undefined) throw new Error("No GPU backend is attached.");
        backend.resetTemporalHistory(undefined, { buffers: true, silent: true });
      },
    });
    attachCompile(next);
    attachTransport(next);

    /*
     * T1856b: the project lifecycle, through the app's own commands. Open and New replace
     * the session as the app replaces its runtime; the handler runs on the OUTGOING bus and
     * the next call lands on the incoming one.
     */
    registerProjectCommands(bus).current = {
      save: () =>
        Promise.resolve({
          saved: false,
          fileName: null,
          diagnostics: [
            {
              severity: "error",
              code: "project.save.noFile",
              message: "This helper has no file picker and writes no project file.",
              suggestion: "Call serialize_project and write the returned text to a .loom.json file yourself.",
            },
          ],
        }),
      serialize: () => {
        const file = buildProjectFile({
          document: { ...projectNow(), graph: store.view.getGraph() },
          // No component catalogue exists in this process (T1494b), so none is embedded.
          components: [],
        });
        next.savedRevision = store.view.getRevision();
        return { fileName: file.fileName, text: file.text, diagnostics: [] };
      },
      open: (input) => {
        const fileName = input.fileName ?? null;
        if (input.text === undefined) {
          return Promise.resolve({
            opened: false,
            fileName,
            diagnostics: [
              {
                severity: "error",
                code: "project.open.noPicker",
                message: "This helper has no file picker: a project is opened from its text.",
                suggestion: "Read the .loom.json file and pass its text to open_project.",
              },
            ],
          });
        }
        // The app's own load path (parse, migrate, validate), against a catalogue that can
        // receive the file's component library so the file is read as it would be in a tab.
        const catalogue = createComponentSystem(registry);
        const result = loadProject(input.text, { nodes: catalogue.nodes, components: catalogue.components });
        if (!result.ok) {
          return Promise.resolve({
            opened: false,
            fileName,
            diagnostics: [
              ...result.diagnostics,
              {
                severity: "error",
                code: "project.open.rejected",
                message: `That file is not a project this build can open: ${result.reason}`,
                suggestion: "The project that was open has not been touched.",
              },
            ],
          });
        }
        if (result.components.length > 0) {
          // Loud, not degraded: every instance would compile as an unknown node type here.
          return Promise.resolve({
            opened: false,
            fileName,
            diagnostics: [
              {
                severity: "error",
                code: "project.open.componentsUnsupported",
                message: `That file embeds ${result.components.length} component definition(s), and this headless helper has no component catalogue (T1494b): it could not compile their instances. The project that was open has not been touched.`,
                suggestion:
                  "Open it in a Loom tab paired with this helper (bridge_status gives the pairing code); open_project then runs in that tab, which installs embedded components.",
              },
            ],
          });
        }
        adopt(openSession(result));
        return Promise.resolve({ opened: true, fileName, diagnostics: result.diagnostics });
      },
      create: () => {
        adopt(openSession());
        return Promise.resolve({ created: true, diagnostics: [] });
      },
    };

    // T334 (§V38): export — pixels and readbacks leaving the process — is granted only
    // when the INVOCATION carried --grant-export. Default-OFF fails loudly (the refusal
    // names the flag) where default-ON would fail silently; and with a webcam node in
    // the catalogue, "pixels leave the process" can mean a camera. The authority model
    // is intact either way: the grant lives in the bus store, nothing on the wire can
    // write one, and the MCP host's own approval flow gates tool USE, not our grants.
    //
    // T1220: the flag issues BOTH classes. `previewSnapshot` is the tile-bounded half that
    // `render_preview` and `describe_output` now need, and a person who typed a flag allowing
    // full-fidelity pixels has already allowed a 384px thumbnail — so withholding it would be
    // a wall in front of nothing. The implication runs one way only: `previewSnapshot` never
    // implies `export`, and this composition root is the only party that may decide either.
    //
    // T1856b: per session, because the grant store is the bus's and an opened project is a
    // new bus. The invocation's flag has not changed, so neither has the answer.
    if (options.grantExport === true) bus.grants.grant(mcpActor, "export");
    // T1857b part 4: `--grant-preview` issues the tile-bounded class by itself. It is the
    // implication above read the other way round, and it stays one-way: nothing here turns
    // a preview grant into `export`.
    if (options.grantExport === true || options.grantPreview === true) bus.grants.grant(mcpActor, "previewSnapshot");
    // §T1871b part c: a grant of its own, for the helper's own document as for a linked tab.
    if (options.grantLiveSources === true) bus.grants.grant(mcpActor, "liveSources");

    store.view.subscribe((state) => {
      // A replaced session's store can still tick once (the open command's own audit).
      if (session !== next) return;
      connection.notifyRevision(state.graph.revision);
      // T294: registrations do not tick the store, but a store tick is the cheapest
      // plausible moment to re-check; identical lists send nothing.
      connection.refreshTools();
      scheduleCompile();
    });
    return next;
  };

  /** Makes `next` the open document: the plan, the problems and the GPU's history are the old one's. */
  const adopt = (next: HeadlessSession): void => {
    session = next;
    compiled = null;
    attempted = null;
    backendProblems = [];
    forgetMeshes();
    backend?.resetTemporalHistory(undefined, { buffers: true, silent: true });
    connection.notifyRevision(next.store.view.getGraph().revision);
    connection.refreshTools();
    scheduleCompile();
  };

  session = openSession(undefined, HEADLESS_SETTINGS);

  /** What the connection and the bridge hold: whichever session is open when they ask. */
  const surface: Pick<AgentToolSurface, "listTools" | "callTool"> = {
    listTools: () => session.surface.listTools(),
    callTool: (name, input) => session.surface.callTool(name, input),
  };

  /**
   * The bridge sits BETWEEN the connection and the surface (T451).
   *
   * Not a branch inside the connection and not a second connection: one module decides which
   * document a call lands on, and `tools/list` therefore describes whatever will actually
   * execute. Without a bridge the connection reads the headless surface directly, exactly as
   * before — `bridgeStatus()` returns null and nothing in the protocol changes.
   */
  // Declared before the bridge and assigned just after it, because the two genuinely refer
  // to each other: the connection reads the bridge's source, and the bridge pushes
  // list-changed and diagnostics back down the connection. Not `const`, because the
  // assignment cannot be at the declaration. The bridge's callbacks fire only from a socket
  // event or a `listen` callback — both later ticks — so nothing reads this before it is set.
  // eslint-disable-next-line prefer-const
  let connection: McpConnection;
  /*
   * T942/T950/T1029 — the three doors a page cannot open for itself, built beside the bridge
   * rather than as second servers, and built by `@devices/doors.ts` so the devices-only
   * helper (T1111) and this one cannot end up with different sets of them.
   *
   * They bind, dial and spawn NOTHING on construction: a running MCP server is not a
   * listening OSC server, is not connected to a DAC and is not holding the camera until an
   * attached page says so. Same "nothing dials on load" consent the page attachment has.
   */
  const doors: DeviceDoors | null =
    options.bridge === undefined
      ? null
      : createDeviceDoors({
          ...(options.bridge.udpSocketFactory === undefined
            ? {}
            : { udpSocketFactory: options.bridge.udpSocketFactory }),
          ...(options.bridge.deviceFlushMs === undefined ? {} : { deviceFlushMs: options.bridge.deviceFlushMs }),
          ...(options.bridge.deviceNow === undefined ? {} : { deviceNow: options.bridge.deviceNow }),
          ...(options.bridge.laser === undefined ? {} : { laser: options.bridge.laser }),
          ...(options.bridge.vision === undefined ? {} : { vision: options.bridge.vision }),
          ...(options.bridge.terminal === undefined ? {} : { terminal: options.bridge.terminal }),
          ...(options.bridge.phone === undefined ? {} : { phone: options.bridge.phone }),
        });
  if (doors?.terminal) options.bridge?.announce?.(terminalDoorBanner(doors.terminal));
  if (doors?.phone) options.bridge?.announce?.(HELPER_PHONE_BANNER);
  const bridge =
    options.bridge === undefined
      ? null
      : createBridgeHost({
          headless: surface,
          // T1220: the operator's out-of-band consent, carried to whichever tab the
          // operator then pairs. The bridge only reports it; the page composes it.
          operatorGrantedSnapshots: options.grantExport === true || options.grantPreview === true,
          // §T1871b parts b and c: one fact per flag; the page composes each with the pairing.
          operatorGrantedFullPreviews: options.grantExport === true,
          operatorGrantedLiveSources: options.grantLiveSources === true,
          ...(doors === null
            ? {}
            : { devices: doors.devices, laser: doors.laser, vision: doors.vision, models: doors.models }),
          ...(doors?.terminal ? { terminal: doors.terminal } : {}),
          ...(doors?.phone ? { phone: doors.phone } : {}),
          ...(options.bridge.port === undefined ? {} : { port: options.bridge.port }),
          ...(options.bridge.handoffDir === undefined ? {} : { handoffDir: options.bridge.handoffDir }),
          ...(options.bridge.proxyRetryMs === undefined ? {} : { proxyRetryMs: options.bridge.proxyRetryMs }),
          ...(options.bridge.heldRemedy === undefined ? {} : { heldRemedy: options.bridge.heldRemedy }),
          ...(options.bridge.identity === undefined ? {} : { identity: options.bridge.identity }),
          onToolsChanged: () => {
            connection.refreshTools();
          },
          onNotice: (report) => {
            // Two audiences, both told. T294: the bridge's verdicts ride the EXISTING
            // notification channel to the MCP client; `announce` carries the same sentence
            // to the human whose terminal or log holds the pairing code.
            connection.notifyDiagnostics([
              { severity: report.severity, code: "mcp/bridge", message: report.message },
            ]);
            options.bridge?.announce?.(report.message);
          },
        });

  connection = createMcpConnection({
    surface: bridge?.source ?? surface,
    send: options.send,
    ...(bridge === null ? {} : { instructions: () => bridge.instructions() }),
  });

  /** The frame inputs of timeline frame `index` at the document's rate (§V44). */
  const frameAt = (index: number): FrameEvaluationInput => {
    const settings = session.store.view.getSettings();
    // T1554b: the rate is stated, so `fps` reads the session's rate rather than agreeing with
    // the default by coincidence. This frame index never wraps, so the absolute pair the
    // constructor fills from the timeline is the absolute clock; and the server mints no
    // epoch (no app attaches a frame clock here, so a morph commits as a cut, T1497b).
    return frameFromClock({
      timeSeconds: index / fps(),
      deltaSeconds: 1 / fps(),
      frameIndex: index,
      mode: "offline",
      randomSeed: settings.randomSeed,
      fps: fps(),
    });
  };

  type LiveBackend = NonNullable<typeof backend>;

  /**
   * T1899b — the app loader's loop (`loadMeshes`, what `useMeshSources` runs), for this
   * process: every Mesh File In's file is read from disk where the offline render looks for
   * it (`localMediaFile`: the working directory, the repo's `public/`), measured, its facts
   * written through the bus as the app writes them, and its sources registered. A facts write
   * changes the request set, so the loop runs until the set it loaded is the set that stands.
   */
  const syncMeshes = async (live: LiveBackend): Promise<void> => {
    for (let round = 0; round < 4; round += 1) {
      const target = session;
      const requests = meshRequests(target.store.view.getGraph());
      const key = meshRequestsKey(requests);
      if (key === meshKey) return;
      for (const unregister of meshUnregisters.splice(0)) unregister();
      meshKey = key;
      const found = await loadMeshes(requests, {
        readFile: async (file) => {
          const local = localMediaFile(file, process.cwd());
          if ("reason" in local) throw new Error(`its file ${local.reason}.`);
          // A file rebuilt since it was last measured is measured again.
          const modified = statSync(local.path).mtimeMs;
          meshFileTimes.set(file, modified);
          return new Uint8Array(await readFile(local.path));
        },
        prepared: meshPrepared,
        storedNode: (nodeId) => target.store.view.getGraph().nodes[nodeId],
        applyPatch: async (operation) => {
          const result = await target.bus.execute(
            "graph.applyPatch",
            { baseRevision: target.store.view.getRevision(), label: "Measure mesh", operations: [operation] },
            { actor: { kind: "system", id: "mesh-loader", label: "Loom" }, projectId: target.project.projectId, capabilities: [] },
          );
          return result.status !== "applied" ? result.diagnostics : [];
        },
        register: (sourceId, bytes) => {
          meshUnregisters.push(live.registerMediaSource(sourceId, { currentFrame: () => ({ frameId: 1, bytes }) }));
        },
        cancelled: () => disposed || session !== target,
      });
      if (found === null) return;
      meshProblems = found;
    }
  };

  /** Drops what was prepared from a file that has changed on disk since (see `meshPrepared`). */
  const dropRebuiltMeshes = (): void => {
    for (const [file, modified] of meshFileTimes) {
      const local = localMediaFile(file, process.cwd());
      if ("path" in local && statSync(local.path).mtimeMs === modified) continue;
      meshFileTimes.delete(file);
      for (const key of [...meshPrepared.keys()]) if (key.startsWith(`${file}|`)) meshPrepared.delete(key);
    }
  };

  /** Compiles the document in the timeline's structure at `index` (§T1544b) and renders that frame. False when it does not compile. */
  const renderFrame = async (live: LiveBackend, capabilities: BackendCapabilities, index: number): Promise<boolean> => {
    const plan = compileGraph(requestAt(index, capabilities));
    attempted = plan;
    if (!plan.ok) {
      compiled = plan;
      return false;
    }
    const built = await live.compile(plan);
    compiled = plan;
    // T1858b: the store's settings, read with the document this frame renders.
    const settings = session.store.view.getSettings();
    live.render(built, {
      frame: frameAt(index),
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [settings.outputResolution.width, settings.outputResolution.height],
    });
    return true;
  };

  /** Compile the current document and render ONE offline frame (§V44). */
  const compileAndRender = async (): Promise<void> => {
    const live = backend;
    if (live === undefined || disposed) return;
    const capabilities = live.capabilities;
    if (capabilities === null || capabilities === undefined) return;
    dropRebuiltMeshes();
    await syncMeshes(live);
    if (await renderFrame(live, capabilities, frameIndex)) frameIndex += 1;
  };

  /** T1900b: `frames` frames from where the clock stands, one after another, state carried. */
  const stepFrames = async (frames: number): Promise<void> => {
    const live = backend;
    if (live === undefined || disposed) return;
    const capabilities = live.capabilities;
    if (capabilities === null || capabilities === undefined) return;
    await syncMeshes(live);
    for (let step = 0; step < frames; step += 1) {
      if (!(await renderFrame(live, capabilities, frameIndex))) return;
      frameIndex += 1;
    }
  };

  /**
   * T1900b: timeline frame `target`, as `pnpm render --at` makes it. The warm-up is the offline
   * render's own decision (`temporalStateOf`, `defaultWarmupFrames`): a plan that carries state
   * is cleared and stepped unseen from frame 0, so the frame shown is the frame a render from 0
   * makes; a plan that carries none renders the one frame. The clock stands after `target`, so
   * the next change to the document renders the frame after it.
   */
  const seekTo = async (target: number): Promise<void> => {
    const live = backend;
    if (live === undefined || disposed) return;
    const capabilities = live.capabilities;
    if (capabilities === null || capabilities === undefined) return;
    await syncMeshes(live);
    const plan = compileGraph(requestAt(target, capabilities));
    let first = target;
    if (plan.ok) {
      // No component catalogue exists in this process (T1494b): an empty one flattens the document as it stands.
      const flattened = flattenComponents({ graph: session.store.view.getGraph(), registry, components: createComponentSystem(registry).components.view() }).graph;
      const state = temporalStateOf(plan, flattened, registry);
      const warmup = defaultWarmupFrames(target, state);
      if (warmup > 0) {
        live.resetTemporalHistory(undefined, { buffers: true, silent: true });
        first = target - warmup;
        connection.notifyDiagnostics([
          {
            severity: "info",
            code: "transport.warmup",
            message: `seek: frames ${first} to ${target - 1} were stepped unseen before frame ${target}, because ${state.slice(0, 3).join(", ")}${state.length > 3 ? ` and ${state.length - 3} more` : ""} carr${state.length === 1 ? "ies" : "y"} state from frame to frame. Frame ${target} is the frame a render from 0 makes.`,
          },
        ]);
      }
    }
    for (let index = first; index <= target; index += 1) {
      if (!(await renderFrame(live, capabilities, index))) return;
      // A long run-up must not starve the event loop the stdio transport reads on.
      if ((index - first) % 64 === 63) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    frameIndex = target + 1;
  };

  let pending: Promise<void> = Promise.resolve();
  // Serialized, never concurrent: job N+1 waits for N. A failed compile reports
  // through the backend's own diagnostics; the chain must not break on it.
  const enqueue = (job: () => Promise<void>): void => {
    pending = pending.then(job).catch(() => undefined);
  };
  const scheduleCompile = (): void => enqueue(compileAndRender);

  const ready = (async () => {
    const probe = await probeDawn();
    if (!probe.available) {
      gpuProblems = [
        {
          severity: "info",
          code: "mcp/no-gpu",
          message: `No GPU attached (${probe.error ?? "Dawn unavailable"}); graph tools work in full, pixel tools report unavailable.`,
        },
      ];
      connection.notifyDiagnostics(gpuProblems as unknown as Record<string, unknown>[]);
      return;
    }
    if (options.grantExport !== true) {
      connection.notifyDiagnostics([
        {
          severity: "info",
          code: "mcp/export-ungranted",
          message:
            options.grantPreview === true
              ? `Started with ${MCP_GRANT_PREVIEW_FLAG}: render_preview (tile-bounded), describe_output and measure_output are granted; read_points and full-resolution previews need --grant-export (T334, T1857b).`
              : `Pixel tools (render_preview, describe_output, measure_output, read_points) are present but ungranted; start the server with ${MCP_GRANT_PREVIEW_FLAG} for tile-bounded previews and output numbers, or with --grant-export for those and full readbacks (T334, T1857b).`,
        },
      ]);
    }
    const live = createVgpuBackend({ host: nodeGpuHost() });
    live.onDiagnostic((diagnostic) => {
      // T294: the backend's verdicts ride the EXISTING notification channel.
      connection.notifyDiagnostics([diagnostic as unknown as Record<string, unknown>]);
      // T1555b: and are held, one slot per condition (T596), so `diagnostics.get` has them too.
      backendProblems = retainDiagnostic(backendProblems, diagnostic);
    });
    await live.initialize({});
    if (disposed) {
      live.dispose();
      return;
    }
    backend = live;
    // T597: project.compile becomes live once a device report exists (§V12 — no
    // capabilities, no compile; before this point the command is registered and
    // rejects with its own reason, exactly as the page does before its first compile).
    attachCompile(session);
    attachTransport(session);
    Object.assign(
      ports,
      createAgentPorts({
        backend: live,
        compiled: () => compiled,
        // T1860b: the same body `project.compile` runs, so a shader check sees the edit.
        compileNow: () => session.compileHolder.current?.compileNow().compiled ?? compiled,
        playing: () => false,
        graph: () => session.store.view.getGraph(),
        // T1857b: so `"master"` resolves to the active Output's target.
        registry,
        now: Date.now,
      }),
    );
    connection.refreshTools();
    scheduleCompile();
  })();

  return {
    async receive(message) {
      // Pixel reads must see the latest document rendered, not race the compile chain. A
      // render can itself change the document (T1899b: the mesh loader's facts) and so queue
      // another, and a seek lands after its command returns (T1900b): wait until none is left.
      const settle = async (): Promise<void> => {
        for (let waited: Promise<void> | undefined; waited !== pending; ) {
          waited = pending;
          await waited;
        }
      };
      await settle();
      await connection.receive(message);
      await settle();
    },
    ready,
    bridgeStatus: () => bridge?.status() ?? null,
    dispose() {
      disposed = true;
      bridge?.dispose();
      backend?.dispose();
      backend = undefined;
    },
  };
}

/**
 * T1263 (d) — the ONE startup line that says the terminal door is open and for whom.
 *
 * Printed by both entry points from this one function so the two modes cannot describe
 * the same door differently. "For whom" is not decoration: the reader is the person who
 * typed the flag, and the sentence tells them what that flag let in — a paired Loom tab
 * served from this machine's loopback, nothing else — before the first pane opens.
 */
function terminalDoorBanner(door: TerminalHost): string {
  const { shell, cwd } = door.describe();
  return `Terminal door OPEN: paired Loom tabs served from localhost (and only those) may open one ${shell} per terminal pane in ${cwd}, as ${userInfo().username}. Every shell dies with its pane, and all of them with this helper.`;
}

/**
 * T1773b — where the two entry points bind, and the sentence they add when they cannot.
 * `port` and `handoffDir` are set only by a gate (through the environment, see the entry
 * block below): a tab dials `BRIDGE_PORT` and nothing else.
 */
export interface HelperBinding {
  readonly port?: number;
  readonly handoffDir?: string;
}

function heldRemedyFor(binding: HelperBinding): (port: number) => string {
  return (port) => {
    const found = findBridgeHolder(port, binding.handoffDir ?? defaultHandoffDir());
    return bridgeHeldRemedy(port, found.kind === "held" ? found.holder : null);
  };
}

/**
 * T1778b — prints `pairingCodeBlock` on stderr after the notices of the same turn, once per
 * code that works: this helper's own once it is listening, the holder's while proxying. A
 * changed code, port or owner (a promotion after the holder left, a new holder) prints it
 * again. Call the returned function after every announced line.
 */
function pairingBlockPrinter(status: () => BridgeStatus | null): () => void {
  let printed = "";
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    // Deferred, so a notice written in the same turn (a handoff warning) lands above it.
    setImmediate(() => {
      pending = false;
      const now = status();
      if (now === null || now.pairingCode === null || now.port === null) return;
      if (!now.listening && now.mode !== "proxying") return;
      const key = `${now.mode}:${now.port}:${now.pairingCode}`;
      if (key === printed) return;
      printed = key;
      process.stderr.write(
        pairingCodeBlock({
          pairingCode: now.pairingCode,
          port: now.port,
          ...(now.mode === "proxying" ? { holderPid: now.incumbent?.pid ?? null } : {}),
          emphasis: process.stderr.isTTY === true && process.env["NO_COLOR"] === undefined,
        }),
      );
    });
  };
}

/**
 * T1870b — the commit this helper's source was on when it started. The process runs from
 * source, so that names its tool list; a sibling compares it with its own. Null where
 * there is no git or no checkout, and then nothing is claimed about the build.
 */
function helperCommit(): string | null {
  try {
    const said = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    return said === "" ? null : said;
  } catch {
    return null;
  }
}

/**
 * T1870b — WHETHER A HELPER WHOSE STDIN CLOSED SHOULD EXIT.
 *
 * Measured 2026-11-28 on the real entry point: an MCP client that reconnects closes the
 * old helper's stdin and starts a new one. The old process read the EOF, closed its line
 * reader and stayed up, because the bridge listener holds the event loop. It kept the port,
 * and the new helper could only proxy it: old tool list, old grants, no credential file.
 *
 * The rule: a helper an MCP client SPOKE TO on stdin exits when that stdin closes, because
 * its client is gone and a new one starts its own. A helper nobody ever spoke to was
 * started to stand alone (a terminal, `< /dev/null`, a service manager) and stays up; so
 * does one whose stdin is a terminal, whatever was typed into it.
 */
export function exitsWhenStdinCloses(stdin: { readonly heardClient: boolean; readonly isTTY: boolean }): boolean {
  return stdin.heardClient && !stdin.isTTY;
}

export function serveStdio(
  options: {
    readonly terminal?: boolean;
    readonly grantExport?: boolean;
    readonly grantPreview?: boolean;
    readonly grantLiveSources?: boolean;
    readonly phone?: boolean;
  } & HelperBinding = {},
): void {
  const showPairingCode = pairingBlockPrinter(() => server.bridgeStatus());
  const server: HeadlessMcpServer = createHeadlessMcpServer({
    send: (message) => {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    },
    // T1343b: the argv read moved to `resolveHelperInvocation` with the other two, so ONE
    // function answers "which doors does this command line open" and a test can ask it.
    grantExport: options.grantExport === true,
    grantPreview: options.grantPreview === true,
    grantLiveSources: options.grantLiveSources === true,
    // The listener is ON here and nowhere else: this is the one caller that owns a process
    // (T451). stdout is the JSON-RPC channel, so everything a HUMAN reads goes to stderr.
    bridge: {
      announce: (message) => {
        process.stderr.write(`[loom bridge] ${message}\n`);
        showPairingCode();
      },
      ...(options.terminal === true ? { terminal: { enabled: true } } : {}),
      ...(options.phone === true ? { phone: { enabled: true } } : {}),
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
      heldRemedy: heldRemedyFor(options),
      identity: {
        commit: helperCommit(),
        grants: [
          ...(options.grantExport === true
            ? ["export", "previewSnapshot"]
            : options.grantPreview === true
              ? ["previewSnapshot"]
              : []),
          ...(options.grantLiveSources === true ? ["liveSources"] : []),
        ],
      },
    },
  });
  if (options.terminal === true || options.phone === true) {
    // T1263: an MCP client kills this process with a signal, and every shell it opened
    // must go with it (and, T1396b, every phone is told the door closed). The device
    // helper below has always done this for the laser (G2); here it is worth doing only
    // once there is a child process or a LAN listener to take along.
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      server.dispose();
      process.exit(0);
    };
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
  }

  const lines = createInterface({ input: process.stdin });
  let heardClient = false;
  lines.on("close", () => {
    // T1870b: the client that started this helper is gone. Dispose first, so the handoff
    // file is removed and the port is free for the helper the client starts next.
    if (!exitsWhenStdinCloses({ heardClient, isTTY: process.stdin.isTTY === true })) return;
    process.stderr.write(`[loom bridge] The MCP client closed this helper's input; PID ${process.pid} exits and frees the bridge port.\n`);
    server.dispose();
    process.exit(0);
  });
  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    heardClient = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    void server.receive(parsed);
  });
}

/**
 * THE DEVICE DOOR, OPENED ALONE (T1111).
 *
 * ## The owner's sentence, as a function
 *
 * *"why would that depend on the mcp server?"* — asked about the Person Mask node. T1103
 * proved it does not and made the folder, the refusals and the Connections panel say so.
 * This is the last of it: `pnpm helper --devices-only` starts the loopback listener with the
 * three device doors and NOTHING else. No store, no bus, no node catalogue, no agent tool
 * surface, no Dawn, and no JSON-RPC on stdin. `bridge-host.ts` refuses `attach` and
 * `proxyAttach` by name, so there is no agent server here in any sense a person or a
 * process could observe.
 *
 * ## What it deliberately shares with the full helper
 *
 * The LISTENER, the PAIRING CODE and the device doors — one implementation each. The
 * Connections row is the only pairing surface in the product and the device role rides its
 * code, so a devices-only helper that paired differently would need a second ceremony to
 * explain. It pairs identically; what differs is what the other two roles answer.
 *
 * ## Why this is a mode and not a second file under `src/devices/`
 *
 * §V901: nothing under `src/devices/` may import `src/mcp/`, and the listener lives in
 * `bridge-host.ts` because it multiplexes the two MCP roles. Making the listener itself
 * role-agnostic and moving it down is a REWRITE of a 1100-line file against two large
 * suites, and it buys no fact the user can observe — the user types a command and gets a
 * device bridge either way. It would buy a path that no longer says `mcp`, and structural
 * proof that the device role cannot reach an `McpToolSource`. That trade is named here so
 * the next reader does not have to rediscover it.
 */
export interface DeviceHelperOptions {
  /** `0` for an OS-assigned port (tests). Defaults to the shared constant. */
  readonly port?: number;
  /**
   * T1263 — open the terminal door. Read from `--terminal` by `serveDevices` and nowhere
   * else; ignored when `doors` is injected whole (the gate then decided already).
   */
  readonly terminal?: boolean;
  /** T1396b — arm the phone door. Read from `--phone`; ignored when `doors` is injected. */
  readonly phone?: boolean;
  /** Where a HUMAN reads the pairing code and every refusal (§V233/§V288). */
  readonly announce?: (message: string) => void;
  /** The three doors. Defaulted to the real ones; injected whole by a gate. */
  readonly doors?: DeviceDoors;
  /** Injectable so a test never writes into the developer's real home directory. */
  readonly handoffDir?: string;
  /** How often a helper that lost the bind retries it. Injectable so a test does not wait. */
  readonly retryMs?: number;
  /** T1773b — see `BridgeHostOptions.heldRemedy`. Given by `serveDevices` only. */
  readonly heldRemedy?: (port: number) => string;
}

export interface DeviceHelper {
  /**
   * What the listener is doing, for whoever is printing it (§V338). The same `BridgeStatus`
   * the MCP path reports, because it is the same listener — `detail` names the mode.
   */
  status(): BridgeStatus;
  /** The pairing code a human types into Connections. */
  readonly pairingCode: string;
  dispose(): void;
}

export function createDeviceHelper(options: DeviceHelperOptions = {}): DeviceHelper {
  const announce = options.announce ?? ((): void => undefined);
  const doors =
    options.doors ??
    createDeviceDoors({
      terminal: { enabled: options.terminal === true },
      phone: { enabled: options.phone === true },
    });
  if (doors.terminal) announce(terminalDoorBanner(doors.terminal));
  if (doors.phone) announce(HELPER_PHONE_BANNER);
  const bridge = createBridgeHost({
    // NO `headless` — that absence IS the mode, and it is what makes the agent doors
    // unserveable rather than merely closed. See `bridge-host.ts`.
    devices: doors.devices,
    laser: doors.laser,
    vision: doors.vision,
    models: doors.models,
    ...(doors.terminal ? { terminal: doors.terminal } : {}),
    ...(doors.phone ? { phone: doors.phone } : {}),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
    ...(options.retryMs === undefined ? {} : { proxyRetryMs: options.retryMs }),
    ...(options.heldRemedy === undefined ? {} : { heldRemedy: options.heldRemedy }),
    onNotice: (report) => {
      // One audience here, not two: there is no MCP client to notify, so the operator's
      // terminal is the whole channel and the pairing code has to reach it (§V233).
      announce(report.message);
    },
  });
  return {
    status: () => bridge.status(),
    pairingCode: bridge.pairingCode,
    dispose() {
      // Order matters: the bridge fires the laser's dead-man through `releaseDevice` while
      // the host is still alive, and only then are the doors torn down.
      bridge.dispose();
      doors.dispose();
    },
  };
}

/** `pnpm helper --devices-only`: the device bridge, and a process that stays up for it. */
export function serveDevices(
  options: { readonly terminal?: boolean; readonly phone?: boolean } & HelperBinding = {},
): void {
  const showPairingCode = pairingBlockPrinter(() => helper.status());
  const helper: DeviceHelper = createDeviceHelper({
    ...(options.terminal === true ? { terminal: true } : {}),
    ...(options.phone === true ? { phone: true } : {}),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
    heldRemedy: heldRemedyFor(options),
    announce: (message) => {
      // stderr, exactly as `serveStdio` uses it, so there is one announce channel and one
      // shape of line in the two modes. Nothing writes stdout here — there is no protocol
      // on it — but a human piping the output should still find the code where it always is.
      process.stderr.write(`[loom helper] ${message}\n`);
      showPairingCode();
    },
  });
  /*
   * A helper started at a terminal is one somebody will Ctrl-C, which the stdio server —
   * spawned and killed by an MCP client — never was. Disposing on the signal runs the
   * bridge's release path first, so a laser that is mid-stream is blanked, stopped and
   * e-stopped by this process before it exits (G2) rather than left to the DAC's own
   * timeout. Both signals, because a supervisor sends TERM and a keyboard sends INT.
   */
  /*
   * T1773b: a helper that LOST the bind has no listener, and the bridge's retry timer is
   * unref'd, so nothing held this process open: it printed "Retrying the bind every 2s" and
   * exited 0 before the first retry. This is what "stays up" rests on when the port is held.
   */
  const stayUp = setInterval(() => undefined, 0x7fffffff);
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    clearInterval(stayUp);
    helper.dispose();
    process.exit(0);
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}

/**
 * WHICH DOORS A COMMAND LINE OPENS, DECIDED IN ONE PLACE (T1111, T1263, T1343b).
 *
 * The flag→door mapping has always belonged to the entry points and nowhere else; T1343b
 * makes that one PURE FUNCTION instead of three `process.argv.includes` calls in two scopes,
 * because `--all` is the first flag whose meaning is a COMBINATION and the first that can
 * CONTRADICT another. Both of those are decisions, and a decision spread across the file is
 * a decision no test can ask about. The entry point below is now a switch over the answer.
 *
 * `--grant-export` is read here too, having been read inside `serveStdio` until now — one
 * command line, one reader. `--terminal` and `--devices-only` stay orthogonal (a shell with
 * no agent server is a real thing to want, §T1263); `--all` implies both grants and is
 * refused BY NAME against `--devices-only` rather than losing to precedence.
 *
 * T1396b — `--phone` is read here and ONLY on its own: `--all` does not imply it, because
 * `--all` is "every door on this machine" and this door is on the LAN. It combines with
 * either mode, since the phone door rides the device role both modes have.
 */
export type HelperInvocation =
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "devices"; readonly terminal: boolean; readonly phone: boolean; readonly force: boolean }
  | {
      readonly kind: "stdio";
      readonly terminal: boolean;
      readonly phone: boolean;
      /** T1773b — stop the Loom helper that holds the bridge port before binding. */
      readonly force: boolean;
      readonly grantExport: boolean;
      /** T1857b part 4 — `previewSnapshot` without `export`. Implied by `--all` only through `grantExport`. */
      readonly grantPreview: boolean;
      /** §T1871b part c — `liveSources`. Its own flag: `--all` and the other grants do NOT imply it. */
      readonly grantLiveSources: boolean;
      /** The `--all` startup line, or null when this invocation opened nothing extra. */
      readonly banner: string | null;
    };

export function resolveHelperInvocation(args: readonly string[]): HelperInvocation {
  const all = args.includes(HELPER_ALL_FLAG);
  const devicesOnly = args.includes(HELPER_DEVICES_ONLY_FLAG);
  // Additive meets subtractive: there is no reading of the pair that is not a guess, and
  // one of the doors at stake is a shell. Refuse before anything binds, dials or spawns.
  if (all && devicesOnly) return { kind: "refused", reason: HELPER_ALL_DEVICES_ONLY_REFUSAL };
  const terminal = all || args.includes(HELPER_TERMINAL_FLAG);
  const phone = args.includes(HELPER_PHONE_FLAG);
  // T1773b: no door and no grant, so it combines with every mode and `--all` does not imply it.
  const force = args.includes(HELPER_FORCE_FLAG);
  if (devicesOnly) return { kind: "devices", terminal, phone, force };
  return {
    kind: "stdio",
    terminal,
    phone,
    force,
    grantExport: all || args.includes("--grant-export"),
    grantPreview: args.includes(MCP_GRANT_PREVIEW_FLAG),
    grantLiveSources: args.includes(MCP_GRANT_LIVE_SOURCES_FLAG),
    banner: all ? HELPER_ALL_BANNER : null,
  };
}

/**
 * T1773b — `--force`, run before anything binds: stop the Loom helper that holds the port,
 * say who it was, or refuse by name. Returns whether this helper may start.
 */
async function forceBridge(binding: HelperBinding): Promise<boolean> {
  const port = binding.port ?? BRIDGE_PORT;
  const taken = await takeOverBridge({ port, handoffDir: binding.handoffDir ?? defaultHandoffDir() });
  if (taken.kind === "free") return true;
  if (taken.kind === "refused") {
    process.stderr.write(`[loom helper] ${bridgeForceRefused(port, taken.holder, taken.why)}\n`);
    return false;
  }
  process.stderr.write(`[loom helper] ${bridgeTakenOver(port, taken.holder, taken.signal)}\n`);
  return true;
}

// Started directly (not imported): serve.
if (process.argv[1]?.endsWith("serve.ts") === true) {
  const invocation = resolveHelperInvocation(process.argv.slice(2));
  /*
   * T1773b: the gate's seam, and only that. `helper-force.test.ts` runs this entry point on
   * a port no tab dials and a handoff directory outside the home directory, so it can never
   * meet a helper somebody is using. Not a flag and not documented for users: a helper on
   * another port is one no Loom tab can find.
   */
  const testPort = Number(process.env["LOOM_TEST_BRIDGE_PORT"]);
  const testHandoffDir = process.env["LOOM_TEST_HANDOFF_DIR"];
  const binding: HelperBinding = {
    ...(Number.isInteger(testPort) && testPort > 0 ? { port: testPort } : {}),
    ...(testHandoffDir === undefined || testHandoffDir === "" ? {} : { handoffDir: testHandoffDir }),
  };
  if (invocation.kind === "refused") {
    // stderr and a non-zero exit, because the caller asked for two incompatible things and
    // got neither: a refusal that exits 0 reads as a helper that started (§V288).
    process.stderr.write(`[loom helper] ${invocation.reason}\n`);
    process.exit(2);
  } else {
    const start = (): void => {
      if (invocation.kind === "devices") {
        serveDevices({ terminal: invocation.terminal, phone: invocation.phone, ...binding });
        return;
      }
      // Before the doors open, not after: the reader of the one-command form learns what is
      // reachable from the line that scrolls past first (T1343b).
      if (invocation.banner !== null) process.stderr.write(`[loom helper] ${invocation.banner}\n`);
      // §T1871b part c: said where the person who typed the flag reads the pairing code.
      if (invocation.grantLiveSources) {
        process.stderr.write(
          `[loom helper] Started with \`${MCP_GRANT_LIVE_SOURCES_FLAG}\`: an attached agent may be handed camera and screen-capture pictures larger than a thumbnail.\n`,
        );
      }
      serveStdio({
        terminal: invocation.terminal,
        grantExport: invocation.grantExport,
        grantPreview: invocation.grantPreview,
        grantLiveSources: invocation.grantLiveSources,
        phone: invocation.phone,
        ...binding,
      });
    };
    if (invocation.force) {
      void forceBridge(binding).then((mayStart) => {
        // The same exit as the refusal above, for the same reason: asked for, and not done.
        if (mayStart) start();
        else process.exit(2);
      });
    } else {
      start();
    }
  }
}
