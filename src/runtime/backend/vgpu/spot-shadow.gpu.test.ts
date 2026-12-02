import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../compiler/index.ts";
import type { GraphDocument, ProjectSettings } from "../../../domain/types/graph.ts";
import { cameraPayloadMatrix, transformPoint } from "../../../domain/geometry/camera.ts";
import { cubePrimitive, encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import { TIER_B_CAPABILITIES } from "../../../examples/runner.ts";
import { allNodeDefinitions } from "../../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../../nodes/registry/registry.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, onDawn } from "../../../nodes/definitions/curve-test-support.ts";
import { prepareMesh } from "../../../points/mesh.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1915b on a REAL device, exact to the byte (§V147): A CASTING SPOT KEEPS ITS CONE AND
 * SWEEPS ONE SHADOW MAP.
 *
 * The bug, as it stood: with Cast Shadows on, a Spot shone as a Point light, in every
 * direction, and its shadow was a cube of six sweeps. The scene is `point-shadow.gpu.test.ts`'s:
 * a unit box hangs over a floor, the lamp is 3 above the floor, the camera looks down past the
 * box's top. A floor texel is the default lambert, 0.8 × (ambient 0.12 + I × N·L × share ÷
 * (1 + d²)), where `share` is what the cone leaves: 1 inside (1 − Cone Softness) × Cone ÷ 2, a
 * smoothstep on the cosine down to 0 at Cone ÷ 2 (the light table's law for a spot that does
 * not cast).
 *
 * Straight down, Cone 80 and Cone Softness 0.25: the light is whole out to 3 × tan 30° = 1.73
 * on the floor and gone at 3 × tan 40° = 2.52. The box (x, z within ±0.5, y 0.5 to 1.5)
 * shadows the floor out to |x| = 1.0.
 */

const SIZE = 64;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const FLOOR = {
  positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4],
  normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  indices: [0, 2, 1, 0, 3, 2],
  material: 0,
};
const GLB = encodeFixtureGlb({
  materials: [{ name: "grey", baseColor: [1, 1, 1, 1] }],
  nodes: [
    { name: "floor", mesh: [FLOOR] },
    { name: "box", translation: [0, 1, 0], mesh: [cubePrimitive(0)] },
  ],
});
const FACTS = prepareMesh(GLB, "")!.facts;
const EYE: [number, number, number] = [0, 7, 0.01];
type Vec3 = readonly [number, number, number];

interface Lamp {
  readonly kind: "spot" | "point";
  readonly position: Vec3;
  readonly direction: Vec3;
  readonly cone: number;
  readonly coneSoftness: number;
  readonly intensity: number;
  readonly range?: number;
}
const DOWN: Lamp = { kind: "spot", position: [0, 3, 0], direction: [0, -1, 0], cone: 80, coneSoftness: 0.25, intensity: 10 };
/** From the left and above, aimed at the middle of the floor: its axis is not a world axis. */
const RAKING: Lamp = { kind: "spot", position: [-3, 3, 0], direction: [2, -2, 0], cone: 50, coneSoftness: 0.25, intensity: 20 };

/* T1940b: each node at its definition's own version, so the plan says nothing of an old one. */
const VERSIONS = new Map(allNodeDefinitions.map((definition) => [definition.type, definition.version]));
const node = (id: string, type: string, parameters: Record<string, unknown>, label: string) => ({ id, type, definitionVersion: VERSIONS.get(type) ?? 1, position: { x: 0, y: 0 }, parameters, label });

function graph(lamp: Lamp, more: Record<string, unknown> = {}): GraphDocument {
  const nodes = [
    node("mesh", "meshFileIn", { vertices: FACTS.vertices, triangles: FACTS.triangles, parts: FACTS.parts }, "mesh1"),
    node("geo", "geometry", { mode: "surface" }, "geo1"),
    node("cam", "camera", { eye: EYE, lookAt: [0, 0, 0] }, "cam1"),
    node("bulb", "light", { ...lamp, shadows: true, shadowExtent: 10, shadowSoftness: 0, ...more }, "bulb1"),
    node("shot", "render", { shading: "loom", scenes: "geo1", camera: "cam1", lights: "bulb1", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 }, "shot1"),
    node("out", "output", {}, "out1"),
  ];
  return {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])),
    edges: {
      e1: { id: "e1", source: { nodeId: "mesh", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
      e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
    groups: {},
  } as never;
}

async function render(lamp: Lamp, more: Record<string, unknown> = {}): Promise<Uint8Array> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({ host: nodeGpuHost(), graph: graph(lamp, more), settings: SETTINGS, frames: 2, outputNodeId: "shot", outputPortId: "out", meshes: { mesh: GLB } });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  return frame.bytes;
}

const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 55, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
function texelOf(world: Vec3): number {
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}
/** The floor point a texel's CENTRE sees (`point-shadow.gpu.test.ts`'s inversion): where the rasterizer shaded. */
function floorAtTexelCentre(world: Vec3): [number, number, number] {
  const offset = texelOf(world) / 4;
  const target = [(offset % SIZE) + 0.5, Math.floor(offset / SIZE) + 0.5];
  const project = (x: number, z: number): [number, number] => {
    const clip = transformPoint(matrix, [x, 0, z]);
    return [((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE, (0.5 - (clip[1] / clip[3]) * 0.5) * SIZE];
  };
  let [x, z] = [world[0], world[2]];
  for (let step = 0; step < 20; step += 1) {
    const [px, py] = project(x, z);
    const h = 1e-4;
    const [ax, ay] = project(x + h, z);
    const [bx, by] = project(x, z + h);
    const j = [(ax - px) / h, (bx - px) / h, (ay - py) / h, (by - py) / h];
    const det = j[0]! * j[3]! - j[1]! * j[2]!;
    const ex = target[0]! - px;
    const ey = target[1]! - py;
    x += (j[3]! * ex - j[1]! * ey) / det;
    z += (-j[2]! * ex + j[0]! * ey) / det;
  }
  return [x, 0, z];
}

const rgb = (bytes: Uint8Array, at: number): number[] => [bytes[at] ?? -1, bytes[at + 1] ?? -1, bytes[at + 2] ?? -1];
const grey = (value: number): number[] => [value, value, value];
const AMBIENT = Math.round(0.8 * 0.12 * 255);

/** What the cone leaves of the light toward a point: the walk's smoothstep on the cosine. */
function share(lamp: Lamp, point: Vec3): number {
  if (lamp.kind === "point") return 1;
  const reach = [point[0] - lamp.position[0], point[1] - lamp.position[1], point[2] - lamp.position[2]];
  const axis = Math.hypot(...lamp.direction);
  const off = (reach[0]! * lamp.direction[0] + reach[1]! * lamp.direction[1] + reach[2]! * lamp.direction[2]) / (Math.hypot(...reach) * axis);
  const half = (lamp.cone * Math.PI) / 360;
  const outer = Math.cos(half);
  const inner = Math.cos(half * (1 - lamp.coneSoftness));
  const fade = Math.min(1, Math.max(0, (off - outer) / Math.max(inner - outer, 1e-6)));
  return fade * fade * (3 - 2 * fade);
}
/** The floor's byte at the point a texel shades: lambert under the lamp's falloff, range window and cone. */
function litFloor(lamp: Lamp, world: Vec3): number {
  const point = floorAtTexelCentre(world);
  const toLight = [lamp.position[0] - point[0], lamp.position[1] - point[1], lamp.position[2] - point[2]];
  const d2 = toLight[0]! ** 2 + toLight[1]! ** 2 + toLight[2]! ** 2;
  const lambert = toLight[1]! / Math.sqrt(d2);
  const window = lamp.range === undefined ? 1 : Math.max(0, 1 - (d2 / lamp.range ** 2) ** 2) ** 2;
  return Math.round(0.8 * (0.12 + (lamp.intensity * lambert * share(lamp, point) * window) / (1 + d2)) * 255);
}

const registry = createNodeRegistry(allNodeDefinitions).view();
const planOf = (lamp: Lamp, more: Record<string, unknown> = {}) => compileGraph({ graph: graph(lamp, more), settings: SETTINGS, registry, capabilities: TIER_B_CAPABILITIES });
type AnyPass = { readonly id: string; readonly kind: string; readonly target?: string; readonly clear?: boolean };
/** The shadow sweeps of the one light: the passes that clear a map, and the draws of casters. */
const sweepsOf = (plan: { readonly passes: ReadonlyArray<unknown> }) => {
  const passes = (plan.passes as unknown as ReadonlyArray<AnyPass>).filter((pass) => /:shadow:0:/.test(pass.id));
  return { clears: passes.filter((pass) => pass.clear === true).length, draws: passes.filter((pass) => pass.clear !== true).length, targets: [...new Set(passes.map((pass) => String(pass.target).replace("scratch:shot:", "")))] };
};

/** Inside the box's shadow, visible past the box's top; whole light; in the cone's fade; past the cone. */
const SHADOWED: Vec3 = [0.8, 0, 0];
const WHOLE: Vec3 = [1.4, 0, 0];
const FADING: Vec3 = [2.1, 0, 0];
const OUTSIDE: Vec3 = [3.0, 0, 0];

describe("T1915b: a casting Spot keeps its cone and sweeps one shadow map", () => {
  it("the lit disc, its soft edge, the dark outside it and the box's shadow are where the cone and the box put them", async () => {
    const cast = await render(DOWN);
    // The box's shadow: no light of the lamp at all.
    expect(rgb(cast, texelOf(SHADOWED))).toEqual(grey(AMBIENT));
    // Beside the shadow, inside the inner cone: the whole lamp.
    expect(share(DOWN, floorAtTexelCentre(WHOLE))).toBe(1);
    expect(rgb(cast, texelOf(WHOLE))).toEqual(grey(litFloor(DOWN, WHOLE)));
    expect(litFloor(DOWN, WHOLE)).toBeGreaterThan(AMBIENT + 100);
    // In the fade: the smoothstep's share of it, between none and all.
    const fading = share(DOWN, floorAtTexelCentre(FADING));
    expect(fading).toBeGreaterThan(0.2);
    expect(fading).toBeLessThan(0.8);
    expect(rgb(cast, texelOf(FADING))).toEqual(grey(litFloor(DOWN, FADING)));
    // Past the cone: nothing. This is the texel a casting spot LIT before T1915b.
    expect(share(DOWN, floorAtTexelCentre(OUTSIDE))).toBe(0);
    expect(rgb(cast, texelOf(OUTSIDE))).toEqual(grey(AMBIENT));

    // The same lamp as a Point light differs where it should: it lights the floor past the cone
    // and all of the fade, and is the same light inside the inner cone and the same shadow.
    const point = await render({ ...DOWN, kind: "point" });
    expect(rgb(point, texelOf(OUTSIDE))).toEqual(grey(litFloor({ ...DOWN, kind: "point" }, OUTSIDE)));
    expect(litFloor({ ...DOWN, kind: "point" }, OUTSIDE)).toBeGreaterThan(AMBIENT + 40);
    expect(rgb(point, texelOf(FADING))[0]).toBeGreaterThan(rgb(cast, texelOf(FADING))[0] as number);
    expect(rgb(point, texelOf(WHOLE))).toEqual(rgb(cast, texelOf(WHOLE)));
    expect(rgb(point, texelOf(SHADOWED))).toEqual(grey(AMBIENT));

    // The cut: the spot with Cast Shadows off is a row of the light table. It lights the
    // shadowed texel, and everywhere else the block and the row are one picture.
    const uncast = await render(DOWN, { shadows: false });
    expect(rgb(uncast, texelOf(SHADOWED))).toEqual(grey(litFloor(DOWN, SHADOWED)));
    for (const open of [WHOLE, FADING, OUTSIDE]) expect(rgb(uncast, texelOf(open))).toEqual(rgb(cast, texelOf(open)));
  }, 180_000);

  it("the shadow's edge is where the box's edge projects: lit one side of |x| = 1, dark the other, along the whole edge", async () => {
    const cast = await render(DOWN);
    // The camera's texel is 0.11 wide on the floor and the map's 0.08: two camera texels clear of the edge on either side.
    for (const z of [-0.4, 0, 0.4]) {
      for (const side of [-1, 1]) {
        expect([z, side, rgb(cast, texelOf([side * 0.78, 0, z]))]).toEqual([z, side, grey(AMBIENT)]);
        expect([z, side, rgb(cast, texelOf([side * 1.24, 0, z]))]).toEqual([z, side, grey(litFloor(DOWN, [side * 1.24, 0, z]))]);
      }
    }
  }, 120_000);

  it("a spot that rakes across the floor: its axis, its cone and its shadow follow Direction", async () => {
    // The lamp is at (−3, 3, 0) and shines at the origin. The box throws its shadow away from
    // it, over x 0 to 4: (1.5, 0, 0) is in it, 11° off the axis. (0, 0, 1.2) is beside the
    // box, 16° off the axis, inside the inner cone of 18.75°. (−2.5, 0, 0) is under the lamp
    // and 35° off its axis: past the cone of 25°.
    const cast = await render(RAKING);
    expect(rgb(cast, texelOf([1.5, 0, 0]))).toEqual(grey(AMBIENT));
    expect(share(RAKING, floorAtTexelCentre([0, 0, 1.2]))).toBe(1);
    expect(rgb(cast, texelOf([0, 0, 1.2]))).toEqual(grey(litFloor(RAKING, [0, 0, 1.2])));
    expect(litFloor(RAKING, [0, 0, 1.2])).toBeGreaterThan(AMBIENT + 60);
    expect(rgb(cast, texelOf([-2.5, 0, 0]))).toEqual(grey(AMBIENT));
    // The cut: unshadowed, the texel behind the box is lit.
    const uncast = await render(RAKING, { shadows: false });
    expect(rgb(uncast, texelOf([1.5, 0, 0]))).toEqual(grey(litFloor(RAKING, [1.5, 0, 0])));
    expect(litFloor(RAKING, [1.5, 0, 0])).toBeGreaterThan(AMBIENT + 40);
  }, 120_000);

  it("Range and Falloff are a point light's: the window (1 − (d ÷ range)⁴)² and 1 ÷ (1 + d²), under the cone", async () => {
    const ranged: Lamp = { ...DOWN, range: 4 };
    const cast = await render(ranged);
    for (const at of [WHOLE, FADING]) {
      expect(rgb(cast, texelOf(at))).toEqual(grey(litFloor(ranged, at)));
      expect(litFloor(ranged, at)).toBeLessThan(litFloor(DOWN, at));
    }
    expect(rgb(cast, texelOf(SHADOWED))).toEqual(grey(AMBIENT));
  }, 120_000);

  it("Shadow Softness is PCF over the one map: dark inside, whole outside, and levels between along the edge", async () => {
    const soft = await render(DOWN, { shadowSoftness: 2 });
    expect(rgb(soft, texelOf([0.75, 0, 0]))).toEqual(grey(AMBIENT));
    expect(rgb(soft, texelOf(WHOLE))).toEqual(grey(litFloor(DOWN, WHOLE)));
    // Five texels of the map across the edge is 0.4 on the floor, four of the camera's texels:
    // one of the three texels at the edge is neither dark nor whole.
    const row = [0.89, 1.0, 1.11].map((x) => rgb(soft, texelOf([x, 0, 0]))[0] as number);
    expect(row.some((value) => value > AMBIENT && value < litFloor(DOWN, [1.11, 0, 0]))).toBe(true);
    expect([...row].sort((a, b) => a - b)).toEqual(row);
  }, 120_000);

  it("the plan: ONE sweep into a layer of the spots' own array, six cube faces for a point light", () => {
    const spot = planOf(DOWN);
    expect(spot.diagnostics.filter((entry) => entry.severity !== "info")).toEqual([]);
    // One clear and one draw of the one geometry.
    expect(sweepsOf(spot)).toEqual({ clears: 1, draws: 1, targets: ["shadowSpots"] });
    // The spots' array is the output's own size, a layer a spot.
    const layered = (spot.resources as unknown as Array<Record<string, unknown>>).filter((resource) => resource["kind"] === "layers");
    expect(layered.map((resource) => [resource["id"], resource["size"], resource["layers"], resource["format"]])).toEqual([["scratch:shot:shadowSpots", [SIZE, SIZE], 1, "r32float"]]);
    expect(sweepsOf(planOf({ ...DOWN, kind: "point" }))).toEqual({ clears: 1, draws: 6, targets: ["shadowCubes"] });
  });

  it("a spot wider than one map holds sweeps the cube and says so, and still has its cone and its shadow", async () => {
    // Cone 130 with Cone Softness 1 fades from the axis out: every open texel has a share under 1.
    const wide: Lamp = { ...DOWN, cone: 130, coneSoftness: 1 };
    const plan = planOf(wide);
    expect(sweepsOf(plan)).toEqual({ clears: 1, draws: 6, targets: ["shadowCubes"] });
    const said = plan.diagnostics.filter((entry) => entry.code === "node.scene.lightSpot");
    expect(said.map((entry) => [entry.severity, entry.nodeId])).toEqual([["warning", "bulb"]]);
    expect(said[0]?.message).toContain("130 degrees");
    expect(said[0]?.message).toContain("six passes");
    // At the limit there is nothing to say.
    expect(planOf({ ...DOWN, cone: 120 }).diagnostics.filter((entry) => entry.code === "node.scene.lightSpot")).toEqual([]);
    expect(sweepsOf(planOf({ ...DOWN, cone: 120 }))).toEqual({ clears: 1, draws: 1, targets: ["shadowSpots"] });

    const cast = await render(wide);
    expect(rgb(cast, texelOf(SHADOWED))).toEqual(grey(AMBIENT));
    for (const at of [WHOLE, FADING, OUTSIDE]) {
      const left = share(wide, floorAtTexelCentre(at));
      expect(left).toBeGreaterThan(0.1);
      expect(left).toBeLessThan(0.95);
      expect(rgb(cast, texelOf(at))).toEqual(grey(litFloor(wide, at)));
    }
  }, 120_000);
});

/**
 * LINES CAST INTO A SPOT'S MAP. `material-coverage.gpu.test.ts`'s stage: a wall 8 units square
 * at z = −2, an orthographic camera 8 units high on 64 pixels (8 pixels a unit), a spot at
 * (0, 0, 2) shining down the view. One line from (0, −0.5, 0) to (0, 0.5, 0), half a unit
 * wide, stands half way to the wall: its ribbon faces the lamp, so its shadow is twice its
 * size, x within ±0.5 and y within ±1, which is columns 28 to 35 of rows 24 to 39. The
 * camera sees the line itself over columns 30 to 33. The map's texel is 0.15 on the wall.
 */
describe("T1915b: Lines cast into a casting Spot's one map", () => {
  const WALL: ReadonlyArray<Vec3> = [[-4, -4, -2], [4, -4, -2], [-4, 4, -2], [4, 4, -2]];
  const stage = (line: boolean, light: Record<string, unknown> = {}) =>
    curveGraph(
      [
        authoredPoints("kernel_wall", WALL).node,
        curveNode("topology_wall", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
        curveNode("material_wall", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] }),
        curveNode("geometry_wall", "geometry", { mode: "surface", material: "material_wall" }),
        authoredPoints("kernel_line", [[0, -0.5, 0], [0, 0.5, 0]]).node,
        curveNode("topology_line", "pointTopology", { connectivity: "strips", cols: 2, rows: 1 }),
        curveNode("material_line", "materialHair", {}),
        curveNode("geometry_line", "geometry", { mode: "lines", material: "material_line", scale: 0.25, tipWidth: 1 }),
        curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 8, near: 0.1, far: 10 }),
        curveNode("light_key", "light", { kind: "spot", position: [0, 0, 2], direction: [0, 0, -1], cone: 100, coneSoftness: 0, intensity: 8, color: [1, 1, 1, 1], shadows: true, shadowExtent: 12, shadowSoftness: 0, ...light }),
        curveNode("render_shot", "render", { shading: "loom", scenes: line ? "geometry_wall, geometry_line" : "geometry_wall", camera: "camera_shot", lights: "light_key", background: [0, 0, 0, 1], ambientIntensity: 0 }),
        curveNode("output_probe", "output"),
      ],
      [
        curveEdge(["kernel_wall", "out"], ["topology_wall", "points"]),
        curveEdge(["topology_wall", "out"], ["geometry_wall", "points"]),
        curveEdge(["kernel_line", "out"], ["topology_line", "points"]),
        curveEdge(["topology_line", "out"], ["geometry_line", "points"]),
        curveEdge(["render_shot", "out"], ["output_probe", "input"]),
      ],
    );
  const picture = (line: boolean, light: Record<string, unknown> = {}): Promise<Uint8Array> => onDawn(stage(line, light), async (session) => (await session.readOutput()).bytes, SIZE);
  /** The Render's Shadow output (the matte): the same stage with Shadow Output on. */
  const matte = (): Promise<Uint8Array> => {
    const graph = stage(true);
    (graph.nodes["render_shot"] as { parameters: Record<string, unknown> }).parameters["shadowOutput"] = true;
    return onDawn(graph, async (session) => (await session.readPort("render_shot", "shadow")).bytes, SIZE, 0, [{ nodeId: "render_shot", portId: "shadow" }]);
  };
  const at = (bytes: Uint8Array, column: number, row: number): number[] => Array.from(bytes.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 4));

  it("the line's shadow on the wall is the line, twice the size, and the wall beside it is lit as with no line", async () => {
    const bare = await picture(false);
    const cast = await picture(true);
    for (let row = 26; row <= 37; row += 1) {
      // In the shadow, either side of the line itself.
      for (const column of [29, 34]) expect([column, row, at(cast, column, row)]).toEqual([column, row, [0, 0, 0, 255]]);
      // Beside it.
      for (const column of [20, 26, 37, 43]) expect([column, row, at(cast, column, row)]).toEqual([column, row, at(bare, column, row)]);
    }
    // Above and below it.
    for (const row of [20, 43]) for (const column of [29, 34]) expect([column, row, at(cast, column, row)]).toEqual([column, row, at(bare, column, row)]);
    expect(at(bare, 29, 30)[0]).toBeGreaterThan(40);
    // The cut: the line with the light not casting darkens nothing.
    const uncast = await picture(true, { shadows: false });
    expect(at(uncast, 29, 30)).toEqual(at(bare, 29, 30));
  }, 180_000);

  it("the Shadow output reads the spot's map: the matte is whole in the line's shadow and nothing beside it", async () => {
    const shadow = await matte();
    for (let row = 26; row <= 37; row += 1) {
      for (const column of [29, 34]) expect([column, row, at(shadow, column, row)[0]]).toEqual([column, row, 255]);
      for (const column of [20, 26, 37, 43]) expect([column, row, at(shadow, column, row)[0]]).toEqual([column, row, 0]);
    }
  }, 120_000);
});

/**
 * PRIMITIVE INSTANCES UNDER A CASTING SPOT. The Instances generator unrolls a block a Light,
 * and a casting Spot's block there has its cone too. Two boxes on the plane z = 0 under a
 * spot at (0, 0, 2) of Cone 40, which reaches 0.73 from its axis there: the box on the axis
 * is lit, the box 1.5 along is outside the cone and black, and a Point light lights both.
 */
describe("T1915b: primitive instances take a casting Spot's cone", () => {
  const stage = (kind: "spot" | "point") =>
    curveGraph(
      [
        authoredPoints("kernel_boxes", [[0, 0, 0], [1.5, 0, 0]]).node,
        curveNode("material_boxes", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] }),
        curveNode("geometry_boxes", "geometry", { mode: "instances", shape: "box", material: "material_boxes", scale: 0.5 }),
        curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 8, near: 0.1, far: 10 }),
        curveNode("light_key", "light", { kind, position: [0, 0, 2], direction: [0, 0, -1], cone: 40, coneSoftness: 0, intensity: 8, color: [1, 1, 1, 1], shadows: true, shadowExtent: 12, shadowSoftness: 0 }),
        curveNode("render_shot", "render", { shading: "loom", scenes: "geometry_boxes", camera: "camera_shot", lights: "light_key", background: [0, 0, 0, 1], ambientIntensity: 0 }),
        curveNode("output_probe", "output"),
      ],
      [curveEdge(["kernel_boxes", "out"], ["geometry_boxes", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
    );
  const at = (bytes: Uint8Array, column: number, row: number): number[] => Array.from(bytes.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 4));

  it("the box on the axis is lit and the box outside the cone is black; a Point light lights both", async () => {
    const spot = await onDawn(stage("spot"), async (session) => (await session.readOutput()).bytes, SIZE);
    const point = await onDawn(stage("point"), async (session) => (await session.readOutput()).bytes, SIZE);
    // The boxes' middles: x = 0 is column 32, x = 1.5 is column 44; y = 0 is row 32.
    expect(at(spot, 32, 32)[0]).toBeGreaterThan(60);
    expect(at(spot, 32, 32)).toEqual(at(point, 32, 32));
    expect(at(spot, 44, 32)).toEqual([0, 0, 0, 255]);
    expect(at(point, 44, 32)[0]).toBeGreaterThan(40);
  }, 120_000);
});
