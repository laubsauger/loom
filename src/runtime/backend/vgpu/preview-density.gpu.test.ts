import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import { pointsPreviewResourceId } from "../../../compiler/resources.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { CURVE_TEST_REGISTRY, curveEdge, curveGraph, curveNode } from "../../../nodes/definitions/curve-test-support.ts";
import { LINES_PER_TILE_PIXEL, POINTS_PER_TILE_PIXEL, previewStride } from "../../previews/density.ts";
import { probeDawn } from "./node-gpu-host.ts";
import { capturingHost, drawSynthesizedPreview } from "./preview-synthesis-fixture.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";

/**
 * T1919b on a real device: a tile that draws every N-th point of a large set is still the
 * picture of the node.
 *
 * The same pointset is drawn into the same tile twice by the preview program: once whole
 * (the row with its cap taken off, which is the draw a tile made before the cap) and once
 * as the tile draws it now. What a tile is read for is WHERE the points are, so the
 * measure is the silhouette: the pixels carrying ink.
 *
 * The small-set half (the cap does not bite, the bytes are what they were) is
 * `points-preview.gpu.test.ts`, whose single-point texel is predicted from the shader's
 * own arithmetic and did not move.
 */

const TILE = 96;
const COUNT = 400_000;
/** A pixel carries ink when its red byte is over a tenth of full: one disc's edge does not count. */
const INK = 26;

describe("T1919b: a capped pointset tile on Dawn", () => {
  it("400,000 points drawn as every 11th cover the pixels the whole set covers", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const plan = compileGraph({
      graph: {
        revision: 1,
        nodes: { gen: { id: "gen", type: "pointTorus", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: COUNT } } },
        edges: {},
        groups: {},
      },
      settings: {
        outputResolution: { width: 64, height: 64 },
        workingFormat: "rgba8unorm",
        randomSeed: 7,
        previewLongEdge: 192,
        previewFps: 20,
        limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
      },
      registry: createNodeRegistry(allNodeDefinitions).view(),
      capabilities: {
        tier: "B",
        features: [],
        formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
        timestampQuery: false,
        limits: { maxTextureDimension2D: 8192 },
      },
      sinks: [{ nodeId: "gen", portId: "out", kind: "preview" }],
    });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    /* The premise: in this tile the cap bites, eleven-fold. */
    expect(previewStride(COUNT, [TILE, TILE], POINTS_PER_TILE_PIXEL)).toEqual({ stride: 11, instances: 36_364 });

    const { host, session } = capturingHost();
    const backend = createVgpuBackend({ host });
    const errors: string[] = [];
    backend.onDiagnostic((d) => {
      if (d.severity === "error") errors.push(`${d.code}: ${d.message}`);
    });
    try {
      await backend.initialize({});
      const compiled = await backend.compile(plan);
      backend.render(compiled, {
        frame: { timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 7 },
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [64, 64],
      });
      const device = session()?.gpu.gpu as unknown as GPUDevice;
      const previewId = pointsPreviewResourceId("gen", "out");
      const draw = async (outputs: typeof plan.outputs): Promise<Uint8Array> => {
        const handle = drawSynthesizedPreview({ backend, device, outputs, nodeId: "gen", portId: "out", tileEdge: TILE });
        await device.queue.onSubmittedWorkDone();
        const bytes = (await backend.readOutput(previewId)).bytes.slice();
        handle.dispose();
        return bytes as Uint8Array;
      };

      /* The whole set: the row as the compiler states it (its nominal tile has room for
         all 400,000), with nothing to restate it against the tile that is drawn. */
      const whole = await draw(
        plan.outputs.map((row) => {
          if (row.synthesis === undefined) return row;
          const { density: _density, ...uncapped } = row.synthesis;
          return { ...row, synthesis: uncapped };
        }),
      );
      const capped = await draw(plan.outputs);
      expect(errors).toEqual([]);

      let inkWhole = 0;
      let inkBoth = 0;
      let inkCappedOnly = 0;
      for (let index = 0; index < whole.length; index += 4) {
        const a = (whole[index] ?? 0) >= INK;
        const b = (capped[index] ?? 0) >= INK;
        if (a) inkWhole += 1;
        if (a && b) inkBoth += 1;
        if (b && !a) inkCappedOnly += 1;
      }
      /* The torus is a real share of the tile, or the ratios below measure nothing. */
      expect(inkWhole).toBeGreaterThan(TILE * TILE * 0.1);
      /* A subset of the points puts ink nowhere the whole set does not. */
      expect(inkCappedOnly).toBe(0);
      /* And it keeps the silhouette: at least 99 of every 100 inked pixels (measured 0.9987 on Metal, 2026-12-01; a draw of the first 36,364 points instead keeps about a tenth). */
      expect(inkBoth / inkWhole).toBeGreaterThanOrEqual(0.99);
    } finally {
      backend.dispose();
    }
  }, 60_000);

  it("4,096 lines drawn as every 4th, each 4 times as wide, cover the pixels the whole set covers", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const ROWS = 4096;
    const EDGE = 64;
    /* A sheet of 4,096 lines of three points, one under the other (a grid's rows are lines),
       in a project whose tiles are 64 pixels: room for 1,024 lines, at one to four pixels. */
    const plan = compileGraph({
      graph: curveGraph(
        [
          curveNode("grid_coat", "pointGrid", { cols: 3, rows: ROWS, count: ROWS * 3, sizeX: 1.5, sizeY: 1.5 }),
          curveNode("material_coat", "materialUnlit"),
          curveNode("geometry_coat", "geometry", { mode: "lines", material: "material_coat", scale: 0.0005, minPixelWidth: 0.5 }),
        ],
        [curveEdge(["grid_coat", "out"], ["geometry_coat", "points"])],
      ),
      settings: {
        outputResolution: { width: 64, height: 64 },
        workingFormat: "rgba8unorm",
        randomSeed: 7,
        previewLongEdge: EDGE / 2,
        previewFps: 20,
        limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
      },
      registry: CURVE_TEST_REGISTRY,
      capabilities: {
        tier: "B",
        features: [],
        formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
        timestampQuery: false,
        limits: { maxTextureDimension2D: 8192 },
      },
      sinks: [{ nodeId: "geometry_coat", portId: "out", kind: "preview" }],
    });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(previewStride(ROWS, [EDGE, EDGE], LINES_PER_TILE_PIXEL)).toEqual({ stride: 4, instances: 1024 });

    const { host, session } = capturingHost();
    const backend = createVgpuBackend({ host });
    const errors: string[] = [];
    backend.onDiagnostic((d) => {
      if (d.severity === "error") errors.push(`${d.code}: ${d.message}`);
    });
    try {
      await backend.initialize({});
      const compiled = await backend.compile(plan);
      backend.render(compiled, {
        frame: { timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 7 },
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [64, 64],
      });
      const device = session()?.gpu.gpu as unknown as GPUDevice;
      const row = plan.outputs.find((output) => output.nodeId === "geometry_coat" && output.portId === "out");
      expect(row?.synthesis?.density?.length).toBe(1);
      const draw = async (outputs: typeof plan.outputs): Promise<Uint8Array> => {
        const handle = drawSynthesizedPreview({ backend, device, outputs, nodeId: "geometry_coat", portId: "out", tileEdge: EDGE });
        await device.queue.onSubmittedWorkDone();
        const bytes = (await backend.readOutput(handle.previewId)).bytes.slice();
        handle.dispose();
        return bytes as Uint8Array;
      };
      /* The whole set through the same shader: room for every line, so a stride of 1 and no widening. */
      const whole = await draw(
        plan.outputs.map((entry) =>
          entry.synthesis?.density === undefined
            ? entry
            : { ...entry, synthesis: { ...entry.synthesis, density: entry.synthesis.density.map((cap) => ({ ...cap, perPixel: ROWS })) } },
        ),
      );
      const capped = await draw(plan.outputs);
      expect(errors).toEqual([]);

      /* The backdrop is one flat colour: a pixel carries the coat when it is not that. */
      const ink = (bytes: Uint8Array, index: number): number =>
        Math.abs((bytes[index] ?? 0) - (bytes[0] ?? 0)) + Math.abs((bytes[index + 1] ?? 0) - (bytes[1] ?? 0)) + Math.abs((bytes[index + 2] ?? 0) - (bytes[2] ?? 0));
      let massWhole = 0;
      let massCapped = 0;
      let inkWhole = 0;
      let inkOutside = 0;
      for (let index = 0; index < whole.length; index += 4) {
        const a = ink(whole, index);
        const b = ink(capped, index);
        massWhole += a;
        massCapped += b;
        if (a > 0) inkWhole += 1;
        if (b > 0 && a === 0) inkOutside += 1;
      }
      /* The sheet is a real share of the tile (measured: 557 of 4,096 pixels). */
      expect(inkWhole).toBeGreaterThan(400);
      /* Every fourth line puts ink nowhere the whole sheet does not. */
      expect(inkOutside).toBe(0);
      /* And as much of it: the summed difference from the backdrop is within 2 in 100
         (measured 229,770 against 230,598 on Metal, 2026-12-01; the first 1,024 lines
         instead are the top quarter of the sheet). */
      expect(Math.abs(massCapped / massWhole - 1)).toBeLessThan(0.02);
    } finally {
      backend.dispose();
    }
  }, 60_000);
});
