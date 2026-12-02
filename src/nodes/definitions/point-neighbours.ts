import type { CompiledNodeDescription, ScratchRequest } from "../../domain/types/node-definition.ts";
import type { ParameterSchema, ParameterValue } from "../../domain/types/parameters.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { ATTRIBUTE_STRIDES, type PointAttributeSchema } from "../../points/attributes.ts";
import { kernelCallsNeighbours } from "../../points/codegen.ts";
import {
  NBR_DEFAULT_GRID,
  NBR_GRID_SIZES,
  nbrBuckets,
  nbrIndexWords,
  nbrScanBlocks,
  nbrWorkWords,
  type KernelNeighbourRequest,
  type KernelNeighboursOff,
} from "../../points/neighbours.ts";
import {
  NBR_WORKGROUP,
  nbrClearWgsl,
  nbrCountWgsl,
  nbrRankWgsl,
  nbrScanAddWgsl,
  nbrScanBlocksWgsl,
  nbrScanTopWgsl,
  nbrScatterWgsl,
} from "../shaders/neighbours.wgsl.ts";
import { readNumber } from "./parameter-readers.ts";
import type { KernelStoragePlan } from "./point-storage.ts";
import { storedStaticValue } from "../../domain/parameters/slots.ts";

/**
 * T1946b — A POINT KERNEL'S NEIGHBOUR GRID, at the node seam: its three parameters, the
 * passes that build it before the kernel's first run of the frame, and the buffers they write.
 * The layout is `src/points/neighbours.ts`, the passes `src/nodes/shaders/neighbours.wgsl.ts`,
 * the reasoning `docs/neighbour-grid-design-2026-12-02.md`.
 *
 * It is the kernel's own, not a node of its own, because every kernel that wants it queries
 * ITS OWN points (the pom-pom's spheres, strips against strips, cables): a separate node fed
 * the kernel's output and feeding the kernel would be a cycle. Built from the half `pointAt`
 * reads, before run 0, it holds where every point was at the start of the frame.
 */

const INDEX_KEY = "neighbours";
const WORK_KEY = "neighboursWork";

/** T1980b: what the three below say while Neighbours is Off. */
const whileOff = (values: Readonly<Record<string, ParameterValue>>): string | null =>
  values["neighbours"] === false ? "Neighbours is Off: no grid is built." : null;

/** The grid's parameters, shown on a kernel that calls the helpers (or that stored one). */
export const NEIGHBOUR_PARAMETERS: ParameterSchema = {
  /*
   * T1980b — THE GRID'S STRUCTURAL OFF. Use is detected from the kernel's text, so a kernel
   * whose queries sit behind a value at 0 still built the grid every frame (seven passes, up to
   * 0.1 ms). Off drops the passes and the buffers from the plan, as Build Once drops a Mesh
   * SDF's (T1966b), and the helpers walk nothing. A switch rather than a cell of 0: the cell is
   * a per-frame value that may follow a size, and a value that changed the plan at one point
   * would recompile on every frame it crossed it.
   */
  neighbours: {
    type: "boolean",
    label: "Neighbours",
    default: true,
    compileTime: true,
    description:
      "On: the node builds the neighbour grid at the start of every frame. Off: no grid is built or held, nbrQuery walks nothing, nbrCount() reads 0 and nbrCellSize() 0, and the kernel costs what it would without the helpers. For a kernel whose neighbour search is a mode (contact a look switches off): a grid behind a parameter at 0 is still built, this switch is what stops it. Switching it is a recompile, as any structural parameter is: store it in a preset, do not drive it per frame.",
  },
  neighbourCell: {
    type: "number",
    label: "Neighbour Cell",
    default: 0.1,
    min: 0.001,
    max: 1,
    range: "floor",
    step: 0.001,
    description:
      "The neighbour grid's cell, in metres: the grid sorts this kernel's points into cubes this size at the start of every frame, and nbrQuery(p, r) walks the cubes round p that reach r. Any radius is answered exactly; the cell sets the cost: about the largest radius the kernel asks for is quickest (a 3 × 3 × 3 box of cells). A per-frame value, so it can follow a size.",
    inactiveWhen: whileOff,
  },
  neighbourGrid: {
    type: "enum",
    label: "Neighbour Grid",
    default: String(NBR_DEFAULT_GRID),
    options: NBR_GRID_SIZES.map((size) => ({ value: String(size), label: `${size}³` })),
    compileTime: true,
    description:
      "Buckets along each side of the neighbour grid. Space is not bounded: cells repeat every this many along each axis (a cell and the one this many cells away share a bucket), which costs a query extra points to test, never a missed one. Choose it so the points span fewer cells than this along each axis (a body at a 10 cm cell: 32). Memory: one word a bucket and three a point.",
    inactiveWhen: whileOff,
  },
  neighbourMask: {
    type: "string",
    label: "Neighbour Mask",
    default: "",
    compileTime: true,
    description:
      "An f32 or u32 attribute of this kernel: a point where it reads 0 is left out of the neighbour grid (an empty slot, a dead point, another layer), so no query walks it. Read at the start of the frame, as the positions are. Empty: every point is in the grid.",
    inactiveWhen: whileOff,
  },
};

/**
 * The parameters a placed kernel shows: all of them when its kernel or group calls the helpers,
 * and any one it stored; none otherwise, so a kernel that does not ask is the node it was.
 */
export function neighbourParametersFor(stored: Readonly<Record<string, unknown>>): ParameterSchema {
  const sources = ["kernel", "group"].map((key) => String(storedStaticValue(stored[key] as never) ?? ""));
  if (kernelCallsNeighbours(...sources)) return NEIGHBOUR_PARAMETERS;
  const schema: ParameterSchema = {};
  for (const [key, definition] of Object.entries(NEIGHBOUR_PARAMETERS)) {
    if (stored[key] !== undefined) schema[key] = definition;
  }
  return schema;
}

type Params = Readonly<Record<string, ParameterValue>>;

function refusal(nodeId: string, message: string, suggestion: string): { readonly refusal: CompiledNodeDescription } {
  return {
    refusal: {
      passes: [],
      diagnostics: [{ severity: "error", code: "node.points.neighbours", message: `Node "${nodeId}": ${message}`, nodeId, suggestion }],
    },
  };
}

/** The codegen request: the grid's buckets a side, from Neighbour Grid; or Off (T1980b), which reads no other. */
export function neighbourRequestOf(
  nodeId: string,
  parameters: Params,
): KernelNeighbourRequest | KernelNeighboursOff | { readonly refusal: CompiledNodeDescription } {
  if (parameters["neighbours"] === false) return { off: true };
  const raw = parameters["neighbourGrid"] ?? String(NBR_DEFAULT_GRID);
  const grid = Number(raw);
  if (!(NBR_GRID_SIZES as readonly number[]).includes(grid)) {
    return refusal(nodeId, `Neighbour Grid is ${String(raw)}; it is one of ${NBR_GRID_SIZES.join(", ")}.`, `Set Neighbour Grid to ${NBR_DEFAULT_GRID}.`);
  }
  return { grid };
}

export interface KernelNeighbourGrid {
  /** The index the kernel binds as `nbrGrid`. */
  readonly resourceId: string;
  /** The build, in order, to run before the kernel's pass. */
  readonly passes: ReadonlyArray<DispatchPassDescriptor>;
  /** Every build pass's uniform block at these values (one block, the same for all). */
  uniformsAt(values: Params): NonNullable<DispatchPassDescriptor["uniforms"]>;
  readonly scratch: ReadonlyArray<ScratchRequest>;
}

/**
 * The build over this kernel's points, read where `pointAt` reads them (the storage plan's
 * read regions: its own pair's read half, or the upstream's region of an attribute it shares).
 * Refused by name when the schema has no `position: vec3f`, or the mask names an attribute it
 * does not have or that is not f32 or u32.
 */
export function kernelNeighbourGrid(options: {
  readonly nodeId: string;
  readonly capacity: number;
  readonly attributes: ReadonlyArray<PointAttributeSchema>;
  readonly plan: KernelStoragePlan;
  readonly parameters: Params;
  readonly request: KernelNeighbourRequest;
}): KernelNeighbourGrid | { readonly refusal: CompiledNodeDescription } {
  const { nodeId, capacity, attributes, plan, parameters, request } = options;
  const regionOf = (name: string): { resourceId: string; half: "read" | "write"; offset: number } | undefined => {
    const region = plan.storage.reads[name];
    const group = region === undefined ? undefined : plan.groups.get(region.group);
    return region === undefined || group === undefined ? undefined : { resourceId: group.resourceId, half: group.half, offset: region.offset };
  };
  const scalars = attributes.filter((attribute) => attribute.type === "f32" || attribute.type === "u32").map((attribute) => attribute.name);

  const position = attributes.find((attribute) => attribute.name === "position");
  const positionRegion = regionOf("position");
  if (position?.type !== "vec3f" || positionRegion === undefined) {
    return refusal(
      nodeId,
      `the kernel calls nbrQuery, and the neighbour grid sorts points by their position, but its schema declares ${position === undefined ? "no position" : `position as ${position.type}`}.`,
      "Declare position: vec3f in Attributes.",
    );
  }
  const maskName = typeof parameters["neighbourMask"] === "string" ? parameters["neighbourMask"].trim() : "";
  const mask = maskName === "" ? undefined : attributes.find((attribute) => attribute.name === maskName);
  const maskRegion = mask === undefined ? undefined : regionOf(mask.name);
  if (maskName !== "" && (mask === undefined || maskRegion === undefined || (mask.type !== "f32" && mask.type !== "u32"))) {
    return refusal(
      nodeId,
      `Neighbour Mask is "${maskName}", which ${mask === undefined ? "is not an attribute of this kernel" : `is ${mask.type}, not f32 or u32`} (f32 and u32 attributes: ${scalars.length === 0 ? "none" : scalars.join(", ")}).`,
      "Name an f32 or u32 attribute that reads 0 for a point to leave out, or leave Neighbour Mask empty.",
    );
  }

  const grid = request.grid;
  const index = scratchResourceId(nodeId, INDEX_KEY);
  const work = scratchResourceId(nodeId, WORK_KEY);
  const perSlot = Math.ceil(capacity / NBR_WORKGROUP);
  const blocks = nbrScanBlocks(grid);
  const uniformsAt = (values: Params): NonNullable<DispatchPassDescriptor["uniforms"]> => {
    // The declared minimum is refused by name where parameters resolve; this only keeps a
    // contract guard between a cell of 0 and a division by it.
    const cell = Math.max(readNumber(values, "neighbourCell", 0.1), 1e-6);
    return { count: capacity, grid, cell, inverse: 1 / cell };
  };
  const uniforms = uniformsAt(parameters);
  const pass = (
    name: string,
    shader: DispatchPassDescriptor["shader"],
    workgroups: number,
    buffers: NonNullable<DispatchPassDescriptor["buffers"]>,
  ): DispatchPassDescriptor => ({
    kind: "dispatch",
    id: `${nodeId}:nbr:${name}`,
    shader,
    entryPoint: "main",
    workgroups: [workgroups, 1, 1],
    buffers,
    uniforms,
    uniformBinding: "build",
    nodeId,
  });
  const both = [
    { binding: "nbr", resourceId: index },
    { binding: "work", resourceId: work },
  ];
  const positions = {
    binding: "positions",
    resourceId: positionRegion.resourceId,
    half: positionRegion.half,
    offset: positionRegion.offset,
    bytes: capacity * ATTRIBUTE_STRIDES.vec3f,
  };
  const maskBinding =
    mask === undefined || maskRegion === undefined
      ? []
      : [{ binding: "mask", resourceId: maskRegion.resourceId, half: maskRegion.half, offset: maskRegion.offset, bytes: capacity * 4 }];
  const passes = [
    pass("clear", nbrClearWgsl(), Math.ceil((nbrBuckets(grid) + 1) / NBR_WORKGROUP), [both[0]!]),
    pass("count", nbrCountWgsl(mask?.type as "f32" | "u32" | undefined), perSlot, [...both, positions, ...maskBinding]),
    pass("blocks", nbrScanBlocksWgsl(), blocks, both),
    pass("top", nbrScanTopWgsl(), 1, both),
    pass("add", nbrScanAddWgsl(), blocks, both),
    pass("scatter", nbrScatterWgsl(), perSlot, both),
    pass("rank", nbrRankWgsl(), perSlot, both),
  ];
  return {
    resourceId: index,
    passes,
    uniformsAt,
    scratch: [
      { kind: "buffer", key: INDEX_KEY, stride: 4, capacity: nbrIndexWords(grid, capacity) },
      { kind: "buffer", key: WORK_KEY, stride: 4, capacity: nbrWorkWords(grid, capacity) },
    ],
  };
}
