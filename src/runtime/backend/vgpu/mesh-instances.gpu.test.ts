import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { GraphDocument, ProjectSettings } from "../../../domain/types/graph.ts";
import { cubePrimitive, encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import { instanceRecordStorage } from "../../../nodes/definitions/instance-records.ts";
import { RESOLVE_WIDE_FROM, resolveRunsWide } from "../../../nodes/shaders/instance-resolve.wgsl.ts";
import { prepareMesh } from "../../../points/mesh.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1581b on a REAL device, exact (§V147): a Geometry in Instances mode with Shape: Mesh
 * draws the mesh on its Shape Mesh input at every point of its Points input, each instance
 * placed by `Object · T(place) · R(orient) · S(size)`, and is a surface citizen in every
 * pass — lit, shadowing and shadowed, written to the Normal, Albedo and Shadow outputs, and
 * shaded by a Material · WGSL.
 *
 * The lens is ORTHOGRAPHIC, 8 units high over 64 pixels: one unit is 8 pixels, and every
 * coordinate below is a multiple of an eighth, so every edge lands on a pixel boundary.
 * A claim about where instances are is then the WHOLE picture's coverage mask against the
 * union of the rectangles the formula gives — not a count, not a centroid. Each claim is
 * paired with the wire cut: the same scene with the map removed, the instance grouped out
 * or the object left untransformed must give a different, stated picture.
 */

const SIZE = 64;
const UNIT = 8;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 1,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const SQRT1_2 = Math.SQRT1_2;

/** A unit cube whose vertices are offset one unit along +X in its OWN data: an arm, so a turn shows. */
const armPrimitive = (material: number) => {
  const cube = cubePrimitive(material);
  return { ...cube, positions: cube.positions.map((value, index) => (index % 3 === 0 ? value + 1 : value)) };
};

/**
 * A FLAG, so a whole orientation shows from in front and not only where one axis went: a
 * unit cube one unit along its own +X, and a half-size cube one unit along its own +Y.
 */
const markerPrimitive = (material: number) => {
  const cube = cubePrimitive(material);
  return { ...cube, positions: cube.positions.map((value, index) => (index % 3 === 1 ? value * 0.5 + 1 : value * 0.5)) };
};

const GLB = encodeFixtureGlb({
  materials: [
    { name: "white", baseColor: [1, 1, 1, 1], roughness: 0.6, metallic: 0 },
    { name: "slate", baseColor: [0.2, 0.4, 0.6, 1], roughness: 0.6, metallic: 0.5 },
  ],
  nodes: [
    { name: "cube", mesh: [cubePrimitive(0)] },
    { name: "arm", mesh: [armPrimitive(0)] },
    { name: "flag", mesh: [armPrimitive(0), markerPrimitive(0)] },
    { name: "slate", mesh: [cubePrimitive(1)] },
    // Placed and turned in the file: Frame decides whether an instance inherits that.
    { name: "placed", translation: [2, 1, 0], rotation: [0, 0, SQRT1_2, SQRT1_2], mesh: [armPrimitive(0)] },
    { name: "rig", translation: [0, 2, 0], extras: { loom_part: "rig" }, children: [{ name: "link", translation: [1, 0, 0], mesh: [cubePrimitive(0)] }] },
    { name: "ball", mesh: [ballPrimitive(0)] },
  ],
});

/** T1929b: where the ball's vertex `j` of a ring stands around its own Z axis: (cos, sin) of j × 11.25°, exact at the quarter turns. */
function aroundZ(j: number): readonly [number, number] {
  const quarter = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
  return j % 8 === 0 ? quarter[(j / 8) % 4]! : [Math.cos((j * Math.PI) / 16), Math.sin((j * Math.PI) / 16)];
}

/**
 * T1929b — a SMOOTH SPHERE of radius 1/2 about its own Z axis, its normals its positions'
 * own directions. Its rings stand at radii k/32 from the axis (k = 0 at the poles to 16 at
 * the equator), 32 vertices each at multiples of 11.25°, so that once it is sized (2, 1, 0.5)
 * and turned a quarter about Z the vertices on its four meridians land on pixel centres,
 * where a fragment's normal is exactly that vertex's.
 */
function ballPrimitive(material: number) {
  const radii = Array.from({ length: 17 }, (_, k) => k / 32);
  const rings = [...radii.map((r) => [r, Math.sqrt(0.25 - r * r)] as const), ...radii.slice(0, 16).reverse().map((r) => [r, -Math.sqrt(0.25 - r * r)] as const)];
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const [r, z] of rings) {
    for (let j = 0; j < 32; j += 1) {
      const [c, s] = aroundZ(j);
      positions.push(r * c, r * s, z);
      normals.push(2 * r * c, 2 * r * s, 2 * z);
    }
  }
  // Counter-clockwise seen from outside, ring by ring from the +Z pole.
  for (let ring = 0; ring < rings.length - 1; ring += 1) {
    for (let j = 0; j < 32; j += 1) {
      const [a, b, c, d] = [ring * 32 + j, ring * 32 + ((j + 1) % 32), (ring + 1) * 32 + ((j + 1) % 32), (ring + 1) * 32 + j];
      indices.push(a, d, c, a, c, b);
    }
  }
  return { positions, normals, indices, material };
}

type Parameters = Record<string, unknown>;
const node = (id: string, type: string, parameters: Parameters, label: string) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label });
const edge = (id: string, from: string, to: string, port: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });
const mapped = (attribute: string, value: unknown, channel?: string) => ({
  mode: "map",
  bindings: { static: { kind: "static", value }, map: { kind: "map", attribute, ...(channel === undefined ? {} : { channel }) } },
});

function meshNode(id: string, select: string, frame: "world" | "object" | "part" = "world") {
  const facts = prepareMesh(GLB, select, {}, "", frame)?.facts;
  if (facts === undefined) throw new Error(`fixture selection "${select}" is empty`);
  return node(id, "meshFileIn", { select, frame, vertices: facts.vertices, triangles: facts.triangles, parts: facts.parts, frameOrigin: facts.frameOrigin }, id === "mesh" ? "mesh_shape" : "mesh_small");
}

/**
 * The instance source: a point kernel that writes every attribute a test maps, as a pure
 * function of the slot index, so what is under test is the draw and not a kernel's maths.
 */
const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "place", type: "vec3f", default: [0, 0, 0] },
  { name: "orient", type: "vec4f", qualifier: "quaternion", default: [0, 0, 0, 1] },
  { name: "size", type: "f32", default: [1] },
  { name: "tint", type: "vec4f", qualifier: "color", default: [1, 1, 1, 1] },
  { name: "keep", type: "f32", default: [1] },
]);

/** `body` assigns q.<attribute> from `i` (the slot, a u32) and `f` (the same, as f32). `head` goes above the kernel. */
const points = (capacity: number, body: string, head = "", attributes = ATTRIBUTES) =>
  node(
    "pts",
    "pointKernel",
    {
      capacity,
      seed: 1,
      group: "",
      attributes,
      kernel: `${head}fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let i = ctx.index;
  let f = f32(ctx.index);
${body}
  return q;
}`,
      value1: 0, value2: 0, value3: 0, value4: 0,
    },
    "kernel_points",
  );

/** Three instances, two units apart on a diagonal. */
const THREE = "  q.position = vec3f(f * 2.0 - 2.0, 1.0 - f, 0.0);";
const THREE_AT: Array<[number, number]> = [[-2, 1], [0, 0], [2, -1]];

interface Scene {
  readonly select?: string;
  readonly frame?: "world" | "object" | "part";
  readonly capacity?: number;
  readonly kernel?: string;
  /** The instancing geometry's own parameters. */
  readonly geometry?: Parameters;
  readonly material?: { readonly type: string; readonly parameters: Parameters };
  readonly render?: Parameters;
  readonly extra?: { readonly nodes: ReadonlyArray<ReturnType<typeof node>>; readonly edges?: ReadonlyArray<ReturnType<typeof edge>>; readonly lights?: string };
  /** Replace the instance source (a counted producer). */
  readonly source?: ReturnType<typeof node>;
}

function scene(options: Scene = {}): GraphDocument {
  const material = options.material ?? { type: "materialUnlit", parameters: { color: [1, 1, 1, 1] } };
  const nodes = [
    meshNode("mesh", options.select ?? "cube", options.frame ?? "world"),
    options.source ?? points(options.capacity ?? 3, options.kernel ?? THREE),
    node("mat", material.type, material.parameters, "material_surface"),
    node("geo", "geometry", { mode: "instances", shape: "mesh", material: "material_surface", ...options.geometry }, "geometry_instances"),
    node("cam", "camera", { eye: [0, 0, 5], lookAt: [0, 0, 0], ortho: true, orthoHeight: SIZE / UNIT, near: 0.1, far: 100 }, "camera_lens"),
    ...(options.extra?.nodes ?? []),
    node("shot", "render", { shading: "loom", scenes: "geometry_instances", camera: "camera_lens", lights: options.extra?.lights ?? "", background: [0, 0, 0, 1], ...options.render }, "render_shot"),
    node("out", "output", {}, "output_main"),
  ];
  const edges = [
    edge("e1", "mesh", "geo", "mesh"),
    edge("e2", options.source?.id ?? "pts", "geo", "points"),
    edge("e3", "shot", "out", "input"),
    ...(options.extra?.edges ?? []),
  ];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}

async function render(document: GraphDocument, port = "out", frames = 2): Promise<Uint8Array> {
  return (await drawn(document, frames, port, [])).bytes;
}

/** The scratch a mesh-instancing geometry `geo` owns: its records and its draws' arguments. */
const RECORDS = "scratch:geo:instanceRecords";
const ARGS = "scratch:geo:instanceArgs";

/**
 * The picture, and what the DRAW was handed (F1): the indirect arguments the geometry's
 * resolve pass wrote — (vertices, instances drawn, 0, 0), which is all a draw knows of how
 * many instances there are — and the record buffer, for the list of slots it draws.
 */
async function drawn(document: GraphDocument, frames = 2, port = "out", probes: readonly string[] = [ARGS, RECORDS]): Promise<{ bytes: Uint8Array; args: number[]; records: Uint32Array }> {
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: document,
    settings: SETTINGS,
    frames,
    fps: 60,
    outputNodeId: "shot",
    outputPortId: port,
    sinks: [{ nodeId: "shot", portId: port }],
    meshes: Object.fromEntries(Object.values(document.nodes).filter((entry) => entry.type === "meshFileIn").map((entry) => [entry.id, GLB])),
    probeBuffers: probes,
  });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  return { bytes: result.frames[0]!.bytes, args: Array.from(new Uint32Array(result.buffers?.[ARGS] ?? new ArrayBuffer(0))), records: new Uint32Array(result.buffers?.[RECORDS] ?? new ArrayBuffer(0)) };
}

/** The first `count` entries of the records' `visible` list for a geometry over `capacity` points. */
function visibleOf(records: Uint32Array, capacity: number, count: number): number[] {
  const storage = instanceRecordStorage("geo", capacity, { tint: false, compact: true });
  if (!storage.ok || storage.offsets.visible === undefined) throw new Error("no visible list in a compacting record");
  return Array.from(records.subarray(storage.offsets.visible / 4, storage.offsets.visible / 4 + count));
}

/** The pixel a world point falls in. */
const pixel = (x: number, y: number): [number, number] => [Math.floor(x * UNIT + SIZE / 2), Math.floor(SIZE / 2 - y * UNIT)];
const at = (bytes: Uint8Array, x: number, y: number): number[] => {
  const [column, row] = pixel(x, y);
  return Array.from(bytes.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 4));
};

/** Which pixels pass `inside` on the red channel, as rows of "#" and ".". */
function mask(bytes: Uint8Array, inside: (red: number) => boolean = (red) => red > 127): string[] {
  return Array.from({ length: SIZE }, (_, y) => Array.from({ length: SIZE }, (_, x) => (inside(bytes[(y * SIZE + x) * 4] ?? 0) ? "#" : ".")).join(""));
}

/** The mask the union of axis-aligned boxes (centre x, y; width, height; world units) covers. */
function boxes(...rects: Array<[number, number, number, number]>): string[] {
  return Array.from({ length: SIZE }, (_, row) =>
    Array.from({ length: SIZE }, (_, column) => {
      const x = (column + 0.5 - SIZE / 2) / UNIT;
      const y = (SIZE / 2 - (row + 0.5)) / UNIT;
      return rects.some(([cx, cy, w, h]) => Math.abs(x - cx) < w / 2 && Math.abs(y - cy) < h / 2) ? "#" : ".";
    }).join(""),
  );
}
const cubes = (centres: ReadonlyArray<readonly [number, number]>, size = 1): string[] => boxes(...centres.map(([x, y]) => [x, y, size, size] as [number, number, number, number]));

async function requireDawn(): Promise<void> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
}

describe("a mesh drawn at every point of a pointset (T1581b, §V147)", () => {
  it("draws the shape once per point, where the points are", async () => {
    await requireDawn();
    // Three unit cubes at the three points — at the file's own size: a mesh instance's Size defaults to 1.
    expect(mask(await render(scene()))).toEqual(cubes(THREE_AT));
    // Size is the instance's scale.
    expect(mask(await render(scene({ geometry: { scale: 0.5 } })))).toEqual(cubes(THREE_AT, 0.5));
    // Instance Translate adds to every instance's place.
    expect(mask(await render(scene({ geometry: { instanceTranslate: [0.5, -0.5, 0] } })))).toEqual(cubes(THREE_AT.map(([x, y]) => [x + 0.5, y - 0.5])));
  }, 120_000);

  it("takes each instance's place from the attribute Instance Translate maps", async () => {
    await requireDawn();
    // `position` stacks every instance at the origin; `place` spreads them along a row.
    const kernel = "  q.position = vec3f(0.0);\n  q.place = vec3f(f * 1.5 - 1.5, 2.0, 0.0);";
    const row: Array<[number, number]> = [[-1.5, 2], [0, 2], [1.5, 2]];
    expect(mask(await render(scene({ kernel, geometry: { instanceTranslate: mapped("place", [0, 0, 0]) } })))).toEqual(cubes(row));
    // The wire cut: unmapped, the place is `position`, and the three are one cube.
    expect(mask(await render(scene({ kernel })))).toEqual(cubes([[0, 0]]));
    // Mapped AND offset: the value still adds.
    expect(mask(await render(scene({ kernel, geometry: { instanceTranslate: mapped("place", [0, -1, 0]) } })))).toEqual(cubes(row.map(([x, y]) => [x, y - 1])));
  }, 120_000);

  it("turns each instance by its quaternion, right-handed", async () => {
    await requireDawn();
    // The arm reaches one unit along its own +X. Slot 0 turns +90° about +Z, slot 1 −90°.
    const kernel = `  q.position = vec3f(f * 4.0 - 2.0, 0.0, 0.0);
  q.orient = vec4f(0.0, 0.0, select(-0.70710678, 0.70710678, i == 0u), 0.70710678);`;
    // +90° carries +X to +Y: the first arm points UP from (−2, 0), the second DOWN from (2, 0).
    const turned = mask(await render(scene({ select: "arm", capacity: 2, kernel, geometry: { orient: mapped("orient", [0, 0, 0, 1]) } })));
    expect(turned).toEqual(cubes([[-2, 1], [2, -1]]));
    // The wire cut: unmapped, both arms point along +X.
    expect(mask(await render(scene({ select: "arm", capacity: 2, kernel })))).toEqual(cubes([[-1, 0], [3, 0]]));
  }, 120_000);

  it("sizes each instance by the attribute Size maps, times Size", async () => {
    await requireDawn();
    // Sizes 1, 2 and 4 under a Size of 0.5: cubes of 0.5, 1 and 2 units.
    const kernel = "  q.position = vec3f(select(select(1.5, -1.5, i == 1u), -3.0, i == 0u), 0.0, 0.0);\n  q.size = exp2(f);";
    expect(mask(await render(scene({ kernel, geometry: { scale: mapped("size", 0.5) } })))).toEqual(boxes([-3, 0, 0.5, 0.5], [-1.5, 0, 1, 1], [1.5, 0, 2, 2]));
    // The wire cut: unmapped, all three are 0.5.
    expect(mask(await render(scene({ kernel, geometry: { scale: 0.5 } })))).toEqual(cubes([[-3, 0], [-1.5, 0], [1.5, 0]], 0.5));
  }, 120_000);

  it("is carried by the object's own Transform: object × instance", async () => {
    await requireDawn();
    const kernel = "  q.position = vec3f(f + 1.0, 0.0, 0.0);"; // (1, 0) and (2, 0)
    // The object turns +90° about Z and rises one unit: the instances land at (0, 2) and (0, 3).
    expect(mask(await render(scene({ capacity: 2, kernel, geometry: { rotate: [0, 0, 90], translate: [0, 1, 0] } })))).toEqual(cubes([[0, 2], [0, 3]]));
    // About a pivot at (1, 0): the first instance turns in place, the second swings up to (1, 1).
    expect(mask(await render(scene({ capacity: 2, kernel, geometry: { rotate: [0, 0, 90], pivot: [1, 0, 0] } })))).toEqual(cubes([[1, 0], [1, 1]]));
    // The object's Scale spreads the instances AND sizes them: ×2 along X only.
    expect(mask(await render(scene({ capacity: 2, kernel: "  q.position = vec3f(f - 1.0, 0.0, 0.0);", geometry: { objectScale: [2, 1, 1] } })))).toEqual(boxes([-2, 0, 2, 1], [0, 0, 2, 1]));
    // The wire cut: with the Transform at its defaults they stand where the points are.
    expect(mask(await render(scene({ capacity: 2, kernel })))).toEqual(cubes([[1, 0], [2, 0]]));
  }, 120_000);

  it("draws the shape in the frame Mesh File In decoded it in", async () => {
    await requireDawn();
    const one = { capacity: 1, kernel: "  q.position = vec3f(-1.0, -1.0, 0.0);" };
    // The file puts `placed` at (2, 1) turned +90° about Z, so its arm points up from there.
    // Frame: World draws the instance with all of that baked in: the arm's cube at (−1 + 2, −1 + 1 + 1).
    expect(mask(await render(scene({ ...one, select: "placed", frame: "world" })))).toEqual(cubes([[1, 1]]));
    // Frame: Object is the shape itself: the arm reaching along +X from the instance's own place.
    expect(mask(await render(scene({ ...one, select: "placed", frame: "object" })))).toEqual(cubes([[0, -1]]));
    // Frame: Part puts the part's pivot on the instance: `link` sits one unit along +X inside `rig`.
    expect(mask(await render(scene({ ...one, select: "link", frame: "part" })))).toEqual(cubes([[0, -1]]));
    // … where Object puts the link's own origin there, and World adds the rig's two units of height.
    expect(mask(await render(scene({ ...one, select: "link", frame: "object" })))).toEqual(cubes([[-1, -1]]));
    expect(mask(await render(scene({ ...one, select: "link", frame: "world" })))).toEqual(cubes([[0, 1]]));
  }, 180_000);

  it("draws a shape a kernel has reshaped: the triangles and the normals ride through", async () => {
    await requireDawn();
    // Between the file and Shape Mesh, a kernel that owns `position` alone and halves the
    // cube's height. Its normals, colour and triangles pass by reference from the file's own
    // buffer, so the draw reads the shape from two producers.
    const facts = prepareMesh(GLB, "cube")!.facts;
    const squash = node(
      "squash",
      "pointKernel",
      {
        capacity: facts.vertices,
        attributes: JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]),
        kernel: "fn process(p: Point, ctx: PointCtx) -> Point {\n  var q = p;\n  q.position = p.position * vec3f(1.0, 0.5, 1.0);\n  return q;\n}",
      },
      "kernel_squash",
    );
    const document = scene();
    const graph = document as unknown as { nodes: Record<string, unknown>; edges: Record<string, ReturnType<typeof edge>> };
    graph.nodes["squash"] = squash;
    graph.edges["e1"] = { ...edge("e1", "mesh", "squash", "in") };
    graph.edges["k1"] = edge("k1", "squash", "geo", "mesh");
    expect(mask(await render(document))).toEqual(boxes(...THREE_AT.map(([x, y]) => [x, y, 1, 0.5] as [number, number, number, number])));
  }, 120_000);

  it("draws only what the Group predicate keeps, and two geometries split one pointset", async () => {
    await requireDawn();
    // Four points in a row; `keep` is 1 on the even slots.
    const kernel = "  q.position = vec3f(f * 2.0 - 3.0, 0.0, 0.0);\n  q.keep = f32(i % 2u == 0u);";
    const row: Array<[number, number]> = [[-3, 0], [-1, 0], [1, 0], [3, 0]];
    expect(mask(await render(scene({ capacity: 4, kernel, geometry: { group: "p.keep > 0.5" } })))).toEqual(cubes([row[0]!, row[2]!]));
    expect(mask(await render(scene({ capacity: 4, kernel })))).toEqual(cubes(row));
    // Two shapes on one pointset: cubes on the even slots, half-size cubes on the odd. Each
    // geometry draws only its own, and together they are every point.
    const split = scene({
      capacity: 4,
      kernel,
      geometry: { group: "p.keep > 0.5" },
      extra: {
        nodes: [meshNode("mesh2", "cube"), node("small", "geometry", { mode: "instances", shape: "mesh", material: "material_surface", scale: 0.5, group: "p.keep < 0.5" }, "geometry_small")],
        edges: [edge("s1", "mesh2", "small", "mesh"), edge("s2", "pts", "small", "points")],
      },
      render: { scenes: "geometry_instances geometry_small" },
    });
    expect(mask(await render(split))).toEqual(boxes([-3, 0, 1, 1], [1, 0, 1, 1], [-1, 0, 0.5, 0.5], [3, 0, 0.5, 0.5]));
  }, 180_000);

  it("draws only the LIVE instances of a counted pointset", async () => {
    await requireDawn();
    // Eight slots; odd ids die on the first frame and the survivors (ids 0, 2, 4, 6) are compacted
    // into the first four slots. Each stands at its id.
    const source = node(
      "sim",
      "pointKernelAdvanced",
      {
        capacity: 8,
        seed: 1,
        kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.frameIndex == 0u) { q.id = ctx.index; }
  q.position = vec3f(f32(q.id) - 3.5, 0.0, 0.0);
  q.velocity = vec3f(0.0);
  if (q.id % 2u == 1u) { q.alive = 0u; }
  return q;
}`,
      },
      "kernel_sim",
    );
    const live = mask(await render(scene({ source, geometry: { scale: 0.5 } }), "out", 3));
    expect(live).toEqual(cubes([[-3.5, 0], [-1.5, 0], [0.5, 0], [2.5, 0]], 0.5));
  }, 120_000);

  it("writes the Normal, Albedo and Shadow outputs as a surface does", async () => {
    await requireDawn();
    // One slate cube turned 45° about +Y (half-angle 22.5°), tinted (1, 0.5, 1).
    const kernel = "  q.position = vec3f(0.0);\n  q.orient = vec4f(0.0, 0.38268343, 0.0, 0.92387953);\n  q.tint = vec4f(1.0, 0.5, 1.0, 1.0);";
    // No material named: the default lambert, base 0.8 and already linear.
    const turnedCube = (geometry: Parameters, render: Parameters): GraphDocument =>
      scene({ select: "slate", capacity: 1, kernel, geometry: { material: "", orient: mapped("orient", [0, 0, 0, 1]), ...geometry }, render });

    // NORMAL: right of centre the cube's +Z face, now (sin45, 0, cos45) → 218, 128, 218; left
    // its −X face, now (−sin45, 0, cos45) → 37, 128, 218; the file's roughness 0.6 → 153.
    const normal = await render(turnedCube({}, { normalOutput: true }), "normal");
    expect(at(normal, 0.3, 0)).toEqual([218, 128, 218, 153]);
    expect(at(normal, -0.3, 0)).toEqual([37, 128, 218, 153]);
    expect(at(normal, 3, 3)).toEqual([0, 0, 0, 0]);
    // The wire cut: unturned, the lens sees +Z square on.
    expect(at(await render(scene({ select: "slate", capacity: 1, kernel, geometry: { material: "" }, render: { normalOutput: true } }), "normal"), 0.3, 0)).toEqual([128, 128, 255, 153]);

    // ALBEDO: the default material's 0.8 × the file's (0.2, 0.4, 0.6) → 41, 82, 122, metallic 0.5 → 128 …
    expect(at(await render(turnedCube({}, { albedoOutput: true }), "albedo"), 0.3, 0)).toEqual([41, 82, 122, 128]);
    // … and × the instance's own tint (1, 0.5, 1) when Tint is mapped: green halves to 41.
    expect(at(await render(turnedCube({ tint: mapped("tint", [1, 1, 1, 1]) }, { albedoOutput: true }), "albedo"), 0.3, 0)).toEqual([41, 41, 122, 128]);
  }, 180_000);

  it("casts and receives shadows, from a directional and a point light", async () => {
    await requireDawn();
    /* A wall two units behind the origin (the default ±1 grid, tripled), under a 0.5 ambient.
       In shadow a lambert 0.8 surface is the ambient floor alone: 0.8 × 0.5 = 0.4 → 102. */
    const SHADOWED = 102;
    const stage = (light: Parameters, kernel: string, capacity: number, geometry: Parameters = {}, render: Parameters = {}): GraphDocument =>
      scene({
        capacity,
        kernel,
        // No material named: the default lambert, which casts (an unlit instance would not).
        geometry: { material: "", ...geometry },
        extra: {
          nodes: [
            node("grid", "pointGrid", { cols: 2, rows: 2, count: 4 }, "grid_wall"),
            node("wall", "geometry", { mode: "surface", objectScale: [3, 3, 1], translate: [0, 0, -2] }, "geometry_wall"),
            node("key", "light", { color: [1, 1, 1, 1], shadows: true, shadowSoftness: 0, ...light }, "light_key"),
          ],
          edges: [edge("w1", "grid", "wall", "points")],
          lights: "light_key",
        },
        render: { ambientColor: [1, 1, 1, 1], ambientIntensity: 0.5, scenes: "geometry_wall geometry_instances", ...render },
      });
    const red = (bytes: Uint8Array, x: number, y: number): number => at(bytes, x, y)[0]!;

    // DIRECTIONAL, travelling (−1, 0, −1): an instance at the origin shadows the wall over
    // x ∈ −3..−1. Lit wall: 0.4 + 0.8 × 0.5 × cos45 → 174.
    const sun = { kind: "directional", direction: [-1, 0, -1], intensity: 0.5, shadowExtent: 5 };
    const one = "  q.position = vec3f(f * 2.0, 0.0, 0.0);";
    const cast = await render(stage(sun, one, 1));
    expect(red(cast, -2, 0)).toBe(SHADOWED);
    expect(red(cast, 2, 0)).toBe(174);
    // The wire cut: grouped out, the instance casts nothing — the wall there is lit.
    const gone = await render(stage(sun, `${one}\n  q.keep = 0.0;`, 1, { group: "p.keep > 0.5" }));
    expect(red(gone, -2, 0)).toBe(174);
    expect(mask(gone, (value) => value === SHADOWED)).toEqual(boxes());
    // The matte says the same: 1 where the wall is shadowed, 0 where it is lit, a = 1 on a surface.
    const matte = await render(stage(sun, one, 1, {}, { shadowOutput: true }), "shadow");
    expect(at(matte, -2, 0)).toEqual([255, 0, 0, 255]);
    expect(at(matte, 2, 0)).toEqual([0, 0, 0, 255]);

    // RECEIVING: a second instance at (1, 0, 1) stands between the light and the first one's
    // front face, which is then the ambient floor; alone, that face is lit: 0.4 + 0.4 × cos45 → 174.
    const pair = "  q.position = vec3f(f, 0.0, f);";
    expect(red(await render(stage(sun, pair, 2)), 0, 0)).toBe(SHADOWED);
    expect(red(await render(stage(sun, pair, 1)), 0, 0)).toBe(174);

    // POINT, at (2, 0, 2): the ray through an instance at the origin lands on the wall at (−2, 0).
    const lamp = { kind: "point", position: [2, 0, 2], intensity: 8, shadowExtent: 12 };
    const lampCast = await render(stage(lamp, one, 1));
    expect(red(lampCast, -2, 0)).toBe(SHADOWED);
    const lampGone = await render(stage(lamp, `${one}\n  q.keep = 0.0;`, 1, { group: "p.keep > 0.5" }));
    // Unshadowed there: 0.4 + 0.8 × 8 × cosθ / (1 + d²) at the pixel's centre (−1.9375, −0.0625, −2).
    const d2 = (-1.9375 - 2) ** 2 + 0.0625 ** 2 + 16;
    expect(red(lampGone, -2, 0)).toBe(Math.round(255 * (0.4 + (6.4 * (4 / Math.sqrt(d2))) / (1 + d2))));
  }, 240_000);

  it("runs a Material · WGSL per instance: local position, instance id", async () => {
    await requireDawn();
    const painted = (expression: string) => ({
      type: "materialWgsl",
      parameters: {
        model: "unlit",
        source: `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = ${expression};
  return o;
}`,
      },
    });
    // Slot 0 at (−2, 0) unturned; slot 1 at (2, 0) turned +90° about Z.
    const kernel = "  q.position = vec3f(f * 4.0 - 2.0, 0.0, 0.0);\n  q.orient = vec4f(0.0, 0.0, select(0.0, 0.70710678, i == 1u), select(1.0, 0.70710678, i == 1u));";
    const two = (material: ReturnType<typeof painted>) => scene({ capacity: 2, kernel, material, geometry: { orient: mapped("orient", [0, 0, 0, 1]) } });

    // Bright where the SHAPE's own x is positive: the right half of the unturned cube, and
    // the TOP half of the turned one — the pattern sticks to the part.
    const byLocal = mask(await render(two(painted("vec4f(select(0.25, 1.0, s.local.x > 0.0), 0.0, 0.0, 1.0)"))));
    expect(byLocal).toEqual(boxes([-1.75, 0, 0.5, 1], [2, 0.25, 1, 0.5]));
    // The wire cut: by s.world the split is the world's x = 0 — the left cube all dark, the right all bright.
    expect(mask(await render(two(painted("vec4f(select(0.25, 1.0, s.world.x > 0.0), 0.0, 0.0, 1.0)"))))).toEqual(cubes([[2, 0]]));

    // The instance id is the slot: 0.25 and 0.5 → 64 and 128.
    const byId = await render(two(painted("vec4f(f32(s.instanceId) * 0.25 + 0.25, 0.0, 0.0, 1.0)")));
    expect(at(byId, -2, 0)[0]).toBe(64);
    expect(at(byId, 2, 0)[0]).toBe(128);
  }, 180_000);
});

/**
 * T1581b (F9) — THE `quat` MODULE, executed. A point kernel pulls it in with `// @use quat`
 * and writes each instance's `orient` with one of its functions; what is asserted is where
 * the instance then stands, which is the only thing a kernel author wants from it.
 *
 * The shape is the FLAG at half size: its arm is a half-unit cube half a unit along where
 * the instance's +X went, its marker a quarter-unit cube half a unit along where its +Y
 * went. An axis turned onto ±Z is seen end-on, at the instance's own centre. Every turn
 * below is a quarter or a half turn, so every edge is still a pixel boundary and the claim
 * is the whole picture — the convention (right-handed, +Z carries +X toward +Y; `quatMul(a,
 * b)` is b first) is pinned by which pixels are lit, not by a sentence.
 */
type Axis = readonly [number, number];
interface Flag {
  /** What the slot's kernel line computes — the failure message's subject. */
  readonly does: string;
  /** The kernel line: assigns `q.orient` (and may move `q.position`). */
  readonly wgsl: string;
  /** Where the instance's own +X and +Y point, seen from +Z. [0, 0]: toward or away from the viewer. */
  readonly x: Axis;
  readonly y: Axis;
  /** How far the kernel line moved the instance itself. */
  readonly moved?: Axis;
}

const cell = (slot: number): Axis => [(slot % 4) * 2 - 3, 2 - Math.floor(slot / 4) * 4];
const flagBoxes = (flags: ReadonlyArray<Flag>): string[] =>
  boxes(
    ...flags.flatMap((flag, slot): Array<[number, number, number, number]> => {
      const [cx, cy] = [cell(slot)[0] + (flag.moved?.[0] ?? 0), cell(slot)[1] + (flag.moved?.[1] ?? 0)];
      return [
        [cx + flag.x[0] * 0.5, cy + flag.x[1] * 0.5, 0.5, 0.5],
        [cx + flag.y[0] * 0.5, cy + flag.y[1] * 0.5, 0.25, 0.25],
      ];
    }),
  );

function flagScene(flags: ReadonlyArray<Flag>, geometry: Parameters = { orient: mapped("orient", [0, 0, 0, 1]) }): GraphDocument {
  const body = `  q.position = vec3f(f32(i % 4u) * 2.0 - 3.0, 2.0 - f32(i / 4u) * 4.0, 0.0);
  let X = vec3f(1.0, 0.0, 0.0);
  let Y = vec3f(0.0, 1.0, 0.0);
  let Z = vec3f(0.0, 0.0, 1.0);
  let quarter = radians(90.0);
  switch i {
${flags.map((flag, slot) => `    case ${slot}u: {\n      ${flag.wgsl}\n    }`).join("\n")}
    default: {}
  }`;
  return scene({ select: "flag", source: points(flags.length, body, "// @use quat\n"), geometry: { scale: 0.5, ...geometry } });
}

/** Names the slots whose flag stands somewhere else, before the whole picture is compared. */
async function flagsStand(flags: ReadonlyArray<Flag>): Promise<void> {
  const drawn = mask(await render(flagScene(flags)));
  const expected = flagBoxes(flags);
  const wrong = flags.filter((_, slot) => {
    const [column, row] = pixel(cell(slot)[0], cell(slot)[1]);
    const around = (lines: string[]) => lines.slice(row - 16, row + 16).map((line) => line.slice(column - 8, column + 8)).join("\n");
    return around(drawn) !== around(expected);
  });
  expect(wrong.map((flag) => flag.does)).toEqual([]);
  expect(drawn).toEqual(expected);
}

describe("the quat module, in a kernel that writes orient (T1581b F9, §V147)", () => {
  const TURNS: Flag[] = [
    // A quarter turn about +Z carries +X to +Y and +Y to −X. The axis need not be unit length.
    { does: "quatAxisAngle", wgsl: "q.orient = quatAxisAngle(vec3f(0.0, 0.0, 2.0), quarter);", x: [0, 1], y: [-1, 0] },
    // b FIRST, then a: about X (+Y goes to +Z), then about Z (+X goes to +Y). The other order leaves +X on +Z.
    { does: "quatMul", wgsl: "q.orient = quatMul(quatAxisAngle(Z, quarter), quatAxisAngle(X, quarter));", x: [0, 1], y: [0, 0] },
    // The same turn applied to a vector by the kernel itself: a quarter unit along +X becomes a quarter unit UP.
    { does: "quatRotate", wgsl: "q.position += quatRotate(quatAxisAngle(Z, quarter), vec3f(0.25, 0.0, 0.0));", x: [1, 0], y: [0, 1], moved: [0, 0.25] },
    // 60° to 120° about Z the SHORT way is through 90° — though the second is written as its negative, the same turn.
    { does: "quatSlerp, the short way", wgsl: "q.orient = quatSlerp(quatAxisAngle(Z, radians(60.0)), -quatAxisAngle(Z, radians(120.0)), 0.5);", x: [0, 1], y: [-1, 0] },
    // Between a turn and itself there is no angle to divide by: it is that turn (a half turn about X).
    { does: "quatSlerp, between equals", wgsl: "q.orient = quatSlerp(quatAxisAngle(X, radians(180.0)), quatAxisAngle(X, radians(180.0)), 0.3);", x: [1, 0], y: [0, -1] },
  ];

  const FRAMES: Flag[] = [
    // The three axes an instance should end up with, as a quaternion. Trace above zero.
    { does: "quatFromFrame, a quarter turn", wgsl: "q.orient = quatFromFrame(Y, -X, Z);", x: [0, 1], y: [-1, 0] },
    // A third of a turn about the diagonal, backwards: +X to +Z, +Y to +X. Trace zero, w not zero.
    { does: "quatFromFrame, a third of a turn", wgsl: "q.orient = quatFromFrame(Z, X, Y);", x: [0, 0], y: [1, 0] },
    // 150° about X, where X is the largest diagonal entry — finished to a half turn by 30° more, so it reads exactly.
    {
      does: "quatFromFrame, most of a half turn about X",
      wgsl: "let c = cos(radians(150.0)); let s = sin(radians(150.0)); q.orient = quatMul(quatAxisAngle(X, radians(30.0)), quatFromFrame(X, vec3f(0.0, c, s), vec3f(0.0, -s, c)));",
      x: [1, 0],
      y: [0, -1],
    },
    // The same about Y.
    {
      does: "quatFromFrame, most of a half turn about Y",
      wgsl: "let c = cos(radians(150.0)); let s = sin(radians(150.0)); q.orient = quatMul(quatAxisAngle(Y, radians(30.0)), quatFromFrame(vec3f(c, 0.0, -s), Y, vec3f(s, 0.0, c)));",
      x: [-1, 0],
      y: [0, 1],
    },
    // +Z onto forward (away from the viewer), +Y as near to up as it can be: up is a hint, neither unit nor square to forward.
    { does: "quatLookAt", wgsl: "q.orient = quatLookAt(vec3f(0.0, 0.0, -3.0), vec3f(2.0, 0.0, -5.0));", x: [0, 1], y: [1, 0] },
    // Up along forward says nothing about the roll. The module picks one; what matters is that the flag is drawn, whole.
    { does: "quatLookAt, up along forward", wgsl: "q.orient = quatLookAt(Z, Z);", x: [0, -1], y: [1, 0] },
    // The shortest turn carrying one direction onto another: +X onto −Y is a quarter turn about −Z.
    { does: "quatFromTo", wgsl: "q.orient = quatFromTo(vec3f(2.0, 0.0, 0.0), vec3f(0.0, -3.0, 0.0));", x: [0, -1], y: [1, 0] },
    // Opposite directions have no shortest turn. The module picks a half turn; the arm is on −X whichever it picks.
    { does: "quatFromTo, opposite", wgsl: "q.orient = quatFromTo(X, -X);", x: [-1, 0], y: [0, -1] },
  ];

  it("composes, applies and interpolates turns: axis-angle, multiply, rotate, slerp", async () => {
    await requireDawn();
    await flagsStand(TURNS);
    // The wire cut: with Orient unmapped the kernel's quaternions reach nothing, and every
    // flag stands as the file drew it — only the one the kernel MOVED is still moved.
    const unturned = TURNS.map((flag) => ({ ...flag, x: [1, 0] as Axis, y: [0, 1] as Axis }));
    expect(mask(await render(flagScene(TURNS, {})))).toEqual(flagBoxes(unturned));
  }, 120_000);

  it("builds a turn from where it should end up: from a frame, look-at, from-to", async () => {
    await requireDawn();
    await flagsStand(FRAMES);
  }, 120_000);

  it("reaches a spawn hook that asks for it: the newborn is turned, its parent is not", async () => {
    await requireDawn();
    // One parent at (2, 0) emits one child on the first frame. The child arrives as its
    // parent's copy, and the hook swings it a quarter turn about Z: to (0, 2).
    const sim = (spawn: string) =>
      node(
        "sim",
        "pointKernelAdvanced",
        {
          capacity: 8,
          seed: 1,
          kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let first = ctx.frameIndex == 0u;
  if (first) { q.position = vec3f(2.0, 0.0, 0.0); }
  if (first && ctx.index != 0u) { q.alive = 0u; }
  q.spawnCount = select(0u, 1u, first && ctx.index == 0u);
  q.velocity = vec3f(0.0);
  return q;
}`,
          spawn,
        },
        "kernel_sim",
      );
    const hook = `// @use quat
fn spawn(child: Point, ctx: PointCtx) -> Point {
  var c = child;
  c.position = quatRotate(quatAxisAngle(vec3f(0.0, 0.0, 1.0), radians(90.0)), child.position);
  return c;
}`;
    expect(mask(await render(scene({ source: sim(hook), geometry: { scale: 0.5 } }), "out", 4))).toEqual(cubes([[2, 0], [0, 2]], 0.5));
    // The wire cut: with no hook the child is its parent's copy, and the two are one cube.
    expect(mask(await render(scene({ source: sim(""), geometry: { scale: 0.5 } }), "out", 4))).toEqual(cubes([[2, 0]], 0.5));
  }, 120_000);
});

/**
 * T1581b slice E (D9) — CUSTOM INSTANCE ATTRIBUTES. A Material · WGSL declares what it reads
 * per instance as `struct Instance`; a mesh-instancing Geometry binds each field to the
 * points' attribute of the same name. What is asserted is the colour each instance is
 * painted, which is the only place the value is for: an unlit material writes its fields
 * straight to the picture, in fifths, so every expected byte is a whole number.
 */
describe("a material's struct Instance, bound to the points by name (T1581b, §V147)", () => {
  /** red: glow. green: ring / 5. blue: shade.z. Defaults 0.4, 3 and 0.2 → 102, 153, 51. */
  const PAINT = {
    type: "materialWgsl",
    parameters: {
      model: "unlit",
      source: `struct Instance {
  glow: f32,    // @default 0.4  How hot this instance is.
  ring: u32,    // @default 3
  shade: vec3f, // @default [0, 0, 0.2]
};

fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(s.instance.glow, f32(s.instance.ring) * 0.2, s.instance.shade.z, 1.0);
  return o;
}`,
    },
  };

  const CARRIED = [
    { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
    { name: "glow", type: "f32", default: [0] },
    { name: "ring", type: "u32", default: [0] },
    { name: "shade", type: "vec3f", default: [0, 0, 0] },
    { name: "heat", type: "f32", default: [0] },
    { name: "pick", type: "vec4f", default: [0, 0, 0, 0] },
  ];
  /** Three instances; glow 0.2, 0.4, 0.6 — ring 0, 1, 2 — shade.z 1, 0.8, 0.6 — heat 1, 0.8, 0.6 — pick.z 0.8, 0.6, 0.4. */
  const WRITES = `${THREE}
  q.glow = f * 0.2 + 0.2;
  q.ring = i;
  q.shade = vec3f(0.5, 0.5, 1.0 - f * 0.2);
  q.heat = 1.0 - f * 0.2;
  q.pick = vec4f(0.0, 0.0, 0.8 - f * 0.2, 0.0);`;
  const carrying = (names: readonly string[]) => JSON.stringify(CARRIED.filter((attribute) => names.includes(attribute.name)));
  const ALL = CARRIED.map((attribute) => attribute.name);
  /** The kernel lines that write an attribute the pointset does not carry are dropped with it. */
  const source = (names: readonly string[] = ALL) =>
    points(3, WRITES.split("\n").filter((line) => !/^ {2}q\.(\w+) =/.test(line) || names.includes(/^ {2}q\.(\w+) =/.exec(line)![1]!)).join("\n"), "", carrying(names));
  const painted = (names: readonly string[] = ALL, geometry: Parameters = {}) => scene({ source: source(names), material: PAINT, geometry });
  const colours = (bytes: Uint8Array): number[][] => THREE_AT.map(([x, y]) => at(bytes, x, y).slice(0, 3));

  it("hands each instance its own values: the field takes the attribute of its name", async () => {
    await requireDawn();
    const drawn = await render(painted());
    expect(colours(drawn)).toEqual([[51, 0, 255], [102, 51, 204], [153, 102, 153]]);
    // Still three cubes where the points are: the fields changed the paint and nothing else.
    expect(mask(drawn, (red) => red > 25)).toEqual(cubes(THREE_AT));
  }, 120_000);

  it("reads a field's @default where the points carry no such attribute", async () => {
    await requireDawn();
    // The wire cut, field by field: without `glow` every instance is the declared 0.4 …
    expect(colours(await render(painted(ALL.filter((name) => name !== "glow"))))).toEqual([[102, 0, 255], [102, 51, 204], [102, 102, 153]]);
    // … without `ring` the declared 3, without `shade` the declared (0, 0, 0.2).
    expect(colours(await render(painted(["position", "glow"])))).toEqual([[51, 153, 51], [102, 153, 51], [153, 153, 51]]);
  }, 120_000);

  it("binds another attribute, or one channel of one, by a line of Instance Attributes", async () => {
    await requireDawn();
    // glow from `heat` (1, 0.8, 0.6) in place of the attribute of its own name.
    expect(colours(await render(painted(ALL, { instanceAttributes: "glow = heat" })))).toEqual([[255, 0, 255], [204, 51, 204], [153, 102, 153]]);
    // glow from the third channel of the vec4f `pick` (0.8, 0.6, 0.4).
    expect(colours(await render(painted(ALL, { instanceAttributes: "glow = pick.z" })))).toEqual([[204, 0, 255], [153, 51, 204], [102, 102, 153]]);
  }, 120_000);

  it("is the same value in the Albedo output, and the defaults on a Surface wearing the same material", async () => {
    await requireDawn();
    // The G-buffer's albedo layer runs the material too: the same three colours.
    const albedo = await render(scene({ source: source(), material: PAINT, render: { albedoOutput: true } }), "albedo");
    expect(colours(albedo)).toEqual([[51, 0, 255], [102, 51, 204], [153, 102, 153]]);
    // A Surface has no instances: every field is its default, and the one material compiles for both.
    const both = scene({
      source: source(),
      material: PAINT,
      extra: {
        nodes: [meshNode("hull", "cube"), node("skin", "geometry", { mode: "surface", material: "material_surface", translate: [-2, -2, 0] }, "geometry_hull")],
        edges: [edge("e9", "hull", "skin", "points")],
      },
      render: { scenes: "geometry_instances geometry_hull" },
    });
    const drawn = await render(both);
    expect(at(drawn, -2, -2).slice(0, 3)).toEqual([102, 153, 51]);
    expect(colours(drawn)).toEqual([[51, 0, 255], [102, 51, 204], [153, 102, 153]]);
  }, 180_000);
});

/**
 * T1581b F1 — ONLY THE INSTANCES THAT ARE DRAWN ARE DRAWN.
 *
 * A rejected instance used to be a zero matrix: no pixel, and the whole mesh's vertex stage
 * all the same, in every pass. The consumer's hull (152,490 vertices) keeping 1 of 631
 * points cost 56 ms a pass. Now the resolve pass compacts: it writes the slots it accepts
 * into a list and their count into the draws' indirect arguments, and every draw runs that
 * many instances.
 *
 * So the claim is the COUNT THE DRAW IS HANDED, read back from the arguments buffer
 * exactly, beside the picture. A picture alone cannot tell a zero matrix from an instance
 * that was never drawn; the count can.
 *
 * Only a geometry that CAN leave instances out compacts (a Group, or counted points). One
 * that draws every point keeps its literal count and has no arguments to read: every test
 * above this block that sets no Group is that geometry, and they are its gate.
 */
describe("a rejected or dead instance is in no draw (T1581b F1, §V147)", () => {
  const CUBE = 36; // the fixture cube's vertices: 12 triangles

  it("draws ONE instance of a mesh that keeps one point of 631, and the picture is the one-point picture", async () => {
    await requireDawn();
    // The consumer's shape: every piece off one pointset, each Geometry keeping its own.
    // Point 417 stands at (1, −1); the 630 others are somewhere else, and not this geometry's.
    const many = scene({
      capacity: 631,
      kernel: "  q.position = select(vec3f(f * 0.01 - 3.0, 2.0, 0.0), vec3f(1.0, -1.0, 0.0), i == 417u);\n  q.keep = select(0.0, 1.0, i == 417u);",
      geometry: { group: "p.keep > 0.5" },
    });
    const kept = await drawn(many);
    // What the draw was handed: one instance. Not 631 with 630 of them collapsed.
    expect(kept.args).toEqual([CUBE, 1, 0, 0]);
    expect(visibleOf(kept.records, 631, 1)).toEqual([417]);
    // … and it is the picture of a pointset that only ever held that one point.
    const one = await drawn(scene({ capacity: 1, kernel: "  q.position = vec3f(1.0, -1.0, 0.0);\n  q.keep = 1.0;", geometry: { group: "p.keep > 0.5" } }));
    expect(one.args).toEqual([CUBE, 1, 0, 0]);
    expect(Array.from(kept.bytes)).toEqual(Array.from(one.bytes));
    expect(mask(kept.bytes)).toEqual(cubes([[1, -1]]));
    // The wire cut: a Group that keeps them all hands the draw all 631.
    expect((await drawn(scene({ capacity: 631, kernel: "  q.position = vec3f(f * 0.01 - 3.0, 2.0, 0.0);\n  q.keep = 1.0;", geometry: { group: "p.keep > 0.5" } }))).args).toEqual([CUBE, 631, 0, 0]);
  }, 180_000);

  it("lists the accepted slots in slot order, whichever invocation found them", async () => {
    await requireDawn();
    // 1,000 slots over the pass's 256 invocations is four slots each (and some with none);
    // one slot in seven is kept. The list is exactly those slots, ascending: the order the
    // draw instances them in, the same every run.
    const expected = Array.from({ length: 1000 }, (_, slot) => slot).filter((slot) => slot % 7 === 3);
    const sparse = await drawn(scene({ capacity: 1000, kernel: "  q.position = vec3f(0.0);\n  q.keep = select(0.0, 1.0, i % 7u == 3u);", geometry: { group: "p.keep > 0.5", scale: 0.25 } }));
    expect(sparse.args).toEqual([CUBE, expected.length, 0, 0]);
    expect(visibleOf(sparse.records, 1000, expected.length)).toEqual(expected);
    // A capacity that does not fill the last invocation's run, every slot kept.
    const all = await drawn(scene({ capacity: 777, kernel: "  q.position = vec3f(0.0);\n  q.keep = 1.0;", geometry: { group: "p.keep > 0.5", scale: 0.25 } }));
    expect(all.args).toEqual([CUBE, 777, 0, 0]);
    expect(visibleOf(all.records, 777, 777)).toEqual(Array.from({ length: 777 }, (_, slot) => slot));
  }, 180_000);

  it("keeps a material's instanceId and its fields on the POINT'S slot, not on the drawn index", async () => {
    await requireDawn();
    // Three points; the middle one is rejected. The two that are drawn are instances 0 and 1
    // of the draw and slots 0 and 2 of the pointset — and the material is told the slots.
    const material = {
      type: "materialWgsl",
      parameters: {
        model: "unlit",
        source: `struct Instance {
  size: f32, // @default 0
};

fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(f32(s.instanceId) * 0.2 + 0.2, s.instance.size, 0.0, 1.0);
  return o;
}`,
      },
    };
    const kernel = `${THREE}\n  q.keep = select(1.0, 0.0, i == 1u);\n  q.size = f * 0.2 + 0.4;`;
    const result = await drawn(scene({ kernel, material, geometry: { group: "p.keep > 0.5" } }));
    expect(result.args).toEqual([CUBE, 2, 0, 0]);
    // Slot 0: id 0 → 51, size 0.4 → 102. Slot 2: id 2 → 153, size 0.8 → 204.
    expect(at(result.bytes, -2, 1).slice(0, 2)).toEqual([51, 102]);
    expect(at(result.bytes, 2, -1).slice(0, 2)).toEqual([153, 204]);
    expect(mask(result.bytes, (red) => red > 25)).toEqual(cubes([[-2, 1], [2, -1]]));
  }, 120_000);

  it("counts a counted pointset's LIVE slots, and the Group among those", async () => {
    await requireDawn();
    // Eight slots; odd ids die on the first frame, and the four survivors are compacted
    // into the first four slots, standing at x = id − 3.5.
    const sim = node(
      "sim",
      "pointKernelAdvanced",
      {
        capacity: 8,
        seed: 1,
        kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.frameIndex == 0u) { q.id = ctx.index; }
  q.position = vec3f(f32(q.id) - 3.5, 0.0, 0.0);
  q.velocity = vec3f(0.0);
  if (q.id % 2u == 1u) { q.alive = 0u; }
  return q;
}`,
      },
      "kernel_sim",
    );
    const live = await drawn(scene({ source: sim, geometry: { scale: 0.5 } }), 3);
    expect(live.args).toEqual([CUBE, 4, 0, 0]);
    expect(mask(live.bytes)).toEqual(cubes([[-3.5, 0], [-1.5, 0], [0.5, 0], [2.5, 0]], 0.5));
    // The Group is asked of the live ones only: the two on the right.
    const right = await drawn(scene({ source: sim, geometry: { scale: 0.5, group: "p.position.x > 0.0" } }), 3);
    expect(right.args).toEqual([CUBE, 2, 0, 0]);
    expect(mask(right.bytes)).toEqual(cubes([[0.5, 0], [2.5, 0]], 0.5));
  }, 180_000);

  it("follows the count from frame to frame, down to none", async () => {
    await requireDawn();
    // Frame 0 keeps all three; from frame 1 only the middle one. What was accepted on the
    // first frame and is not on the second is not drawn on the second.
    const fading = "  q.keep = select(0.0, 1.0, ctx.frameIndex == 0u || i == 1u);";
    const first = await drawn(scene({ kernel: `${THREE}\n${fading}`, geometry: { group: "p.keep > 0.5" } }), 1);
    expect(first.args).toEqual([CUBE, 3, 0, 0]);
    expect(mask(first.bytes)).toEqual(cubes(THREE_AT));
    const later = await drawn(scene({ kernel: `${THREE}\n${fading}`, geometry: { group: "p.keep > 0.5" } }), 3);
    expect(later.args).toEqual([CUBE, 1, 0, 0]);
    expect(mask(later.bytes)).toEqual(cubes([[0, 0]]));
    // None kept: the draw runs no instance, and the frame is the backdrop.
    const none = await drawn(scene({ kernel: `${THREE}\n  q.keep = 0.0;`, geometry: { group: "p.keep > 0.5" } }));
    expect(none.args).toEqual([CUBE, 0, 0, 0]);
    expect(mask(none.bytes)).toEqual(cubes([]));
  }, 180_000);
});

/**
 * T1990b: a geometry over more than RESOLVE_WIDE_FROM slots compacts WIDE — resolve, count
 * and list, three dispatches the GPU wide — where a smaller one keeps its one workgroup. What
 * reaches the draws must be what the one workgroup hands them (`instance-resolve-wide.gpu.test`
 * compares the two byte for byte); here it is the real stack, compile to pixels.
 */
describe("over many slots the compaction runs wide and draws what it drew (T1990b, §V147)", () => {
  const CUBE = 36;
  // 21,000 slots: 83 blocks of 256, the last one part full.
  const MANY = RESOLVE_WIDE_FROM + 1_000;

  it("draws the three instances 21,000 slots keep, and the picture is the three-point picture", async () => {
    await requireDawn();
    expect(resolveRunsWide(MANY)).toBe(true);
    // Slots 5, 10,000 and the last are the three points THREE places; every other slot is
    // somewhere on screen too, and not this geometry's.
    const KEPT = [5, 10_000, MANY - 1];
    const kernel = `  let k = select(select(select(0u, 3u, i == ${KEPT[2]}u), 2u, i == ${KEPT[1]}u), 1u, i == ${KEPT[0]}u);
  q.keep = select(0.0, 1.0, k > 0u);
  q.position = select(vec3f(f * 0.00005 - 3.0, 2.5, 0.0), vec3f(f32(k) * 2.0 - 4.0, 2.0 - f32(k), 0.0), k > 0u);`;
    const kept = await drawn(scene({ capacity: MANY, kernel, geometry: { group: "p.keep > 0.5" } }));
    expect(kept.args).toEqual([CUBE, 3, 0, 0]);
    expect(visibleOf(kept.records, MANY, 3)).toEqual(KEPT);
    expect(mask(kept.bytes)).toEqual(cubes(THREE_AT));
    // The same picture, to the byte, as three points on the one workgroup's path.
    const three = await drawn(scene({ kernel: `${THREE}\n  q.keep = 1.0;`, geometry: { group: "p.keep > 0.5" } }));
    expect(three.args).toEqual([CUBE, 3, 0, 0]);
    expect(Array.from(kept.bytes)).toEqual(Array.from(three.bytes));
    // The wire cut: a Group that keeps every slot hands the draw all of them.
    const all = await drawn(scene({ capacity: MANY, kernel: `${kernel}\n  q.keep = 1.0;`, geometry: { group: "p.keep > 0.5", scale: 0.05 } }));
    expect(all.args).toEqual([CUBE, MANY, 0, 0]);
  }, 180_000);

  it("lists every seventh slot in slot order, and a counted pointset's live slots", async () => {
    await requireDawn();
    const expected = Array.from({ length: MANY }, (_, slot) => slot).filter((slot) => slot % 7 === 3);
    const sparse = await drawn(scene({ capacity: MANY, kernel: "  q.position = vec3f(0.0);\n  q.keep = select(0.0, 1.0, i % 7u == 3u);", geometry: { group: "p.keep > 0.5", scale: 0.25 } }));
    expect(sparse.args).toEqual([CUBE, expected.length, 0, 0]);
    expect(visibleOf(sparse.records, MANY, expected.length)).toEqual(expected);
    // A lifecycle over MANY slots whose odd ids die on the first frame: the survivors are
    // compacted into the first half, and those are what the draws run.
    const sim = node(
      "sim",
      "pointKernelAdvanced",
      {
        capacity: MANY,
        seed: 1,
        kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.frameIndex == 0u) { q.id = ctx.index; }
  q.position = vec3f(0.0);
  q.velocity = vec3f(0.0);
  if (q.id % 2u == 1u) { q.alive = 0u; }
  return q;
}`,
      },
      "kernel_sim",
    );
    const live = await drawn(scene({ source: sim, geometry: { scale: 0.25 } }), 3);
    expect(live.args).toEqual([CUBE, MANY / 2, 0, 0]);
    expect(visibleOf(live.records, MANY, MANY / 2)).toEqual(Array.from({ length: MANY / 2 }, (_, slot) => slot));
  }, 180_000);
});

/**
 * T1910b on a real device: a material that CUTS (its source declares `coverage`) is cut in
 * every pass, on a mesh surface and on mesh instances, where the cut may be an instance's
 * own value. The stage is the shadow test's: a wall two units behind the origin, a sun
 * travelling (−1, 0, −1), ambient 0.5. A lit wall is 174 and a shadowed one 102; a unit cube
 * at the origin shadows the wall over x −3..−1.
 */
describe("a material that cuts, on a mesh and on mesh instances (T1910b, §V147)", () => {
  const LIT = 174;
  const SHADOWED = 102;
  const stage = (options: Scene, render: Parameters = {}): GraphDocument =>
    scene({
      ...options,
      extra: {
        nodes: [
          node("grid", "pointGrid", { cols: 2, rows: 2, count: 4 }, "grid_wall"),
          node("wall", "geometry", { mode: "surface", objectScale: [3, 3, 1], translate: [0, 0, -2] }, "geometry_wall"),
          node("key", "light", { kind: "directional", direction: [-1, 0, -1], intensity: 0.5, shadowExtent: 5, color: [1, 1, 1, 1], shadows: true, shadowSoftness: 0 }, "light_key"),
          ...(options.extra?.nodes ?? []),
        ],
        edges: [edge("w1", "grid", "wall", "points"), ...(options.extra?.edges ?? [])],
        lights: "light_key",
      },
      render: { ambientColor: [1, 1, 1, 1], ambientIntensity: 0.5, scenes: "geometry_wall geometry_instances", ...render },
    });
  const red = (bytes: Uint8Array, x: number, y: number): number => at(bytes, x, y)[0]!;
  const lambert = (source: string) => ({ type: "materialWgsl", parameters: { model: "lambert", color: [0.8, 0.8, 0.8, 1], source } });
  const SURFACE = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  return surfaceDefaults(s);
}`;

  it("an instance its own value cuts is in no pass: the picture, the matte and the depth are the other instance's alone", async () => {
    await requireDawn();
    const instance = "struct Instance {\n  keep: f32, // @default 1\n};\n";
    const cuts = lambert(`${instance}fn coverage(s: SurfaceIn, p: Params) -> f32 {\n  return s.instance.keep;\n}\n${SURFACE}`);
    // Slot 0 at (0, −1.5) keeps itself; slot 1 at (0, 1.5) writes keep = 0.
    const kernel = "  q.position = vec3f(0.0, f * 3.0 - 1.5, 0.0);\n  q.keep = 1.0 - f;";
    const outputs = { shadowOutput: true, depthOutput: true };
    const two = stage({ capacity: 2, kernel, material: cuts }, outputs);
    const one = stage({ capacity: 1, kernel, material: cuts }, outputs);
    const picture = await render(two);
    // The kept instance casts on the wall at (−2, −1.5); the cut one, at (−2, 1.5), does not.
    expect(red(picture, -2, -1.5)).toBe(SHADOWED);
    expect(red(picture, -2, 1.5)).toBe(LIT);
    // And where the cut instance stood there is the wall.
    expect(red(picture, 0, 1.5)).toBe(LIT);
    for (const port of ["out", "shadow", "depth"]) expect([port, Buffer.compare(await render(two, port), await render(one, port))]).toEqual([port, 0]);
    // The edge cut: the same two instances in a material that declares no coverage. Both cast.
    const whole = await render(stage({ capacity: 2, kernel, material: lambert(`${instance}${SURFACE}`) }));
    expect(red(whole, -2, 1.5)).toBe(SHADOWED);
    expect(red(whole, -2, -1.5)).toBe(SHADOWED);
  }, 240_000);

  it("a mesh surface cut by its own frame casts the shadow of the half that is kept", async () => {
    await requireDawn();
    // The cube as a Surface, keeping its own x >= 0: an open half shell, x 0..0.5.
    const body = (source: string, render: Parameters = {}): GraphDocument =>
      stage(
        {
          material: lambert(source),
          extra: { nodes: [node("body", "geometry", { mode: "surface", material: "material_surface" }, "geometry_body")], edges: [edge("b1", "mesh", "body", "points")] },
        },
        { scenes: "geometry_wall geometry_body", ...render },
      );
    const cuts = `fn coverage(s: SurfaceIn, p: Params) -> f32 {\n  return select(0.0, 1.0, s.local.x >= 0.0);\n}\n${SURFACE}`;
    const cut = await render(body(cuts));
    const whole = await render(body(SURFACE));
    // The light carries a point (x, z) to x − (z + 2) on the wall: the whole cube darkens
    // x −3..−1, the kept half x −2.5..−1. At x = −2.75 only a whole cube's shadow falls.
    expect(red(whole, -2.75, 0)).toBe(SHADOWED);
    expect(red(cut, -2.75, 0)).toBe(LIT);
    expect(red(cut, -2, 0)).toBe(SHADOWED);
    // The Depth output: the far plane is 100 from an eye at 5. The kept front face is 4.5
    // away (byte 11); through the cut, at x = −0.25, the wall is 7 away (byte 18).
    const depth = await render(body(cuts, { depthOutput: true }), "depth");
    expect([red(depth, 0.25, 0), red(depth, -0.25, 0)]).toEqual([11, 18]);
    expect(red(await render(body(SURFACE, { depthOutput: true }), "depth"), -0.25, 0)).toBe(11);
  }, 240_000);
});

/**
 * T1929b on a real device (§V147): a mesh instance SIZED PER AXIS. Size's map takes a whole
 * vec3f attribute and multiplies the instance along its OWN three axes before Orient turns
 * it, `Instance = T(place) · R(orient) · S(Size × stretch)`, and every pass reads the one
 * record that makes.
 *
 * The shape is the ball (radius 1/2), stretched (2, 1, 0.5) and turned +90° about +Z, so its
 * own long X axis lies along the world's Y: an ellipsoid with half-axes 0.5 across, 1 up and
 * 0.25 deep. Stretched in the WORLD's frame after the turn it would lie across instead; that
 * order, and the round ball an f32 Size leaves, are what each claim tells apart.
 *
 * Seen down Z its outline is the image of the equator's 32 vertices (the stretch and the
 * turn mix nothing into Z), and a pixel is covered when its centre is inside that polygon:
 * the silhouette claims are the whole picture.
 */
describe("a mesh instance sized per axis, in its own frame (T1929b, §V147)", () => {
  type Vec3 = readonly [number, number, number];
  type Polygon = ReadonlyArray<readonly [number, number]>;
  const STRETCHED = JSON.stringify([
    { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
    { name: "orient", type: "vec4f", qualifier: "quaternion", default: [0, 0, 0, 1] },
    { name: "stretch", type: "vec3f", default: [1, 1, 1] },
    { name: "size", type: "f32", default: [1] },
  ]);
  const wgslNumber = (value: number): string => (Number.isInteger(value) ? value.toFixed(1) : String(value));
  /** One ball at `place`, turned +90° about +Z, its `stretch` the WGSL given. */
  const ball = (place: readonly [number, number], stretch = "vec3f(2.0, 1.0, 0.5)") =>
    points(
      1,
      `  q.position = vec3f(${wgslNumber(place[0])}, ${wgslNumber(place[1])}, 0.0);
  q.orient = vec4f(0.0, 0.0, 0.70710678, 0.70710678);
  q.stretch = ${stretch};
  q.size = 1.0;`,
      "",
      STRETCHED,
    );
  const TURNED = { orient: mapped("orient", [0, 0, 0, 1]) };
  /** Size maps the whole vec3f: per axis. */
  const PER_AXIS = { ...TURNED, scale: mapped("stretch", 1) };
  /** Size maps an f32: the round ball, as before. */
  const UNIFORM = { ...TURNED, scale: mapped("size", 1) };

  /** The ball's own point v placed by a stretch s and the quarter turn about Z (no translation). */
  const inOwnFrame = (s: Vec3) => (v: Vec3): Vec3 => [-s[1] * v[1], s[0] * v[0], s[2] * v[2]];
  /** … and by the stretch applied in the WORLD's frame after the turn: the order not built. */
  const inWorldFrame = (s: Vec3) => (v: Vec3): Vec3 => [-s[0] * v[1], s[1] * v[0], s[2] * v[2]];
  const STRETCH: Vec3 = [2, 1, 0.5];
  /** The outline seen down Z: the images of the equator's vertices, counter-clockwise. */
  const outline = (place: (v: Vec3) => Vec3): Polygon =>
    Array.from({ length: 32 }, (_, j) => {
      const [c, s] = aroundZ(j);
      const w = place([0.5 * c, 0.5 * s, 0]);
      return [w[0], w[1]] as const;
    });
  const inside = (polygon: Polygon, x: number, y: number): boolean =>
    polygon.every((a, i) => {
      const b = polygon[(i + 1) % polygon.length]!;
      return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) > 0;
    });
  const distanceTo = (polygon: Polygon, x: number, y: number): number =>
    Math.min(
      ...polygon.map((a, i) => {
        const b = polygon[(i + 1) % polygon.length]!;
        const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
        const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy)));
        return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
      }),
    );
  const centres = Array.from({ length: SIZE * SIZE }, (_, index) => [((index % SIZE) + 0.5 - SIZE / 2) / UNIT, (SIZE / 2 - (Math.floor(index / SIZE) + 0.5)) / UNIT] as const);
  /** The mask of the pixel centres inside `polygon`, with `?` where a centre is within `band` of its outline. */
  const covered = (polygon: Polygon, band = 0): string[] =>
    Array.from({ length: SIZE }, (_, row) =>
      Array.from({ length: SIZE }, (_, column) => {
        const [x, y] = centres[row * SIZE + column]!;
        return band > 0 && distanceTo(polygon, x, y) <= band ? "?" : inside(polygon, x, y) ? "#" : ".";
      }).join(""),
    );
  /** `drawn` with `expected`'s `?` copied in: the picture outside the band. */
  const outsideBand = (drawn: string[], expected: string[]): string[] => drawn.map((line, row) => Array.from(line, (char, column) => (expected[row]![column] === "?" ? "?" : char)).join(""));
  const extents = (lines: string[]) => {
    const rows = lines.flatMap((line, row) => (line.includes("#") ? [row] : []));
    const columns = Array.from({ length: SIZE }, (_, column) => column).filter((column) => lines.some((line) => line[column] === "#"));
    return { columns: [columns[0], columns.at(-1)], rows: [rows[0], rows.at(-1)] };
  };
  /** Where the ellipse's outline is: x −0.5..0.5 (columns 28..35), y −1..1 (rows 24..39). */
  const ELLIPSE_EXTENTS = { columns: [28, 35], rows: [24, 39] };
  const red = (bytes: Uint8Array, x: number, y: number): number => at(bytes, x, y)[0]!;

  it("stretches the ball along its own axes, then turns it: the outline is the ellipse's, pixel for pixel", async () => {
    await requireDawn();
    const expected = covered(outline(inOwnFrame(STRETCH)));
    // No pixel centre lies so near the outline that rasterising could take either side.
    expect(Math.min(...centres.map(([x, y]) => distanceTo(outline(inOwnFrame(STRETCH)), x, y)))).toBeGreaterThan(1e-3);
    const drawn = mask(await render(scene({ select: "ball", source: ball([0, 0]), geometry: PER_AXIS })));
    expect(drawn).toEqual(expected);
    expect(extents(drawn)).toEqual(ELLIPSE_EXTENTS);
    // The value still multiplies, per axis: Size 0.5 times a stretch of (4, 2, 1) is the same ellipsoid.
    expect(mask(await render(scene({ select: "ball", source: ball([0, 0], "vec3f(4.0, 2.0, 1.0)"), geometry: { ...TURNED, scale: mapped("stretch", 0.5) } })))).toEqual(expected);
    // The wire cut: an f32 on Size's map is the round ball of radius 1/2.
    expect(mask(await render(scene({ select: "ball", source: ball([0, 0]), geometry: UNIFORM })))).toEqual(covered(outline(inOwnFrame([1, 1, 1]))));
    // And the order is what the picture shows: stretched after the turn it would lie across.
    expect(covered(outline(inWorldFrame(STRETCH)))).not.toEqual(expected);
  }, 180_000);

  it("is lit as the ellipsoid it is: Lambert, the Normal and the Depth outputs at its vertices take the inverse transpose", async () => {
    await requireDawn();
    /* At (1/16, 1/16) the vertices on the ball's four meridians land on pixel centres: its own
       +X meridian at rings k = 2, 4 … 14 (k/32 from the axis) is world (1/16, 1/16 + k/16), its
       +Y meridian at k = 4, 8, 12 is (1/16 − k/32, 1/16). A fragment there has that vertex's
       normal exactly. The ellipsoid's normal at the image of the sphere's point n is
       R·S⁻¹·n made unit: the inverse transpose of R·S. Scaled like a position instead, R·S·n,
       it would be another direction, and the claims below tell the two apart. */
    const PLACE = [1 / 16, 1 / 16] as const;
    const unit = (v: Vec3): Vec3 => {
      const length = Math.hypot(...v);
      return [v[0] / length, v[1] / length, v[2] / length];
    };
    const MERIDIANS: ReadonlyArray<readonly [number, readonly number[]]> = [
      [0, [2, 4, 6, 8, 10, 12, 14]],
      [8, [4, 8, 12]],
      [16, [2, 4, 6, 8, 10, 12, 14]],
      [24, [4, 8, 12]],
    ];
    const samples = MERIDIANS.flatMap(([j, rings]) =>
      rings.map((k) => {
        const [c, s] = aroundZ(j);
        const r = k / 32;
        const local: Vec3 = [r * c, r * s, Math.sqrt(0.25 - r * r)];
        const world = inOwnFrame(STRETCH)(local);
        const n: Vec3 = [2 * local[0], 2 * local[1], 2 * local[2]];
        return {
          label: `meridian ${j * 11.25}°, ring ${k}`,
          x: PLACE[0] + world[0],
          y: PLACE[1] + world[1],
          normal: unit([-n[1] / STRETCH[1], n[0] / STRETCH[0], n[2] / STRETCH[2]]),
          asPosition: unit(inOwnFrame(STRETCH)(n)),
        };
      }),
    );
    // Every sample is a pixel centre.
    for (const sample of samples) expect([sample.label, Number.isInteger(sample.x * UNIT - 0.5), Number.isInteger(sample.y * UNIT - 0.5)]).toEqual([sample.label, true, true]);

    /* The default lambert (0.8) under ambient 0.25 and a sun of 0.75 travelling (−1, −2, −2):
       0.8 × (0.25 + 0.75 × N·L), N·L > 0 at every sample. An 8-bit value is the nearest
       quantum, and either neighbour where the value is a tie to within f32's reach. */
    const L = unit([1, 2, 2]);
    const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const lambert = (normal: Vec3): number => 255 * 0.8 * (0.25 + 0.75 * Math.max(0, dot(normal, L)));
    const nearest = (value: number): number[] => (Math.abs(value - Math.floor(value) - 0.5) < 1e-2 ? [Math.floor(value), Math.floor(value) + 1] : [Math.round(value)]);
    // The claim can tell the two normals apart: at every sample they are two quanta or more apart.
    for (const sample of samples) expect([sample.label, Math.abs(lambert(sample.normal) - lambert(sample.asPosition)) >= 2]).toEqual([sample.label, true]);

    const lit = (render: Parameters, geometry: Parameters = PER_AXIS) =>
      scene({
        select: "ball",
        source: ball(PLACE),
        geometry: { ...geometry, material: "" },
        extra: { nodes: [node("key", "light", { kind: "directional", direction: [-1, -2, -2], intensity: 0.75, color: [1, 1, 1, 1] }, "light_key")], lights: "light_key" },
        render: { ambientColor: [1, 1, 1, 1], ambientIntensity: 0.25, ...render },
      });
    const shaded = await render(lit({}));
    const normals = await render(lit({ normalOutput: true }), "normal");
    for (const sample of samples) {
      expect([sample.label, nearest(lambert(sample.normal)).includes(red(shaded, sample.x, sample.y))]).toEqual([sample.label, true]);
      // The Normal output: n·0.5 + 0.5 per channel, and the file's roughness 0.6 in a.
      const encoded = at(normals, sample.x, sample.y);
      expect([sample.label, sample.normal.map((value, channel) => nearest((value * 0.5 + 0.5) * 255).includes(encoded[channel]!)), encoded[3]]).toEqual([sample.label, [true, true, true], 153]);
    }

    /* The Depth output at the front pole, the centre pixel: 0.25 in front of the origin, 4.75
       from the eye of a lens whose far plane is 100 → 12. The round ball's pole is 0.5 out → 11. */
    expect(red(await render(lit({ depthOutput: true }), "depth"), ...PLACE)).toBe(12);
    expect(red(await render(lit({ depthOutput: true }, UNIFORM), "depth"), ...PLACE)).toBe(11);
  }, 240_000);

  it("casts the ellipse's shadow, from a directional light, a spot and a point light", async () => {
    await requireDawn();
    /* The ball casts only (Shadow Only) onto a wall at z = −2, and the Render's Shadow output is
       the lit pass's own shadow test there: red 255 in shadow, 0 lit. */
    const cast = (light: Parameters, geometry: Parameters = PER_AXIS) =>
      scene({
        select: "ball",
        source: ball([0, 0]),
        geometry: { ...geometry, material: "", shadowOnly: true },
        extra: {
          nodes: [
            node("grid", "pointGrid", { cols: 2, rows: 2, count: 4 }, "grid_wall"),
            node("wall", "geometry", { mode: "surface", objectScale: [4, 4, 1], translate: [0, 0, -2] }, "geometry_wall"),
            node("key", "light", { color: [1, 1, 1, 1], intensity: 1, shadows: true, shadowSoftness: 0, ...light }, "light_key"),
          ],
          edges: [edge("w1", "grid", "wall", "points")],
          lights: "light_key",
        },
        render: { ambientColor: [1, 1, 1, 1], ambientIntensity: 0.5, scenes: "geometry_wall geometry_instances", shadowOutput: true },
      });

    /* DIRECTIONAL, travelling −Z: the shadow is the outline seen down Z, the camera's own. Its
       map is twice the output, 128 texels over the volume's 2 × 1.25, and a receiver reads the
       texel `floor(uv × 127)`, whose centre is within 1.4 texels of it on each axis: a pixel
       centre within two texels of the outline may fall either side, and is all that is not
       compared. None of the four extreme pixels is among them, so the extents are exact. */
    const EXTENT = 1.25;
    const band = 2 * ((2 * EXTENT) / (2 * SIZE));
    const expected = covered(outline(inOwnFrame(STRETCH)), band);
    const shadow = mask(await render(cast({ kind: "directional", direction: [0, 0, -1], shadowExtent: EXTENT }), "shadow"));
    expect(outsideBand(shadow, expected)).toEqual(expected);
    expect(extents(shadow)).toEqual(ELLIPSE_EXTENTS);
    expect(extents(expected.map((line) => line.replaceAll("?", ".")))).toEqual(ELLIPSE_EXTENTS);
    // The wire cut: inside the ellipse and outside the round ball's disc, (1/16, 13/16) is lit under an f32 Size.
    expect(red(await render(cast({ kind: "directional", direction: [0, 0, -1], shadowExtent: EXTENT }, UNIFORM), "shadow"), 1 / 16, 13 / 16)).toBe(0);

    /* A SPOT and a POINT light at (0, 0, 1), aimed down −Z. The ellipsoid's shadow on the wall
       reaches about ±1.55 across and ±3.10 up (the tangent rays from the light to an ellipse of
       half-axes 0.5 or 1 by 0.25, each carried to z = −2); stretched in the world's frame it
       would reach ±3.10 across, and the round ball's reaches 1.73 every way. (1/16, 2 7/16) is
       in the first alone, (2 7/16, 1/16) in the second alone, both more than three texels of
       either map from every outline. */
    const UP = [1 / 16, 39 / 16] as const;
    const ACROSS = [39 / 16, 1 / 16] as const;
    for (const light of [
      { kind: "spot", position: [0, 0, 1], direction: [0, 0, -1], cone: 100, shadowExtent: 6 },
      { kind: "point", position: [0, 0, 1], shadowExtent: 6 },
    ]) {
      const matte = await render(cast(light), "shadow");
      expect([light.kind, red(matte, 1 / 16, 1 / 16), red(matte, ...UP), red(matte, ...ACROSS)]).toEqual([light.kind, 255, 255, 0]);
      const round = await render(cast(light, UNIFORM), "shadow");
      expect([light.kind, red(round, 1 / 16, 1 / 16), red(round, ...UP), red(round, ...ACROSS)]).toEqual([light.kind, 255, 0, 0]);
    }
  }, 300_000);

  it("shows the same ellipse in the mirror plane's picture", async () => {
    await requireDawn();
    // A mirror two units behind the ball, facing it: seen straight on, the image of a point lands on that point's own pixel.
    const mirrored = (geometry: Parameters) =>
      scene({ select: "ball", source: ball([0, 0]), geometry, render: { mirrorPlane: true, mirrorPoint: [0, 0, -2], mirrorNormal: [0, 0, 1], mirrorOutput: true } });
    expect(mask(await render(mirrored(PER_AXIS), "mirror"))).toEqual(covered(outline(inOwnFrame(STRETCH))));
    expect(mask(await render(mirrored(UNIFORM), "mirror"))).toEqual(covered(outline(inOwnFrame([1, 1, 1]))));
  }, 180_000);

  it("draws what it drew where nothing sizes per axis, byte for byte", async () => {
    await requireDawn();
    // A lit, shadowed stage: the turned ball under an f32 Size, and under Size's value alone.
    const stage = (geometry: Parameters) =>
      scene({
        select: "ball",
        source: ball([0, 0]),
        geometry: { ...geometry, material: "" },
        extra: {
          nodes: [
            node("grid", "pointGrid", { cols: 2, rows: 2, count: 4 }, "grid_wall"),
            node("wall", "geometry", { mode: "surface", objectScale: [4, 4, 1], translate: [0, 0, -2] }, "geometry_wall"),
            node("key", "light", { kind: "directional", direction: [-1, -0.5, -1], intensity: 0.5, color: [1, 1, 1, 1], shadows: true, shadowExtent: 4 }, "light_key"),
          ],
          edges: [edge("w1", "grid", "wall", "points")],
          lights: "light_key",
        },
        render: { ambientColor: [1, 1, 1, 1], ambientIntensity: 0.5, scenes: "geometry_wall geometry_instances" },
      });
    const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
    expect({ f32: digest(await render(stage(UNIFORM))), value: digest(await render(stage({ ...TURNED, scale: 0.75 }))) }).toEqual(PICTURE_WITHOUT_PER_AXIS);
  }, 180_000);
});

/**
 * The T1929b stage above as main drew it before T1929b. RE-TAKEN ON PURPOSE BY T1967b and B313
 * (2026-12-02): the sun casts at its default Shadow Softness 2, whose kernel is now the box
 * centred where the fragment falls in the map (a continuous penumbra, not one value a texel),
 * and whose bias covers a plane's own depth over the kernel's reach on this coarse map. The two
 * digests are this engine's, taken with no change to the per-axis code. Before: f32
 * 150bbd1fb9ff1417, value bb2fe5d9d2f98c77.
 */
const PICTURE_WITHOUT_PER_AXIS = { f32: "685b4d90f63800b7", value: "105eef949b54f401" };
