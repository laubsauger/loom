import { describe, expect, it } from "vitest";

import type { GraphDocument, ProjectSettings } from "../../../domain/types/graph.ts";
import { encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import { kernelRegionSlice } from "../../../nodes/definitions/test-support.ts";
import { pointStorageId } from "../../../nodes/definitions/point-storage.ts";
import { buildMeshRing } from "../../../points/mesh-ring.ts";
import { prepareMesh } from "../../../points/mesh.ts";
import { decodeComponents, TOLERANCE_CROSS_GPU } from "../../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1930b on a REAL device (§V147): a soft shell's two engine needs, through the compiler, the
 * plan, the loader's feed and the encoder.
 *
 *  1. A Point Kernel over a mesh reads each vertex's ONE-RING (`ringCount`, `ringAt`,
 *     `ringTriangleCount`, `ringTriangle`): the neighbour sets exact, in a fan that closes
 *     outward. The proof that the order is a fan and not merely a set: the kernel sums the
 *     cross products of consecutive neighbours and moves each vertex half a unit along that
 *     sum. Only consecutive neighbours that close a triangle give the outward normal.
 *  2. A Geometry with NORMALS: FROM TRIANGLES draws the moved mesh lit for its new shape. The
 *     file's normals are all +Y, so whatever reads +Y was not recomputed.
 *
 * The mesh is a regular OCTAHEDRON, vertices on the axes, chosen because every number in it
 * is exact in f32: the cross products of its edges are small integers, so the ring-averaged
 * normal of a vertex is its axis exactly, the analytic sphere normal. The only rounding left
 * is WGSL's: `length`/`inverseSqrt` are 2 ULP and a division 2.5 (WGSL §"Floating Point
 * Accuracy"), so a unit vector built from an exact sum is within a handful of ULP of exact.
 * `F32_BOUND` (2^-20, eight ULP at 1.0) is that budget with room, not a tolerance band. The
 * drawn normals are compared at TOLERANCE_CROSS_GPU, the house's one quantum of an 8-bit
 * target, against the barycentric blend of the analytic vertex normals at each pixel centre.
 */

const F32_BOUND = 2 ** -20;
const SIZE = 32;
/** The lens: orthographic from +Z, 4 units high over 32 pixels, so one unit is 8 pixels. */
const PIXELS_PER_UNIT = SIZE / 4;
const INFLATE = 0.5;
const RADIUS = 1 + INFLATE;

const settings: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 1,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

/** +X, −X, +Y, −Y, +Z, −Z: vertex i's antipode is i ^ 1. */
const AXES: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/** One triangle an octant, wound counter-clockwise seen from outside (checked, not assumed). */
function octahedronIndices(): number[] {
  const indices: number[] = [];
  for (const x of [0, 1]) {
    for (const y of [2, 3]) {
      for (const z of [4, 5]) {
        const [a, b, c] = [AXES[x]!, AXES[y]!, AXES[z]!];
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const n = [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
        indices.push(...(n[0]! * (a[0] + b[0] + c[0]) + n[1]! * (a[1] + b[1] + c[1]) + n[2]! * (a[2] + b[2] + c[2]) > 0 ? [x, y, z] : [x, z, y]));
      }
    }
  }
  return indices;
}

const INDICES = octahedronIndices();
/**
 * The file's normals, deliberately STALE: one direction for every vertex, tilted toward the
 * lens so the viewer-facing rule below never turns it (it reads the same on every pixel).
 */
const STALE_NORMAL = [0, 0.6, 0.8] as const;
const GLB = encodeFixtureGlb({
  materials: [{ name: "white", baseColor: [1, 1, 1, 1], roughness: 0.6, metallic: 0 }],
  nodes: [{ name: "octahedron", mesh: [{ positions: AXES.flat(), normals: AXES.flatMap(() => [...STALE_NORMAL]), indices: INDICES, material: 0 }] }],
});
/** Where the lens is: the surface shader faces a normal toward this point (B227's `faceViewer`). */
const EYE = [0, 0, 5] as const;

const KERNEL_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "nbrs", type: "vec4f", default: [0, 0, 0, 0] },
  { name: "info", type: "vec4f", default: [0, 0, 0, 0] },
  { name: "corner", type: "vec4f", default: [0, 0, 0, 0] },
]);

/** Writes what the ring says, then inflates along the fan's summed cross products. */
const INFLATE_KERNEL = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let v = ctx.index;
  let n = ringCount(v);
  q.nbrs = vec4f(f32(ringAt(v, 0u)), f32(ringAt(v, 1u)), f32(ringAt(v, 2u)), f32(ringAt(v, 3u)));
  q.info = vec4f(f32(n), f32(ringTriangleCount(v)), f32(ringAt(v, 9u)), 0.0);
  let t = ringTriangle(v, 1u);
  q.corner = vec4f(f32(t.x), f32(t.y), f32(t.z), 0.0);
  var sum = vec3f(0.0);
  for (var k = 0u; k < n; k = k + 1u) {
    let a = pointAt(ringAt(v, k)).position - p.position;
    let b = pointAt(ringAt(v, (k + 1u) % n)).position - p.position;
    sum = sum + cross(a, b);
  }
  q.position = p.position + sum * (${INFLATE.toFixed(1)} / length(sum));
  return q;
}`;

type Parameters = Record<string, unknown>;
const node = (id: string, type: string, parameters: Parameters, label: string) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label });
const edge = (id: string, from: string, to: string, port: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });

function scene(normals: "attribute" | "triangles"): GraphDocument {
  const facts = prepareMesh(GLB, "")?.facts;
  if (facts === undefined) throw new Error("the octahedron fixture is empty");
  const nodes = [
    node("mesh", "meshFileIn", { file: "media/octahedron.glb", vertices: facts.vertices, triangles: facts.triangles, parts: facts.parts }, "mesh_shell"),
    node("kern", "pointKernel", { capacity: AXES.length, attributes: KERNEL_ATTRIBUTES, kernel: INFLATE_KERNEL }, "kernel_shell"),
    node("mat", "materialPbr", {}, "material_shell"),
    node("geo", "geometry", { mode: "surface", material: "material_shell", normals }, "geometry_shell"),
    node("cam", "camera", { eye: [...EYE], lookAt: [0, 0, 0], ortho: true, orthoHeight: SIZE / PIXELS_PER_UNIT, near: 0.1, far: 100 }, "camera_lens"),
    node("shot", "render", { shading: "loom", scenes: "geometry_shell", camera: "camera_lens", lights: "", background: [0, 0, 0, 1], normalOutput: true }, "render_shot"),
    node("out", "output", {}, "output_main"),
  ];
  const edges = [edge("e1", "mesh", "kern", "in"), edge("e2", "kern", "geo", "points"), edge("e3", "shot", "out", "input")];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}

const KERNEL_NODE = { type: "pointKernel", parameters: { capacity: AXES.length, attributes: KERNEL_ATTRIBUTES } };
const NORMALS_BUFFER = "scratch:geo:meshNormals";
const RING_BUFFER = "scratch:kern:meshRing";

async function render(normals: "attribute" | "triangles") {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: scene(normals),
    settings,
    frames: 1,
    fps: 60,
    outputNodeId: "shot",
    outputPortId: "normal",
    sinks: [{ nodeId: "shot", portId: "normal" }],
    meshes: { mesh: GLB },
    probeBuffers: [pointStorageId("kern"), RING_BUFFER, ...(normals === "triangles" ? [NORMALS_BUFFER] : [])],
  });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const frame = result.frames[0]!;
  const buffers = result.buffers ?? {};
  return {
    /** The Normal output as numbers in the target's own units, four a pixel. */
    pixels: decodeComponents(frame.bytes, frame.format),
    kernel: (attribute: string): number[][] => {
      const floats = kernelRegionSlice(KERNEL_NODE, buffers[pointStorageId("kern")]!, attribute).floats;
      return AXES.map((_axis, vertex) => Array.from(floats.subarray(vertex * 4, vertex * 4 + 4)));
    },
    buffer: (id: string): ArrayBuffer => {
      const bytes = buffers[id];
      if (bytes === undefined) throw new Error(`no probe of ${id}`);
      return bytes;
    },
  };
}

/** True when (a, b, c) is a triangle of the octahedron in its own winding. */
function wound(a: number, b: number, c: number): boolean {
  for (let t = 0; t < INDICES.length; t += 3) {
    const [x, y, z] = INDICES.slice(t, t + 3) as [number, number, number];
    if ((x === a && y === b && z === c) || (y === a && z === b && x === c) || (z === a && x === b && y === c)) return true;
  }
  return false;
}

function expectNear(got: ReadonlyArray<number>, want: ReadonlyArray<number>, bound: number, what: string): void {
  const off = want.map((value, index) => Math.abs((got[index] ?? Number.NaN) - value));
  expect(Math.max(...off) <= bound, `${what}: got ${got.join(", ")}, want ${want.join(", ")}`).toBe(true);
}

/** World x, y at a pixel's centre (row 0 at the top). */
const centre = (column: number, row: number): [number, number] => [(column + 0.5 - SIZE / 2) / PIXELS_PER_UNIT, (SIZE / 2 - (row + 0.5)) / PIXELS_PER_UNIT];

/**
 * The smooth normal a pixel centre should show on the near half of the inflated octahedron:
 * on the face (sx, sy, +) the barycentric weights are |x|/R, |y|/R and the rest, blending the
 * vertex normals (sx, 0, 0), (0, sy, 0) and (0, 0, 1); normalised, as the surface shader does.
 * Then the shader's own rule for a mesh (B227, `faceViewer`): a normal pointing away from the
 * line to the EYE POINT is turned round. Under this orthographic lens that line is not the
 * view direction, so near the top and bottom corners a smooth normal leaning out of the
 * picture is drawn turned. That is the stock rule, not this feature; the oracle applies it,
 * and leaves out the pixels where the two directions are too near square to call.
 * Undefined for such a pixel.
 */
function expectedNormal(x: number, y: number): [number, number, number] | undefined {
  const blend = [x / RADIUS, y / RADIUS, 1 - (Math.abs(x) + Math.abs(y)) / RADIUS];
  const length = Math.hypot(blend[0]!, blend[1]!, blend[2]!);
  const n = [blend[0]! / length, blend[1]! / length, blend[2]! / length] as const;
  const z = RADIUS - Math.abs(x) - Math.abs(y);
  const toEye = [EYE[0] - x, EYE[1] - y, EYE[2] - z];
  const facing = (n[0] * toEye[0]! + n[1] * toEye[1]! + n[2] * toEye[2]!) / Math.hypot(toEye[0]!, toEye[1]!, toEye[2]!);
  if (Math.abs(facing) < 1e-3) return undefined;
  return facing >= 0 ? [n[0], n[1], n[2]] : [-n[0], -n[1], -n[2]];
}

describe("a mesh's one-ring and the normals of a mesh a kernel moved, on Dawn (T1930b)", () => {
  it("decodes the fixture as written, so vertex i is axis i and the triangles are the octants", () => {
    const prepared = prepareMesh(GLB, "");
    expect(Array.from(prepared!.mesh.positions)).toEqual(AXES.flat());
    expect(Array.from(prepared!.mesh.indices)).toEqual(INDICES);
  });

  it("reads every vertex's ring in a closing outward fan, inflates along it, and draws it lit by the recomputed normals", async () => {
    const shot = await render("triangles");

    // The feed delivered the loader's table to the kernel's own copy, word for word.
    expect(Array.from(new Uint32Array(shot.buffer(RING_BUFFER)))).toEqual(Array.from(buildMeshRing(INDICES, AXES.length)));

    const nbrs = shot.kernel("nbrs");
    const info = shot.kernel("info");
    const corner = shot.kernel("corner");
    for (let v = 0; v < AXES.length; v += 1) {
      const ring = nbrs[v]!;
      // Every vertex but itself and its antipode, each once: exact integers.
      expect([...ring].sort((a, b) => a - b), `vertex ${v}`).toEqual([0, 1, 2, 3, 4, 5].filter((other) => other !== v && other !== (v ^ 1)));
      // Four neighbours, four triangles (closed), and a k past the last reads the last.
      expect(info[v]!.slice(0, 3)).toEqual([4, 4, ring[3]]);
      // A fan: each neighbour and the next close a triangle with v, wound as the file winds it.
      for (let k = 0; k < 4; k += 1) expect(wound(v, ring[k]!, ring[(k + 1) % 4]!), `vertex ${v}, fan ${k}`).toBe(true);
      // ringTriangle(v, 1): v, then that triangle's other corners in winding order.
      expect(corner[v]!.slice(0, 3)).toEqual([v, ring[1], ring[2]]);
    }

    // The fan's summed cross products are the axis: each vertex moved half a unit out along it.
    const positions = shot.kernel("position");
    AXES.forEach((axis, v) => expectNear(positions[v]!.slice(0, 3), axis.map((value) => value * RADIUS), F32_BOUND, `position ${v}`));

    // The Geometry's normals of the MOVED mesh: the analytic sphere normal at every vertex.
    const normals = new Float32Array(shot.buffer(NORMALS_BUFFER));
    AXES.forEach((axis, v) => expectNear(Array.from(normals.subarray(v * 4, v * 4 + 3)), axis, F32_BOUND, `normal ${v}`));

    // Drawn: inside the inflated diamond every pixel shows the smooth normal; outside, the clear.
    const at = (column: number, row: number): number[] => Array.from(shot.pixels.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
    const clear = at(0, 0);
    const margin = 1 / PIXELS_PER_UNIT;
    /* The diamond is the INFLATED one, half-width 12 pixels where the file's is 8: the ring of
       pixels between the two is checked like the rest, so the triangles the kernel passed
       through were drawn at the positions it wrote. */
    let beyondTheFile = 0;
    for (let row = 0; row < SIZE; row += 1) {
      for (let column = 0; column < SIZE; column += 1) {
        const [x, y] = centre(column, row);
        const reach = Math.abs(x) + Math.abs(y);
        if (reach < RADIUS - margin) {
          const expected = expectedNormal(x, y);
          if (expected === undefined) continue;
          if (reach > 1 + margin) beyondTheFile += 1;
          expectNear(at(column, row), expected.map((value) => 0.5 + 0.5 * value), TOLERANCE_CROSS_GPU, `pixel ${column},${row}`);
        } else if (reach > RADIUS + margin) {
          expect(at(column, row), `pixel ${column},${row}`).toEqual(clear);
        }
      }
    }
    expect(beyondTheFile).toBeGreaterThan(0);
  }, 120_000);

  it("Point Attribute draws the file's normals: the stale one everywhere the mesh is", async () => {
    const shot = await render("attribute");
    const at = (column: number, row: number): number[] => Array.from(shot.pixels.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
    // One pixel on each of the four faces the lens sees, and the middle.
    for (const [column, row] of [[16, 16], [10, 12], [21, 12], [10, 20], [21, 20]] as const) {
      expectNear(at(column, row), STALE_NORMAL.map((value) => 0.5 + 0.5 * value), TOLERANCE_CROSS_GPU, `pixel ${column},${row}`);
    }
  }, 120_000);
});
