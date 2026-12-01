import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { MAX_STORAGE_BUFFER_BINDING_BYTES, packedBytes } from "../../points/packing.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1894b ON A REAL DEVICE: a pointset above the old million compiles, runs and draws.
 *
 * The million was a slider range every point node copied. These are the two things it kept
 * from ever being run, each read back by value (§V147: every expectation below is exact in
 * f32, and derived from the slot index):
 *
 *  1. TWO MILLION POINTS, kernel and draw. Slots 0, 2^20 + 1 and the last one hold what
 *     their index says, and the draw reaches the half of the cloud past the old ceiling:
 *     drawn up to slot 2^20 that half's pixel is the background's.
 *  2. A SCHEMA OVER THE WEBGPU BASELINE, on a device that grants more. Three million points
 *     of 64 bytes are 183 MiB in one buffer, against the baseline's 128. The compile is
 *     given THIS device's limits (what `DESIRED_LIMITS` now asks the adapter for), says the
 *     project is not portable, and the kernel's last slot reads back right from the far end
 *     of that buffer.
 *
 * Dawn is required and never skipped.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();
const SIZE = 64;
const TWO_TO_THE_20 = 1_048_576;

const SETTINGS = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 2_147_483_648, memoryBudgetBytes: 17_179_869_184 },
} as never;

const node = (id: string, type: string, parameters: Record<string, unknown> = {}) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id });
const edge = (id: string, source: [string, string], target: [string, string]) => ({ id, source: { nodeId: source[0], portId: source[1] }, target: { nodeId: target[0], portId: target[1] } });

const schema = (extra: number): string =>
  JSON.stringify([
    { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
    ...Array.from({ length: extra }, (_unused, index) => ({ name: `a${index}`, type: "vec4f", default: [0, 0, 0, 0] })),
  ]);

/**
 * Slots up to 2^20 sit at x = -0.5, the rest at x = +0.5, and z carries the slot's own
 * index (exact in f32 below 2^24). Every extra attribute carries the index again, so the
 * LAST region of the packed buffer is checked as well as the first.
 */
const kernel = (extra: number): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let side = select(-0.5, 0.5, ctx.index > ${TWO_TO_THE_20}u);
  q.position = vec3f(side, 0.0, f32(ctx.index) / 16777216.0);
${Array.from({ length: extra }, (_unused, index) => `  q.a${index} = vec4f(f32(ctx.index), ${index}.0, 0.0, 0.0);`).join("\n")}
  return q;
}`;

function graph(capacity: number, extra: number, drawn: number) {
  return {
    revision: 1,
    nodes: {
      kernel_cloud: node("kernel_cloud", "pointKernel", { capacity, attributes: schema(extra), kernel: kernel(extra) }),
      points_draw: node("points_draw", "renderPoints", { count: drawn, sizePixels: 4 }),
      output_out: node("output_out", "output", {}),
    },
    edges: { e1: edge("e1", ["kernel_cloud", "out"], ["points_draw", "points"]), e2: edge("e2", ["points_draw", "out"], ["output_out", "input"]) },
    groups: {},
  };
}

interface Rendered {
  readonly words: Uint32Array;
  readonly floats: Float32Array;
  readonly pixel: (x: number, y: number) => number[];
  readonly warnings: ReadonlyArray<{ code: string; message: string }>;
  readonly granted: Record<string, number>;
}

async function render(capacity: number, extra: number, drawn: number): Promise<Rendered> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const errors: string[] = [];
  backend.onDiagnostic((diagnostic) => {
    if (diagnostic.severity === "error") errors.push(`${diagnostic.code}: ${diagnostic.message}`);
  });
  try {
    await backend.initialize({});
    // The device's OWN report: the byte budget is what this device granted, not the baseline.
    const capabilities = backend.capabilities;
    if (capabilities === undefined || capabilities === null) throw new Error("the backend reported no capabilities after initialize()");
    const plan = compileGraph({ graph: graph(capacity, extra, drawn) as never, settings: SETTINGS, registry, capabilities: capabilities as never });
    expect(plan.diagnostics.filter((diagnostic) => diagnostic.severity === "error")).toEqual([]);
    const compiled = await backend.compile(plan);
    backend.render(compiled, {
      frame: { timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 7 },
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [SIZE, SIZE],
    });
    expect(errors).toEqual([]);
    const raw = await backend.readBuffer(pointStorageId("kernel_cloud"));
    const frame = plan.outputs.find((output) => output.nodeId === "output_out") ?? plan.outputs[0];
    const image = await backend.readOutput(frame?.resourceId ?? "");
    expect(errors).toEqual([]);
    return {
      words: new Uint32Array(raw),
      floats: new Float32Array(raw),
      pixel: (x, y) => [...image.bytes.subarray(y * image.rowStride + x * 4, y * image.rowStride + x * 4 + 4)],
      warnings: plan.diagnostics.filter((diagnostic) => diagnostic.severity === "warning").map(({ code, message }) => ({ code, message })),
      granted: (capabilities as { limits: Record<string, number> }).limits,
    };
  } finally {
    backend.dispose();
  }
}

/** Slot `index` of the position region, which is first in the packed buffer: four floats a slot. */
const positionAt = (floats: Float32Array, index: number): number[] => [...floats.subarray(index * 4, index * 4 + 3)];
const expected = (index: number): number[] => [index > TWO_TO_THE_20 ? 0.5 : -0.5, 0, index / 16_777_216];

/** The pixel a point at clip x lands in: the centre row, a quarter or three quarters across. */
const LEFT = [SIZE / 4, SIZE / 2] as const;
const RIGHT = [(3 * SIZE) / 4, SIZE / 2] as const;
const CORNER = [1, 1] as const;

describe("a pointset above the old million, on Dawn (T1894b)", () => {
  const COUNT = 2_000_000;

  it("two million points: the kernel writes every slot, and the draw reaches the ones past 2^20", async () => {
    const all = await render(COUNT, 0, COUNT);
    expect(all.floats.length).toBe((packedBytes([16], COUNT) / 4));
    for (const slot of [0, TWO_TO_THE_20, TWO_TO_THE_20 + 1, COUNT - 1]) {
      expect(positionAt(all.floats, slot), `slot ${slot}`).toEqual(expected(slot));
    }
    const background = all.pixel(...CORNER);
    expect(all.pixel(...LEFT)).not.toEqual(background);
    // The far half is drawn exactly as the near half is.
    expect(all.pixel(...RIGHT)).toEqual(all.pixel(...LEFT));

    // The draw stopped at slot 2^20, where every point is still on the left: the right is background.
    const near = await render(COUNT, 0, TWO_TO_THE_20 + 1);
    expect(near.pixel(...LEFT)).toEqual(all.pixel(...LEFT));
    expect(near.pixel(...RIGHT)).toEqual(background);
  });

  it("three million points of 64 bytes: over the baseline, inside what this device grants, and right at the far end", async () => {
    const CAPACITY = 3_000_000;
    const EXTRA = 3;
    const bytes = packedBytes([16, 16, 16, 16], CAPACITY);
    expect(bytes).toBeGreaterThan(MAX_STORAGE_BUFFER_BINDING_BYTES);

    const run = await render(CAPACITY, EXTRA, 16);
    // The device was ASKED, and granted more than the floor: without the ask this is the baseline and the compile above refuses.
    expect(Math.min(run.granted["maxStorageBufferBindingSize"] ?? 0, run.granted["maxBufferSize"] ?? 0)).toBeGreaterThanOrEqual(bytes);
    expect(run.warnings.map((warning) => warning.code)).toEqual(["compiler/storage-not-portable"]);
    expect(run.warnings[0]?.message).toContain("this project will not open on a device that grants only the baseline");

    expect(run.words.byteLength).toBe(bytes);
    // Regions are packed in schema order, each 16 bytes a slot and 256-aligned (3,000,000 x 16 is): a2 is the fourth.
    const lastRegion = (3 * CAPACITY * 16) / 4;
    for (const slot of [0, TWO_TO_THE_20 + 1, CAPACITY - 1]) {
      expect(positionAt(run.floats, slot), `position of slot ${slot}`).toEqual(expected(slot));
      expect([...run.floats.subarray(lastRegion + slot * 4, lastRegion + slot * 4 + 4)], `a2 of slot ${slot}`).toEqual([slot, 2, 0, 0]);
    }
  });
});
