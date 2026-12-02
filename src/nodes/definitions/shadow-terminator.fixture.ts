import { encodeFixtureGlb, type FixturePrimitive } from "../../domain/mesh/glb.fixture.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { prepareMesh } from "../../points/mesh.ts";

/**
 * T1961b — the scenes the shadow-terminator claims share (no GPU here; the pictures are
 * `vgpu/shadow-terminator.gpu.test.ts`'s).
 *
 * A BALL: a UV sphere of radius 1 about the origin, 16 segments round its axis (y) and 16
 * rings of vertices between the poles, 512 triangles, every normal the sphere's own (radial):
 * the pom-pom Balloon Cluster's lobe, triangle for triangle. Its facets are chords of the
 * sphere, so the flat triangles lie INSIDE the surface the normals describe. It is drawn
 * three ways, one for each lit chunk that reads a shadow: the mesh itself (Geometry, Surface),
 * one mesh instance at the origin (Instances, Shape Mesh: the balloons' draw), and a GRID of
 * the same 16 rings of 16 points (Surface on a pointset with grid topology, wrapped round the
 * axis, open at the poles; its normals are the grid's own central differences).
 *
 * A FLOOR, a BOX and an L, all FLAT: every face's vertices carry that face's normal (the
 * vertices are split at every edge), so there is no smoother surface than the triangles for
 * a shadow lookup to move to. The floor is the plane y = 0, 12 m square; the box `BOX` a 1 m
 * cube standing on it; the L the three blocks `ELL`, two arms 0.5 m thick meeting at a right
 * angle round a notch that opens toward +x +z (the concave corner is the line x = z = −0.5).
 *
 * The camera is orthographic, so a pixel's centre is a known world ray.
 */
export const BALL = { radius: 1, around: 16, rings: 16 } as const;
export const BALL_TRIANGLES = 2 * BALL.around + 2 * BALL.around * (BALL.rings - 1);

/** The place of ring `ring` (1 to `rings`), segment `segment` of the UV sphere: its unit normal times the radius. */
function ballNormal(ring: number, segment: number): readonly [number, number, number] {
  const theta = (Math.PI * ring) / (BALL.rings + 1);
  const phi = (2 * Math.PI * segment) / BALL.around;
  return [Math.sin(theta) * Math.cos(phi), Math.cos(theta), -Math.sin(theta) * Math.sin(phi)];
}

function uvSphere(): FixturePrimitive {
  const positions: number[] = [0, BALL.radius, 0];
  const normals: number[] = [0, 1, 0];
  for (let ring = 1; ring <= BALL.rings; ring += 1) {
    for (let segment = 0; segment < BALL.around; segment += 1) {
      const n = ballNormal(ring, segment);
      positions.push(n[0] * BALL.radius, n[1] * BALL.radius, n[2] * BALL.radius);
      normals.push(...n);
    }
  }
  positions.push(0, -BALL.radius, 0);
  normals.push(0, -1, 0);
  const south = 1 + BALL.rings * BALL.around;
  const at = (ring: number, segment: number): number => 1 + (ring - 1) * BALL.around + (segment % BALL.around);
  const indices: number[] = [];
  for (let segment = 0; segment < BALL.around; segment += 1) {
    indices.push(0, at(1, segment), at(1, segment + 1));
    for (let ring = 1; ring < BALL.rings; ring += 1) {
      indices.push(at(ring, segment), at(ring + 1, segment), at(ring + 1, segment + 1), at(ring, segment), at(ring + 1, segment + 1), at(ring, segment + 1));
    }
    indices.push(at(BALL.rings, segment), south, at(BALL.rings, segment + 1));
  }
  return { positions, normals, indices, material: 0 };
}

type Vec3 = readonly [number, number, number];
/** An axis-aligned block, its least and greatest corners. */
export type Block = readonly [min: Vec3, max: Vec3];
/** The box: a 1 m cube standing on the floor, in front and to the right of the L. */
export const BOX: Block = [[2, 0, 1], [3, 1, 2]];
/** The L: its corner block, the arm along x, the arm along z. The notch's walls are the arms' inner faces, z = −0.5 and x = −0.5. */
export const ELL: readonly [Block, Block, Block] = [
  [[-1, 0, -1], [-0.5, 1, -0.5]],
  [[-0.5, 0, -1], [1, 1, -0.5]],
  [[-1, 0, -0.5], [-0.5, 1, 1]],
];
export const FLOOR_HALF = 6;

interface Faces {
  readonly positions: number[];
  readonly normals: number[];
  readonly indices: number[];
}
/** One flat quad, its four corners counter-clockwise seen from the side `normal` points to. */
function quad(corners: readonly [Vec3, Vec3, Vec3, Vec3], normal: Vec3, into: Faces): void {
  const first = into.positions.length / 3;
  for (const corner of corners) {
    into.positions.push(...corner);
    into.normals.push(...normal);
  }
  into.indices.push(first, first + 1, first + 2, first, first + 2, first + 3);
}
/** A block, flat: each face its own four vertices; `skip` leaves out the faces another block shares. */
function blockFaces([[x0, y0, z0], [x1, y1, z1]]: Block, into: Faces, skip: ReadonlyArray<string> = []): void {
  const faces: Array<[string, readonly [Vec3, Vec3, Vec3, Vec3], Vec3]> = [
    ["+x", [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]], [1, 0, 0]],
    ["-x", [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], [-1, 0, 0]],
    ["+y", [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]], [0, 1, 0]],
    ["-y", [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]], [0, -1, 0]],
    ["+z", [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1]],
    ["-z", [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]], [0, 0, -1]],
  ];
  for (const [name, corners, normal] of faces) if (!skip.includes(name)) quad(corners, normal, into);
}
function flat(build: (into: Faces) => void): FixturePrimitive {
  const into: Faces = { positions: [], normals: [], indices: [] };
  build(into);
  return { ...into, material: 0 };
}

export const SHADOW_TERMINATOR_GLB = encodeFixtureGlb({
  materials: [{ name: "white", baseColor: [1, 1, 1, 1] }],
  nodes: [
    { name: "ball", mesh: [uvSphere()] },
    { name: "floor", mesh: [flat((into) => quad([[-FLOOR_HALF, 0, FLOOR_HALF], [FLOOR_HALF, 0, FLOOR_HALF], [FLOOR_HALF, 0, -FLOOR_HALF], [-FLOOR_HALF, 0, -FLOOR_HALF]], [0, 1, 0], into))] },
    { name: "box", mesh: [flat((into) => blockFaces(BOX, into))] },
    // The squares the L's blocks share are left out, so the solid is closed.
    { name: "ell", mesh: [flat((into) => (blockFaces(ELL[0], into, ["+x", "+z"]), blockFaces(ELL[1], into, ["-x"]), blockFaces(ELL[2], into, ["-z"])))] },
  ],
});

type Parameters = Record<string, unknown>;
const node = (id: string, type: string, parameters: Parameters) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id });
const edge = (id: string, from: string, to: string, port: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });
const meshNode = (id: string, select: string) => {
  const facts = prepareMesh(SHADOW_TERMINATOR_GLB, select, {}, "", "world")?.facts;
  if (facts === undefined) throw new Error(`the fixture has no "${select}"`);
  return node(id, "meshFileIn", { select, frame: "world", ...facts });
};
const ATTRIBUTES = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
/** One point at the origin: the instance's place. */
const ORIGIN_KERNEL = "fn process(p: Point, ctx: PointCtx) -> Point {\n  var q = p;\n  q.position = vec3f(0.0, 0.0, 0.0);\n  return q;\n}";
/** The grid ball: point i is ring i / 16 + 1, segment i % 16, the mesh's own vertex. */
const GRID_KERNEL = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let ring = f32(ctx.index / ${BALL.around}u + 1u);
  let segment = f32(ctx.index % ${BALL.around}u);
  let theta = 3.14159265358979 * ring / ${BALL.rings + 1}.0;
  let phi = 6.28318530717959 * segment / ${BALL.around}.0;
  q.position = ${BALL.radius}.0 * vec3f(sin(theta) * cos(phi), cos(theta), -sin(theta) * sin(phi));
  return q;
}`;

export const SHADOW_TERMINATOR_NODES = ["mesh_ball", "mesh_floor", "mesh_box", "mesh_ell"] as const;
/** The meshes a headless render of a scene needs. */
export const SHADOW_TERMINATOR_MESHES: Readonly<Record<string, Uint8Array>> = Object.fromEntries(SHADOW_TERMINATOR_NODES.map((id) => [id, SHADOW_TERMINATOR_GLB]));

export type BallDraw = "surface" | "instance" | "grid";

export interface ShadowTerminatorScene {
  /** The Lights, each a Light's parameters. */
  readonly lights: ReadonlyArray<Parameters>;
  /** The ball, and how it is drawn: the mesh itself, one mesh instance at the origin, or the grid of its rings. */
  readonly ball?: BallDraw;
  /** The floor, the box and the L. */
  readonly flat?: boolean;
  readonly camera: Parameters;
}

export function shadowTerminatorScene(options: ShadowTerminatorScene): GraphDocument {
  const ball = options.ball;
  const scenes = [...(ball === undefined ? [] : ["geometry_ball"]), ...(options.flat === true ? ["geometry_floor", "geometry_box", "geometry_ell"] : [])];
  const nodes = [
    ...SHADOW_TERMINATOR_NODES.map((id) => meshNode(id, id.slice("mesh_".length))),
    node("kernel_ball", "pointKernel", { capacity: 1, seed: 1, group: "", attributes: ATTRIBUTES, kernel: ORIGIN_KERNEL, value1: 0, value2: 0, value3: 0, value4: 0 }),
    node("kernel_ballgrid", "pointKernel", { capacity: BALL.around * BALL.rings, seed: 1, group: "", attributes: ATTRIBUTES, kernel: GRID_KERNEL, value1: 0, value2: 0, value3: 0, value4: 0 }),
    node("topology_ballgrid", "pointTopology", { connectivity: "grid", cols: BALL.around, rows: BALL.rings, wrapU: true }),
    node("geometry_ball", "geometry", ball === "instance" ? { mode: "instances", shape: "mesh", scale: BALL.radius } : { mode: "surface" }),
    node("geometry_floor", "geometry", { mode: "surface" }),
    node("geometry_box", "geometry", { mode: "surface" }),
    node("geometry_ell", "geometry", { mode: "surface" }),
    node("camera_shot", "camera", { ortho: true, near: 0.1, far: 40, ...options.camera }),
    ...options.lights.map((parameters, index) => node(`light_c${index}`, "light", { color: [1, 1, 1, 1], ...parameters })),
    node("render_shot", "render", {
      shading: "loom",
      scenes: scenes.join(" "),
      camera: "camera_shot",
      lights: options.lights.map((_, index) => `light_c${index}`).join(" "),
      ambientColor: [1, 1, 1, 1],
      ambientIntensity: 0,
      background: [0, 0, 0, 1],
    }),
    node("output_frame", "output", {}),
  ];
  const edges = [
    ...(ball === "instance"
      ? [edge("e_ball_points", "kernel_ball", "geometry_ball", "points"), edge("e_ball_mesh", "mesh_ball", "geometry_ball", "mesh")]
      : ball === "grid"
        ? [edge("e_grid_points", "kernel_ballgrid", "topology_ballgrid", "points"), edge("e_grid", "topology_ballgrid", "geometry_ball", "points")]
        : [edge("e_ball", "mesh_ball", "geometry_ball", "points")]),
    edge("e_floor", "mesh_floor", "geometry_floor", "points"),
    edge("e_box", "mesh_box", "geometry_box", "points"),
    edge("e_ell", "mesh_ell", "geometry_ell", "points"),
    edge("e_out", "render_shot", "output_frame", "input"),
  ];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}
