import { describe, expect, it } from "vitest";
import { compute, frame, init, storage, uniforms } from "vgpu/node";

import { instanceRecordStorage } from "../../../nodes/definitions/instance-records.ts";
import {
  compactUniforms,
  instanceCountWgsl,
  instanceListWgsl,
  instanceResolveWgsl,
  resolveBlocks,
  resolveRunsWide,
  RESOLVE_WIDE_FROM,
  type InstanceResolveOptions,
} from "../../../nodes/shaders/instance-resolve.wgsl.ts";
import { packAttributes } from "../../../points/packing.ts";
import { probeDawn } from "./node-gpu-host.ts";
import { preparedShader } from "./prepared-shader.ts";

/**
 * T1990b on a REAL device, exact (§V147): a compacting mesh-instance resolve over many slots
 * runs WIDE, in three dispatches (resolve, count, list), where it ran as one workgroup. What
 * every draw reads of it must not change by a bit: the records, the `visible` list (the
 * accepted slots, ascending: the order the draws instance them in) and the indirect
 * arguments. So each case runs BOTH on the same inputs and compares the whole record buffer
 * and both sets of arguments byte for byte, and the list against the slots a CPU accepts.
 *
 * The sizes straddle the wide passes' block of 256 (1, 255, 256, 257) and reach the pom-pom
 * Dust's 720,000. A slot is accepted when it is below the live count AND its `keep` passes
 * the Group, so both reasons to reject are in every case; the masks are random, all, and none.
 */

const SCHEMA = [
  { name: "position", type: "vec3f" as const, default: [0, 0, 0] },
  { name: "keep", type: "f32" as const, default: [0] },
];

/** mulberry32: a deterministic stream of [0, 1). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Case {
  readonly capacity: number;
  /** Which slots' `keep` passes the Group. */
  readonly keep: (slot: number) => boolean;
  /** The pointset's live count: slots at or beyond it are dead. */
  readonly live: number;
  readonly shadowArgs?: boolean;
}

interface Result {
  readonly records: Uint8Array;
  readonly args: number[];
  readonly shadowArgs: number[];
}

const VERTICES = 36;
const SHADOW_VERTICES = 24;

async function resolveBoth(test: Case): Promise<{ single: Result; wide: Result; expected: number[] }> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const { capacity } = test;
  const layout = packAttributes(SCHEMA, capacity);
  if (!layout.ok) throw new Error(layout.errors.join("; "));
  const position = layout.byName.get("position")!;
  const keep = layout.byName.get("keep")!;
  /* Every slot its own place, so a record written for the wrong slot is a different record. */
  const source = new ArrayBuffer(layout.bytes);
  const places = new Float32Array(source, position.offset, capacity * 4);
  const keeps = new Float32Array(source, keep.offset, capacity);
  const expected: number[] = [];
  for (let slot = 0; slot < capacity; slot += 1) {
    places.set([slot, -slot * 0.5, slot % 7], slot * 4);
    const kept = test.keep(slot);
    keeps[slot] = kept ? 1 : 0;
    if (kept && slot < test.live) expected.push(slot);
  }
  const records = instanceRecordStorage("geo", capacity, { tint: false, compact: true, wide: true, ...(test.shadowArgs === true ? { shadowMesh: true } : {}) });
  if (!records.ok || records.offsets.visible === undefined || records.scan === undefined) throw new Error("no compacting wide record");
  const options: InstanceResolveOptions = {
    groups: 1,
    translate: { group: 0, offset: position.offset, type: "vec3f" },
    group: { expression: "p.keep > 0.5", binds: [{ attribute: "keep", read: { group: 0, offset: keep.offset, type: "f32" } }] },
    counted: true,
    record: records.offsets,
    ...(test.shadowArgs === true ? { shadowArgs: true } : {}),
  };
  const values = {
    object0: [1, 0, 0, 0.25],
    object1: [0, 2, 0, 0],
    object2: [0, 0, 1, -1],
    translate: [0.5, 0, 0, 0],
    scale: [0.75, 0, 0, 0],
    count: capacity,
    vertexCount: VERTICES,
    ...(test.shadowArgs === true ? { shadowVertexCount: SHADOW_VERTICES } : {}),
  };

  const run = async (wide: boolean): Promise<Result> => {
    const gpu = await init();
    try {
      const params = uniforms(gpu, values);
      const compactParams = uniforms(gpu, compactUniforms(values));
      const sourceBuffer = storage(gpu, layout.bytes, "read");
      sourceBuffer.write(new Uint8Array(source));
      const liveCount = storage(gpu, 16, "read");
      liveCount.write(new Uint32Array([test.live, 0, 0, 0]));
      const recordBuffer = storage(gpu, records.scratch.capacity * 4, "read-write");
      const drawArgs = storage(gpu, 16, "read-write");
      const shadowDrawArgs = storage(gpu, 16, "read-write");
      const scan = storage(gpu, records.scan!.scratch.capacity * 4, "read-write");
      const shadow = test.shadowArgs === true ? { shadowDrawArgs } : {};
      const resolve = compute(gpu, preparedShader(instanceResolveWgsl({ ...options, ...(wide ? { wide: true } : {}) }), "resolve"), {
        set: wide
          ? { params, records: recordBuffer, scan, liveCount, source0: sourceBuffer }
          : { params, records: recordBuffer, drawArgs, liveCount, source0: sourceBuffer, ...shadow },
      });
      const count = compute(gpu, preparedShader(instanceCountWgsl({ shadowArgs: test.shadowArgs === true }), "count"), { set: { params: compactParams, scan, drawArgs, ...shadow } });
      const list = compute(gpu, preparedShader(instanceListWgsl({ visible: records.offsets.visible!, shadowArgs: test.shadowArgs === true }), "list"), { set: { params: compactParams, records: recordBuffer, scan } });
      frame(gpu, () => {
        if (wide) {
          resolve.dispatch(resolveBlocks(capacity));
          count.dispatch(1);
          list.dispatch(resolveBlocks(capacity));
        } else {
          resolve.dispatch(1);
        }
      });
      return {
        records: new Uint8Array(await recordBuffer.read()),
        args: Array.from(new Uint32Array(await drawArgs.read())),
        shadowArgs: Array.from(new Uint32Array(await shadowDrawArgs.read())),
      };
    } finally {
      gpu.dispose();
    }
  };
  return { single: await run(false), wide: await run(true), expected };
}

function visibleOf(result: Result, capacity: number, count: number): number[] {
  const storage = instanceRecordStorage("geo", capacity, { tint: false, compact: true });
  if (!storage.ok || storage.offsets.visible === undefined) throw new Error("no visible list");
  return Array.from(new Uint32Array(result.records.buffer, storage.offsets.visible, count));
}

/** The records as the draws read them must be the same bytes; a mismatch names its first word. */
function firstDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return -2;
  const left = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const right = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let word = 0; word < left.length; word += 1) if (left[word] !== right[word]) return word;
  return -1;
}

async function expectSameAsOneWorkgroup(test: Case): Promise<void> {
  const { single, wide, expected } = await resolveBoth(test);
  // The one workgroup is the reference, and it lists the CPU's slots in slot order.
  expect(single.args).toEqual([VERTICES, expected.length, 0, 0]);
  expect(visibleOf(single, test.capacity, expected.length)).toEqual(expected);
  // The wide passes hand every draw the same arguments, list and records: no byte differs.
  expect(wide.args).toEqual(single.args);
  expect(wide.shadowArgs).toEqual(single.shadowArgs);
  if (test.shadowArgs === true) expect(wide.shadowArgs).toEqual([SHADOW_VERTICES, expected.length, 0, 0]);
  expect(firstDifference(wide.records, single.records)).toBe(-1);
}

describe("the wide mesh-instance resolve hands the draws what one workgroup did (T1990b, §V147)", () => {
  for (const capacity of [1, 255, 256, 257, 1000, 100_000, 720_000]) {
    it(`${capacity} slots, a random half kept and a random live count`, async () => {
      const next = random(capacity);
      const kept = Array.from({ length: capacity }, () => next() < 0.5);
      await expectSameAsOneWorkgroup({ capacity, keep: (slot) => kept[slot]!, live: Math.floor(next() * (capacity + 1)) });
    }, 120_000);
  }

  it("every slot kept and live, and none kept, across the block boundary and at 720,000", async () => {
    for (const capacity of [257, 720_000]) {
      await expectSameAsOneWorkgroup({ capacity, keep: () => true, live: capacity });
      await expectSameAsOneWorkgroup({ capacity, keep: () => false, live: capacity });
      // Dead from the first slot: the live count alone rejects everything.
      await expectSameAsOneWorkgroup({ capacity, keep: () => true, live: 0 });
    }
  }, 180_000);

  it("a sparse set, and the shadow mesh's arguments beside the shape's", async () => {
    // One slot in 97 kept, so most blocks hold none and the rest one or two.
    await expectSameAsOneWorkgroup({ capacity: 240_000, keep: (slot) => slot % 97 === 13, live: 239_999, shadowArgs: true });
    await expectSameAsOneWorkgroup({ capacity: 300, keep: (slot) => slot % 3 !== 0, live: 300, shadowArgs: true });
  }, 120_000);

  it("is the path a geometry takes above RESOLVE_WIDE_FROM slots, and only there", () => {
    expect(resolveRunsWide(RESOLVE_WIDE_FROM)).toBe(false);
    expect(resolveRunsWide(RESOLVE_WIDE_FROM + 1)).toBe(true);
  });
});
