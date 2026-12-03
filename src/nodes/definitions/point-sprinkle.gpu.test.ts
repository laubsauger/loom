import { describe, expect, it } from "vitest";

import { scratchResourceId } from "../../compiler/resources.ts";
import type { DecodedMesh } from "../../domain/mesh/glb.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import type { PointAttributeType } from "../../points/attributes.ts";
import { meshLayout, meshSourceIdsFor, packMeshAttributes, packMeshIndices } from "../../points/mesh.ts";
import { sprinkleRand, sprinkleReference, sprinkleTable } from "../../points/sprinkle.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { compileCurveGraph, curveEdge, curveGraph, curveNode, drawnTo, mappedTo } from "./curve-test-support.ts";
import { SPRINKLE_CUMULATIVE_KEY, SPRINKLE_STATE_KEY, sprinkleAttributes } from "./point-sprinkle.ts";
import { SPRINKLE_BIND_TILE } from "../shaders/sprinkle.wgsl.ts";
import { pointStorageId } from "./point-storage.ts";
import { pointRegionSlice } from "./test-support.ts";

/**
 * Sprinkle (T1888b a) on a real device, asserted on READ-BACK POINTS.
 *
 * ## The fixtures are arithmetically exact, on purpose (§V147)
 *
 * Triangle A has twice-area 12, B has 4, and a triangle with no area sits between them in
 * the index list. Every coordinate is 0 or a power of two, so the areas, their running sum
 * and every weight × coordinate product are exact in f32: the device's binding must equal
 * the CPU reference (`points/sprinkle.ts`) to the bit, and a point's position is off the
 * exact blend by at most the two additions that form it (each rounds once at a magnitude
 * of at most 4: 2 × 2⁻²³).
 *
 * The mesh is FED as bytes into Mesh File In's two buffers, the way a loader or a stream
 * feeds them (§V1025). No file is decoded: the node under test reads buffers.
 */

type Vec3 = readonly [number, number, number];

interface TestMesh {
  readonly positions: ReadonlyArray<Vec3>;
  readonly indices: ReadonlyArray<number>;
  /** Per vertex; default 1. Rides in color.r, which Density maps. */
  readonly density?: ReadonlyArray<number>;
}

const A: Vec3[] = [[-2, 0, 0], [4, 0, 0], [0, 2, 0]];
const B: Vec3[] = [[0, 0, 4], [2, 0, 4], [0, 2, 4]];
/** A, a triangle with no area, B: shares 3 to 1. */
const THREE_TO_ONE: TestMesh = { positions: [...A, ...B], indices: [0, 1, 2, 0, 1, 1, 3, 4, 5] };

const vertexCount = (mesh: TestMesh): number => mesh.positions.length;
const triangleCount = (mesh: TestMesh): number => mesh.indices.length / 3;

/** The bytes Mesh File In's two buffers are fed: uv = (vertex, 2 × vertex), part index = vertex. */
function meshBytes(mesh: TestMesh): { points: Uint8Array; indices: Uint8Array } {
  const count = vertexCount(mesh);
  const decoded = {
    vertexCount: count,
    triangleCount: triangleCount(mesh),
    positions: new Float32Array(mesh.positions.flat()),
    normals: new Float32Array(mesh.positions.flatMap(() => [0, 0, 1])),
    uvs: new Float32Array(mesh.positions.flatMap((_, vertex) => [vertex, 2 * vertex])),
    colors: new Float32Array(mesh.positions.flatMap((_, vertex) => [mesh.density?.[vertex] ?? 1, 0, 0, 1])),
    surface: new Float32Array(mesh.positions.flatMap((_, vertex) => [1, 0, 0, vertex])),
    emissive: new Float32Array(count * 3),
    indices: new Uint32Array(mesh.indices),
  } as unknown as DecodedMesh;
  const layout = meshLayout(count);
  if (!layout.ok) throw new Error(layout.errors.join("; "));
  return { points: packMeshAttributes(decoded, layout), indices: packMeshIndices(decoded) };
}

const CARRIED: ReadonlyArray<{ name: string; type: PointAttributeType }> = [
  { name: "uv", type: "vec2f" },
  { name: "surface", type: "vec4f" },
];

interface Bound {
  readonly prim: number[][];
  readonly primuv: number[][];
  readonly position: number[][];
  readonly normal: number[][];
  readonly id: number[];
  readonly seed: number[];
  readonly uv: number[][];
  readonly surface: number[][];
  /** stamp, bound, fresh, last, total bits, binds. */
  readonly state: Uint32Array;
  /** The bind pass's running sum, one f32 per triangle. */
  readonly cumulative: Float32Array;
}

interface Stage {
  /** Compile `mesh` → Sprinkle with these parameters, on the SAME device as before. */
  build(mesh: TestMesh, parameters: Record<string, unknown>): Promise<void>;
  /** Feed (or feed again) the mesh's bytes; nothing is fed until this is called. */
  feed(mesh: TestMesh): void;
  frame(): void;
  read(): Promise<Bound>;
}

async function onStage<T>(body: (stage: Stage) => Promise<T>): Promise<T> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const errors: string[] = [];
  backend.onDiagnostic((entry) => {
    if (entry.severity === "error") errors.push(`${entry.code}: ${entry.message}`);
  });
  let compiled: Awaited<ReturnType<typeof backend.compile>> | undefined;
  let count = 0;
  let frameIndex = 0;
  let fed: { points: Uint8Array; indices: Uint8Array } | undefined;
  let frameId = 0;
  const sources = meshSourceIdsFor("mesh_body");
  try {
    await backend.initialize({});
    backend.registerMediaSource(sources.points, { currentFrame: () => (fed === undefined ? undefined : { frameId, bytes: fed.points }) } as never);
    backend.registerMediaSource(sources.indices, { currentFrame: () => (fed === undefined ? undefined : { frameId, bytes: fed.indices }) } as never);
    return await body({
      build: async (mesh, parameters) => {
        count = Number(parameters["count"] ?? 1024);
        const sink = drawnTo("sprinkle_roots", count);
        const nodes: GraphNode[] = [
          curveNode("mesh_body", "meshFileIn", { vertices: vertexCount(mesh), triangles: triangleCount(mesh) }),
          curveNode("sprinkle_roots", "pointSprinkle", { blend: "uv", corner: "surface", ...parameters }),
          ...sink.nodes,
        ];
        const plan = compileCurveGraph(curveGraph(nodes, [curveEdge(["mesh_body", "out"], ["sprinkle_roots", "points"]), ...sink.edges]));
        const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
        if (refused.length > 0) throw new Error(`the graph did not compile: ${refused.join(" | ")}`);
        compiled = await backend.compile(plan);
      },
      feed: (mesh) => {
        fed = meshBytes(mesh);
        frameId += 1;
      },
      frame: () => {
        if (compiled === undefined) throw new Error("build first");
        backend.render(compiled, {
          frame: frameFromClock({ timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "offline", randomSeed: 7, fps: 60 }),
          pointer: { x: 0, y: 0, buttons: 0 },
          resolution: [16, 16],
        });
        frameIndex += 1;
        if (errors.length > 0) throw new Error(`the device refused the frame: ${errors.join(" | ")}`);
      },
      read: async () => {
        const raw = await backend.readBuffer(pointStorageId("sprinkle_roots"));
        const schema = sprinkleAttributes(CARRIED);
        const rows = (name: string, stride: number, size: number, words = false): number[][] => {
          const region = pointRegionSlice(raw, schema, count, name);
          const data = words ? region.words : region.floats;
          return Array.from({ length: count }, (_, index) => Array.from(data.subarray(index * stride, index * stride + size)));
        };
        return {
          prim: rows("prim", 4, 4, true),
          primuv: rows("primuv", 4, 3),
          position: rows("position", 4, 3),
          normal: rows("normal", 4, 3),
          id: rows("id", 1, 1, true).map((row) => row[0] as number),
          seed: rows("seed", 1, 1).map((row) => row[0] as number),
          uv: rows("uv", 2, 2),
          surface: rows("surface", 4, 4),
          state: new Uint32Array(await backend.readBuffer(scratchResourceId("sprinkle_roots", SPRINKLE_STATE_KEY))),
          cumulative: new Float32Array(await backend.readBuffer(scratchResourceId("sprinkle_roots", SPRINKLE_CUMULATIVE_KEY))),
        };
      },
    });
  } finally {
    backend.dispose();
  }
}

/** One mesh, one frame. */
const sprinkled = (mesh: TestMesh, parameters: Record<string, unknown>): Promise<Bound> =>
  onStage(async (stage) => {
    await stage.build(mesh, parameters);
    stage.feed(mesh);
    stage.frame();
    return stage.read();
  });

const reference = (mesh: TestMesh, seed: number, count: number) =>
  sprinkleReference({ positions: mesh.positions.flat(), indices: mesh.indices, ...(mesh.density === undefined ? {} : { density: mesh.density }) }, seed, count) ?? [];

const onA = (bound: Bound): number => bound.prim.filter((prim) => prim[3] === 0).length;

describe("Sprinkle on Dawn (T1888b)", () => {
  it("every point lies on the triangle it claims, and the claim is the reference's to the bit", async () => {
    const count = 1024;
    const bound = await sprinkled(THREE_TO_ONE, { count, seed: 5 });
    const expected = reference(THREE_TO_ONE, 5, count);
    expect(bound.state[1]).toBe(1);

    for (let index = 0; index < count; index += 1) {
      const prim = bound.prim[index] as number[];
      const w = bound.primuv[index] as number[];
      // The binding: three vertex slots, the triangle's number, and weights that sum to one.
      expect(prim).toEqual([...(expected[index]?.prim ?? []), expected[index]?.triangle]);
      expect(w).toEqual(expected[index]?.primuv);
      expect(prim.slice(0, 3)).toEqual(THREE_TO_ONE.indices.slice(prim[3]! * 3, prim[3]! * 3 + 3));
      expect(w[0]! + w[1]! + w[2]!).toBe(1);
      expect(Math.min(...w)).toBeGreaterThanOrEqual(0);

      // The position IS that blend of the three vertices the mesh was fed (two roundings at ≤ 4).
      const corners = prim.slice(0, 3).map((slot) => THREE_TO_ONE.positions[slot] as Vec3);
      for (let axis = 0; axis < 3; axis += 1) {
        const exact = w[0]! * corners[0]![axis]! + w[1]! * corners[1]![axis]! + w[2]! * corners[2]![axis]!;
        expect(Math.abs(bound.position[index]![axis]! - exact)).toBeLessThanOrEqual(2 * 2 ** -23);
      }
      // B is the plane z = 4: a point bound to it is ON it, exactly (4 × weights summing to 1).
      if (prim[3] === 2) expect(bound.position[index]![2]).toBe(4);
      expect(bound.normal[index]).toEqual([0, 0, 1]);

      // Carried: uv blended by the same weights, surface whole from the heaviest corner.
      const heaviest = w[1]! > w[0]! && w[1]! >= w[2]! ? 1 : w[2]! > w[0]! && w[2]! > w[1]! ? 2 : 0;
      expect(bound.surface[index]).toEqual([1, 0, 0, prim[heaviest]]);
      const u = w[0]! * prim[0]! + w[1]! * prim[1]! + w[2]! * prim[2]!;
      expect(Math.abs(bound.uv[index]![0]! - u)).toBeLessThanOrEqual(2 * 2 ** -22);
      expect(Math.abs(bound.uv[index]![1]! - 2 * u)).toBeLessThanOrEqual(2 * 2 ** -21);

      expect(bound.id[index]).toBe(index);
      expect(bound.seed[index]).toBe(sprinkleRand(5, index));
    }
  });

  /**
   * T2004b: the bind's lanes weigh the triangles side by side, a tile at a time, and one lane
   * adds them up. A mesh of more than two tiles, and not a whole number of tiles or lanes, so
   * every triangle is weighed by a lane of its own stride in a tile of its own: a lane that
   * skipped or doubled one, a tile's sum not carried into the next, or a sum in another order,
   * would read back other bits. The areas are exact (axis-aligned right triangles of dyadic
   * sides whose squares fit an f32, so the length is a perfect square root), and every third
   * one is (1 + 2⁻⁶) × 2⁻¹³: the running sum rounds at it, never at a tie, so its order shows
   * and nothing else can; every 97th has no area.
   */
  it("a mesh of several bind tiles: the running sum is the reference's to the bit", async () => {
    const triangles = 2 * SPRINKLE_BIND_TILE + 37;
    const positions: Vec3[] = [];
    const indices: number[] = [];
    for (let t = 0; t < triangles; t += 1) {
      const tiny = t % 3 === 0;
      const width = tiny ? 1 + 2 ** -6 : 1 + (t % 7) / 8;
      const height = t % 97 === 0 ? 0 : tiny ? 2 ** -13 : 1 + (t % 5) / 32;
      const z = t / 2;
      positions.push([0, 0, z], [width, 0, z], [0, height, z]);
      indices.push(3 * t, 3 * t + 1, 3 * t + 2);
    }
    const strip: TestMesh = { positions, indices };
    const expected = sprinkleTable({ positions: positions.flat(), indices });
    const bound = await sprinkled(strip, { count: 4096, seed: 3 });
    expect(new Uint32Array(bound.cumulative.buffer, bound.cumulative.byteOffset, triangles)).toEqual(new Uint32Array(expected.cumulative.buffer));
    expect(bound.state[3]).toBe(expected.last);
    expect(bound.state[4]).toBe(new Uint32Array(new Float32Array([expected.total]).buffer)[0]);
    const points = reference(strip, 3, 4096);
    expect(bound.prim.map((prim) => prim[3])).toEqual(points.map((point) => point.triangle));
  });

  it("points per triangle follow area: 3 to 1, none on the triangle without area", async () => {
    const count = 4096;
    const bound = await sprinkled(THREE_TO_ONE, { count, seed: 2 });
    const perTriangle = [0, 1, 2].map((triangle) => bound.prim.filter((prim) => prim[3] === triangle).length);
    expect(perTriangle[1]).toBe(0);
    // The device's count is the whole-number sequence's (the reference), which is within 5
    // points of the exact share at every prefix (measured in points/sprinkle.test.ts).
    expect(perTriangle[0]).toBe(reference(THREE_TO_ONE, 2, count).filter((point) => point.triangle === 0).length);
    expect(Math.abs(perTriangle[0]! - 0.75 * count)).toBeLessThan(5);
    expect(perTriangle[0]! + perTriangle[2]!).toBe(count);
  });

  it("the same mesh, seed and count bind the same bytes on a second device, and another seed does not", async () => {
    const first = await sprinkled(THREE_TO_ONE, { count: 512, seed: 9 });
    const second = await sprinkled(THREE_TO_ONE, { count: 512, seed: 9 });
    for (const name of ["prim", "primuv", "position", "seed"] as const) expect(second[name]).toEqual(first[name]);
    const other = await sprinkled(THREE_TO_ONE, { count: 512, seed: 10 });
    expect(other.primuv).not.toEqual(first.primuv);
    expect(other.seed).not.toEqual(first.seed);
  });

  it("the first K points of 2K are the K points of K", async () => {
    const short = await sprinkled(THREE_TO_ONE, { count: 300, seed: 4 });
    const long = await sprinkled(THREE_TO_ONE, { count: 600, seed: 4 });
    for (const name of ["prim", "primuv", "position", "seed", "uv"] as const) expect(long[name].slice(0, 300)).toEqual(short[name]);
  });

  it("Density in Map mode: a triangle whose corners are 0 gets no point, and cutting the map brings them back", async () => {
    const weighted: TestMesh = { ...THREE_TO_ONE, density: [0, 0, 0, 1, 1, 1] };
    const mapped = await sprinkled(weighted, { count: 256, seed: 3, density: mappedTo("color", 1, "x") });
    expect(onA(mapped)).toBe(0);
    expect(mapped.prim.every((prim) => prim[3] === 2)).toBe(true);
    // The same mesh, the same bytes in color.r, the map cut: area alone, 3 to 1 again.
    const constant = await sprinkled(weighted, { count: 256, seed: 3 });
    expect(Math.abs(onA(constant) - 192)).toBeLessThan(5);
    // And a weight that is not zero moves the shares: B three times as dense is half each.
    const even = await sprinkled({ ...THREE_TO_ONE, density: [1, 1, 1, 3, 3, 3] }, { count: 256, seed: 3, density: mappedTo("color", 1, "x") });
    expect(onA(even)).toBe(reference({ ...THREE_TO_ONE, density: [1, 1, 1, 3, 3, 3] }, 3, 256).filter((point) => point.triangle === 0).length);
    expect(Math.abs(onA(even) - 128)).toBeLessThan(5);
  });

  it("the binding is made once: more frames do not make it again, and a mesh that arrives late is bound when it arrives", async () => {
    await onStage(async (stage) => {
      await stage.build(THREE_TO_ONE, { count: 128, seed: 6 });
      // Nothing fed: an unfed index list is all zeros, so there is no area to scatter on.
      stage.frame();
      const waiting = await stage.read();
      expect(waiting.state[1]).toBe(0);
      expect(waiting.primuv.every((w) => w.every((value) => value === 0))).toBe(true);
      expect(waiting.position.every((p) => p.every((value) => value === 0))).toBe(true);

      stage.feed(THREE_TO_ONE);
      stage.frame();
      const bound = await stage.read();
      expect(bound.state[1]).toBe(1);
      expect(bound.prim.map((prim) => prim[3])).toEqual(reference(THREE_TO_ONE, 6, 128).map((point) => point.triangle));
      const bindsWhenBound = bound.state[5];

      // Three more frames, and the SAME topology fed again with every vertex moved (a
      // deforming mesh): the bind does not run, and no point moves. Following is not this node's job.
      stage.frame();
      stage.feed({ ...THREE_TO_ONE, positions: THREE_TO_ONE.positions.map(([x, y, z]) => [x + 8, y, z] as const) });
      stage.frame();
      stage.frame();
      const later = await stage.read();
      expect(later.state[5]).toBe(bindsWhenBound);
      expect(later.state[2]).toBe(0);
      expect(later.position).toEqual(bound.position);
      expect(later.prim).toEqual(bound.prim);
    });
  });

  it("another topology binds again: the points land on the new mesh's triangles", async () => {
    await onStage(async (stage) => {
      await stage.build(THREE_TO_ONE, { count: 128, seed: 6 });
      stage.feed(THREE_TO_ONE);
      stage.frame();
      const before = await stage.read();
      expect(onA(before)).toBeGreaterThan(0);

      // B alone, as triangle 0 of a three-vertex mesh: other sizes, so other buffers.
      const onlyB: TestMesh = { positions: B, indices: [0, 1, 2] };
      await stage.build(onlyB, { count: 128, seed: 6 });
      stage.feed(onlyB);
      stage.frame();
      const after = await stage.read();
      expect(after.state[1]).toBe(1);
      expect(after.prim.every((prim) => prim[3] === 0 && prim[0] === 0 && prim[1] === 1 && prim[2] === 2)).toBe(true);
      expect(after.position.every((p) => p[2] === 4)).toBe(true);
      expect(after.primuv).toEqual(reference(onlyB, 6, 128).map((point) => point.primuv));
    });
  });
});
