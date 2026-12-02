import type { CompiledNodeDescription, NodeDefinition, PointsetAttributeRef } from "../../domain/types/node-definition.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { MESH_SDF_HEADER_BYTES, meshSdfMinimumResolution, meshSdfWords } from "../../points/mesh-sdf.ts";
import { formatTopology, parseTopology } from "../../points/topology.ts";
import {
  MESH_SDF_CELL_WORKGROUP,
  MESH_SDF_SPLAT_WORKGROUP,
  meshSdfClearWgsl,
  meshSdfFrameWgsl,
  meshSdfSignWgsl,
  meshSdfSplatWgsl,
} from "../shaders/mesh-sdf.wgsl.ts";
import { missingCompileResource, readCompileInputs } from "./compile-context.ts";
import { readNumber } from "./parameter-readers.ts";
import { POINT_STORAGE_KEY, attributeBinding, pointStorageId } from "./point-storage.ts";

const WINDING_KEY = "winding";

/** The field's one attribute, named once so the edge, the port and the kernel agree. */
export const MESH_SDF_DISTANCE = "distance";

/**
 * Mesh SDF (T1955b) — A SIGNED DISTANCE FIELD OF A POSED TRIANGLE MESH, BUILT EVERY FRAME,
 * that a Point Kernel reads on its `sdf` input with `sdfAt(p)` and `sdfGrad(p)`.
 *
 * Why it exists: every simulated look on the pom-pom body collided with capsules round 14
 * landmarks, and where two capsules overlap a pinched strand cannot be outside both. The
 * posed body is already a mesh pointset on the GPU every frame; this turns it into what a
 * collider needs, the distance to the SKIN. Houdini's VDB from Polygons and VDB Collider
 * (Animated, Deforming), Notch's Mesh Distance Field Affector and Unity's per-frame SDF bake
 * are the references; `docs/mesh-sdf-design-2026-12-02.md` compares them and argues every
 * choice below.
 *
 * WHAT IT PUBLISHES: a pointset that is a LATTICE of Resolution³ cells (`grid:NxNxN`, a z
 * slice a sheet), one attribute `distance: f32` (metres, negative inside, clamped to ±Band),
 * and the lattice FRAME, which the GPU writes every frame because the box follows the mesh:
 * the edge names those words (`lattice`), and the buffer is a pair, so the other half keeps
 * LAST frame's field for a kernel's substeps (`sdfPrevAt`).
 *
 * HOW: four passes (`src/nodes/shaders/mesh-sdf.wgsl.ts`): the mesh's bounds and the cube
 * round them; every cell to Band; every triangle lowers the exact distance into the cells
 * within Band of it and counts its signed crossings of the z columns; one thread a column
 * turns the running winding number into the sign. Exact at every cell centre within Band.
 */
export const meshSdfNode: NodeDefinition = {
  type: "meshSdf",
  version: 1,
  title: "Mesh SDF",
  category: "points",
  description:
    "Builds a signed distance field of a posed triangle mesh every frame (Body Mesh In, Mesh File In with a clip, any kernel-deformed mesh), so strands, cloth and particles collide with the SKIN instead of capsule stand-ins. Wire its output to a Point Kernel's SDF input and call sdfAt(p) (metres, negative inside) and sdfGrad(p) (unit, out of the body): `let d = sdfAt(x); if (d < margin) { x += sdfGrad(x) * (margin - d); }` puts a point exactly `margin` off the surface. sdfPrevAt/sdfPrevGrad read last frame's field, so mix(sdfPrevAt(x), sdfAt(x), f) moves the surface through a substepped frame. The box is the mesh's bounds this frame, made a cube and padded; the cell is its side over Resolution. Exact at every cell centre within Band Cells of the surface, clamped to ±Band beyond it (sdfBand() is that distance in metres); trilinear between centres. The mesh must be closed for the sign to mean inside; where two parts interpenetrate (a hand pressed into the hip) a point inside both is inside.",
  tags: ["points", "sdf", "distance", "field", "collision", "collider", "mesh", "body", "volume", "vdb"],
  inputs: [
    {
      id: "mesh",
      label: "Mesh",
      type: { kind: "pointset", requires: [{ name: "position", type: "vec3f" }] },
      description:
        "A triangle mesh: a point set that claims a mesh (Mesh File In, Body Mesh In, or a Point Kernel run over one). Read this frame, after its producer has posed it. It should be closed (every edge shared by two triangles) for inside to mean inside.",
    },
  ],
  outputs: [
    {
      id: "out",
      label: "Field",
      type: { kind: "pointset", requires: [{ name: MESH_SDF_DISTANCE, type: "f32" }] },
      description:
        "The field: Resolution³ cells carrying distance (f32, metres, negative inside), with the lattice's frame on the edge. Wire it to a Point Kernel's SDF input. It carries no position, so it does not draw.",
    },
  ],
  parameters: {
    resolution: {
      type: "number",
      label: "Resolution",
      default: 96,
      min: 5,
      max: 256,
      range: "floor",
      step: 1,
      compileTime: true,
      description:
        "Cells along each side of the cube round the mesh. The cell is the cube's side over this: about 2 cm on a standing body at 96. Memory is three Resolution³ arrays of 4 bytes (10.6 MB at 96, 25 MB at 128); the largest is what one storage binding of the device holds. At least 2 × (Band Cells + 1) + 1.",
    },
    bandCells: {
      type: "number",
      label: "Band Cells",
      default: 3,
      min: 1,
      max: 16,
      range: "floor",
      step: 1,
      compileTime: true,
      description:
        "How far from the surface the field is exact, in cells; beyond it the field reads ±Band and its gradient is zero. Collision needs the band to hold the deepest a point can get inside the body in one step. The build costs about (a triangle's box + 2 × Band Cells)³ distance tests per triangle.",
    },
  },
  compile(context): CompiledNodeDescription {
    const { nodeId, inputs, parameters } = readCompileInputs(context);
    const refuse = (message: string, suggestion: string): CompiledNodeDescription => ({
      passes: [],
      diagnostics: [{ severity: "error", code: "node.points.input", message: `Node "${nodeId}": ${message}`, nodeId, suggestion }],
    });
    const mesh = inputs["mesh"];
    if (mesh === undefined) return { passes: [], diagnostics: [missingCompileResource(nodeId, 'input port "mesh"')] };
    const upstream = mesh.pointset;
    const position = upstream?.pairs["position"];
    if (upstream === undefined || position === undefined) {
      return refuse("the mesh edge carries no resolved position region.", "Wire a mesh point set: Mesh File In, Body Mesh In or a kernel over one.");
    }
    if (upstream.count !== undefined) {
      return refuse(
        "the point set on the mesh input carries a GPU live count, and a mesh's triangles name vertex slots — slots past the live count hold dead points.",
        "Wire the mesh itself, or a kernel of fixed capacity over it.",
      );
    }
    const topology = parseTopology(upstream.topology);
    if (topology?.kind !== "mesh") {
      return refuse(
        `the point set on the mesh input claims ${upstream.topology ?? "no topology"}, not a mesh: a distance field needs its triangles.`,
        "Wire a Mesh File In or Body Mesh In (or a kernel over one, which keeps its triangles).",
      );
    }
    const n = Math.round(readNumber(parameters, "resolution", 96));
    const bandCells = Math.round(readNumber(parameters, "bandCells", 3));
    if (!(bandCells >= 1)) return refuse(`Band Cells is ${bandCells}; it is at least 1.`, "Set Band Cells to 1 or more.");
    if (n < meshSdfMinimumResolution(bandCells)) {
      return refuse(
        `Resolution ${n} leaves the mesh no room in the cube: Band Cells ${bandCells} pads it by ${bandCells + 1} cells a side, so Resolution is at least ${meshSdfMinimumResolution(bandCells)}.`,
        `Raise Resolution to ${meshSdfMinimumResolution(bandCells)} or more, or lower Band Cells.`,
      );
    }

    const cells = n * n * n;
    const lattice = pointStorageId(nodeId);
    const winding = scratchResourceId(nodeId, WINDING_KEY);
    const uniforms = { vertices: upstream.capacity, triangles: topology.triangles, n, bandCells };
    const sliceGroups = Math.ceil((n * n) / MESH_SDF_CELL_WORKGROUP);
    const latticeWrite = { binding: "lattice", resourceId: lattice, half: "write" as const };
    const passes: DispatchPassDescriptor[] = [
      {
        kind: "dispatch",
        id: `${nodeId}:sdf:frame`,
        shader: meshSdfFrameWgsl(),
        entryPoint: "main",
        workgroups: [1, 1, 1],
        buffers: [attributeBinding("positions", position), latticeWrite],
        uniforms,
        uniformBinding: "build",
        nodeId,
      },
      {
        kind: "dispatch",
        id: `${nodeId}:sdf:clear`,
        shader: meshSdfClearWgsl(),
        entryPoint: "main",
        workgroups: [sliceGroups, n, 1],
        buffers: [latticeWrite, { binding: "winding", resourceId: winding }],
        uniforms,
        uniformBinding: "build",
        nodeId,
      },
      {
        kind: "dispatch",
        id: `${nodeId}:sdf:splat`,
        shader: meshSdfSplatWgsl(),
        entryPoint: "main",
        workgroups: [Math.ceil(topology.triangles / MESH_SDF_SPLAT_WORKGROUP), 1, 1],
        buffers: [
          attributeBinding("positions", position),
          { binding: "indices", resourceId: topology.indexBuffer },
          latticeWrite,
          { binding: "winding", resourceId: winding },
        ],
        uniforms,
        uniformBinding: "build",
        nodeId,
      },
      {
        kind: "dispatch",
        id: `${nodeId}:sdf:sign`,
        shader: meshSdfSignWgsl(),
        entryPoint: "main",
        workgroups: [sliceGroups, 1, 1],
        buffers: [latticeWrite, { binding: "winding", resourceId: winding }],
        uniforms,
        uniformBinding: "build",
        nodeId,
      },
    ];
    const distance: PointsetAttributeRef = {
      buffer: lattice,
      half: "write",
      offset: MESH_SDF_HEADER_BYTES,
      bytes: cells * 4,
      type: "f32",
    };
    return {
      passes,
      // Every uniform is structural, so a values-only frame hands back the same numbers.
      values: () => ({ passes: passes.map((pass) => ({ uniforms: pass.uniforms ?? {} })) }),
      scratch: [
        // A PAIR: this frame's field in the write half; the swap after the last reader leaves
        // it as next frame's read half, which is what `sdfPrevAt` reads.
        { kind: "bufferPair", key: POINT_STORAGE_KEY, stride: 4, capacity: meshSdfWords(n) },
        { kind: "buffer", key: WINDING_KEY, stride: 4, capacity: cells },
      ],
      pointsets: {
        out: {
          pairs: { [MESH_SDF_DISTANCE]: distance },
          capacity: cells,
          topology: formatTopology({ kind: "grid", cols: n, rows: n, sheets: n, wrapU: false, wrapV: false }),
          lattice: { buffer: lattice, half: "write", offset: 0 },
        },
      },
    };
  },
};
