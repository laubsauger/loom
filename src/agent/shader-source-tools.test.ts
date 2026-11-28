import { beforeEach, describe, expect, it } from "vitest";

import { createDomainBus } from "@domain/commands/index.ts";
import { createGraphStore, type GraphStore } from "@domain/graph/store.ts";
import { createSequentialIdFactory } from "@domain/graph/ids.ts";
import { textIdentity } from "@domain/graph/text-edits.ts";
import type { Actor } from "@domain/types/commands.ts";
import { createTestRegistry } from "@nodes/registry/test-nodes.ts";

import { createAgentToolSurface, type AgentToolSurface } from "./surface.ts";
import type { ShaderSourceToolData } from "./tools/mutate.ts";
import type { ShaderSourceView } from "./tools/read.ts";
import type { ShaderCheckData } from "./types.ts";

/**
 * T1860b — A SHADER IS EDITED AND READ BY ITS PARTS.
 *
 * The point of both tools is what does NOT cross the wire: an edit names the run it
 * replaces and the result names the text by length and hash, so changing one line of a
 * 14 KB shader costs the line. What is asserted is what a consumer reads back: the text
 * the node holds after the edit, that a refused list changed nothing, that undo restores
 * the text exactly, and that the compile verdict in the result is the port's answer for
 * the revision the edit produced.
 */

const agent: Actor = { kind: "agent", id: "claude" };

/** Big enough that sending it whole is visibly not what the edit did. */
const LONG_SOURCE = [
  "struct Params { gain: f32 }",
  ...Array.from({ length: 400 }, (_, index) => `fn helper${index}(x: f32) -> f32 { return x * ${index}.0; }`),
  "fn fs(uv: vec2f) -> vec4f {",
  "  let level = 0.25;",
  "  return vec4f(level);",
  "}",
].join("\n");

let store: GraphStore;
let surface: AgentToolSurface;
let nodeId: string;
let checked: string[];
let verdict: ShaderCheckData;

const held = (): unknown => store.view.getGraph().nodes[nodeId]?.parameters["source"];

beforeEach(async () => {
  store = createGraphStore({ ids: createSequentialIdFactory("n"), now: () => "2026-11-28T00:00:00.000Z" });
  const { bus } = createDomainBus({ store, registry: createTestRegistry().view() });
  checked = [];
  verdict = { checked: true, ok: true, passes: 1, errors: [] };
  surface = createAgentToolSurface({
    bus,
    actor: agent,
    projectId: "project-1",
    now: () => 1_000,
    ports: {
      shaders: {
        check: (id) => {
          // The port is asked AFTER the edit applied: record what the document held then.
          checked.push(`${id}@${store.view.getRevision()}:${textIdentity(String(held())).hash}`);
          return Promise.resolve(verdict);
        },
      },
    },
  });
  const added = await surface.callTool("add_node", { type: "test.customWgsl", parameters: { source: LONG_SOURCE } });
  nodeId = (added.data as { createdIds: Record<string, string> }).createdIds["$node"] as string;
});

const data = (outcome: { data: unknown }): ShaderSourceToolData => outcome.data as ShaderSourceToolData;

describe("set_shader_source with edits (T1860b)", () => {
  it("replaces the named runs in order, stores the result, and never returns the text", async () => {
    const outcome = await surface.callTool("set_shader_source", {
      nodeId,
      edits: [
        { old: "let level = 0.25;", new: "let level = 0.5;" },
        // Applies to the text the FIRST edit left: this run exists only after it.
        { old: "level = 0.5;\n  return vec4f(level);", new: "level = 0.5;\n  return vec4f(level, 0.0, 0.0, 1.0);" },
      ],
    });

    expect(outcome.status).toBe("ok");
    const expected = LONG_SOURCE.replace("let level = 0.25;", "let level = 0.5;").replace(
      "return vec4f(level);",
      "return vec4f(level, 0.0, 0.0, 1.0);",
    );
    expect(held()).toBe(expected);
    expect(data(outcome).source).toEqual(textIdentity(expected));
    expect(data(outcome).parameter).toBe("source");
    // The cost: a 19 KB text was edited and the result is a few hundred bytes.
    expect(LONG_SOURCE.length).toBeGreaterThan(19_000);
    expect(JSON.stringify(outcome).length).toBeLessThan(600);
    expect(JSON.stringify(outcome)).not.toContain("helper7");
  });

  it("reports the port's verdict for the revision the edit produced", async () => {
    verdict = {
      checked: true,
      ok: false,
      passes: 1,
      errors: [{ parameter: "source", line: 403, column: 15, message: "unresolved value 'levle'" }],
    };
    const outcome = await surface.callTool("set_shader_source", {
      nodeId,
      edits: [{ old: "return vec4f(level);", new: "return vec4f(levle);" }],
    });
    // The edit is stored even though it does not compile: the verdict is information.
    expect(outcome.status).toBe("ok");
    expect(data(outcome).compile).toEqual(verdict);
    expect(checked).toEqual([`${nodeId}@${outcome.revision}:${textIdentity(String(held())).hash}`]);
    expect(String(held())).toContain("levle");
  });

  it("refuses a list whose edit matches twice, naming it, and changes nothing", async () => {
    const before = store.view.getRevision();
    const outcome = await surface.callTool("set_shader_source", {
      nodeId,
      edits: [
        { old: "let level = 0.25;", new: "let level = 0.75;" },
        { old: "-> f32 { return x", new: "-> f32 { return 2.0 * x" },
      ],
    });
    expect(outcome.status).toBe("error");
    expect(outcome.diagnostics[0]?.code).toBe("shader.edit.ambiguous");
    expect(outcome.diagnostics[0]?.message).toContain("edits[1]");
    expect(outcome.diagnostics[0]?.message).toContain("400 times");
    // All or nothing: the first edit, which matched, was not stored either.
    expect(held()).toBe(LONG_SOURCE);
    expect(store.view.getRevision()).toBe(before);
    expect(checked).toEqual([]);
  });

  it("refuses an edit whose old text is not there, and one that an earlier edit removed", async () => {
    const missing = await surface.callTool("set_shader_source", { nodeId, edits: [{ old: "let level = 0.26;", new: "x" }] });
    expect(missing.diagnostics[0]?.code).toBe("shader.edit.missing");
    expect(missing.diagnostics[0]?.message).toContain("edits[0]");

    const consumed = await surface.callTool("set_shader_source", {
      nodeId,
      edits: [
        { old: "let level = 0.25;", new: "let level = 1.0;" },
        { old: "let level = 0.25;", new: "let level = 2.0;" },
      ],
    });
    expect(consumed.diagnostics[0]?.code).toBe("shader.edit.missing");
    expect(consumed.diagnostics[0]?.message).toContain("edits[1]");
    expect(held()).toBe(LONG_SOURCE);
  });

  it("refuses source and edits together, and neither", async () => {
    const both = await surface.callTool("set_shader_source", { nodeId, source: "x", edits: [{ old: "a", new: "b" }] });
    expect(both.diagnostics[0]?.code).toBe("shader.input");
    const neither = await surface.callTool("set_shader_source", { nodeId });
    expect(neither.diagnostics[0]?.code).toBe("shader.input");
    expect(held()).toBe(LONG_SOURCE);
  });

  it("is one undo step that restores the text exactly", async () => {
    await surface.callTool("set_shader_source", {
      nodeId,
      edits: [
        { old: "let level = 0.25;", new: "let level = 0.5;" },
        { old: "struct Params { gain: f32 }", new: "struct Params { gain: f32, bias: f32 }" },
      ],
    });
    expect(held()).not.toBe(LONG_SOURCE);
    expect((await surface.callTool("undo", {})).status).toBe("ok");
    expect(held()).toBe(LONG_SOURCE);
  });

  it("a dry run stores nothing, asks no compiler, and still names the text it would store", async () => {
    const outcome = await surface.callTool("set_shader_source", {
      nodeId,
      dryRun: true,
      edits: [{ old: "let level = 0.25;", new: "let level = 0.5;" }],
    });
    expect(outcome.status).toBe("validated");
    expect(held()).toBe(LONG_SOURCE);
    expect(data(outcome).source).toEqual(textIdentity(LONG_SOURCE.replace("0.25", "0.5")));
    expect(data(outcome).compile).toBeNull();
    expect(checked).toEqual([]);
  });

  it("the whole-text form still works and returns the same identity, not the text", async () => {
    const outcome = await surface.callTool("set_shader_source", { nodeId, source: "fn fs() {}" });
    expect(outcome.status).toBe("ok");
    expect(held()).toBe("fn fs() {}");
    expect(data(outcome).source).toEqual({ length: 10, hash: textIdentity("fn fs() {}").hash });
    expect(data(outcome).compile).toEqual(verdict);
  });

  it("refuses edits on a node that holds no text there", async () => {
    const solid = await surface.callTool("add_node", { type: "test.solid" });
    const solidId = (solid.data as { createdIds: Record<string, string> }).createdIds["$node"] as string;
    const outcome = await surface.callTool("set_shader_source", { nodeId: solidId, edits: [{ old: "a", new: "b" }] });
    expect(outcome.diagnostics[0]?.code).toBe("shader.noText");
  });
});

describe("get_shader_source (T1860b)", () => {
  const view = (outcome: { data: unknown }): ShaderSourceView => outcome.data as ShaderSourceView;

  it("returns a line range, numbered as the whole text numbers it", async () => {
    const outcome = await surface.callTool("get_shader_source", { nodeId, range: { from: 402, to: 404 } });
    expect(view(outcome).lines).toEqual([
      { line: 402, text: "fn fs(uv: vec2f) -> vec4f {" },
      { line: 403, text: "  let level = 0.25;" },
      { line: 404, text: "  return vec4f(level);" },
    ]);
    expect(view(outcome).lineCount).toBe(405);
    expect(view(outcome).source).toEqual(textIdentity(LONG_SOURCE));
    expect(JSON.stringify(outcome).length).toBeLessThan(500);
  });

  it("returns only the lines that contain the string, with context when asked", async () => {
    const bare = await surface.callTool("get_shader_source", { nodeId, grep: "level" });
    expect(view(bare).lines.map((entry) => entry.line)).toEqual([403, 404]);
    expect(view(bare).matches).toBe(2);

    const around = await surface.callTool("get_shader_source", { nodeId, grep: "let level", context: 1 });
    expect(view(around).lines.map((entry) => entry.line)).toEqual([402, 403, 404]);
    expect(view(around).matches).toBe(1);

    // A grep is a plain string: pattern characters match themselves.
    const literal = await surface.callTool("get_shader_source", { nodeId, grep: "x * 7.0; }" });
    expect(view(literal).lines.map((entry) => entry.line)).toEqual([9]);
  });

  it("searches inside a range, and clamps a range past the end", async () => {
    const inside = await surface.callTool("get_shader_source", { nodeId, grep: "helper", range: { from: 400, to: 405 } });
    expect(view(inside).lines.map((entry) => entry.line)).toEqual([400, 401]);
    const past = await surface.callTool("get_shader_source", { nodeId, range: { from: 404, to: 9999 } });
    expect(view(past).lines.map((entry) => entry.line)).toEqual([404, 405]);
  });

  it("the lines it returns are an edit's old text, exactly", async () => {
    const read = await surface.callTool("get_shader_source", { nodeId, grep: "let level" });
    const old = view(read).lines[0]?.text as string;
    const outcome = await surface.callTool("set_shader_source", { nodeId, edits: [{ old, new: "  let level = 0.9;" }] });
    expect(outcome.status).toBe("ok");
    expect(String(held())).toContain("  let level = 0.9;\n  return vec4f(level);");
  });

  it("refuses an unknown node and a parameter that holds no text", async () => {
    expect((await surface.callTool("get_shader_source", { nodeId: "nope" })).diagnostics[0]?.code).toBe("node.unknown");
    expect((await surface.callTool("get_shader_source", { nodeId, parameter: "amount" })).diagnostics[0]?.code).toBe("shader.noText");
  });
});
