import { describe, expect, it } from "vitest";

import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createHeadlessMcpServer } from "./headless-server.ts";

/**
 * T1858b / T1857b on Dawn — the settings an agent writes are the settings the headless
 * twin RENDERS at. It compiled with a constant 1280x720 before, so `set_project_settings`
 * (or a setting carried by an opened file) would have changed the stored number and nothing
 * else: a project rebuilt by an agent stayed 1280x720 whatever it asked for.
 */

interface Reply {
  status?: string;
  data?: Record<string, unknown> | null;
  diagnostics?: Array<{ code?: string; message?: string }>;
}

interface OutputSummary {
  nodeId: string;
  portId: string;
  width: number;
  height: number;
}

describe("T1858b — the headless twin compiles and renders at the project's own settings", () => {
  it("1920x1080 @ 30 fps: compile_project reports that size and the master output IS that size", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
    const sent: Array<Record<string, unknown>> = [];
    const server = createHeadlessMcpServer({ send: (message) => sent.push(message), grantExport: true });
    await server.ready;
    let nextId = 1;
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
      const id = nextId++;
      await server.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      const reply = sent.findLast((message) => message["id"] === id) as { result?: { content?: Array<{ type?: string; text?: string }> } };
      const text = reply.result?.content?.find((entry) => entry.type === "text")?.text;
      return JSON.parse(text ?? "{}") as Reply;
    };
    try {
      const built = await call("apply_graph_patch", {
        baseRevision: 0,
        operations: [
          { op: "addNode", ref: "$solid", type: "solid", position: { x: 0, y: 0 }, label: "solid_base", parameters: { color: [1, 0, 0, 1] } },
          { op: "addNode", ref: "$out", type: "output", position: { x: 300, y: 0 }, label: "output_main" },
          { op: "connect", source: { nodeId: "$solid", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
        ],
      });
      expect(built.status, JSON.stringify(built.diagnostics)).toBe("ok");
      const outId = (built.data?.["createdIds"] as Record<string, string>)["$out"];

      const target = async (): Promise<OutputSummary | undefined> => {
        const report = await call("compile_project");
        expect(report.status, JSON.stringify(report.diagnostics)).toBe("ok");
        return (report.data?.["outputs"] as OutputSummary[]).find(
          (output) => output.nodeId === outId && output.portId === "$target",
        );
      };
      // The edge under test, uncut: before the setting, the seed size.
      expect(await target()).toMatchObject({ width: 1280, height: 720 });

      const set = await call("set_project_settings", {
        settings: { outputResolution: { width: 1920, height: 1080 }, fps: 30 },
      });
      expect(set.status, JSON.stringify(set.diagnostics)).toBe("ok");

      expect(await target()).toMatchObject({ width: 1920, height: 1080 });
      const summary = await call("get_project_summary");
      expect((summary.data?.["project"] as { settings: Record<string, unknown> }).settings).toMatchObject({
        outputResolution: { width: 1920, height: 1080 },
        fps: 30,
      });

      // T1857b: "master" reaches the Output's target, and the texture the GPU holds for it
      // is the size the settings asked for — read back, not reported by the compiler.
      const master = await call("describe_output", { nodeId: "master" });
      expect(master.status, JSON.stringify(master.diagnostics)).toBe("ok");
      expect(master.data).toMatchObject({ ref: { nodeId: outId, portId: "$target" }, width: 1920, height: 1080 });
      // A red Solid into the Output: the master picture is red, so it is the picture.
      const channels = master.data?.["channels"] as Record<"r" | "g" | "b", { min: number; max: number }>;
      expect(channels.r.min).toBeGreaterThan(0.99);
      expect(channels.g.max).toBe(0);
      expect(channels.b.max).toBe(0);
    } finally {
      server.dispose();
    }
  }, 120_000);
});
