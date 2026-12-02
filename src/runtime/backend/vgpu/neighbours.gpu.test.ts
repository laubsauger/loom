import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import { scratchResourceId } from "../../../compiler/resources.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { kernelRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { NBR_CELL_LIMIT, NBR_START, NBR_WORD, nbrBuckets, nbrListWord } from "../../../points/neighbours.ts";
import type { GraphDocument } from "../../../domain/types/graph.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1946b — A POINT KERNEL'S NEIGHBOUR GRID on a real device (§V147), through the compiler, the
 * plan and the encoder: the index the build passes wrote, read back word for word, and what
 * `nbrQuery`/`nbrNext` hand a kernel, against the same kernel's brute-force walk over every
 * point (`pointAt(k)` for every k, the shape every look kernel used before).
 *
 * WHY IT MATTERS: a collider that misses a neighbour lets two spheres or two strips through each
 * other; one that hands a neighbour twice pushes twice as hard. So the claims are EXACT:
 *
 *  - every query finds exactly the points the brute-force walk finds within the radius (count,
 *    the sum of their slots, the xor of their hashes, the highest slot), for every point, on
 *    random sets, on points exactly on cell boundaries, in sets with empty cells, with every
 *    point in one cell, far outside any box (beyond the cell clamp, where the torus wraps),
 *    with a mask, and with a radius wider than the grid;
 *  - the walk visits exactly the indexed points whose cell is in the query's box, each once;
 *  - the index is the one the CPU builds from the same positions (header, starts, and each
 *    bucket's slots ascending), and two builds on two devices' worth of runs are the same bits;
 *  - under substeps it is built once, from where the points were at the frame's start.
 *
 * POSITIONS are dyadic by construction (24-bit hashes times powers of two), and the cell is a
 * power of two, so the CPU knows every point's cell exactly: `fround(x * fround(1 / cell))` is
 * the GPU's correctly rounded product.
 */

const SETTINGS = {
  outputResolution: { width: 16, height: 16 },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
} as never;

const FRAME_DELTA = 1 / 64;
const CELL = 0.125;

/** The kernels' hash (PCG's output permutation over an LCG step); the CPU reads positions back. */
const HASH_WGSL = `fn hash(n: u32) -> u32 {
  var h = n * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn unit(n: u32) -> f32 { return f32(hash(n) >> 8u) * (1.0 / 16777216.0); }`;

/**
 * The shapes, placed on the kernel's first run, as WGSL. Every coordinate is exact in f32 and
 * the CPU recomputes none of them: the test reads the positions back.
 *
 *   0 random     uniform in [-2, 2)³: 32 cells a side, the grid's 16 wrap twice
 *   1 boundary   multiples of the cell in [-4, 4] cells, many coincident; the radius one cell
 *   2 clusters   eight balls of 1/8 m round (±1.5, ±1.5, ±1.5): most cells empty
 *   3 one cell   every point in [0, Cell)³
 *   4 far        a quarter at the origin, a quarter near (1000, -1000, 1000), a quarter near
 *                (-2000.5, 3000, -1000), a quarter all at 10⁹ (beyond the cell clamp, 2^29 cells)
 */
const PLACE_WGSL = `fn place(i: u32, shape: u32) -> vec3f {
  let u = vec3f(unit(3u * i), unit(3u * i + 1u), unit(3u * i + 2u));
  if (shape == 1u) {
    let k = vec3i(vec3u(hash(3u * i) % 9u, hash(3u * i + 1u) % 9u, hash(3u * i + 2u) % 9u)) - vec3i(4);
    return vec3f(k) * ${CELL};
  }
  if (shape == 2u) {
    let c = hash(7u * i) & 7u;
    let centre = vec3f(select(-1.5, 1.5, (c & 1u) != 0u), select(-1.5, 1.5, (c & 2u) != 0u), select(-1.5, 1.5, (c & 4u) != 0u));
    return centre + (u - vec3f(0.5)) * 0.25;
  }
  if (shape == 3u) {
    return u * ${CELL};
  }
  if (shape == 4u) {
    let quarter = i & 3u;
    if (quarter == 0u) { return (u - vec3f(0.5)) * 0.5; }
    if (quarter == 1u) { return vec3f(1000.0, -1000.0, 1000.0) + (u - vec3f(0.5)) * 0.5; }
    if (quarter == 2u) { return vec3f(-2000.5, 3000.0, -1000.0) + (u - vec3f(0.5)) * 0.5; }
    return vec3f(1.0e9);
  }
  return (u - vec3f(0.5)) * 4.0;
}`;

/**
 * The subject: places its points on its first run; on every later run, for its own point,
 * walks the grid (`walk`: candidates and the sum of their slots; `found`: those within the
 * radius) and walks every point by brute force (`brute`, the same four numbers). A point
 * whose `on` is 0 is left out of the brute-force walk exactly as Neighbour Mask "on" leaves it
 * out of the grid.
 */
const SUBJECT_KERNEL = `struct Params {
  radius: f32, // @default 0.25  Query radius, metres.
  shape: u32,  // @default 0  Which set.
  masked: u32, // @default 0  1: every third point is off.
}

${HASH_WGSL}

${PLACE_WGSL}

fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.firstRun == 1u) {
    q.position = place(ctx.index, ctx.params.shape);
    q.on = select(1.0, 0.0, ctx.params.masked == 1u && ctx.index % 3u == 0u);
    return q;
  }
  let r = ctx.params.radius;
  let r2 = r * r;
  var found = vec4u(0u);
  var walk = vec4u(0u);
  var it = nbrQuery(p.position, r);
  while (nbrNext(&it)) {
    let k = it.slot;
    walk.x += 1u;
    walk.y += k;
    let d = pointAt(k).position - p.position;
    if (dot(d, d) <= r2) {
      found = vec4u(found.x + 1u, found.y + k, found.z ^ hash(k), max(found.w, k + 1u));
    }
  }
  var brute = vec4u(0u);
  for (var k = 0u; k < ctx.count; k += 1u) {
    let o = pointAt(k);
    if (o.on == 0.0) { continue; }
    let d = o.position - p.position;
    if (dot(d, d) <= r2) {
      brute = vec4u(brute.x + 1u, brute.y + k, brute.z ^ hash(k), max(brute.w, k + 1u));
    }
  }
  walk.z = nbrCount();
  walk.w = bitcast<u32>(nbrCellSize());
  q.found = found;
  q.brute = brute;
  q.walk = walk;
  return q;
}`;

const SUBJECT_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "on", type: "f32", default: [1] },
  { name: "found", type: "vec4u", default: [0, 0, 0, 0] },
  { name: "brute", type: "vec4u", default: [0, 0, 0, 0] },
  { name: "walk", type: "vec4u", default: [0, 0, 0, 0] },
]);

const node = (id: string, type: string, parameters: Record<string, unknown>): Record<string, unknown> => ({
  id,
  type,
  definitionVersion: 1,
  position: { x: 0, y: 0 },
  parameters,
});

interface Case {
  readonly capacity: number;
  readonly shape: number;
  readonly radius: number;
  readonly grid?: number;
  readonly masked?: boolean;
  /** Replaces the subject kernel (the substep case). */
  readonly kernel?: string;
  readonly attributes?: string;
  readonly substeps?: number;
  /** T1980b: the Neighbours switch, stored only when given. */
  readonly neighbours?: boolean;
}

interface Run {
  render(frameIndex: number): void;
  /** One attribute of the subject, as words. */
  read(attribute: string): Promise<{ floats: Float32Array; words: Uint32Array }>;
  /** The index the build wrote. */
  index(): Promise<Uint32Array>;
  /** The subject's passes each render encoded, by their id after `subject:`. */
  encoded(): string[];
}

async function withCase<T>(spec: Case, body: (run: Run) => Promise<T>): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const subject = node("subject", "pointKernel", {
    capacity: spec.capacity,
    seed: 7,
    attributes: spec.attributes ?? SUBJECT_ATTRIBUTES,
    kernel: spec.kernel ?? SUBJECT_KERNEL,
    ...(spec.kernel === undefined ? { radius: spec.radius, shape: spec.shape, masked: spec.masked === true ? 1 : 0 } : {}),
    neighbourCell: CELL,
    neighbourGrid: String(spec.grid ?? 16),
    ...(spec.masked === true ? { neighbourMask: "on" } : {}),
    ...(spec.substeps === undefined ? {} : { substeps: spec.substeps }),
    ...(spec.neighbours === undefined ? {} : { neighbours: spec.neighbours }),
  });
  const nodes = {
    subject,
    draw: node("draw", "renderPoints", { count: spec.capacity, sizePixels: 1 }),
    out: node("out", "output", {}),
  };
  const edges = {
    draw: { id: "draw", source: { nodeId: "subject", portId: "out" }, target: { nodeId: "draw", portId: "points" } },
    out: { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  };
  const document = { revision: 1, nodes, edges, groups: {} } as never as GraphDocument;
  const registry = createNodeRegistry(allNodeDefinitions).view();
  const plan = compileGraph({ graph: document, settings: SETTINGS, registry, capabilities: CAPABILITIES });
  expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const reported: unknown[] = [];
  try {
    await backend.initialize({});
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.severity === "error") reported.push(diagnostic);
    });
    const compiled = await backend.compile(plan);
    let encoded: string[] = [];
    backend.onCpuTimings((spans) => {
      encoded = Object.keys(spans).filter((name) => name.includes("subject:")).map((name) => name.slice(name.indexOf("subject:") + "subject:".length));
    });
    const result = await body({
      render: (frameIndex) =>
        backend.render(compiled, {
          frame: { timeSeconds: frameIndex * FRAME_DELTA, deltaSeconds: FRAME_DELTA, frameIndex, mode: "offline", randomSeed: 7 },
          pointer: { x: 0, y: 0, buttons: 0 },
          resolution: [16, 16],
        }),
      read: async (attribute) => kernelRegionSlice(subject as never, await backend.readBuffer(pointStorageId("subject")), attribute),
      index: async () => new Uint32Array((await backend.readBuffer(scratchResourceId("subject" as never, "neighbours"))).slice(0)),
      encoded: () => encoded,
    });
    // A shader the device refused would leave the buffers at their defaults, not throw.
    expect(reported).toEqual([]);
    return result;
  } finally {
    backend.dispose();
  }
}

type Vec3 = readonly [number, number, number];
const vec3At = (values: Float32Array, i: number): Vec3 => [values[i * 4] as number, values[i * 4 + 1] as number, values[i * 4 + 2] as number];
const vec4uAt = (values: Uint32Array, i: number): [number, number, number, number] => [
  values[i * 4] as number,
  values[i * 4 + 1] as number,
  values[i * 4 + 2] as number,
  values[i * 4 + 3] as number,
];

/** The cell of a coordinate, as the GPU computes it: a correctly rounded product, floored, clamped. */
function cellOf(x: number, inverse: number): number {
  return Math.floor(Math.min(Math.max(Math.fround(x * inverse), -NBR_CELL_LIMIT), NBR_CELL_LIMIT));
}

/**
 * The index the build must write for these positions, built here by a plain counting sort:
 * each bucket's slots ascending.
 */
function expectedIndex(positions: ReadonlyArray<Vec3>, on: (slot: number) => boolean, grid: number, cell: number): Uint32Array {
  const inverse = Math.fround(1 / cell);
  const buckets = nbrBuckets(grid);
  const list = nbrListWord(grid);
  const wrap = grid - 1;
  const bucketOf = positions.map((p, slot) => {
    if (!on(slot)) return -1;
    const [x, y, z] = p.map((c) => cellOf(c, inverse) & wrap) as unknown as Vec3;
    return (z * grid + y) * grid + x;
  });
  const counts = new Array<number>(buckets).fill(0);
  for (const bucket of bucketOf) if (bucket >= 0) counts[bucket] = (counts[bucket] as number) + 1;
  const words = new Uint32Array(list + positions.length);
  const f = new Float32Array(1);
  f[0] = cell;
  words[NBR_WORD.cell] = new Uint32Array(f.buffer)[0] as number;
  f[0] = inverse;
  words[NBR_WORD.inverse] = new Uint32Array(f.buffer)[0] as number;
  words[NBR_WORD.grid] = grid;
  let running = 0;
  for (let b = 0; b < buckets; b++) {
    words[NBR_START + b] = running;
    running += counts[b] as number;
  }
  words[NBR_START + buckets] = running;
  const cursor = Array.from({ length: buckets }, (_, b) => words[NBR_START + b] as number);
  bucketOf.forEach((bucket, slot) => {
    if (bucket < 0) return;
    words[list + (cursor[bucket] as number)] = slot;
    cursor[bucket] = (cursor[bucket] as number) + 1;
  });
  return words.subarray(0, list + running);
}

/** The cells a query of radius r round p walks, per axis: [lo, hi], cut to one turn of the grid. */
function boxOf(p: Vec3, radius: number, cell: number, grid: number): { lo: number[]; hi: number[]; edge: boolean } {
  const inverse = Math.fround(1 / cell);
  const reach = Math.fround(radius + Math.fround(Math.fround(radius + cell) * (1 / 4096)));
  const lo: number[] = [];
  const hi: number[] = [];
  let edge = false;
  for (const c of p) {
    const a = Math.fround(c - reach);
    const b = Math.fround(c + reach);
    // A corner within a millionth of a cell of a boundary is where an FMA could move it.
    for (const v of [a, b]) {
      const s = v * inverse;
      if (Math.abs(s) < NBR_CELL_LIMIT && Math.abs(s - Math.round(s)) < 1e-6 * Math.max(1, Math.abs(s))) edge = true;
    }
    const l = cellOf(a, inverse);
    const h = cellOf(b, inverse);
    lo.push(l);
    hi.push(h - l >= grid ? l + grid - 1 : h);
  }
  return { lo, hi, edge };
}

/** Is cell c (one axis) inside [lo, hi] on the torus of `grid`? */
const wrapsInto = (c: number, lo: number, hi: number, grid: number): boolean => {
  const span = hi - lo + 1;
  const offset = (((c - lo) % grid) + grid) % grid;
  return offset < span;
};

interface Verdict {
  readonly points: number;
  readonly inRadius: number;
  readonly walked: number;
  readonly checkedWalks: number;
}

/**
 * Renders the placing frame and one querying frame, then checks every claim above against the
 * positions read back.
 */
async function verify(spec: Case): Promise<Verdict> {
  const grid = spec.grid ?? 16;
  return withCase(spec, async (run) => {
    run.render(0);
    run.render(1);
    const position = await run.read("position");
    const on = await run.read("on");
    const found = await run.read("found");
    const brute = await run.read("brute");
    const walk = await run.read("walk");
    const index = await run.index();
    const positions = Array.from({ length: spec.capacity }, (_, i) => vec3At(position.floats, i));
    const isOn = (slot: number): boolean => on.floats[slot] !== 0;

    // The index is the CPU's, word for word.
    const expected = expectedIndex(positions, isOn, grid, CELL);
    expect(Array.from(index.subarray(0, expected.length))).toEqual(Array.from(expected));
    const indexed = expected[NBR_START + nbrBuckets(grid)] as number;

    let inRadius = 0;
    let walked = 0;
    let checkedWalks = 0;
    const wrong: string[] = [];
    const inverse = Math.fround(1 / CELL);
    const cells = positions.map((p) => p.map((c) => cellOf(c, inverse)));
    for (let i = 0; i < spec.capacity; i++) {
      const f = vec4uAt(found.words, i);
      const b = vec4uAt(brute.words, i);
      const w = vec4uAt(walk.words, i);
      if (f.join() !== b.join()) wrong.push(`point ${i}: grid ${f.join(",")} brute ${b.join(",")}`);
      inRadius += f[0];
      walked += w[0];
      if (w[2] !== indexed) wrong.push(`point ${i}: nbrCount ${w[2]}, ${indexed} indexed`);
      // The walk is exactly the indexed points whose cell is in the box, each once.
      const box = boxOf(positions[i] as Vec3, spec.radius, CELL, grid);
      if (box.edge) continue;
      checkedWalks += 1;
      let count = 0;
      let sum = 0;
      for (let k = 0; k < spec.capacity; k++) {
        if (!isOn(k)) continue;
        const c = cells[k] as number[];
        if (c.every((value, axis) => wrapsInto(value, box.lo[axis] as number, box.hi[axis] as number, grid))) {
          count += 1;
          sum = (sum + k) >>> 0;
        }
      }
      if (w[0] !== count || w[1] !== sum) wrong.push(`point ${i}: walked ${w[0]} (sum ${w[1]}), the box holds ${count} (sum ${sum})`);
    }
    expect(wrong.slice(0, 8)).toEqual([]);
    return { points: spec.capacity, inRadius, walked, checkedWalks };
  });
}

describe("Neighbour grid on Dawn (T1946b)", () => {
  it("random points: every query is exactly the brute-force set, the walk is exactly the box, and the index is the CPU's", async () => {
    const verdict = await verify({ capacity: 4096, shape: 0, radius: 0.25 });
    // The set is dense enough that the claim is about many neighbours, not about none.
    expect(verdict.inRadius).toBeGreaterThan(4096 * 3);
    expect(verdict.checkedWalks).toBeGreaterThan(4000);
  });

  it("points exactly on cell boundaries, many coincident, with a radius of exactly one cell", async () => {
    const verdict = await verify({ capacity: 2048, shape: 1, radius: CELL });
    expect(verdict.inRadius).toBeGreaterThan(2048 * 4);
  });

  it("clustered points in a grid of mostly empty cells", async () => {
    const verdict = await verify({ capacity: 2048, shape: 2, radius: 0.0625, grid: 32 });
    expect(verdict.inRadius).toBeGreaterThan(2048);
  });

  it("every point in one cell", async () => {
    const verdict = await verify({ capacity: 2048, shape: 3, radius: CELL / 8 });
    // Everything walks the one bucket.
    expect(verdict.walked).toBe(2048 * 2048);
  });

  it("points far outside any box: at a thousand metres both ways and all at 10⁹ (past the cell clamp)", async () => {
    const verdict = await verify({ capacity: 2048, shape: 4, radius: 0.1 });
    // The 512 points at 10⁹ are one place: each finds all of them.
    expect(verdict.inRadius).toBeGreaterThan(512 * 512);
  });

  it("Neighbour Mask leaves the points it reads 0 on out of the grid and out of every walk", async () => {
    const verdict = await verify({ capacity: 3072, shape: 0, radius: 0.25, masked: true });
    expect(verdict.inRadius).toBeGreaterThan(3072);
  });

  it("a radius wider than the grid walks every indexed point once, never twice", async () => {
    const verdict = await verify({ capacity: 1024, shape: 0, radius: 3 });
    expect(verdict.walked).toBe(1024 * 1024);
  });

  it("the index is the same bits from run to run", async () => {
    const build = (): Promise<Uint32Array> =>
      withCase({ capacity: 4096, shape: 0, radius: 0.25 }, async (run) => {
        run.render(0);
        run.render(1);
        return run.index();
      });
    const first = await build();
    const second = await build();
    expect(Buffer.from(first.buffer).equals(Buffer.from(second.buffer))).toBe(true);
  });

  it("under substeps the grid is built once a frame, from where the points were when it began, and read against where they are now", async () => {
    /* Every run moves each point one cell along x. A query of radius 0 walks only the point's
       live cell, so it finds the point itself on run 0, when the live cell is the one it was
       indexed in, and on no later run of the frame: the index is the frame's start. */
    const kernel = `${HASH_WGSL}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.firstRun == 1u) {
    // Every point at a cell's centre, so no box of radius 0 reaches a second cell.
    let k = vec3u(hash(3u * ctx.index) % 16u, hash(3u * ctx.index + 1u) % 16u, hash(3u * ctx.index + 2u) % 16u);
    q.position = (vec3f(k) + vec3f(0.5)) * ${CELL} - vec3f(1.0);
    q.seen = 0u;
    return q;
  }
  var it = nbrQuery(p.position, 0.0);
  var itself = false;
  while (nbrNext(&it)) {
    itself = itself || it.slot == ctx.index;
  }
  if (ctx.substep == 0u) { q.seen = 0u; }
  q.seen = q.seen | (select(0u, 1u, itself) << ctx.substep);
  q.position = p.position + vec3f(${CELL}, 0.0, 0.0);
  return q;
}`;
    const attributes = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "seen", type: "u32", default: [0] },
    ]);
    await withCase({ capacity: 512, shape: 0, radius: 0, grid: 32, kernel, attributes, substeps: 4 }, async (run) => {
      run.render(0);
      run.render(1);
      const builds = run.encoded().filter((name) => name.startsWith("nbr:"));
      const runs = run.encoded().filter((name) => name.includes("kernel"));
      const seen = await run.read("seen");
      // Seven build passes, each once; the kernel four times.
      expect([...new Set(builds.map((name) => name.replace(/[@+].*$/, "")))].sort()).toEqual(
        ["nbr:add", "nbr:blocks", "nbr:clear", "nbr:count", "nbr:rank", "nbr:scatter", "nbr:top"],
      );
      expect(builds.length).toBe(7);
      expect(runs.length).toBe(4);
      expect(new Set(Array.from(seen.words.subarray(0, 512)))).toEqual(new Set([1]));
    });
  });

  it("Neighbours Off (T1980b): no build pass is encoded, every walk is empty, and the points are where they always were", async () => {
    /* The same kernel and points as the random case. With the grid off its walk finds nothing
       (and nbrCount and nbrCellSize read 0), while its brute-force walk over the same points
       still finds every neighbour: the walk is empty because the grid is off, not because
       there is nothing near. */
    const sample = async (neighbours: boolean): Promise<{ encoded: string[]; found: number[]; walk: number[]; brute: number[] }> =>
      withCase({ capacity: 4096, shape: 0, radius: 0.25, neighbours }, async (run) => {
        run.render(0);
        run.render(1);
        const words = async (attribute: string): Promise<number[]> => Array.from((await run.read(attribute)).words.subarray(0, 4096 * 4));
        return { encoded: run.encoded(), found: await words("found"), walk: await words("walk"), brute: await words("brute") };
      });
    const off = await sample(false);
    const on = await sample(true);
    expect(off.encoded).toEqual(["kernel"]);
    expect(on.encoded.filter((name) => name.startsWith("nbr:"))).toHaveLength(7);
    expect(new Set(off.found)).toEqual(new Set([0]));
    expect(new Set(off.walk)).toEqual(new Set([0]));
    // The brute-force walk is the grid's own answer when it is on, and unchanged when it is off.
    expect(off.brute).toEqual(on.brute);
    expect(on.found).toEqual(on.brute);
    expect(on.brute.filter((_, i) => i % 4 === 0).reduce((sum, count) => sum + count, 0)).toBeGreaterThan(4096 * 3);
  });
});
