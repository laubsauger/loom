import { describe, expect, it } from "vitest";
import type { AgentRuntimeMetrics, ToolRuntime } from "../types.ts";
import { getRuntimeMetrics } from "./read.ts";

/*
 * T1882b: a show file rendered 120 passes with most of its modes hidden, and the agent that
 * built it had one number for the whole frame. The per-node costs existed (the Performance
 * pane, T256) and never reached a tool. What the tool adds is the RANKING and the trim, and
 * both can mislead: an unmeasured node listed as the cheapest reads as free, and a list cut
 * to eight that does not say how many there were reads as the whole graph.
 */
const row = (nodeId: string, gpuMs: number | null, cpuMs: number | null = null) => ({
  nodeId,
  label: nodeId,
  sourcePath: null,
  passCount: 1,
  gpuMs,
  cpuMs,
});

const metricsWith = (nodes: AgentRuntimeMetrics["nodes"]): AgentRuntimeMetrics => ({
  frameClock: { kind: "live", observedFps: 30, realtime: true },
  timingAvailable: true,
  framesRendered: 10,
  lastFrameIndex: 9,
  frameGpuMs: 20,
  passCount: 5,
  nodeCount: 5,
  prunedCount: 0,
  estimatedResourceBytes: null,
  memoryBudgetBytes: null,
  overBudget: false,
  droppedTimingFrames: 0,
  ...(nodes === undefined ? {} : { nodes }),
});

const runtimeWith = (metrics: AgentRuntimeMetrics): ToolRuntime =>
  ({ query: async () => metrics }) as unknown as ToolRuntime;

describe("get_runtime_metrics ranks the nodes a frame is spent on", () => {
  it("lists the costliest by GPU time first, and a node nobody measured after every measured one", async () => {
    const metrics = metricsWith([row("a", 1), row("b", null), row("c", 13), row("d", 0), row("e", 4)]);
    const result = await getRuntimeMetrics.run({}, runtimeWith(metrics));
    expect(result.data?.nodes?.map((node) => node.nodeId)).toEqual(["c", "e", "a", "d", "b"]);
    // Zero measured is a measurement and sorts above "not measured": free and unknown differ.
    expect(result.data?.nodes?.at(-1)?.gpuMs).toBeNull();
  });

  it("cuts the list to what was asked for and still says how many nodes own a pass", async () => {
    const nodes = Array.from({ length: 30 }, (_, index) => row(`n${String(index).padStart(2, "0")}`, index));
    const byDefault = await getRuntimeMetrics.run({}, runtimeWith(metricsWith(nodes)));
    expect(byDefault.data?.nodes).toHaveLength(8);
    expect(byDefault.data?.nodes?.[0]?.nodeId).toBe("n29");
    expect(byDefault.data?.nodesWithPasses).toBe(30);
    expect((await getRuntimeMetrics.run({ nodes: 2 }, runtimeWith(metricsWith(nodes)))).data?.nodes).toHaveLength(2);
    expect((await getRuntimeMetrics.run({ nodes: 0 }, runtimeWith(metricsWith(nodes)))).data?.nodes).toEqual([]);
    expect((await getRuntimeMetrics.run({ nodes: 500 }, runtimeWith(metricsWith(nodes)))).data?.nodes).toHaveLength(30);
  });

  it("breaks a GPU tie by CPU time, then by id, so the list does not reshuffle between calls", async () => {
    const metrics = metricsWith([row("z", 2, 1), row("y", 2, 5), row("x", 2, 5)]);
    const result = await getRuntimeMetrics.run({}, runtimeWith(metrics));
    expect(result.data?.nodes?.map((node) => node.nodeId)).toEqual(["x", "y", "z"]);
  });

  it("invents no list where the provider measures no nodes", async () => {
    const result = await getRuntimeMetrics.run({}, runtimeWith(metricsWith(undefined)));
    expect(result.data).not.toHaveProperty("nodes");
    expect(result.data).not.toHaveProperty("nodesWithPasses");
  });

  // T2032b: the timing report is the provider's, whole: ranking and trimming the nodes must not drop it.
  it("hands on the provider's timing report beside the ranked nodes, and invents none where there is none", async () => {
    const timing: NonNullable<AgentRuntimeMetrics["timing"]> = {
      windowSeconds: 5,
      render: { fps: 58, targetMs: 1000 / 60, intervalMs: { n: 290, p50: 16.7, p95: 33.4, max: 50 }, jitterMs: 16.7, overBudget: 12, refreshMs: null, refreshes: null, cpuMs: null, gpuMs: null, gpuTimingLost: 0, topPasses: [] },
      bodies: [],
      whip: [],
    };
    const ranked = await getRuntimeMetrics.run({ nodes: 1 }, runtimeWith({ ...metricsWith([row("a", 1), row("b", 2)]), timing }));
    expect(ranked.data?.timing).toEqual(timing);
    expect(ranked.data?.nodes).toHaveLength(1);
    expect((await getRuntimeMetrics.run({}, runtimeWith(metricsWith(undefined)))).data).not.toHaveProperty("timing");
  });
});
