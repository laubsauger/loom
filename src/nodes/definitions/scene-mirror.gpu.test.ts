import { describe, expect, it } from "vitest";

import { effectiveParameterSchema } from "../../domain/parameters/resolve.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import type { Vec3 } from "../../points/lines.ts";
import { authoredPoints, compileCurveGraph, CURVE_TEST_REGISTRY, curveEdge, curveGraph, curveNode, onDawn } from "./curve-test-support.ts";

/**
 * T1915b — A MIRROR PLANE ON THE RENDER, on a real device.
 *
 * The defect it answers (pom-pom stage, gap 7): a reflection found in the picture itself
 * cannot show what the picture hides. A floor pixel whose mirrored ray needs a wall that
 * something covers ON SCREEN got nothing, so the floor went dark in the shape of the thing.
 * The mirror plane draws the scene again through the camera reflected in the plane.
 *
 * THE STAGE. A floor in the plane y = 0 (x −2..2, z −1..2), a metal mirror: Metallic 1 and a
 * white Base Color make its Fresnel exactly 1 and its tint white, so with no ambient it shows
 * the mirror picture and nothing else, byte for byte. A wall strip stands on it at z = −1
 * (x −1..1, y 0..1). The camera is orthographic, 4 units high on 64 pixels, at (0, 4, 4)
 * looking at the origin: 45 degrees down, 16 pixels a unit across the view. A world point
 * (x, y, z) lands on column 32 + 16x and row 32 − 16 (y − z) / √2; its mirror image (x, −y, z)
 * on the same column and row 32 + 16 (y + z) / √2.
 *
 *   the wall, seen directly        rows 10..20   columns 16..47
 *   the wall, in the floor         rows 21..31   columns 16..47   (y 0..1 at z = −1)
 *   the floor                      rows 21..54
 */

const SIZE = 64;
const RED = [1, 0, 0, 1];
const GREEN = [0, 1, 0, 1];
const YELLOW = [1, 1, 0, 1];
const BLUE = [0, 0, 1, 1];

const quad = (x0: number, x1: number, y0: number, y1: number, z: number): Vec3[] => [[x0, y0, z], [x1, y0, z], [x0, y1, z], [x1, y1, z]];
const FLOOR: Vec3[] = [[-2, 0, -1], [2, 0, -1], [-2, 0, 2], [2, 0, 2]];
const WALL = quad(-1, 1, 0, 1, -1);
/** A board in the air between the camera and the wall: on screen it covers the whole wall between columns 24 and 39 (rows 4..20), and none of the floor. */
const BOARD = quad(-0.5, 0.5, 1, 2.5, 0);

interface Body {
  readonly name: string;
  readonly points: ReadonlyArray<Vec3>;
  readonly material: string;
  readonly geometry?: Record<string, unknown>;
  readonly strips?: number;
}

interface Stage {
  readonly bodies: ReadonlyArray<Body>;
  readonly render?: Record<string, unknown>;
  readonly floor?: Record<string, unknown>;
  readonly light?: Record<string, unknown>;
  readonly camera?: Record<string, unknown>;
  /** The floor's material node, where it is not the Material · PBR. */
  readonly floorType?: string;
  /** Leave every mirror parameter out of the document: the graph as it was written before the feature. */
  readonly before?: boolean;
}

function stage(options: Stage) {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_floor", FLOOR).node,
    curveNode("topology_floor", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("material_floor", options.floorType ?? "materialPbr", { color: [1, 1, 1, 1], metallic: 1, roughness: 0, ...(options.before === true ? {} : { mirrorPlane: true }), ...options.floor }),
    curveNode("geometry_floor", "geometry", { mode: "surface", material: "material_floor" }),
    curveNode("material_red", "materialUnlit", { color: RED }),
    curveNode("material_green", "materialUnlit", { color: GREEN }),
    curveNode("material_yellow", "materialUnlit", { color: YELLOW }),
    curveNode("material_matte", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] }),
    ...options.bodies.flatMap((body) => [
      authoredPoints(`kernel_${body.name}`, body.points).node,
      curveNode(`topology_${body.name}`, "pointTopology", body.strips === undefined ? { connectivity: "grid", cols: 2, rows: 2 } : { connectivity: "strips", cols: body.points.length / body.strips, rows: body.strips }),
      curveNode(`geometry_${body.name}`, "geometry", { mode: "surface", material: body.material, ...body.geometry }),
    ]),
    curveNode("camera_shot", "camera", { eye: [0, 4, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 20, ...options.camera }),
    ...(options.light === undefined ? [] : [curveNode("light_key", "light", { kind: "directional", intensity: 1, color: [1, 1, 1, 1], ...options.light })]),
    curveNode("render_shot", "render", {
      scenes: ["geometry_floor", ...options.bodies.map((body) => `geometry_${body.name}`)].join(" "),
      camera: "camera_shot",
      lights: options.light === undefined ? "" : "light_key",
      background: BLUE,
      ambientIntensity: 0,
      ...(options.before === true ? {} : { mirrorPlane: true }),
      ...options.render,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_floor", "out"], ["topology_floor", "points"]),
    curveEdge(["topology_floor", "out"], ["geometry_floor", "points"]),
    ...options.bodies.flatMap((body) => [
      curveEdge([`kernel_${body.name}`, "out"], [`topology_${body.name}`, "points"]),
      curveEdge([`topology_${body.name}`, "out"], [`geometry_${body.name}`, "points"]),
    ]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

type Picture = (x: number, y: number) => number[];
const picture = (options: Stage): Promise<Picture> =>
  onDawn(stage(options), async (session) => {
    const image = await session.readOutput();
    return (x: number, y: number) => Array.from(image.bytes.subarray(y * image.rowStride + x * 4, y * image.rowStride + x * 4 + 3));
  }, SIZE);

const wall: Body = { name: "wall", points: WALL, material: "material_red" };
const board: Body = { name: "board", points: BOARD, material: "material_green" };
const passIds = (options: Stage): string[] => compileCurveGraph(stage(options), SIZE).passes.map((pass) => pass.id.replace("render_shot#", ""));

describe("T1915b: the floor shows the mirror image, where the mirror image is", () => {
  it("a wall's reflection covers exactly the texels of its mirror image, and the floor beside it shows the backdrop", async () => {
    const at = await picture({ bodies: [wall] });
    const red = at(32, 15);
    const blue = at(2, 2);
    expect(red).toEqual([255, 0, 0]);
    expect(blue).toEqual([0, 0, 255]);
    /* Every floor texel, by class: rows 21..31 of columns 16..47 are the wall's image; the
       rest of the floor (to row 54) reflects the backdrop. */
    const wrong: string[] = [];
    for (let y = 21; y <= 54; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        const expected = y <= 31 && x >= 16 && x <= 47 ? red : blue;
        if (at(x, y).join() !== expected.join()) wrong.push(`${x},${y}: ${at(x, y).join()}`);
      }
    }
    expect(wrong).toEqual([]);
    /* And the wall itself is where it was. */
    expect(at(16, 10)).toEqual(red);
    expect(at(47, 20)).toEqual(red);
  }, 120_000);

  it("THE BUG: the floor reflects the wall where a board hides that wall on screen", async () => {
    const at = await picture({ bodies: [wall, board] });
    /* On screen the board covers the wall from column 24 to 39: no pixel of the picture
       shows the wall there. */
    for (let y = 10; y <= 20; y += 1) expect([y, at(32, y)]).toEqual([y, [0, 255, 0]]);
    /* The floor in front of it still shows that stretch of wall, whole. */
    const wrong: string[] = [];
    for (let y = 21; y <= 31; y += 1) for (let x = 24; x <= 39; x += 1) if (at(x, y).join() !== "255,0,0") wrong.push(`${x},${y}: ${at(x, y).join()}`);
    expect(wrong).toEqual([]);
    /* The board's own image is further out: y 1..2.5 at z = 0, rows 44..59; the floor ends at 54. */
    expect(at(32, 50)).toEqual([0, 255, 0]);
    expect(at(32, 38)).toEqual([0, 0, 255]);
  }, 120_000);

  it("nothing below the plane is in the mirror picture", async () => {
    /* A card under the floor (y −1..−0.2 at z = 0.5), hidden by the floor in the picture. Not
       clipped, its image would stand ON the floor: y 0.2..1, rows 21..30 of columns 51..60. */
    const under: Body = { name: "under", points: quad(1.2, 1.8, -1, -0.2, 0.5), material: "material_yellow" };
    const at = await picture({ bodies: [wall, under] });
    for (let y = 21; y <= 54; y += 1) for (let x = 48; x < SIZE; x += 1) expect([x, y, at(x, y)]).toEqual([x, y, [0, 0, 255]]);
  }, 120_000);

  it("a post through the floor: the image of the half above it starts at the floor and ends where the post does", async () => {
    /* A post through the floor at z = 0.5, y −1..1. Above the floor it is seen directly in rows
       15..37 of column 32 (and hides the floor there); its image is y 0..1: rows 38..48. Below
       that the floor reflects the backdrop: the half under the floor has no image. */
    const post: Body = { name: "post", points: quad(-0.25, 0.25, -1, 1, 0.5), material: "material_yellow" };
    const at = await picture({ bodies: [post] });
    expect(at(32, 30)).toEqual([255, 255, 0]);
    for (let y = 38; y <= 48; y += 1) expect([y, at(32, y)]).toEqual([y, [255, 255, 0]]);
    for (let y = 49; y <= 54; y += 1) expect([y, at(32, y)]).toEqual([y, [0, 0, 255]]);
  }, 120_000);
});

describe("T1915b: other cameras and other materials read the same picture", () => {
  it("a perspective camera: the wall's image is where the wall's mirror image projects", async () => {
    /* Eye (0, 2, 4) looking at the origin, 45 degrees of view on 64 pixels. Forward is
       (0, −1, −2) / √5 and up (0, 2, −1) / √5. The wall's foot (y = 0, z = −1) is 5.37 deep and
       0.447 up: row 32 − 32 × 0.447 / (5.37 × tan 22.5°) = 25.6. The image of its top
       (0, −1, −1) is 5.81 deep and 0.447 down: row 37.9. Its sides at x = ±1 stand 12.3 to 13.3
       pixels either side of the middle. */
    const at = await picture({ bodies: [wall], camera: { eye: [0, 2, 4], ortho: false, fov: 45 } });
    for (let y = 26; y <= 37; y += 1) for (const x of [22, 30, 41]) expect([x, y, at(x, y)]).toEqual([x, y, [255, 0, 0]]);
    for (const [x, y] of [[30, 39], [30, 46], [16, 30], [47, 30]] as const) expect([x, y, at(x, y)]).toEqual([x, y, [0, 0, 255]]);
  }, 120_000);

  it("a Material · WGSL with Mirror Plane on reads it after its own code, as the stock material does", async () => {
    const stock = await picture({ bodies: [wall, board] });
    const coded = await picture({ bodies: [wall, board], floorType: "materialWgsl" });
    for (let y = 21; y <= 54; y += 3) for (let x = 2; x < SIZE; x += 5) expect([x, y, coded(x, y)]).toEqual([x, y, stock(x, y)]);
    expect(coded(32, 26)).toEqual([255, 0, 0]);
  }, 120_000);

  it("Reflection scales what the floor adds: at a half, half the wall", async () => {
    const at = await picture({ bodies: [wall], floor: { mirrorPlaneReflection: 0.5 } });
    /* Half the wall's linear red, as the output stores it (the sRGB curve): 1.055 × 0.5^(1/2.4) −
       0.055 = 0.7354, byte 187.5: either rounding. */
    expect(Math.abs((at(32, 26)[0] as number) - 255 * (1.055 * 0.5 ** (1 / 2.4) - 0.055))).toBeLessThanOrEqual(0.5);
    expect(at(32, 26).slice(1)).toEqual([0, 0]);
  }, 120_000);
});

describe("T1915b: a Material · WGSL's own Params fields keep their names", () => {
  /* The cause: the stock keys were first `mirror` and `mirrorReflection`, and a saved component's
     material had a `struct Params` field `mirror: f32`. The node's boolean took the name, the
     published number no longer matched, and the project did not open. A field is the author's:
     `mirror` is free again, and a field with the very name of a stock mirror key wins it. */
  const source = `struct Params {
  mirror: f32,       // @default 0.25
  mirrorPlane: f32,  // @default 0.5
};
fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(p.mirror, p.mirrorPlane, 0.0, 1.0);
  return o;
}`;
  const coded = (parameters: Record<string, unknown>) => {
    const graph = stage({ bodies: [wall], before: true });
    const nodes = graph.nodes as Record<string, GraphNode>;
    nodes["material_red"] = curveNode("material_red", "materialWgsl", { model: "unlit", source, ...parameters });
    return graph;
  };

  it("fields named mirror and mirrorPlane are numbers in the node's schema, and the stock key gives way", () => {
    const definition = CURVE_TEST_REGISTRY.get("materialWgsl");
    if (definition === undefined) throw new Error("no materialWgsl in the registry");
    const schema = effectiveParameterSchema(definition, { source });
    expect(schema["mirror"]?.type).toBe("number");
    expect(schema["mirrorPlane"]?.type).toBe("number");
    /* The other stock mirror key is not taken, and stays. */
    expect(schema["mirrorPlaneReflection"]?.type).toBe("number");
    /* A source that names neither has the stock boolean. */
    const plain = effectiveParameterSchema(definition, {});
    expect(plain["mirrorPlane"]?.type).toBe("boolean");
    expect(plain["mirror"]).toBeUndefined();
  });

  it("it compiles, says the field took the name, and both numbers reach the code", async () => {
    const plan = compileCurveGraph(coded({ mirror: 1, mirrorPlane: 1 }), SIZE);
    expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    const said = plan.diagnostics.filter((entry) => entry.code === "node.materialWgsl.params");
    expect(said.map((entry) => entry.severity)).toEqual(["info"]);
    expect(said[0]?.message).toContain('"mirrorPlane"');
    /* The wall is painted (p.mirror, p.mirrorPlane, 0): yellow at 1 and 1, red at 1 and 0. */
    const pixel = (parameters: Record<string, unknown>) => onDawn(coded(parameters), async (session) => Array.from((await session.readOutput()).bytes.subarray(15 * SIZE * 4 + 32 * 4, 15 * SIZE * 4 + 32 * 4 + 3)), SIZE);
    expect(await pixel({ mirror: 1, mirrorPlane: 1 })).toEqual([255, 255, 0]);
    expect(await pixel({ mirror: 1, mirrorPlane: 0 })).toEqual([255, 0, 0]);
    expect(await pixel({ mirror: 0, mirrorPlane: 1 })).toEqual([0, 255, 0]);
  }, 120_000);

  it("the keys this node always had stay reserved: a field named roughness is refused by name", () => {
    const plan = compileCurveGraph(coded({ source: source.replace("mirror: f32,       // @default 0.25", "roughness: f32,") }), SIZE);
    expect(plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.code)).toContain("node.materialWgsl.params");
  });
});

describe("T1915b: the mirror picture is lit and shadowed as the picture is", () => {
  /* The light travels down and toward the wall at 45 degrees: the board (y 1..2.5 at z = 0)
     throws its shadow a unit down the wall, over all of its height between x −0.5 and 0.5. */
  const light = { direction: [0, -1, -1], shadows: true, shadowExtent: 3, shadowSoftness: 0 };
  const matteWall: Body = { name: "wall", points: WALL, material: "material_matte" };
  /* An unlit body casts nothing (T666): the board that shadows is matte. */
  const board: Body = { name: "board", points: BOARD, material: "material_matte" };

  it("a shadow on the wall is in the wall's reflection, from the frame's own shadow map", async () => {
    const at = await picture({ bodies: [matteWall, board], light });
    /* The lit wall, seen directly beside the board, and its image below it: the same bytes. */
    const lit = at(19, 15);
    expect(lit[0]).toBeGreaterThan(100);
    for (const x of [17, 19, 21, 42, 44, 46]) for (const y of [22, 26, 30]) expect([x, y, at(x, y)]).toEqual([x, y, lit]);
    /* The shadowed stretch, which the picture itself never shows (the board covers it). */
    for (const x of [26, 29, 32, 35, 37]) for (const y of [22, 26, 30]) expect([x, y, at(x, y)]).toEqual([x, y, [0, 0, 0]]);
  }, 120_000);

  it("the edge cut: with the light not casting, the reflection of that stretch is lit", async () => {
    const at = await picture({ bodies: [matteWall, board], light: { ...light, shadows: false } });
    expect(at(32, 26)).toEqual(at(19, 26));
    expect(at(32, 26)[0]).toBeGreaterThan(100);
  }, 120_000);

  /*
   * B314: the Render's layers with Mirror Plane on. The floor reads the mirror, so its lit draw
   * carries the mirror's rows, and each layer was its lit draw less the lights' rows: the Shadow
   * layer's text declares no mirror and the device refused the frame ("$.mirror not declared").
   * A plate hangs level over the floor, x −0.5..0.5 at y = 0.5, z 0.5..1.5, under a sun straight
   * down: its shadow is that square of floor, rows 38..48 of columns 24..39, and the plate itself
   * covers rows 32..43 of them on screen, so rows 44..48 show the shadowed floor. The matte there
   * is whole, and on the lit floor beside it (column 10) and past it (row 52) nothing. The Normal
   * and Albedo layers read no mirror: they are the same bytes as with the Render's Mirror Plane off.
   */
  it("B314: with Mirror Plane on, the Shadow, Normal and Albedo outputs are drawn, and the mirror changes none of them", async () => {
    const plate: Body = { name: "plate", points: [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 1.5], [0.5, 0.5, 1.5]], material: "material_matte" };
    const down = { direction: [0, -1, 0], shadows: true, shadowExtent: 3, shadowSoftness: 0 };
    const layers = ["shadow", "normal", "albedo"] as const;
    const read = (mirrorPlane: boolean) =>
      onDawn(
        stage({ bodies: [plate], light: down, render: { mirrorPlane, shadowOutput: true, normalOutput: true, albedoOutput: true } }),
        async (session) => Object.fromEntries(await Promise.all(layers.map(async (port) => [port, Array.from((await session.readPort("render_shot", port)).bytes)] as const))),
        SIZE,
        0,
        layers.map((portId) => ({ nodeId: "render_shot", portId })),
      );
    const on = await read(true);
    const off = await read(false);
    const matte = (x: number, y: number): number[] => (on["shadow"] as number[]).slice((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 4);
    for (const y of [44, 46, 48]) for (const x of [26, 32, 37]) expect([x, y, matte(x, y)]).toEqual([x, y, [255, 0, 0, 255]]);
    for (const [x, y] of [[10, 46], [54, 46], [32, 52]] as const) expect([x, y, matte(x, y)]).toEqual([x, y, [0, 0, 0, 255]]);
    for (const layer of layers) expect([layer, on[layer]]).toEqual([layer, off[layer]]);
  }, 120_000);
});

describe("T1915b: lines are in the mirror picture", () => {
  /* An upright line at x = −1.5, z = 0, y 0.25..1, a quarter of a unit wide (4 pixels: columns
     6..9). Its image: rows 32 + 16 × 0.25 / √2 = 34.8 to 32 + 16 / √2 = 43.3. */
  const line: Body = { name: "line", points: [[-1.5, 0.25, 0], [-1.5, 1, 0]], strips: 1, material: "material_yellow", geometry: { mode: "lines", scale: 0.125, tipWidth: 1, minPixelWidth: 0 } };

  it("a line's reflection is where its mirror image is", async () => {
    const at = await picture({ bodies: [line] });
    for (let y = 36; y <= 42; y += 1) for (const x of [7, 8]) expect([x, y, at(x, y)]).toEqual([x, y, [255, 255, 0]]);
    /* Above its foot's image and beside it, the floor reflects the backdrop. */
    for (const [x, y] of [[7, 33], [8, 45], [3, 38], [12, 38]] as const) expect([x, y, at(x, y)]).toEqual([x, y, [0, 0, 255]]);
  }, 120_000);

  it("and so are lines covered by their share of a pixel (the coverage prepass runs in the mirror picture too)", async () => {
    const covered: Body = { ...line, geometry: { ...line.geometry, thinLines: "coverage" } };
    const ids = passIds({ bodies: [covered] });
    expect(ids.filter((id) => id.includes(":mirror:scene:"))).toEqual(["render_shot:mirror:scene:1:cover", "render_shot:mirror:scene:1"]);
    const at = await picture({ bodies: [covered] });
    for (let y = 36; y <= 42; y += 1) for (const x of [7, 8]) expect([x, y, at(x, y)]).toEqual([x, y, [255, 255, 0]]);
  }, 120_000);
});

describe("T1915b: a coat's vertices in the mirror picture are its own count", () => {
  /* Measured on the pom-pom coat (125,000 lines of 8 points): the mirrored draw at the picture's
     3 pieces a segment cost 3 ms more than at 1, for no difference that shows in a satin floor. */
  const curve: Vec3[] = [[-1.5, 0.25, 0], [-1.45, 0.5, 0], [-1.5, 0.75, 0], [-1.45, 1, 0]];
  const coat = (geometry: Record<string, unknown>): Body => ({ name: "line", points: curve, strips: 1, material: "material_yellow", geometry: { mode: "lines", scale: 0.125, tipWidth: 1, minPixelWidth: 0, ...geometry } });
  const vertices = (geometry: Record<string, unknown>, id: string): number | undefined =>
    (compileCurveGraph(stage({ bodies: [coat(geometry)] }), SIZE).passes.find((pass) => pass.id === `render_shot#render_shot:${id}`) as { vertexCount?: number } | undefined)?.vertexCount;

  it("the mirrored draw takes Mirror Subdivisions (1 unless asked), the picture's draw Subdivisions", () => {
    const plain = vertices({}, "scene:1") as number;
    const smooth = vertices({ subdivisions: 3 }, "scene:1") as number;
    expect(smooth).toBeGreaterThan(plain);
    expect(vertices({ subdivisions: 3 }, "mirror:scene:1")).toBe(plain);
    expect(vertices({ subdivisions: 3, mirrorSubdivisions: 3 }, "mirror:scene:1")).toBe(smooth);
    expect(vertices({ mirrorSubdivisions: 3 }, "scene:1")).toBe(plain);
  });
});

describe("T1915b: what the mirror plane costs, and that off it costs nothing", () => {
  it("off, the plan is the plan of a document written before the feature, pass for pass", () => {
    const before = compileCurveGraph(stage({ bodies: [wall, board], before: true }), SIZE);
    /* Every mirror parameter present and the Render's switch off; the floor's Mirror Plane on. */
    const off = compileCurveGraph(stage({ bodies: [wall, board], render: { mirrorPlane: false, mirrorResolution: "half", mirrorOutput: true } }), SIZE);
    expect(JSON.stringify(off.passes)).toBe(JSON.stringify(before.passes));
    expect(JSON.stringify(off.resources)).toBe(JSON.stringify(before.resources));
  });

  it("off, the picture is the same bytes", async () => {
    const bytes = (options: Stage) => onDawn(stage(options), async (session) => Array.from((await session.readOutput()).bytes), SIZE);
    expect(await bytes({ bodies: [wall, board], render: { mirrorPlane: false } })).toEqual(await bytes({ bodies: [wall, board], before: true }));
  }, 120_000);

  it("on, it adds a backdrop, a draw a mirrored geometry and eight blur passes, ahead of the picture's backdrop", () => {
    const before = passIds({ bodies: [wall, board], before: true });
    const on = passIds({ bodies: [wall, board] });
    const added = on.filter((id) => !before.includes(id));
    expect(added).toEqual([
      "render_shot:mirror:backdrop",
      /* Not the floor: the geometry that reads the mirror is the mirror. */
      "render_shot:mirror:scene:1",
      "render_shot:mirror:scene:2",
      ...[1, 2, 3, 4].flatMap((level) => [`render_shot:mirror:pyramid:${level}:h`, `render_shot:mirror:pyramid:${level}:v`]),
    ]);
    expect(on.length).toBe(before.length + 11);
    expect(on.indexOf("render_shot:mirror:pyramid:4:v")).toBe(on.indexOf("render_shot:backdrop") - 1);
  });

  it("a lit geometry in the mirror picture walks a light grid built over the mirrored view", () => {
    const lit: Body = { name: "wall", points: WALL, material: "material_matte" };
    const light = { direction: [0, -1, -1] };
    const before = passIds({ bodies: [lit], light, before: true });
    const added = passIds({ bodies: [lit], light }).filter((id) => !before.includes(id));
    expect(added.slice(0, 6)).toEqual([
      "render_shot:lights:mirror:header",
      "render_shot:lights:mirror:named",
      "render_shot:lights:mirror:gather:0",
      "render_shot:lights:mirror:grid",
      "render_shot:mirror:backdrop",
      "render_shot:mirror:scene:1",
    ]);
  });

  it("Mirror Exclude takes a geometry out of the mirror picture and leaves it in the picture", async () => {
    expect(passIds({ bodies: [wall, board], render: { mirrorExclude: "geometry_board" } }).filter((id) => id.includes(":mirror:scene:"))).toEqual(["render_shot:mirror:scene:1"]);
    const at = await picture({ bodies: [wall, board], render: { mirrorExclude: "geometry_board" } });
    expect(at(32, 12)).toEqual([0, 255, 0]);
    expect(at(32, 50)).toEqual([0, 0, 255]);
    expect(at(32, 26)).toEqual([255, 0, 0]);
  }, 120_000);

  it("with nothing reading it, no mirror picture is drawn and the Render says so", () => {
    const plan = compileCurveGraph(stage({ bodies: [wall], floor: { mirrorPlane: false } }), SIZE);
    expect(plan.passes.filter((pass) => pass.id.includes("mirror"))).toEqual([]);
    expect(plan.diagnostics.map((entry) => entry.code)).toContain("node.scene.mirror");
  });
});

describe("T1915b: the mirror at lower resolution, and its own output", () => {
  it("Half: the same image from a picture a quarter the size", async () => {
    const at = await picture({ bodies: [wall], render: { mirrorResolution: "half" } });
    /* A mirror texel is two pixels: well inside the image and well outside it nothing moves. */
    for (const [x, y] of [[20, 24], [32, 28], [44, 23]] as const) expect([x, y, at(x, y)]).toEqual([x, y, [255, 0, 0]]);
    for (const [x, y] of [[8, 26], [56, 26], [32, 40]] as const) expect([x, y, at(x, y)]).toEqual([x, y, [0, 0, 255]]);
  }, 120_000);

  it("the Mirror output holds the mirror picture: the wall's image, with the mirrored ray's length in alpha", async () => {
    const graph = stage({ bodies: [wall], render: { mirrorOutput: true } });
    const pixel = await onDawn(graph, async (session) => {
      const image = await session.readPort("render_shot", "mirror");
      return (x: number, y: number) => Array.from(image.bytes.subarray(y * image.rowStride + x * 4, y * image.rowStride + x * 4 + 4));
    }, SIZE, 0, [{ nodeId: "render_shot", portId: "mirror" }]);
    /* Row 26 shows the wall's image at height h = (26.5 − 20.69) / 16 × √2 = 0.514 up the wall,
       the point P = (0, h, −1). The ray is the one toward the mirrored eye (0, −4, 4), as every
       view direction in these texts is the one toward the eye: it falls 4 + h over a length of
       √((4 + h)² + 25) = 6.74, so t = h × 6.74 / (4 + h) = 0.767 and the code is t / (1 + t) =
       0.434: byte 110.7. The backdrop is 1. */
    expect(pixel(32, 26).slice(0, 3)).toEqual([255, 0, 0]);
    expect(Math.abs((pixel(32, 26)[3] as number) - 110.7)).toBeLessThan(1);
    expect(pixel(32, 40)).toEqual([0, 0, 255, 255]);
  }, 120_000);
});
