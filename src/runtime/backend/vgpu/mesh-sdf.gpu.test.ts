import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { kernelRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import type { FixturePrimitive } from "../../../domain/mesh/glb.fixture.ts";
import { meshSourceIdsFor, prepareMesh } from "../../../points/mesh.ts";
import { MESH_SDF_HEADER_WORDS, MESH_SDF_NO_PART, MESH_SDF_WORD, meshSdfOtherWord, meshSdfPartWord } from "../../../points/mesh-sdf.ts";
import type { GraphDocument } from "../../../domain/types/graph.ts";
import { createVgpuBackend } from "./vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1955b — A SIGNED DISTANCE TO A POSED MESH, built on a real device (§V147) through the
 * compiler, the plan and the encoder, and read back two ways: the lattice's own words (what
 * the Mesh SDF node wrote) and what a Point Kernel reads with sdfAt / sdfGrad / sdfPrevAt.
 *
 * WHY IT MATTERS: the pom-pom body's strands and cloth collided with capsules, and where two
 * capsules overlap a pinched strand sat 5 to 50 mm inside one. A field that is wrong in sign
 * pushes cloth INTO the body; one wrong in magnitude leaves it inside or floating. So every
 * case asserts the value against the geometry, derived on the CPU from the mesh itself.
 *
 * THE BOX is the exact case. Half-size 1/2 with Resolution 40 and Band Cells 3 gives a cell of
 * exactly 1/32 and cell centres at odd multiples of 1/64, so no centre lies on a face, every
 * centre-to-face distance is a dyadic number f32 holds exactly, and many column centres lie
 * exactly ON the diagonal edges that split each face in two (x = ±y): the crossing rule has
 * to count each of those once.
 *
 * Tolerances are derived, not chosen: `F32_SLACK` is 32 ulps of 1 m (2^-18 m), the rounding of
 * a point-triangle distance computed in f32 on coordinates no larger than 1; the sphere's bound
 * adds the mesh's own deviation from the sphere (measured off the mesh) and the trilinear
 * interpolation bound h²/8 · Σ|∂²d|, which for a sphere at radius r is h²/(4r).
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
/** 32 ulps of 1 m: an f32 point-triangle distance on coordinates no larger than 1. */
const F32_SLACK = 2 ** -18;

type Vec3 = readonly [number, number, number];

// ---------------------------------------------------------------------------------------
// Meshes
// ---------------------------------------------------------------------------------------

/** An axis-aligned box, outward and counter-clockwise, each face split along a diagonal. */
function boxPrimitive(centre: Vec3, half: number): FixturePrimitive {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  // Each face: its normal axis, the sign, and two in-face axes chosen so (u × v) = outward.
  const faces: ReadonlyArray<readonly [number, number, number, number]> = [
    [0, 1, 1, 2],
    [0, -1, 2, 1],
    [1, 1, 2, 0],
    [1, -1, 0, 2],
    [2, 1, 0, 1],
    [2, -1, 1, 0],
  ];
  for (const [axis, sign, u, v] of faces) {
    const base = positions.length / 3;
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      const p = [centre[0], centre[1], centre[2]];
      p[axis] = (p[axis] as number) + sign * half;
      p[u] = (p[u] as number) + a * half;
      p[v] = (p[v] as number) + b * half;
      positions.push(...p);
      const n = [0, 0, 0];
      n[axis] = sign;
      normals.push(...n);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, indices };
}

/**
 * Two boxes as ONE mesh would weld into one closed surface per box: the shells are kept
 * separate (eight corners each) so the union is two closed, interpenetrating parts, the way
 * a hand pressed into a hip is.
 */
function weldedBox(centre: Vec3, half: number): FixturePrimitive {
  const corners: number[] = [];
  for (let k = 0; k < 8; k++) {
    corners.push(centre[0] + (k & 1 ? half : -half), centre[1] + (k & 2 ? half : -half), centre[2] + (k & 4 ? half : -half));
  }
  // Twelve outward triangles over the eight shared corners (a closed two-manifold).
  const indices = [
    0, 2, 3, 0, 3, 1, // -z
    4, 5, 7, 4, 7, 6, // +z
    0, 1, 5, 0, 5, 4, // -y
    2, 6, 7, 2, 7, 3, // +y
    0, 4, 6, 0, 6, 2, // -x
    1, 3, 7, 1, 7, 5, // +x
  ];
  return { positions: corners, normals: corners.map((value, i) => value - (centre[i % 3] as number)), indices };
}

function mergePrimitives(parts: ReadonlyArray<FixturePrimitive>): FixturePrimitive {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const part of parts) {
    const base = positions.length / 3;
    positions.push(...part.positions);
    normals.push(...(part.normals ?? []));
    indices.push(...(part.indices ?? []).map((index) => index + base));
  }
  return { positions, normals, indices };
}

/** An icosphere of radius r, subdivided `levels` times, every vertex on the sphere. */
function icosphere(r: number, levels: number): FixturePrimitive {
  const t = (1 + Math.sqrt(5)) / 2;
  let vertices: number[][] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((v) => {
    const l = Math.hypot(v[0] as number, v[1] as number, v[2] as number);
    return v.map((c) => c / l);
  });
  let faces: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  for (let level = 0; level < levels; level++) {
    const midpoints = new Map<string, number>();
    const mid = (a: number, b: number): number => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      const known = midpoints.get(key);
      if (known !== undefined) return known;
      const va = vertices[a] as number[];
      const vb = vertices[b] as number[];
      const m = [0, 1, 2].map((i) => ((va[i] as number) + (vb[i] as number)) / 2);
      const l = Math.hypot(m[0] as number, m[1] as number, m[2] as number);
      vertices = [...vertices, m.map((c) => c / l)];
      midpoints.set(key, vertices.length - 1);
      return vertices.length - 1;
    };
    faces = faces.flatMap(([a, b, c]) => {
      const ab = mid(a as number, b as number);
      const bc = mid(b as number, c as number);
      const ca = mid(c as number, a as number);
      return [[a as number, ab, ca], [b as number, bc, ab], [c as number, ca, bc], [ab, bc, ca]];
    });
  }
  return { positions: vertices.flatMap((v) => v.map((c) => c * r)), normals: vertices.flat(), indices: faces.flat() };
}

// ---------------------------------------------------------------------------------------
// Geometry on the CPU, in f64
// ---------------------------------------------------------------------------------------

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3): number => Math.sqrt(dot(a, a));

/** The signed distance to an axis-aligned box. */
function boxSdf(p: Vec3, centre: Vec3, half: number): number {
  const q = [0, 1, 2].map((i) => Math.abs((p[i] as number) - (centre[i] as number)) - half) as unknown as Vec3;
  const outside = len([Math.max(q[0], 0), Math.max(q[1], 0), Math.max(q[2], 0)]);
  return outside + Math.min(Math.max(q[0], q[1], q[2]), 0);
}

/** Distance from p to triangle abc (Ericson 5.1.5, f64). */
function triangleDistance(p: Vec3, a: Vec3, b: Vec3, c: Vec3): number {
  const ab = sub(b, a);
  const ac = sub(c, a);
  const ap = sub(p, a);
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return len(ap);
  const bp = sub(p, b);
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return len(bp);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return len(sub(p, [a[0] + ab[0] * v, a[1] + ab[1] * v, a[2] + ab[2] * v]));
  }
  const cp = sub(p, c);
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return len(cp);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return len(sub(p, [a[0] + ac[0] * w, a[1] + ac[1] * w, a[2] + ac[2] * w]));
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const bc = sub(c, b);
    return len(sub(p, [b[0] + bc[0] * w, b[1] + bc[1] * w, b[2] + bc[2] * w]));
  }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  return len(sub(p, [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w]));
}

function meshDistance(p: Vec3, mesh: FixturePrimitive): number {
  const at = (i: number): Vec3 => [mesh.positions[i * 3] as number, mesh.positions[i * 3 + 1] as number, mesh.positions[i * 3 + 2] as number];
  const indices = mesh.indices ?? [];
  let best = Infinity;
  for (let t = 0; t < indices.length; t += 3) {
    best = Math.min(best, triangleDistance(p, at(indices[t] as number), at(indices[t + 1] as number), at(indices[t + 2] as number)));
  }
  return best;
}

// ---------------------------------------------------------------------------------------
// The rig
// ---------------------------------------------------------------------------------------

const node = (id: string, type: string, parameters: Record<string, unknown>): Record<string, unknown> => ({
  id,
  type,
  definitionVersion: 1,
  position: { x: 0, y: 0 },
  parameters,
});
const edge = (id: string, from: string, to: string, port: string): Record<string, unknown> => ({
  id,
  source: { nodeId: from, portId: "out" },
  target: { nodeId: to, portId: port },
});

interface Kernel {
  readonly id: string;
  readonly capacity: number;
  readonly attributes: ReadonlyArray<readonly [string, string]>;
  readonly kernel: string;
}

const attributesJson = (attributes: Kernel["attributes"]): string =>
  JSON.stringify([
    { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
    ...attributes.map(([name, type]) => ({ name, type, default: type === "vec3f" ? [0, 0, 0] : [0] })),
  ]);

/** WGSL for a list of probe points, as a module-scope const array. */
const probesWgsl = (probes: ReadonlyArray<Vec3>): string =>
  `const PROBES = array<vec3f, ${probes.length}>(${probes.map((p) => `vec3f(${p.map((c) => c.toPrecision(17)).join(", ")})`).join(", ")});`;

/** A reader: probe i at PROBES[i], what the field reads there. */
function readerKernel(probes: ReadonlyArray<Vec3>): Kernel {
  return {
    id: "reader",
    capacity: probes.length,
    attributes: [["d", "f32"], ["dPrev", "f32"], ["band", "f32"], ["g", "vec3f"]],
    kernel: `${probesWgsl(probes)}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let x = PROBES[ctx.index];
  q.position = x;
  q.d = sdfAt(x);
  q.g = sdfGrad(x);
  q.dPrev = sdfPrevAt(x);
  q.band = sdfBand();
  return q;
}`,
  };
}

interface Scene {
  readonly mesh: FixturePrimitive;
  readonly resolution: number;
  readonly bandCells: number;
  /** A processor kernel between the mesh and the field that moves the mesh by frame. */
  readonly mover?: string;
  readonly readers: ReadonlyArray<Kernel>;
  /**
   * T1963b: Fill Interior. Off unless a test asks: the T1955b cases below assert the field as
   * it landed, clamped to −Band deep inside, which is that setting's behaviour.
   */
  readonly fillInterior?: boolean;
  /** T1966b: the field's Build ("frame" by default). */
  readonly build?: "frame" | "once";
  /** T1966b: from this frame on, the mesh file's source hands over another mesh of the same counts. */
  readonly remesh?: { readonly at: number; readonly mesh: FixturePrimitive };
  /**
   * T2006b: a kernel between the mesh and the field writes each vertex's part (`part`, of this
   * type): 0 where x < 0, 1 where x > 0; the field's Part names it. Not with `mover`.
   */
  readonly parts?: "f32" | "u32";
}

interface Rig {
  render(frameIndex: number): void;
  /** One attribute of a reader, after the frame. */
  read(nodeId: string, attribute: string): Promise<Float32Array>;
  /** The lattice the field node wrote this frame (its pair's read half after the swap). */
  lattice(): Promise<{ origin: Vec3; cell: number; band: number; built: number; cells: Float32Array; words: Uint32Array }>;
  /** T1966b: the field node's passes the last render encoded, by their id after `sdf#sdf:`. */
  encodedField(): string[];
  /** T1966b: the field node's passes in the plan, the same way. */
  readonly fieldPasses: string[];
  /** T1966b: Generation's value pushed the way the per-frame values reach a pass (`updateUniforms`). */
  setGeneration(value: number): void;
  /** T1966b: a seek's boundary: every buffer cleared. */
  clearBuffers(): void;
  /**
   * T2035b: skips or draws the one draw that reads the last reader, the way a Geometry's
   * Visible does (the per-frame `skip` value). Skipped, nothing reads the reader or the field.
   */
  drawSeen(visible: boolean): void;
}

async function withScene<T>(scene: Scene, body: (rig: Rig) => Promise<T>): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const glb = encodeFixtureGlb({ nodes: [{ name: "body", mesh: [scene.mesh] }] });
  const prepared = prepareMesh(glb, "");
  if (prepared === null) throw new Error("the fixture must decode to a mesh");
  const later = scene.remesh === undefined ? undefined : prepareMesh(encodeFixtureGlb({ nodes: [{ name: "body", mesh: [scene.remesh.mesh] }] }), "");
  if (later === null) throw new Error("the second fixture must decode to a mesh");
  const nodes: Record<string, unknown> = {
    mesh: node("mesh", "meshFileIn", { file: "media/body.glb", ...prepared.facts }),
    sdf: node("sdf", "meshSdf", {
      resolution: scene.resolution,
      bandCells: scene.bandCells,
      fillInterior: scene.fillInterior ?? false,
      ...(scene.build === undefined ? {} : { build: scene.build }),
      ...(scene.parts === undefined ? {} : { part: "part" }),
    }),
    out: node("out", "output", {}),
  };
  const edges: Record<string, unknown> = {};
  if (scene.parts !== undefined) {
    const one = scene.parts === "u32" ? ["0u", "1u"] : ["0.0", "1.0"];
    nodes["label"] = node("label", "pointKernel", {
      capacity: prepared.mesh.vertexCount,
      seed: 7,
      attributes: attributesJson([["part", scene.parts]]),
      kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.part = select(${one[0]}, ${one[1]}, p.position.x > 0.0);
  return q;
}`,
    });
    edges["mesh"] = edge("mesh", "mesh", "label", "in");
    edges["labelled"] = edge("labelled", "label", "sdf", "mesh");
  } else if (scene.mover === undefined) {
    edges["mesh"] = edge("mesh", "mesh", "sdf", "mesh");
  } else {
    nodes["mover"] = node("mover", "pointKernel", {
      capacity: prepared.mesh.vertexCount,
      seed: 7,
      attributes: attributesJson([]),
      kernel: scene.mover,
    });
    edges["mesh"] = edge("mesh", "mesh", "mover", "in");
    edges["moved"] = edge("moved", "mover", "sdf", "mesh");
  }
  const readers = scene.readers;
  for (const reader of readers) {
    nodes[reader.id] = node(reader.id, "pointKernel", {
      capacity: reader.capacity,
      seed: 7,
      attributes: attributesJson(reader.attributes),
      kernel: reader.kernel,
    });
    edges[`sdf:${reader.id}`] = edge(`sdf:${reader.id}`, "sdf", reader.id, "sdf");
  }
  // Every reader is drawn, so every reader is live (one Render Points each, composited).
  const last = readers[readers.length - 1] as Kernel;
  nodes["draw"] = node("draw", "renderPoints", { count: last.capacity, sizePixels: 2 });
  edges["draw"] = edge("draw", last.id, "draw", "points");
  edges["out"] = { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } };
  for (const reader of readers.slice(0, -1)) {
    // A reader that is not the last feeds the last one's `lookup`, so it stays in the plan.
    edges[`keep:${reader.id}`] = edge(`keep:${reader.id}`, reader.id, last.id, "lookup");
  }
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
    const sources = meshSourceIdsFor("mesh");
    const remeshed = (frame: { frameIndex: number }): boolean => scene.remesh !== undefined && frame.frameIndex >= scene.remesh.at;
    backend.registerMediaSource(sources.points, {
      currentFrame: (frame: { frameIndex: number }) => (remeshed(frame) && later !== undefined ? { frameId: 2, bytes: later.points } : { frameId: 1, bytes: prepared.points }),
    } as never);
    backend.registerMediaSource(sources.indices, { currentFrame: () => ({ frameId: 1, bytes: prepared.indices }) });
    const compiled = await backend.compile(plan);
    const nodeOf = (nodeId: string): { type: string; parameters: Record<string, unknown> } => nodes[nodeId] as never;
    // T1966b: which of the field's passes each render encoded, read off the CPU encode spans.
    const field = "sdf#sdf:";
    let encoded: string[] = [];
    backend.onCpuTimings((spans) => {
      encoded = Object.keys(spans).filter((name) => name.startsWith(field)).map((name) => name.slice(field.length));
    });
    const fieldPasses = plan.passes.filter((pass) => pass.id.startsWith(field)).map((pass) => pass.id.slice(field.length));
    const result = await body({
      encodedField: () => encoded,
      fieldPasses,
      setGeneration: (value) => {
        for (const pass of plan.passes) if (pass.id.startsWith(field)) backend.updateUniforms({ passId: pass.id, values: { buildKey: value } });
      },
      clearBuffers: () => backend.resetTemporalHistory(undefined, { buffers: true, silent: true }),
      drawSeen: (visible) => {
        const draws = plan.passes.filter((pass) => pass.kind === "draw" && (pass as { nodeId?: string }).nodeId === "draw");
        if (draws.length === 0) throw new Error("the scene's Render Points emitted no draw");
        for (const pass of draws) backend.updateUniforms({ passId: pass.id, values: {}, skip: !visible });
      },
      render: (frameIndex) =>
        backend.render(compiled, {
          frame: { timeSeconds: frameIndex * FRAME_DELTA, deltaSeconds: FRAME_DELTA, frameIndex, mode: "offline", randomSeed: 7 },
          pointer: { x: 0, y: 0, buttons: 0 },
          resolution: [32, 32],
        }),
      read: async (nodeId, attribute) =>
        kernelRegionSlice(nodeOf(nodeId), await backend.readBuffer(pointStorageId(nodeId)), attribute).floats,
      lattice: async () => {
        const raw = await backend.readBuffer(pointStorageId("sdf"));
        const floats = new Float32Array(raw);
        const words = new Uint32Array(raw);
        const w = MESH_SDF_WORD;
        return {
          origin: [floats[w.originX], floats[w.originY], floats[w.originZ]] as unknown as Vec3,
          cell: floats[w.cell] as number,
          band: floats[w.band] as number,
          built: words[w.built] as number,
          cells: floats.subarray(MESH_SDF_HEADER_WORDS),
          words: words.slice(),
        };
      },
    });
    // A shader the device refused would leave the buffers at their defaults, not throw.
    expect(reported).toEqual([]);
    return result;
  } finally {
    backend.dispose();
  }
}

/** Component c of point i of a vec3f attribute (a vec3f strides at four floats). */
const vec3At = (values: Float32Array, i: number): Vec3 => [values[i * 4] as number, values[i * 4 + 1] as number, values[i * 4 + 2] as number];
const f32 = (p: Vec3): Vec3 => [Math.fround(p[0]), Math.fround(p[1]), Math.fround(p[2])];

// ---------------------------------------------------------------------------------------

const UNIT_BOX = boxPrimitive([0, 0, 0], 0.5);
/** Resolution 40, Band Cells 3, extent 1: a cell of 1/(40 − 8) = 1/32, centres at odd 64ths. */
const BOX_SCENE = { mesh: UNIT_BOX, resolution: 40, bandCells: 3 } as const;
const BOX_CELL = 1 / 32;
const BOX_BAND = 3 / 32;

describe("Mesh SDF on Dawn (T1955b)", () => {
  it("every cell of a box's lattice is its exact signed distance, clamped to the band, and the sign holds on every column through a diagonal edge", async () => {
    await withScene({ ...BOX_SCENE, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      // The frame, exactly: the cube round [-1/2, 1/2]³ padded by four cells, centre of cell 0.
      expect(lattice.cell).toBe(BOX_CELL);
      expect(lattice.band).toBe(BOX_BAND);
      expect(lattice.origin).toEqual([-39 / 64, -39 / 64, -39 / 64]);
      expect(lattice.built).toBe(1);
      const n = 40;
      let inside = 0;
      let diagonalInside = 0;
      const wrong: string[] = [];
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const centre: Vec3 = [-39 / 64 + x / 32, -39 / 64 + y / 32, -39 / 64 + z / 32];
            const exact = boxSdf(centre, [0, 0, 0], 0.5);
            const expected = Math.sign(exact) * Math.min(Math.abs(exact), BOX_BAND);
            const got = lattice.cells[(z * n + y) * n + x] as number;
            // No centre lies on a face, so the sign is never in doubt; beyond the band nothing
            // lowered the cell, so it is the band's own bits.
            const ok =
              Math.sign(got) === Math.sign(expected) &&
              (Math.abs(exact) >= BOX_BAND ? got === Math.fround(expected) : Math.abs(got - expected) <= F32_SLACK);
            if (!ok && wrong.length < 8) wrong.push(`(${x},${y},${z}) ${got} vs ${expected}`);
            if (exact < 0) {
              inside += 1;
              if (centre[0] === centre[1]) diagonalInside += 1;
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      // 32³ centres lie inside, and 32 × 32 of them on the z columns that pass exactly through
      // the diagonal edge splitting the top face and the one splitting the bottom (x = y).
      expect(inside).toBe(32 ** 3);
      expect(diagonalInside).toBe(32 * 32);
    });
  });

  it("between centres, sdfAt is a face's distance and sdfGrad its normal; a point pushed out by margin − sdfAt lands margin off the face", async () => {
    const margin = 1 / 64;
    // Inside near the top, the +x and the −y face, and outside near the bottom: each probe's
    // eight surrounding centres are all nearest to that one face and inside the band.
    const probes: Vec3[] = [
      [0.1, -0.05, 0.47],
      [0.481, 0.2, -0.13],
      [0.05, -0.459, 0.3],
      [-0.2, 0.15, -0.485],
    ];
    const faces: Vec3[] = [[0, 0, 1], [1, 0, 0], [0, -1, 0], [0, 0, -1]];
    const pusher: Kernel = {
      id: "pusher",
      capacity: probes.length,
      attributes: [["after", "f32"]],
      kernel: `${probesWgsl(probes)}
struct Params {
  margin: f32, // @default ${margin}  How far off the surface a point is put.
}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  var x = PROBES[ctx.index];
  let d = sdfAt(x);
  if (d < ctx.params.margin) { x += sdfGrad(x) * (ctx.params.margin - d); }
  q.position = x;
  q.after = sdfAt(x);
  return q;
}`,
    };
    await withScene({ ...BOX_SCENE, readers: [readerKernel(probes), pusher] }, async (rig) => {
      rig.render(0);
      const d = await rig.read("reader", "d");
      const g = await rig.read("reader", "g");
      const band = await rig.read("reader", "band");
      const pushed = await rig.read("pusher", "position");
      const after = await rig.read("pusher", "after");
      probes.forEach((probe, i) => {
        const p = f32(probe);
        expect(Math.abs((d[i] as number) - boxSdf(p, [0, 0, 0], 0.5))).toBeLessThanOrEqual(F32_SLACK);
        // Linear across the eight centres: the gradient is the face normal, exactly.
        expect(vec3At(g, i).map((c) => c + 0)).toEqual(faces[i]);
        expect(band[i]).toBe(BOX_BAND);
        // Out along the normal by margin − d: margin off the face, and the field there says so.
        const moved = vec3At(pushed, i);
        expect(Math.abs(boxSdf(moved, [0, 0, 0], 0.5) - margin)).toBeLessThanOrEqual(F32_SLACK);
        expect(Math.abs((after[i] as number) - margin)).toBeLessThanOrEqual(F32_SLACK);
      });
    });
  });

  it("outside the box the field reads +band and no gradient; deeper than the band it reads −band", async () => {
    await withScene({ ...BOX_SCENE, readers: [readerKernel([[3, 0.2, -1], [0, 0, 0], [0.1, -0.2, 0.05]])] }, async (rig) => {
      rig.render(0);
      const d = await rig.read("reader", "d");
      const g = await rig.read("reader", "g");
      expect(Array.from(d)).toEqual([BOX_BAND, -BOX_BAND, -BOX_BAND]);
      for (const i of [0, 1, 2]) expect(vec3At(g, i).map((c) => c + 0)).toEqual([0, 0, 0]);
    });
  });

  it("a sphere: inside negative, outside positive, distances within the derived bound and the gradient out along the radius", async () => {
    const radius = 0.4;
    const sphere = icosphere(radius, 4);
    // The mesh's own deviation from the sphere: its vertices are on it, its faces inside.
    let sagitta = 0;
    const indices = sphere.indices ?? [];
    for (let t = 0; t < indices.length; t += 3) {
      const at = (k: number): Vec3 => [sphere.positions[k * 3] as number, sphere.positions[k * 3 + 1] as number, sphere.positions[k * 3 + 2] as number];
      sagitta = Math.max(sagitta, radius - triangleDistance([0, 0, 0], at(indices[t] as number), at(indices[t + 1] as number), at(indices[t + 2] as number)));
    }
    const resolution = 48;
    const bandCells = 3;
    const cell = (2 * radius) / (resolution - 2 * (bandCells + 1));
    // Directions spread over the sphere (a golden spiral), at radii inside and outside.
    const probes: Vec3[] = [];
    const radii = [radius - 0.04, radius - 0.015, radius + 0.01, radius + 0.035];
    for (let k = 0; k < 24; k++) {
      const y = 1 - (2 * (k + 0.5)) / 24;
      const ring = Math.sqrt(1 - y * y);
      const phi = k * Math.PI * (3 - Math.sqrt(5));
      const dir: Vec3 = [Math.cos(phi) * ring, y, Math.sin(phi) * ring];
      for (const r of radii) probes.push([dir[0] * r, dir[1] * r, dir[2] * r]);
    }
    await withScene({ mesh: sphere, resolution, bandCells, readers: [readerKernel(probes)] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      // The sphere's bounds are its vertices', at most 2r: the cell is that extent over 40.
      expect(lattice.cell).toBeLessThanOrEqual(cell * (1 + 2 ** -20));
      const d = await rig.read("reader", "d");
      const g = await rig.read("reader", "g");
      probes.forEach((probe, i) => {
        const p = f32(probe);
        const r = len(p);
        const bound = sagitta + (lattice.cell * lattice.cell) / (4 * (r - lattice.cell)) + F32_SLACK;
        expect(Math.abs((d[i] as number) - (r - radius))).toBeLessThanOrEqual(bound);
        expect(Math.sign(d[i] as number)).toBe(Math.sign(r - radius));
        // Out along the radius: within the interpolant's turn across a cell (h/r) and the
        // facets' (sagitta over a cell), both measured, not chosen.
        const along = dot(vec3At(g, i), [p[0] / r, p[1] / r, p[2] / r]);
        expect(along).toBeGreaterThanOrEqual(Math.cos(lattice.cell / (r - lattice.cell) + (2 * sagitta) / lattice.cell));
      });
      // The lattice against the mesh itself, at every centre whose sign the facets cannot
      // change (further from the sphere than the sagitta) and, for magnitude, at centres in
      // the band compared with the exact distance to the 5,120 triangles.
      const n = resolution;
      const [ox, oy, oz] = lattice.origin;
      let checked = 0;
      const wrong: string[] = [];
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const centre: Vec3 = [ox + x * lattice.cell, oy + y * lattice.cell, oz + z * lattice.cell];
            const r = len(centre);
            const got = lattice.cells[(z * n + y) * n + x] as number;
            if (Math.abs(r - radius) > sagitta && Math.sign(got) !== Math.sign(r - radius) && wrong.length < 8) {
              wrong.push(`sign at (${x},${y},${z}): ${got} at r ${r}`);
            }
            if ((x * 7 + y * 13 + z * 29) % 37 === 0 && Math.abs(r - radius) < lattice.band - 2 * lattice.cell) {
              const exact = meshDistance(centre, sphere);
              if (Math.abs(Math.abs(got) - exact) > F32_SLACK && wrong.length < 8) wrong.push(`|d| at (${x},${y},${z}): ${got} vs ${exact}`);
              checked += 1;
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(checked).toBeGreaterThan(100);
    });
  });

  it("two interpenetrating closed parts: a point inside both is inside (winding 2), where ray parity would call it outside", async () => {
    // Two boxes overlapping: a hand pressed into a hip.
    // x ∈ [−0.3, 0.2] and [0.1, 0.6]: they overlap in [0.1, 0.2].
    const mesh = mergePrimitives([weldedBox([-0.05, 0, 0], 0.25), weldedBox([0.35, 0.02, 0.01], 0.25)]);
    const probes: Vec3[] = [[0.15, 0.01, 0.005], [-0.2, 0, 0], [0.5, 0.02, 0], [0.15, 0.4, 0]];
    await withScene({ mesh, resolution: 48, bandCells: 4, readers: [readerKernel(probes)] }, async (rig) => {
      rig.render(0);
      const d = await rig.read("reader", "d");
      // Inside both, inside one, inside the other, outside both.
      expect([d[0], d[1], d[2]].map((value) => Math.sign(value as number))).toEqual([-1, -1, -1]);
      expect(Math.sign(d[3] as number)).toBe(1);
      // Its magnitude is the distance to the nearest triangle, a face buried in the other box
      // included (the documented limit): never more than the distance to the union's skin.
      expect(Math.abs(d[0] as number)).toBeLessThanOrEqual(meshDistance(f32(probes[0] as Vec3), mesh) + F32_SLACK + 1e-9);
    });
  });

  it("a moving mesh: the field follows the pose on the same frame, and sdfPrevAt reads last frame's", async () => {
    // The box slides +x by 1/32 a frame (a processor kernel over the mesh, so its triangles ride).
    const mover = `// timeline-anchored: the frame number is the pose under test.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = p.position + vec3f(f32(ctx.frameIndex) / 32.0, 0.0, 0.0);
  return q;
}`;
    // Near the +x face on all three frames, so every centre round it is inside the band.
    const probe: Vec3 = [0.49, 0.1, -0.05];
    const near = (offset: number): number => boxSdf(f32(probe), [offset, 0, 0], 0.5);
    await withScene({ ...BOX_SCENE, mover, readers: [readerKernel([probe])] }, async (rig) => {
      rig.render(0);
      // Frame 0: no field was built before it, so last frame's read is this frame's.
      expect(Math.abs(((await rig.read("reader", "d"))[0] as number) - near(0))).toBeLessThanOrEqual(F32_SLACK);
      expect(Math.abs(((await rig.read("reader", "dPrev"))[0] as number) - near(0))).toBeLessThanOrEqual(F32_SLACK);
      rig.render(1);
      const d1 = (await rig.read("reader", "d"))[0] as number;
      const prev1 = (await rig.read("reader", "dPrev"))[0] as number;
      expect(Math.abs(d1 - near(1 / 32))).toBeLessThanOrEqual(F32_SLACK);
      expect(Math.abs(prev1 - near(0))).toBeLessThanOrEqual(F32_SLACK);
      // The two poses differ by a cell, so "the field stayed where it was" cannot pass.
      expect(Math.abs(near(1 / 32) - near(0))).toBeGreaterThan(BOX_CELL / 2);
      rig.render(2);
      expect(Math.abs(((await rig.read("reader", "d"))[0] as number) - near(2 / 32))).toBeLessThanOrEqual(F32_SLACK);
      expect(Math.abs(((await rig.read("reader", "dPrev"))[0] as number) - near(1 / 32))).toBeLessThanOrEqual(F32_SLACK);
    });
  });

  it("sdfSample is vec4f(sdfGrad, sdfAt) bit for bit, and sdfPrevSample the same of last frame's field (T1965b)", async () => {
    /* WHY: the skin read of a strip solver called sdfAt and sdfGrad and their Prev pair, four
       samplings of eight loads each, where two sample everything. A kernel switched to the
       one-read helpers has to collide exactly as it did, so the two must agree to the bit,
       inside, outside, beyond the band, outside the box and between centres. The mesh moves a
       cell a frame, so on frame 1 last frame's field is not this frame's. */
    const mover = `// timeline-anchored: the frame number is the pose under test.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = p.position + vec3f(f32(ctx.frameIndex) / 48.0, 0.0, 0.0);
  return q;
}`;
    // 256 probes of a Halton sequence over a cube wider than the lattice's own box.
    const halton = (index: number, base: number): number => {
      let f = 1;
      let r = 0;
      for (let i = index; i > 0; i = Math.floor(i / base)) {
        f /= base;
        r += f * (i % base);
      }
      return r;
    };
    const probes: Vec3[] = Array.from({ length: 256 }, (_, i) => [halton(i + 1, 2) * 1.6 - 0.8, halton(i + 1, 3) * 1.6 - 0.8, halton(i + 1, 5) * 1.6 - 0.8]);
    const both: Kernel = {
      id: "both",
      capacity: probes.length,
      attributes: [["sg", "vec3f"], ["sw", "f32"], ["g", "vec3f"], ["d", "f32"], ["psg", "vec3f"], ["psw", "f32"], ["pg", "vec3f"], ["pd", "f32"]],
      kernel: `${probesWgsl(probes)}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let x = PROBES[ctx.index];
  q.position = x;
  let s = sdfSample(x);
  q.sg = s.xyz;
  q.sw = s.w;
  q.g = sdfGrad(x);
  q.d = sdfAt(x);
  let ps = sdfPrevSample(x);
  q.psg = ps.xyz;
  q.psw = ps.w;
  q.pg = sdfPrevGrad(x);
  q.pd = sdfPrevAt(x);
  return q;
}`,
    };
    const bits = (values: Float32Array): number[] => Array.from(new Uint32Array(values.buffer, values.byteOffset, values.length));
    await withScene({ mesh: icosphere(0.4, 3), resolution: 48, bandCells: 3, mover, readers: [both] }, async (rig) => {
      for (const frame of [0, 1]) {
        rig.render(frame);
        const read = async (name: string): Promise<number[]> => bits(await rig.read("both", name));
        expect(await read("sw")).toEqual(await read("d"));
        expect(await read("sg")).toEqual(await read("g"));
        expect(await read("psw")).toEqual(await read("pd"));
        expect(await read("psg")).toEqual(await read("pg"));
        // Not a comparison of two empty buffers: inside, outside and a turning gradient.
        const d = await rig.read("both", "d");
        expect(Array.from(d).some((value) => value < 0)).toBe(true);
        expect(Array.from(d).some((value) => value > 0)).toBe(true);
        if (frame === 1) {
          // Last frame's field is not this frame's: the Prev reads were compared on a moved field
          // (where the probes are within the band; beyond it both read the same ±band).
          const pd = await rig.read("both", "pd");
          expect(Array.from(pd).some((value, i) => value !== d[i])).toBe(true);
        }
      }
    });
  });

  it("two builds of one pose are equal word for word: the atomics cannot see thread order", async () => {
    await withScene({ mesh: icosphere(0.4, 4), resolution: 48, bandCells: 3, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const first = (await rig.lattice()).words;
      rig.render(1);
      const second = (await rig.lattice()).words;
      expect(second.length).toBe(first.length);
      let differing = 0;
      for (let i = 0; i < first.length; i++) if (first[i] !== second[i]) differing += 1;
      expect(differing).toBe(0);
      // Not two empty buffers: the build wrote a field with an inside.
      expect(Array.from(first.subarray(MESH_SDF_HEADER_WORDS)).some((word) => (word & 0x80000000) !== 0)).toBe(true);
    });
  });
});

/**
 * T1963b — FILL INTERIOR: inside, beyond the band, the way out through the band.
 *
 * WHY: deeper inside than the band the field read −Band and no gradient, so a point there was
 * not pushed at all (the pom-pom suit and marshmallow have vertices up to 50 mm inside, every
 * look fell back to capsules there). The cases assert what a kernel reads: the depth, never
 * shallower than the truth, and a gradient that takes a point out to the surface.
 *
 * THE BOUND, derived (the shader's doc): the fill is min over the band's inside cells s of
 * |c − s| + d(s). Never less than the distance to the mesh (triangle inequality); and the
 * band cells round the inward normal of c's nearest surface point offer at most the distance
 * plus √3 cells, so the best is within √3·h of it. On a box's face a band cell lies on that
 * normal, and the fill is exact.
 */
describe("Mesh SDF: Fill Interior (T1963b)", () => {
  it("every cell of a box inside and beyond the band reads its exact distance; the band and the outside read as without the fill", async () => {
    await withScene({ ...BOX_SCENE, fillInterior: true, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      const n = 40;
      let deep = 0;
      const wrong: string[] = [];
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const centre: Vec3 = [-39 / 64 + x / 32, -39 / 64 + y / 32, -39 / 64 + z / 32];
            const exact = boxSdf(centre, [0, 0, 0], 0.5);
            const got = lattice.cells[(z * n + y) * n + x] as number;
            let ok: boolean;
            if (exact <= -BOX_BAND) {
              // Inside beyond the band: the exact depth, through the band cell on the face's normal.
              ok = Math.abs(got - exact) <= F32_SLACK;
              deep += 1;
            } else if (exact >= BOX_BAND) {
              ok = got === Math.fround(BOX_BAND);
            } else {
              ok = Math.sign(got) === Math.sign(exact) && Math.abs(got - exact) <= F32_SLACK;
            }
            if (!ok && wrong.length < 8) wrong.push(`(${x},${y},${z}) ${got} vs ${exact}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      // The 26³ centres deeper than 3/32 (centres at odd 64ths from 7/64 in): the fill wrote them all.
      expect(deep).toBe(26 ** 3);
    });
  });

  it("deep inside a box, sdfSample is the depth and the nearest face's normal, and a point moved by −gradient × distance lands on the face", async () => {
    // Each probe's eight centres all have the same nearest face, and the probes are 0.14 to
    // 0.35 deep, beyond the band (3/32): with the fill off they read −Band and no gradient.
    const probes: Vec3[] = [
      [0.1, -0.05, 0.3],
      [-0.25, 0.05, -0.02],
      [0.0, 0.33, 0.1],
      [0.05, 0.02, -0.15],
    ];
    const faces: Vec3[] = [[0, 0, 1], [-1, 0, 0], [0, 1, 0], [0, 0, -1]];
    const pusher: Kernel = {
      id: "pusher",
      capacity: probes.length,
      attributes: [["d", "f32"], ["g", "vec3f"], ["after", "f32"]],
      kernel: `${probesWgsl(probes)}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  var x = PROBES[ctx.index];
  let s = sdfSample(x);
  q.d = s.w;
  q.g = s.xyz;
  x = x - s.xyz * s.w;
  q.position = x;
  q.after = sdfAt(x);
  return q;
}`,
    };
    await withScene({ ...BOX_SCENE, fillInterior: true, readers: [pusher] }, async (rig) => {
      rig.render(0);
      const d = await rig.read("pusher", "d");
      const g = await rig.read("pusher", "g");
      const pushed = await rig.read("pusher", "position");
      const after = await rig.read("pusher", "after");
      probes.forEach((probe, i) => {
        const p = f32(probe);
        const depth = boxSdf(p, [0, 0, 0], 0.5);
        expect(depth).toBeLessThan(-BOX_BAND);
        expect(Math.abs((d[i] as number) - depth)).toBeLessThanOrEqual(F32_SLACK);
        expect(vec3At(g, i).map((c) => c + 0)).toEqual(faces[i]);
        // On the face, and the field there says so.
        expect(Math.abs(boxSdf(vec3At(pushed, i), [0, 0, 0], 0.5))).toBeLessThanOrEqual(F32_SLACK);
        expect(Math.abs(after[i] as number)).toBeLessThanOrEqual(F32_SLACK);
      });
    });
  });

  it("a sphere: every cell inside beyond the band is never shallower than the mesh and within √3 cells of it; deep probes point out and push onto the surface", async () => {
    const radius = 0.4;
    const sphere = icosphere(radius, 4);
    let sagitta = 0;
    const indices = sphere.indices ?? [];
    for (let t = 0; t < indices.length; t += 3) {
      const at = (k: number): Vec3 => [sphere.positions[k * 3] as number, sphere.positions[k * 3 + 1] as number, sphere.positions[k * 3 + 2] as number];
      sagitta = Math.max(sagitta, radius - triangleDistance([0, 0, 0], at(indices[t] as number), at(indices[t + 1] as number), at(indices[t + 2] as number)));
    }
    const probes: Vec3[] = [];
    for (let k = 0; k < 12; k++) {
      const y = 1 - (2 * (k + 0.5)) / 12;
      const ring = Math.sqrt(1 - y * y);
      const phi = k * Math.PI * (3 - Math.sqrt(5));
      for (const r of [0.12, 0.2, 0.26]) probes.push([Math.cos(phi) * ring * r, y * r, Math.sin(phi) * ring * r]);
    }
    const pusher: Kernel = {
      id: "pusher",
      capacity: probes.length,
      attributes: [["d", "f32"], ["g", "vec3f"]],
      kernel: `${probesWgsl(probes)}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let x = PROBES[ctx.index];
  let s = sdfSample(x);
  q.d = s.w;
  q.g = s.xyz;
  q.position = x - s.xyz * s.w;
  return q;
}`,
    };
    await withScene({ mesh: sphere, resolution: 48, bandCells: 3, fillInterior: true, readers: [pusher] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      const h = lattice.cell;
      const n = 48;
      const [ox, oy, oz] = lattice.origin;
      let deep = 0;
      let sampled = 0;
      let worst = 0;
      const wrong: string[] = [];
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const centre: Vec3 = [ox + x * h, oy + y * h, oz + z * h];
            const r = len(centre);
            // Inside the polyhedron beyond the band (its faces lie between radius − sagitta and radius).
            if (radius - sagitta - r <= lattice.band) continue;
            const got = lattice.cells[(z * n + y) * n + x] as number;
            deep += 1;
            worst = Math.max(worst, -got - (radius - r));
            const ok = got < 0 && -got >= radius - r - sagitta - F32_SLACK && -got <= radius - r + Math.sqrt(3) * h + F32_SLACK;
            if (!ok && wrong.length < 8) wrong.push(`(${x},${y},${z}) ${got} at depth ${radius - r}`);
            if ((x * 7 + y * 13 + z * 29) % 37 === 0) {
              // Never shallower than the mesh itself, against the exact distance to its 5,120 triangles.
              const exact = meshDistance(centre, sphere);
              if (-got < exact - F32_SLACK && wrong.length < 8) wrong.push(`(${x},${y},${z}) ${got} shallower than the mesh, ${exact}`);
              sampled += 1;
            }
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(deep).toBeGreaterThan(10_000);
      expect(sampled).toBeGreaterThan(200);
      // What jump flooding reached, for the record: a share of the √3·h it may take.
      expect(worst / h).toBeLessThan(Math.sqrt(3));

      const d = await rig.read("pusher", "d");
      const g = await rig.read("pusher", "g");
      const pushed = await rig.read("pusher", "position");
      probes.forEach((probe, i) => {
        const p = f32(probe);
        const r = len(p);
        const depth = radius - r;
        const reading = -(d[i] as number);
        // The interpolant of corner values within [depth − sagitta, depth + √3 h], over a cell
        // whose |c| bends by at most h² / (4 (r − h)) (the bound the band's test uses).
        const bend = (h * h) / (4 * (r - h));
        expect(reading).toBeGreaterThanOrEqual(depth - sagitta - bend - F32_SLACK);
        expect(reading).toBeLessThanOrEqual(depth + Math.sqrt(3) * h + F32_SLACK);
        // Out of the body.
        const along = dot(vec3At(g, i), [p[0] / r, p[1] / r, p[2] / r]);
        expect(along).toBeGreaterThan(0);
        // Moved by the reading along g, the point is at radius between r + reading·along (its
        // component along p) and r + reading, so off the surface by at most these.
        const off = len(vec3At(pushed, i)) - radius;
        expect(off).toBeLessThanOrEqual(reading - depth + F32_SLACK);
        expect(off).toBeGreaterThanOrEqual(reading * along - depth - F32_SLACK);
      });
    });
  });

  it("two builds of one pose with the fill are equal word for word: the jumps read one buffer and write the other", async () => {
    await withScene({ mesh: icosphere(0.4, 4), resolution: 48, bandCells: 3, fillInterior: true, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const first = (await rig.lattice()).words;
      rig.render(1);
      const second = (await rig.lattice()).words;
      let differing = 0;
      for (let i = 0; i < first.length; i++) if (first[i] !== second[i]) differing += 1;
      expect(differing).toBe(0);
      // The fill wrote the inside: a cell deeper than the band (the centre of the sphere).
      const cells = new Float32Array(first.buffer).subarray(MESH_SDF_HEADER_WORDS);
      const band = new Float32Array(first.buffer)[MESH_SDF_WORD.band] as number;
      expect(Array.from(cells).some((value) => value < -band)).toBe(true);
    });
  });
});

/**
 * T1966b — BUILD ONCE: a field of a mesh that holds still (a canon or rest pose), built on the
 * first frame and then costing no pass at all, until it is told to rebuild.
 *
 * WHY: a seats kernel reads the rest-pose field to reject roots in creases; rebuilding it every
 * frame would cost the whole build (about 0.6 ms on the body) for a field that never changes.
 * And a field that is NOT rebuilt when it should be is a silent wrong collider, so each trigger
 * is asserted by what the kernel reads, not by the pass count alone: the mesh moves under a
 * field that stands, and the field follows only when told.
 */
describe("Mesh SDF: Build Once (T1966b)", () => {
  // The box slides +x by 1/32 a frame; a probe near its +x face reads which pose the field holds
  // (outside it by 0.05 at rest, inside by 0.044 after three frames: within the band throughout,
  // and the eight centres round it nearest that face).
  const mover = `// timeline-anchored: the frame number is the pose under test.
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = p.position + vec3f(f32(ctx.frameIndex) / 32.0, 0.0, 0.0);
  return q;
}`;
  const probe: Vec3 = [0.55, 0.1, -0.05];
  const near = (offset: number): number => boxSdf(f32(probe), [offset, 0, 0], 0.5);

  it("builds on the first frame, then encodes none of its passes and reads the same field while the mesh moves; a new Generation rebuilds on that frame", async () => {
    await withScene({ ...BOX_SCENE, build: "once", mover, readers: [readerKernel([probe])] }, async (rig) => {
      expect(rig.fieldPasses).toEqual(["sdf:frame", "sdf:clear", "sdf:splat", "sdf:sign"]);
      const d = async (): Promise<number> => (await rig.read("reader", "d"))[0] as number;
      rig.render(0);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      expect(Math.abs((await d()) - near(0))).toBeLessThanOrEqual(F32_SLACK);
      const built = (await rig.lattice()).words;
      for (const frame of [1, 2]) {
        rig.render(frame);
        // Not one of the field's passes, and the field the reader sees is the first frame's,
        // though the mesh under it has moved a cell a frame.
        expect(rig.encodedField()).toEqual([]);
        expect(Math.abs((await d()) - near(0))).toBeLessThanOrEqual(F32_SLACK);
        expect(Math.abs(near(frame / 32) - near(0))).toBeGreaterThan(BOX_CELL / 2);
        expect(Array.from((await rig.lattice()).words)).toEqual(Array.from(built));
        // Last frame's field is this one.
        expect((await rig.read("reader", "dPrev"))[0]).toBe(await d());
      }
      rig.setGeneration(1);
      rig.render(3);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      expect(Math.abs((await d()) - near(3 / 32))).toBeLessThanOrEqual(F32_SLACK);
      rig.render(4);
      expect(rig.encodedField()).toEqual([]);
      expect(Math.abs((await d()) - near(3 / 32))).toBeLessThanOrEqual(F32_SLACK);
      // A seek back to frame 3: every buffer cleared, the field's with them, and built again, not
      // read as zeros. (A clear also re-feeds the file's buffers, T1353b, and the splat binds the
      // file's triangles, so the upload rule rebuilds it too; the clear's own rule is the second
      // line, which no mesh can reach alone.)
      rig.clearBuffers();
      rig.render(3);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      expect(Math.abs((await d()) - near(3 / 32))).toBeLessThanOrEqual(F32_SLACK);
    });
  });

  it("rebuilds on the frame the mesh's own buffer is written from its file, and after a seek's clear; Fill Interior's passes build with it", async () => {
    // From frame 2 the file's source hands over the box moved 1/32 along x (same counts).
    await withScene(
      { ...BOX_SCENE, build: "once", fillInterior: true, remesh: { at: 2, mesh: boxPrimitive([1 / 32, 0, 0], 0.5) }, readers: [readerKernel([probe, [0, 0, 0]])] },
      async (rig) => {
        expect(rig.fieldPasses).toEqual(["sdf:frame", "sdf:clear", "sdf:splat", "sdf:sign", "sdf:fill:16", "sdf:fill:8", "sdf:fill:4", "sdf:fill:2", "sdf:fill:1", "sdf:resolve"]);
        const d = async (i = 0): Promise<number> => (await rig.read("reader", "d"))[i] as number;
        rig.render(0);
        expect(rig.encodedField()).toEqual(rig.fieldPasses);
        expect(Math.abs((await d()) - near(0))).toBeLessThanOrEqual(F32_SLACK);
        // The centre, beyond the band, filled with the rest: its eight cells each lie 31/64 from
        // their nearest face (the centre itself is on the ridge between all six).
        expect(Math.abs((await d(1)) + 31 / 64)).toBeLessThanOrEqual(F32_SLACK);
        rig.render(1);
        expect(rig.encodedField()).toEqual([]);
        rig.render(2);
        expect(rig.encodedField()).toEqual(rig.fieldPasses);
        expect(Math.abs((await d()) - near(1 / 32))).toBeLessThanOrEqual(F32_SLACK);
        rig.render(3);
        expect(rig.encodedField()).toEqual([]);
        // A seek zeroes every buffer, the field's with them: it is built again, not read as zeros.
        rig.clearBuffers();
        rig.render(4);
        expect(rig.encodedField()).toEqual(rig.fieldPasses);
        expect(Math.abs((await d()) - near(1 / 32))).toBeLessThanOrEqual(F32_SLACK);
        expect((await rig.lattice()).built).toBe(1);
      },
    );
  });

  /*
   * T2035b: a build nothing reads is not run, and what it missed is OWED. The reads come last
   * in each case on purpose: a readback is itself a reader, and would keep the field live.
   */
  it("a field nothing reads this frame is not built (its reader's only draw is skipped); it builds on the frame it is first read, from the mesh as it is then", async () => {
    await withScene({ ...BOX_SCENE, build: "once", mover, readers: [readerKernel([probe])] }, async (rig) => {
      rig.drawSeen(false);
      for (const frame of [0, 1]) {
        rig.render(frame);
        expect(rig.encodedField()).toEqual([]);
      }
      rig.drawSeen(true);
      rig.render(2);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      rig.render(3);
      // Built once, on frame 2, and standing: not zeros (never built), not frame 0's pose.
      expect(rig.encodedField()).toEqual([]);
      expect(Math.abs(((await rig.read("reader", "d"))[0] as number) - near(2 / 32))).toBeLessThanOrEqual(F32_SLACK);
      expect(Math.abs(near(2 / 32) - near(0))).toBeGreaterThan(BOX_CELL / 2);
    });
  });

  it("a Generation that changes while the field is held rebuilds it on the frame it is read again, not before and not never", async () => {
    await withScene({ ...BOX_SCENE, build: "once", mover, readers: [readerKernel([probe])] }, async (rig) => {
      rig.render(0);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      rig.drawSeen(false);
      rig.setGeneration(1);
      for (const frame of [1, 2]) {
        rig.render(frame);
        expect(rig.encodedField()).toEqual([]);
      }
      rig.drawSeen(true);
      rig.render(3);
      expect(rig.encodedField()).toEqual(rig.fieldPasses);
      rig.render(4);
      expect(rig.encodedField()).toEqual([]);
      expect(Math.abs(((await rig.read("reader", "d"))[0] as number) - near(3 / 32))).toBeLessThanOrEqual(F32_SLACK);
    });
  });

  it("Every Frame, the default, still encodes the whole build every frame", async () => {
    await withScene({ ...BOX_SCENE, mover, readers: [readerKernel([probe])] }, async (rig) => {
      for (const frame of [0, 1, 2]) {
        rig.render(frame);
        expect(rig.encodedField()).toEqual(rig.fieldPasses);
        expect(Math.abs(((await rig.read("reader", "d"))[0] as number) - near(frame / 32))).toBeLessThanOrEqual(F32_SLACK);
      }
    });
  });
});

/**
 * T2006b — PARTS: which part's surface is nearest a cell, and how far the nearest surface of any
 * OTHER part is.
 *
 * WHY: a strand of the pom-pom's chest collides with the skin field and so lies flat on a forearm
 * crossed over it, inside the forearm's coat: the whole body's field says how far the nearest skin
 * is, never whose, and between two facing parts it reads a ridge with no way out. The cases assert
 * what a kernel reads off two facing boxes, a forearm over a chest: from a point between them, the
 * distance and the way out of the OTHER box, which the body's field cannot give.
 *
 * THE SCENE is exact. Two boxes x ∈ [−1/2, −1/16] (part 0) and [1/16, 1/2] (part 1), y and z in
 * [−1/4, 1/4], at Resolution 40 and Band Cells 3: the cube is the BOX_SCENE's, a cell of 1/32,
 * centres at odd 64ths, no centre on a face; the gap is 1/8, so the two cell layers next to the
 * mid-plane (x = ±1/64) are within the band (3/32) of both boxes.
 */
const PART_A = { lo: [-0.5, -0.25, -0.25] as Vec3, hi: [-1 / 16, 0.25, 0.25] as Vec3 };
const PART_B = { lo: [1 / 16, -0.25, -0.25] as Vec3, hi: [0.5, 0.25, 0.25] as Vec3 };

/** An axis-aligned cuboid from lo to hi, outward and counter-clockwise, as `boxPrimitive`. */
function cuboidPrimitive(lo: Vec3, hi: Vec3): FixturePrimitive {
  const centre: Vec3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const half: Vec3 = [(hi[0] - lo[0]) / 2, (hi[1] - lo[1]) / 2, (hi[2] - lo[2]) / 2];
  const unit = boxPrimitive([0, 0, 0], 1);
  return { ...unit, positions: unit.positions.map((value, i) => (centre[i % 3] as number) + value * (half[i % 3] as number)) };
}

/** The signed distance to an axis-aligned cuboid. */
function cuboidSdf(p: Vec3, lo: Vec3, hi: Vec3): number {
  const q = [0, 1, 2].map((i) => Math.abs((p[i] as number) - ((lo[i] as number) + (hi[i] as number)) / 2) - ((hi[i] as number) - (lo[i] as number)) / 2) as unknown as Vec3;
  return len([Math.max(q[0], 0), Math.max(q[1], 0), Math.max(q[2], 0)]) + Math.min(Math.max(q[0], q[1], q[2]), 0);
}

const FACING = mergePrimitives([cuboidPrimitive(PART_A.lo, PART_A.hi), cuboidPrimitive(PART_B.lo, PART_B.hi)]);
const FACING_SCENE = { mesh: FACING, resolution: 40, bandCells: 3 } as const;

/** A reader of the part helpers: what a strand of part 0 and one of part 1 read at each probe. */
function partReader(probes: ReadonlyArray<Vec3>): Kernel {
  return {
    id: "parts",
    capacity: probes.length,
    attributes: [["o0", "f32"], ["g0", "vec3f"], ["o1", "f32"], ["g1", "vec3f"], ["part", "f32"], ["d", "f32"], ["g", "vec3f"]],
    kernel: `${probesWgsl(probes)}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let x = PROBES[ctx.index];
  q.position = x;
  let a = sdfOtherSample(x, 0u);
  let b = sdfOtherSample(x, 1u);
  q.o0 = a.w;
  q.g0 = a.xyz;
  q.o1 = b.w;
  q.g1 = b.xyz;
  q.part = f32(sdfPart(x));
  let s = sdfSample(x);
  q.d = s.w;
  q.g = s.xyz;
  return q;
}`,
  };
}

describe("Mesh SDF: parts (T2006b)", () => {
  const n = 40;
  const centreOf = (lattice: { origin: Vec3; cell: number }, x: number, y: number, z: number): Vec3 => [
    lattice.origin[0] + x * lattice.cell,
    lattice.origin[1] + y * lattice.cell,
    lattice.origin[2] + z * lattice.cell,
  ];

  it("every cell keeps the part of its nearest surface and the exact distance to the other part's, and its distance word is the field's without parts", async () => {
    const plain = await withScene({ ...FACING_SCENE, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      return (await rig.lattice()).words;
    });
    await withScene({ ...FACING_SCENE, parts: "f32", readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      expect(lattice.cell).toBe(BOX_CELL);
      expect(lattice.origin).toEqual([-39 / 64, -39 / 64, -39 / 64]);
      // The distance words are the field's without parts, word for word.
      expect(Array.from(lattice.words.subarray(0, MESH_SDF_HEADER_WORDS + n ** 3))).toEqual(Array.from(plain.subarray(0, MESH_SDF_HEADER_WORDS + n ** 3)));
      const partWords = lattice.words.subarray(meshSdfPartWord(n), meshSdfPartWord(n) + n ** 3);
      const other = new Float32Array(lattice.words.buffer, lattice.words.byteOffset + meshSdfOtherWord(n) * 4, n ** 3);
      const wrong: string[] = [];
      let both = 0;
      const counts: [number, number, number] = [0, 0, 0];
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const c = centreOf(lattice, x, y, z);
            const distances = [Math.abs(cuboidSdf(c, PART_A.lo, PART_A.hi)), Math.abs(cuboidSdf(c, PART_B.lo, PART_B.hi))] as const;
            const nearest = distances[0] <= distances[1] ? 0 : 1;
            const near = distances[nearest];
            const far = distances[1 - nearest] as number;
            const index = (z * n + y) * n + x;
            const part = (partWords[index] as number) & 255;
            const got = other[index] as number;
            if (Math.abs(near - BOX_BAND) <= F32_SLACK || Math.abs(far - BOX_BAND) <= F32_SLACK) continue;
            if (near > BOX_BAND) {
              // No surface within the band: no part, and nothing lowered its other distance.
              if (part !== MESH_SDF_NO_PART || got !== Math.fround(BOX_BAND)) wrong.push(`(${x},${y},${z}) part ${part}, other ${got}: none expected`);
              counts[2] += 1;
              continue;
            }
            counts[nearest] += 1;
            const expected = far < BOX_BAND ? far : BOX_BAND;
            if (part !== nearest || Math.abs(got - expected) > F32_SLACK) wrong.push(`(${x},${y},${z}) part ${part} other ${got}, expected ${nearest} and ${expected}`);
            if (far < BOX_BAND) both += 1;
          }
        }
      }
      expect(wrong.slice(0, 8)).toEqual([]);
      // Not vacuous: both parts own cells, and the two layers by the mid-plane (16 × 16 face cells
      // each, plus the edges' rounding) see both boxes within the band.
      expect(counts[0]).toBeGreaterThan(1000);
      expect(counts[1]).toBe(counts[0]);
      expect(both).toBeGreaterThanOrEqual(2 * 16 * 16);
    });
  });

  it("between two facing parts, a point reads the distance and the way out of the OTHER one, where the body's field reads a ridge with no way out", async () => {
    // Two probes in the gap (nearer part 0, nearer part 1), one inside part 1 within the band.
    const probes: Vec3[] = [
      [-0.01, 0.03, -0.05],
      [0.012, -0.1, 0.07],
      [0.08, 0, 0.1],
    ];
    await withScene({ ...FACING_SCENE, parts: "f32", readers: [partReader(probes)] }, async (rig) => {
      rig.render(0);
      const [o0, g0, o1, g1, part, d, g] = await Promise.all(["o0", "g0", "o1", "g1", "part", "d", "g"].map((name) => rig.read("parts", name)));
      const at = (values: Float32Array | undefined, i: number): number => (values as Float32Array)[i] as number;
      for (const i of [0, 1]) {
        const x = Math.fround((probes[i] as Vec3)[0]);
        // A strand of part 0 is 1/16 − x from part 1's face, and the way out of it is −x: exact,
        // because the distance to a face is linear across the eight centres.
        expect(Math.abs(at(o0, i) - (1 / 16 - x))).toBeLessThanOrEqual(F32_SLACK);
        expect(vec3At(g0 as Float32Array, i).map((c) => c + 0)).toEqual([-1, 0, 0]);
        expect(Math.abs(at(o1, i) - (1 / 16 + x))).toBeLessThanOrEqual(F32_SLACK);
        expect(vec3At(g1 as Float32Array, i).map((c) => c + 0)).toEqual([1, 0, 0]);
        // The body's field: the ridge, 3/64 on both layers and no way out across the gap.
        expect(at(d, i)).toBe(3 / 64);
        expect(vec3At(g as Float32Array, i)[0] + 0).toBe(0);
      }
      expect([at(part, 0), at(part, 1), at(part, 2)]).toEqual([0, 1, 1]);
      // Inside part 1 by 0.0175: to a strand of part 0 that is inside another part (negative),
      // with the way out of it; to part 1 its own body is not another part, and part 0 is
      // further than the band.
      expect(Math.abs(at(o0, 2) - (1 / 16 - Math.fround(0.08)))).toBeLessThanOrEqual(F32_SLACK);
      expect(vec3At(g0 as Float32Array, 2).map((c) => c + 0)).toEqual([-1, 0, 0]);
      expect(at(o1, 2)).toBe(BOX_BAND);
      expect(vec3At(g1 as Float32Array, 2).map((c) => c + 0)).toEqual([0, 0, 0]);
    });
  });

  it("with Fill Interior a cell deep inside takes the part of its way out: a point deep in one part reads the body's depth as inside another, and its own body as no other part", async () => {
    const deep: Vec3 = [-0.3, 0, 0.01];
    await withScene({ ...FACING_SCENE, parts: "f32", fillInterior: true, readers: [partReader([deep])] }, async (rig) => {
      rig.render(0);
      const lattice = await rig.lattice();
      const partWords = lattice.words.subarray(meshSdfPartWord(n), meshSdfPartWord(n) + n ** 3);
      const wrong: string[] = [];
      let deepCells = 0;
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const index = (z * n + y) * n + x;
            if (!((lattice.cells[index] as number) <= -BOX_BAND)) continue;
            deepCells += 1;
            const expected = centreOf(lattice, x, y, z)[0] < 0 ? 0 : 1;
            if (((partWords[index] as number) & 255) !== expected && wrong.length < 8) wrong.push(`(${x},${y},${z})`);
          }
        }
      }
      expect(wrong).toEqual([]);
      expect(deepCells).toBeGreaterThan(1000);
      const read = async (name: string): Promise<Float32Array> => rig.read("parts", name);
      // Part 1 asks: the nearest surface of another part is part 0's, so it reads the body's field bit for bit.
      expect((await read("o1"))[0]).toBe((await read("d"))[0]);
      expect(vec3At(await read("g1"), 0)).toEqual(vec3At(await read("g"), 0));
      expect((await read("d"))[0] as number).toBeLessThan(-BOX_BAND);
      // Part 0 asks from deep in its own body: every other part is further than the band.
      expect((await read("o0"))[0]).toBe(BOX_BAND);
      expect((await read("part"))[0]).toBe(0);
    });
  });

  it("two builds with parts are equal word for word: the part keys and the other-part distances are minima, which cannot see thread order", async () => {
    await withScene({ ...FACING_SCENE, parts: "u32", fillInterior: true, readers: [readerKernel([[0, 0, 0]])] }, async (rig) => {
      rig.render(0);
      const first = (await rig.lattice()).words;
      rig.render(1);
      const second = (await rig.lattice()).words;
      expect(second.length).toBe(first.length);
      let differing = 0;
      for (let i = 0; i < first.length; i++) if (first[i] !== second[i]) differing += 1;
      expect(differing).toBe(0);
      // Not empty: both parts and no part appear, and some other-part distance is below the band.
      const parts = new Set(Array.from(first.subarray(meshSdfPartWord(n), meshSdfPartWord(n) + n ** 3)).map((word) => word & 255));
      expect([...parts].sort((a, b) => a - b)).toEqual([0, 1, MESH_SDF_NO_PART]);
      const other = new Float32Array(first.buffer, first.byteOffset + meshSdfOtherWord(n) * 4, n ** 3);
      expect(Array.from(other).some((value) => value < BOX_BAND)).toBe(true);
    });
  });
});
