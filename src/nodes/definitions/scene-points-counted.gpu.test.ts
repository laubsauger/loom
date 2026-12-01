import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import { curveEdge, curveGraph, curveNode, onDawn, type ReadPort } from "./curve-test-support.ts";

/**
 * T1911b — POINTS OVER A LIVE COUNT, on a real device.
 *
 * The bug, as it was found: a Geometry in Points mode refused the output of a Point Kernel
 * (Advanced) by name ("a points draw addresses a fixed capacity"), so a population that is
 * born and dies could only be drawn as solid primitives: fine dust was an octahedron a pixel
 * wide, with no soft edge.
 *
 * The kernel below has eight slots. Each point takes its slot as its id on the first frame
 * and stands at x = id − 3.5; the odd ids die. The four survivors are compacted into the
 * first four slots, and the last four hold what died there.
 *
 * The camera is orthographic, 8 units high on 64 pixels: 8 pixels a unit. A billboard's
 * half-width is the Geometry's Size, so at Size 0.5 a splat is 8 × 8 pixels and its pixel
 * centres are at ±1/8, ±3/8, ±5/8 and ±7/8 of its half-width. The survivors stand two units
 * apart: no two splats touch.
 */

const SIZE = 64;
const SIM = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  if (ctx.frameIndex == 0u) { q.id = ctx.index; }
  q.position = vec3f(f32(q.id) - 3.5, 0.0, 0.0);
  q.velocity = vec3f(0.0);
  if (q.id % 2u == 1u) { q.alive = 0u; }
  return q;
}`;
/** Where the survivors stand, and where the dead stood. */
const ALIVE = [-3.5, -1.5, 0.5, 2.5];

function stage(geometry: Record<string, unknown> = {}, render: Record<string, unknown> = {}) {
  const nodes: GraphNode[] = [
    curveNode("kernel_sim", "pointKernelAdvanced", { capacity: 8, seed: 1, kernel: SIM }),
    curveNode("material_dust", "materialUnlit", { color: [1, 1, 1, 1] }),
    curveNode("geometry_dust", "geometry", { mode: "points", material: "material_dust", scale: 0.5, ...geometry }),
    curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 8, near: 0.1, far: 10 }),
    curveNode("render_shot", "render", { scenes: "geometry_dust", camera: "camera_shot", lights: "", background: [0, 0, 0, 1], ...render }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [curveEdge(["kernel_sim", "out"], ["geometry_dust", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])]);
}

/** A picture three frames in: the deaths of frame 0 are compacted and counted by then. */
const picture = (geometry: Record<string, unknown> = {}, render: Record<string, unknown> = {}, port = "out"): Promise<Uint8Array> => {
  /* The Render's own port, in linear light: the Output node after it encodes for a display. */
  const ports: ReadPort[] = [{ nodeId: "render_shot", portId: port }];
  return onDawn(
    stage(geometry, render),
    async (session) => {
      session.renderFrame(1);
      session.renderFrame(2);
      const image = await session.readPort("render_shot", port);
      expect([image.width, image.height, image.rowStride]).toEqual([SIZE, SIZE, SIZE * 4]);
      return image.bytes;
    },
    SIZE,
    0,
    ports,
  );
};

const red = (bytes: Uint8Array, column: number, row: number): number => bytes[(row * SIZE + column) * 4] as number;
/** The pixels inside the squares of half-width `half` (world units) about each x, on the row y = 0. */
const squares = (centres: readonly number[], half: number): boolean[] =>
  Array.from({ length: SIZE * SIZE }, (_, pixel) => {
    const x = ((pixel % SIZE) + 0.5) / 8 - 4;
    const y = 4 - (Math.floor(pixel / SIZE) + 0.5) / 8;
    return centres.some((centre) => Math.abs(x - centre) < half && Math.abs(y) < half);
  });
const drawnMask = (bytes: Uint8Array, drawn: (value: number) => boolean = (value) => value > 0): boolean[] => Array.from({ length: SIZE * SIZE }, (_, pixel) => drawn(bytes[pixel * 4] as number));
const countOf = (mask: readonly boolean[]): number => mask.filter(Boolean).length;

describe("T1911b: a Geometry in Points mode draws a counted pointset's live points", () => {
  it("exactly the survivors are splats, and a dead slot draws nothing", async () => {
    const drawn = drawnMask(await picture({ scale: 0.25 }));
    /* Four splats of 4 × 4 pixels: 64 pixels, and they are these. */
    expect(countOf(drawn)).toBe(4 * 16);
    expect(drawn).toEqual(squares(ALIVE, 0.25));
    /* Said once more by name: nothing where the odd ids stood. */
    for (const x of [-2.5, -0.5, 1.5, 3.5]) expect([x, red(await picture({ scale: 0.25 }), Math.floor((x + 4) * 8), 32)]).toEqual([x, 0]);
  }, 180_000);

  it("the Depth output holds the live splats and no dead one", async () => {
    const depth = await picture({ scale: 0.25 }, { depthOutput: true }, "depth");
    /* The far plane is 10 from an eye 4 in front of the points: 0.4, byte 102; nothing is 255. */
    expect(drawnMask(depth, (value) => value === 102)).toEqual(squares(ALIVE, 0.25));
    expect(countOf(drawnMask(depth, (value) => value !== 102 && value !== 255))).toBe(0);
  }, 180_000);

  it("a Group is asked of the live points", async () => {
    expect(drawnMask(await picture({ scale: 0.25, group: "p.position.x > 0.0" }))).toEqual(squares([0.5, 2.5], 0.25));
  }, 180_000);
});

describe("T1911b: Soft and Spherical on a counted pointset's splats", () => {
  /** The eight pixels across the splat at x = 0.5 (columns 32..39), on a row through its middle. */
  const across = (bytes: Uint8Array, row = 31): number[] => Array.from({ length: 8 }, (_, k) => red(bytes, 32 + k, row));

  it("Soft falls off across the splat by its documented profile: (1 − |x|) ÷ Soft, of the half-width", async () => {
    /* Pixel centres at |x| = 7/8, 5/8, 3/8, 1/8 of the half-width. Unlit white, premultiplied. */
    const profile = (soft: number): number[] => [7, 5, 3, 1, 1, 3, 5, 7].map((eighths) => Math.round(255 * Math.min(1, Math.max(0, (1 - eighths / 8) / soft))));
    expect(across(await picture({ soft: 1 }))).toEqual(profile(1));
    expect(profile(1)).toEqual([32, 96, 159, 223, 223, 159, 96, 32]);
    expect(across(await picture({ soft: 0.5 }))).toEqual(profile(0.5));
    expect(profile(0.5)).toEqual([64, 191, 255, 255, 255, 255, 191, 64]);
    /* The edge cut: Soft 0 is the hard square. */
    expect(across(await picture({}))).toEqual([255, 255, 255, 255, 255, 255, 255, 255]);
    /* The profile is across the billboard only: every row of the splat is the same. */
    const soft = await picture({ soft: 1 });
    for (let row = 28; row <= 35; row += 1) expect([row, across(soft, row)]).toEqual([row, profile(1)]);
    /* And the dead slots stay dead under it. */
    expect(drawnMask(soft)).toEqual(squares(ALIVE, 0.5));
  }, 240_000);

  it("Spherical is a round splat: soft by its radius, shaded from the tint's alpha", async () => {
    const round = await picture({ soft: 1, spherical: true });
    /* The same formula the shader states, at a pixel's centre (px, py) in eighths of the
       half-width. The tint is unmapped, so its alpha is 1: the light arrives from azimuth π. */
    const expected = (px: number, py: number): number => {
      const x = px / 8;
      const y = py / 8;
      const r = Math.hypot(x, y);
      const cover = Math.min(1, Math.max(0, 1 - r));
      const n = [x, y, Math.sqrt(Math.max(0, 1 - r * r))];
      const l = [Math.cos(Math.PI), Math.sin(Math.PI), 0.55];
      const length = Math.hypot(...l);
      const lit = Math.max(0, (n[0]! * l[0]! + n[1]! * l[1]! + n[2]! * l[2]!) / length);
      return 255 * cover * (0.25 + 0.75 * lit);
    };
    /* Column 32 + k is px = 2k − 7; row 28 + k is py = 7 − 2k. */
    for (const [column, row] of [[35, 31], [36, 31], [33, 31], [38, 31], [35, 29], [36, 34]] as const) {
      const value = red(round, column, row);
      const exact = expected(2 * (column - 32) - 7, 7 - 2 * (row - 28));
      expect([column, row, Math.abs(value - exact) <= 1]).toEqual([column, row, true]);
    }
    /* Round: a corner pixel is outside the unit circle and holds nothing; the lit side is brighter. */
    expect(red(round, 32, 28)).toBe(0);
    expect(red(round, 39, 35)).toBe(0);
    expect(red(round, 35, 31)).toBeGreaterThan(red(round, 36, 31) + 20);
    /* Only the live points are motes. */
    expect(drawnMask(round).every((drawn, pixel) => !drawn || (squares(ALIVE, 0.5)[pixel] as boolean))).toBe(true);
    for (const x of ALIVE) expect([x, red(round, Math.floor((x + 4) * 8) - 1, 31)]).toEqual([x, red(round, 35, 31)]);
  }, 180_000);

  it("Blend: Additive sums the splat's light onto the picture, by its coverage", async () => {
    /* A backdrop colour is display-referred: 0.25 is 0.0509 in linear light (byte 13). The
       splat adds 255 × cover to it, with the profile above. */
    const backdrop = ((0.25 + 0.055) / 1.055) ** 2.4;
    const picked = await picture({ soft: 1, blend: "additive" }, { background: [0.25, 0.25, 0.25, 1] });
    expect(red(picked, 0, 0)).toBe(Math.round(255 * backdrop));
    expect(across(picked)).toEqual([7, 5, 3, 1, 1, 3, 5, 7].map((eighths) => Math.round(255 * (backdrop + (1 - eighths / 8)))));
    /* The edge cut: opaque, the splat replaces the backdrop instead. */
    expect(across(await picture({ soft: 1 }, { background: [0.25, 0.25, 0.25, 1] }))).toEqual([32, 96, 159, 223, 223, 159, 96, 32]);
  }, 180_000);
});
