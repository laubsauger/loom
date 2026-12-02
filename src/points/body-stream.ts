import type { PointAttributeSchema } from "./attributes.ts";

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
 *    the order the wire carries them, so the client copies them in one move. A sample is
 *    uploaded once, into the slot the pair does not need.
 *  - `selector`: {@link BODY_SELECTOR_BYTES} bytes, every frame: the slot shown as `from`, the
 *    slot shown as `to`, the f32 weight between them, and 1 once anything has been chosen.
 *  - `reference`: the captured reference sample, same layout as a slot. Its `seq` is the
 *    capture count.
 *  - `indices`: the triangles, u32 × 3 per triangle, once per topology.
 *  - `adjacency`: which triangles touch each vertex, once per topology: V + 1 offsets, then
 *    the triangle numbers (3T in all), so a vertex normal is a loop over its own triangles
 *    with no atomics.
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
} as const;

/** The selector: from slot, to slot, f32 weight, a word that is 1 once a pair is chosen. */
export const BODY_SELECTOR_BYTES = 16;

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

/** Words in one slot (or the reference) buffer: the header, then J and V vec3s. */
export function bodySampleWords(vertices: number, joints: number): number {
  return BODY_HEADER_WORDS + 3 * joints + 3 * vertices;
}

/** Words in the adjacency table: V + 1 offsets and one entry per triangle corner. */
export function bodyAdjacencyWords(vertices: number, triangles: number): number {
  return vertices + 1 + 3 * triangles;
}

/** What `out` publishes per vertex, in its packed buffer's order. */
export const BODY_POINT_ATTRIBUTES: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "normal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
  { name: "rest", type: "vec3f", default: [0, 0, 0] },
  { name: "restNormal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
];

/** What `joints` publishes per joint. */
export const BODY_JOINT_ATTRIBUTES: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "rest", type: "vec3f", default: [0, 0, 0] },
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
}

/**
 * The vertex-to-triangle table: `offsets[v] .. offsets[v + 1]` index the triangle numbers
 * that touch vertex v, in triangle order. Refuses an index past the vertex count by name.
 */
export function bodyAdjacency(indices: Uint32Array, vertices: number): Uint32Array {
  const triangles = Math.floor(indices.length / 3);
  const table = new Uint32Array(bodyAdjacencyWords(vertices, triangles));
  for (let corner = 0; corner < triangles * 3; corner += 1) {
    const vertex = indices[corner] as number;
    if (vertex >= vertices) {
      throw new Error(`triangle ${Math.floor(corner / 3)} names vertex ${vertex}, and the mesh has ${vertices}`);
    }
    table[vertex + 1] = (table[vertex + 1] as number) + 1;
  }
  for (let vertex = 0; vertex < vertices; vertex += 1) {
    table[vertex + 1] = (table[vertex + 1] as number) + (table[vertex] as number);
  }
  const cursor = table.slice(0, vertices);
  const base = vertices + 1;
  for (let corner = 0; corner < triangles * 3; corner += 1) {
    const vertex = indices[corner] as number;
    table[base + (cursor[vertex] as number)] = Math.floor(corner / 3);
    cursor[vertex] = (cursor[vertex] as number) + 1;
  }
  return table;
}
