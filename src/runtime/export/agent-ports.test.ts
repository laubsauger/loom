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
  return { surface, outId, solidId, ports, plan, reads: () => reads, asked };
}

describe("T1857b — a pixel tool on a playing document returns the export interface's own refusal", () => {
  it("render_preview names the stall and the remedy (pause), not 'compile and retry'", async () => {
    const { surface, solidId, ports, reads } = await fixture({ playing: true });
    const refused = await surface.callTool("render_preview", { nodeId: solidId });

    expect(refused.status).toBe("error");
    const [diagnostic] = refused.diagnostics;
    expect(diagnostic?.code).toBe("export/readback-during-playback");
    expect(diagnostic?.message).toBe(
      `Refusing a full readback of "${solidId}:out" while the frame loop is running: readback stalls the pipeline (§V7).`,
    );
    expect(diagnostic?.suggestion).toContain("Pause");
    expect(JSON.stringify(refused.diagnostics)).not.toContain("Compile the project");
    // Refused, not attempted: §V7 keeps the readback out of the running loop.
    expect(ports.exports.stats.refused).toBe(1);
    expect(ports.exports.stats.readbacks).toBe(0);
    expect(reads()).toBe(0);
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

  it("measure_output reads the same tile while playing, and render_preview's full frame stays refused beside it", async () => {
    const { surface, solidId, ports, asked } = await fixture({ playing: true });
    await surface.callTool("measure_output", { nodeId: solidId, frames: 2 });
    expect(asked.map((args) => args[2])).toEqual([{ maxEdge: 128, linearize: false }]);
    expect(ports.exports.stats.refused).toBe(0);
    const preview = await surface.callTool("render_preview", { nodeId: solidId });
    expect(preview.diagnostics[0]?.code).toBe("export/readback-during-playback");
    expect(ports.exports.stats.refused).toBe(1);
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
    // Playing, so the refusal names the output the call resolved to — the consumer-visible
    // proof of which output "master" reached, with no GPU needed.
    const refused = await surface.callTool("render_preview", { nodeId: "master" });
    expect(refused.diagnostics[0]?.message).toContain(`"${outId}:$target"`);
    // T1869b: the two number tools are not refused while playing, so the proof is the
    // resource their tile read named. The Output's target stores display values, so the
    // tile is asked to decode them.
    const target = plan.outputs.find((output) => output.nodeId === outId)?.resourceId;
    expect(target).toBeDefined();
    for (const [tool, input] of [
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
