import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createHeadlessMcpServer } from "./headless-server.ts";

/**
 * T1856b / T1858b — the project lifecycle over the protocol, on the headless twin.
 *
 * Before these rows an agent with only the MCP could build a network and could not deliver
 * it: nothing returned the `.loom.json`, nothing opened one, nothing set the output size.
 * Each test below is one of those gaps, asserted on what the CLIENT reads back.
 */

interface Reply {
  status?: string;
  data?: Record<string, unknown> | null;
  diagnostics?: Array<{ code?: string; message?: string; suggestion?: string }>;
}

async function client() {
  const sent: Array<Record<string, unknown>> = [];
  const server = createHeadlessMcpServer({ send: (message) => sent.push(message) });
  await server.ready.catch(() => {});
  let nextId = 1;
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const id = nextId++;
    await server.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const reply = sent.findLast((message) => message["id"] === id) as { result?: { content?: Array<{ text?: string }> } };
    return JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as Reply;
  };
  const summary = async () => (await call("get_project_summary")).data as {
    revision: number;
    nodeCount: number;
    dirty: boolean | null;
    project: { name: string; settings: Record<string, unknown>; assets: unknown[] } | null;
  };
  /** Solid → Blur → Output, with a parameter that is not a default, so equality means something. */
  const build = async () => {
    const built = await call("apply_graph_patch", {
      baseRevision: (await summary()).revision,
      operations: [
        { op: "addNode", ref: "$solid", type: "solid", position: { x: 0, y: 0 }, label: "solid_base", parameters: { color: [0.25, 0.5, 0.75, 1] } },
        { op: "addNode", ref: "$out", type: "output", position: { x: 300, y: 40 }, label: "output_main" },
        { op: "connect", source: { nodeId: "$solid", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
      ],
    });
    expect(built.status, JSON.stringify(built.diagnostics)).toBe("ok");
  };
  const graph = async () => (await call("get_graph", { includeParameters: true })).data as { nodes: unknown[]; edges: unknown[] };
  return { server, call, summary, build, graph };
}

const HD_30 = { outputResolution: { width: 1920, height: 1080 }, fps: 30 };

describe("T1858b — project settings are readable and writable over the protocol", () => {
  it("get_project_summary carries the name, settings and assets it used to only test for", async () => {
    const { server, summary } = await client();
    try {
      const read = await summary();
      expect(read.project?.name).toBe("untitled");
      expect(read.project?.settings["outputResolution"]).toEqual({ width: 1280, height: 720 });
      expect(read.project?.assets).toEqual([]);
    } finally {
      server.dispose();
    }
  });

  it("set_project_settings changes the stored settings in ONE undo step and says what changed", async () => {
    const { server, call, summary } = await client();
    try {
      const set = await call("set_project_settings", { settings: HD_30 });
      expect(set.status, JSON.stringify(set.diagnostics)).toBe("ok");
      expect(set.data).toEqual({ changed: ["fps", "outputResolution"], structural: true });

      const after = (await summary()).project?.settings;
      expect(after?.["outputResolution"]).toEqual({ width: 1920, height: 1080 });
      expect(after?.["fps"]).toBe(30);

      // One step: a single undo is the whole change, resolution and rate together.
      expect((await call("undo")).status).toBe("ok");
      const undone = (await summary()).project?.settings;
      expect(undone?.["outputResolution"]).toEqual({ width: 1280, height: 720 });
      expect(undone?.["fps"]).toBeUndefined();
    } finally {
      server.dispose();
    }
  });

  it("a dry run validates and changes nothing; an invalid field is refused by name", async () => {
    const { server, call, summary } = await client();
    try {
      const dry = await call("set_project_settings", { settings: HD_30, dryRun: true });
      expect(dry.status).toBe("validated");
      expect((await summary()).project?.settings["outputResolution"]).toEqual({ width: 1280, height: 720 });

      const bad = await call("set_project_settings", { settings: { fps: 0 } });
      expect(bad.status).toBe("error");
      expect(JSON.stringify(bad.diagnostics)).toContain("fps");
    } finally {
      server.dispose();
    }
  });
});

describe("T1856b — a project round-trips as text between two processes", () => {
  it("serialize_project in one server, open_project in a fresh one: same graph, same settings", async () => {
    const first = await client();
    const second = await client();
    try {
      await first.build();
      await first.call("set_project_settings", { settings: { ...HD_30, randomSeed: 7 } });
      const serialized = await first.call("serialize_project");
      expect(serialized.status, JSON.stringify(serialized.diagnostics)).toBe("ok");
      const text = serialized.data?.["text"] as string;
      // The file Save writes: a schema-versioned project document, not a tool's own shape.
      expect(JSON.parse(text)).toMatchObject({ name: "untitled", settings: { randomSeed: 7 } });
      expect(serialized.data?.["fileName"]).toBe("untitled.loom.json");

      expect((await second.graph()).nodes).toEqual([]);
      const opened = await second.call("open_project", { text, fileName: "round-trip.loom.json" });
      expect(opened.status, JSON.stringify(opened.diagnostics)).toBe("ok");
      expect(opened.data).toEqual({ opened: true, fileName: "round-trip.loom.json" });

      const before = await first.graph();
      const after = await second.graph();
      expect(after.nodes).toHaveLength(2);
      expect(after).toEqual(before);
      expect((await second.summary()).project?.settings).toEqual((await first.summary()).project?.settings);
      // And it is a document the next edit lands on, not a display copy.
      const edited = await second.call("add_node", { type: "solid" });
      expect(edited.status, JSON.stringify(edited.diagnostics)).toBe("ok");
      expect((await second.graph()).nodes).toHaveLength(3);
    } finally {
      first.server.dispose();
      second.server.dispose();
    }
  }, 60_000);

  it("a file this build cannot open is refused and the open project is untouched", async () => {
    const { server, call, build, graph } = await client();
    try {
      await build();
      await call("serialize_project"); // clean, so the refusal below is the FILE's, not the unsaved-work guard's
      const before = await graph();
      const refused = await call("open_project", { text: "{ not a project" });
      expect(refused.status).toBe("rejected");
      expect(refused.data).toEqual({ opened: false, fileName: null });
      expect(refused.diagnostics?.some((entry) => entry.code === "project.open.rejected")).toBe(true);
      expect(await graph()).toEqual(before);
    } finally {
      server.dispose();
    }
  });

  it("a file that embeds components is refused BY NAME here, not opened with dead instances", async () => {
    const { server, call, graph } = await client();
    try {
      const text = readFileSync(new URL("../../examples/E47-Hologram.loom.json", import.meta.url), "utf8");
      const refused = await call("open_project", { text });
      expect(refused.status).toBe("rejected");
      expect(refused.diagnostics?.map((entry) => entry.code)).toContain("project.open.componentsUnsupported");
      expect((await graph()).nodes).toEqual([]);
    } finally {
      server.dispose();
    }
  });
});

describe("T1856b — replacing a document that holds unsaved work is never the caller's call", () => {
  it("open_project and new_project are refused while edits are unsaved, and nothing is lost", async () => {
    const { server, call, build, graph, summary } = await client();
    const donor = await client();
    try {
      await donor.build();
      const text = (await donor.call("serialize_project")).data?.["text"] as string;

      expect((await summary()).dirty).toBe(false);
      await build();
      await call("add_node", { type: "solid" });
      expect((await summary()).dirty).toBe(true);
      const mine = await graph();
      expect(mine.nodes).toHaveLength(3);

      for (const [tool, args] of [["open_project", { text }], ["new_project", {}]] as const) {
        const refused = await call(tool, args);
        expect(refused.status, tool).toBe("rejected");
        expect(refused.diagnostics?.[0]?.code, tool).toBe("project.unsavedEdits");
        // The remedy is a tool that exists, not a flag that waves the question away.
        expect(refused.diagnostics?.[0]?.suggestion, tool).toContain("serialize_project");
        expect(await graph(), `${tool} must leave the unsaved document exactly as it was`).toEqual(mine);
      }
      // No input discards work: the schema has no such field at all.
      const forced = await call("open_project", { text, discard: true });
      expect(forced.status).toBe("error");
      expect(await graph()).toEqual(mine);

      // Taking the text out is this surface's save: after it, the same call goes through.
      await call("serialize_project");
      expect((await summary()).dirty).toBe(false);
      const opened = await call("open_project", { text });
      expect(opened.status, JSON.stringify(opened.diagnostics)).toBe("ok");
      expect((await graph()).nodes).toHaveLength(2);
    } finally {
      server.dispose();
      donor.server.dispose();
    }
  }, 60_000);

  it("new_project on a clean document starts empty with the app's default settings", async () => {
    const { server, call, build, graph, summary } = await client();
    try {
      await build();
      await call("set_project_settings", { settings: HD_30 });
      await call("serialize_project");
      const created = await call("new_project");
      expect(created.status, JSON.stringify(created.diagnostics)).toBe("ok");
      expect(created.data).toEqual({ created: true });
      expect((await graph()).nodes).toEqual([]);
      const fresh = await summary();
      expect(fresh.dirty).toBe(false);
      expect(fresh.project?.settings["outputResolution"]).toEqual({ width: 1280, height: 720 });
      expect(fresh.project?.settings["fps"]).toBeUndefined();
    } finally {
      server.dispose();
    }
  });

  it("save_project is denied here and the refusal names serialize_project", async () => {
    const { server, call } = await client();
    try {
      const denied = await call("save_project");
      expect(denied.status).toBe("denied");
      expect(denied.diagnostics?.[0]?.message).toContain("serialize_project");
    } finally {
      server.dispose();
    }
  });
});
