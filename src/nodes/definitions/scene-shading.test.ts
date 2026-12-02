import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { lampsScene } from "./light-points.fixture.ts";
import { authoredPoints, compileCurveGraph, curveEdge, curveGraph, curveNode } from "./curve-test-support.ts";
import { renderNode } from "./scene.ts";
import { shadowMeshScene, SUN_AT_WALL, LAMP_AT_WALL } from "./shadow-mesh.fixture.ts";

/**
 * T1940b — THE RENDER'S SHADING IN ITS TEXTS, and the file that does not say it.
 *
 * Loom is the shading every Render had, and its programs are the ones it had, to the byte:
 * every lit path a Render has (each material model on a Surface, the four surface lobes, primitive
 * and mesh instances, a projector, the light table's rows, the Hair model on Lines), digested
 * pass by pass and held to what main compiled before this row. Physical is the same text with
 * one factor, 1/π, on each term a light lights the way a matte surface is lit, and on no other.
 */

type Render = Record<string, unknown>;
type Scene = (render: Render) => GraphDocument;

/** A card under a casting sun and a lamp that does not cast (a row of the light table), in the material given. */
const card =
  (material?: readonly [string, Record<string, unknown>]): Scene =>
  (render) =>
    curveGraph(
      [
        authoredPoints("kernel_card", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node,
        curveNode("topology_card", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
        ...(material === undefined ? [] : [curveNode("material_card", material[0], material[1])]),
        curveNode("geometry_card", "geometry", { mode: "surface", ...(material === undefined ? {} : { material: "material_card" }) }),
        curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 10 }),
        curveNode("light_key", "light", { kind: "directional", direction: [0.3, -0.2, -1], intensity: 1, shadows: true, shadowExtent: 3 }),
        curveNode("light_fill", "light", { kind: "point", position: [1, 1, 2], intensity: 2 }),
        curveNode("render_shot", "render", { scenes: "geometry_card", camera: "camera_shot", lights: "light_key light_fill", background: [0, 0, 0, 1], ...render }),
        curveNode("output_probe", "output"),
      ],
      [curveEdge(["kernel_card", "out"], ["topology_card", "points"]), curveEdge(["topology_card", "out"], ["geometry_card", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
    );

/** Boxes at four points, primitive instances, under the same two lights (both blocks: an instanced draw has no table). */
const boxes =
  (material?: readonly [string, Record<string, unknown>]): Scene =>
  (render) =>
    curveGraph(
      [
        authoredPoints("kernel_boxes", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node,
        ...(material === undefined ? [] : [curveNode("material_boxes", material[0], material[1])]),
        curveNode("geometry_boxes", "geometry", { mode: "instances", shape: "box", scale: 0.3, ...(material === undefined ? {} : { material: "material_boxes" }) }),
        curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
        curveNode("light_key", "light", { kind: "directional", direction: [0.3, -0.2, -1], intensity: 1, shadows: true, shadowExtent: 3 }),
        curveNode("light_fill", "light", { kind: "point", position: [1, 1, 2], intensity: 2 }),
        curveNode("render_shot", "render", { scenes: "geometry_boxes", camera: "camera_shot", lights: "light_key light_fill", background: [0, 0, 0, 1], ...render }),
        curveNode("output_probe", "output"),
      ],
      [curveEdge(["kernel_boxes", "out"], ["geometry_boxes", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
    );

/** One line of three points under the Hair model with every lobe, lit by a casting sun. */
const hair: Scene = (render) =>
  curveGraph(
    [
      authoredPoints("kernel_lines", [[-0.5, 0, 0], [0, 0, 0], [0.5, 0, 0]]).node,
      curveNode("topology_lines", "pointTopology", { connectivity: "strips", cols: 3, rows: 1 }),
      curveNode("material_coat", "materialHair", { lobes: "full" }),
      curveNode("geometry_lines", "geometry", { mode: "lines", material: "material_coat" }),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
      curveNode("light_key", "light", { kind: "directional", shadows: true }),
      curveNode("render_shot", "render", { scenes: "geometry_lines", camera: "camera_shot", lights: "light_key", ...render }),
      curveNode("output_probe", "output"),
    ],
    [curveEdge(["kernel_lines", "out"], ["topology_lines", "points"]), curveEdge(["topology_lines", "out"], ["geometry_lines", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
  );

/** The rings as mesh instances in PBR before a wall, a sun and a casting lamp, and a Projector throwing at them. */
const rings: Scene = (render) => {
  const scene = shadowMeshScene({ geometry: { material: "material_rings" }, lights: [SUN_AT_WALL, LAMP_AT_WALL], projector: { eye: [0, 0, 5], lookAt: [0, 0, 0], brightness: 2, occlusion: true }, render }) as unknown as GraphDocument & { nodes: Record<string, GraphNode> };
  return { ...scene, nodes: { ...scene.nodes, material_rings: curveNode("material_rings", "materialPbr", { color: [0.2, 0.4, 0.9, 1], roughness: 0.3 }) } } as GraphDocument;
};

const SCENES: ReadonlyArray<readonly [string, Scene]> = [
  ["lambert surface", card()],
  ["phong surface", card(["materialPhong", {}])],
  ["pbr surface", card(["materialPbr", { color: [0.6, 0.3, 0.2, 1], roughness: 0.4 }])],
  ["pbr surface, every lobe", card(["materialPbr", { color: [0.6, 0.3, 0.2, 1], roughness: 0.4, sheenLobe: true, fibreLobe: true, fibreLobeTangent: "u", wrapLobe: true, transmissionLobe: true }])],
  ["lambert boxes", boxes()],
  ["phong boxes", boxes(["materialPhong", {}])],
  ["pbr boxes", boxes(["materialPbr", { color: [0.6, 0.3, 0.2, 1], roughness: 0.4 }])],
  ["hair lines", hair],
  ["pbr rings and a projector", rings],
  ["light table rows", (render) => lampsScene({ render })],
];

/** Every program a compiled scene draws with, in pass order: the lit draws' texts, by pass. */
function programs(graph: GraphDocument): ReadonlyArray<readonly [string, string]> {
  const plan = compileCurveGraph(graph, 64);
  const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
  if (refused.length > 0) throw new Error(refused.join(" | "));
  return plan.passes.flatMap((pass) => ("shader" in pass && pass.shader !== undefined ? [[pass.id, String(pass.shader)] as const] : []));
}
const digest = (texts: ReadonlyArray<readonly [string, string]>): string =>
  createHash("sha256")
    .update(texts.map(([id, text]) => `${id}\u0001${text}`).join("\u0000"))
    .digest("hex")
    .slice(0, 16);

/**
 * The scenes' programs as main compiled them at 29f6625e, the commit T1940b started from, each
 * one SHA-256 over every pass's id and text: a Render with no Shading, which was Loom's.
 *
 * T1961b (2026-12-02) re-took the five whose lit draw of triangles reads a casting light's
 * shadow: it reads it on the triangle's smooth patch now (three rows of the tangent plane from
 * the vertex stage, the lookup moved in the light's block). The boxes, the lines and the table
 * rows did not move. Before: lambert surface b6b72cb36b493ecd, phong surface e1d397a6637e39f6,
 * pbr surface 9d45139f9c166dc8, pbr surface every lobe ead059937020407f, pbr rings and a
 * projector 4d033b23434bd398.
 *
 * T1967b and B313 (2026-12-02) re-took the nine that read a casting light's shadow: the shadow kernel is the box centred where the fragment falls in the map, its outer ring weighted by the sub-texel fraction, and a lamp's (and a coarse sun's) bias covers a plane's own depth over the kernel's reach
 * (a line under the Hair model keeps its old slope term, and moved for the kernel). The table
 * rows did not move. Before: lambert surface 9960dd30cbbb7d82, phong surface 80f2300a8c3f13e7,
 * pbr surface 3356fb5f263c7d2c, pbr surface every lobe 5f67b1a971af6847, lambert boxes
 * bb08f4cc1bbb1553, phong boxes c5c703375585396c, pbr boxes 8a2f972c6d103d22, hair lines
 * abaadb1bda40e8a7, pbr rings and a projector 4f3a38e67b1b2ee8.
 *
 * B311 (2026-12-02) re-took the one that draws a file mesh's surface rows: a roughness or
 * metallic below 0 (a file object with no material) reads the material's. Before: pbr rings and
 * a projector 8308ff64e6cb4af2.
 */
const BEFORE_SHADING: Readonly<Record<string, string>> = {
  "lambert surface": "d5100c535d5debd8",
  "phong surface": "0e3c067900d5adc9",
  "pbr surface": "b8b76aaca72297ca",
  "pbr surface, every lobe": "814b0a611ce3d04d",
  "lambert boxes": "f8bda3e4abdad139",
  "phong boxes": "f87034e540ae2c54",
  "pbr boxes": "81c02457ac7718e4",
  "hair lines": "591c54cec6840ddd",
  "pbr rings and a projector": "4b758bcb8a197347",
  "light table rows": "dcd9fd3552567205",
};

const LOOM = { shading: "loom" };
const PHYSICAL = { shading: "physical" };
const FACTOR = " * 0.318309886";

describe("T1940b: Loom is the text every Render had", () => {
  it("the same programs, pass by pass, as main before Shading, on every lit path", () => {
    const now = Object.fromEntries(SCENES.map(([name, scene]) => [name, digest(programs(scene(LOOM)))]));
    expect(now).toEqual(BEFORE_SHADING);
  });
});

describe("T1940b: Physical is Loom with 1/π on each matte term a light lights, and on nothing else", () => {
  /** What a light adds the way a matte surface is lit: the diffuse of every model, wrap, transmission, the Hair model's scatter, a projector's throw, and a Phong highlight with its diffuse. */
  const MATTE = [
    /^lit \+= albedo\.rgb \* radiance \* (lambert|wrapLambert|max\(facing, 0\.0\))/,
    /^lit \+= transmission \* radiance \* max\(-facing, 0\.0\)/,
    /^lit \+= params\.specular\.rgb \* radiance \* highlight/,
    /^lit \+= albedo\.rgb \* cookie \*/,
    /^lit \+= radiance \* hairRootShade \* \(/,
  ];
  for (const [name, scene] of SCENES) {
    it(`${name}: the texts differ by the factor alone, and it stands on every matte line a light adds and on no other`, () => {
      const loom = programs(scene(LOOM));
      const physical = programs(scene(PHYSICAL));
      expect(physical.map(([id]) => id)).toEqual(loom.map(([id]) => id));
      expect(physical.map(([id, text]) => [id, text.replaceAll(FACTOR, "")])).toEqual(loom);
      const lines = physical.flatMap(([, text]) => text.split("\n").map((line) => line.trim()));
      const factored = lines.filter((line) => line.includes(FACTOR));
      expect(factored.length).toBeGreaterThan(0);
      expect(factored.filter((line) => !MATTE.some((matte) => matte.test(line)))).toEqual([]);
      expect(lines.filter((line) => MATTE.some((matte) => matte.test(line)) && !line.includes(FACTOR))).toEqual([]);
    });
  }
});

describe("T1940b: a Render saved before Shading opens as the Loom it rendered as", () => {
  it("version 1 gains shading: loom, and a version-1 Render that already names one keeps it", () => {
    expect(renderNode.migrate?.(1, { lights: "light_key", ambientIntensity: 0.2 })?.parameters).toEqual({ lights: "light_key", ambientIntensity: 0.2, shading: "loom" });
    expect(renderNode.migrate?.(1, { shading: "physical" })?.parameters).toEqual({ shading: "physical" });
  });

  it("a Render at version 2 is left alone: what it says is what it is (a new one is Physical, scene-shading.gpu.test.ts)", () => {
    expect(renderNode.migrate?.(2, { lights: "light_key" })?.parameters).toEqual({ lights: "light_key" });
  });
});
