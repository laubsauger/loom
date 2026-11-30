import type { ProjectDirtySnapshot } from "@domain/commands/state-queries.ts";
import type { SetSettingsOutput } from "@domain/commands/settings-commands.ts";

import {
  emptyInput,
  openProjectInput,
  setProjectSettingsInput,
  type EmptyInput,
  type OpenProjectInput,
  type SetProjectSettingsInput,
} from "../schemas.ts";
import { diagnostic, result } from "../tool-support.ts";
import type { AgentTool, DispatchResult, ToolConfirmation, ToolRuntime, ToolStatus } from "../types.ts";

/**
 * The project lifecycle (T1856b, T1858b): settings, the file's text out, a file's text in,
 * and an empty project. Adapters only — `project.setSettings`, `project.serialize`,
 * `project.open` and `project.new` are the commands the menus and hotkeys run, and these
 * four forward and project (§V39).
 *
 * ## Text, never a path
 *
 * A browser tab cannot open a path and must never be handed one, so a project crosses this
 * surface as the file's TEXT in both directions, as a component file does (T1494b).
 * Reading the text out writes nothing and so needs no grant, the same class as
 * `export_component`; `save_project`, which writes a file, stays behind `localFile` (§V38).
 *
 * ## Replacing a document that holds unsaved work
 *
 * `open_project` and `new_project` replace the open document, and that is not undoable: the
 * app builds a new runtime around the incoming document (see `project-commands.ts`). When
 * `project.dirty` says there is unsaved work, the call is not the caller's to wave through.
 * These tools have no `discard` input; they declare a `confirm`, and the surface holds the
 * call behind an Allow / Deny card for the person at the keyboard (the pending list T1510b's
 * grant cards use) or, where nobody can be asked, refuses with the remedy below.
 */

const statusOf = (status: DispatchResult<unknown>["status"], dryRun: boolean): ToolStatus =>
  status === "applied" ? (dryRun ? "validated" : "ok") : status;

export interface SetProjectSettingsData {
  /** The settings fields whose value actually changed. Empty when nothing differed. */
  readonly changed: readonly string[];
  /** True when a changed field needs a recompile (resolution, format, limits). */
  readonly structural: boolean;
}

export const setProjectSettings: AgentTool<SetProjectSettingsInput, SetProjectSettingsData> = {
  name: "set_project_settings",
  title: "Set project settings",
  description:
    "Change project settings: outputResolution {width, height}, fps, frameRange, workingFormat, randomSeed, preview size and rate, limits. Pass only the fields to change; the rest keep their value. One undo step. Returns which fields changed and whether the change needs a recompile. Read the current values from get_project_summary.",
  kind: "mutate",
  inputSchema: setProjectSettingsInput,
  requires: { commands: ["project.setSettings"] },
  capabilities: [],
  mutates: true,
  async run(input, runtime) {
    const dispatched = await runtime.execute<SetSettingsOutput>("project.setSettings", {
      settings: input.settings,
      label: "Change project settings",
    });
    return result<SetProjectSettingsData>(
      "set_project_settings",
      statusOf(dispatched.status, runtime.dryRun),
      { changed: [...dispatched.output.changed], structural: dispatched.output.structural },
      { diagnostics: dispatched.diagnostics, revision: dispatched.revision, undoGroupId: dispatched.undoGroupId },
    );
  },
};

export interface SerializeProjectData {
  /** The name Save would offer. Untrusted document text (§V37). */
  readonly fileName: string | null;
  /** The whole `.loom.json` file, embedded components included. */
  readonly text: string;
}

export const serializeProject: AgentTool<EmptyInput, SerializeProjectData> = {
  name: "serialize_project",
  title: "Serialize project",
  description:
    "Return the open project as the text of a .loom.json file: exactly what Save would write, with its settings and embedded components. Writes nothing and does not mark the project saved in a browser tab; write the text to a file yourself, or pass it to open_project. The text can be large.",
  kind: "read",
  inputSchema: emptyInput,
  requires: { commands: ["project.serialize"] },
  capabilities: [],
  mutates: false,
  async run(_input, runtime) {
    const dispatched = await runtime.execute<{ fileName: string | null; text: string | null }>(
      "project.serialize",
      {},
    );
    const { fileName, text } = dispatched.output;
    return result<SerializeProjectData>(
      "serialize_project",
      text === null ? "rejected" : statusOf(dispatched.status, false),
      text === null ? null : { fileName, text },
      { diagnostics: dispatched.diagnostics, revision: dispatched.revision },
    );
  },
};

/**
 * The question both replacing tools ask (see the module docblock). `project.dirty` absent
 * means this session tracks no unsaved work at all, so there is nothing to ask about.
 */
async function unsavedWork(runtime: ToolRuntime, tool: string, action: string): Promise<ToolConfirmation | null> {
  if (!runtime.bus.hasQuery("project.dirty")) return null;
  const { dirty } = await runtime.query<ProjectDirtySnapshot>("project.dirty", {});
  if (!dirty) return null;
  return {
    label: action,
    summary: `The open project has unsaved edits. Allow lets the agent ${action.toLowerCase()} in its place.`,
    refusal: {
      code: "project.unsavedEdits",
      message: `"${tool}" was not run: the open project has edits that no save covers, replacing it cannot be undone, and nobody can be asked on this surface.`,
      suggestion:
        "Take the work out first: call serialize_project and keep the text (that is this surface's save), then call this tool again. No input to this tool discards unsaved work.",
    },
  };
}

export interface OpenProjectData {
  readonly opened: boolean;
  /** Untrusted text, returned as data (§V37). */
  readonly fileName: string | null;
}

export const openProject: AgentTool<OpenProjectInput, OpenProjectData> = {
  name: "open_project",
  title: "Open project",
  description:
    "Open a project from the TEXT of a .loom.json file (not a path), replacing the open document through the app's own open path: parse, migrate, validate, install its embedded components. Pass fileName (the file's own name, such as show.loom.json): it is what the app's title shows and what the next save offers, and without it the title reads \"untitled\". A file this build cannot open is refused and the open project is left untouched. Replacing is not undoable. If the open project has unsaved edits the call is not run on your say-so: in a browser tab it waits behind an Allow / Deny card for the person at the keyboard (status awaiting-approval), elsewhere it is refused until serialize_project has taken the work out. Read get_graph afterwards: node ids are the file's.",
  kind: "workflow",
  inputSchema: openProjectInput,
  requires: { commands: ["project.open"] },
  capabilities: [],
  mutates: true,
  confirm: (_input, runtime) => unsavedWork(runtime, "open_project", "Open another project"),
  async run(input, runtime) {
    const dispatched = await runtime.execute<Partial<OpenProjectData> | undefined>("project.open", {
      text: input.text,
      ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
    });
    return result<OpenProjectData>(
      "open_project",
      statusOf(dispatched.status, false),
      { opened: dispatched.output?.opened === true, fileName: dispatched.output?.fileName ?? null },
      {
        // The revision is the REPLACED document's: the open one starts its own count.
        diagnostics: [
          ...dispatched.diagnostics,
          ...(dispatched.output?.opened === true
            ? [
                diagnostic(
                  "info",
                  "project.replaced",
                  "A different document is open now: ids, revision and undo history from before this call no longer apply.",
                  { suggestion: "Call get_project_summary and get_graph before the next edit." },
                ),
              ]
            : []),
        ],
        revision: null,
      },
    );
  },
};

export interface NewProjectData {
  readonly created: boolean;
}

export const newProject: AgentTool<EmptyInput, NewProjectData> = {
  name: "new_project",
  title: "New project",
  description:
    "Start an empty project with default settings (1280x720), replacing the open document. Not undoable. Follow with set_project_settings for the size and rate. If the open project has unsaved edits the call is not run on your say-so: in a browser tab it waits behind an Allow / Deny card (status awaiting-approval) and the app then asks the person whether to save first; elsewhere it is refused until serialize_project has taken the work out.",
  kind: "workflow",
  inputSchema: emptyInput,
  requires: { commands: ["project.new"] },
  capabilities: [],
  mutates: true,
  confirm: (_input, runtime) => unsavedWork(runtime, "new_project", "Start a new project"),
  async run(_input, runtime) {
    const dispatched = await runtime.execute<Partial<NewProjectData> | undefined>("project.new", {});
    const created = dispatched.output?.created === true;
    return result<NewProjectData>("new_project", statusOf(dispatched.status, false), { created }, {
      diagnostics: [
        ...dispatched.diagnostics,
        ...(created
          ? [
              diagnostic(
                "info",
                "project.replaced",
                "A different document is open now: ids, revision and undo history from before this call no longer apply.",
                { suggestion: "Call get_project_summary and get_graph before the next edit." },
              ),
            ]
          : []),
      ],
      revision: null,
    });
  },
};

export const projectTools: readonly AgentTool[] = [
  setProjectSettings,
  serializeProject,
  openProject,
  newProject,
] as readonly AgentTool[];
