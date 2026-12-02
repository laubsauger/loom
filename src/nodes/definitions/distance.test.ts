import { describe, expect, it } from "vitest";

import type { ParameterValue } from "../../domain/types/parameters.ts";
import { validateNodeDefinition } from "../registry/registry.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { DISTANCE_SCRATCH_KEYS, distanceFloodSteps, distanceNode } from "./distance.ts";
import { compileContext, readNodePlan } from "./test-support.ts";

/**
 * Distance (T1997b): what the plan holds. The pixels are `distance.gpu.test.ts`.
 *
 * Reach is the node's cost dial and its one structural parameter, and an output nothing
 * reads must cost nothing. Both are facts about the pass list, so they are asserted here.
 */

function passes(parameters: Record<string, ParameterValue>, outputs: readonly string[] = ["out"]) {
  const options = { inputs: ["input"], outputs: [...outputs], parameters, resolution: [64, 32] as const };
  const compiled = distanceNode.compile(compileContext(options));
  const read = readNodePlan(compiled.passes, { ...options, scratch: (compiled.scratch ?? []).map((entry) => entry.key) });
  expect(read.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return read.passes.map((pass) => {
    if (pass.kind !== "effect") throw new Error("Distance emitted a non-effect pass.");
    return pass;
  });
}

describe("Distance (T1997b)", () => {
  it("is a valid definition", () => {
    expect(validateNodeDefinition(distanceNode)).toEqual([]);
  });

  it("floods far enough to cover the reach, and no farther", () => {
    // A point travels at most the sum of the halving steps; the repeated 1 is the repair pass.
    expect(distanceFloodSteps(256)).toEqual([128, 64, 32, 16, 8, 4, 2, 1, 1]);
    expect(distanceFloodSteps(100)).toEqual([64, 32, 16, 8, 4, 2, 1, 1]);
    expect(distanceFloodSteps(1)).toEqual([1, 1]);
    for (const reach of [1, 2, 3, 100, 256, 257, 4096]) {
      const travel = distanceFloodSteps(reach).slice(0, -1).reduce((sum, step) => sum + step, 0);
      expect(travel).toBeGreaterThanOrEqual(reach - 1);
      expect(travel).toBeLessThan(reach * 2);
    }
  });

  it("costs a seed, the flood and one resolve, so Reach is the price", () => {
    expect(passes({ reach: 256 }).map((pass) => pass.label)).toEqual([
      "Distance Seed",
      ...[128, 64, 32, 16, 8, 4, 2, 1, 1].map((step) => `Distance Flood ${step}`),
      "Distance",
    ]);
    expect(passes({ reach: 16 })).toHaveLength(7);
  });

  it("alternates between its two halves and resolves the half the flood ended on", () => {
    const [a, b] = DISTANCE_SCRATCH_KEYS.map((key) => scratchResourceId("n1", key));
    const plan = passes({ reach: 4 });
    // Seed → a; floods 2, 1, 1 → b, a, b; the resolve reads b.
    expect(plan.slice(0, 4).map((pass) => pass.target)).toEqual([a, b, a, b]);
    expect(plan.map((pass) => pass.textures?.[0]?.resourceId).slice(1)).toEqual([a, b, a, b]);
  });

  it("adds the vector pass only when asked for and read, and skips an output nothing reads", () => {
    const labels = (parameters: Record<string, ParameterValue>, outputs: readonly string[]) =>
      passes({ reach: 2, ...parameters }, outputs).map((pass) => pass.label).slice(3);
    expect(labels({ vectors: "off" }, ["out", "vector"])).toEqual(["Distance"]);
    expect(labels({ vectors: "normal" }, ["out", "vector"])).toEqual(["Distance", "Distance Vector"]);
    expect(labels({ vectors: "offset" }, ["vector"])).toEqual(["Distance Vector"]);
    expect(distanceNode.outputWhen?.["vector"]?.({ vectors: "off" })).toBe(false);
    expect(distanceNode.outputWhen?.["vector"]?.({ vectors: "offset" })).toBe(true);
  });

  it("refuses by name when nothing is wired in", () => {
    const compiled = distanceNode.compile(compileContext({ inputs: [], parameters: {} }));
    expect(compiled.passes).toEqual([]);
    expect(compiled.diagnostics?.map((d) => d.message).join(" ")).toContain('input port "input"');
  });
});
