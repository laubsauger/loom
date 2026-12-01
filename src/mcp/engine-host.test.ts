import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createEngineHost, readSourceState, type EngineLink, type EngineToHost, type HostToEngine } from "./engine-host.ts";
import { createHelperFront } from "./helper-front.ts";
import type { McpToolListing } from "./server.ts";

/**
 * T1904b — WHAT THE CLIENT IS TOLD WHEN THE ENGINE BEHIND THE HELPER IS REPLACED.
 *
 * `helper-reload.test.ts` runs the real processes and proves the central thing: a changed
 * definition is answered on the same connection and the document survives. What a real
 * engine cannot cheaply be made to do is CHANGE ITS TOOL LIST, die mid-call, or be written
 * to while it is being read. Those are here: the real front (`createHelperFront`, with the
 * real MCP connection) around the real `createEngineHost`, reading a real directory for its
 * source, with only the engine PROCESS scripted. Every assertion is on a message the MCP
 * client receives.
 */

interface Build {
  readonly name: string;
  readonly tools: readonly string[];
  /** Input schema per tool; a tool not named gets `{ type: "object" }`. */
  readonly schemas?: Readonly<Record<string, Record<string, unknown>>>;
  /** Set: this build does not start, and says this. */
  readonly bootError?: string;
  /** Set: a call to this tool throws this, as a tool handler would. */
  readonly throws?: Readonly<Record<string, string>>;
  /** Set: this engine cannot write its document out, and says this. */
  readonly snapshotError?: string;
}

interface Scripted {
  readonly build: Build;
  /** The document this engine was handed when it started, or null. */
  restoredText: string | null;
  killed: boolean;
  /** Ends the process as a crash would. */
  crash(why: string): void;
  /** Tool calls this engine has not answered yet, when `hold` is set. */
  hold: boolean;
}

const listing = (name: string): McpToolListing => ({
  name,
  title: name,
  description: `the ${name} tool`,
  available: true,
  missing: { commands: [], queries: [], ports: [] },
});

function scriptedEngines(builds: readonly Build[]): { launch: () => EngineLink; launched: Scripted[] } {
  const launched: Scripted[] = [];
  const launch = (): EngineLink => {
    const build = builds[Math.min(launched.length, builds.length - 1)];
    if (build === undefined) throw new Error("no build scripted");
    let onMessage: (message: EngineToHost) => void = () => undefined;
    let onExit: (why: string) => void = () => undefined;
    let revision = 0;
    const scripted: Scripted = {
      build,
      restoredText: null,
      killed: false,
      hold: false,
      crash: (why) => {
        onExit(why);
      },
    };
    launched.push(scripted);
    const handle = (message: HostToEngine): void => {
      if (scripted.killed) return;
      switch (message.type) {
        case "boot":
          if (build.bootError !== undefined) {
            onMessage({ type: "bootFailed", error: build.bootError });
            return;
          }
          scripted.restoredText = message.restore?.text ?? null;
          revision = message.restore?.savedRevision ?? 0;
          onMessage({
            type: "ready",
            tools: build.tools.map(listing),
            schemas: Object.fromEntries(build.tools.map((tool) => [tool, build.schemas?.[tool] ?? { type: "object" }])),
            authoringNotes: `notes of ${build.name}`,
            revision,
          });
          return;
        case "call": {
          if (scripted.hold) return;
          const thrown = build.throws?.[message.name];
          if (thrown !== undefined) {
            onMessage({ type: "failed", id: message.id, message: thrown });
            return;
          }
          revision += 1;
          onMessage({
            type: "result",
            id: message.id,
            result: { tool: message.name, status: "ok", data: { answeredBy: build.name }, diagnostics: [], revision },
          });
          return;
        }
        case "snapshot":
          if (build.snapshotError !== undefined) {
            onMessage({ type: "failed", id: message.id, message: build.snapshotError });
            return;
          }
          onMessage({
            type: "snapshotResult",
            id: message.id,
            snapshot: { text: `document of ${build.name} at revision ${revision}`, frameIndex: 0, savedRevision: revision },
          });
          return;
      }
    };
    return {
      send: (message) => {
        queueMicrotask(() => {
          handle(message);
        });
      },
      onMessage: (listener) => {
        onMessage = listener;
      },
      onExit: (listener) => {
        onExit = listener;
      },
      kill: () => {
        scripted.killed = true;
      },
    };
  };
  return { launch, launched };
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

interface Wire {
  readonly sent: Array<Record<string, unknown>>;
  readonly launched: Scripted[];
  /** Changes the engine's source on disk. */
  edit(): void;
  /** The one source file, for a test that sets its modification time. */
  readonly sourceFile: string;
  request(method: string, params?: Record<string, unknown>): Promise<{ result?: Record<string, unknown>; error?: { message: string } }>;
  call(name: string): Promise<Record<string, unknown>>;
  listed(): Promise<Array<{ name: string; inputSchema: unknown }>>;
  listChanges(): number;
}

function wire(builds: readonly Build[], host: { autoReload?: boolean; quietMs?: number; quietWaitMs?: number; now?: () => number } = {}): Wire {
  const directory = mkdtempSync(join(tmpdir(), "loom-engine-host-"));
  directories.push(directory);
  const sourceFile = join(directory, "engine.ts");
  let edits = 0;
  writeFileSync(sourceFile, "// build 0\n");
  const engines = scriptedEngines(builds);
  const sent: Array<Record<string, unknown>> = [];
  const front = createHelperFront({ send: (message) => sent.push(message) }, (events) =>
    createEngineHost(
      {
        grants: { grantExport: false, grantPreview: false, grantLiveSources: false },
        autoReload: host.autoReload ?? true,
        roots: [directory],
        base: directory,
        // No debounce unless a test is about it: an edit is loadable the moment it is written.
        quietMs: host.quietMs ?? 0,
        ...(host.quietWaitMs === undefined ? {} : { quietWaitMs: host.quietWaitMs }),
        ...(host.now === undefined ? {} : { now: host.now }),
        launch: engines.launch,
        commit: () => Promise.resolve(`commit${engines.launched.length}`),
      },
      events,
    ),
  );
  let nextId = 1;
  const request: Wire["request"] = async (method, params) => {
    const id = nextId++;
    await front.receive({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return sent.findLast((message) => message["id"] === id) as { result?: Record<string, unknown>; error?: { message: string } };
  };
  return {
    sent,
    launched: engines.launched,
    sourceFile,
    edit: () => {
      edits += 1;
      writeFileSync(sourceFile, `// build ${edits}\n`);
      // A time of its own, whatever the file system's resolution.
      const stamp = new Date(Date.now() + edits * 1000);
      utimesSync(sourceFile, stamp, stamp);
    },
    request,
    call: async (name) => {
      const answer = await request("tools/call", { name, arguments: {} });
      const content = answer.result?.["content"] as ReadonlyArray<{ text: string }>;
      return JSON.parse(content[0]?.text ?? "null") as Record<string, unknown>;
    },
    listed: async () => (await request("tools/list")).result?.["tools"] as Array<{ name: string; inputSchema: unknown }>,
    listChanges: () => sent.filter((message) => message["method"] === "notifications/tools/list_changed").length,
  };
}

describe("T1904b — a replaced engine's tool list reaches the client", () => {
  it("a tool the client was never shown is answered by the engine that has it, the client is sent list_changed, and the result names what was added, removed and changed", async () => {
    const helper = wire([
      { name: "first", tools: ["alpha", "beta"], schemas: { alpha: { type: "object", properties: { old: { type: "number" } } } } },
      { name: "second", tools: ["alpha", "gamma"], schemas: { alpha: { type: "object", properties: { fresh: { type: "string" } } } } },
    ]);
    expect((await helper.listed()).map((tool) => tool.name)).toEqual(["reload_helper", "alpha", "beta"]);
    const announcedBefore = helper.listChanges();

    // The source gains `gamma`. The client still holds the old list and calls it by name.
    helper.edit();
    const result = await helper.call("gamma");
    expect(result["data"]).toEqual({ answeredBy: "second" });
    expect(result["helper"]).toMatchObject({
      reloaded: true,
      reason: "sourceChanged",
      from: "commit0",
      to: "commit1",
      toolsAdded: ["gamma"],
      toolsRemoved: ["beta"],
      toolsChanged: ["alpha"],
      document: { kept: true },
    });
    // What a person is asked to do is about those tools, and nothing else.
    expect(String((result["helper"] as Record<string, unknown>)["reconnect"])).toContain("added: gamma; removed: beta");
    expect(helper.listChanges()).toBe(announcedBefore + 1);

    // A client that does refresh reads the new list, with the NEW engine's schema for a tool that kept its name.
    const listed = await helper.listed();
    expect(listed.map((tool) => tool.name)).toEqual(["reload_helper", "alpha", "gamma"]);
    expect(listed.find((tool) => tool.name === "alpha")?.inputSchema).toEqual({ type: "object", properties: { fresh: { type: "string" } } });
    // The document went across: what the first engine held is what the second was started with.
    expect(helper.launched[1]?.restoredText).toBe("document of first at revision 0");
    expect(helper.launched[0]?.killed).toBe(true);
    // Said once: the next result carries no reload.
    expect((await helper.call("alpha"))["helper"]).toBeUndefined();
  });

  it("a description or schema that moved under unchanged names is still announced, and an unchanged engine announces nothing and asks for no reconnect", async () => {
    const helper = wire([
      { name: "first", tools: ["alpha"] },
      { name: "same", tools: ["alpha"] },
      { name: "moved", tools: ["alpha"], schemas: { alpha: { type: "object", required: ["x"] } } },
    ]);
    await helper.listed();
    const announced = helper.listChanges();

    helper.edit();
    const same = (await helper.call("alpha"))["helper"] as Record<string, unknown>;
    expect(same).toMatchObject({ reloaded: true, toolsAdded: [], toolsRemoved: [], toolsChanged: [], reconnect: null });
    expect(helper.listChanges()).toBe(announced);

    helper.edit();
    const moved = (await helper.call("alpha"))["helper"] as Record<string, unknown>;
    expect(moved).toMatchObject({ toolsChanged: ["alpha"], reconnect: null });
    expect(helper.listChanges()).toBe(announced + 1);
  });

  it("tools/list itself replaces a stale engine, so a client that only lists reads the source as it is", async () => {
    const helper = wire([
      { name: "first", tools: ["alpha"] },
      { name: "second", tools: ["alpha", "gamma"] },
    ]);
    expect((await helper.listed()).map((tool) => tool.name)).toEqual(["reload_helper", "alpha"]);
    helper.edit();
    expect((await helper.listed()).map((tool) => tool.name)).toEqual(["reload_helper", "alpha", "gamma"]);
  });
});

describe("T1904b — a source that does not start an engine", () => {
  it("is tried once, named on every answer the old engine gives, and tried again only when the source moves", async () => {
    const helper = wire([
      { name: "good", tools: ["alpha"] },
      { name: "broken", tools: [], bootError: "SyntaxError: Unexpected token in src/nodes/definitions/blur.ts:12" },
      { name: "repaired", tools: ["alpha"] },
    ]);
    expect((await helper.call("alpha"))["data"]).toEqual({ answeredBy: "good" });

    helper.edit();
    for (let asked = 0; asked < 3; asked += 1) {
      const answer = await helper.call("alpha");
      // The engine from before the edit answers, and says it is that.
      expect(answer["data"]).toEqual({ answeredBy: "good" });
      expect(answer["helper"]).toMatchObject({ reloaded: false, serving: "commit0" });
      const diagnostics = answer["diagnostics"] as ReadonlyArray<{ code: string; message: string }>;
      expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["helper.reload.bootFailed"]);
      expect(diagnostics[0]?.message).toContain("src/nodes/definitions/blur.ts:12");
    }
    // Three calls, one attempt: the same broken source is not started again and again.
    expect(helper.launched.map((engine) => engine.build.name)).toEqual(["good", "broken"]);
    expect(helper.launched[0]?.killed).toBe(false);

    helper.edit();
    const repaired = await helper.call("alpha");
    expect(repaired["data"]).toEqual({ answeredBy: "repaired" });
    expect(repaired["diagnostics"]).toEqual([]);
    expect(repaired["helper"]).toMatchObject({ reloaded: true, document: { kept: true } });
    // The document the good engine still held is the one the repaired engine opened.
    expect(helper.launched[2]?.restoredText).toBe("document of good at revision 4");
  });

  it("at the helper's start leaves no engine, says why on a call, and starts one when the source is repaired", async () => {
    const helper = wire([
      { name: "broken", tools: [], bootError: "SyntaxError: Unexpected identifier" },
      { name: "repaired", tools: ["alpha"] },
    ]);
    // The connection still answers: the front never held the engine.
    expect((await helper.listed()).map((tool) => tool.name)).toEqual(["reload_helper"]);
    const refused = await helper.call("alpha");
    expect(refused["status"]).toBe("error");
    expect((refused["diagnostics"] as ReadonlyArray<{ code: string; message: string }>)[0]).toMatchObject({ code: "helper.engine.unavailable" });
    expect(JSON.stringify(refused["diagnostics"])).toContain("SyntaxError: Unexpected identifier");

    helper.edit();
    expect((await helper.call("alpha"))["data"]).toEqual({ answeredBy: "repaired" });
  });

  it("an engine that cannot hand its document over is not replaced: the document is worth more than the new code", async () => {
    const helper = wire([
      { name: "holding", tools: ["alpha"], snapshotError: "the project could not be serialized" },
      { name: "never started", tools: ["alpha"] },
    ]);
    await helper.call("alpha");
    helper.edit();
    const answer = await helper.call("alpha");
    expect(answer["data"]).toEqual({ answeredBy: "holding" });
    expect(JSON.stringify(answer["diagnostics"])).toContain("could not hand over its open document (the project could not be serialized)");
    // Nothing was started, and nothing was ended.
    expect(helper.launched).toHaveLength(1);
    expect(helper.launched[0]?.killed).toBe(false);
  });

  it("reload_helper returns the error as its result and leaves the serving engine alone", async () => {
    const helper = wire([
      { name: "good", tools: ["alpha"] },
      { name: "broken", tools: [], bootError: "TypeError: registry is not iterable" },
    ]);
    await helper.call("alpha");
    const reload = await helper.call("reload_helper");
    expect(reload["status"]).toBe("error");
    expect(reload["data"]).toMatchObject({ reloaded: false, reason: "requested", error: "TypeError: registry is not iterable" });
    expect((await helper.call("alpha"))["data"]).toEqual({ answeredBy: "good" });
  });
});

describe("T1904b — when the source is loaded", () => {
  it("a file still being written is not loaded: the call waits until the source has been quiet, then is answered by the new engine", async () => {
    let clock = 0;
    const helper = wire(
      [
        { name: "first", tools: ["alpha"] },
        { name: "second", tools: ["alpha"] },
      ],
      { quietMs: 300, now: () => clock },
    );
    const written = new Date(2_000_000_000_000);
    utimesSync(helper.sourceFile, written, written);
    clock = written.getTime() + 60_000;
    // The first engine was started from the source before that write; this call replaces it.
    expect((await helper.call("alpha"))["data"]).toEqual({ answeredBy: "second" });
    expect(helper.launched).toHaveLength(2);

    // Written 10 ms ago: an editor may be half-way through the file.
    const again = new Date(clock + 5_000);
    utimesSync(helper.sourceFile, again, again);
    clock = again.getTime() + 10;
    const waiting = helper.call("alpha");
    await new Promise((done) => setTimeout(done, 120));
    expect(helper.launched).toHaveLength(2);
    // Quiet for long enough now.
    clock = again.getTime() + 400;
    expect((await waiting)["helper"]).toMatchObject({ reloaded: true, reason: "sourceChanged" });
    expect(helper.launched).toHaveLength(3);
  });

  it("a source that never goes quiet does not hold a call for ever: the engine that is there answers", async () => {
    let clock = 0;
    const helper = wire([{ name: "first", tools: ["alpha"] }], { quietMs: 300, quietWaitMs: 1_000, now: () => clock });
    clock = Date.now() + 3_600_000;
    await helper.call("alpha");
    const launchedBefore = helper.launched.length;
    const touch = (): void => {
      const stamp = new Date(clock - 10);
      utimesSync(helper.sourceFile, stamp, stamp);
    };
    touch();
    const waiting = helper.call("alpha");
    await new Promise((done) => setTimeout(done, 50));
    // Still being written a long time later.
    clock += 5_000;
    touch();
    const answer = await waiting;
    expect(answer["status"]).toBe("ok");
    expect(answer["helper"]).toBeUndefined();
    expect(helper.launched).toHaveLength(launchedBefore);
  });

  it("with automatic reload off, a changed source is served by the old engine until reload_helper, which reports the reload it did", async () => {
    const helper = wire(
      [
        { name: "first", tools: ["alpha"] },
        { name: "second", tools: ["alpha", "gamma"] },
      ],
      { autoReload: false },
    );
    await helper.call("alpha");
    helper.edit();
    const held = await helper.call("alpha");
    expect(held["data"]).toEqual({ answeredBy: "first" });
    expect(held["helper"]).toBeUndefined();
    expect((await helper.listed()).map((tool) => tool.name)).toEqual(["reload_helper", "alpha"]);

    const reload = await helper.call("reload_helper");
    expect(reload["status"]).toBe("ok");
    expect(reload["data"]).toMatchObject({ reloaded: true, reason: "requested", toolsAdded: ["gamma"], document: { kept: true, revision: 2 } });
    expect((await helper.call("gamma"))["data"]).toEqual({ answeredBy: "second" });
  });

  it("a change to the helper's own front is named in the result, because no reload replaces the process that holds the connection", async () => {
    const helper = wire([{ name: "first", tools: ["alpha"] }]);
    await helper.call("alpha");
    const folder = join(dirname(helper.sourceFile), "src", "mcp");
    mkdirSync(folder, { recursive: true });
    const later = new Date(Date.now() + 60_000);
    for (const name of ["bridge-host.ts", "headless-server.ts"]) {
      writeFileSync(join(folder, name), "export {};\n");
      utimesSync(join(folder, name), later, later);
    }
    const report = (await helper.call("alpha"))["helper"] as Record<string, unknown>;
    expect(report["reloaded"]).toBe(true);
    // The bridge is the front's and is named; the engine's own module was just replaced and is not.
    expect(String(report["reconnect"])).toContain("src/mcp/bridge-host.ts");
    expect(String(report["reconnect"])).toContain("reconnect the MCP server");
    expect(String(report["reconnect"])).not.toContain("headless-server.ts");
  });

  it("a test file under the source is not source: writing one replaces nothing", () => {
    const directory = mkdtempSync(join(tmpdir(), "loom-engine-host-"));
    directories.push(directory);
    writeFileSync(join(directory, "blur.ts"), "export {};\n");
    const before = readSourceState([directory], directory, 0);
    writeFileSync(join(directory, "blur.test.ts"), "export {};\n");
    expect(readSourceState([directory], directory, 0).key).toBe(before.key);
    // A source file added or removed is a change even when no file is newer.
    writeFileSync(join(directory, "glow.ts"), "export {};\n");
    const old = new Date(1_000_000_000_000);
    utimesSync(join(directory, "glow.ts"), old, old);
    expect(readSourceState([directory], directory, 0).key).not.toBe(before.key);
  });
});

describe("T1904b — an engine process that ends by itself", () => {
  it("answers the call in flight by name, and the next call starts another engine and says the document is gone", async () => {
    const helper = wire([
      { name: "first", tools: ["alpha"] },
      { name: "second", tools: ["alpha"] },
    ]);
    await helper.call("alpha");
    const first = helper.launched[0];
    if (first === undefined) throw new Error("no engine was started");
    first.hold = true;
    const inFlight = helper.call("alpha");
    await new Promise((done) => setTimeout(done, 10));
    first.crash("signal SIGSEGV");
    const ended = await inFlight;
    expect(ended["status"]).toBe("error");
    expect((ended["diagnostics"] as ReadonlyArray<{ code: string; message: string }>)[0]).toMatchObject({ code: "helper.engine.ended" });
    expect(JSON.stringify(ended["diagnostics"])).toContain("SIGSEGV");

    const next = await helper.call("alpha");
    expect(next["data"]).toEqual({ answeredBy: "second" });
    expect(next["helper"]).toMatchObject({ reloaded: true, reason: "engineEnded", document: { kept: false } });
    expect(helper.launched[1]?.restoredText).toBeNull();
    // The client was told on its notification channel too, in words.
    const said = helper.sent
      .filter((message) => message["method"] === "notifications/loom/diagnostics")
      .map((message) => JSON.stringify(message["params"]));
    expect(said.some((text) => text.includes("GONE"))).toBe(true);
  });

  it("what a tool handler throws is still a JSON-RPC error, as it was in one process", async () => {
    const helper = wire([{ name: "first", tools: ["alpha"], throws: { alpha: "handler exploded" } }]);
    const answer = await helper.request("tools/call", { name: "alpha", arguments: {} });
    expect(answer.error?.message).toBe("handler exploded");
  });
});
