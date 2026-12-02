import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import { lineCasts, type Vec3 } from "../../points/lines.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, onDawn } from "./curve-test-support.ts";

/**
 * T1889b slice 2 — LINES CAST AND RECEIVE SHADOWS, on a real device.
 *
 * A line stands in for a cylinder, so in a light's own sweep its ribbon faces the LIGHT.
 * The claims are about the shadow on a wall behind the lines, in pixels:
 *
 *  - its WIDTH is the cylinder's seen from the light, not the width of the ribbon the camera
 *    was shown (those differ whenever the light is not the camera);
 *  - a coat of lines thinner than a texel of the shadow map casts its own share of them,
 *    the ones the CPU reference names, and the receiver's filter turns each into the exact
 *    fraction of its taps;
 *  - lines receive a shadow as any surface does.
 *
 * The camera is orthographic, 2 units high on 64 pixels (32 pixels a unit). A directional
 * map is twice the output: with Shadow Extent 1 it is 128 texels over 2 units, 64 a unit,
 * two texels to a pixel.
 */

const SIZE = 64;
const WALL_Z = -0.5;
const WALL: ReadonlyArray<Vec3> = [[-1, -1, WALL_Z], [1, -1, WALL_Z], [-1, 1, WALL_Z], [1, 1, WALL_Z]];

interface ShadowCase {
  readonly strips: ReadonlyArray<ReadonlyArray<Vec3>>;
  readonly geometry?: Record<string, unknown>;
  readonly light: Record<string, unknown>;
  /** A flat screen in front of the lines, seen by the light and not by the camera. */
  readonly screen?: ReadonlyArray<Vec3>;
  /** Leave the lines out of the scene altogether: the wall under the light alone. */
  readonly withoutLines?: boolean;
}

function shadowGraph(options: ShadowCase) {
  const matte = { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] };
  const nodes: GraphNode[] = [
    authoredPoints("kernel_wall", WALL).node,
    curveNode("topology_wall", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("material_matte", "materialPhong", matte),
    curveNode("geometry_wall", "geometry", { mode: "surface", material: "material_matte" }),
    authoredPoints("kernel_lines", options.strips.flat()).node,
    curveNode("topology_lines", "pointTopology", { connectivity: "strips", cols: options.strips[0]!.length, rows: options.strips.length }),
    curveNode("geometry_lines", "geometry", { mode: "lines", material: "material_matte", scale: 0.125, tipWidth: 1, minPixelWidth: 0, ...options.geometry }),
    ...(options.screen === undefined
      ? []
      : [
          authoredPoints("kernel_screen", options.screen).node,
          curveNode("topology_screen", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
          curveNode("geometry_screen", "geometry", { mode: "surface", material: "material_matte", shadowOnly: true }),
        ]),
    curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 2, near: 0.1, far: 20 }),
    curveNode("light_key", "light", { kind: "directional", intensity: 1, color: [1, 1, 1, 1], shadows: true, shadowExtent: 1, shadowSoftness: 0, ...options.light }),
    curveNode("render_shot", "render", {
      scenes: ["geometry_wall", ...(options.withoutLines === true ? [] : ["geometry_lines"]), ...(options.screen === undefined ? [] : ["geometry_screen"])].join(", "),
      camera: "camera_shot",
      lights: "light_key",
      background: [0, 0, 0, 1],
      ambientIntensity: 0,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_wall", "out"], ["topology_wall", "points"]),
    curveEdge(["topology_wall", "out"], ["geometry_wall", "points"]),
    curveEdge(["kernel_lines", "out"], ["topology_lines", "points"]),
    curveEdge(["topology_lines", "out"], ["geometry_lines", "points"]),
    ...(options.screen === undefined ? [] : [curveEdge(["kernel_screen", "out"], ["topology_screen", "points"]), curveEdge(["topology_screen", "out"], ["geometry_screen", "points"])]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

/** The red byte of every pixel of one row. */
const row = (options: ShadowCase, y: number): Promise<number[]> =>
  onDawn(shadowGraph(options), async (session) => {
    const image = await session.readOutput();
    return Array.from({ length: SIZE }, (_, x) => image.bytes[y * image.rowStride + x * 4] as number);
  }, SIZE);

describe("T1889b: a line's shadow is the cylinder's, seen from the light", () => {
  /* A light from the right, 45 degrees off the view: it travels −x as fast as it travels −z. */
  const SIDE = { direction: [-1, 0, -1] };
  /* An upright line at x = 0.25, radius 0.125. The wall is half a unit behind it, so its
     shadow falls half a unit to the left, about x = −0.25: pixel 24. */
  const UPRIGHT: ReadonlyArray<Vec3> = [[0.25, -0.75, 0], [0.25, 0.75, 0]];

  it("is as wide as the cylinder across the light, not as the ribbon the camera sees", async () => {
    const lit = await row({ strips: [UPRIGHT], light: SIDE, withoutLines: true }, 32);
    const shadowed = await row({ strips: [UPRIGHT], light: SIDE }, 32);
    const wall = lit[20] as number;
    expect(wall).toBeGreaterThan(100);
    /* The wall to the left of the line, columns 8 to 35: dark where the shadow is. */
    const dark = Array.from({ length: 28 }, (_, k) => 8 + k).filter((x) => (shadowed[x] as number) === 0);
    /* Across the light the cylinder is 0.25 wide; on a wall the light strikes at 45 degrees
       that is 0.25 ÷ cos 45 = 0.354 units, 11.3 pixels. A ribbon that faced the CAMERA in the
       light's sweep would lie in the wall's own plane and cast its 0.25, 8 pixels. */
    expect(dark.length).toBeGreaterThanOrEqual(11);
    expect(dark.length).toBeLessThanOrEqual(12);
    /* It is one run, centred where the light carries the axis: x = −0.25, pixel 24. */
    expect((dark[dark.length - 1] as number) - (dark[0] as number)).toBe(dark.length - 1);
    expect(Math.abs(((dark[0] as number) + (dark[dark.length - 1] as number) + 1) / 2 - 24)).toBeLessThanOrEqual(0.5);
    /* Off the shadow the wall is as it was. */
    expect(shadowed[8]).toBe(wall);
    expect(shadowed[4]).toBe(wall);
  }, 120_000);

  it("the edge cut: left out of the light's casters, the line is drawn and the wall is whole", async () => {
    const lit = await row({ strips: [UPRIGHT], light: SIDE, withoutLines: true }, 32);
    const excluded = await row({ strips: [UPRIGHT], light: { ...SIDE, shadowExclude: "geometry_lines" } }, 32);
    for (let x = 4; x < 36; x += 1) expect([x, excluded[x]]).toEqual([x, lit[x]]);
    /* And the line is still in the picture, lit on the side the light is. */
    expect(Math.max(...excluded.slice(36, 44))).toBeGreaterThan(0);
  }, 120_000);

  it("a line does not shadow itself: its lit side is what it is with no shadow at all", async () => {
    const casting = await row({ strips: [UPRIGHT], light: SIDE }, 32);
    const plain = await row({ strips: [UPRIGHT], light: { ...SIDE, shadows: false } }, 32);
    expect(casting.slice(36, 44)).toEqual(plain.slice(36, 44));
    expect(Math.max(...plain.slice(36, 44))).toBeGreaterThan(100);
  }, 120_000);
});

describe("T1889b: lines thinner than a texel cast their share of a texel", () => {
  /* The light shines down the view. Twelve upright lines, each on the centre of a texel of
     the map (texel j is centred at (j + 0.5) / 64 − 1), eight texels apart: texel 2p is the
     left texel of pixel p, at p = 10, 14, … 54. A quarter of a texel wide. They are Shadow
     Only: in the light's sweep and in nothing the camera draws, so the wall is seen bare. */
  const PIXELS = Array.from({ length: 12 }, (_, k) => 10 + 4 * k);
  const LINES = PIXELS.map((p): Vec3[] => {
    const x = (2 * p + 0.5) / 64 - 1;
    return [[x, -0.9, 0], [x, 0.9, 0]];
  });
  const QUARTER = 1 / 512;
  const DOWN = { direction: [0, 0, -1], shadowSoftness: 1 };
  const thin = (shadowDensity: number): ShadowCase => ({ strips: LINES, geometry: { scale: QUARTER, minPixelWidth: 1, shadowOnly: true, shadowDensity }, light: DOWN });

  it("the lines that cast are the ones their own numbers name, and each darkens its pixel by exactly its taps", async () => {
    const bare = (await row({ strips: LINES, light: DOWN, withoutLines: true }, 32))[20] as number;
    /* The receiver's kernel is a box three texels wide centred where the pixel falls in the map
       (T1967b): pixel p falls at 2p + 1 texels, the boundary between texels 2p and 2p + 1, so its
       box [2p − ½, 2p + 2½] holds the line's texel whole, a third of the box. Pixel p − 1's box,
       [2p − 2½, 2p + ½], holds half of it, a sixth; pixel p + 1's none. */
    const third = (await row({ strips: LINES, light: { ...DOWN, intensity: 2 / 3 }, withoutLines: true }, 32))[20] as number;
    const sixth = (await row({ strips: LINES, light: { ...DOWN, intensity: 5 / 6 }, withoutLines: true }, 32))[20] as number;
    expect(bare).toBeGreaterThan(sixth + 10);
    expect(sixth).toBeGreaterThan(third + 10);
    for (const shadowDensity of [2, 1]) {
      const wall = await row(thin(shadowDensity), 32);
      /* A quarter of a texel wide: a quarter of the lines cast at 1, half at 2. */
      const cast = PIXELS.map((_, line) => lineCasts(line, 0.25, shadowDensity));
      PIXELS.forEach((p, line) => {
        const [own, left] = cast[line] === true ? [third, sixth] : [bare, bare];
        expect([shadowDensity, line, Math.abs((wall[p] as number) - own) <= 1, Math.abs((wall[p - 1] as number) - left) <= 1]).toEqual([shadowDensity, line, true, true]);
        /* The pixel to the right has no tap on the line's texel, and the one beyond the left none. */
        expect([shadowDensity, line, wall[p - 2], wall[p + 1]]).toEqual([shadowDensity, line, bare, bare]);
      });
      if (shadowDensity === 2) {
        expect(cast.filter(Boolean).length).toBeGreaterThanOrEqual(3);
        expect(cast.filter(Boolean).length).toBeLessThanOrEqual(9);
      }
    }
  }, 240_000);

  it("Shadow Density 0 casts nothing, and a line a texel wide always casts", async () => {
    const bare = (await row({ strips: LINES, light: DOWN, withoutLines: true }, 32))[20] as number;
    const none = await row(thin(0), 32);
    expect(PIXELS.map((p) => none[p])).toEqual(PIXELS.map(() => bare));
    const whole = await row({ strips: LINES, geometry: { scale: 1 / 128, minPixelWidth: 1, shadowOnly: true, shadowDensity: 1 }, light: DOWN }, 32);
    expect(PIXELS.every((p) => (whole[p] as number) < bare - 20)).toBe(true);
  }, 180_000);
});

describe("T1889b: lines receive shadows", () => {
  it("the half of a line behind a screen is dark, and the other half is as lit as with no screen", async () => {
    const across: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0.5, 0, 0]];
    /* A screen half a unit in front of the lines, over x < 0. The light shines down the view. */
    const screen: ReadonlyArray<Vec3> = [[-1, -1, 0.5], [0, -1, 0.5], [-1, 1, 0.5], [0, 1, 0.5]];
    const down = { direction: [0, 0, -1] };
    const open = await row({ strips: [across], light: down }, 31);
    const behind = await row({ strips: [across], light: down, screen }, 31);
    expect(open[24]).toBeGreaterThan(100);
    expect(behind[24]).toBe(0);
    expect(behind[20]).toBe(0);
    expect(behind[40]).toBe(open[40]);
    expect(behind[44]).toBe(open[44]);
  }, 120_000);
});
