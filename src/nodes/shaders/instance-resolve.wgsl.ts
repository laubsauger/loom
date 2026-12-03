import { generatedOnce, wgsl } from "../../runtime/backend/wgsl.ts";
import type { EmittedWgsl } from "../../runtime/backend/wgsl.ts";
import { ATTRIBUTE_STRIDES, type PointAttributeType } from "../../points/attributes.ts";
import { regionAccessorWgsl, regionStoreWgsl } from "../../points/packing.ts";

/**
 * T1581b — MESH INSTANCING, the half that runs ONCE PER INSTANCE
 * (docs/mesh-instancing-design-2026-10-05.md, D5 and D8).
 *
 * A geometry in Instances mode with Shape: Mesh draws its mesh in many passes — the lit
 * draw, up to three G-buffer layers, a sweep per casting light (six for a point light), the
 * AO prepass, the Depth output. Every one of them needs each instance's transform, and
 * a ring of 716 triangles runs its vertex stage 2,148 times. So the transform is NOT
 * evaluated there. This compute pass reads the mapped point attributes once a frame,
 * builds
 *
 *     record_i = Object · Instance_i
 *     Instance_i = T(position_i + translate) · R(orient_i) · S(scale · scale_i)
 *
 * and writes it as the three rows of a 3×4 matrix per slot. Every draw then reads three
 * vec4f and does one affine transform per vertex. That makes this function the ONE place
 * the instance chain is written down: the lit generator, the depth generator and whatever
 * draws these instances next all read what it wrote.
 *
 * `scale_i` is one number, or three (T1929b): a size per axis along the shape's own axes,
 * applied before the turn, so a stretched instance is never sheared by it. The draws' normals
 * already take the record's cofactor, the inverse transpose such a stretch needs.
 *
 * ## Only the instances that are drawn are drawn (F1)
 *
 * An instance may not be drawn at all: its Group predicate says no, or its slot is beyond a
 * counted pointset's live count. The first build wrote such an instance a ZERO matrix. That
 * removed its pixels and none of its work: every pass still ran the whole mesh's vertex
 * stage for it, and a 152,490-vertex hull that kept 1 of 631 points cost 56 ms a pass
 * instead of 1.
 *
 * So a geometry that CAN leave instances out (`compact`: it has a Group, or its points are
 * counted) compacts here. Besides the records the pass writes
 *
 *     visible[k]  the slot of the k-th accepted instance, in slot order
 *     drawArgs    (vertexCount, accepted count, 0, 0): the indirect arguments of every draw
 *
 * and a draw runs `accepted count` instances, reading its record at `visible[drawn]`. A
 * rejected instance is in no draw of any pass. The records stay indexed by the POINT'S
 * SLOT, so a material's `instanceId` and its `struct Instance` fields name the same point
 * every frame whatever is rejected around it.
 *
 * ONE dispatch of ONE workgroup does all of it, deterministically and without atomics. Each
 * of its 256 invocations owns a contiguous run of slots: it resolves them and counts the
 * ones it accepts, the invocations meet at a `workgroupBarrier()`, and each then knows how
 * many were accepted before its run and writes its own into `visible` from there. The runs
 * are disjoint and in slot order, so the list is too. Measured (M3 Max, Dawn on Metal):
 * 0.07 to 0.13 ms at 4,000 slots, 0.66 ms at 100,000, 2.6 ms at a million, where a kernel
 * over the same slots at the GPU's full width is 0.07, 0.07 and 0.26.
 *
 * ## Wide, over many slots (T1990b)
 *
 * One workgroup walks its slots 256 at a time, so above some size that walk is the frame's
 * cost: 1.8 ms at 240,000 live slots and 4.8 ms at 720,000 on the pom-pom Dust. A geometry
 * over more slots than `RESOLVE_WIDE_FROM` compacts in THREE dispatches instead, each the
 * GPU wide, and lists the same slots in the same order:
 *
 *     resolve   a workgroup per block of 256 slots, a slot an invocation: resolves what it
 *               accepts and writes the block's accepted set as 8 words of bits into `scan`
 *     count     one workgroup: each invocation sums the bits of a run of blocks, the
 *               invocations meet at a barrier, and each writes where its blocks' slots start
 *               in `visible` (their offsets, after the masks in `scan`) and the last writes
 *               the indirect arguments
 *     list      a workgroup per block again: an accepted slot's place in `visible` is its
 *               block's offset plus the bits set below its own
 *
 * Still deterministic and without atomics, and the list is the accepted slots ascending,
 * exactly as the one workgroup writes it (`instance-resolve-wide.gpu.test.ts` compares the
 * two byte for byte). The lifecycle's scan (`points/lifecycle.ts`) is not reused: it scans a
 * flag per slot into a word per slot and its block totals on one thread, where a bit per
 * slot is all this needs and the count pass is 256 wide. On the Dust (720,000 slots) the
 * three passes are 0.31 ms where the one workgroup was 4.8 to 10. Below `RESOLVE_WIDE_FROM`
 * the one workgroup stays: the two passes more cost CPU, and there it saves too little GPU.
 *
 * A geometry that draws EVERY point does none of this: its draws take a literal count and
 * the pass is the plain one below, a slot an invocation at the GPU's full width. That is
 * not a detail. An INDIRECT draw costs about 0.05 ms of GPU each on this machine (0.12
 * without `indirect-first-instance`), and a Render draws a geometry in up to fifteen passes;
 * paid by thirteen geometries that leave nothing out, it was 7 to 18 ms a frame for nothing.
 *
 * ## Addressing: whole buffers, read by offset
 *
 * Point storage is packed (T1076): every attribute of one producer is a region of one
 * buffer. This pass — and the draws that read the records — bind each distinct buffer ONCE,
 * whole, as `array<u32>`, and read attributes through `regionAccessorWgsl`, the point
 * kernels' own accessor. A draw's binding count is then the number of PRODUCERS it reads,
 * whatever is mapped, against the baseline of eight storage buffers a stage (§V588).
 */

/** One attribute read out of a packed buffer that is bound whole: which binding, where, what. */
export interface PackedRead {
  /** Index of the bound buffer (`<prefix><group>` in the generated text). */
  readonly group: number;
  /** Byte offset of the attribute's region inside that buffer. */
  readonly offset: number;
  readonly type: PointAttributeType;
}

/** `fn <name>(slot: u32) -> <type>` reading one region of `<prefix><group>`. */
export function packedAccessorWgsl(fnName: string, prefix: string, read: PackedRead): string {
  return regionAccessorWgsl(fnName, `${prefix}${read.group}`, { type: read.type, offset: read.offset, stride: ATTRIBUTE_STRIDES[read.type] });
}

/** `@group(0) @binding(base + g) var<storage, read> <prefix><g>: array<u32>;` for g in 0..groups-1. */
export function packedBindingsWgsl(prefix: string, groups: number, baseBinding: number): string {
  return Array.from({ length: groups }, (_, group) => `@group(0) @binding(${baseBinding + group}) var<storage, read> ${prefix}${group}: array<u32>;\n`).join("");
}

/** Byte offsets of the record's regions inside the record buffer (see `instanceRecordAttributes`). */
export interface InstanceRecordOffsets {
  readonly m0: number;
  readonly m1: number;
  readonly m2: number;
  /** Present when Tint is mapped: the instance's own tint. */
  readonly tint?: number;
  /** The material's `struct Instance` fields the geometry bound, by field name (D9). */
  readonly fields?: Readonly<Record<string, { readonly offset: number; readonly type: PointAttributeType }>>;
  /**
   * F1: the slots of the accepted instances, dense, in slot order: one u32 a slot. Present
   * exactly when the geometry compacts (it has a Group, or its points are counted).
   */
  readonly visible?: number;
}

export interface InstanceResolveOptions {
  /** How many source buffers are bound, as `source0..`. */
  readonly groups: number;
  /** Where each instance is: a vec3f attribute (`position` unless Translate is mapped). */
  readonly translate: PackedRead;
  /** A unit quaternion per instance (x, y, z, w). Absent: no turn. */
  readonly orient?: PackedRead;
  /**
   * A per-instance size factor: an f32, or one channel of a float vector, or (T1929b) a whole
   * vec3f, a factor for each of the shape's own axes.
   */
  readonly scale?: PackedRead & { readonly channel?: string };
  /** A per-instance tint, copied into the record. */
  readonly tint?: PackedRead;
  /** The Group predicate: an instance it rejects is in no draw. */
  readonly group?: { readonly expression: string; readonly binds: ReadonlyArray<{ readonly attribute: string; readonly read: PackedRead }> };
  /**
   * The material's `struct Instance` fields this geometry bound (D9): each is COPIED from
   * its point attribute (or one channel of it) into the record's region of that name, so the
   * fragment stage reads it at the instance's slot and no draw binds the points.
   */
  readonly fields?: ReadonlyArray<{ readonly name: string; readonly read: PackedRead; readonly channel?: string }>;
  /** The points are COUNTED: a slot at or beyond the live count (`liveCount[0]`) is in no draw. */
  readonly counted?: boolean;
  /** Needs `visible` when it has a `group` or is `counted`: that is what compacting means. */
  readonly record: InstanceRecordOffsets;
  /**
   * T1689b: the geometry has a SHADOW MESH and compacts: the pass writes a second set of
   * indirect arguments, the same count with the shadow mesh's vertices
   * (`params.shadowVertexCount`), into `shadowDrawArgs`, bound after the sources.
   */
  readonly shadowArgs?: boolean;
  /**
   * T1990b: a compacting resolve over more than `RESOLVE_WIDE_FROM` slots runs WIDE (see the
   * header): this pass resolves and writes each block's accepted bits into `scan`, and
   * `instanceCountWgsl` and `instanceListWgsl` count and list them. Ignored when nothing is
   * compacted. Absent, not one byte of the one-workgroup pass changes.
   */
  readonly wide?: boolean;
}

/** F1: does a resolve with these options leave instances out, and so compact and count? */
export function resolveCompacts(options: Pick<InstanceResolveOptions, "group" | "counted">): boolean {
  return options.group !== undefined || options.counted === true;
}

/** The record buffer's binding name in the resolve pass, and the prefix of its sources. */
export const RESOLVE_RECORDS_BINDING = "records";
export const RESOLVE_SOURCE_PREFIX = "source";
/** T1689b: the shadow mesh's indirect arguments, when the pass writes them. */
export const RESOLVE_SHADOW_ARGS_BINDING = "shadowDrawArgs";
/** F1: the indirect arguments the pass writes, and a counted pointset's live count. */
export const RESOLVE_ARGS_BINDING = "drawArgs";
export const RESOLVE_LIVE_BINDING = "liveCount";
/** F1: the invocations of the one workgroup. The WebGPU baseline allows no more per workgroup. */
export const RESOLVE_LANES = 256;
/** The plain pass's workgroup: one slot an invocation. */
export const RESOLVE_PLAIN_WORKGROUP = 64;
/** T1990b: the wide passes' scratch, `scan`: a block's accepted bits, then where each block's slots start. */
export const RESOLVE_SCAN_BINDING = "scan";
/** T1990b: a wide block is one workgroup of `RESOLVE_LANES` slots, its accepted set eight words of bits. */
const BLOCK_WORDS = RESOLVE_LANES / 32;

/**
 * T1990b: above how many slots a compacting resolve runs wide. MEASURED, not chosen (M3 Max,
 * Dawn on Metal, both paths in lockstep in one process, eight geometries a document so the
 * difference clears the timer's 0.066 ms step). Per geometry, the wide passes' GPU time
 * against the one workgroup's: +0.04 ms at 500 slots, +0.009 at 8,000, −0.009 at 12,000,
 * −0.033 at 16,000, −0.058 at 24,000, −0.16 at 48,000, −2.8 at 240,000. The two passes more
 * cost 0.045 ms of CPU a frame at every size. So the GPU crosses at about 10,000 slots, and
 * its saving covers the CPU's cost from about 20,000 (interpolated, 16,000 to 24,000).
 */
export const RESOLVE_WIDE_FROM = 20_000;

/** T1990b: does a compacting resolve over `capacity` slots run wide? */
export function resolveRunsWide(capacity: number): boolean {
  return capacity > RESOLVE_WIDE_FROM;
}

/** T1990b: the blocks of a wide resolve over `capacity` slots: a workgroup each in its resolve and list passes. */
export function resolveBlocks(capacity: number): number {
  return Math.ceil(capacity / RESOLVE_LANES);
}

/** T1990b: the u32 words of a wide resolve's `scan`: eight of bits and one offset per block. */
export function resolveScanWords(capacity: number): number {
  return resolveBlocks(capacity) * (BLOCK_WORDS + 1);
}

/** How many workgroups a resolve pass over `capacity` slots dispatches (T1990b: wide above `RESOLVE_WIDE_FROM`). */
export function resolveWorkgroups(compact: boolean, capacity: number): readonly [number, number, number] {
  if (!compact) return [Math.ceil(capacity / RESOLVE_PLAIN_WORKGROUP), 1, 1];
  return resolveRunsWide(capacity) ? [resolveBlocks(capacity), 1, 1] : [1, 1, 1];
}

/**
 * T1990b: the uniform block of the wide resolve's count and list passes: how many slots, and
 * the vertex counts the arguments start with. Their values are `compactUniforms`.
 */
/* A FRAGMENT interpolated into the passes below (§T1335b: the brand is for pass text). */
function compactParamsWgsl(shadowArgs: boolean): string {
  return `struct CompactParams {
  count: u32,               // slots
  vertexCount: u32,         // the shape's vertices: the first of the indirect arguments
${shadowArgs ? "  shadowVertexCount: u32,   // the shadow mesh's vertices: the first of ITS indirect arguments\n" : ""}};`;
}

/** T1990b: the values of `CompactParams`, from the resolve pass's own. */
export function compactUniforms(resolve: { readonly count: number; readonly vertexCount: number; readonly shadowVertexCount?: number }): Record<string, number> {
  return { count: resolve.count, vertexCount: resolve.vertexCount, ...(resolve.shadowVertexCount === undefined ? {} : { shadowVertexCount: resolve.shadowVertexCount }) };
}

/** The uniform block every resolve pass declares. */
/* A FRAGMENT interpolated into the pass below (§T1335b: the brand is for pass text). */
function resolveParamsWgsl(shadowArgs: boolean): string {
  return `struct ResolveParams {
  object0: vec4f,           // the object matrix, as the three rows of its 3x4
  object1: vec4f,
  object2: vec4f,
  translate: vec4f,         // xyz: Translate's own value, added to every instance
  scale: vec4f,             // x: Size's own value, multiplied into every instance
  count: u32,               // slots to resolve
  vertexCount: u32,         // the shape's vertices: the first of the indirect arguments
${shadowArgs ? "  shadowVertexCount: u32,   // the shadow mesh's vertices: the first of ITS indirect arguments\n" : ""}};`;
}

/**
 * T1990b — the wide resolve's COUNT: one workgroup over the blocks' bits. Each invocation
 * owns a contiguous run of blocks and sums what they accepted, the invocations meet at a
 * barrier, and each then writes where each of its blocks' slots start in `visible`, after
 * the masks in `scan`. The last invocation has summed every block: it writes the indirect
 * arguments, as the one-workgroup pass does.
 */
export const instanceCountWgsl = generatedOnce("instanceCountWgsl", buildInstanceCountWgsl);
function buildInstanceCountWgsl(options: { readonly shadowArgs: boolean }): EmittedWgsl {
  const args = (binding: string, vertices: string): string => `
    ${binding}[0] = ${vertices};
    ${binding}[1] = at;
    ${binding}[2] = 0u;
    ${binding}[3] = 0u;`;
  return wgsl`${compactParamsWgsl(options.shadowArgs)}

@group(0) @binding(0) var<uniform> params: CompactParams;
@group(0) @binding(1) var<storage, read_write> ${RESOLVE_SCAN_BINDING}: array<u32>;
@group(0) @binding(2) var<storage, read_write> ${RESOLVE_ARGS_BINDING}: array<u32>;
${options.shadowArgs ? `@group(0) @binding(3) var<storage, read_write> ${RESOLVE_SHADOW_ARGS_BINDING}: array<u32>;\n` : ""}
/* How many slots each invocation's blocks accepted: written by its owner, read after the barrier. */
var<workgroup> acceptedBy: array<u32, ${RESOLVE_LANES}>;

fn acceptedIn(block: u32) -> u32 {
  var kept = 0u;
  for (var word = 0u; word < ${BLOCK_WORDS}u; word++) {
    kept += countOneBits(${RESOLVE_SCAN_BINDING}[block * ${BLOCK_WORDS}u + word]);
  }
  return kept;
}

@compute @workgroup_size(${RESOLVE_LANES})
fn main(@builtin(local_invocation_index) lane: u32) {
  let blocks = (params.count + ${RESOLVE_LANES - 1}u) / ${RESOLVE_LANES}u;
  /* This invocation's run of blocks: [first, last). */
  let share = (blocks + ${RESOLVE_LANES - 1}u) / ${RESOLVE_LANES}u;
  let first = min(lane * share, blocks);
  let last = min(first + share, blocks);
  var kept = 0u;
  for (var block = first; block < last; block++) {
    kept += acceptedIn(block);
  }
  acceptedBy[lane] = kept;
  workgroupBarrier();
  var at = 0u;
  for (var before = 0u; before < lane; before++) {
    at += acceptedBy[before];
  }
  /* The offsets follow the masks: block b's slots start in visible at the offset after all the blocks' bits. */
  for (var block = first; block < last; block++) {
    ${RESOLVE_SCAN_BINDING}[blocks * ${BLOCK_WORDS}u + block] = at;
    at += acceptedIn(block);
  }
  /* The last invocation has summed every block: its cursor is the count of the whole set. */
  if (lane == ${RESOLVE_LANES - 1}u) {${args(RESOLVE_ARGS_BINDING, "params.vertexCount")}${options.shadowArgs ? args(RESOLVE_SHADOW_ARGS_BINDING, "params.shadowVertexCount") : ""}
  }
}`;
}

/**
 * T1990b — the wide resolve's LIST: a workgroup per block, a slot an invocation. An accepted
 * slot goes to `visible` at its block's offset plus the number of its block's slots below it
 * that were accepted: the bits below its own in its word, and the whole words before it.
 */
export const instanceListWgsl = generatedOnce("instanceListWgsl", buildInstanceListWgsl);
function buildInstanceListWgsl(options: { readonly visible: number; readonly shadowArgs: boolean }): EmittedWgsl {
  return wgsl`${compactParamsWgsl(options.shadowArgs)}

@group(0) @binding(0) var<uniform> params: CompactParams;
@group(0) @binding(1) var<storage, read_write> ${RESOLVE_RECORDS_BINDING}: array<u32>;
@group(0) @binding(2) var<storage, read> ${RESOLVE_SCAN_BINDING}: array<u32>;

${regionStoreWgsl("storeVisible", RESOLVE_RECORDS_BINDING, { type: "u32", offset: options.visible, stride: 4 })}

@compute @workgroup_size(${RESOLVE_LANES})
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) block: vec3u,
) {
  let slot = gid.x;
  if (slot >= params.count) {
    return;
  }
  let word = lane / 32u;
  let bit = lane % 32u;
  let bits = ${RESOLVE_SCAN_BINDING}[block.x * ${BLOCK_WORDS}u + word];
  if (((bits >> bit) & 1u) == 0u) {
    return;
  }
  let blocks = (params.count + ${RESOLVE_LANES - 1}u) / ${RESOLVE_LANES}u;
  var at = ${RESOLVE_SCAN_BINDING}[blocks * ${BLOCK_WORDS}u + block.x] + countOneBits(bits & ((1u << bit) - 1u));
  for (var before = 0u; before < word; before++) {
    at += countOneBits(${RESOLVE_SCAN_BINDING}[block.x * ${BLOCK_WORDS}u + before]);
  }
  storeVisible(at, slot);
}`;
}

/** What decides whether a slot is drawn: the Group predicate over its attributes, and a counted pointset's live count. */
interface SlotSelection {
  readonly group?: { readonly expression: string; readonly binds: ReadonlyArray<{ readonly attribute: string; readonly read: PackedRead }> };
  readonly counted?: boolean;
}

/* FRAGMENTS shared by the resolve and the select passes (§T1335b: the brand is for pass text). */
function groupDeclarationsWgsl(group: SlotSelection["group"]): string {
  return group === undefined
    ? ""
    : `
struct GroupPoint {
${group.binds.map((bind) => `  ${bind.attribute}: ${bind.read.type},`).join("\n")}
};

fn groupMatch(p: GroupPoint) -> bool {
  return (${group.expression});
}
`;
}

/* Is this slot's instance drawn? Asked twice a slot (count, then place), so it only reads. */
function acceptedWgsl(options: SlotSelection): string {
  const group = options.group;
  return `fn accepted(slot: u32) -> bool {
${options.counted === true ? `  if (slot >= ${RESOLVE_LIVE_BINDING}[0]) {\n    return false;\n  }\n` : ""}${
    group === undefined
      ? "  return true;"
      : `  var gp: GroupPoint;
${group.binds.map((bind) => `  gp.${bind.attribute} = group_${bind.attribute}(slot);`).join("\n")}
  return groupMatch(gp);`
  }
}
`;
}

/** The one-workgroup compaction (see the header). `resolve`: it also resolves each accepted slot's record. */
function compactingMainWgsl(accepted: string, resolve: boolean, shadowArgs: boolean): string {
  return `${accepted}
/* How many instances each invocation accepted: written by its owner, read after the barrier. */
var<workgroup> acceptedBy: array<u32, ${RESOLVE_LANES}>;

@compute @workgroup_size(${RESOLVE_LANES})
fn main(@builtin(local_invocation_index) lane: u32) {
  /* This invocation's run of slots: [first, last). */
  let share = (params.count + ${RESOLVE_LANES - 1}u) / ${RESOLVE_LANES}u;
  let first = min(lane * share, params.count);
  let last = min(first + share, params.count);
  var kept = 0u;
  for (var slot = first; slot < last; slot++) {
    if (accepted(slot)) {
${resolve ? "      resolve(slot);\n" : ""}      kept++;
    }
  }
  acceptedBy[lane] = kept;
  workgroupBarrier();
  var at = 0u;
  for (var before = 0u; before < lane; before++) {
    at += acceptedBy[before];
  }
  for (var slot = first; slot < last; slot++) {
    if (accepted(slot)) {
      storeVisible(at, slot);
      at++;
    }
  }
  /* The last invocation has summed every run: its cursor is the count of the whole set. */
  if (lane == ${RESOLVE_LANES - 1}u) {
    ${RESOLVE_ARGS_BINDING}[0] = params.vertexCount;
    ${RESOLVE_ARGS_BINDING}[1] = at;
    ${RESOLVE_ARGS_BINDING}[2] = 0u;
    ${RESOLVE_ARGS_BINDING}[3] = 0u;${
      shadowArgs
        ? `
    ${RESOLVE_SHADOW_ARGS_BINDING}[0] = params.shadowVertexCount;
    ${RESOLVE_SHADOW_ARGS_BINDING}[1] = at;
    ${RESOLVE_SHADOW_ARGS_BINDING}[2] = 0u;
    ${RESOLVE_SHADOW_ARGS_BINDING}[3] = 0u;`
        : ""
    }
  }
}`;
}

/** T1990b: the wide first pass: a slot an invocation, the block's accepted set as bits. `resolve`: and each accepted slot's record. */
function wideMainWgsl(accepted: string, resolve: boolean): string {
  return `${accepted}
/* Whether each invocation of this block accepted its slot: written by its owner, read after the barrier. */
var<workgroup> keptBy: array<u32, ${RESOLVE_LANES}>;

@compute @workgroup_size(${RESOLVE_LANES})
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(workgroup_id) block: vec3u,
) {
  let slot = gid.x;
  var kept = 0u;
  if (slot < params.count) {
    if (accepted(slot)) {
${resolve ? "      resolve(slot);\n" : ""}      kept = 1u;
    }
  }
  keptBy[lane] = kept;
  workgroupBarrier();
  /* Eight invocations pack the block's 256 answers into eight words, bit i of word w for lane 32w + i. */
  if (lane < ${BLOCK_WORDS}u) {
    var word = 0u;
    for (var bit = 0u; bit < 32u; bit++) {
      word = word | (keptBy[lane * 32u + bit] << bit);
    }
    ${RESOLVE_SCAN_BINDING}[block.x * ${BLOCK_WORDS}u + lane] = word;
  }
}`;
}

/**
 * T1992b — a SELECT pass: what the compacting resolve does, without a record. A Geometry
 * whose points are drawn as billboards and that has a Group lists the slots it draws, in
 * slot order, into `records` (its `visible` list, at offset 0) and writes its draws'
 * indirect arguments, so a point the Group rejects is in no draw: every pass of every
 * Render used to run its six vertices to collapse them. Over `RESOLVE_WIDE_FROM` slots it
 * runs wide, and `instanceCountWgsl` and `instanceListWgsl` (with visible at 0) finish it.
 * Its uniform block is `CompactParams`: the slots, the vertices a point draws, and in
 * `shadowVertexCount` the vertices a point draws in the MIRROR: the pass writes a second
 * set of arguments, the same count with those vertices, into `shadowDrawArgs`, bound after
 * the sources (wide, the count pass writes it). See `SELECT_SPREAD` in the Geometry for why.
 */
export interface InstanceSelectOptions extends SlotSelection {
  /** How many source buffers are bound, as `source0..`. */
  readonly groups: number;
  readonly wide?: boolean;
}

export const instanceSelectWgsl = generatedOnce("instanceSelectWgsl", buildInstanceSelectWgsl);
function buildInstanceSelectWgsl(options: InstanceSelectOptions): EmittedWgsl {
  const wide = options.wide === true;
  const accessors = [
    ...(options.group?.binds ?? []).map((bind) => packedAccessorWgsl(`group_${bind.attribute}`, RESOLVE_SOURCE_PREFIX, bind.read)),
    ...(wide ? [] : [regionStoreWgsl("storeVisible", RESOLVE_RECORDS_BINDING, { type: "u32", offset: 0, stride: 4 })]),
  ].join("\n\n");
  const accepted = acceptedWgsl(options);
  return wgsl`${compactParamsWgsl(true)}

@group(0) @binding(0) var<uniform> params: CompactParams;
${
    wide
      ? `@group(0) @binding(2) var<storage, read_write> ${RESOLVE_SCAN_BINDING}: array<u32>;\n`
      : `@group(0) @binding(1) var<storage, read_write> ${RESOLVE_RECORDS_BINDING}: array<u32>;\n@group(0) @binding(2) var<storage, read_write> ${RESOLVE_ARGS_BINDING}: array<u32>;\n`
  }${options.counted === true ? `@group(0) @binding(3) var<storage, read> ${RESOLVE_LIVE_BINDING}: array<u32>;\n` : ""}${packedBindingsWgsl(RESOLVE_SOURCE_PREFIX, options.groups, 4)}${
    wide ? "" : `@group(0) @binding(${4 + options.groups}) var<storage, read_write> ${RESOLVE_SHADOW_ARGS_BINDING}: array<u32>;\n`
  }
${accessors}
${groupDeclarationsWgsl(options.group)}
${wide ? wideMainWgsl(accepted, false) : compactingMainWgsl(accepted, false, true)}`;
}

export const instanceResolveWgsl = generatedOnce("instanceResolveWgsl", buildInstanceResolveWgsl);
function buildInstanceResolveWgsl(options: InstanceResolveOptions): EmittedWgsl {
  const visible = resolveCompacts(options) ? options.record.visible : undefined;
  /* T1689b: a second set of arguments only where there are arguments at all. */
  const shadowArgs = options.shadowArgs === true && visible !== undefined;
  /* T1990b: wide, this pass lists nothing and writes no arguments: the count and list passes do. */
  const wide = options.wide === true && visible !== undefined;
  /* A Group or a live count with nowhere to list what it accepts would be dropped in silence. */
  if (resolveCompacts(options) && visible === undefined) {
    throw new Error("instanceResolveWgsl: a compacting resolve (group or counted) needs record.visible.");
  }
  const row = (offset: number, name: string): string => regionStoreWgsl(name, RESOLVE_RECORDS_BINDING, { type: "vec4f", offset, stride: 16 });
  /* A bound field with no region in the record has nowhere to go: the two lists are built
     from one binding (the Geometry's), so this only drops what a caller mis-assembled. */
  const fields = (options.fields ?? []).flatMap((field) => {
    const stored = options.record.fields?.[field.name];
    return stored === undefined ? [] : [{ ...field, stored }];
  });
  const accessors = [
    packedAccessorWgsl("translateAt", RESOLVE_SOURCE_PREFIX, options.translate),
    ...(options.orient === undefined ? [] : [packedAccessorWgsl("orientAt", RESOLVE_SOURCE_PREFIX, options.orient)]),
    ...(options.scale === undefined ? [] : [packedAccessorWgsl("scaleAt", RESOLVE_SOURCE_PREFIX, options.scale)]),
    ...(options.tint === undefined ? [] : [packedAccessorWgsl("tintAt", RESOLVE_SOURCE_PREFIX, options.tint)]),
    ...(options.group?.binds ?? []).map((bind) => packedAccessorWgsl(`group_${bind.attribute}`, RESOLVE_SOURCE_PREFIX, bind.read)),
    row(options.record.m0, "storeM0"),
    row(options.record.m1, "storeM1"),
    row(options.record.m2, "storeM2"),
    ...(visible === undefined || wide ? [] : [regionStoreWgsl("storeVisible", RESOLVE_RECORDS_BINDING, { type: "u32", offset: visible, stride: 4 })]),
    ...(options.record.tint === undefined ? [] : [row(options.record.tint, "storeTint")]),
    ...fields.flatMap((field, index) => [
      packedAccessorWgsl(`fieldAt${index}`, RESOLVE_SOURCE_PREFIX, field.read),
      regionStoreWgsl(`storeField${index}`, RESOLVE_RECORDS_BINDING, { type: field.stored.type, offset: field.stored.offset, stride: ATTRIBUTE_STRIDES[field.stored.type] }),
    ]),
  ].join("\n\n");
  const copyFields = fields.map((field, index) => `\n  storeField${index}(slot, fieldAt${index}(slot)${field.channel === undefined ? "" : `.${field.channel}`});`).join("");
  const groupDeclarations = groupDeclarationsWgsl(options.group);
  const accepted = acceptedWgsl(options);
  const scale = options.scale;
  const size = scale === undefined ? "params.scale.x" : `params.scale.x * scaleAt(slot)${scale.channel === undefined ? "" : `.${scale.channel}`}`;
  /* T1929b: a whole vec3f is a size PER AXIS of the shape's own frame, so each axis takes its
     own component before the turn. Otherwise all three take the one number, in the text they
     always had. */
  const [sx, sy, sz] = scale?.type === "vec3f" && scale.channel === undefined ? ["size.x", "size.y", "size.z"] : ["size", "size", "size"];
  /* Without an orientation the axes are the sized basis itself: no arithmetic to round. */
  const axes =
    options.orient === undefined
      ? `  let cx = vec3f(${sx}, 0.0, 0.0);
  let cy = vec3f(0.0, ${sy}, 0.0);
  let cz = vec3f(0.0, 0.0, ${sz});`
      : `  let q = orientAt(slot);
  let cx = turn(q, vec3f(${sx}, 0.0, 0.0));
  let cy = turn(q, vec3f(0.0, ${sy}, 0.0));
  let cz = turn(q, vec3f(0.0, 0.0, ${sz}));`;
  /**
   * A vector turned by a UNIT quaternion, Rodrigues form — the arithmetic the primitives'
   * generator has turned by since T723 (`qrot`), right-handed and active:
   * (0, 0, sin45, cos45) is +90° about +Z and carries +X to +Y.
   */
  const turn =
    options.orient === undefined
      ? ""
      : `
fn turn(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`;
  /* The plain pass: every slot is an instance, one invocation each, at the GPU's full width. */
  const plain = `@compute @workgroup_size(${RESOLVE_PLAIN_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x < params.count) {
    resolve(gid.x);
  }
}`;
  /* The compacting pass: see the header. */
  const compacting = compactingMainWgsl(accepted, true, shadowArgs);
  /* T1990b, the wide resolve: a slot an invocation, and the block's accepted set as bits. */
  const wideMain = wideMainWgsl(accepted, true);
  /* Wide: the scan takes binding 2, where the arguments are when one workgroup writes them. */
  const listBindings = wide
    ? `@group(0) @binding(2) var<storage, read_write> ${RESOLVE_SCAN_BINDING}: array<u32>;\n`
    : visible === undefined
      ? ""
      : `@group(0) @binding(2) var<storage, read_write> ${RESOLVE_ARGS_BINDING}: array<u32>;\n`;
  return wgsl`${resolveParamsWgsl(shadowArgs)}

@group(0) @binding(0) var<uniform> params: ResolveParams;
@group(0) @binding(1) var<storage, read_write> ${RESOLVE_RECORDS_BINDING}: array<u32>;
${listBindings}${options.counted === true ? `@group(0) @binding(3) var<storage, read> ${RESOLVE_LIVE_BINDING}: array<u32>;\n` : ""}${packedBindingsWgsl(RESOLVE_SOURCE_PREFIX, options.groups, 4)}${shadowArgs && !wide ? `@group(0) @binding(${4 + options.groups}) var<storage, read_write> ${RESOLVE_SHADOW_ARGS_BINDING}: array<u32>;\n` : ""}
${accessors}
${groupDeclarations}${turn}
/* One row of Object · Instance: the object's row against the instance's three axes and its place. */
fn recordRow(object: vec4f, cx: vec3f, cy: vec3f, cz: vec3f, place: vec3f) -> vec4f {
  return vec4f(dot(object.xyz, cx), dot(object.xyz, cy), dot(object.xyz, cz), dot(object.xyz, place) + object.w);
}

${visible === undefined ? plain : wide ? wideMain : compacting}

/* The record of one accepted instance. */
fn resolve(slot: u32) {
  /* Instance = T(place) · R(orient) · S(size): scale, then turn, then translate. */
  let size = ${size};
${axes}
  let place = translateAt(slot) + params.translate.xyz;
  storeM0(slot, recordRow(params.object0, cx, cy, cz, place));
  storeM1(slot, recordRow(params.object1, cx, cy, cz, place));
  storeM2(slot, recordRow(params.object2, cx, cy, cz, place));${options.record.tint === undefined ? "" : `\n  storeTint(slot, ${options.tint === undefined ? "vec4f(1.0)" : "tintAt(slot)"});`}${copyFields}
}`;
}
