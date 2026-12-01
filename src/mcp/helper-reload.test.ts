import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { HELPER_NO_AUTO_RELOAD_FLAG } from "@devices/helper.ts";

/**
 * T1904b — AN ENGINE CHANGE REACHES AN AGENT WITH NOBODY RECONNECTING ANYTHING.
 *
 * The owner: *"if I have to constantly be here and restart manually the MCP server, that's
 * gonna be hella annoying … it can't be on every code change."* The literal bug was a port
 * merged onto Point Kernel that `get_node_definition` did not show until a person
 * reconnected the MCP server, because the helper was one process holding the catalogue it
 * imported at start.
 *
 * So this is that, through the real entry point as a real process, on ONE stdio connection
 * that is never closed: a node definition answers one thing, its source changes on disk,
 * and the same connection answers the other. What "source" is here: a module in a temp
 * directory that the engine registers after the shipped catalogue and the helper watches
 * with `src/` (`LOOM_TEST_ENGINE_DEFINITIONS`), because a test may not edit `src/`. It is
 * loaded, watched and replaced by the same code as every file under `src/`.
 *
 * Every helper binds a port the OS just handed out and writes its handoff to a temp
 * directory (`LOOM_TEST_*`), so no helper anybody is using can be met.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A definition module: the shipped Constant under another type, with this description and these inputs. */
function definitionSource(description: string, inputs: readonly string[]): string {
  const values = pathToFileURL(join(ROOT, "src/nodes/definitions/values.ts")).href;
  return [
    `import { constantNode } from ${JSON.stringify(values)};`,
    `const port = constantNode.outputs[0];`,
    `export default [{`,
    `  ...constantNode,`,
    `  type: "reloadProbe",`,
    `  title: "Reload Probe",`,
    `  description: ${JSON.stringify(description)},`,
    `  inputs: ${JSON.stringify(inputs)}.map((id) => ({ ...port, id, label: id, optional: true })),`,
    `}];`,
    ``,
  ].join("\n");
}

interface ToolResult {
  readonly status: string;
  readonly data: Record<string, unknown> | null;
  readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly message: string }>;
  readonly revision: number | null;
  /** T1904b: what the helper did to its engine before this answer. */
  readonly helper?: Record<string, unknown>;
}

interface Helper {
  readonly child: ChildProcess;
  /** The module the engine registers; rewrite it to change the engine's source. */
  readonly definitions: string;
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  call(name: string, input?: Record<string, unknown>): Promise<ToolResult>;
  notifications(): readonly string[];
  stderr(): string;
}

const started: ChildProcess[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => {
        done(typeof address === "object" && address !== null ? address.port : 0);
      });
    });
  });
}

async function startHelper(flags: readonly string[], firstSource: string): Promise<Helper> {
  const directory = mkdtempSync(join(tmpdir(), "loom-reload-"));
  directories.push(directory);
  const definitions = join(directory, "definitions.ts");
  writeFileSync(definitions, firstSource);
  const child = spawn(process.execPath, ["--import", "./src/tooling/alias-hooks.ts", "./src/mcp/serve.ts", ...flags], {
    cwd: ROOT,
    env: {
      ...process.env,
      LOOM_TEST_BRIDGE_PORT: String(await freePort()),
      LOOM_TEST_HANDOFF_DIR: directory,
      LOOM_TEST_ENGINE_DEFINITIONS: definitions,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  started.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const answers = new Map<number, (message: Record<string, unknown>) => void>();
  const notifications: string[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;
    if (typeof message["id"] === "number") answers.get(message["id"])?.(message);
    else if (typeof message["method"] === "string") notifications.push(message["method"]);
  });
  let nextId = 1;
  const request: Helper["request"] = (method, params) =>
    new Promise((done, fail) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        fail(new Error(`no answer to ${method} within 60 s:\n${stderr}`));
      }, 60_000);
      answers.set(id, (message) => {
        clearTimeout(timer);
        if (message["error"] !== undefined) fail(new Error(`${method}: ${JSON.stringify(message["error"])}`));
        else done(message["result"] as Record<string, unknown>);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    });
  const call: Helper["call"] = async (name, input = {}) => {
    const result = await request("tools/call", { name, arguments: input });
    const content = result["content"] as ReadonlyArray<{ type: string; text?: string }>;
    return JSON.parse(content.findLast((block) => block.type === "text")?.text ?? "null") as ToolResult;
  };
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "gate", version: "0" } });
  return { child, definitions, request, call, notifications: () => notifications, stderr: () => stderr };
}

/** What `get_node_definition` says about the probe: its description and its input ids. */
async function probe(helper: Helper): Promise<{ description: unknown; inputs: unknown; result: ToolResult }> {
  const result = await helper.call("get_node_definition", { type: "reloadProbe" });
  const inputs = (result.data?.["inputs"] as ReadonlyArray<{ id: string }> | undefined)?.map((port) => port.id);
  return { description: result.data?.["description"], inputs, result };
}

/** Node ids and types of the open document, sorted. */
async function graphOf(helper: Helper): Promise<{ nodes: string[]; revision: number | null }> {
  const result = await helper.call("get_graph", {});
  const nodes = (result.data?.["nodes"] as ReadonlyArray<{ id: string; type: string }>).map((node) => `${node.type}:${node.id}`).sort();
  return { nodes, revision: result.revision };
}

/** Real processes that each import the engine: vitest's 5 s default would cut them short. */
const PROCESS_TEST_MS = 180_000;

describe("T1904b — the helper reloads its engine from source, on the connection it has", () => {
  it(
    "a definition changed on disk is the one the SAME connection answers with, the open document survives, and a source that does not parse keeps the old engine and is named",
    async () => {
      const helper = await startHelper([], definitionSource("BEFORE the change", []));
      const listed = (await helper.request("tools/list"))["tools"] as ReadonlyArray<{ name: string }>;
      expect(listed.map((tool) => tool.name)).toContain("reload_helper");

      const before = await probe(helper);
      expect(before.description).toBe("BEFORE the change");
      expect(before.inputs).toEqual([]);
      // The first start is not a reload, and is not reported as one.
      expect(before.result.helper).toBeUndefined();

      // A document only this process holds: two nodes, at a revision.
      expect((await helper.call("add_node", { type: "constant", label: "constant_kept" })).status).toBe("ok");
      expect((await helper.call("add_node", { type: "reloadProbe" })).status).toBe("ok");
      const document = await graphOf(helper);
      expect(document.nodes).toHaveLength(2);
      expect(document.revision).toBeGreaterThan(0);

      // THE BUG: the source gains a port (Point Kernel's `lookup`) and a new description.
      writeFileSync(helper.definitions, definitionSource("AFTER the change", ["lookup"]));
      const after = await probe(helper);
      expect(after.description).toBe("AFTER the change");
      expect(after.inputs).toEqual(["lookup"]);
      // The result that waited for the reload says so.
      expect(after.result.helper).toMatchObject({
        reloaded: true,
        reason: "sourceChanged",
        document: { kept: true, revision: document.revision },
        error: null,
      });
      expect(typeof after.result.helper?.["ms"]).toBe("number");
      // Same nodes, same ids, same revision, in an engine that was not running a moment ago.
      expect(await graphOf(helper)).toEqual(document);
      // And it is a working document, not a picture of one: the next edit is the next revision.
      const edit = await helper.call("add_node", { type: "constant" });
      expect(edit.status).toBe("ok");
      expect(edit.helper).toBeUndefined();
      const grown = await graphOf(helper);
      expect(grown.nodes).toHaveLength(3);
      expect(grown.revision).toBeGreaterThan(document.revision ?? 0);

      // A half-finished edit: the file does not parse.
      writeFileSync(helper.definitions, `${definitionSource("NEVER served", [])}\nexport const broken = ;\n`);
      const broken = await probe(helper);
      expect(broken.description).toBe("AFTER the change");
      const named = broken.result.diagnostics.find((diagnostic) => diagnostic.code === "helper.reload.bootFailed");
      expect(named?.message).toContain("definitions.ts");
      expect(named?.message).toMatch(/SyntaxError|Unexpected token|Expression expected/);
      expect(broken.result.helper).toMatchObject({ reloaded: false });
      expect(await helper.call("get_graph", {}).then((result) => result.revision)).toBe(grown.revision);

      // Repaired: the next call loads it, with no call in between needed to clear the error.
      writeFileSync(helper.definitions, definitionSource("REPAIRED", ["lookup", "second"]));
      const repaired = await probe(helper);
      expect(repaired.description).toBe("REPAIRED");
      expect(repaired.inputs).toEqual(["lookup", "second"]);
      expect(repaired.result.diagnostics.some((diagnostic) => diagnostic.code === "helper.reload.bootFailed")).toBe(false);
      expect((await graphOf(helper)).nodes).toEqual(grown.nodes);

      // The helper never exited: one process, one connection, throughout.
      expect(helper.child.exitCode).toBeNull();
    },
    PROCESS_TEST_MS,
  );

  it(
    `${HELPER_NO_AUTO_RELOAD_FLAG} keeps the engine on the code it started with until reload_helper is called, which then loads the source and keeps the document`,
    async () => {
      const helper = await startHelper([HELPER_NO_AUTO_RELOAD_FLAG], definitionSource("BEFORE the change", []));
      expect((await probe(helper)).description).toBe("BEFORE the change");
      expect((await helper.call("add_node", { type: "constant", label: "constant_kept" })).status).toBe("ok");
      const document = await graphOf(helper);

      writeFileSync(helper.definitions, definitionSource("AFTER the change", ["lookup"]));
      // Longer than the quiet time an automatic reload waits for, so this is the flag and not the debounce.
      await new Promise((done) => setTimeout(done, 600));
      const held = await probe(helper);
      expect(held.description).toBe("BEFORE the change");
      expect(held.result.helper).toBeUndefined();

      const reload = await helper.call("reload_helper");
      expect(reload.status).toBe("ok");
      expect(reload.data).toMatchObject({
        reloaded: true,
        reason: "requested",
        document: { kept: true, revision: document.revision },
        toolsAdded: [],
        toolsRemoved: [],
        reconnect: null,
      });
      const after = await probe(helper);
      expect(after.description).toBe("AFTER the change");
      expect(after.inputs).toEqual(["lookup"]);
      expect(await graphOf(helper)).toEqual(document);
    },
    PROCESS_TEST_MS,
  );
});
