import type { PointsetAttributeRef, ScratchBufferRequest } from "../../domain/types/node-definition.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import type { PointBufferBinding } from "../../points/codegen.ts";
import { meshRingWords } from "../../points/mesh-ring.ts";
import { parseTopology } from "../../points/topology.ts";
import { MESH_NORMALS_WGSL } from "../shaders/mesh-normals.wgsl.ts";
import { attributeBinding } from "./point-storage.ts";

/**
 * T1930b — A RING READER'S COPY of a mesh's one-ring table (`points/mesh-ring.ts`).
 *
 * The `mesh:` claim names the table's SOURCE, not a buffer: the producer (Mesh File In, Body
 * Mesh In) registers the feed, and each node that reads the ring declares a buffer of its own
 * fed from it. A mesh nobody rings therefore costs no GPU memory, and Mesh File In does not
 * even build the table until a plan binds it. The table is sized from the edge alone: its
 * capacity (the vertices) and the claim's triangle count.
 *
 * Two readers today, both here so they cannot size or name the copy differently: a Point
 * Kernel over the mesh (`ringAt` and its kin, `kernelMeshRing`) and a Geometry recomputing
 * the mesh's normals (Normals: From Triangles, `meshRingClaim` + `meshRingFeed`).
 */

/** The scratch key a reader feeds its copy of the table into. */
const MESH_RING_KEY = "meshRing";

/** What a `mesh:` claim says about the ring, read once. */
export interface MeshRingClaim {
  readonly vertices: number;
  readonly triangles: number;
  /** The producer's triangle list (three vertex slots a triangle). */
  readonly indexBuffer: string;
  /** The feed the claim names; undefined when its producer builds no ring. */
  readonly source: string | undefined;
}

/** The mesh an edge claims, with `vertices` its capacity; undefined for any other topology. */
export function meshRingClaim(topology: string | undefined, vertices: number): MeshRingClaim | undefined {
  const parsed = parseTopology(topology);
  if (parsed === null || parsed.kind !== "mesh") return undefined;
  return { vertices, triangles: parsed.triangles, indexBuffer: parsed.indexBuffer, source: parsed.ring };
}

/** The buffer `nodeId` reads the ring from, and the scratch request that feeds it. */
export function meshRingFeed(nodeId: string, claim: MeshRingClaim & { readonly source: string }): { readonly resourceId: string; readonly scratch: ScratchBufferRequest } {
  return {
    resourceId: scratchResourceId(nodeId, MESH_RING_KEY),
    scratch: { kind: "buffer", key: MESH_RING_KEY, stride: 4, capacity: meshRingWords(claim.vertices, claim.triangles), sourceId: claim.source },
  };
}

/** The scratch key a Geometry writes its recomputed normals into. */
const MESH_NORMALS_KEY = "meshNormals";

/**
 * T1930b — NORMALS: FROM TRIANGLES on a Geometry over a mesh: one dispatch a frame that sums
 * the triangles round each vertex from the positions on the edge (`mesh-normals.wgsl.ts`), and
 * the `normal` it publishes in their place. The Render's every pass reads a geometry's normals
 * from its payload (colour, the mirror plane, the G-buffer's Normal output, the preview tile),
 * so they all draw these; the depth and shadow sweeps read no normal. Object space, so the
 * Transform turns them as it turns the file's.
 */
export function meshNormalsFromTriangles(
  nodeId: string,
  claim: MeshRingClaim & { readonly source: string },
  position: PointsetAttributeRef,
): { readonly pass: DispatchPassDescriptor; readonly scratch: ReadonlyArray<ScratchBufferRequest>; readonly normal: PointsetAttributeRef } {
  const feed = meshRingFeed(nodeId, claim);
  // vec3f at the WGSL array stride, sixteen bytes a vertex, as every packed vec3f region reads.
  const normal: PointsetAttributeRef = { buffer: scratchResourceId(nodeId, MESH_NORMALS_KEY), half: "read", offset: 0, bytes: claim.vertices * 16, type: "vec3f" };
  return {
    pass: {
      kind: "dispatch",
      id: `${nodeId}:normals`,
      shader: MESH_NORMALS_WGSL,
      entryPoint: "main",
      workgroups: [Math.ceil(claim.vertices / 64), 1, 1],
      buffers: [
        { binding: "indices", resourceId: claim.indexBuffer },
        { binding: "ring", resourceId: feed.resourceId },
        attributeBinding("positions", position),
        attributeBinding("normals", normal),
      ],
      uniforms: { vertices: claim.vertices },
      uniformBinding: "params",
      nodeId,
    },
    scratch: [feed.scratch, { kind: "buffer", key: MESH_NORMALS_KEY, stride: 16, capacity: claim.vertices }],
    normal,
  };
}

/** A Point Kernel over a mesh: what its module is told, and what a module that reads the ring needs bound. */
export interface KernelMeshRing {
  /** For `generateKernelModule({ mesh })`. */
  readonly request: { readonly vertices: number; readonly triangles: number; readonly ring: boolean };
  /**
   * For a module that compiled: the buffers its ring bindings resolve to and the scratch that
   * feeds the table — both absent when the module reads no ring, so the plan is the one it
   * was without (§V309).
   */
  wiring(buffers: ReadonlyArray<PointBufferBinding>): { readonly bindings?: { readonly ring: string; readonly indices: string }; readonly scratch: ReadonlyArray<ScratchBufferRequest> };
}

/** T1930b: the mesh a kernel runs over, off its processor edge (`capacity` = the kernel's own). */
export function kernelMeshRing(nodeId: string, topology: string | undefined, capacity: number): KernelMeshRing | undefined {
  const claim = meshRingClaim(topology, capacity);
  if (claim === undefined) return undefined;
  return {
    request: { vertices: claim.vertices, triangles: claim.triangles, ring: claim.source !== undefined },
    wiring(buffers) {
      const source = claim.source;
      if (source === undefined || !buffers.some((binding) => binding.role === "ring")) return { scratch: [] };
      const feed = meshRingFeed(nodeId, { ...claim, source });
      return { bindings: { ring: feed.resourceId, indices: claim.indexBuffer }, scratch: [feed.scratch] };
    },
  };
}
