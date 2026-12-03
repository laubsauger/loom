import { wgsl } from "../../runtime/backend/wgsl.ts";
import type { EmittedWgsl } from "../../runtime/backend/wgsl.ts";
import { SPRINKLE_BITS, SPRINKLE_RAND_SALT, SPRINKLE_STEPS } from "../../points/sprinkle.ts";

/**
 * T1888b (a) — Sprinkle: A BIND THAT RUNS WHEN IT MUST, then one thread per point.
 *
 * This file is `src/points/sprinkle.ts` in WGSL, step for step; the Dawn tests hold the two
 * together. Design and alternatives: `docs/sprinkle-design-2026-12-01.md`.
 *
 * ## The two passes
 *
 * 1. BIND — one workgroup. Its first lane reads the node's state words and the workgroup
 *    returns at once unless the binding is stale: this pass's storage is new or was cleared
 *    (`firstRun`, which also covers the mesh's own buffers being rebuilt for another
 *    topology), the stamp of the node's compile-time parameters moved, or nothing was bound
 *    yet (the mesh had not arrived: an unfed index list is all zeros, every triangle without
 *    area, §V1025). When stale, the lanes weigh the triangles side by side, and the first
 *    lane then walks the weights once, in order, and writes their running sum; the order is
 *    the reason one lane adds them (T2004b), so the sum is the reference's to the bit.
 * 2. SAMPLE — every point returns at once unless the bind pass just ran. Otherwise it
 *    takes its three draws from its slot number, binary-searches the running sum for its
 *    triangle and writes the binding and everything interpolated through it.
 *
 * So a frame that binds nothing costs two dispatches whose invocations read one word.
 *
 * ## State words (`state`)
 *
 * 0 stamp · 1 bound (1 when the running sum ended above zero) · 2 fresh (1 on the frame the
 * bind ran) · 3 last (the last triangle with weight) · 4 total (f32 bits) · 5 binds (how
 * many times the bind has run since the storage was made; what a test reads to know).
 */

/**
 * T2004b: the bind pass's lanes. WebGPU's baseline `maxComputeInvocationsPerWorkgroup` and
 * `maxComputeWorkgroupSizeX`, so every device runs it. One invocation walked the 37,000
 * triangles of the pom-pom body in 9.6-16.6 ms of one frame, every time a look with a
 * sprinkle came back on (its storage is new, so it binds again); most of that was each
 * triangle's nine scattered position reads, which the lanes now do side by side.
 */
export const SPRINKLE_BIND_LANES = 256;

/**
 * T2004b: triangles weighed and summed per round, in workgroup memory: eight a lane. Half
 * WebGPU's baseline `maxComputeWorkgroupStorageSize` (16,384 bytes), so the state word
 * beside it fits on every device. Summed from storage instead, the one lane adding up waited
 * on a storage read per triangle, and the bind still took 5.6-10.9 ms on the body.
 */
export const SPRINKLE_BIND_TILE = SPRINKLE_BIND_LANES * 8;

/** A whole upstream buffer, read by word offset (T1076). */
export interface SprinkleSource {
  /** Index into the pass's `pk_` bindings. */
  readonly group: number;
  /** First word of the attribute's region. */
  readonly word: number;
  /** Words from one vertex to the next. */
  readonly strideWords: number;
}

export interface SprinkleBindOptions {
  readonly groups: number;
  readonly position: SprinkleSource;
  /** The density attribute and the component of it that is read; absent = 1 everywhere. */
  readonly density?: SprinkleSource & { readonly component: number };
}

const groupDeclarations = (groups: number, first: number): string =>
  Array.from({ length: groups }, (_, group) => `@group(0) @binding(${first + group}) var<storage, read> pk_${group}: array<u32>;`).join("\n");

const readFloat = (source: SprinkleSource, vertex: string, component: number): string =>
  `bitcast<f32>(pk_${source.group}[${source.word}u + ${vertex} * ${source.strideWords}u${component === 0 ? "" : ` + ${component}u`}])`;

const readVec3 = (source: SprinkleSource, vertex: string): string =>
  `vec3f(${readFloat(source, vertex, 0)}, ${readFloat(source, vertex, 1)}, ${readFloat(source, vertex, 2)})`;

export function sprinkleBindWgsl(options: SprinkleBindOptions): EmittedWgsl {
  const density = options.density;
  const weight =
    density === undefined
      ? "let weight = doubled;"
      : `let weight = doubled * max((${readFloat(density, "a", density.component)} + ${readFloat(density, "b", density.component)}) + ${readFloat(density, "c", density.component)}, 0.0);`;
  return wgsl`struct SprinkleBindParams {
  triangles: u32,
  stamp: u32,
  firstRun: u32,
};

@group(0) @binding(0) var<uniform> params: SprinkleBindParams;
@group(0) @binding(1) var<storage, read> meshIndices: array<u32>;
@group(0) @binding(2) var<storage, read_write> cumulative: array<f32>;
@group(0) @binding(3) var<storage, read_write> state: array<u32>;
${groupDeclarations(options.groups, 4)}

const BIND_LANES: u32 = ${SPRINKLE_BIND_LANES}u;
const BIND_TILE: u32 = ${SPRINKLE_BIND_TILE}u;
var<workgroup> stale: u32;
var<workgroup> tile: array<f32, ${SPRINKLE_BIND_TILE}>;

/* ONE workgroup, a tile of triangles at a time. Its lanes weigh the tile's triangles side by
   side, lane 0 adds the weights up in triangle order in workgroup memory, and the lanes write
   the tile's running sums out: the running sum has one order, and it is the reference's. */
@compute @workgroup_size(${SPRINKLE_BIND_LANES})
fn main(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    let bound = params.firstRun == 0u && state[0] == params.stamp && state[1] == 1u;
    if (bound) { state[2] = 0u; }
    stale = select(1u, 0u, bound);
  }
  if (workgroupUniformLoad(&stale) == 0u) {
    return;
  }
  var running = 0.0;
  var last = 0u;
  for (var first = 0u; first < params.triangles; first = first + BIND_TILE) {
    let size = min(BIND_TILE, params.triangles - first);
    for (var k = lane; k < size; k = k + BIND_LANES) {
      let t = first + k;
      let a = meshIndices[t * 3u];
      let b = meshIndices[t * 3u + 1u];
      let c = meshIndices[t * 3u + 2u];
      let origin = ${readVec3(options.position, "a")};
      let doubled = length(cross(${readVec3(options.position, "b")} - origin, ${readVec3(options.position, "c")} - origin));
      ${weight}
      tile[k] = weight;
    }
    workgroupBarrier();
    if (lane == 0u) {
      for (var k = 0u; k < size; k = k + 1u) {
        let weight = tile[k];
        /* Not above zero adds nothing: no area, no density, and a NaN compares false. */
        if (weight > 0.0) {
          running = running + weight;
          last = first + k;
        }
        tile[k] = running;
      }
    }
    workgroupBarrier();
    for (var k = lane; k < size; k = k + BIND_LANES) {
      cumulative[first + k] = tile[k];
    }
    workgroupBarrier();
  }
  if (lane != 0u) {
    return;
  }
  var binds = state[5] + 1u;
  if (params.firstRun == 1u) { binds = 1u; }
  state[0] = params.stamp;
  state[1] = select(0u, 1u, running > 0.0);
  state[2] = 1u;
  state[3] = last;
  state[4] = bitcast<u32>(running);
  state[5] = binds;
}`;
}

/** One attribute of the mesh carried onto the points. */
export interface SprinkleCarried extends SprinkleSource {
  readonly components: number;
  /** First word of its region in the output buffer; the stride is the input's. */
  readonly outWord: number;
  /** Blended by the weights, or taken whole from the corner with the largest weight. */
  readonly blend: boolean;
}

export interface SprinkleSampleOptions {
  readonly groups: number;
  readonly position: SprinkleSource;
  /** Absent: the triangle's own normal. */
  readonly normal?: SprinkleSource;
  readonly carried: ReadonlyArray<SprinkleCarried>;
  /** First word of each published region in the output buffer. */
  readonly out: {
    readonly position: number;
    readonly normal: number;
    readonly prim: number;
    readonly primuv: number;
    readonly id: number;
    readonly seed: number;
  };
}

export function sprinkleSampleWgsl(options: SprinkleSampleOptions): EmittedWgsl {
  const out = options.out;
  const carried = options.carried
    .flatMap((attribute) =>
      Array.from({ length: attribute.components }, (_, component) => {
        const tail = component === 0 ? "" : ` + ${component}u`;
        const word = (vertex: string): string => `pk_${attribute.group}[${attribute.word}u + ${vertex} * ${attribute.strideWords}u${tail}]`;
        const target = `out_points[${attribute.outWord}u + i * ${attribute.strideWords}u${tail}]`;
        return attribute.blend
          ? `  ${target} = bitcast<u32>(select(0.0, (w.x * bitcast<f32>(${word("a")}) + w.y * bitcast<f32>(${word("b")})) + w.z * bitcast<f32>(${word("c")}), bound));`
          : `  ${target} = select(0u, ${word("corner")}, bound);`;
      }),
    )
    .join("\n");
  const blendedNormal =
    options.normal === undefined
      ? "let blended = vec3f(0.0);"
      : `let blended = (w.x * ${readVec3(options.normal, "a")} + w.y * ${readVec3(options.normal, "b")}) + w.z * ${readVec3(options.normal, "c")};`;
  return wgsl`struct SprinkleSampleParams {
  count: u32,
  offset0: u32,
  offset1: u32,
  offset2: u32,
  seed: u32,
};

@group(0) @binding(0) var<uniform> params: SprinkleSampleParams;
@group(0) @binding(1) var<storage, read> meshIndices: array<u32>;
@group(0) @binding(2) var<storage, read> cumulative: array<f32>;
@group(0) @binding(3) var<storage, read> state: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_points: array<u32>;
${groupDeclarations(options.groups, 5)}

/* A draw is below DRAW_ONE, a power of two no larger than f32 holds whole: draw × DRAW_SCALE is exact. */
const DRAW_SHIFT: u32 = ${32 - SPRINKLE_BITS}u;
const DRAW_ONE: u32 = ${1 << SPRINKLE_BITS}u;
const DRAW_SCALE: f32 = ${1 / (1 << SPRINKLE_BITS)};

/* The point kernels' PCG (points/rng.ts, pointPcgReference), constant for constant. */
fn sprinklePcg(value: u32) -> u32 {
  let s = value * 747796405u + 2891336453u;
  let word = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (word >> 22u) ^ word;
}

fn store3(word: u32, i: u32, v: vec3f) {
  out_points[word + i * 4u] = bitcast<u32>(v.x);
  out_points[word + i * 4u + 1u] = bitcast<u32>(v.y);
  out_points[word + i * 4u + 2u] = bitcast<u32>(v.z);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= params.count) {
    return;
  }
  /* Bound on an earlier frame: nothing moves. */
  if (state[2] == 0u) {
    return;
  }
  let bound = state[1] == 1u;

  /* Three draws from the slot number alone: point i does not know the count. */
  let k0 = (params.offset0 + i * ${SPRINKLE_STEPS[0]}u) >> DRAW_SHIFT;
  var k1 = (params.offset1 + i * ${SPRINKLE_STEPS[1]}u) >> DRAW_SHIFT;
  var k2 = (params.offset2 + i * ${SPRINKLE_STEPS[2]}u) >> DRAW_SHIFT;

  /* The first triangle whose running sum is above the draw. A triangle without weight
     repeats the sum before it, so it is never the first; a draw that rounds up to the
     total finds none above it and takes the last triangle that has weight. */
  let x = (f32(k0) * DRAW_SCALE) * bitcast<f32>(state[4]);
  var low = 0u;
  var high = state[3];
  for (var step = 0u; step < 32u; step = step + 1u) {
    if (low >= high) { break; }
    let mid = (low + high) >> 1u;
    if (cumulative[mid] > x) { high = mid; } else { low = mid + 1u; }
  }
  let triangle = low;
  let a = meshIndices[triangle * 3u];
  let b = meshIndices[triangle * 3u + 1u];
  let c = meshIndices[triangle * 3u + 2u];

  /* The unit square folded along its diagonal, in whole numbers: the three weights are
     multiples of DRAW_SCALE and sum to one exactly. */
  if (k1 + k2 > DRAW_ONE) {
    k1 = DRAW_ONE - k1;
    k2 = DRAW_ONE - k2;
  }
  let w = vec3f(f32(DRAW_ONE - k1 - k2), f32(k1), f32(k2)) * DRAW_SCALE;
  var corner = a;
  if (w.y > w.x && w.y >= w.z) { corner = b; }
  if (w.z > w.x && w.z > w.y) { corner = c; }

  let pa = ${readVec3(options.position, "a")};
  let pb = ${readVec3(options.position, "b")};
  let pc = ${readVec3(options.position, "c")};
  ${blendedNormal}
  var normal = cross(pb - pa, pc - pa);
  if (dot(blended, blended) > 0.0) { normal = blended; }
  if (dot(normal, normal) > 0.0) { normal = normalize(normal); } else { normal = vec3f(0.0, 1.0, 0.0); }

  /* Nothing to scatter on yet: the point is nowhere, with no weights, until a bind succeeds. */
  store3(${out.position}u, i, select(vec3f(0.0), (w.x * pa + w.y * pb) + w.z * pc, bound));
  store3(${out.normal}u, i, select(vec3f(0.0, 1.0, 0.0), normal, bound));
  store3(${out.primuv}u, i, select(vec3f(0.0), w, bound));
  out_points[${out.prim}u + i * 4u] = select(0u, a, bound);
  out_points[${out.prim}u + i * 4u + 1u] = select(0u, b, bound);
  out_points[${out.prim}u + i * 4u + 2u] = select(0u, c, bound);
  out_points[${out.prim}u + i * 4u + 3u] = select(0u, triangle, bound);
  out_points[${out.id}u + i] = i;
  out_points[${out.seed}u + i] = bitcast<u32>(f32(sprinklePcg(sprinklePcg(params.seed ^ ${SPRINKLE_RAND_SALT}u) ^ i) >> DRAW_SHIFT) * DRAW_SCALE);
${carried}
}`;
}
