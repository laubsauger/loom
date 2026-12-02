import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, mappedTo, onDawn, type ReadPort } from "./curve-test-support.ts";

/**
 * T1910b — A MATERIAL'S COVERAGE REACHES EVERY PASS, on a real device.
 *
 * The bug, as it was found: a Material · WGSL that drops part of its surface dropped it from
 * the lit picture alone. The light's shadow map, the Depth output, the occlusion prepass and
 * so the Shadow output still held the whole surface: a body with a hole in it threw the
 * shadow of a body without one.
 *
 * A material now says it cuts by declaring `fn coverage(s: SurfaceIn, p: Params) -> f32`, and
 * every claim below is the same one, pass by pass: WHAT A CUT CARD LEAVES IS WHAT HALF A CARD
 * LEAVES. The card is 2 × 2 units at z = 0 and its material keeps x >= 0, so the body that is
 * there is the rectangle x 0..1, y −1..1.
 *
 * The camera is orthographic, 8 units high on 64 pixels: 8 pixels a unit, and every edge is
 * on a pixel boundary. The kept half is columns 32..39 of rows 24..39; the half that is cut
 * is columns 24..31. The light shines straight down the view and its map (Shadow Extent 4)
 * is 128 texels over 8 units: two texels a pixel, every edge on a texel boundary too. So a
 * claim is the WHOLE picture, pixel by pixel, never a count. The wall is 2 units behind the
 * card and the far plane is 10 from an eye 4 in front of it: the card's depth is 0.4 (byte
 * 102) and the wall's 0.6 (byte 153).
 */

const SIZE = 64;
type Vec3 = readonly [number, number, number];
const WALL: ReadonlyArray<Vec3> = [[-4, -4, -2], [4, -4, -2], [-4, 4, -2], [4, 4, -2]];
const WHOLE_CARD: ReadonlyArray<Vec3> = [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]];
/** The half the material keeps, as geometry: what a cut card has to be indistinguishable from. */
const HALF_CARD: ReadonlyArray<Vec3> = [[0, -1, 0], [1, -1, 0], [0, 1, 0], [1, 1, 0]];

const PAINT = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(1.0, 0.0, 0.0, 1.0);
  return o;
}`;
/** Keeps the surface at and beyond the world x `edge`. */
const CUTS = `struct Params {
  edge: f32, // @default 0  World x of the cut: the surface is kept from here on.
};
fn coverage(s: SurfaceIn, p: Params) -> f32 {
  return select(0.0, 1.0, s.world.x >= p.edge);
}
${PAINT}`;
/** The same paint and no coverage: the material every Render drew before this row. */
const WHOLE = `struct Params {
  edge: f32, // @default 0
};
${PAINT}`;

interface Stage {
  /** The card's points; absent, the wall alone. */
  readonly card?: ReadonlyArray<Vec3>;
  readonly source?: string;
  readonly material?: Record<string, unknown>;
  readonly geometry?: Record<string, unknown>;
  readonly light?: Record<string, unknown> | null;
  readonly render?: Record<string, unknown>;
  /** A per-vertex `keep` on the card's points, for a Tint in Map mode. */
  readonly keep?: ReadonlyArray<number>;
  /** A Solid wired into the material's Texture 1. */
  readonly mask?: readonly [number, number, number, number];
}

function stage(options: Stage) {
  const card = options.card;
  const cardPoints =
    card === undefined
      ? undefined
      : authoredPoints(
          "kernel_card",
          card,
          options.keep === undefined ? [] : [{ name: "keep", type: "vec4f", values: options.keep.map((value) => [value, 0, 0, 1]) }],
        );
  const nodes: GraphNode[] = [
    authoredPoints("kernel_wall", WALL).node,
    curveNode("topology_wall", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("material_wall", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] }),
    curveNode("geometry_wall", "geometry", { mode: "surface", material: "material_wall" }),
    ...(cardPoints === undefined
      ? []
      : [
          cardPoints.node,
          curveNode("topology_card", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
          curveNode("material_card", "materialWgsl", { model: "lambert", source: options.source ?? CUTS, ...options.material }),
          curveNode("geometry_card", "geometry", { mode: "surface", material: "material_card", ...options.geometry }),
        ]),
    ...(options.mask === undefined ? [] : [curveNode("solid_mask", "solid", { color: [...options.mask] })]),
    curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 8, near: 0.1, far: 10 }),
    ...(options.light === null ? [] : [curveNode("light_key", "light", { kind: "directional", direction: [0, 0, -1], intensity: 1, color: [1, 1, 1, 1], shadows: true, shadowExtent: 4, shadowSoftness: 0, ...options.light })]),
    curveNode("render_shot", "render", {
      shading: "loom",
      scenes: card === undefined ? "geometry_wall" : "geometry_wall, geometry_card",
      camera: "camera_shot",
      lights: options.light === null ? "" : "light_key",
      background: [0, 0, 0, 1],
      ambientIntensity: 0,
      ...options.render,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_wall", "out"], ["topology_wall", "points"]),
    curveEdge(["topology_wall", "out"], ["geometry_wall", "points"]),
    ...(card === undefined ? [] : [curveEdge(["kernel_card", "out"], ["topology_card", "points"]), curveEdge(["topology_card", "out"], ["geometry_card", "points"])]),
    ...(options.mask === undefined ? [] : [curveEdge(["solid_mask", "out"], ["material_card", "texture1"])]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

/** One of the Render's pictures, whole. */
const picture = (options: Stage, port = "out"): Promise<Uint8Array> => {
  const ports: ReadPort[] = port === "out" ? [] : [{ nodeId: "render_shot", portId: port }];
  return onDawn(
    stage(options),
    async (session) => {
      const image = port === "out" ? await session.readOutput() : await session.readPort("render_shot", port);
      expect([image.width, image.height, image.rowStride]).toEqual([SIZE, SIZE, SIZE * 4]);
      return image.bytes;
    },
    SIZE,
    0,
    ports,
  );
};

const at = (bytes: Uint8Array, column: number, row: number): number[] => Array.from(bytes.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 4));
const inRect = (column: number, row: number, columns: readonly [number, number]): boolean => column >= columns[0] && column <= columns[1] && row >= 24 && row <= 39;
/** Columns of the card's rows 24..39, by the world x they run between. */
const KEPT: readonly [number, number] = [32, 39];
const CARD: readonly [number, number] = [24, 39];

/**
 * The picture said whole: every pixel inside the columns (of the card's rows) is `inside`,
 * every other one is `outside(column, row)`. The first pixel that is neither is named.
 */
function expectPicture(bytes: Uint8Array, columns: readonly [number, number], inside: readonly number[], outside: (column: number, row: number) => readonly number[]): void {
  const wrong: Array<[number, number, number[], number[]]> = [];
  for (let row = 0; row < SIZE; row += 1) {
    for (let column = 0; column < SIZE; column += 1) {
      const expected = [...(inRect(column, row, columns) ? inside : outside(column, row))];
      const found = at(bytes, column, row);
      if (found.some((value, channel) => value !== expected[channel])) wrong.push([column, row, found, expected]);
    }
  }
  expect(wrong.slice(0, 4)).toEqual([]);
}

describe("T1910b: what a cut card leaves in the picture and in the light is what half a card leaves", () => {
  it("the lit picture: the kept half is drawn, and the wall behind the half that is cut is LIT", async () => {
    const bare = await picture({});
    const wall = at(bare, 4, 4);
    expect(wall[0]).toBeGreaterThan(200);
    /* The literal bug: the wall seen through the cut was in the shadow of a card that is not there. */
    const cut = await picture({ card: WHOLE_CARD });
    expectPicture(cut, KEPT, [255, 0, 0, 255], (column, row) => at(bare, column, row));
    /* And it is half a card's picture, to the byte. */
    expect(Buffer.compare(cut, await picture({ card: HALF_CARD, source: WHOLE }))).toBe(0);
  }, 180_000);

  it("the shadow it throws: a Shadow Only card darkens exactly the texels behind what it keeps", async () => {
    const bare = await picture({});
    const lit = (column: number, row: number): number[] => at(bare, column, row);
    const shadowOnly = { geometry: { shadowOnly: true } };
    /* Ambient is 0: a shadowed wall is black. */
    expectPicture(await picture({ card: WHOLE_CARD, ...shadowOnly }), KEPT, [0, 0, 0, 255], lit);
    /* The edge cut: the same card in a material that declares no coverage casts all of itself. */
    expectPicture(await picture({ card: WHOLE_CARD, source: WHOLE, ...shadowOnly }), CARD, [0, 0, 0, 255], lit);
    /* The cut is the material's own Params in the light's sweep too: moved half a unit, four columns. */
    expectPicture(await picture({ card: WHOLE_CARD, material: { edge: -0.5 }, ...shadowOnly }), [28, 39], [0, 0, 0, 255], lit);
  }, 240_000);

  it("the Depth output: the card's depth where it is kept, the wall's where it is cut", async () => {
    const depth = await picture({ card: WHOLE_CARD, render: { depthOutput: true } }, "depth");
    const reds = (bytes: Uint8Array): number[] => Array.from({ length: SIZE * SIZE }, (_, pixel) => bytes[pixel * 4] as number);
    expect(reds(depth)).toEqual(Array.from({ length: SIZE * SIZE }, (_, pixel) => (inRect(pixel % SIZE, Math.floor(pixel / SIZE), KEPT) ? 102 : 153)));
    /* The edge cut: with no coverage the whole card is in it. */
    const whole = await picture({ card: WHOLE_CARD, source: WHOLE, render: { depthOutput: true } }, "depth");
    expect(reds(whole)).toEqual(Array.from({ length: SIZE * SIZE }, (_, pixel) => (inRect(pixel % SIZE, Math.floor(pixel / SIZE), CARD) ? 102 : 153)));
  }, 180_000);

  it("the Shadow output: the matte is the kept half's shadow, and the cut half is the wall", async () => {
    /* Shadow Only: the matte of the wall, 1 in red where the light's map holds the card. */
    const cast = await picture({ card: WHOLE_CARD, geometry: { shadowOnly: true }, render: { shadowOutput: true } }, "shadow");
    expectPicture(cast, KEPT, [255, 0, 0, 255], () => [0, 0, 0, 255]);
    /* In the picture: the kept half hides its own shadow, and the wall through the cut is unshadowed. */
    const seen = await picture({ card: WHOLE_CARD, render: { shadowOutput: true } }, "shadow");
    expectPicture(seen, KEPT, [0, 0, 0, 255], () => [0, 0, 0, 255]);
  }, 180_000);

  it("the occlusion: the wall beside the half that is cut is not occluded by it", async () => {
    /* Ambient only, so the picture is the occlusion. The card stands a quarter of a unit in
       front of the wall and darkens the wall along its edges. */
    const near = (points: ReadonlyArray<Vec3>): Vec3[] => points.map(([x, y]) => [x, y, -1.75] as const);
    const ambient = { light: null, render: { ambientIntensity: 0.5, ambientOcclusion: true, aoRadius: 1, aoIntensity: 1 } };
    const bare = await picture(ambient);
    const cut = await picture({ card: near(WHOLE_CARD), ...ambient });
    const whole = await picture({ card: near(WHOLE_CARD), source: WHOLE, ...ambient });
    const half = await picture({ card: near(HALF_CARD), source: WHOLE, ...ambient });
    const red = (bytes: Uint8Array, column: number): number => at(bytes, column, 32)[0] as number;
    /* The whole picture is half a card's: the occlusion prepass holds the kept half and no more. */
    expect(Buffer.compare(cut, half)).toBe(0);
    /* What that rules out, by name. Column 23 is the wall just left of the WHOLE card: a whole
       card darkens it below what the kept half, a unit away, leaves there. */
    expect(red(whole, 23)).toBeLessThan(red(cut, 23));
    /* Column 31 is the wall seen through the cut, beside the kept half, which does occlude it;
       far from any card the wall is the bare wall's. */
    expect(red(cut, 31)).toBeLessThan(red(bare, 31));
    expect(Array.from({ length: 16 }, (_, column) => red(cut, column))).toEqual(Array.from({ length: 16 }, (_, column) => red(bare, column)));
  }, 240_000);
});

describe("T1910b: a coverage reads in a sweep what it reads in the picture", () => {
  const shadowOnly = { geometry: { shadowOnly: true } };

  it("a Tint in Map mode: the cut follows the points' own attribute into the light's map", async () => {
    const bare = await picture({});
    /* `keep` is 0 on the card's left two points and 1 on its right two: across the card it is
       (x + 1) ÷ 2, a half at x = 0. */
    const source = `fn coverage(s: SurfaceIn, p: Params) -> f32 {
  return step(0.5, s.tint.x);
}
${PAINT}`;
    const mapped = { card: WHOLE_CARD, source, keep: [0, 1, 0, 1], geometry: { shadowOnly: true, tint: mappedTo("keep", [1, 1, 1, 1]) } };
    expectPicture(await picture(mapped), KEPT, [0, 0, 0, 255], (column, row) => at(bare, column, row));
    /* The wire cut: unmapped, the tint is 1 everywhere and the card casts whole. */
    expectPicture(await picture({ ...mapped, geometry: shadowOnly.geometry }), CARD, [0, 0, 0, 255], (column, row) => at(bare, column, row));
  }, 180_000);

  it("a texture input: the sweep binds what the source names", async () => {
    const bare = await picture({});
    const source = `// @texture mask
fn coverage(s: SurfaceIn, p: Params) -> f32 {
  return textureLoad(mask, vec2i(0, 0), 0).r * select(0.0, 1.0, s.world.x >= 0.0);
}
${PAINT}`;
    expectPicture(await picture({ card: WHOLE_CARD, source, mask: [1, 1, 1, 1], ...shadowOnly }), KEPT, [0, 0, 0, 255], (column, row) => at(bare, column, row));
    /* The wire cut: a black texture and the card casts nothing at all. */
    expect(Buffer.compare(await picture({ card: WHOLE_CARD, source, mask: [0, 0, 0, 1], ...shadowOnly }), bare)).toBe(0);
  }, 180_000);

  it("a point light's cube: the cut half casts nothing into any face", async () => {
    /* The lamp is 2 in front of the card and 4 in front of the wall, so the card's shadow is
       twice the card: the kept half lands on x 0..2, y −2..2 (columns 32..47, rows 16..47) and
       the cut half would land on columns 16..31. A face's tile is not on pixel boundaries, so
       the two pixels along each edge are left unread. */
    const lamp = { light: { kind: "point", position: [0, 0, 2], intensity: 8, shadowExtent: 12 } };
    const bare = await picture(lamp);
    const cast = await picture({ card: WHOLE_CARD, geometry: { shadowOnly: true }, ...lamp });
    for (let row = 18; row <= 45; row += 1) {
      for (let column = 34; column <= 45; column += 1) expect([column, row, at(cast, column, row)]).toEqual([column, row, [0, 0, 0, 255]]);
      for (let column = 2; column <= 29; column += 1) expect([column, row, at(cast, column, row)]).toEqual([column, row, at(bare, column, row)]);
    }
    expect(at(bare, 24, 32)[0]).toBeGreaterThan(40);
    /* The edge cut: with no coverage the other half is in shadow as well. */
    const whole = await picture({ card: WHOLE_CARD, source: WHOLE, geometry: { shadowOnly: true }, ...lamp });
    expect(at(whole, 24, 32)).toEqual([0, 0, 0, 255]);
  }, 180_000);

  it("T1915b: a spot's one map: the cut half casts nothing into it", async () => {
    /* The point light's case, the lamp a Spot shining down the view: Cone 110 holds the whole
       wall that is read. The map's texel is 0.18 on the wall, a pixel and a half, and the same two
       pixels along each edge are left unread. */
    const lamp = { light: { kind: "spot", position: [0, 0, 2], direction: [0, 0, -1], cone: 110, coneSoftness: 0, intensity: 8, shadowExtent: 12 } };
    const bare = await picture(lamp);
    const cast = await picture({ card: WHOLE_CARD, geometry: { shadowOnly: true }, ...lamp });
    for (let row = 18; row <= 45; row += 1) {
      for (let column = 34; column <= 45; column += 1) expect([column, row, at(cast, column, row)]).toEqual([column, row, [0, 0, 0, 255]]);
      for (let column = 2; column <= 29; column += 1) expect([column, row, at(cast, column, row)]).toEqual([column, row, at(bare, column, row)]);
    }
    expect(at(bare, 24, 32)[0]).toBeGreaterThan(40);
    /* The edge cut: with no coverage the other half is in shadow as well. */
    const whole = await picture({ card: WHOLE_CARD, source: WHOLE, geometry: { shadowOnly: true }, ...lamp });
    expect(at(whole, 24, 32)).toEqual([0, 0, 0, 255]);
  }, 180_000);
});
