import { describe, expect, it } from "vitest";
import { compute, frame, storage, uniforms } from "vgpu/node";
import { init } from "vgpu/node";

import {
  COUNTS_BIRTHS,
  COUNTS_LIVE,
  MAX_SPAWN_PER_PARENT,
  SCAN_WORKGROUP_SIZE,
  blockCount,
  compactReference,
  generateCompactionModule,
  generateSpawnModule,
  scratchBytes,
  type LifecyclePass,
} from "../../../points/lifecycle.ts";
import { generateKernelModule } from "../../../points/codegen.ts";
import { packAttributes } from "../../../points/packing.ts";
import { pointRandReference } from "../../../points/rng.ts";
import type { PointAttributeSchema } from "../../../points/attributes.ts";
import { probeDawn } from "./node-gpu-host.ts";
import { preparedShader } from "./prepared-shader.ts";

/**
 * T119/T120 on a REAL device: the generated lifecycle passes must produce exactly what
 * `compactReference` predicts, and the WGSL RNG must agree with the CPU mirror to the
 * last f32 bit. These are the §V74 claims — deterministic compaction, identity-keyed
 * randomness — executed rather than asserted.
 *
 * Fails LOUDLY when Dawn is unavailable (parity-track precedent): a lifecycle test that
 * silently skips on a GPU-less machine is a green light that proves nothing.
 */

const CAPACITY = 1000; // multi-block on purpose: exercises the serial block scan

const SCHEMA: ReadonlyArray<PointAttributeSchema> = [
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "id", type: "u32", semantic: "id", default: [0] },
];

describe("point lifecycle on Dawn (T119/T120, §V73/§V74)", () => {
  it("compacts exactly as the CPU reference predicts, ids riding their points", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    // T1076: one packed layout, shared by the scatter and by this test's own writes.
    const layout = packAttributes(SCHEMA, CAPACITY);
    if (!layout.ok) throw new Error(layout.errors.join("; "));
    const module = generateCompactionModule(SCHEMA, CAPACITY, layout);
    expect(module.ok).toBe(true);
    if (!module.ok) return;

    // Deterministic kill pattern from the reference RNG itself.
    const flags = Array.from({ length: CAPACITY }, (_, index) =>
      pointRandReference(7, index, 0, 0) < 0.7 ? 1 : 0,
    );
    const positions = Array.from({ length: CAPACITY }, (_, index) => [index, index * 2, index * 3]);
    const ids = Array.from({ length: CAPACITY }, (_, index) => index);

    const gpu = await init();
    try {
      const params = uniforms(gpu, { capacity: CAPACITY });
      const scratch = scratchBytes(CAPACITY);

      const flagsBuffer = storage(gpu, CAPACITY * 4, "read");
      flagsBuffer.write(new Uint32Array(flags));
      const scanned = storage(gpu, scratch.scanned, "read-write");
      const blockSums = storage(gpu, scratch.blockSums, "read-write");
      const aliveCount = storage(gpu, scratch.aliveCount, "read-write");

      /* T1076: ONE packed buffer per half, positions and ids as regions of it — the same
         bytes in the same order the two separate buffers held, addressed by offset. */
      const positionRegion = layout.byName.get("position");
      const idRegion = layout.byName.get("id");
      if (positionRegion === undefined || idRegion === undefined) throw new Error("missing region");
      const packedIn = new ArrayBuffer(layout.bytes);
      const positionView = new Float32Array(packedIn, positionRegion.offset, CAPACITY * 4);
      positions.forEach((value, index) => positionView.set(value, index * 4));
      new Uint32Array(packedIn, idRegion.offset, CAPACITY).set(ids);
      const inPoints = storage(gpu, layout.bytes, "read");
      inPoints.write(new Uint8Array(packedIn));
      const outPoints = storage(gpu, layout.bytes, "read-write");

      const bindingsByName: Record<string, unknown> = {
        params,
        flags: flagsBuffer,
        scanned,
        blockSums,
        aliveCount,
        in_points: inPoints,
        out_points: outPoints,
      };

      const pipelines = module.passes.map((pass) => {
        const set: Record<string, unknown> = { params };
        for (const binding of pass.bindings) set[binding.name] = bindingsByName[binding.name];
        return { pass, pipeline: compute(gpu, preparedShader(pass.wgsl, "lifecycle"), { set }) };
      });

      frame(gpu, () => {
        for (const { pass, pipeline } of pipelines) {
          pipeline.dispatch(pass.dispatch === "single" ? 1 : Math.ceil(CAPACITY / SCAN_WORKGROUP_SIZE));
        }
      });

      const expectedIds = compactReference(flags, ids);
      const expectedPositions = compactReference(flags, positions);

      const gotCount = new Uint32Array(await aliveCount.read())[0] ?? 0;
      expect(gotCount).toBe(expectedIds.aliveCount);

      const packedOut = await outPoints.read();
      const gotIds = [...new Uint32Array(packedOut, idRegion.offset, CAPACITY)].slice(0, gotCount);
      expect(gotIds).toEqual(expectedIds.compacted);

      const gotPositionsRaw = new Float32Array(packedOut, positionRegion.offset, CAPACITY * 4);
      const gotPositions = Array.from({ length: gotCount }, (_, index) => [
        gotPositionsRaw[index * 4],
        gotPositionsRaw[index * 4 + 1],
        gotPositionsRaw[index * 4 + 2],
      ]);
      expect(gotPositions).toEqual(expectedPositions.compacted);
    } finally {
      gpu.dispose();
    }
  });

  /* T1994b: the block scan went from one thread to one workgroup of 256, each invocation a
     run of blocks. What the later passes read is the scan's bytes: each slot's offset in its
     block (`scanned`), each block's offset (`blockSums`, rewritten in place) and the total
     (the live count in slot 0 of the counts, this frame's births in slot 3). They must be
     the bytes the serial scan wrote, which is the plain exclusive prefix sum below. The
     capacities sit on the run boundaries: one block; 256 blocks, one a lane; 257, two a lane
     with half the lanes idle; 513, three a lane; the Dust's 720,000; past a million. */
  it("scans the block totals exactly as the serial scan did, on every run boundary (T1994b)", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const capacities = [1, 255, 256, 257, 65_536, 65_537, 65_792, 131_072, 131_073, 720_000, 1_048_577];
    /* One flags word a slot: bit 0 alive, the bits above it the births asked for (capped). */
    const patterns: Record<string, (index: number, capacity: number) => number> = {
      allLive: () => 1 | ((MAX_SPAWN_PER_PARENT + 3) << 1),
      noneLive: () => 0,
      lastOnly: (index, capacity) => (index === capacity - 1 ? 1 | (1 << 1) : 0),
      random: (index) => Math.floor(pointRandReference(11, index, 0, 0) * 32),
    };
    /* Both scans of a frame: the alive bit (total to slot 0) and the spawn count (to slot 3). */
    const spawnSchema: ReadonlyArray<PointAttributeSchema> = [...SCHEMA, { name: "flags", type: "u32", default: [1] }];
    const spawnLayout = packAttributes(spawnSchema, 1);
    const aliveLayout = packAttributes(SCHEMA, 1);
    if (!spawnLayout.ok || !aliveLayout.ok) throw new Error("layout");
    const alive = generateCompactionModule(SCHEMA, 1, aliveLayout, "aliveBit");
    if (!alive.ok) throw new Error(alive.errors.join("; "));
    const spawn = generateSpawnModule(spawnSchema, spawnLayout, { idAttribute: "id", flagsAttribute: "flags" });
    const scans: Array<{ name: string; passes: ReadonlyArray<LifecyclePass>; slot: number; extract: (word: number) => number }> = [
      { name: "alive", passes: alive.passes.slice(0, 2), slot: COUNTS_LIVE, extract: (word) => word & 1 },
      { name: "spawn", passes: spawn.passes.slice(0, 2), slot: COUNTS_BIRTHS, extract: (word) => Math.min(word >>> 1, MAX_SPAWN_PER_PARENT) },
    ];
    expect(scans.map((scan) => scan.passes.map((pass) => pass.name))).toEqual([
      ["scanLocal", "scanBlocks"],
      ["spawnScanLocal", "spawnScanBlocks"],
    ]);

    const firstMismatch = (got: Uint32Array, want: Uint32Array): string => {
      if (got.length !== want.length) return `length ${got.length} against ${want.length}`;
      for (let index = 0; index < want.length; index += 1) {
        if (got[index] !== want[index]) return `at ${index}: ${got[index]} against ${want[index]}`;
      }
      return "none";
    };

    const SENTINEL = 0xdeadbeef;
    const gpu = await init();
    try {
      for (const capacity of capacities) {
        const blocks = blockCount(capacity);
        const params = uniforms(gpu, { capacity });
        const flags = storage(gpu, capacity * 4, "read");
        const scanned = storage(gpu, capacity * 4, "read-write");
        const blockSums = storage(gpu, blocks * 4, "read-write");
        const counts = storage(gpu, 16, "read-write");
        const byName: Record<string, unknown> = { params, flags, scanned, blockSums, aliveCount: counts };
        const pipelines = scans.map((scan) =>
          scan.passes.map((pass) => {
            const set: Record<string, unknown> = { params };
            for (const binding of pass.bindings) set[binding.name] = byName[binding.name];
            return { pass, pipeline: compute(gpu, preparedShader(pass.wgsl, "lifecycle"), { set }) };
          }),
        );

        for (const [patternName, pattern] of Object.entries(patterns)) {
          const words = new Uint32Array(capacity);
          for (let index = 0; index < capacity; index += 1) words[index] = pattern(index, capacity);
          flags.write(words);

          for (const [which, scan] of scans.entries()) {
            const wantScanned = new Uint32Array(capacity);
            const wantBlocks = new Uint32Array(blocks);
            let total = 0;
            for (let block = 0; block < blocks; block += 1) {
              wantBlocks[block] = total;
              let inBlock = 0;
              const end = Math.min((block + 1) * SCAN_WORKGROUP_SIZE, capacity);
              for (let index = block * SCAN_WORKGROUP_SIZE; index < end; index += 1) {
                wantScanned[index] = inBlock;
                inBlock += scan.extract(words[index] ?? 0);
              }
              total += inBlock;
            }
            const wantCounts = new Uint32Array([SENTINEL, SENTINEL, SENTINEL, SENTINEL]);
            wantCounts[scan.slot] = total;

            counts.write(new Uint32Array([SENTINEL, SENTINEL, SENTINEL, SENTINEL]));
            frame(gpu, () => {
              for (const { pass, pipeline } of pipelines[which] ?? []) {
                pipeline.dispatch(pass.dispatch === "single" ? 1 : blocks);
              }
            });
            const label = `${scan.name} scan, ${capacity} slots (${blocks} blocks), ${patternName}`;
            expect(firstMismatch(new Uint32Array(await counts.read()), wantCounts), `${label}: counts`).toBe("none");
            expect(firstMismatch(new Uint32Array(await blockSums.read()), wantBlocks), `${label}: block offsets`).toBe("none");
            expect(firstMismatch(new Uint32Array(await scanned.read()), wantScanned), `${label}: slot offsets`).toBe("none");
          }
        }
      }
    } finally {
      gpu.dispose();
    }
  }, 120_000);

  it("the WGSL RNG agrees with the CPU mirror bit for bit (§V74)", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const schema: ReadonlyArray<PointAttributeSchema> = [
      { name: "id", type: "u32", semantic: "id", default: [0] },
      { name: "sample", type: "f32", default: [0] },
    ];
    const rngLayout = packAttributes(schema, 512);
    if (!rngLayout.ok) throw new Error(rngLayout.errors.join("; "));
    const rngRegion = (name: string, group: string) => ({
      group,
      offset: rngLayout.byName.get(name)?.offset ?? 0,
    });
    const module = generateKernelModule({
      attributes: schema,
      reads: ["id"],
      writes: ["sample"],
      storage: {
        reads: { id: rngRegion("id", "own:read"), sample: rngRegion("sample", "own:read") },
        writes: { sample: rngRegion("sample", "own:write") },
      },
      kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.sample = pointRand(p.id, 3u);
  return q;
}`,
    });
    expect(module.ok).toBe(true);
    if (!module.ok) return;

    const count = 512;
    const seed = 7;
    const frameIndex = 42;

    const gpu = await init();
    try {
      const kernelFrame = uniforms(gpu, {
        timeSeconds: 0,
        deltaSeconds: 1 / 60,
        frameIndex,
        seed,
        count,
      });
      const ids = Array.from({ length: count }, (_, index) => index * 17 + 3);
      const idOffset = rngLayout.byName.get("id")?.offset ?? 0;
      const sampleOffset = rngLayout.byName.get("sample")?.offset ?? 0;
      const packedIn = new ArrayBuffer(rngLayout.bytes);
      new Uint32Array(packedIn, idOffset, count).set(ids);
      const readHalf = storage(gpu, rngLayout.bytes, "read");
      readHalf.write(new Uint8Array(packedIn));
      const writeHalf = storage(gpu, rngLayout.bytes, "read-write");

      // T1076: two group bindings, whatever the schema — `pk_0` read, `pk_1` write.
      const set: Record<string, unknown> = { kernelFrame };
      for (const binding of module.buffers) {
        set[binding.variable] = binding.access === "read" ? readHalf : writeHalf;
      }
      const pipeline = compute(gpu, preparedShader(module.wgsl, "kernel"), { set });
      frame(gpu, () => pipeline.dispatch(Math.ceil(count / module.workgroupSize)));

      const got = new Float32Array(await writeHalf.read(), sampleOffset, count);
      for (let index = 0; index < count; index += 1) {
        expect(got[index], `point ${index}`).toBe(pointRandReference(seed, ids[index] ?? 0, frameIndex, 3));
      }
    } finally {
      gpu.dispose();
    }
  });
});
