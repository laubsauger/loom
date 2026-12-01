import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { effectiveParameterSchema } from "../../domain/parameters/resolve.ts";
import type { BackendCapabilities } from "../../domain/types/backend.ts";
import { MAX_POINT_COUNT, MAX_STORAGE_BUFFER_BINDING_BYTES, POINT_COUNT_SLIDER_TRAVEL, packedBytes } from "../../points/packing.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1894b — WHAT BOUNDS A POINTSET, through the real compiler and the real registry.
 *
 * Until this row every point node carried `max: 1_000_000` on its Capacity, a slider range
 * copied from the first point nodes and read ever after as "the engine's pointset ceiling".
 * Nobody derived it, and it refused 150,000 hairs of 8 points before any device was asked.
 * The owner's ruling: a limit is what the device reports or what a test has shown to break,
 * and one generous sanity ceiling so nobody types 200,000,000. So there are two bounds and
 * the tighter one answers:
 *
 *  - BYTES, derived: one packed buffer against what the device GRANTS, refused by the
 *    compiler with the attribute that costs most and the count that fits. Inside the grant
 *    and over the WebGPU baseline it compiles, with a warning that it is not portable.
 *  - `MAX_POINT_COUNT`, the sanity ceiling, in one place.
 *
 * And a third that the measurement found: a kernel dispatches along one dimension, so a
 * count past 64 x `maxComputeWorkgroupsPerDimension` cannot run. Before this row that was a
 * throw inside the frame; it is refused at compile by the limit's name.
 *
 * Every refusal below is asserted WITH the case beside it that must not be refused.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

const SETTINGS = {
  outputResolution: { width: 64, height: 64 },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

/** A device that reports no storage limits: the compiler falls back to the WebGPU baseline. */
const UNREPORTED = { maxTextureDimension2D: 8192 };
/** What Dawn on Metal granted on the M3 Max this was measured on (2026-12-01), when asked. */
const GENEROUS = { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 4_294_967_295, maxBufferSize: 4_294_967_295, maxComputeWorkgroupsPerDimension: 65_535 };

const capabilities = (limits: Record<string, number>): BackendCapabilities => ({
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits,
});

const node = (id: string, type: string, parameters: Record<string, unknown> = {}) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id });
const edge = (id: string, source: [string, string], target: [string, string]) => ({ id, source: { nodeId: source[0], portId: source[1] }, target: { nodeId: target[0], portId: target[1] } });

/** position 16, tint 16, uv 8, age 4: 44 bytes a point, and two attributes tie for the widest. */
const MIXED = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "tint", type: "vec4f", default: [1, 1, 1, 1] },
  { name: "uv", type: "vec2f", default: [0, 0] },
  { name: "age", type: "f32", default: [0] },
]);
const MIXED_STRIDES = [16, 16, 8, 4];
const POSITION_ONLY = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
const KEEP = "fn process(p: Point, ctx: PointCtx) -> Point {\n  return p;\n}";

/** A kernel carrying `attributes` at `capacity`, and a draw that binds a region of its buffer. */
function kernelGraph(capacity: number, attributes: string) {
  return {
    revision: 1,
    nodes: {
      kernel_cloud: node("kernel_cloud", "pointKernel", { capacity, attributes, kernel: KEEP }),
      points_draw: node("points_draw", "renderPoints", { count: 16, sizePixels: 2 }),
      output_out: node("output_out", "output", {}),
    },
    edges: {
      e1: edge("e1", ["kernel_cloud", "out"], ["points_draw", "points"]),
      e2: edge("e2", ["points_draw", "out"], ["output_out", "input"]),
    },
    groups: {},
  };
}

function gridGraph(count: number) {
  return {
    revision: 1,
    nodes: {
      grid_seed: node("grid_seed", "pointGrid", { cols: 64, rows: 64, count }),
      points_draw: node("points_draw", "renderPoints", { count: 16, sizePixels: 2 }),
      output_out: node("output_out", "output", {}),
    },
    edges: { e1: edge("e1", ["grid_seed", "out"], ["points_draw", "points"]), e2: edge("e2", ["points_draw", "out"], ["output_out", "input"]) },
    groups: {},
  };
}

function compile(graph: unknown, limits: Record<string, number>) {
  const plan = compileGraph({ graph: graph as never, settings: SETTINGS, registry, capabilities: capabilities(limits) });
  const said = (severity: string) => plan.diagnostics.filter((diagnostic) => diagnostic.severity === severity).map(({ code, message, suggestion, nodeId }) => ({ code, message, suggestion, nodeId }));
  return { plan, errors: said("error"), warnings: said("warning") };
}

/** The bytes the plan allocates for one half of a node's packed point storage. */
function halfBytes(plan: ReturnType<typeof compile>["plan"], nodeId: string): number {
  const resource = (plan.resources as unknown as ReadonlyArray<{ id: string; stride?: number; capacity?: number }>).find((entry) => entry.id === pointStorageId(nodeId));
  return (resource?.stride ?? 0) * (resource?.capacity ?? 0);
}

describe("the old million is gone (T1894b)", () => {
  it("a Capacity typed above the slider's travel is the capacity that is allocated", () => {
    // Before: `range: "bounded"` at 1,000,000 clamped a typed 2,000,000 to the million.
    const count = 2 * POINT_COUNT_SLIDER_TRAVEL;
    const grid = compile(gridGraph(count), UNREPORTED);
    expect(grid.errors).toEqual([]);
    expect(halfBytes(grid.plan, "grid_seed")).toBe(16 * count);

    const kernel = compile(kernelGraph(count, MIXED), UNREPORTED);
    expect(kernel.errors).toEqual([]);
    expect(halfBytes(kernel.plan, "kernel_cloud")).toBe(packedBytes(MIXED_STRIDES, count));
  });

  it("every parameter that is a point count takes a typed value up to the ceiling: none clamps at its maximum", () => {
    /* From the registry, so the next point node is held to it by existing. A count
       parameter is one whose slider travels to POINT_COUNT_SLIDER_TRAVEL; `bounded` there
       is the copied million coming back. */
    const counts = allNodeDefinitions.flatMap((definition) =>
      Object.entries(effectiveParameterSchema(definition, {})).flatMap(([key, parameter]) =>
        parameter.type === "number" && parameter.max === POINT_COUNT_SLIDER_TRAVEL ? [`${definition.type}.${key}: ${parameter.range ?? "bounded"}`] : [],
      ),
    );
    expect(counts.filter((entry) => !entry.endsWith(": floor"))).toEqual([]);
    // Non-vacuity: these are the parameters the row traced the million to.
    expect(counts).toEqual(expect.arrayContaining(["pointKernel.capacity: floor", "pointKernelAdvanced.capacity: floor", "pointGrid.count: floor", "renderPoints.count: floor", "pointResample.count: floor", "pointResample.maxPoints: floor", "pointTopology.cols: floor"]));
  });
});

describe("the byte budget is the device's, refused once with what to do (T1894b)", () => {
  const FITS_BASELINE = 3_050_400;

  it("over the budget: bytes needed, bytes allowed, the attributes that cost most, and the count that fits", () => {
    const { errors } = compile(kernelGraph(4_000_000, MIXED), UNREPORTED);
    expect(errors).toEqual([
      {
        code: "compiler/storage-budget",
        nodeId: "kernel_cloud",
        message:
          'Node "kernel_cloud": 4 attributes at 4000000 points need 167.8 MiB of point storage in one buffer; the WebGPU baseline maxStorageBufferBindingSize is 128.0 MiB, and this device did not report its own. "position" and "tint" cost most, 16 bytes each of the 44 a point. This schema fits 3050400 points.',
        suggestion: "Lower the count to 3050400 or fewer, or carry fewer attributes.",
      },
    ]);
  });

  it("the count it names fits, and one point more does not", () => {
    expect(packedBytes(MIXED_STRIDES, FITS_BASELINE)).toBeLessThanOrEqual(MAX_STORAGE_BUFFER_BINDING_BYTES);
    expect(packedBytes(MIXED_STRIDES, FITS_BASELINE + 1)).toBeGreaterThan(MAX_STORAGE_BUFFER_BINDING_BYTES);
    expect(compile(kernelGraph(FITS_BASELINE, MIXED), UNREPORTED).errors).toEqual([]);
    expect(compile(kernelGraph(FITS_BASELINE + 1, MIXED), UNREPORTED).errors.map((entry) => entry.code)).toEqual(["compiler/storage-budget"]);
  });

  it("counts what the node holds and does not publish: an advanced kernel's flags are in the count that fits", () => {
    /* position 16, velocity 16, id 4 are published; the lifecycle flags, 4 more, are not.
       Priced from the published three (36 bytes) the refusal would name 3,728,268 points,
       which does not fit. */
    const advanced = (capacity: number) => ({
      revision: 1,
      nodes: {
        kernel_sim: node("kernel_sim", "pointKernelAdvanced", { capacity }),
        points_draw: node("points_draw", "renderPoints", { count: 16, sizePixels: 2 }),
        output_out: node("output_out", "output", {}),
      },
      edges: { e1: edge("e1", ["kernel_sim", "out"], ["points_draw", "points"]), e2: edge("e2", ["points_draw", "out"], ["output_out", "input"]) },
      groups: {},
    });
    const fits = 3_355_440;
    expect(packedBytes([16, 16, 4, 4], fits)).toBeLessThanOrEqual(MAX_STORAGE_BUFFER_BINDING_BYTES);
    expect(packedBytes([16, 16, 4, 4], fits + 1)).toBeGreaterThan(MAX_STORAGE_BUFFER_BINDING_BYTES);
    expect(compile(advanced(4_000_000), UNREPORTED).errors).toEqual([
      {
        code: "compiler/storage-budget",
        nodeId: "kernel_sim",
        message:
          'Node "kernel_sim": 3 attributes and 4 bytes a point of the node\'s own at 4000000 points need 152.6 MiB of point storage in one buffer; the WebGPU baseline maxStorageBufferBindingSize is 128.0 MiB, and this device did not report its own. "position" and "velocity" cost most, 16 bytes each of the 40 a point. This schema fits 3355440 points.',
        suggestion: "Lower the count to 3355440 or fewer, or carry fewer attributes.",
      },
    ]);
    expect(compile(advanced(fits), UNREPORTED).errors).toEqual([]);
    expect(compile(advanced(fits + 1), UNREPORTED).errors.map((entry) => entry.code)).toEqual(["compiler/storage-budget"]);
  });

  it("a device that grants more runs it, and says the project is not portable", () => {
    const { plan, errors, warnings } = compile(kernelGraph(4_000_000, MIXED), GENEROUS);
    expect(errors).toEqual([]);
    expect(plan.ok).toBe(true);
    expect(halfBytes(plan, "kernel_cloud")).toBe(packedBytes(MIXED_STRIDES, 4_000_000));
    expect(warnings).toEqual([
      {
        code: "compiler/storage-not-portable",
        nodeId: "kernel_cloud",
        message:
          'Node "kernel_cloud": 4 attributes at 4000000 points need 167.8 MiB of point storage in one buffer. It runs here: this device\'s maxStorageBufferBindingSize is 4096.0 MiB. The WebGPU baseline guarantees 128.0 MiB, so this project will not open on a device that grants only the baseline. "position" and "tint" cost most, 16 bytes each of the 44 a point. The baseline fits 3050400 points of this schema.',
        suggestion: "Keep it if the project only runs on devices like this one; 3050400 points or fewer open everywhere.",
      },
    ]);
    // Inside the baseline there is nothing to say, on either device.
    expect(compile(kernelGraph(FITS_BASELINE, MIXED), GENEROUS).warnings).toEqual([]);
  });

  it("a stricter device lowers it, by the limit that binds: the binding size, or the buffer size", () => {
    const binding = compile(kernelGraph(2_000_000, POSITION_ONLY), { ...GENEROUS, maxStorageBufferBindingSize: 16_777_216 });
    // ONE refusal: the kernel and the draw each bind a region of the refused buffer, and the per-binding row stays quiet about it.
    expect(binding.errors).toEqual([
      {
        code: "compiler/storage-budget",
        nodeId: "kernel_cloud",
        message:
          'Node "kernel_cloud": 1 attribute at 2000000 points need 30.5 MiB of point storage in one buffer; this device\'s maxStorageBufferBindingSize is 16.0 MiB. "position" is all of it, 16 bytes a point. This schema fits 1048576 points.',
        suggestion: "Lower the count to 1048576 or fewer, or carry fewer attributes.",
      },
    ]);
    const buffer = compile(kernelGraph(2_000_000, POSITION_ONLY), { ...GENEROUS, maxBufferSize: 8_388_608 });
    expect(buffer.errors.map((entry) => entry.message)).toEqual([
      'Node "kernel_cloud": 1 attribute at 2000000 points need 30.5 MiB of point storage in one buffer; this device\'s maxBufferSize is 8.0 MiB. "position" is all of it, 16 bytes a point. This schema fits 524288 points.',
    ]);
    expect(compile(kernelGraph(1_048_576, POSITION_ONLY), { ...GENEROUS, maxStorageBufferBindingSize: 16_777_216 }).errors).toEqual([]);
  });
});

describe("the sanity ceiling refuses by name (T1894b)", () => {
  it("one point over MAX_POINT_COUNT is refused by the producer, once, whatever the device grants", () => {
    const sentence = `${MAX_POINT_COUNT + 1} points are over the ${MAX_POINT_COUNT} points one pointset may hold (the sanity ceiling, MAX_POINT_COUNT). Lower the count.`;
    const grid = compile(gridGraph(MAX_POINT_COUNT + 1), GENEROUS).errors.filter((entry) => entry.nodeId === "grid_seed");
    expect(grid).toEqual([{ code: "node.points.capacity", nodeId: "grid_seed", message: `Node "grid_seed": ${sentence}`, suggestion: undefined }]);
    const kernel = compile(kernelGraph(MAX_POINT_COUNT + 1, POSITION_ONLY), GENEROUS).errors.filter((entry) => entry.nodeId === "kernel_cloud");
    expect(kernel.map((entry) => [entry.code, entry.message])).toEqual([["node.points.capacity", `Node "kernel_cloud": ${sentence}`]]);
  });

  it("at the ceiling the producer does not refuse: what stops it there is the dispatch, by its own name", () => {
    const { errors } = compile(gridGraph(MAX_POINT_COUNT), GENEROUS);
    expect(errors.map((entry) => entry.code)).toEqual(["compiler/dispatch-budget"]);
  });
});

describe("a dispatch wider than one dimension allows is refused at compile (T1894b)", () => {
  const REACH = 64 * 65_535;

  it("64 threads a group by 65,535 groups compiles; one point more is refused with the count that fits", () => {
    expect(compile(gridGraph(REACH), GENEROUS).errors).toEqual([]);
    expect(compile(gridGraph(REACH + 1), GENEROUS).errors).toEqual([
      {
        code: "compiler/dispatch-budget",
        nodeId: "grid_seed",
        message:
          'Pass "grid_seed#grid_seed:generate" dispatches 65536 workgroups along one dimension; this device\'s maxComputeWorkgroupsPerDimension is 65535. At 64 to a workgroup that is 4194240 points in one pass.',
        suggestion: "Lower the point count to 4194240 or fewer: a kernel dispatches along one dimension only.",
      },
    ]);
  });

  it("reads the baseline when the device reports none, and a larger limit when it reports one", () => {
    expect(compile(gridGraph(REACH + 1), UNREPORTED).errors.map((entry) => entry.message)).toEqual([
      'Pass "grid_seed#grid_seed:generate" dispatches 65536 workgroups along one dimension; the WebGPU baseline maxComputeWorkgroupsPerDimension is 65535, and this device did not report its own. At 64 to a workgroup that is 4194240 points in one pass.',
    ]);
    expect(compile(gridGraph(REACH + 1), { ...GENEROUS, maxComputeWorkgroupsPerDimension: 131_070 }).errors).toEqual([]);
  });
});
