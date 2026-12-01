import { describe, expect, it } from "vitest";

import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createHeadlessEngine, type HeadlessEngine } from "./headless-server.ts";
import type { EngineEvents } from "./helper-front.ts";

/**
 * T1904b — WHAT ONE ENGINE HANDS THE NEXT, ON A REAL GPU.
 *
 * A reload ends the engine process and its GPU device with it. What an agent had open must
 * be there in the next one: the same graph at the same revision, the same picture from a
 * new device, the clock where it stood, and the same answer to "is this saved". This is the
 * hand-over itself (`snapshot()` out, `restore` in), between two real engines on Dawn in
 * one process; `helper-reload.test.ts` runs it between two processes.
 */

const quiet: EngineEvents = { revision: () => undefined, diagnostics: () => undefined, toolsChanged: () => undefined };

interface Answer {
  readonly status: string;
  readonly data: Record<string, unknown>;
  readonly revision: number | null;
}
const call = async (engine: HeadlessEngine, name: string, input: Record<string, unknown> = {}): Promise<Answer> =>
  (await engine.callTool(name, input)) as Answer;

describe("T1904b — the open document crosses from one engine to the next", () => {
  it("the graph, its revision, the rendered picture, the clock and the unsaved state are the same in the engine that restored it", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const first = createHeadlessEngine({ grantExport: true }, quiet);
    await first.ready;
    const solid = (await call(first, "add_node", { type: "solid", label: "solid_red", parameters: { color: [1, 0, 0, 1] } })).data;
    const solidId = (solid["createdIds"] as Record<string, string>)["$node"];
    const out = (await call(first, "add_node", { type: "output" })).data;
    const outId = (out["createdIds"] as Record<string, string>)["$node"];
    await call(first, "connect_ports", { source: { nodeId: solidId, portId: "out" }, target: { nodeId: outId, portId: "input" } });
    // Saved here, then edited: the document is dirty by exactly one change.
    await call(first, "serialize_project");
    await call(first, "set_parameters", { nodeId: solidId, parameters: { color: [0, 1, 0, 1] } });

    const graph = await call(first, "get_graph");
    const picture = await call(first, "render_preview", { nodeId: solidId, maxSize: 32 });
    const metrics = await call(first, "get_runtime_metrics");
    const summary = await call(first, "get_project_summary");
    expect(picture.status).toBe("ok");
    expect(summary.data["dirty"]).toBe(true);
    expect(metrics.data["framesRendered"]).toBeGreaterThan(0);

    const snapshot = first.snapshot();
    first.dispose();

    const second = createHeadlessEngine({ grantExport: true, restore: snapshot }, quiet);
    await second.ready;
    const restoredGraph = await call(second, "get_graph");
    expect(restoredGraph.data["nodes"]).toEqual(graph.data["nodes"]);
    expect(restoredGraph.data["edges"]).toEqual(graph.data["edges"]);
    expect(restoredGraph.revision).toBe(graph.revision);
    // The same pixels, from a device that did not exist when the first picture was made.
    const restoredPicture = await call(second, "render_preview", { nodeId: solidId, maxSize: 32 });
    expect(restoredPicture.data["base64"]).toBe(picture.data["base64"]);
    // The clock stands where it stood: the frame that was showing was rendered again, not a later one.
    expect((await call(second, "get_runtime_metrics")).data["framesRendered"]).toBe(metrics.data["framesRendered"]);
    // Taking the snapshot was not a save, and restoring it is not one either.
    expect((await call(second, "get_project_summary")).data["dirty"]).toBe(true);
    // And it is the document, not a copy beside it: the next edit is the next revision.
    const edited = await call(second, "set_parameters", { nodeId: solidId, parameters: { color: [0, 0, 1, 1] } });
    expect(edited.revision).toBe((graph.revision ?? 0) + 1);
    second.dispose();
  });

  it("a document this build cannot open stops the new engine by name, so the reload that asked is abandoned", () => {
    expect(() => createHeadlessEngine({ restore: { text: "{ not a project", frameIndex: 3, savedRevision: 1 } }, quiet)).toThrow(
      /This build cannot open the document that was open/,
    );
  });
});
