/**
 * T1955b — THE LATTICE A MESH SDF WRITES AND A POINT KERNEL READS, in one place.
 *
 * The Mesh SDF node (`src/nodes/definitions/mesh-sdf.ts`) builds a signed distance field of
 * a posed triangle mesh every frame into one half of a buffer pair; a Point Kernel with that
 * field on its `sdf` input reads it through helpers this module writes into the kernel's
 * prelude (`src/points/codegen.ts`). Both sides address the same words, so the layout is
 * declared once, here (§V349). Design: `docs/mesh-sdf-design-2026-12-02.md`.
 *
 * ONE HALF OF THE PAIR, as 32-bit words:
 *
 *   0..2   origin: the centre of cell (0, 0, 0), metres
 *   3      cell: the edge of one cell, metres
 *   4      band: the distance the field is clamped to, metres (Band Cells × cell); inside
 *          only with Fill Interior off (T1963b)
 *   5      built: 1 once a build wrote this half, 0 in a buffer nothing has written
 *   8..10  the mesh's minimum corner this frame
 *   12..14 its maximum corner
 *   64..   the cells, f32 signed distance (negative inside), cell (x, y, z) at
 *          64 + (z N + y) N + x — z slices are the `grid:NxNxN` claim's sheets
 *
 * The cells start at byte 256 (`STORAGE_OFFSET_ALIGNMENT`) so the `distance` region can be
 * bound alone, the way every packed region can.
 *
 * T2006b, a field built with PARTS (the Mesh SDF's Part attribute) carries two more arrays of
 * N³ words, each starting on the next 256-byte boundary after the one before it
 * (`meshSdfPartWord`, `meshSdfOtherWord`):
 *
 *   part   the part of the surface nearest the cell's centre within the band, in the low 8 bits
 *          (`MESH_SDF_NO_PART` where no surface is within the band); the high 24 bits are that
 *          distance's f32 bits with the low 8 cleared, the key the splat lowers atomically. With
 *          Fill Interior a cell beyond the band inside takes the part of its way out.
 *   other  the distance from the centre to the nearest surface of any part but that one (f32,
 *          metres, not signed, clamped to the band)
 */

import { STORAGE_OFFSET_ALIGNMENT } from "./packing.ts";

/** Bytes before the first cell: the frame, padded to the storage offset alignment. */
export const MESH_SDF_HEADER_BYTES = STORAGE_OFFSET_ALIGNMENT;
export const MESH_SDF_HEADER_WORDS = MESH_SDF_HEADER_BYTES / 4;

/** Word indices of the frame (see the module doc). */
export const MESH_SDF_WORD = {
  originX: 0,
  originY: 1,
  originZ: 2,
  cell: 3,
  band: 4,
  built: 5,
  minX: 8,
  minY: 9,
  minZ: 10,
  maxX: 12,
  maxY: 13,
  maxZ: 14,
} as const;

/** Words one half of the pair holds for a lattice of `n` cells a side (with parts, T2006b: three arrays). */
export function meshSdfWords(n: number, parts = false): number {
  return parts ? meshSdfOtherWord(n) + n * n * n : MESH_SDF_HEADER_WORDS + n * n * n;
}

/** T2006b: words one array of N³ cells takes, rounded up so the next one starts 256-byte aligned. */
function meshSdfArrayWords(n: number): number {
  return Math.ceil((n * n * n) / MESH_SDF_HEADER_WORDS) * MESH_SDF_HEADER_WORDS;
}

/** T2006b: the first word of the part array (a field built with parts). */
export function meshSdfPartWord(n: number): number {
  return MESH_SDF_HEADER_WORDS + meshSdfArrayWords(n);
}

/** T2006b: the first word of the other-part distance array (a field built with parts). */
export function meshSdfOtherWord(n: number): number {
  return MESH_SDF_HEADER_WORDS + 2 * meshSdfArrayWords(n);
}

/**
 * T2006b: a part word's low 8 bits where no surface lies within the band. A part is 0 to 254;
 * a larger value on the mesh is read as 254.
 */
export const MESH_SDF_NO_PART = 255;

/** T2006b: the two regions a field built with parts names on its edge beside `distance`. */
export const MESH_SDF_PART = "part";
export const MESH_SDF_OTHER = "other";

/**
 * The smallest Resolution that leaves the mesh room in the cube: Band Cells + 1 cells of
 * padding each side and at least one cell across the mesh.
 */
export function meshSdfMinimumResolution(bandCells: number): number {
  return 2 * (bandCells + 1) + 1;
}

/**
 * T1963b — the jumps of the interior fill, largest first, derived from the lattice. The mesh
 * spans at most `n − 2 (Band Cells + 1)` cells along any axis (the cube's cell is its longest
 * side over that), and a cell inside it lies within half of that of the surface, since a ray
 * along an axis leaves the body inside the box both ways. So the band cell it finds its way
 * out through is at most that many cells off along any axis, and jumps 2^k … 2, 1 reach any
 * offset below 2^(k+1): the first jump is the smallest power of two that covers it. Six
 * passes at 96 with Band Cells 3 (88 cells across, 44 deep, first jump 32).
 */
export function meshSdfFillSteps(n: number, bandCells: number): number[] {
  const reach = Math.ceil((n - 2 * (bandCells + 1)) / 2);
  let first = 1;
  while (2 * first - 1 < reach) first *= 2;
  const steps: number[] = [];
  for (let step = first; step >= 1; step /= 2) steps.push(step);
  return steps;
}

/**
 * What a kernel calls, detected by use (§V309): unread, the field binds nothing. The PREV
 * pair binds the other half of the producer's buffer, so it is detected on its own and a
 * kernel that only reads this frame spends one binding.
 */
export const SDF_NOW_REFERENCE = /\bsdf(?:At|Grad|Sample|Band|Part|OtherSample)\s*\(/;
export const SDF_PREV_REFERENCE = /\bsdfPrev(?:At|Grad|Sample|OtherSample)\s*\(/;
/** T2006b: the helpers that read a field's parts; they need a field built with a Part attribute. */
export const SDF_PART_REFERENCE = /\bsdf(?:Part|OtherSample|PrevOtherSample)\s*\(/;

/**
 * What the codegen needs of the edge: the cells a side, from its `grid:NxNxN` claim, and
 * (T2006b) whether the field carries parts (its edge names `part` and `other` regions).
 */
export interface KernelSdfRequest {
  readonly n: number;
  readonly parts?: boolean;
}

/**
 * The helpers, over the binding `now` (this frame's half) and, when the kernel reads last
 * frame's field, `prev` (the other half). WGSL cannot take a storage buffer as a function
 * argument without an extension, so the sampler is written once per binding.
 *
 * TRILINEAR between the eight cell centres round p, and its GRADIENT is the interpolant's
 * own derivative from the same eight loads, so `sdfAt` and `sdfGrad` agree: where the
 * distance is linear across the eight (a flat face) both are exact. Out of the box the read
 * is clamped to the box, whose outermost cells are further than the band from the mesh by
 * construction, so a point outside reads +band and a zero gradient.
 *
 * T1965b: `sdfSample(p)` is both from ONE sampling, (the unit gradient, the distance): the
 * eight loads once. `sdfAt` and `sdfGrad` each sample on their own, eight loads each, so a
 * kernel that wanted both, and last frame's too, spent 32 loads where 16 do. All three are
 * written over the one sampler, so `sdfSample(p)` is `vec4f(sdfGrad(p), sdfAt(p))` bit for
 * bit, and the same for the `Prev` three (`mesh-sdf.gpu.test.ts` asserts it on a device).
 */
export function meshSdfQueryWgsl(request: KernelSdfRequest, prev: boolean, parts = false): string {
  const n = request.n;
  const header = MESH_SDF_HEADER_WORDS;
  const sampler = (variable: string, suffix: string): string => `fn sdfTrilinear_${suffix}(p: vec3f) -> vec4f {
  let origin = vec3f(bitcast<f32>(${variable}[${MESH_SDF_WORD.originX}u]), bitcast<f32>(${variable}[${MESH_SDF_WORD.originY}u]), bitcast<f32>(${variable}[${MESH_SDF_WORD.originZ}u]));
  let h = bitcast<f32>(${variable}[${MESH_SDF_WORD.cell}u]);
  let u = clamp((p - origin) / h, vec3f(0.0), vec3f(${n - 1}.0));
  let i = min(vec3u(u), vec3u(${n - 2}u));
  let t = u - vec3f(i);
  let base = ${header}u + (i.z * ${n}u + i.y) * ${n}u + i.x;
  let c000 = bitcast<f32>(${variable}[base]);
  let c100 = bitcast<f32>(${variable}[base + 1u]);
  let c010 = bitcast<f32>(${variable}[base + ${n}u]);
  let c110 = bitcast<f32>(${variable}[base + ${n + 1}u]);
  let c001 = bitcast<f32>(${variable}[base + ${n * n}u]);
  let c101 = bitcast<f32>(${variable}[base + ${n * n + 1}u]);
  let c011 = bitcast<f32>(${variable}[base + ${n * n + n}u]);
  let c111 = bitcast<f32>(${variable}[base + ${n * n + n + 1}u]);
  let x00 = mix(c000, c100, t.x);
  let x10 = mix(c010, c110, t.x);
  let x01 = mix(c001, c101, t.x);
  let x11 = mix(c011, c111, t.x);
  let y0 = mix(x00, x10, t.y);
  let y1 = mix(x01, x11, t.y);
  let gx = mix(mix(c100 - c000, c110 - c010, t.y), mix(c101 - c001, c111 - c011, t.y), t.z);
  let gy = mix(x10 - x00, x11 - x01, t.z);
  return vec4f(vec3f(gx, gy, y1 - y0) / h, mix(y0, y1, t.z));
}
`;
  const unit = `fn sdfUnit_(g: vec3f) -> vec3f {
  let len = length(g);
  if (len > 0.0) { return g / len; }
  return vec3f(0.0);
}
`;
  const now = `/* T1955b: the signed distance to the mesh on the sdf input (metres, negative inside),
   THIS frame, trilinear between the eight cell centres round p; clamped to +sdfBand() outside,
   and to -sdfBand() inside only with the Mesh SDF's Fill Interior off (T1963b). */
fn sdfAt(p: vec3f) -> f32 { return sdfTrilinear_now(p).w; }
/* Out of the body: the unit gradient of that interpolant, zero where the field is flat. */
fn sdfGrad(p: vec3f) -> vec3f { return sdfUnit_(sdfTrilinear_now(p).xyz); }
/* T1965b: both from one read, vec4f(sdfGrad(p), sdfAt(p)): half the loads of calling the two. */
fn sdfSample(p: vec3f) -> vec4f {
  let s = sdfTrilinear_now(p);
  return vec4f(sdfUnit_(s.xyz), s.w);
}
/* This frame's band in metres: sdfAt never reads above +this (nor below -this without the fill). */
fn sdfBand() -> f32 { return bitcast<f32>(sdfNow[${MESH_SDF_WORD.band}u]); }
`;
  const previous = prev
    ? `/* Last frame's field, the same way; on the first frame, or after the field was rebuilt
   from nothing, it is this frame's. mix(sdfPrevAt(x), sdfAt(x), f) is the surface moving
   through the frame. */
fn sdfPrevAt(p: vec3f) -> f32 {
  if (sdfPrev[${MESH_SDF_WORD.built}u] == 1u) { return sdfTrilinear_prev(p).w; }
  return sdfTrilinear_now(p).w;
}
fn sdfPrevGrad(p: vec3f) -> vec3f {
  if (sdfPrev[${MESH_SDF_WORD.built}u] == 1u) { return sdfUnit_(sdfTrilinear_prev(p).xyz); }
  return sdfUnit_(sdfTrilinear_now(p).xyz);
}
/* T1965b: vec4f(sdfPrevGrad(p), sdfPrevAt(p)) from one read. mix(sdfPrevSample(x), sdfSample(x), f)
   is the surface moving through the frame, the way out and the distance together. */
fn sdfPrevSample(p: vec3f) -> vec4f {
  if (sdfPrev[${MESH_SDF_WORD.built}u] == 1u) {
    let s = sdfTrilinear_prev(p);
    return vec4f(sdfUnit_(s.xyz), s.w);
  }
  return sdfSample(p);
}
`
    : "";
  return `${sampler("sdfNow", "now")}${prev ? sampler("sdfPrev", "prev") : ""}${unit}${now}${previous}${parts ? meshSdfPartQueryWgsl(n, prev) : ""}`;
}

/**
 * T2006b — THE PARTS OF A FIELD, read by a kernel. A cell knows the part of its nearest surface
 * and the distance to the nearest surface of any other part; so at a cell the distance to the
 * nearest surface NOT of part q is exact: the cell's own (signed) distance when its nearest
 * part is not q, else its other-part distance. `sdfOtherSample(p, q)` interpolates that per-cell
 * value trilinearly between the eight centres round p, the way `sdfSample` interpolates the
 * distance, with the interpolant's own gradient. Where the cell's nearest surface is another
 * part the value is signed (negative inside the body); where it is q, the distance to the others
 * is not signed (a centre inside q and inside another part at once reads it positive).
 * `sdfPart(p)` is the part word of the cell whose centre is nearest p: no interpolation of ids.
 */
function meshSdfPartQueryWgsl(n: number, prev: boolean): string {
  const header = MESH_SDF_HEADER_WORDS;
  const part = meshSdfPartWord(n);
  const other = meshSdfOtherWord(n);
  const sampler = (variable: string, suffix: string): string => `fn sdfOtherCell_${suffix}(cell: u32, part: u32) -> f32 {
  if ((${variable}[${part}u + cell] & 255u) == part) { return bitcast<f32>(${variable}[${other}u + cell]); }
  return bitcast<f32>(${variable}[${header}u + cell]);
}
fn sdfOtherTrilinear_${suffix}(p: vec3f, part: u32) -> vec4f {
  let origin = vec3f(bitcast<f32>(${variable}[${MESH_SDF_WORD.originX}u]), bitcast<f32>(${variable}[${MESH_SDF_WORD.originY}u]), bitcast<f32>(${variable}[${MESH_SDF_WORD.originZ}u]));
  let h = bitcast<f32>(${variable}[${MESH_SDF_WORD.cell}u]);
  let u = clamp((p - origin) / h, vec3f(0.0), vec3f(${n - 1}.0));
  let i = min(vec3u(u), vec3u(${n - 2}u));
  let t = u - vec3f(i);
  let base = (i.z * ${n}u + i.y) * ${n}u + i.x;
  let c000 = sdfOtherCell_${suffix}(base, part);
  let c100 = sdfOtherCell_${suffix}(base + 1u, part);
  let c010 = sdfOtherCell_${suffix}(base + ${n}u, part);
  let c110 = sdfOtherCell_${suffix}(base + ${n + 1}u, part);
  let c001 = sdfOtherCell_${suffix}(base + ${n * n}u, part);
  let c101 = sdfOtherCell_${suffix}(base + ${n * n + 1}u, part);
  let c011 = sdfOtherCell_${suffix}(base + ${n * n + n}u, part);
  let c111 = sdfOtherCell_${suffix}(base + ${n * n + n + 1}u, part);
  let x00 = mix(c000, c100, t.x);
  let x10 = mix(c010, c110, t.x);
  let x01 = mix(c001, c101, t.x);
  let x11 = mix(c011, c111, t.x);
  let y0 = mix(x00, x10, t.y);
  let y1 = mix(x01, x11, t.y);
  let gx = mix(mix(c100 - c000, c110 - c010, t.y), mix(c101 - c001, c111 - c011, t.y), t.z);
  let gy = mix(x10 - x00, x11 - x01, t.z);
  return vec4f(vec3f(gx, gy, y1 - y0) / h, mix(y0, y1, t.z));
}
`;
  const now = `/* T2006b: the part of the surface nearest p (the Mesh SDF's Part attribute), from the cell whose
   centre is nearest p; ${MESH_SDF_NO_PART} where no surface is within the band. */
fn sdfPart(p: vec3f) -> u32 {
  let origin = vec3f(bitcast<f32>(sdfNow[${MESH_SDF_WORD.originX}u]), bitcast<f32>(sdfNow[${MESH_SDF_WORD.originY}u]), bitcast<f32>(sdfNow[${MESH_SDF_WORD.originZ}u]));
  let c = vec3u(clamp(round((p - origin) / bitcast<f32>(sdfNow[${MESH_SDF_WORD.cell}u])), vec3f(0.0), vec3f(${n - 1}.0)));
  return sdfNow[${part}u + (c.z * ${n}u + c.y) * ${n}u + c.x] & 255u;
}
/* T2006b: the surface nearest p among every part BUT \`part\`, this frame: vec4f(the unit way out of it,
   the distance to it), trilinear like sdfSample; clamped to +sdfBand() beyond the band. */
fn sdfOtherSample(p: vec3f, part: u32) -> vec4f {
  let s = sdfOtherTrilinear_now(p, part);
  return vec4f(sdfUnit_(s.xyz), s.w);
}
`;
  const previous = prev
    ? `/* T2006b: sdfOtherSample of last frame's field; on the first frame, this frame's. */
fn sdfPrevOtherSample(p: vec3f, part: u32) -> vec4f {
  if (sdfPrev[${MESH_SDF_WORD.built}u] == 1u) {
    let s = sdfOtherTrilinear_prev(p, part);
    return vec4f(sdfUnit_(s.xyz), s.w);
  }
  return sdfOtherSample(p, part);
}
`
    : "";
  return `${sampler("sdfNow", "now")}${prev ? sampler("sdfPrev", "prev") : ""}${now}${previous}`;
}
