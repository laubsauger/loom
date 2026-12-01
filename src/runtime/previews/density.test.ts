import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { POINTS_PREVIEW_VERTEX_COUNT } from "../../nodes/shaders/points-preview.wgsl.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import type { DrawPassDescriptor } from "../backend/plan.ts";
import { POINTS_PER_TILE_PIXEL, previewStride } from "./density.ts";
import { buildPreviewProgram } from "./program.ts";
import { createTileAtlas } from "./tile-atlas.ts";
import { DEFAULT_PREVIEW_VIEW } from "./types.ts";
import type { PreviewRequest } from "./types.ts";

/**
 * T1919b — a tile draws what its pixels can show.
 *
 * The owner's fur network ran at 16 to 20 frames a second with the graph visible and 45
 * with previews off: two pointset tiles each splatted 1,000,000 points (6,000,000
 * vertices) into a picture 384 pixels wide. What matters to them is the number of
 * vertices a tile submits, so that is what these assert, on the plan and on the program
 * the tile is actually drawn by.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

function compilePoints(count: number, resolution: { width: number; height: number }) {
  return compileGraph({
    graph: {
      revision: 1,
      nodes: { gen: { id: "gen", type: "pointLine", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count } } },
      edges: {},
      groups: {},
    },
    settings: {
      outputResolution: resolution,
      workingFormat: "rgba8unorm",
      randomSeed: 7,
      previewLongEdge: 192,
      previewFps: 20,
      limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
    },
    registry,
    capabilities: {
      tier: "B",
      features: [],
      formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
      timestampQuery: false,
      limits: { maxTextureDimension2D: 8192 },
    },
    sinks: [{ nodeId: "gen", portId: "out", kind: "preview" }],
  } as never);
}

const splatOf = (passes: ReadonlyArray<{ id: string }>): DrawPassDescriptor =>
  passes.find((pass) => pass.id === "gen#pointsPreview:out") as DrawPassDescriptor;

/** The program a tile of `tile` pixels is drawn by, for the compiled row. */
function programFor(plan: ReturnType<typeof compilePoints>, tile: readonly [number, number]) {
  const row = plan.outputs.find((output) => output.nodeId === "gen" && output.portId === "out");
  if (row?.synthesis === undefined) throw new Error("no synthesized row");
  const request: PreviewRequest = {
    ref: { nodeId: row.nodeId, portId: row.portId },
    source: { resourceId: row.resourceId, size: row.size, format: row.format, space: row.space },
    rect: { x: 0, y: 0, width: tile[0], height: tile[1] },
    area: { width: tile[0], height: tile[1] },
    view: DEFAULT_PREVIEW_VIEW,
    visible: true,
    pinned: false,
    collapsed: false,
    occluded: false,
    synthesis: row.synthesis,
  };
  return buildPreviewProgram([{ ref: request.ref, request, tileSize: tile }], createTileAtlas({ capacity: 4 }));
}

describe("T1919b: the stride a tile draws a set at", () => {
  it("draws every element of a set the tile has room for", () => {
    expect(previewStride(1000, [384, 216], POINTS_PER_TILE_PIXEL)).toEqual({ stride: 1, instances: 1000 });
    expect(previewStride(331_776, [384, 216], POINTS_PER_TILE_PIXEL)).toEqual({ stride: 1, instances: 331_776 });
  });

  it("never draws more than the tile's budget, and never reads past the set", () => {
    for (const count of [331_777, 1_000_000, 1_000_003, 16_000_000]) {
      for (const size of [[384, 216], [192, 108], [2592, 1458], [1, 1]] as const) {
        const { stride, instances } = previewStride(count, size, POINTS_PER_TILE_PIXEL);
        expect(instances, `${String(count)} in ${size.join("x")}`).toBeLessThanOrEqual(Math.max(1, size[0] * size[1] * POINTS_PER_TILE_PIXEL));
        /* The last element drawn is one the set has; the next one along is not. */
        expect((instances - 1) * stride).toBeLessThan(count);
        expect(instances * stride).toBeGreaterThanOrEqual(count);
      }
    }
  });
});

describe("T1919b: a pointset tile's vertex count", () => {
  it("the plan states a 1,000,000-point node's tile at a quarter of the set in a 16:9 project", () => {
    const plan = compilePoints(1_000_000, { width: 1920, height: 1080 });
    expect(plan.ok).toBe(true);
    const row = plan.outputs.find((output) => output.nodeId === "gen");
    expect(row?.size).toEqual([384, 216]);
    const splat = splatOf(row?.synthesis?.passes ?? []);
    /* 384 x 216 x 4 = 331,776 points of room; 1,000,000 fits at every 4th. */
    expect(splat.uniforms?.["stride"]).toBe(4);
    expect(splat.instances).toBe(250_000);
    expect((splat.instances as number) * POINTS_PREVIEW_VERTEX_COUNT).toBe(1_500_000);
    expect(row?.synthesis?.density).toEqual([{ passId: splat.id, count: 1_000_000, perPixel: 4, stride: { uniform: "stride", component: 0 } }]);
  });

  it("the tile that is granted draws its own share: fewer in a small tile, the whole set in one zoomed up", () => {
    const plan = compilePoints(1_000_000, { width: 1920, height: 1080 });
    /* The base tile at device pixel ratio 1: 192 x 108 x 4 = 82,944 of room, every 13th point. */
    const small = splatOf(programFor(plan, [192, 108]).passes);
    expect([small.uniforms?.["stride"], small.instances]).toEqual([13, 76_924]);
    /* The top of the zoom ladder: 2592 x 1458 x 4 is room for fifteen million. */
    const zoomed = splatOf(programFor(plan, [2592, 1458]).passes);
    expect([zoomed.uniforms?.["stride"], zoomed.instances]).toEqual([1, 1_000_000]);
  });

  it("a set the tile has room for is drawn whole, as it was", () => {
    const plan = compilePoints(4096, { width: 1920, height: 1080 });
    const splat = splatOf(programFor(plan, [192, 108]).passes);
    expect([splat.uniforms?.["stride"], splat.instances]).toEqual([1, 4096]);
  });
});
