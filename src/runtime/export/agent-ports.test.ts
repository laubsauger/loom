import { describe, expect, it } from "vitest";

import { createAgentToolSurface } from "../../agent/surface.ts";
import { compileGraph } from "../../compiler/index.ts";
import { testCapabilities } from "../../compiler/test-support.ts";
import { createDomainBus } from "../../domain/commands/index.ts";
import { createSequentialIdFactory } from "../../domain/graph/ids.ts";
import type { Actor } from "../../domain/types/commands.ts";
import { DEFAULT_PROJECT_SETTINGS } from "../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import type { LoomBackend } from "../backend/index.ts";
import { createAgentPorts } from "./agent-ports.ts";

/**
 * T1857b — what an agent is TOLD when it asks for pixels of a playing document, and what
 * `"master"` names. Through the real tool, the real surface, the real export interface and
 * a real compiled plan; only the GPU is absent, and neither question reaches it: the §V7
 * refusal is decided before any readback, and the master output is resolved from the plan.
 *
 * Why it matters: `render_preview` used to answer a playing document with "compile the
 * project and check diagnostics, then retry". Compiling changes nothing about a running
 * transport, so an agent followed that remedy in a loop and never learned to pause.
 */

const agent: Actor = { kind: "agent", id: "claude", label: "Claude" };

async function fixture(options: { playing: boolean }) {
  const registry = createNodeRegistry(allNodeDefinitions).view();
  // Sequential ids, so the Solid (n1) sorts before the Output (n2) in `plan.outputs`.
  const { bus } = createDomainBus({ registry, ids: createSequentialIdFactory("n") });
  const built = await bus.execute(
    "graph.applyPatch",
    {
      baseRevision: bus.store.getRevision(),
      label: "seed",
      operations: [
        { op: "addNode", ref: "$solid", type: "solid", position: { x: 0, y: 0 } },
        { op: "addNode", ref: "$out", type: "output", position: { x: 240, y: 0 } },
        { op: "connect", source: { nodeId: "$solid", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
      ],
    },
    { actor: agent, projectId: "p", capabilities: [] },
  );
  expect(built.status, JSON.stringify(built.diagnostics)).toBe("applied");
  const outId = built.output.createdIds["$out"] as string;
  const solidId = built.output.createdIds["$solid"] as string;

  const plan = compileGraph({
    graph: bus.store.getGraph(),
    settings: DEFAULT_PROJECT_SETTINGS,
    registry,
    capabilities: testCapabilities(),
  });
  expect(plan.ok, JSON.stringify(plan.diagnostics)).toBe(true);

  let reads = 0;
  const asked: unknown[][] = [];
  // Every method of the backend counts as a read: none may be reached by these questions.
  const backend = new Proxy(
    {},
    { get: () => (...args: unknown[]) => ((reads += 1), asked.push(args), Promise.reject(new Error("no GPU in this test"))) },
  ) as unknown as LoomBackend;
  const ports = createAgentPorts({
    backend,
    compiled: () => plan,
    playing: () => options.playing,
    graph: () => bus.store.getGraph(),
    registry,
    now: () => 0,
  });
  bus.grants.grant(agent, "previewSnapshot");
  const surface = createAgentToolSurface({ bus, actor: agent, projectId: "p", ports });
  return { surface, outId, solidId, ports, plan, reads: () => reads, asked, bus };
}

describe("T1857b — a pixel tool on a playing document returns the export interface's own refusal", () => {
  /**
   * T1871b changed this on purpose (owner, 2026-11-28: an agent checks a live session by
   * eye too): a THUMB is a tile, so a playing document is no longer refused it, and since
   * the live bound was measured and raised to 512 px, neither is a VIEW. What stays refused
   * while playing is `full`, the whole frame, with the export interface's own sentence.
   */
  it("render_preview while playing: thumb and view read a tile; full is refused with its own sentence, not 'compile and retry'", async () => {
    const { surface, solidId, ports, plan, asked, reads, bus } = await fixture({ playing: true });
    const thumb = await surface.callTool("render_preview", { nodeId: solidId });
    const solid = plan.outputs.find((output) => output.nodeId === solidId);
    expect(asked).toEqual([
      [solid?.resourceId, { x: 0, y: 0, width: solid?.size[0], height: solid?.size[1] }, { maxEdge: 128, linearize: false }],
    ]);
    expect(ports.exports.stats.refused).toBe(0);
    // The GPU is absent, and that is the only reason there is no picture.
    expect(thumb.diagnostics[0]?.code).toBe("export.failed");

    // `view` is a tile too: 512 asked, and this actor holds no export, so §T1220's 384.
    const view = await surface.callTool("render_preview", { nodeId: solidId, quality: "view" });
    expect(asked[1]?.[2]).toEqual({ maxEdge: 384, linearize: false });
    expect(view.diagnostics[0]?.code).toBe("export.failed");
    expect(ports.exports.stats.refused).toBe(0);

    // `full` is the whole frame, and it is the export grant's.
    bus.grants.grant(agent, "export");
    const refusedFull = await surface.callTool("render_preview", { nodeId: solidId, quality: "full" });
    const [diagnostic] = refusedFull.diagnostics;
    expect(diagnostic?.code).toBe("export/readback-during-playback");
    expect(diagnostic?.message).toBe(
      `Refusing a full readback of "${solidId}:out" while the frame loop is running: readback stalls the pipeline (§V7).`,
    );
    expect(diagnostic?.suggestion).toContain("Pause");
    expect(JSON.stringify(refusedFull.diagnostics)).not.toContain("Compile the project");
    // Refused, not attempted: §V7 keeps the frame out of the running loop. Two reads were made: the tiles.
    expect(ports.exports.stats.refused).toBe(1);
    expect(reads()).toBe(2);
  });

  /**
   * T1869b changed this on purpose (owner: MCP must be able to verify a live session):
   * `describe_output` is numbers only, so a playing document is no longer refused. It asks
   * the backend for a TILE (§V7 as amended) and never for the frame. There is no GPU here,
   * so the read fails; what is pinned is that it was a tile read and that nothing was
   * refused. The numbers themselves are `measure-output.gpu.test.ts`, on Dawn.
   */
  it("describe_output is not refused while playing: it reads a 128-px tile, never the frame", async () => {
    const { surface, solidId, ports, plan, asked } = await fixture({ playing: true });
    const outcome = await surface.callTool("describe_output", { nodeId: solidId });
    expect(ports.exports.stats.refused).toBe(0);
    const solid = plan.outputs.find((output) => output.nodeId === solidId);
    expect(asked).toEqual([
      [solid?.resourceId, { x: 0, y: 0, width: solid?.size[0], height: solid?.size[1] }, { maxEdge: 128, linearize: false }],
    ]);
    // The GPU is absent, and that is the only reason it did not answer.
    expect(outcome.diagnostics[0]?.code).toBe("preview.statsFailed");
  });

  it("measure_output reads the same tile while playing, and a region of a thumb is cropped before it is scaled", async () => {
    const { surface, solidId, ports, plan, asked } = await fixture({ playing: true });
    await surface.callTool("measure_output", { nodeId: solidId, frames: 2 });
    expect(asked.map((args) => args[2])).toEqual([{ maxEdge: 128, linearize: false }]);
    expect(ports.exports.stats.refused).toBe(0);
    // T1871b: the region reaches the backend as the SOURCE rectangle of the tile.
    const solid = plan.outputs.find((output) => output.nodeId === solidId);
    const [width, height] = solid?.size ?? [0, 0];
    await surface.callTool("render_preview", { nodeId: solidId, region: { x: 0.5, y: 0.5, w: 0.25, h: 0.25 } });
    expect(asked.at(-1)).toEqual([
      solid?.resourceId,
      { x: Math.floor(width / 2), y: Math.floor(height / 2), width: Math.round(width / 4), height: Math.round(height / 4) },
      { maxEdge: 128, linearize: false },
    ]);
    expect(ports.exports.stats.refused).toBe(0);
  });

  it("the paused document is not refused on those grounds (the guard does not swallow the legitimate read)", async () => {
    const { surface, solidId, ports } = await fixture({ playing: false });
    const outcome = await surface.callTool("render_preview", { nodeId: solidId });
    // No GPU here, so the read itself fails — but it was ATTEMPTED, and nothing was refused.
    expect(ports.exports.stats.refused).toBe(0);
    expect(outcome.diagnostics[0]?.code).toBe("export.failed");
  });
});

describe('T1857b — "master" names the active Output\'s target in the current plan', () => {
  it("resolves to the Output node's synthesized target, not the plan's first output", async () => {
    const { ports, outId, solidId, plan } = await fixture({ playing: false });
    // Every visible texture node is an output of the plan, and the Solid's comes first.
    expect(plan.outputs[0]?.nodeId).toBe(solidId);
    expect(ports.preview?.master?.()).toEqual({ nodeId: outId, portId: "$target" });
  });

  it("render_preview, describe_output and measure_output read THAT output when asked for master", async () => {
    const { surface, outId, plan, asked } = await fixture({ playing: true });
    // No GPU needed: the proof of which output "master" reached is the resource each
    // tool's tile read named (T1869b, T1871b: all three read a tile while playing). The
    // Output's target stores display values, so the tile is asked to decode them.
    const target = plan.outputs.find((output) => output.nodeId === outId)?.resourceId;
    expect(target).toBeDefined();
    for (const [tool, input] of [
      ["render_preview", { nodeId: "master" }],
      ["describe_output", { nodeId: "master" }],
      ["measure_output", { nodeId: "master", frames: 1 }],
    ] as const) {
      asked.length = 0;
      await surface.callTool(tool, input);
      expect(asked.map((args) => args[0]), tool).toEqual([target]);
      expect((asked[0]?.[2] as { maxEdge?: number } | undefined)?.maxEdge, tool).toBe(128);
    }
  });

  it("the Output's target was unreachable by name before: its port is declared by no definition", async () => {
    const { surface, outId } = await fixture({ playing: false });
    const direct = await surface.callTool("render_preview", { nodeId: outId, portId: "$target" });
    expect(direct.diagnostics[0]?.code).toBe("output.unknownPort");
  });

  it("says so when the plan has no master output", async () => {
    const registry = createNodeRegistry(allNodeDefinitions).view();
    const { bus } = createDomainBus({ registry });
    const ports = createAgentPorts({
      backend: {} as LoomBackend,
      compiled: () => null,
      playing: () => false,
      graph: () => bus.store.getGraph(),
      registry,
      now: () => 0,
    });
    bus.grants.grant(agent, "previewSnapshot");
    const surface = createAgentToolSurface({ bus, actor: agent, projectId: "p", ports });
    const none = await surface.callTool("render_preview", { nodeId: "master" });
    expect(none.status).toBe("error");
    expect(none.diagnostics[0]?.code).toBe("output.noMaster");
  });
});
