import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { liveCountBufferId } from "../../../nodes/definitions/point-kernel-advanced.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { kernelRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import { meshSourceIdsFor, prepareMesh } from "../../../points/mesh.ts";
import type { GraphDocument } from "../../../domain/types/graph.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1582b — A POINT KERNEL READS A SECOND POINTSET, on a real device (§V147), through the
 * compiler, the plan and the encoder.
 *
 * The consumer is a fur dancer: roots read the posed body they sit on, fibers read their
 * guides, guides read joints. What has to hold for all three is the same handful of facts,
 * and each case below is one of them, with the value a kernel reads back as the evidence:
 * a population of one size reads another of a different size by slot; it reads THIS
 * frame's values; it reads the same values on every run of a stepped frame; a slot past
 * the end is the last point; and what it reads follows the wire.
 *
 * Every value is a small integer or a dyadic fraction in f32, so every assertion is exact.
 */

const SETTINGS = {
  outputResolution: { width: 32, height: 32 },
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

/** The reader's schema: position is the port's promise, `acc` and `aux` are what cases count in. */
const READER_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "acc", type: "f32", default: [0] },
  { name: "aux", type: "f32", default: [0] },
]);

/** The population that is read: a position, and a `tag` no reader's own schema has. */
const SOURCE_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "tag", type: "f32", default: [0] },
]);

const READERS = 8;
const SOURCES = 5;

interface KernelNode {
  readonly id: string;
  readonly kernel: string;
  readonly capacity: number;
  readonly attributes: string;
  readonly substeps?: number;
  /** `pointKernelAdvanced`: the lifecycle kernel, with its spawn hook. */
  readonly advanced?: { readonly spawn: string };
  /** Wire this node's `in` from another node (processor mode). */
  readonly from?: string;
  /** Wire this node's `lookup` from another node. */
  readonly lookup?: string;
}

function graphOf(kernels: ReadonlyArray<KernelNode>, extra: Record<string, unknown> = {}): GraphDocument {
  const last = kernels[kernels.length - 1] as KernelNode;
  const nodes: Record<string, unknown> = {
    ...extra,
    draw: { id: "draw", type: "renderPoints", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: last.capacity, sizePixels: 2 } },
    out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
  };
  const edges: Record<string, unknown> = {
    draw: { id: "draw", source: { nodeId: last.id, portId: "out" }, target: { nodeId: "draw", portId: "points" } },
    out: { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  };
  for (const kernel of kernels) {
    nodes[kernel.id] = {
      id: kernel.id,
      type: kernel.advanced === undefined ? "pointKernel" : "pointKernelAdvanced",
      definitionVersion: 1,
      position: { x: 0, y: 0 },
      parameters: {
        capacity: kernel.capacity,
        seed: 7,
        attributes: kernel.attributes,
        kernel: kernel.kernel,
        ...(kernel.substeps === undefined ? {} : { substeps: kernel.substeps }),
        ...(kernel.advanced === undefined ? {} : { spawn: kernel.advanced.spawn }),
      },
    };
    for (const port of ["in", "lookup"] as const) {
      const source = port === "in" ? kernel.from : kernel.lookup;
      if (source === undefined) continue;
      edges[`${port}:${kernel.id}`] = {
        id: `${port}:${kernel.id}`,
        source: { nodeId: source, portId: "out" },
        target: { nodeId: kernel.id, portId: port },
      };
    }
  }
  return { revision: 1, nodes, edges, groups: {} } as never as GraphDocument;
}

interface Rig {
  render(frameIndex: number): void;
  /** One attribute of one kernel node, read back after the frame. */
  read(nodeId: string, attribute: string): Promise<Float32Array>;
  /** The same region as raw 32-bit words, for a bit-for-bit comparison. */
  words(nodeId: string, attribute: string): Promise<Uint32Array>;
  /** An advanced kernel's live count, after the frame. */
  live(nodeId: string): Promise<number>;
  /** The document changed: compile it and hand the plan to the SAME backend, as the app does. */
  recompile(next: GraphDocument): Promise<void>;
}

async function withGraph<T>(
  first: GraphDocument,
  body: (rig: Rig) => Promise<T>,
  feeds: ReadonlyArray<readonly [string, Uint8Array]> = [],
): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const registry = createNodeRegistry(allNodeDefinitions).view();
  let graph = first;
  const planOf = (document: GraphDocument) => {
    const plan = compileGraph({ graph: document, settings: SETTINGS, registry, capabilities: CAPABILITIES });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    return plan;
  };
  const plan = planOf(graph);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const reported: unknown[] = [];
  try {
    await backend.initialize({});
    backend.onDiagnostic((diagnostic) => {
      if (diagnostic.severity === "error") reported.push(diagnostic);
    });
    for (const [id, bytes] of feeds) backend.registerMediaSource(id, { currentFrame: () => ({ frameId: 1, bytes }) });
    let compiled = await backend.compile(plan);
    const nodeOf = (nodeId: string): { type: string; parameters: Record<string, unknown> } =>
      (graph.nodes as Record<string, { type: string; parameters: Record<string, unknown> }>)[nodeId] as never;
    const result = await body({
      render: (frameIndex) =>
        backend.render(compiled, {
          frame: { timeSeconds: frameIndex * FRAME_DELTA, deltaSeconds: FRAME_DELTA, frameIndex, mode: "offline", randomSeed: 7 },
          pointer: { x: 0, y: 0, buttons: 0 },
          resolution: [32, 32],
        }),
      read: async (nodeId, attribute) =>
        kernelRegionSlice(
          nodeOf(nodeId),
          await backend.readBuffer(pointStorageId(nodeId)),
          attribute,
        ).floats,
      words: async (nodeId, attribute) =>
        kernelRegionSlice(
          nodeOf(nodeId),
          await backend.readBuffer(pointStorageId(nodeId)),
          attribute,
        ).words,
      live: async (nodeId) => new Uint32Array(await backend.readBuffer(liveCountBufferId(nodeId)))[0] as number,
      recompile: async (next) => {
        graph = next;
        compiled = await backend.compile(planOf(next));
      },
    });
    // A shader the device refused would leave the buffers at their defaults, not throw.
    expect(reported).toEqual([]);
    return result;
  } finally {
    backend.dispose();
  }
}

/** Component `c` of every point of a vec3f attribute (a vec3f strides at four floats). */
function component(values: Float32Array, count: number, c: number): number[] {
  return Array.from({ length: count }, (_unused, point) => values[point * 4 + c] as number);
}

/**
 * The population that is read. Slot i sits at x = 10·i + frame and carries `tag` = base + i,
 * so a reader's value says WHICH slot it read, of WHICH producer, on WHICH frame.
 */
const sourceKernel = (base: number): string => `// timeline-anchored: the frame number is the value under test.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(f32(ctx.index) * 10.0 + f32(ctx.frameIndex), 0.0, 0.0);
  q.tag = f32(ctx.index) + ${base}.0;
  return q;
}`;

const source = (id: string, base: number): KernelNode => ({ id, kernel: sourceKernel(base), capacity: SOURCES, attributes: SOURCE_ATTRIBUTES });

/** Eight readers over five sources: reader i reads slot (3·i) mod 5. */
const READ_BY_SLOT = `struct Lookup {
  position: vec3f,
  tag: f32,
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let other = lookupAt((ctx.index * 3u) % ctx.lookup.count);
  q.position = other.position;
  q.acc = other.tag;
  q.aux = f32(ctx.lookup.count);
  return q;
}`;

const slotOf = (reader: number): number => (reader * 3) % SOURCES;
const readers = Array.from({ length: READERS }, (_unused, index) => index);

describe("kernel lookup: a population reads another of a different size, by slot (T1582b)", () => {
  it("eight readers reproduce the five sources' own values, this frame's, slot for slot", async () => {
    const reader: KernelNode = { id: "reader", kernel: READ_BY_SLOT, capacity: READERS, attributes: READER_ATTRIBUTES, lookup: "src" };
    await withGraph(graphOf([source("src", 100), reader]), async (rig) => {
      rig.render(0);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map((i) => 100 + slotOf(i)));
      expect(Array.from(await rig.read("reader", "aux"))).toEqual(readers.map(() => SOURCES));
      /* THIS frame: the producer wrote x = 10·slot + 0 on frame 0, and the reader has it on
         frame 0. A reader one frame behind would hold the default, 0, in every slot. */
      expect(component(await rig.read("reader", "position"), READERS, 0)).toEqual(readers.map((i) => 10 * slotOf(i)));
      rig.render(1);
      rig.render(2);
      rig.render(3);
      // …and on frame 3 it holds frame 3's, where one frame behind would be 10·slot + 2.
      expect(component(await rig.read("reader", "position"), READERS, 0)).toEqual(readers.map((i) => 10 * slotOf(i) + 3));
    });
  });

  it("what is read follows the wire: the same reader on another producer reads that producer", async () => {
    const reader = (lookup: string): KernelNode => ({ id: "reader", kernel: READ_BY_SLOT, capacity: READERS, attributes: READER_ATTRIBUTES, lookup });
    const tagsOn = (lookup: string): Promise<number[]> =>
      withGraph(graphOf([source("a", 100), source("b", 200), reader(lookup)]), async (rig) => {
        rig.render(0);
        return Array.from(await rig.read("reader", "acc"));
      });
    expect(await tagsOn("a")).toEqual(readers.map((i) => 100 + slotOf(i)));
    expect(await tagsOn("b")).toEqual(readers.map((i) => 200 + slotOf(i)));
  });

  it("a slot past the end reads the last point, at any distance past it", async () => {
    const kernel = `struct Lookup { tag: f32 }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.acc = lookupAt(ctx.index + 3u).tag;
  q.aux = lookupAt(4294967295u - ctx.index).tag;
  return q;
}`;
    const reader: KernelNode = { id: "reader", kernel, capacity: READERS, attributes: READER_ATTRIBUTES, lookup: "src" };
    await withGraph(graphOf([source("src", 100), reader]), async (rig) => {
      rig.render(0);
      // Slots 3, 4, then 5…10: the last point is slot 4.
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map((i) => 100 + Math.min(i + 3, SOURCES - 1)));
      expect(Array.from(await rig.read("reader", "aux"))).toEqual(readers.map(() => 100 + SOURCES - 1));
    });
  });

  it("a kernel with both inputs reads each from its own: `in` at its capacity, the lookup at another", async () => {
    /* Case (3), guides reading joints: the processor port sets the population, the lookup
       is a small table. `mine` proves the two reads did not land on one buffer. */
    const mine = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "tag", type: "f32", default: [0] },
      { name: "acc", type: "f32", default: [0] },
    ]);
    const kernel = `struct Lookup { tag: f32 }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.acc = p.tag * 1000.0 + lookupAt(ctx.index % 2u).tag;
  return q;
}`;
    const guides: KernelNode = { id: "guides", kernel: sourceKernel(1), capacity: READERS, attributes: SOURCE_ATTRIBUTES };
    const reader: KernelNode = { id: "reader", kernel, capacity: READERS, attributes: mine, from: "guides", lookup: "joints" };
    await withGraph(graphOf([guides, source("joints", 100), reader]), async (rig) => {
      rig.render(0);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map((i) => (1 + i) * 1000 + 100 + (i % 2)));
    });
  });
});

describe("kernel lookup: positions cross as the 32 bits they are (T1582b)", () => {
  it("values no 16-bit float holds arrive bit for bit", async () => {
    /* 0.1 in f32 is 0x3DCCCCCD: a half float keeps 10 of those 23 mantissa bits. Each slot
       adds one to the word, a step of 7.5e-9 that only a full f32 path can carry. */
    const WORD = 0x3dcccccd;
    const fine = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(bitcast<f32>(${WORD}u + ctx.index), 1.0e-30, 16777215.0);
  return q;
}`;
    const copy = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = lookupAt((ctx.index * 3u) % ctx.lookup.count).position;
  return q;
}`;
    const producer: KernelNode = { id: "src", kernel: fine, capacity: SOURCES, attributes: SOURCE_ATTRIBUTES };
    const reader: KernelNode = { id: "reader", kernel: copy, capacity: READERS, attributes: READER_ATTRIBUTES, lookup: "src" };
    await withGraph(graphOf([producer, reader]), async (rig) => {
      rig.render(0);
      const words = await rig.words("reader", "position");
      expect(readers.map((i) => words[i * 4])).toEqual(readers.map((i) => WORD + slotOf(i)));
      const position = await rig.read("reader", "position");
      expect(component(position, READERS, 1)).toEqual(readers.map(() => Math.fround(1e-30)));
      expect(component(position, READERS, 2)).toEqual(readers.map(() => 16777215));
    });
  });
});

describe("kernel lookup: the other population changes size and shape (T1582b)", () => {
  it("after the producer shrinks and its grid turns, the reader has the new counts and the new last point", async () => {
    const kernel = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  // Slot 5 is the last point of six, and past the end of four.
  q.position = lookupAt(5u).position;
  q.acc = f32(ctx.lookup.cols) * 10.0 + f32(ctx.lookup.rows);
  q.aux = f32(ctx.lookup.count);
  return q;
}`;
    const gridOf = (count: number, cols: number, rows: number, sizeX: number) => ({
      grid: { id: "grid", type: "pointGrid", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count, cols, rows, sizeX, sizeY: 2 } },
    });
    const reader: KernelNode = { id: "reader", kernel, capacity: 2, attributes: READER_ATTRIBUTES, lookup: "grid" };
    await withGraph(graphOf([reader], gridOf(6, 3, 2, 4)), async (rig) => {
      rig.render(0);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual([32, 32]);
      expect(Array.from(await rig.read("reader", "aux"))).toEqual([6, 6]);
      expect(component(await rig.read("reader", "position"), 2, 0)).toEqual([2, 2]);

      // The same nodes and wires; the producer is now four points, two by two, 16 wide.
      await rig.recompile(graphOf([reader], gridOf(4, 2, 2, 16)));
      rig.render(1);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual([22, 22]);
      expect(Array.from(await rig.read("reader", "aux"))).toEqual([4, 4]);
      // The new last point, at the new width: a stale buffer or a stale clamp would say 2.
      expect(component(await rig.read("reader", "position"), 2, 0)).toEqual([8, 8]);

      // And back up to a larger population than it began with.
      await rig.recompile(graphOf([reader], gridOf(8, 4, 2, 4)));
      rig.render(2);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual([42, 42]);
      expect(Array.from(await rig.read("reader", "aux"))).toEqual([8, 8]);
    });
  });
});

describe("kernel lookup: under substeps every run reads the same frame (T1582b, T1583b)", () => {
  it("four substeps add this frame's value four times: 4·(1+2+3) = 24 after three frames", async () => {
    const clock = `// timeline-anchored: the frame number is the value under test.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.tag = f32(ctx.frameIndex) + 1.0;
  return q;
}`;
    const kernel = `struct Lookup { tag: f32 }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.acc = p.acc + lookupAt(ctx.index % ctx.lookup.count).tag;
  q.aux = p.aux + f32(ctx.substep);
  return q;
}`;
    const producer: KernelNode = { id: "src", kernel: clock, capacity: SOURCES, attributes: SOURCE_ATTRIBUTES };
    const reader: KernelNode = { id: "reader", kernel, capacity: READERS, attributes: READER_ATTRIBUTES, lookup: "src", substeps: 4 };
    await withGraph(graphOf([producer, reader]), async (rig) => {
      rig.render(0);
      rig.render(1);
      rig.render(2);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map(() => 24));
      // The four runs did happen, and were told which they were: 3 frames × (0+1+2+3).
      expect(Array.from(await rig.read("reader", "aux"))).toEqual(readers.map(() => 18));
    });
  });
});

describe("kernel lookup: a producer that steps is read after its last run (T1582b, T1583b)", () => {
  it("a producer counting three runs a frame reads back 3, then 6: never a run short", async () => {
    const counter = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.tag = p.tag + 1.0;
  return q;
}`;
    const kernel = `struct Lookup { tag: f32 }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.acc = lookupAt(ctx.index % ctx.lookup.count).tag;
  return q;
}`;
    const producer: KernelNode = { id: "src", kernel: counter, capacity: SOURCES, attributes: SOURCE_ATTRIBUTES, substeps: 3 };
    const reader: KernelNode = { id: "reader", kernel, capacity: READERS, attributes: READER_ATTRIBUTES, lookup: "src" };
    await withGraph(graphOf([producer, reader]), async (rig) => {
      rig.render(0);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map(() => 3));
      rig.render(1);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual(readers.map(() => 6));
    });
  });
});

describe("kernel lookup: the design note's other two reads (T1582b)", () => {
  it("fibers read their guides: station by station along the strand the fiber names", async () => {
    const fibers = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.firstRun == 1u) {
    // The second fiber sits twice as far off its guide as the first.
    q.offset = vec3f(0.0, select(0.25, 0.5, ctx.index >= ctx.lookup.cols), 0.0);
    return q;
  }
  let station = ctx.index % ctx.lookup.cols;
  let guide = p.guide % ctx.lookup.rows;
  q.position = lookupAt(guide * ctx.lookup.cols + station).position + p.offset;
  return q;
}`;
    const fiberAttributes = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "guide", type: "u32", default: [0] },
      { name: "offset", type: "vec3f", default: [0, 0, 0] },
    ]);
    // One guide of five stations along x, from -1 to 1 (a Line is one strip of `count`).
    const line = { line: { id: "line", type: "pointLine", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: 5, sizeX: 2 } } };
    await withGraph(graphOf([{ id: "fibers", kernel: fibers, capacity: 10, attributes: fiberAttributes, lookup: "line" }], line), async (rig) => {
      rig.render(0); // seeds
      rig.render(1);
      const position = await rig.read("fibers", "position");
      // Two fibers of five stations: each is the guide, moved by the fiber's own offset.
      expect(component(position, 10, 0)).toEqual([-1, -0.5, 0, 0.5, 1, -1, -0.5, 0, 0.5, 1]);
      expect(component(position, 10, 1)).toEqual([0.25, 0.25, 0.25, 0.25, 0.25, 0.5, 0.5, 0.5, 0.5, 0.5]);
    });
  });

  it("guides read joints: a point inside a capsule between two joints is put on its surface", async () => {
    const joints = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(f32(ctx.index) * 2.0, 0.0, 0.0);
  q.radius = 1.0;
  return q;
}`;
    const jointAttributes = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "radius", type: "f32", default: [0] },
    ]);
    const guides = `struct Lookup {
  position: vec3f,
  radius: f32,
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  for (var j = 0u; j + 1u < ctx.lookup.count; j += 1u) {
    let a = lookupAt(j);
    let b = lookupAt(j + 1u);
    let ab = b.position - a.position;
    let t = clamp(dot(q.position - a.position, ab) / max(dot(ab, ab), 1e-8), 0.0, 1.0);
    let d = q.position - (a.position + ab * t);
    let r = mix(a.radius, b.radius, t);
    let len = length(d);
    if (len < r) { q.position += d * ((r - len) / max(len, 1e-6)); }
  }
  return q;
}`;
    /* Four points half a unit above a chain of three joints two units apart, radius 1.
       The fourth is two units up, outside every capsule: the case the push must leave alone. */
    const start = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(f32(ctx.index), select(0.5, 2.0, ctx.index == 3u), 0.0);
  return q;
}`;
    const positionOnly = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
    const own = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "acc", type: "f32", default: [0] },
    ]);
    await withGraph(
      graphOf([
        { id: "start", kernel: start, capacity: 4, attributes: positionOnly },
        { id: "joints", kernel: joints, capacity: 3, attributes: jointAttributes },
        { id: "guides", kernel: guides, capacity: 4, attributes: own, from: "start", lookup: "joints" },
      ]),
      async (rig) => {
        rig.render(0);
        const position = await rig.read("guides", "position");
        expect(component(position, 4, 0)).toEqual([0, 1, 2, 3]);
        expect(component(position, 4, 1)).toEqual([1, 1, 1, 2]);
      },
    );
  });
});

describe("kernel lookup: roots ride a posed triangle (T1582b, the attach §T1888b needs)", () => {
  it("four roots blend three posed vertices by the weights and slots in their own attributes", async () => {
    /* The body: one triangle, posed analytically by the frame number f —
       v0 = (f, 0, 0), v1 = (f + 4, 0, 0), v2 = (f, 8, 0) — with the three axes as normals,
       so a blended normal IS the weights that blended it. */
    const body = `// timeline-anchored: the frame number is the pose.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let f = f32(ctx.frameIndex);
  let i = ctx.index;
  q.position = vec3f(f + select(0.0, 4.0, i == 1u), select(0.0, 8.0, i == 2u), 0.0);
  q.normal = vec3f(f32(i == 0u), f32(i == 1u), f32(i == 2u));
  return q;
}`;
    const bodyAttributes = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "normal", type: "vec3f", default: [0, 0, 0] },
    ]);
    /* The roots: seeded once with a triangle's three slots and their weights, then every
       frame they are where those three posed vertices put them. */
    const roots = `struct Lookup {
  position: vec3f,
  normal: vec3f,
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.firstRun == 1u) {
    let w = array<vec3f, 4>(vec3f(0.5, 0.25, 0.25), vec3f(0.25, 0.5, 0.25), vec3f(0.25, 0.25, 0.5), vec3f(1.0, 0.0, 0.0));
    q.weights = w[ctx.index];
    q.slots = vec4u(0u, 1u, 2u, 0u);
    return q;
  }
  let a = lookupAt(p.slots.x);
  let b = lookupAt(p.slots.y);
  let c = lookupAt(p.slots.z);
  q.position = a.position * p.weights.x + b.position * p.weights.y + c.position * p.weights.z;
  q.normal = a.normal * p.weights.x + b.normal * p.weights.y + c.normal * p.weights.z;
  return q;
}`;
    const rootAttributes = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "normal", type: "vec3f", default: [0, 0, 0] },
      { name: "weights", type: "vec3f", default: [0, 0, 0] },
      { name: "slots", type: "vec4u", default: [0, 0, 0, 0] },
    ]);
    const weights = [[0.5, 0.25, 0.25], [0.25, 0.5, 0.25], [0.25, 0.25, 0.5], [1, 0, 0]] as const;
    const posed = (f: number) => [[f, 0], [f + 4, 0], [f, 8]] as const;
    const expected = (f: number, axis: 0 | 1): number[] =>
      weights.map((w) => w[0] * posed(f)[0][axis] + w[1] * posed(f)[1][axis] + w[2] * posed(f)[2][axis]);
    await withGraph(
      graphOf([
        { id: "body", kernel: body, capacity: 3, attributes: bodyAttributes },
        { id: "roots", kernel: roots, capacity: 4, attributes: rootAttributes, lookup: "body" },
      ]),
      async (rig) => {
        rig.render(0); // seeds
        rig.render(1);
        rig.render(2);
        const position = await rig.read("roots", "position");
        // f = 2: (3, 2), (4, 2), (3, 4) and the corner itself, (2, 0).
        expect(component(position, 4, 0)).toEqual([3, 4, 3, 2]);
        expect(component(position, 4, 0)).toEqual(expected(2, 0));
        expect(component(position, 4, 1)).toEqual(expected(2, 1));
        const normal = await rig.read("roots", "normal");
        for (const axis of [0, 1, 2] as const) {
          expect(component(normal, 4, axis)).toEqual(weights.map((w) => w[axis]));
        }
        rig.render(3);
        // The body moved one unit along x and the roots moved with it, the same frame.
        expect(component(await rig.read("roots", "position"), 4, 0)).toEqual([4, 5, 4, 3]);
      },
    );
  });
});

describe("kernel lookup: the advanced kernel and its spawn hook read a posed body (T1582b, §T1892b)", () => {
  it("seeds ride the body this frame, and each grain is born with what the hook read of it this frame", async () => {
    /* The body: three points, slot i at x = 10·i + frame. */
    const body: KernelNode = { id: "body", kernel: sourceKernel(100), capacity: 3, attributes: SOURCE_ATTRIBUTES };
    /* Three immortal SEEDS (ids 0..2) sit on body slots 0..2 and emit one grain a frame.
       A GRAIN arrives as its seed's copy, is shaped once by the hook, and dies the next
       time the kernel sees it — so after any frame there are three seeds and the three
       grains born on that frame. */
    const kernel = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.firstRun == 1u) {
    q.id = ctx.index;
    q.velocity = vec3f(0.0);
    if (ctx.index >= 3u) {
      q.alive = 0u;
      return q;
    }
  }
  if (q.id < 3u) {
    q.position = lookupAt(q.id).position;
    q.spawnCount = 1u;
    return q;
  }
  q.alive = 0u;
  return q;
}`;
    /* The hook is a module of its own and declares its own struct: a grain takes the x of
       body slot 2 and the body's point count, read on the frame it is born. */
    const spawn = `struct Lookup { position: vec3f }
fn spawn(child: Point, ctx: PointCtx) -> Point {
  var q = child;
  q.velocity = vec3f(lookupAt(2u).position.x, 1.0, f32(ctx.lookup.count));
  return q;
}`;
    const grains: KernelNode = { id: "grains", kernel, capacity: 16, attributes: "", lookup: "body", advanced: { spawn } };
    await withGraph(graphOf([body, grains]), async (rig) => {
      for (let frame = 0; frame <= 4; frame += 1) rig.render(frame);
      expect(await rig.live("grains")).toBe(6);
      const position = await rig.read("grains", "position");
      const velocity = await rig.read("grains", "velocity");
      const points = Array.from({ length: 6 }, (_unused, slot) => ({
        x: position[slot * 4] as number,
        born: [velocity[slot * 4], velocity[slot * 4 + 1], velocity[slot * 4 + 2]],
      })).sort((a, b) => (a.born[1] as number) - (b.born[1] as number) || a.x - b.x);
      /* Frame 4. Seeds are where the body is on frame 4 (one frame behind would be 3, 13,
         23). Grains are their seed's copy, and the hook read slot 2 at 24, not 23. */
      expect(points).toEqual([
        { x: 4, born: [0, 0, 0] },
        { x: 14, born: [0, 0, 0] },
        { x: 24, born: [0, 0, 0] },
        { x: 4, born: [24, 1, 3] },
        { x: 14, born: [24, 1, 3] },
        { x: 24, born: [24, 1, 3] },
      ]);
    });
  });
});

describe("kernel lookup: what the edge says about the other population (T1582b)", () => {
  it("a grid on the lookup gives its columns and rows, and a point by row and column", async () => {
    const kernel = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  // The last column of the last row.
  q.position = lookupAt((ctx.lookup.rows - 1u) * ctx.lookup.cols + ctx.lookup.cols - 1u).position;
  q.acc = f32(ctx.lookup.cols) * 10.0 + f32(ctx.lookup.rows);
  q.aux = f32(ctx.lookup.count);
  return q;
}`;
    const grid = { grid: { id: "grid", type: "pointGrid", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: 6, cols: 3, rows: 2, sizeX: 4, sizeY: 2 } } };
    const reader: KernelNode = { id: "reader", kernel, capacity: 2, attributes: READER_ATTRIBUTES, lookup: "grid" };
    await withGraph(graphOf([reader], grid), async (rig) => {
      rig.render(0);
      expect(Array.from(await rig.read("reader", "acc"))).toEqual([32, 32]);
      expect(Array.from(await rig.read("reader", "aux"))).toEqual([6, 6]);
      // A 4 × 2 sheet centred on the origin: its far corner is at (2, ±1).
      const position = await rig.read("reader", "position");
      expect(component(position, 2, 0)).toEqual([2, 2]);
      expect(component(position, 2, 1).map(Math.abs)).toEqual([1, 1]);
    });
  });

  it("a mesh on the lookup gives its triangles: three vertex slots each, the last one past the end", async () => {
    const glb = encodeFixtureGlb({
      nodes: [
        {
          name: "quad",
          mesh: [
            {
              positions: [0, 0, 0, 16, 0, 0, 0, 32, 0, 16, 32, 64],
              normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
              indices: [0, 1, 2, 2, 1, 3],
            },
          ],
        },
      ],
    });
    const prepared = prepareMesh(glb, "");
    if (prepared === null) throw new Error("the fixture must decode to a mesh");
    const { mesh } = prepared;
    expect([mesh.vertexCount, mesh.triangleCount]).toEqual([4, 2]);
    const kernel = `struct Lookup { position: vec3f }
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let t = lookupTriangle(ctx.index);
  q.position = lookupAt(t.x).position + lookupAt(t.y).position + lookupAt(t.z).position;
  q.acc = f32(t.x) * 100.0 + f32(t.y) * 10.0 + f32(t.z);
  q.aux = f32(ctx.lookup.triangles) * 1000.0 + f32(ctx.lookup.count);
  return q;
}`;
    const meshNode = {
      mesh: { id: "mesh", type: "meshFileIn", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { file: "media/quad.glb", ...prepared.facts } },
    };
    const reader: KernelNode = { id: "reader", kernel, capacity: 4, attributes: READER_ATTRIBUTES, lookup: "mesh" };
    const sources = meshSourceIdsFor("mesh");
    /* Expected from the DECODER's own arrays, never from the kernel: four readers over two
       triangles, so readers 2 and 3 are past the end and read the last triangle. */
    const triangleOf = (reader: number): number[] => {
      const t = Math.min(reader, mesh.triangleCount - 1);
      return [mesh.indices[t * 3] as number, mesh.indices[t * 3 + 1] as number, mesh.indices[t * 3 + 2] as number];
    };
    const sum = (reader: number, axis: number): number =>
      triangleOf(reader).reduce((total, vertex) => total + (mesh.positions[vertex * 3 + axis] as number), 0);
    const four = [0, 1, 2, 3];
    await withGraph(
      graphOf([reader], meshNode),
      async (rig) => {
        rig.render(0);
        expect(Array.from(await rig.read("reader", "acc"))).toEqual(four.map((i) => {
          const [a, b, c] = triangleOf(i) as [number, number, number];
          return a * 100 + b * 10 + c;
        }));
        expect(Array.from(await rig.read("reader", "aux"))).toEqual(four.map(() => 2004));
        const position = await rig.read("reader", "position");
        for (const axis of [0, 1, 2]) expect(component(position, 4, axis)).toEqual(four.map((i) => sum(i, axis)));
        // The two triangles differ, so "every reader read triangle 0" could not pass.
        expect(sum(0, 2)).not.toBe(sum(1, 2));
      },
      [
        [sources.points, prepared.points],
        [sources.indices, prepared.indices],
      ],
    );
  });
});
