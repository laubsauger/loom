import { wgsl } from "../../runtime/backend/wgsl.ts";
import type { EmittedWgsl } from "../../runtime/backend/wgsl.ts";
import { NBR_NONE, NBR_SCAN_BLOCK, NBR_START, NBR_WORD, nbrCellOfWgsl } from "../../points/neighbours.ts";

/**
 * T1946b — the passes that build a Point Kernel's neighbour grid over its own points, before
 * its first run of the frame. The layout they write is `src/points/neighbours.ts`; the
 * reasoning is `docs/neighbour-grid-design-2026-12-02.md`. A counting sort (Hoetzlein 2014):
 *
 *   clear    one thread a bucket: every count to 0, and the header
 *   count    one thread a slot: its cell, its bucket on the torus, and its arrival in that
 *            bucket (atomicAdd on the bucket's count)
 *   blocks   one workgroup per 512 buckets: the counts' exclusive scan within the block, in
 *            place, and the block's total
 *   top      one workgroup: the exclusive scan of the block totals, and the grand total
 *   add      one workgroup per block: its offset onto its 512 starts
 *   scatter  one thread a slot: into its bucket's range, in the order it arrived
 *   rank     one thread a slot: its place in its bucket is how many of the bucket's slots are
 *            lower than its own; written there in the list
 *
 * DETERMINISM. The counts are sums of 1, whatever order the threads arrive in. The arrival
 * order the count pass hands out is NOT (§V74's reason for barring atomics), and the scatter
 * writes in it; but only the rank pass's list is bound to any reader, and it is a pure function
 * of the SET of slots in each bucket: slots ascending. So the index is bit-identical run to run.
 *
 * Every text is one text for every grid and every capacity: the sizes ride the uniform block.
 */

/** Threads a workgroup in every pass but `top`'s one workgroup, which has as many. */
export const NBR_WORKGROUP = 256;

const START = NBR_START;

/**
 * The uniform block every pass declares. `count` is the slots the kernel has (its capacity),
 * `grid` the buckets a side, `cell` the cell in metres and `inverse` its reciprocal (computed
 * once, in f64 and rounded to f32, where the per-frame values are made).
 */
const BUILD_STRUCT = `struct NbrBuild {
  count: u32,
  grid: u32,
  cell: f32,
  inverse: f32,
};

@group(0) @binding(0) var<uniform> build: NbrBuild;`;

/** The list's first word for this grid (`nbrListWord`), from the block. */
const LIST = `(${START}u + build.grid * build.grid * build.grid + 1u)`;

/** Pass 1, one thread a bucket and one more (start[G³]): every count to 0; the header. */
export function nbrClearWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<u32>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let buckets = build.grid * build.grid * build.grid;
  if (gid.x == 0u) {
    nbr[${NBR_WORD.cell}u] = bitcast<u32>(build.cell);
    nbr[${NBR_WORD.inverse}u] = bitcast<u32>(build.inverse);
    nbr[${NBR_WORD.grid}u] = build.grid;
    nbr[3u] = 0u;
  }
  if (gid.x <= buckets) {
    nbr[${START}u + gid.x] = 0u;
  }
}`;
}

/**
 * Pass 2, one thread a slot. With a mask, a slot whose mask word is 0 (f32 0 or -0, u32 0)
 * is left out: its bucket is NONE. The work buffer's first `count` words are each slot's
 * bucket, the next `count` its arrival in it.
 */
export function nbrCountWgsl(mask: "f32" | "u32" | undefined): EmittedWgsl {
  const maskBinding = mask === undefined ? "" : "\n@group(0) @binding(4) var<storage, read> mask: array<u32>;";
  const included = mask === undefined ? "true" : mask === "f32" ? "bitcast<f32>(mask[i]) != 0.0" : "mask[i] != 0u";
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> work: array<u32>;
@group(0) @binding(3) var<storage, read> positions: array<vec3f>;${maskBinding}

${nbrCellOfWgsl("cellOf")}
@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= build.count) {
    return;
  }
  var bucket = ${NBR_NONE}u;
  if (${included}) {
    let wrap = i32(build.grid) - 1;
    let c = vec3u(cellOf(positions[i], build.inverse) & vec3i(wrap));
    bucket = (c.z * build.grid + c.y) * build.grid + c.x;
    work[build.count + i] = atomicAdd(&nbr[${START}u + bucket], 1u);
  }
  work[i] = bucket;
}`;
}

/**
 * Pass 3, one workgroup per block of 512 buckets: each thread sums its two, the workgroup
 * scans the 256 sums (Hillis and Steele), and each count becomes its exclusive prefix within
 * the block. The block's total goes to the work buffer after the three per-slot arrays.
 */
export function nbrScanBlocksWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<u32>;
@group(0) @binding(2) var<storage, read_write> work: array<u32>;

var<workgroup> partial: array<u32, ${NBR_WORKGROUP}>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let base = ${START}u + wid.x * ${NBR_SCAN_BLOCK}u + 2u * lid.x;
  let a = nbr[base];
  let b = nbr[base + 1u];
  let pair = a + b;
  partial[lid.x] = pair;
  workgroupBarrier();
  for (var offset = 1u; offset < ${NBR_WORKGROUP}u; offset = offset << 1u) {
    var add = 0u;
    if (lid.x >= offset) {
      add = partial[lid.x - offset];
    }
    workgroupBarrier();
    partial[lid.x] = partial[lid.x] + add;
    workgroupBarrier();
  }
  let before = partial[lid.x] - pair;
  nbr[base] = before;
  nbr[base + 1u] = before + a;
  if (lid.x == ${NBR_WORKGROUP - 1}u) {
    work[3u * build.count + wid.x] = partial[lid.x];
  }
}`;
}

/**
 * Pass 4, one workgroup: the block totals' exclusive scan, in place (each thread walks its
 * run of blocks, the workgroup scans the runs' totals), and the grand total into start[G³].
 */
export function nbrScanTopWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<u32>;
@group(0) @binding(2) var<storage, read_write> work: array<u32>;

var<workgroup> partial: array<u32, ${NBR_WORKGROUP}>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(local_invocation_id) lid: vec3u) {
  let buckets = build.grid * build.grid * build.grid;
  let blocks = buckets / ${NBR_SCAN_BLOCK}u;
  let per = (blocks + ${NBR_WORKGROUP - 1}u) / ${NBR_WORKGROUP}u;
  let first = 3u * build.count + lid.x * per;
  let last = 3u * build.count + min((lid.x + 1u) * per, blocks);
  var total = 0u;
  for (var k = first; k < last; k += 1u) {
    total += work[k];
  }
  partial[lid.x] = total;
  workgroupBarrier();
  for (var offset = 1u; offset < ${NBR_WORKGROUP}u; offset = offset << 1u) {
    var add = 0u;
    if (lid.x >= offset) {
      add = partial[lid.x - offset];
    }
    workgroupBarrier();
    partial[lid.x] = partial[lid.x] + add;
    workgroupBarrier();
  }
  var running = partial[lid.x] - total;
  for (var k = first; k < last; k += 1u) {
    let block = work[k];
    work[k] = running;
    running += block;
  }
  if (lid.x == ${NBR_WORKGROUP - 1}u) {
    nbr[${START}u + buckets] = partial[lid.x];
  }
}`;
}

/** Pass 5, one workgroup per block: the block's offset onto its 512 starts. */
export function nbrScanAddWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<u32>;
@group(0) @binding(2) var<storage, read_write> work: array<u32>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) lid: vec3u) {
  let offset = work[3u * build.count + wid.x];
  let base = ${START}u + wid.x * ${NBR_SCAN_BLOCK}u + 2u * lid.x;
  nbr[base] = nbr[base] + offset;
  nbr[base + 1u] = nbr[base + 1u] + offset;
}`;
}

/** Pass 6, one thread a slot: into its bucket's range at its arrival, in the work buffer. */
export function nbrScatterWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read> nbr: array<u32>;
@group(0) @binding(2) var<storage, read_write> work: array<u32>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= build.count) {
    return;
  }
  let bucket = work[i];
  if (bucket == ${NBR_NONE}u) {
    return;
  }
  work[2u * build.count + nbr[${START}u + bucket] + work[build.count + i]] = i;
}`;
}

/**
 * Pass 7, one thread a slot: its place in its bucket is how many of the bucket's slots are
 * lower than its own, so each bucket's run of the list ascends whatever order the scatter
 * wrote. A bucket of k slots costs k reads a slot: k² for the bucket, which is small for any
 * cell the size of the query radius and is the price of a degenerate set (all in one cell).
 */
export function nbrRankWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}
@group(0) @binding(1) var<storage, read_write> nbr: array<u32>;
@group(0) @binding(2) var<storage, read> work: array<u32>;

@compute @workgroup_size(${NBR_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= build.count) {
    return;
  }
  let bucket = work[i];
  if (bucket == ${NBR_NONE}u) {
    return;
  }
  let begin = nbr[${START}u + bucket];
  let end = nbr[${START}u + bucket + 1u];
  let scattered = 2u * build.count;
  var rank = 0u;
  for (var k = begin; k < end; k += 1u) {
    rank += select(0u, 1u, work[scattered + k] < i);
  }
  nbr[${LIST} + begin + rank] = i;
}`;
}

