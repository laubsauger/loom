import {
  ATTRIBUTE_STRIDES,
  COMPONENT_COUNTS,
  type PointAttributeSchema,
  type PointAttributeType,
} from "./attributes.ts";

/**
 * PACKED point storage (T1076): every attribute of one producer in ONE buffer per half,
 * addressed by REGION OFFSET instead of by binding.
 *
 * ## What changed and what did not
 *
 * The bytes and their order are IDENTICAL to the per-attribute buffers this replaces —
 * still structure-of-arrays, still `stride × capacity` contiguous per attribute, still
 * `vec3f` at stride 16. The only difference is that the regions are concatenated into one
 * allocation, so an attribute is reached by adding its base rather than by binding its own
 * buffer. Coalescing is therefore unchanged, and that is measured rather than asserted:
 * on Dawn/Metal at 1M points, packed `array<u32>` with natural strides matched separate
 * `array<T>` at four attributes and still saturated the same bandwidth at eight, where the
 * separate layout cannot be built at all.
 *
 * ## Why this exists — the ceiling was arithmetic, not physics
 *
 * `codegen.ts` spent exactly 2n storage bindings for n attributes, against WebGPU's
 * baseline of 8 per stage (§V588, B33) — so four attributes, and the fifth failed the
 * pipeline SILENTLY. Packing makes a kernel spend one binding per distinct producer it
 * reads plus one for what it writes, INDEPENDENT of n. The limit stops being a COUNT and
 * becomes a SIZE, checked below.
 *
 * ## Element type: `array<u32>` with natural strides, decided by measurement
 *
 * The obvious alternative — one `array<vec4f>` with a uniform 16-byte stride, so every
 * vector stays a single vectorized load — is ~7.5% faster on a vector-only schema and
 * loses badly the moment a schema carries `f32`/`u32`/`vec2f`: +41% time and +88% bytes,
 * because a scalar attribute then costs four times its own width. Real schemas carry
 * scalars (`life`, `age`, `id`), so the scalar case decides. Natural strides also keep the
 * byte layout identical to the pre-T1076 buffers, which is what lets an unchanged
 * `array<vec3f>` consumer bind ONE REGION of a packed buffer and read exactly what it read
 * before (see `PointRegion.offset`).
 *
 * ## Region bases are 256-aligned, and that is load-bearing
 *
 * A region is reached two ways: by offset arithmetic inside a kernel's single `array<u32>`
 * binding (which needs only 4-byte alignment), and by BINDING that region alone to a
 * consumer that still declares `array<vec3f>` — every renderer does. The second needs
 * `minStorageBufferOffsetAlignment`, whose baseline is 256. So every base is rounded up to
 * 256 and both addressings work off the same table. The waste is under 256 bytes per
 * attribute, against `stride × capacity` per attribute.
 */

/**
 * WebGPU's baseline `minStorageBufferOffsetAlignment`. §V12/§V588: the baseline is what a
 * conforming device GUARANTEES, so aligning to it is knowledge; aligning to the dev
 * device's (Metal reports 32) would be the generosity that hid the old ceiling.
 */
export const STORAGE_OFFSET_ALIGNMENT = 256;

/**
 * WebGPU's baseline `maxStorageBufferBindingSize` — 128 MiB. THE PORTABLE FLOOR (T1076,
 * T1894b): with one buffer per half, a schema is limited by the bytes one binding may carry
 * rather than by how many bindings a stage may hold, and this is what every conforming
 * device carries without being asked.
 *
 * It is NOT refused here any more (T1894b). The layout does not know the device, and a
 * device that grants a larger binding is asked for it (`DESIRED_LIMITS`), so a refusal at
 * the baseline in this file cut every such device down to the floor. The byte budget is
 * refused once, in `compiler/bindings.ts` (`storageVerdicts`), against what the device GRANTS; a pointset
 * that fits the device and not this floor compiles with a warning that names the floor.
 */
export const MAX_STORAGE_BUFFER_BINDING_BYTES = 134_217_728;

/**
 * THE SANITY CEILING on a pointset's slot count (T1894b), and the only one: every producer
 * and every Capacity or Count parameter reads this constant, and `point-ceiling.test.ts`
 * fails a second spelling of it under `src/`.
 *
 * It is not a device limit. The derived bound is bytes (`storageVerdicts` in
 * `compiler/bindings.ts`), and on a baseline device it answers first for any schema of 16 bytes a point or more;
 * this exists so that a typed 200,000,000 is refused by name instead of asking a generous
 * device for 3 GB a half.
 *
 * MEASURED 2026-12-01, Dawn on Metal, Apple M3 Max (36 GB), a kernel writing every
 * attribute and a Geometry draw of every point at 512 x 512, variants alternated with a
 * 1 M reference pass in one process (it held 0.64 to 0.89 ms throughout): 16,000,000 is
 * the largest count that was run, and it ran at every schema tried with no validation
 * error, stall or device loss.
 *
 *   points   16 B a point        64 B                128 B        (kernel ms / kernel + draw ms)
 *    1 M     0.8 /  3.1          1.1 /  3.0          1.2 /  3.3
 *    4 M     1.7 /  9.4          2.6 / 10.1          3.4 / 11.2
 *    8 M     2.8 / 18.6          4.3 / 20.7          6.6 / 21.9
 *   16 M     5.3 / 36.1          8.8 / 39.5         12.7 / 44.3   (2.0 GiB a half at 128 B)
 *
 * Cost is linear in the count all the way; nothing breaks, it only gets slow. So the
 * ceiling is the top of what was seen to run, not a guess above it. It also stays under
 * 2^24 = 16,777,216, the last slot index a kernel's `f32(ctx.index)` still tells from its
 * neighbour. The 8 M and 16 M rows were run with the kernels' dispatch widened to 256
 * threads a group: as shipped a kernel dispatches 64 a group along one dimension, which
 * `compiler/bindings.ts` refuses by name past 4,194,240 points (`dispatchOverflows`).
 */
export const MAX_POINT_COUNT = 16_000_000;

/**
 * How far a Capacity or Count SLIDER travels. Not a limit: those parameters are
 * `range: "floor"`, so a typed value above this is stored and compiled, and the two bounds
 * above are what refuse it. A slider that reached `MAX_POINT_COUNT` would put the default
 * 4,096 points in its first twentieth of a percent.
 */
export const POINT_COUNT_SLIDER_TRAVEL = 1_000_000;

/** The refusal every producer gives a count over the ceiling, so it reads the same everywhere. */
export function overPointCeiling(): string {
  return `over the ${MAX_POINT_COUNT} points one pointset may hold (the sanity ceiling, MAX_POINT_COUNT)`;
}

export interface PointRegion {
  readonly name: string;
  readonly type: PointAttributeType;
  /** Byte offset of the region's first element inside the packed buffer; 256-aligned. */
  readonly offset: number;
  /** Bytes the region occupies: `stride × capacity`, unpadded. */
  readonly bytes: number;
  /** Element stride in bytes — `vec3f` is 16, not 12 (WGSL alignment). */
  readonly stride: number;
}

export interface PackedLayout {
  readonly ok: true;
  /** Regions in SCHEMA order, so the generated text is deterministic. */
  readonly regions: ReadonlyArray<PointRegion>;
  readonly byName: ReadonlyMap<string, PointRegion>;
  /** Total allocation for ONE half, including inter-region alignment padding. */
  readonly bytes: number;
  readonly capacity: number;
}

export interface PackedLayoutFailure {
  readonly ok: false;
  readonly errors: ReadonlyArray<string>;
}

export type PackedLayoutResult = PackedLayout | PackedLayoutFailure;

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

/** The bytes ONE half takes for attributes of these strides at a capacity: the layout's own sum. */
export function packedBytes(strides: ReadonlyArray<number>, capacity: number): number {
  let cursor = 0;
  for (const stride of strides) cursor = alignUp(cursor, STORAGE_OFFSET_ALIGNMENT) + stride * capacity;
  return alignUp(cursor, STORAGE_OFFSET_ALIGNMENT);
}

/**
 * The largest capacity whose packed half fits `limitBytes` (T1894b): the number a refusal
 * hands back. Exact, alignment padding included, so the count it names compiles and the
 * next one up does not; 0 when not even one point fits.
 */
export function fittingPointCount(strides: ReadonlyArray<number>, limitBytes: number): number {
  const perPoint = strides.reduce((total, stride) => total + stride, 0);
  if (perPoint <= 0) return 0;
  let count = Math.floor(limitBytes / perPoint);
  // Padding is under one alignment step an attribute, so this walks back a few slots at most.
  while (count > 0 && packedBytes(strides, count) > limitBytes) count -= 1;
  return count;
}

/**
 * The layout for one producer's attributes at one capacity. Both halves of the pair use
 * it, so a kernel's `in_` and `out_` addressing is the same arithmetic.
 */
export function packAttributes(
  attributes: ReadonlyArray<PointAttributeSchema>,
  capacity: number,
): PackedLayoutResult {
  if (!Number.isInteger(capacity) || capacity < 1) {
    return { ok: false, errors: [`capacity ${String(capacity)} must be a positive integer`] };
  }
  if (capacity > MAX_POINT_COUNT) {
    return { ok: false, errors: [`${capacity} points are ${overPointCeiling()}. Lower the count.`] };
  }
  const regions: PointRegion[] = [];
  let cursor = 0;
  for (const attribute of attributes) {
    const stride = ATTRIBUTE_STRIDES[attribute.type];
    if (stride === undefined) {
      return { ok: false, errors: [`attribute "${attribute.name}" has unknown type "${String(attribute.type)}"`] };
    }
    const offset = alignUp(cursor, STORAGE_OFFSET_ALIGNMENT);
    const bytes = stride * capacity;
    regions.push({ name: attribute.name, type: attribute.type, offset, bytes, stride });
    cursor = offset + bytes;
  }
  // The allocation is padded to the alignment too: the next half starts at a base a
  // region could legally be bound at, and `array<u32>` needs a multiple of 4 regardless.
  const bytes = alignUp(cursor, STORAGE_OFFSET_ALIGNMENT);
  return {
    ok: true,
    regions,
    byName: new Map(regions.map((region) => [region.name, region])),
    bytes,
    capacity,
  };
}

/**
 * One attribute's LOAD out of a packed `array<u32>` binding, as a named WGSL function.
 *
 * `bitcast` rather than a typed view because a single binding cannot be two element types;
 * the reads are word-wise at the attribute's natural stride, which is the layout the
 * measurement chose. `vec3f` reads three words out of its four-word stride — the same
 * padding the separate `array<vec3f>` buffer already carried.
 *
 * A function rather than an inlined expression because WGSL has no statement-expression and
 * every load needs a local for the word offset — and because it gives the generated module
 * ONE place per (buffer, attribute) that the store below mirrors exactly.
 */
export function regionAccessorWgsl(
  fnName: string,
  variable: string,
  region: Pick<PointRegion, "type" | "offset" | "stride">,
): string {
  const words = Array.from({ length: COMPONENT_COUNTS[region.type] }, (_, k) =>
    k === 0 ? `${variable}[o]` : `${variable}[o + ${k}u]`,
  );
  const body =
    region.type === "u32"
      ? words[0]
      : region.type === "f32"
        ? `bitcast<f32>(${words[0]})`
        : region.type === "vec4u"
          ? `vec4u(${words.join(", ")})`
          : `bitcast<${region.type}>(vec${COMPONENT_COUNTS[region.type]}u(${words.join(", ")}))`;
  return `fn ${fnName}(slot: u32) -> ${region.type} {
  let o = ${region.offset / 4}u + slot * ${region.stride / 4}u;
  return ${body};
}`;
}

/** The store mirror of `regionAccessorWgsl` — same arithmetic, written once. */
export function regionStoreWgsl(
  fnName: string,
  variable: string,
  region: Pick<PointRegion, "type" | "offset" | "stride">,
): string {
  const components = COMPONENT_COUNTS[region.type];
  const base = `  let o = ${region.offset / 4}u + slot * ${region.stride / 4}u;`;
  if (region.type === "u32") {
    return `fn ${fnName}(slot: u32, value: u32) {
${base}
  ${variable}[o] = value;
}`;
  }
  if (region.type === "f32") {
    return `fn ${fnName}(slot: u32, value: f32) {
${base}
  ${variable}[o] = bitcast<u32>(value);
}`;
  }
  const wordsExpr = region.type === "vec4u" ? "value" : `bitcast<vec${components}u>(value)`;
  const stores = Array.from(
    { length: components },
    (_, k) => `  ${variable}[o${k === 0 ? "" : ` + ${k}u`}] = w[${k}];`,
  ).join("\n");
  return `fn ${fnName}(slot: u32, value: ${region.type}) {
${base}
  let w = ${wordsExpr};
${stores}
}`;
}
