/**
 * T1888b (a) — SPRINKLE: where point `i` of a scatter lands on a mesh, on the CPU.
 *
 * This file is the arithmetic of `nodes/shaders/sprinkle.wgsl.ts`, step for step, so a test
 * (or an oracle) can say which triangle and which weights a device will give a point. The
 * Dawn tests hold the two together.
 *
 * ## The sequence is a function of (seed, i) and of nothing else
 *
 * Point `i` draws three numbers: one picks its triangle through the running sum of the
 * weighted areas, two place it inside. Each is a Kronecker sequence (multiples of an
 * irrational, wrapped), shifted by a hash of the seed: the triangle draw steps by the golden
 * ratio, the best there is in one dimension, and the pair inside the triangle by Roberts'
 * R2 (1/p and 1/p², p the plastic number, the root of x³ = x + 1). Two consequences:
 *
 * - PREFIX: point `i` does not know the Count. The first K points of a Count of 2K are the
 *   K points of a Count of K, to the bit, so a density knob downstream may draw a prefix.
 * - EVEN SHARES: a triangle's share of any prefix follows its share of the weighted area
 *   far closer than independent draws would (measured in `sprinkle.test.ts`: within 5
 *   points at every prefix up to 65,536, where independent draws wander by a hundred).
 *   The two wishes do not conflict; a jittered grid would have given the second and
 *   broken the first.
 *
 * ## Whole numbers until the last step
 *
 * Every draw is 24 bits of a u32 that wraps (`Math.imul`, `>>> 0`): the multiply, the
 * shift and the fold into the triangle are integer operations, the same on every device.
 * The weights are k / 2²⁴, exact in f32, and they sum to one exactly. No divide (the
 * Apple GPU fault, B263, is an integer divide), no square root (the usual square-root
 * map into a triangle is where devices would differ in the last bit): the unit square is
 * FOLDED along its diagonal instead, which keeps equal areas equal.
 *
 * What is NOT whole numbers is the running sum the first draw is looked up in: areas are
 * f32 arithmetic on the mesh's positions. On one device it is the same bytes every run.
 * Between devices a product may be fused or not, so a draw within one rounding of a
 * triangle's boundary can fall on the neighbour. The mirror below reproduces a device
 * exactly where the areas are exact in f32, which is how the tests build their meshes.
 */

import { pointPcgReference } from "./rng.ts";

/** 2³² over the golden ratio, then 2³² over p and over p² (p = 1.324717957244746), each made odd. */
export const SPRINKLE_STEPS: readonly [number, number, number] = [0x9e3779b9, 0xc13fa9a9, 0x91e10da5];
/** What the seed is folded with, per dimension, to shift that dimension's sequence. */
export const SPRINKLE_SALTS: readonly [number, number, number] = [0x53707231, 0x53707232, 0x53707233];
/** Folded with the seed for the per-point random number `seed`. */
export const SPRINKLE_RAND_SALT = 0x53707234;
/** A draw is this many bits: k / 2²⁴ is exact in f32 for every k up to 2²⁴. */
export const SPRINKLE_BITS = 24;
const ONE = 1 << SPRINKLE_BITS;

/** The three per-dimension shifts for a seed: what the node hands its shader as uniforms. */
export function sprinkleOffsets(seed: number): [number, number, number] {
  return SPRINKLE_SALTS.map((salt) => pointPcgReference(((seed >>> 0) ^ salt) >>> 0)) as [number, number, number];
}

/** Point `i`'s three draws, each a whole number in 0 .. 2²⁴ − 1. */
export function sprinkleDraws(seed: number, index: number): [number, number, number] {
  const offsets = sprinkleOffsets(seed);
  return SPRINKLE_STEPS.map((step, d) => ((((offsets[d] as number) + Math.imul(index >>> 0, step)) >>> 0) >>> (32 - SPRINKLE_BITS))) as [number, number, number];
}

/**
 * Two draws folded into a triangle: the weights of its three vertex slots, in the order the
 * triangle lists them. Exact: each is a multiple of 2⁻²⁴ and they sum to one.
 */
export function sprinkleWeights(k1: number, k2: number): [number, number, number] {
  let a = k1;
  let b = k2;
  if (a + b > ONE) {
    a = ONE - a;
    b = ONE - b;
  }
  return [(ONE - a - b) / ONE, a / ONE, b / ONE];
}

/** The per-point random number published as `seed`: 0 ≤ value < 1, a multiple of 2⁻²⁴. */
export function sprinkleRand(seed: number, index: number): number {
  return (pointPcgReference((pointPcgReference(((seed >>> 0) ^ SPRINKLE_RAND_SALT) >>> 0) ^ index) >>> 0) >>> (32 - SPRINKLE_BITS)) / ONE;
}

export interface SprinkleMesh {
  /** xyz per vertex: the reference pose. */
  readonly positions: ArrayLike<number>;
  /** Three vertex slots per triangle. */
  readonly indices: ArrayLike<number>;
  /** One value per vertex; absent = 1 everywhere. */
  readonly density?: ArrayLike<number>;
}

export interface SprinkleTable {
  /** Per triangle: the running sum of weighted areas up to and including it (f32). */
  readonly cumulative: Float32Array;
  readonly total: number;
  /** The last triangle with a weight above zero; meaningless while `total` is 0. */
  readonly last: number;
}

/**
 * The running sum the first draw is looked up in. A triangle weighs twice its area times the
 * sum of its three corners' density (a constant factor changes no share, so nothing is
 * divided out). A weight that is not above zero (no area, no density, a NaN) adds nothing.
 */
export function sprinkleTable(mesh: SprinkleMesh): SprinkleTable {
  const triangles = Math.floor(mesh.indices.length / 3);
  const cumulative = new Float32Array(triangles);
  const f = Math.fround;
  const at = (vertex: number, axis: number): number => mesh.positions[vertex * 3 + axis] as number;
  let running = 0;
  let last = 0;
  for (let t = 0; t < triangles; t += 1) {
    const [a, b, c] = [mesh.indices[t * 3] as number, mesh.indices[t * 3 + 1] as number, mesh.indices[t * 3 + 2] as number];
    const e1 = [0, 1, 2].map((axis) => f(at(b, axis) - at(a, axis))) as [number, number, number];
    const e2 = [0, 1, 2].map((axis) => f(at(c, axis) - at(a, axis))) as [number, number, number];
    const cross = [f(f(e1[1] * e2[2]) - f(e1[2] * e2[1])), f(f(e1[2] * e2[0]) - f(e1[0] * e2[2])), f(f(e1[0] * e2[1]) - f(e1[1] * e2[0]))] as const;
    const doubled = f(Math.sqrt(f(f(f(cross[0] * cross[0]) + f(cross[1] * cross[1])) + f(cross[2] * cross[2]))));
    let weight = doubled;
    if (mesh.density !== undefined) {
      const sum = f(f((mesh.density[a] as number) + (mesh.density[b] as number)) + (mesh.density[c] as number));
      weight = f(doubled * Math.max(sum, 0));
    }
    if (weight > 0) {
      running = f(running + weight);
      last = t;
    }
    cumulative[t] = running;
  }
  return { cumulative, total: running, last };
}

/** The triangle a first draw picks: the first whose running sum is above `draw / 2²⁴ × total`. */
export function sprinkleTriangle(table: SprinkleTable, k0: number): number {
  const x = Math.fround(Math.fround(k0 / ONE) * table.total);
  let low = 0;
  let high = table.last;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((table.cumulative[mid] as number) > x) high = mid;
    else low = mid + 1;
  }
  return low;
}

export interface SprinkledPoint {
  readonly triangle: number;
  /** The triangle's three vertex slots. */
  readonly prim: readonly [number, number, number];
  /** Their weights. */
  readonly primuv: readonly [number, number, number];
}

/** Where every point of a Count lands; `null` when the mesh has nothing to scatter on. */
export function sprinkleReference(mesh: SprinkleMesh, seed: number, count: number): SprinkledPoint[] | null {
  const table = sprinkleTable(mesh);
  if (!(table.total > 0)) return null;
  return Array.from({ length: count }, (_, index) => {
    const [k0, k1, k2] = sprinkleDraws(seed, index);
    const triangle = sprinkleTriangle(table, k0);
    return {
      triangle,
      prim: [mesh.indices[triangle * 3] as number, mesh.indices[triangle * 3 + 1] as number, mesh.indices[triangle * 3 + 2] as number] as const,
      primuv: sprinkleWeights(k1, k2),
    };
  });
}
