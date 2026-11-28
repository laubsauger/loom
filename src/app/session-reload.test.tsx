// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryStorage, installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { installFlowStubs } from "@editor/graph-canvas/testing.tsx";
import { starterPreferenceStore } from "@editor/inspect/index.ts";
import { serializeProjectDocument } from "@domain/project/index.ts";
import type { SnapshotMeta, SnapshotRecord, SnapshotStore } from "@domain/project/index.ts";
import type { ProjectDocument } from "@domain/types/graph.ts";
import type { BackendCapabilities, CompiledExecutionPlan } from "@domain/types/backend.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import { App } from "./app.tsx";
import type { AppRuntime } from "./app-runtime.ts";
import { PROJECT_STORAGE_KEY, newProjectDocument } from "./app-runtime.ts";
import type { GpuStatus } from "./gpu-status.ts";
import { SESSION_SLOT } from "./session-restore.ts";
import type { SessionArea } from "./session-restore.ts";

/**
 * A RELOAD OF THE PAGE MUST NOT EMPTY THE OPEN PROJECT (§T1872b).
 *
 * The report: with a project open in the desktop app, edits to engine files made the dev
 * server reload the page, and the app came back on an empty new project three times in one
 * day. The work was in the autosave; the app did not reopen it, and for a file nobody had
 * edited yet there was nothing to reopen at all.
 *
 * A RELOAD here is what a reload is to the app: `beforeunload` and `pagehide` fire, the
 * tree is torn down, and a new `<App />` mounts over the SAME `sessionStorage` and the same
 * snapshot store. A COLD START is a new `sessionStorage` over the same snapshot store. The
 * assertions are about the document on screen afterwards, its name and its saved state,
 * and about what a deliberate New leaves behind.
 */

beforeAll(() => {
  installDomStubs();
  installFlowStubs();
});

const NO_GPU: GpuStatus = { kind: "unavailable", reason: "No WebGPU in this environment." };
const LOCAL_PROJECT_ID = "project-session-reload-test";
/** A file from disk brings its own project id, which no boot lookup asks for. */
const FILE_PROJECT_ID = "project-of-the-file";
const FILE_NAME = "evening.loom.json";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(PROJECT_STORAGE_KEY, LOCAL_PROJECT_ID);
  starterPreferenceStore().set(true);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function memorySnapshotStore() {
  const records = new Map<string, SnapshotRecord>();
  const puts: SnapshotRecord[] = [];
  const store: SnapshotStore = {
    async list(projectId: string): Promise<SnapshotMeta[]> {
      return [...records.values()]
        .filter((record) => record.projectId === projectId)
        .map(({ key, revision, savedAt, pinned }) => ({ key, revision, savedAt, pinned }));
    },
    async get(projectId: string, key: string): Promise<SnapshotRecord | undefined> {
      return records.get(`${projectId}/${key}`);
    },
    async put(record: SnapshotRecord): Promise<void> {
      puts.push(record);
      records.set(`${record.projectId}/${record.key}`, record);
    },
    async delete(projectId: string, key: string): Promise<void> {
      records.delete(`${projectId}/${key}`);
    },
  };
  return { store, puts };
}

function fileOnDisk(): string {
  const document: ProjectDocument = {
    ...newProjectDocument(FILE_PROJECT_ID),
    name: "an evening of real work",
    graph: {
      revision: 12,
      nodes: {
        theirNode: { id: "theirNode", type: "solid", definitionVersion: 1, position: { x: 10, y: 20 }, parameters: {} },
      },
      edges: {},
      groups: {},
    },
  };
  return serializeProjectDocument(document);
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const CAPABILITIES: BackendCapabilities = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
};

/** A backend that accepts every plan and draws nothing: enough for a frame loop to run. */
function idleBackend(): LoomBackend {
  return {
    status: {
      initialized: true, disposed: false, halted: false, deviceGeneration: 1,
      temporalResets: 0, resourceBuilds: 0, framesSubmitted: 0, readbacks: 0,
      stale: false, estimatedResourceBytes: 0,
    },
    initialize: () => Promise.resolve(CAPABILITIES),
    compile: (plan: unknown) => Promise.resolve({ id: "f", logical: plan } as CompiledExecutionPlan),
    render() {}, resize() {},
    readOutput: () => Promise.reject(new Error("no GPU")),
    onDiagnostic: () => () => {},
    loop: () => ({ stop() {} }),
    updateUniforms() {}, resetTemporalHistory() {},
    recover: () => Promise.resolve(),
    present: (_canvas: unknown, options: { outputId: string }) => ({
      id: "p", outputId: options.outputId, setOutput() {}, dispose() {},
    }),
    previewHost: () => ({ setPreviewProgram() {}, presentPreviews() {}, dispose() {} }),
    onGpuTimings: () => () => {},
    onCpuTimings: () => () => {},
    compileShader: () => Promise.resolve({ ok: false, validated: false, diagnostics: [] }),
    readBuffer: () => Promise.reject(new Error("no GPU")),
    registerMediaSource: () => () => {},
    setCookPolicy() {},
  } as unknown as LoomBackend;
}

/** Mounts the product's own `<App />` and reports the runtime that replaced the boot one. */
async function mountApp(store: SnapshotStore, sessionArea: SessionArea, gpu: GpuStatus = NO_GPU) {
  let live: AppRuntime | null = null;
  await act(async () => {
    render(
      <App
        storage={createMemoryStorage({ [PROJECT_STORAGE_KEY]: LOCAL_PROJECT_ID })}
        sessionArea={sessionArea}
        gpuProbe={() => Promise.resolve(gpu)}
        createSnapshotStore={() => store}
        onRuntimeChange={(next) => {
          live = next;
        }}
      />,
    );
  });
  await settle();
  return { runtime: () => live as AppRuntime | null };
}

/** What the page does as it goes: the autosave flushes, the pointer is written, the tree dies. */
async function reload(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event("beforeunload"));
    window.dispatchEvent(new Event("pagehide"));
  });
  await settle();
  cleanup();
}

async function openTheFile(runtime: AppRuntime): Promise<void> {
  await act(async () => {
    await runtime.bus.execute("project.open", { text: fileOnDisk(), fileName: FILE_NAME }, runtime.invocation);
  });
  await settle();
}

async function addANode(runtime: AppRuntime): Promise<void> {
  await act(async () => {
    await runtime.bus.execute(
      "graph.applyPatch",
      {
        baseRevision: runtime.bus.store.getRevision(),
        operations: [{ op: "addNode", ref: "$n", type: "noise", position: { x: 200, y: 0 } }],
        label: "an edit nobody saved",
      },
      runtime.invocation,
    );
  });
}

function nodeTypes(runtime: AppRuntime): string[] {
  return Object.values(runtime.bus.store.getGraph().nodes).map((node) => node.type).sort();
}

/** What the transport's play button offers: "Pause" while playing, "Play" while paused. */
function transportButton(): string | null {
  const transport = screen.getByRole("group", { name: "Transport" });
  return within(transport).queryByRole("button", { name: /^(Play|Pause)$/ })?.getAttribute("aria-label") ?? null;
}

function savedState(): string | null {
  return document.querySelector("[data-state='edited'], [data-state='saved']")?.getAttribute("data-state") ?? null;
}

/** The starter the boot opens gives the test a bus to open the file through. */
async function bootAndOpenTheFile(store: SnapshotStore, sessionArea: SessionArea): Promise<AppRuntime> {
  const app = await mountApp(store, sessionArea);
  await waitFor(() => expect(app.runtime()).not.toBeNull());
  const starter = app.runtime()!;
  await openTheFile(starter);
  const opened = app.runtime()!;
  expect(opened.invocation.projectId).toBe(FILE_PROJECT_ID);
  return opened;
}

describe("§T1872b — a reload of the same page session reopens what was open", () => {
  it("brings back the opened file with its unsaved edits, its name and its edited state, and asks nothing", async () => {
    const { store } = memorySnapshotStore();
    const sessionArea = createMemoryStorage();
    const opened = await bootAndOpenTheFile(store, sessionArea);
    await addANode(opened);
    const before = { types: nodeTypes(opened), revision: opened.bus.store.getRevision() };
    expect(before.types).toEqual(["noise", "solid"]);
    await waitFor(() => expect(savedState()).toBe("edited"));

    await reload();
    const app = await mountApp(store, sessionArea);

    await waitFor(() => expect(app.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    const back = app.runtime()!;
    // The edit is the claim: the file's own bytes hold one node, the session held two.
    expect(nodeTypes(back)).toEqual(before.types);
    expect(back.bus.store.getRevision()).toBe(before.revision);
    expect(back.project.name).toBe("an evening of real work");
    expect(await screen.findByText(FILE_NAME)).toBeDefined();
    // Unsaved before the reload is unsaved after it: the next Open or New must still ask.
    await waitFor(() => expect(savedState()).toBe("edited"));
    // The snapshot it was read from is what is open, so there is nothing to offer.
    await settle();
    expect(screen.queryByText(/is newer than what is open/i)).toBeNull();
  });

  it("brings back a file that was opened and never edited, as saved", async () => {
    const { store } = memorySnapshotStore();
    const sessionArea = createMemoryStorage();
    const opened = await bootAndOpenTheFile(store, sessionArea);
    const revision = opened.bus.store.getRevision();

    await reload();
    const app = await mountApp(store, sessionArea);

    // No edit means no autosave (§T1123): these bytes exist only because the open left them.
    await waitFor(() => expect(app.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    const back = app.runtime()!;
    expect(nodeTypes(back)).toEqual(["solid"]);
    expect(back.bus.store.getRevision()).toBe(revision);
    expect(await screen.findByText(FILE_NAME)).toBeDefined();
    expect(savedState()).toBe("saved");
  });

  it("survives a second reload: the reopened document is this session's open document", async () => {
    const { store } = memorySnapshotStore();
    const sessionArea = createMemoryStorage();
    await addANode(await bootAndOpenTheFile(store, sessionArea));

    await reload();
    const first = await mountApp(store, sessionArea);
    await waitFor(() => expect(first.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    await waitFor(() => expect(savedState()).toBe("edited"));

    await reload();
    const second = await mountApp(store, sessionArea);
    await waitFor(() => expect(second.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    expect(nodeTypes(second.runtime()!)).toEqual(["noise", "solid"]);
    await waitFor(() => expect(savedState()).toBe("edited"));
  });

  it("does not undo a deliberate New: the reload stays on the empty project", async () => {
    const { store, puts } = memorySnapshotStore();
    const sessionArea = createMemoryStorage();
    const boot = await mountApp(store, sessionArea);
    await waitFor(() => expect(boot.runtime()).not.toBeNull());
    const starter = boot.runtime()!;
    // Work in the very slot the new project will use (the browser's own project id), and
    // on disk in the autosave before New is asked for.
    await addANode(starter);
    await act(async () => {
      window.dispatchEvent(new Event("beforeunload"));
    });
    await settle();
    expect(puts.at(-1)?.projectId).toBe(LOCAL_PROJECT_ID);
    await waitFor(() => expect(savedState()).toBe("edited"));
    // Discard: the question §V166 asks is not this test's subject.
    let created: Promise<unknown> = Promise.resolve();
    await act(async () => {
      created = starter.bus.execute("project.new", {}, starter.invocation);
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await created;
    });
    await settle();
    const empty = boot.runtime()!;
    expect(nodeTypes(empty)).toEqual([]);

    await reload();
    const app = await mountApp(store, sessionArea);
    await settle();

    // Nothing replaced the boot's empty project. The discarded work is older than the New,
    // so it is an OFFER, exactly as on any boot that finds an autosave, never reopened.
    expect(app.runtime()).toBeNull();
    expect(await screen.findByText(/is newer than what is open/i)).toBeDefined();
  });

  it("comes back paused when it was paused, and playing when it was playing", async () => {
    const ready = (): GpuStatus => ({ kind: "ready", capabilities: CAPABILITIES, baseline: true, backend: idleBackend() });
    const { store } = memorySnapshotStore();
    const sessionArea = createMemoryStorage();
    const boot = await mountApp(store, sessionArea, ready());
    await waitFor(() => expect(boot.runtime()).not.toBeNull());
    await openTheFile(boot.runtime()!);
    // A loop starts playing; that is the default a reload would otherwise fall back to.
    await waitFor(() => expect(transportButton()).toBe("Pause"));

    await reload();
    const playing = await mountApp(store, sessionArea, ready());
    await waitFor(() => expect(playing.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    await waitFor(() => expect(transportButton()).toBe("Pause"));

    const live = playing.runtime()!;
    await act(async () => {
      await live.bus.execute("transport.pause", {}, live.invocation);
    });
    await waitFor(() => expect(transportButton()).toBe("Play"));

    await reload();
    const paused = await mountApp(store, sessionArea, ready());
    await waitFor(() => expect(paused.runtime()?.invocation.projectId).toBe(FILE_PROJECT_ID));
    await settle();
    await waitFor(() => expect(transportButton()).toBe("Play"));
  });

  it("leaves a cold start as it was: a new session does not reopen another session's file", async () => {
    const { store } = memorySnapshotStore();
    await addANode(await bootAndOpenTheFile(store, createMemoryStorage()));
    await reload();

    const app = await mountApp(store, createMemoryStorage());
    await settle();

    expect(app.runtime()?.invocation.projectId ?? LOCAL_PROJECT_ID).not.toBe(FILE_PROJECT_ID);
    expect(screen.queryByText(FILE_NAME)).toBeNull();
  });

  it("writes no bytes for a document the boot itself chose (§T1123: a starter is nobody's work)", async () => {
    const { store, puts } = memorySnapshotStore();
    const app = await mountApp(store, createMemoryStorage());
    await waitFor(() => expect(app.runtime()).not.toBeNull());
    await settle();

    expect(puts).toEqual([]);
  });

  it("keeps the at-open bytes out of every project's autosave slot", async () => {
    const { store, puts } = memorySnapshotStore();
    await bootAndOpenTheFile(store, createMemoryStorage());
    await settle();

    expect(puts.map((record) => record.projectId)).toEqual([SESSION_SLOT]);
  });
});
