import {
  emptyInput,
  saveProjectInput,
  seekInput,
  setViewerOutputInput,
  showInViewerInput,
  setPerformModeInput,
  showPaneInput,
  stepInput,
  type EmptyInput,
  type SaveProjectInput,
  type SeekInput,
  type SetViewerOutputInput,
  type ShowInViewerInput,
  type SetPerformModeInput,
  type ShowPaneInput,
  type StepInput,
} from "../schemas.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import { ok, result } from "../tool-support.ts";
import type { AgentTool, ToolStatus } from "../types.ts";

/**
 * Workflow tools (T57, §I.tools).
 *
 * `play` and `pause` are REAL in the app since T292: `src/app/transport-commands.ts`
 * registers `transport.play` and `transport.pause` as idempotent verbs beside the keymap's
 * `transport.togglePlay`, because an agent told "play" while playing must not pause. They
 * stay unavailable on the HEADLESS server, which has no frame loop at all and waives them
 * by name in the T597 parity gates (§V541) — so `list_tools` still reads as the truth about
 * whichever surface answered, rather than as a working feature that quietly does nothing.
 *
 * T1146: this paragraph claimed for months that neither command existed anywhere. It was
 * true when written and stale by the time an agent read it.
 *
 * `compile_project` is real since T220: `project.compile` is registered by the
 * composition root, which is the only place that has `ProjectSettings`, a live
 * `BackendCapabilities` report and the retained-plan scheduling a compile needs (§V9).
 * Registering it HERE would have been a second compile path, which §V39 forbids — so the
 * tool waited for the command rather than growing an implementation of its own.
 *
 * `save_project` is real: `project.save` is registered by the composition root, and it
 * writes a file, so it is gated behind the `localFile` capability (§V38). The ungated way
 * out is `serialize_project` (T1856b, `tools/project.ts`), which returns the same text.
 */


/**
 * Real since the bus registered `project.validate`, which runs the compiler's own
 * validation rather than a second copy of it (§V39) — the adapter projects, nothing more.
 */
export const validateProject: AgentTool<EmptyInput, unknown> = {
  name: "validate_project",
  title: "Validate project",
  description: "Validate the graph without compiling it: unresolved nodes, cycles, and connection diagnostics.",
  kind: "workflow",
  inputSchema: emptyInput,
  requires: { commands: ["project.validate"] },
  capabilities: [],
  mutates: false,
  run: async (_input, runtime) => {
    const dispatched = await runtime.execute<unknown>("project.validate", {});
    const status: ToolStatus = dispatched.status === "applied" ? "ok" : "rejected";
    return result<unknown>("validate_project", status, dispatched.output, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

/**
 * Real since the composition root registered `project.compile` (T220,
 * `src/app/compile-command.ts`) — the adapter projects one command's result and owns no
 * compiler of its own.
 */
export const compileProject: AgentTool<EmptyInput, unknown> = {
  name: "compile_project",
  title: "Compile project",
  description:
    "Compile the graph to an execution plan and report its passes, resolved outputs and diagnostics.",
  kind: "workflow",
  inputSchema: emptyInput,
  requires: { commands: ["project.compile"] },
  capabilities: [],
  mutates: false,
  run: async (_input, runtime) => {
    const dispatched = await runtime.execute<unknown>("project.compile", {});
    const status: ToolStatus = dispatched.status === "applied" ? "ok" : "rejected";
    return result<unknown>("compile_project", status, dispatched.output, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

function transportTool(name: "play" | "pause", command: "transport.play" | "transport.pause", title: string, description: string): AgentTool<Record<string, never>, { playing: boolean }> {
  return {
    name,
    title,
    description,
    kind: "workflow",
    inputSchema: emptyInput,
    requires: { commands: [command] },
    capabilities: [],
    mutates: false,
    async run(_input, runtime) {
      const dispatched = await runtime.execute<{ playing: boolean }>(command, {});
      return result<{ playing: boolean }>(name, dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
        diagnostics: dispatched.diagnostics,
        revision: dispatched.revision,
      });
    },
  };
}

/** Idempotent verbs, not a toggle: an agent told "play" while playing must not pause. */
export const play = transportTool("play", "transport.play", "Play", "Start the frame loop. Idempotent.");
export const pause = transportTool("pause", "transport.pause", "Pause", "Stop the frame loop. Idempotent.");

/**
 * T1871b — A REPEATABLE LOOK: the same frame again. `play` and `pause` say whether frames
 * are produced; these two say WHICH frame is on screen, over the commands the timeline's
 * own controls run (`transport.seek`, `transport.stepFrame`, `app/transport-commands.ts`).
 * Nothing about what a seek does is decided here; the description repeats the command's
 * own contract, because that contract is what an agent has to reason with:
 *
 * A SEEK RENDERS THE TARGET FRAME AND NOTHING ELSE, and leaves temporal state as it is
 * (owner's ruling 2026-10-07, §V170 as amended). Feedback, a Cache and a point simulation
 * carry on from what they hold: a sought frame of such a graph is NOT the picture that
 * playing to that frame gives. `reset_feedback` starts them over; stepping from there
 * replays.
 */
export const seek: AgentTool<SeekInput, { frameIndex: number }> = {
  name: "seek",
  title: "Seek",
  description:
    "Jump the transport to a timeline frame and render it: frame (an index) or time (seconds; the nearest frame at the project's frame rate), exactly one. The result's frameIndex is the frame it landed on. A seek renders the TARGET FRAME AND NOTHING ELSE: feedback, caches and point simulations keep the state they hold, so a graph with temporal state does not show what playing to that frame would give. For that, call reset_feedback, seek to the start and step forward. Works paused or playing; with pause it gives a frame you can look at again. A frame past the range cap is refused.",
  kind: "workflow",
  inputSchema: seekInput,
  requires: { commands: ["transport.seek"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<{ frameIndex: number }>(
      "transport.seek",
      input.frame !== undefined ? { frameIndex: input.frame } : { timeSeconds: input.time },
    );
    return result<{ frameIndex: number }>("seek", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

export const step: AgentTool<StepInput, { frameIndex: number }> = {
  name: "step",
  title: "Step frames",
  description:
    "Render exactly frames (default 1) frames from where the transport stands, one after another, and report the last frame's index. Unlike seek this RUNS every frame, so feedback and simulations advance as they do in playback. Pause first: stepping is for looking at successive frames one by one.",
  kind: "workflow",
  inputSchema: stepInput,
  requires: { commands: ["transport.stepFrame"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<{ frameIndex: number }>("transport.stepFrame", input.frames === undefined ? {} : { frames: input.frames });
    return result<{ frameIndex: number }>("step", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

/**
 * T1871b (§T1857b part 5, half of it): point the viewer at a node, through the command the
 * `v` key runs (`node.openViewer`). The pane picks the node's PICTURE port and remembers the
 * pin for the project (§T1865b). It answers for THE viewer that holds the command, the last
 * one mounted; naming one viewer of several, and reading what each shows, needs a roster the
 * panes do not publish yet.
 */
export const showInViewer: AgentTool<ShowInViewerInput, { nodeId: string | null; portId: string | null }> = {
  name: "show_in_viewer",
  title: "Show in viewer",
  description:
    "Point the app's viewer at a node's picture, as pressing v on the node does, so the person watching sees the output you are working on. The result names the port that was pinned. Refused when no viewer pane is open, or when the node has no output the current plan can show. It changes what is on screen, not the document, and with several viewer panes open it answers for one of them.",
  kind: "workflow",
  inputSchema: showInViewerInput,
  requires: { commands: ["node.openViewer"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<{ nodeId: string | null; portId: string | null }>("node.openViewer", { nodeIds: [input.nodeId] });
    return result("show_in_viewer", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

export interface SaveProjectData {
  readonly saved: boolean;
  /** Whatever the user named the file. Untrusted text, returned as data (§V37). */
  readonly fileName: string | null;
}

export const saveProject: AgentTool<SaveProjectInput, SaveProjectData> = {
  name: "save_project",
  title: "Save project",
  description:
    // T1146: this used to end "...which only the user can grant" — the very sentence T1097
    // deleted from the REFUSAL, left standing here, and false in the same way: `localFile`
    // has no issuer anywhere in the codebase, so no user can grant it either. The published
    // description carries `grantRefusal`, which states the surface's real answer; this
    // sentence only has to name the gate, not invent a key for it.
    "Write the open project to a .loom.json file. Writing a file needs the localFile capability. For the file's text without writing anything, call serialize_project.",
  kind: "workflow",
  inputSchema: saveProjectInput,
  requires: { commands: ["project.save"] },
  capabilities: ["localFile"],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<Partial<SaveProjectData> | undefined>("project.save", {
      ...(input.saveAs === undefined ? {} : { saveAs: input.saveAs }),
    });
    const status: ToolStatus =
      dispatched.status === "applied" ? (runtime.dryRun ? "validated" : "ok") : dispatched.status;
    return result<SaveProjectData>(
      "save_project",
      status,
      { saved: dispatched.output?.saved === true, fileName: dispatched.output?.fileName ?? null },
      { diagnostics: dispatched.diagnostics, revision: dispatched.revision },
    );
  },
};

/** What `viewer.list` answers (§T1871b part d); the pane's own shape, mirrored (no app import here). */
export interface ViewersData {
  readonly viewers: ReadonlyArray<{
    readonly viewer: string;
    readonly nodeId: string | null;
    readonly portId: string | null;
    readonly pinned: boolean;
    /** The shown node's name (document text, so it travels in data only: §V37). */
    readonly name: string | null;
  }>;
}

/**
 * §T1871b part d (§T1857b part 5, the other half): WHICH VIEWER SHOWS WHAT. An agent
 * judged the wrong viewer for hours because nothing could tell it which tab showed which
 * output. The viewer panes publish a roster (`app/viewer-commands.ts`); this reads it.
 */
export const getViewers: AgentTool<Record<string, never>, ViewersData> = {
  name: "get_viewers",
  title: "Get viewers",
  description:
    "List the viewer tabs on screen: each one's key (viewer), the output it shows (nodeId, portId, and the node's name) and pinned (true when somebody pointed it there, false when it follows the project's output). Read this before judging what the person is looking at, and use the key with set_viewer_output. nodeId is null while a viewer has nothing to show.",
  kind: "read",
  inputSchema: emptyInput,
  requires: { queries: ["graph.get", "viewer.list"] },
  capabilities: [],
  mutates: false,
  async run(_input, runtime) {
    const listing = await runtime.query<{ viewers: ReadonlyArray<Omit<ViewersData["viewers"][number], "name">> }>("viewer.list", {});
    const graph = await runtime.query<GraphDocument>("graph.get", {});
    return ok<ViewersData>(
      "get_viewers",
      { viewers: listing.viewers.map((row) => ({ ...row, name: row.nodeId === null ? null : (graph.nodes[row.nodeId]?.label ?? null) })) },
      { revision: graph.revision },
    );
  },
};

type ViewerOutputData = { viewer: string | null; nodeId: string | null; portId: string | null };

export const setViewerOutput: AgentTool<SetViewerOutputInput, ViewerOutputData> = {
  name: "set_viewer_output",
  title: "Set viewer output",
  description:
    "Point ONE viewer tab, named by its key from get_viewers, at a node's output. portId is optional: without it the node's picture port is shown, as pressing v on the node does. The pin is remembered for the project. Refused, with the keys that exist, when no viewer has that key, and when the current plan has no such output. It changes what is on screen, not the document.",
  kind: "workflow",
  inputSchema: setViewerOutputInput,
  requires: { commands: ["viewer.setOutput"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<ViewerOutputData>("viewer.setOutput", {
      viewer: input.viewer,
      nodeId: input.nodeId,
      ...(input.portId === undefined ? {} : { portId: input.portId }),
    });
    return result("set_viewer_output", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

export const showPane: AgentTool<ShowPaneInput, { shown: boolean; role: string | null }> = {
  name: "show_pane",
  title: "Show pane",
  description:
    "Bring one of the app's panes to the front for the person watching: its tab is selected, and restored first if it was closed. role is one of graph, viewer, inspector, controls, timeline, problems, performance, shader, library, components, examples, agent. It changes the window layout, not the document.",
  kind: "workflow",
  inputSchema: showPaneInput,
  requires: { commands: ["ui.showPane"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<{ shown: boolean; role: string | null }>("ui.showPane", { role: input.role });
    return result("show_pane", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

/**
 * T1919b: Perform, for an agent that measures. With the graph on screen a frame also pays
 * for the editor's own pictures (a tile a node); Perform holds them, so a frame rate read
 * afterwards is the network's own.
 */
export const setPerformMode: AgentTool<SetPerformModeInput, { on: boolean }> = {
  name: "set_perform_mode",
  title: "Set Perform mode",
  description:
    "Turn Perform on or off in the app. On: node preview tiles hold the picture they have and the graph background is not drawn, while the viewer and every output keep presenting and the graph stays editable. Turn it on before reading a frame rate or frameGpuMs from get_runtime_metrics when the question is what the NETWORK costs, and off again afterwards; get_runtime_metrics reports the state as performMode. It is the top bar's Perform button. It changes the editor for the person watching, not the document, and is off at every start.",
  kind: "workflow",
  inputSchema: setPerformModeInput,
  requires: { commands: ["perform.mode"] },
  capabilities: [],
  mutates: false,
  async run(input, runtime) {
    const dispatched = await runtime.execute<{ on: boolean }>("perform.mode", { on: input.on });
    return result("set_perform_mode", dispatched.status === "applied" ? "ok" : "rejected", dispatched.output ?? null, {
      diagnostics: dispatched.diagnostics,
      revision: dispatched.revision,
    });
  },
};

export const workflowTools: readonly AgentTool[] = [
  validateProject,
  compileProject,
  play,
  pause,
  seek,
  step,
  showInViewer,
  getViewers,
  setViewerOutput,
  showPane,
  setPerformMode,
  saveProject,
] as readonly AgentTool[];
