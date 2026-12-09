import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import { createGraphStore } from "../domain/graph/store.ts";
import { createDomainBus } from "../domain/commands/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createAgentToolSurface, type AgentToolSurface } from "../agent/surface.ts";
import { NETWORK_AUTHORING, NODE_NAMES, PARAMETER_MODES } from "../agent/schemas.ts";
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
import { createHeadlessBodies } from "./headless-bodies.ts";
import { createDrivenPlayouts } from "../devices/body-playout.ts";
import { NO_FLATTENING, parameterReadOptions } from "../domain/parameters/index.ts";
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
import { authoredGraph, DEFAULT_PROJECT_SETTINGS, type ProjectDocument, type ProjectSettings } from "../domain/types/graph.ts";
import type { NodeDefinition } from "../domain/types/node-definition.ts";
import { createVgpuBackend } from "../runtime/backend/vgpu/vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createAgentPorts } from "../runtime/export/agent-ports.ts";
import { createNodeLibraryCatalogue } from "../examples/catalogue.ts";
import type { BridgeStatus } from "./bridge-host.ts";
import { MCP_GRANT_PREVIEW_FLAG } from "./client-config.ts";
import { createHelperFront, type EngineEvents, type HelperEngine, type HelperFrontOptions } from "./helper-front.ts";
import { toolInputJsonSchema, toolListings } from "./published-tools.ts";

/**
 * The HEADLESS Loom behind the helper (T290, T294): store, bus, full node catalogue, the
 * agent tool surface, and, when Dawn is available, a REAL GPU: the graph compiles on every
 * revision, a frame renders, and `render_preview` / `describe_output` / `read_points`
 * return actual pixels and numbers over the wire. Backend diagnostics stream on the
 * existing notification channel, so an observing client sees failures the moment they
 * happen instead of polling get_diagnostics.
 *
 * Without a GPU everything graph-shaped still works in full and the pixel tools
 * report unavailable-as-data — stated once, loudly, at startup.
 *
 * Frames are OFFLINE mode with a monotonically stepped index (§V44: the frame is the
 * clock; there is no rAF here and no wall time in any evaluation).
 *
 * ## THIS IS THE HALF THAT IS REPLACED (T1904b)
 *
 * It was one module with the stdio entry points, in one process, so a merged port or node
 * was invisible to an agent until a person reconnected the MCP server. Now:
 *
 *  - `createHeadlessEngine` is everything above, with no transport, bridge or door. The
 *    product runs it in a CHILD process (`engine-child.ts`) that `engine-host.ts` starts
 *    again from the source on disk when that source has changed; `snapshot()` and the
 *    `restore` option carry the open document across, through the save and open paths.
 *  - `helper-front.ts` is the connection, bridge and doors, and imports none of this.
 *  - `createHeadlessMcpServer` puts the two in ONE process, as they were. Nothing in the
 *    product calls it: it is how a test drives both halves without a process.
 *
 * With nothing attached this serves headless — that path works and the tests depend on
 * it — but says so in the `instructions`, in every tool description and in every tool
 * result, so "the agent built a graph I cannot see" is never silent (§V338).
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

/**
 * T1904b — the open document as one engine hands it to the next: the project's text as
 * `serialize_project` writes it, where the clock stood, and the revision the text last left
 * the process at (so `project.dirty` reads the same after a reload).
 */
export interface EngineSnapshot {
  readonly text: string;
  readonly frameIndex: number;
  readonly savedRevision: number;
}

export interface HeadlessEngineOptions {
  /** T334: pixels/readbacks leave the process only when the INVOCATION said so. */
  readonly grantExport?: boolean;
  /** T1857b part 4: `previewSnapshot` without `export`. */
  readonly grantPreview?: boolean;
  /** §T1871b part c: `liveSources`. */
  readonly grantLiveSources?: boolean;
  /**
   * Node definitions registered after the shipped catalogue. A gate's seam (T1904b): the
   * reload test rewrites a definition in a temp directory, since a test may not edit `src/`.
   */
  readonly definitions?: readonly NodeDefinition[];
  /** T1904b: the document a replaced engine held. Thrown on when this build cannot open it. */
  readonly restore?: EngineSnapshot;
}

export interface HeadlessEngine extends HelperEngine {
  /** Resolves when the GPU decision (attached or degraded) has been made. */
  readonly ready: Promise<void>;
  /** T1904b: see `EngineSnapshot`. Does not count as a save. */
  snapshot(): EngineSnapshot;
  /** The open document's revision. */
  revision(): number;
}

/** What `createHeadlessMcpServer` takes: the front's options and the engine's. */
export type HeadlessMcpServerOptions = HelperFrontOptions & HeadlessEngineOptions;

/**
 * The authoring sentences the bridge's `instructions` carry, from the catalogue's own
 * strings (T1207, T1593b): the SAME ones the tool schemas publish.
 */
export const AUTHORING_NOTES = `${NETWORK_AUTHORING} ${PARAMETER_MODES} ${NODE_NAMES}`;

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
  /** The project's `.loom.json` text as it stands. Not a save: `savedRevision` does not move. */
  readonly fileText: () => string;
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

export function createHeadlessEngine(options: HeadlessEngineOptions, events: EngineEvents): HeadlessEngine {
  const registry = createNodeRegistry(
    options.definitions === undefined ? allNodeDefinitions : [...allNodeDefinitions, ...options.definitions],
  ).view();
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
  /** T1922b: the document's Body Mesh In nodes, live and taken, in this process. */
  const bodyPlayouts = createDrivenPlayouts();
  const bodies = createHeadlessBodies({
    directory: process.cwd(),
    onChange: () => scheduleCompile(),
    // T2073b: a playout an expression drives, read as this process's compile reads a parameter (no
    // channels, no flattening), once a frame and document for the node's six buffers.
    playout: (nodeId, frame) => {
      const graph = session.store.view.getGraph();
      const node = graph.nodes[nodeId as keyof typeof graph.nodes];
      if (node === undefined || frame === undefined) return undefined;
      return bodyPlayouts.at({
        node,
        graph,
        frame,
        channels: undefined,
        definition: () => registry.get(node.type),
        read: (channels) => parameterReadOptions({ graph: authoredGraph(graph), registry, frame, channels, flattening: NO_FLATTENING }),
      });
    },
  });
  const forgetMeshes = (): void => {
    bodies.forget();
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
    // T1922b: a take that would not read, a live socket HMR Studio does not answer.
    { id: "bodies", read: () => bodies.problems() },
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
    /** The project as a save would write it: settings and assets as they are NOW (§V177). */
    const projectNow = (): Omit<ProjectDocument, "graph"> => ({
      ...project,
      settings: store.view.getSettings(),
      assets: retainedProjectAssets(project.assets, [store.view.getGraph()]),
    });
    const fileNow = (): ReturnType<typeof buildProjectFile> =>
      buildProjectFile({
        document: { ...projectNow(), graph: store.view.getGraph() },
        // No component catalogue exists in this process (T1494b), so none is embedded.
        components: [],
      });
    const next: HeadlessSession = {
      store,
      bus,
      surface: buildSurface(bus, project.projectId),
      project,
      compileHolder: registerCompileCommand(bus),
      transportHolder: registerHeadlessTransport(bus),
      fileText: () => fileNow().text,
      savedRevision: store.view.getRevision(),
    };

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
        const file = fileNow();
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
      events.revision(state.graph.revision);
      // T294: registrations do not tick the store, but a store tick is the cheapest
      // plausible moment to re-check; identical lists send nothing.
      events.toolsChanged();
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
    events.revision(next.store.view.getGraph().revision);
    events.toolsChanged();
    scheduleCompile();
  };

  /**
   * T1904b: the document a replaced engine held, through the app's own load path. It was
   * serialized by the build that held it, so a refusal here is this build's news about that
   * file, and the reload that asked is abandoned with it (the old engine keeps serving).
   */
  const restored = (snapshot: EngineSnapshot): HeadlessSession => {
    const catalogue = createComponentSystem(registry);
    const result = loadProject(snapshot.text, { nodes: catalogue.nodes, components: catalogue.components });
    if (!result.ok) throw new Error(`This build cannot open the document that was open: ${result.reason}`);
    const next = openSession(result);
    next.savedRevision = snapshot.savedRevision;
    return next;
  };
  session = options.restore === undefined ? openSession(undefined, HEADLESS_SETTINGS) : restored(options.restore);
  // The clock stands where it stood; the frame that was showing is rendered again below.
  if (options.restore !== undefined) frameIndex = options.restore.frameIndex;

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
          meshUnregisters.push(live.registerMediaSource(sourceId, { currentFrame: () => ({ frameId: 1, bytes: typeof bytes === "function" ? bytes() : bytes }) }));
        },
        cancelled: () => disposed || session !== target,
      });
      if (found === null) return;
      meshProblems = found;
    }
  };

  /** T1922b: what the document's Body Mesh In nodes ask for (a take, a live socket), measured and fed. */
  const syncBodies = async (live: LiveBackend): Promise<void> => {
    const target = session;
    await bodies.sync(
      {
        graph: target.store.view.getGraph(),
        applyPatch: async (operation) => {
          const result = await target.bus.execute(
            "graph.applyPatch",
            { baseRevision: target.store.view.getRevision(), label: "Measure body mesh", operations: [operation] },
            { actor: { kind: "system", id: "body-mesh", label: "Loom" }, projectId: target.project.projectId, capabilities: [] },
          );
          return result.status !== "applied" ? result.diagnostics : [];
        },
      },
      live,
    );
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
    await syncBodies(live);
    if (await renderFrame(live, capabilities, frameIndex)) frameIndex += 1;
  };

  /** T1900b: `frames` frames from where the clock stands, one after another, state carried. */
  const stepFrames = async (frames: number): Promise<void> => {
    const live = backend;
    if (live === undefined || disposed) return;
    const capabilities = live.capabilities;
    if (capabilities === null || capabilities === undefined) return;
    await syncMeshes(live);
    await syncBodies(live);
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
    await syncBodies(live);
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
        events.diagnostics([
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
      events.diagnostics(gpuProblems as unknown as Record<string, unknown>[]);
      return;
    }
    if (options.grantExport !== true) {
      events.diagnostics([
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
      events.diagnostics([diagnostic as unknown as Record<string, unknown>]);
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
    events.toolsChanged();
    // T1904b: after a reload the frame that was showing is rendered again, and the clock
    // then stands where it stood. State that frames carried starts over (a seek warms it).
    if (options.restore !== undefined) frameIndex = Math.max(0, frameIndex - 1);
    scheduleCompile();
  })();

  /** Until no render is queued: one can queue another (T1899b), and a seek lands late (T1900b). */
  const settle = async (): Promise<void> => {
    for (let waited: Promise<void> | undefined; waited !== pending; ) {
      waited = pending;
      await waited;
    }
  };

  return {
    // Whichever session is open when they ask (T1856b), as plain listings.
    listTools: () => toolListings(session.surface),
    async callTool(name, input) {
      // Pixel reads must see the latest document rendered, not race the compile chain.
      await settle();
      try {
        return await session.surface.callTool(name, input);
      } finally {
        await settle();
      }
    },
    inputSchemaOf: toolInputJsonSchema,
    authoringNotes: () => AUTHORING_NOTES,
    settle,
    ready,
    snapshot: () => ({ text: session.fileText(), frameIndex, savedRevision: session.savedRevision }),
    revision: () => session.store.view.getRevision(),
    dispose() {
      disposed = true;
      bodies.forget();
      backend?.dispose();
      backend = undefined;
    },
  };
}

/**
 * The front and the engine in ONE process (see the file's docblock). `ready` is the
 * engine's; everything else is the front's.
 */
export function createHeadlessMcpServer(options: HeadlessMcpServerOptions): HeadlessMcpServer {
  let engine: HeadlessEngine | undefined;
  const front = createHelperFront(options, (events) => {
    engine = createHeadlessEngine(options, events);
    return engine;
  });
  if (engine === undefined) throw new Error("The helper's front built no engine.");
  return { receive: front.receive, ready: engine.ready, bridgeStatus: front.bridgeStatus, dispose: front.dispose };
}
