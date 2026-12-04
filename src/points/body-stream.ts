import type { PointAttributeSchema } from "./attributes.ts";
import { buildMeshRing, meshRingWords } from "./mesh-ring.ts";

/**
 * T1891b — THE BYTES A LIVE BODY ARRIVES IN, shared by the node that reads them on the GPU
 * (`nodes/definitions/body-mesh-in.ts`) and the client that writes them
 * (`devices/hmr-studio.ts`). One module, so the two cannot disagree about where a word is.
 *
 * Six fed buffers per node (§V1025, §V135: the plan carries these keys, never bytes):
 *
 *  - `slot0`, `slot1`: two samples of the chosen person, the pair a frame mixes (T1922b: the
 *    playout buffer, `devices/body-playout.ts`). Each a header of {@link BODY_HEADER_WORDS}
 *    u32 words, then the joints (J × 3 f32) and the vertices (V × 3 f32), tightly packed, in
 *    the order the wire carries them, so the client copies them in one move; then (T1996b) each
 *    joint's and each vertex's velocity in m/s, in the same order (`devices/body-smoothing.ts`).
 *    A sample is uploaded once, into the slot the pair does not need.
 *  - `selector`: {@link BODY_SELECTOR_BYTES} bytes, every frame: the slot shown as `from`, the
 *    slot shown as `to`, the f32 weight between them, 1 once anything has been chosen, and
 *    (T1996b) an f32 that is 1 while the pose moves between two samples and 0 while one is
 *    held (the velocity a held pose shows is zero), and (T2028b) a word that is 1 while the pose
 *    shown is the last of a person who has LEFT: missing from more frames than the dropout bound
 *    (`GAP_PERIODS`, the frames after which their slot is free), and everything they sent played
 *    out. The node's Lost: Hide draws nothing while it is 1; Hold ignores it.
 *  - `reference`: the captured reference sample, same layout as a slot. Its `seq` is the
 *    capture count.
 *  - `indices`: the triangles, u32 × 3 per triangle, once per topology.
 *  - `adjacency`: which triangles touch each vertex, once per topology: V + 1 offsets, then
 *    the triangle numbers (3T in all), so a vertex normal is a loop over its own triangles
 *    with no atomics. T1930b: the whole one-ring table (`points/mesh-ring.ts`), of which
 *    that is the first part; the `mesh:` claim names this feed as the body's ring.
 *
 * Header words (u32 unless marked f32):
 *
 *  0 `seq`        1 for the first sample, then +1 each sample; 0 = nothing has arrived.
 *  1 `motion`     raised on a discontinuity of MOTION (a new track, a person lost and
 *                 found, a reconnect, a topology change; T1942b: not a short dropout of the
 *                 same track found near where it was): the playout never mixes across it.
 *  2 `generation` `motion`'s changes plus every reference capture: what a network resets on.
 *  3 `interval`   f32 seconds: the source's period as the playout fitted it (information only).
 *  4–6 `anchor`   f32 x, y, z: the person's middle (the hips' midpoint when the joints are
 *                 named), what Recenter puts on the stage point.
 *  7 `vertices`, 8 `joints`: the counts the sample was packed for.
 *  9–11 `anchorVelocity` f32 x, y, z (T1996b): the anchor's velocity, m/s, what Follow takes away
 *                 from the velocities as it takes the anchor from the positions.
 */

export const BODY_HEADER_WORDS = 16;
export const BODY_HEADER_BYTES = BODY_HEADER_WORDS * 4;

export const BODY_HEADER = {
  seq: 0,
  motion: 1,
  generation: 2,
  interval: 3,
  anchor: 4,
  vertices: 7,
  joints: 8,
  anchorVelocity: 9,
} as const;

/** The selector: from slot, to slot, f32 weight, a word that is 1 once a pair is chosen, f32 moving (T1996b), a word that is 1 while the person shown has left (T2028b), two spare. */
export const BODY_SELECTOR_BYTES = 32;

/** The registry keys a Body Mesh In's six buffers are fed from. */
export function bodySourceIdsFor(nodeId: string): {
  readonly slot0: string;
  readonly slot1: string;
  readonly selector: string;
  readonly reference: string;
  readonly indices: string;
  readonly adjacency: string;
} {
  return {
    slot0: `body:${nodeId}:slot0`,
    slot1: `body:${nodeId}:slot1`,
    selector: `body:${nodeId}:selector`,
    reference: `body:${nodeId}:reference`,
    indices: `body:${nodeId}:indices`,
    adjacency: `body:${nodeId}:adjacency`,
  };
}

/** Words in one slot (or the reference) buffer: the header, then J and V vec3 positions, then (T1996b) J and V vec3 velocities. */
export function bodySampleWords(vertices: number, joints: number): number {
  return BODY_HEADER_WORDS + 6 * joints + 6 * vertices;
}

/** Words in the adjacency table, which is the mesh's one-ring table (T1930b): 2V + 1 + 9T. */
export function bodyAdjacencyWords(vertices: number, triangles: number): number {
  return meshRingWords(vertices, triangles);
}

/** What `out` publishes per vertex, in its packed buffer's order. */
export const BODY_POINT_ATTRIBUTES: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "normal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
  { name: "rest", type: "vec3f", default: [0, 0, 0] },
  { name: "restNormal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
  // T1996b: metres per second, the smoothed stream's (devices/body-smoothing.ts); 0 while a pose is held.
  { name: "velocity", type: "vec3f", qualifier: "direction", default: [0, 0, 0] },
];

/** What `joints` publishes per joint. */
export const BODY_JOINT_ATTRIBUTES: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "rest", type: "vec3f", default: [0, 0, 0] },
  { name: "velocity", type: "vec3f", qualifier: "direction", default: [0, 0, 0] },
];

export interface BodySampleHeader {
  readonly seq: number;
  readonly motion: number;
  readonly generation: number;
  /** Seconds. */
  readonly interval: number;
  readonly anchor: readonly [number, number, number];
  readonly vertices: number;
  readonly joints: number;
  /** T1996b: m/s. */
  readonly anchorVelocity: readonly [number, number, number];
}

/** Writes a header into the first {@link BODY_HEADER_BYTES} of `bytes`, little-endian. */
export function writeBodyHeader(bytes: Uint8Array, header: BodySampleHeader): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, BODY_HEADER_BYTES);
  for (let word = 0; word < BODY_HEADER_WORDS; word += 1) view.setUint32(word * 4, 0, true);
  view.setUint32(BODY_HEADER.seq * 4, header.seq, true);
  view.setUint32(BODY_HEADER.motion * 4, header.motion, true);
  view.setUint32(BODY_HEADER.generation * 4, header.generation, true);
  view.setFloat32(BODY_HEADER.interval * 4, header.interval, true);
  view.setFloat32((BODY_HEADER.anchor + 0) * 4, header.anchor[0], true);
  view.setFloat32((BODY_HEADER.anchor + 1) * 4, header.anchor[1], true);
  view.setFloat32((BODY_HEADER.anchor + 2) * 4, header.anchor[2], true);
  view.setUint32(BODY_HEADER.vertices * 4, header.vertices, true);
  view.setUint32(BODY_HEADER.joints * 4, header.joints, true);
  for (let axis = 0; axis < 3; axis += 1) view.setFloat32((BODY_HEADER.anchorVelocity + axis) * 4, header.anchorVelocity[axis] as number, true);
}

/**
 * The vertex-to-triangle table: `offsets[v] .. offsets[v + 1]` index the triangle numbers
 * that touch vertex v. T1930b: it is the mesh's ONE-RING table (`points/mesh-ring.ts`), whose
 * first V + 1 + 3T words are exactly that, the triangles in fan order; the neighbours and
 * valences follow. So the node's normals pass reads it as it always did, and the `mesh:` claim
 * names this feed as the ring a kernel or a Geometry reads. Refuses an index past the vertex
 * count by name.
 */
export function bodyAdjacency(indices: Uint32Array, vertices: number): Uint32Array {
  return buildMeshRing(indices, vertices);
}
