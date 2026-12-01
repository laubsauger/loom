import type { GraphDocument } from "../../../domain/types/graph.ts";
import { CASTERS_GLB } from "../../../nodes/definitions/shadow-casters.fixture.ts";
import { prepareMesh } from "../../../points/mesh.ts";

/**
 * T1916b — ONE RENDER OF EVERY KIND OF DRAW, for the tests of where a device render pass
 * ends (no GPU here: `merged-multisample-runs.test.ts` reads its plan and
 * `merged-multisample-runs.gpu.test.ts` its pictures, so the two talk about one scene).
 *
 * Nine geometries, in the order the Render is given them:
 *
 *   floor   a grid Surface on y = 0
 *   wall    a grid Surface standing behind, under a Material · PBR
 *   box     a mesh Surface (the caster fixture's box)
 *   slabs   MESH INSTANCES of the fixture's lid, four of them
 *   cubes   primitive instances, boxes
 *   hair    LINES under a Material · Hair, twelve strips of five points
 *   glow    a grid Surface with Blend: Additive (drawn last, T1411b)
 *   pane    a grid Surface under a Material · Glass (drawn after the opaques, T725)
 *   dust    points
 *
 * Every pointset comes through a Point Kernel, so each is a buffer PAIR with a swap of its
 * own, and every kernel MOVES its points with the frame index: the half a draw reads this
 * frame and the half it read last frame hold different points, so a draw that read the
 * wrong one is a different picture. A casting sun and a point lamp; the Depth, Normal,
 * Albedo and Shadow outputs are on.
 */

type Parameters = Record<string, unknown>;

const node = (id: string, type: string, parameters: Parameters = {}) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id });
const edge = (from: string, to: string, port: string) => ({ id: `e_${from}_${to}_${port}`, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });

const POSITION = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
/** A kernel whose `body` assigns `q.position` from `p` (a grid's point), `i` (the slot) and `t` (the frame index). */
const kernel = (body: string): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let i = f32(ctx.index);
  let t = f32(ctx.frameIndex);
  ${body}
  return q;
}`;

/** A Mesh File In is sized by the facts of its file (vertices, triangles): measured, never typed. */
const facts = (select: string, frame: "world" | "object"): Parameters => {
  const prepared = prepareMesh(CASTERS_GLB, select, {}, "", frame);
  if (prepared === null) throw new Error(`the caster fixture has no "${select}"`);
  return { ...prepared.facts };
};

export const MIXED_ROLES = ["floor", "wall", "box", "slabs", "cubes", "hair", "glow", "pane", "dust"] as const;
export type MixedRole = (typeof MIXED_ROLES)[number];

/** The Mesh File In ids, for a harness's `meshes`. */
export const MIXED_MESHES: Readonly<Record<string, Uint8Array>> = { mesh_box: CASTERS_GLB, mesh_slab: CASTERS_GLB };

export interface MixedScene {
  /** The Render's parameters over the scene's own (Antialias, an output switched off). */
  readonly render?: Parameters;
  /** Leave these geometries out of the Render's Scenes. */
  readonly without?: ReadonlyArray<MixedRole>;
}

export function mixedScene(options: MixedScene = {}): GraphDocument {
  const scenes = MIXED_ROLES.filter((role) => options.without?.includes(role) !== true).map((role) => `geometry_${role}`);
  const nodes = [
    node("grid_floor", "pointGrid", { cols: 9, rows: 9, count: 81, sizeX: 8, sizeY: 8 }),
    node("kernel_floor", "pointKernel", { capacity: 81, attributes: POSITION, kernel: kernel("q.position = vec3f(p.position.x, 0.02 * sin(t + p.position.x), p.position.y);") }),
    node("geometry_floor", "geometry", { mode: "surface" }),

    node("grid_wall", "pointGrid", { cols: 9, rows: 5, count: 45, sizeX: 8, sizeY: 3 }),
    node("kernel_wall", "pointKernel", { capacity: 45, attributes: POSITION, kernel: kernel("q.position = vec3f(p.position.x + 0.05 * t, p.position.y + 1.5, -2.5);") }),
    node("material_wall", "materialPbr", { color: [0.8, 0.5, 0.3, 1], metallic: 0, roughness: 0.6 }),
    node("geometry_wall", "geometry", { mode: "surface", material: "material_wall" }),

    node("mesh_box", "meshFileIn", { select: "box", ...facts("box", "world") }),
    node("material_box", "materialPhong", { color: [0.3, 0.6, 0.9, 1] }),
    node("geometry_box", "geometry", { mode: "surface", material: "material_box" }),

    node("mesh_slab", "meshFileIn", { select: "lid", frame: "object", ...facts("lid", "object") }),
    node("kernel_slabs", "pointKernel", { capacity: 4, attributes: POSITION, kernel: kernel("q.position = vec3f(-2.4 + i * 1.6, 0.5 + 0.1 * t, 1.2);") }),
    node("material_slabs", "materialPbr", { color: [0.9, 0.9, 0.2, 1], metallic: 0.5, roughness: 0.4 }),
    node("geometry_slabs", "geometry", { mode: "instances", shape: "mesh", material: "material_slabs" }),

    node("kernel_cubes", "pointKernel", { capacity: 6, attributes: POSITION, kernel: kernel("q.position = vec3f(-2.5 + i, 0.3, 2.2 - 0.08 * t);") }),
    node("geometry_cubes", "geometry", { mode: "instances", shape: "box", scale: 0.3 }),

    node("kernel_hair", "pointKernel", { capacity: 60, attributes: POSITION, kernel: kernel("let strip = floor(i / 5.0); let k = i - strip * 5.0;\n  q.position = vec3f(-1.65 + strip * 0.3 + 0.03 * k * t, 1.6 + k * 0.3, 0.4 + 0.1 * k);") }),
    node("topology_hair", "pointTopology", { connectivity: "strips", cols: 5, rows: 12 }),
    node("material_hair", "materialHair", { color: [0.6, 0.35, 0.2, 1] }),
    node("geometry_hair", "geometry", { mode: "lines", material: "material_hair", scale: 0.04 }),

    node("grid_glow", "pointGrid", { cols: 3, rows: 3, count: 9, sizeX: 1.5, sizeY: 1.5 }),
    node("kernel_glow", "pointKernel", { capacity: 9, attributes: POSITION, kernel: kernel("q.position = vec3f(p.position.x + 2.2 - 0.06 * t, p.position.y + 1.4, 1.6);") }),
    node("material_glow", "materialPhong", { color: [0.4, 0.1, 0.5, 1] }),
    node("geometry_glow", "geometry", { mode: "surface", material: "material_glow", blend: "additive" }),

    node("grid_pane", "pointGrid", { cols: 3, rows: 3, count: 9, sizeX: 2, sizeY: 2 }),
    node("kernel_pane", "pointKernel", { capacity: 9, attributes: POSITION, kernel: kernel("q.position = vec3f(p.position.x - 0.4 + 0.07 * t, p.position.y + 1.3, 2.6);") }),
    node("material_pane", "materialGlass", {}),
    node("geometry_pane", "geometry", { mode: "surface", material: "material_pane" }),

    node("kernel_dust", "pointKernel", { capacity: 24, attributes: POSITION, kernel: kernel("q.position = vec3f(-3.0 + i * 0.26, 2.6 + 0.3 * sin(i * 1.7 + t), 0.8);") }),
    node("material_dust", "materialUnlit", { color: [1, 1, 1, 1] }),
    node("geometry_dust", "geometry", { mode: "points", material: "material_dust", scale: 0.12 }),

    node("camera_shot", "camera", { eye: [0.5, 4, 8], lookAt: [0, 1.2, 0], fov: 45, near: 0.1, far: 40 }),
    node("light_sun", "light", { kind: "directional", direction: [-0.4, -1, -0.5], intensity: 1.2, shadows: true, shadowExtent: 12, shadowSoftness: 0 }),
    node("light_lamp", "light", { kind: "point", position: [2, 3, 3], intensity: 3, color: [1, 0.8, 0.6, 1] }),
    node("render_shot", "render", {
      scenes: scenes.join(" "),
      camera: "camera_shot",
      lights: "light_sun light_lamp",
      background: [0.11, 0.17, 0.23, 1],
      ambientColor: [1, 1, 1, 1],
      ambientIntensity: 0.15,
      depthOutput: true,
      normalOutput: true,
      albedoOutput: true,
      shadowOutput: true,
      ...options.render,
    }),
    node("output_frame", "output", {}),
  ];
  const edges = [
    edge("grid_floor", "kernel_floor", "in"),
    edge("kernel_floor", "geometry_floor", "points"),
    edge("grid_wall", "kernel_wall", "in"),
    edge("kernel_wall", "geometry_wall", "points"),
    edge("mesh_box", "geometry_box", "points"),
    edge("mesh_slab", "geometry_slabs", "mesh"),
    edge("kernel_slabs", "geometry_slabs", "points"),
    edge("kernel_cubes", "geometry_cubes", "points"),
    edge("kernel_hair", "topology_hair", "points"),
    edge("topology_hair", "geometry_hair", "points"),
    edge("grid_glow", "kernel_glow", "in"),
    edge("kernel_glow", "geometry_glow", "points"),
    edge("grid_pane", "kernel_pane", "in"),
    edge("kernel_pane", "geometry_pane", "points"),
    edge("kernel_dust", "geometry_dust", "points"),
    edge("render_shot", "output_frame", "input"),
  ];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}
