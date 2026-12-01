import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import { lineAlpha, lineCoverage, lineKept, lineMask, lineRibbon, type LineShape, type Vec3 } from "../../points/lines.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, mappedTo, onDawn, type AuthoredAttribute, type CurveSession, type ReadPort } from "./curve-test-support.ts";

/**
 * T1889b slice 1 — GEOMETRY, MODE: LINES, on a real device.
 *
 * Every strip of a pointset's claim is drawn as a ribbon that turns to face the camera. The
 * claims here are about the picture, because every structural fact about this mode ("one
 * instanced triangle strip, two vertices a station") is also true of a ribbon drawn wrong:
 * one that lies in a fixed plane, one whose width is in the wrong units, one that vanishes
 * edge-on. So each test COUNTS OR COMPARES PIXELS against the CPU reference
 * (`src/points/lines.ts`), which builds the same ribbon from the same numbers, or against
 * arithmetic stated in the test.
 *
 * The cameras are orthographic with a height of 2 on a 64-pixel target: 32 pixels a world
 * unit, so a pixel is a known place. Lines are laid with their edges ON pixel boundaries (or
 * well off the centres), so no pixel centre sits on an edge and the count is exact.
 */

const SIZE = 64;
const PIXELS_PER_UNIT = SIZE / 2;
const DEPTH: ReadPort = { nodeId: "render_shot", portId: "depth" };
const SHAPE: LineShape = { radius: 0.125, tipWidth: 1, taperFrom: 0.6, minPixelWidth: 0, density: 1 };
const ACROSS: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0.5, 0, 0]];

interface LinesCase {
  readonly strips: ReadonlyArray<ReadonlyArray<Vec3>>;
  readonly extras?: ReadonlyArray<AuthoredAttribute>;
  readonly geometry?: Record<string, unknown>;
  readonly material?: { readonly type: string; readonly parameters?: Record<string, unknown> };
  readonly camera?: Record<string, unknown>;
  readonly light?: Record<string, unknown>;
  readonly render?: Record<string, unknown>;
  /** A second geometry of lines in the same Render. */
  readonly second?: { readonly strips: ReadonlyArray<ReadonlyArray<Vec3>>; readonly geometry?: Record<string, unknown>; readonly colour?: readonly number[] };
}

function linesGraph(options: LinesCase) {
  const chain = (suffix: string, strips: ReadonlyArray<ReadonlyArray<Vec3>>, extras: ReadonlyArray<AuthoredAttribute>, geometry: Record<string, unknown>, material: string): { nodes: GraphNode[]; edges: Array<ReturnType<typeof curveEdge>> } => ({
    nodes: [
      authoredPoints(`kernel_lines${suffix}`, strips.flat(), extras).node,
      curveNode(`topology_lines${suffix}`, "pointTopology", { connectivity: "strips", cols: strips[0]!.length, rows: strips.length }),
      curveNode(`geometry_lines${suffix}`, "geometry", { mode: "lines", scale: SHAPE.radius, tipWidth: 1, minPixelWidth: 0, material, ...geometry }),
    ],
    edges: [
      curveEdge([`kernel_lines${suffix}`, "out"], [`topology_lines${suffix}`, "points"]),
      curveEdge([`topology_lines${suffix}`, "out"], [`geometry_lines${suffix}`, "points"]),
    ],
  });
  const first = chain("", options.strips, options.extras ?? [], options.geometry ?? {}, "material_lines");
  const second = options.second === undefined ? undefined : chain("_b", options.second.strips, [], options.second.geometry ?? {}, "material_lines_b");
  const material = options.material ?? { type: "materialUnlit", parameters: { color: [1, 1, 1, 1] } };
  return curveGraph(
    [
      ...first.nodes,
      ...(second?.nodes ?? []),
      curveNode("material_lines", material.type, material.parameters ?? {}),
      ...(options.second === undefined ? [] : [curveNode("material_lines_b", "materialUnlit", { color: options.second.colour ?? [1, 1, 1, 1] })]),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 2, near: 0.1, far: 20, ...options.camera }),
      ...(options.light === undefined ? [] : [curveNode("light_key", "light", options.light)]),
      curveNode("render_shot", "render", {
        scenes: second === undefined ? "geometry_lines" : "geometry_lines, geometry_lines_b",
        camera: "camera_shot",
        lights: options.light === undefined ? "" : "light_key",
        background: [0, 0, 0, 1],
        ambientIntensity: 0,
        ...options.render,
      }),
      curveNode("output_probe", "output"),
    ],
    [...first.edges, ...(second?.edges ?? []), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
  );
}

type Image = { bytes: Uint8Array; width: number; height: number; rowStride: number };
const red = (image: Image, x: number, y: number): number => image.bytes[y * image.rowStride + x * 4] as number;
const rgb = (image: Image, x: number, y: number): number[] => Array.from(image.bytes.subarray(y * image.rowStride + x * 4, y * image.rowStride + x * 4 + 3));
/** The lit pixels as a mask, row-major: anything above black. */
const litMask = (image: Image): Uint8Array => {
  const mask = new Uint8Array(image.width * image.height);
  for (let y = 0; y < image.height; y += 1) for (let x = 0; x < image.width; x += 1) mask[y * image.width + x] = red(image, x, y) > 0 || (image.bytes[y * image.rowStride + x * 4 + 1] as number) > 0 ? 1 : 0;
  return mask;
};
const count = (mask: Uint8Array): number => mask.reduce((sum, value) => sum + value, 0);

/** The clip matrix the lit draw was given: the Render's own, read off the plan. */
const viewProjectionOf = (session: CurveSession): number[] => {
  const pass = session.plan.passes.find((entry) => entry.id.includes("render_shot:scene:")) as { uniforms?: Record<string, unknown> } | undefined;
  const matrix = pass?.uniforms?.["viewProjection"];
  if (!Array.isArray(matrix)) throw new Error(`no lit draw with a viewProjection among ${session.plan.passes.map((entry) => entry.id).join(", ")}`);
  return matrix as number[];
};

const render = <T,>(options: LinesCase, body: (image: Image, session: CurveSession) => Promise<T> | T, ports: ReadonlyArray<ReadPort> = []): Promise<T> =>
  onDawn(linesGraph(options), async (session) => body(await session.readOutput(), session), SIZE, 0, ports);

/** What the reference says a one-sample rasteriser lights for these lines from this eye. */
function expectedMask(strips: ReadonlyArray<ReadonlyArray<Vec3>>, shape: LineShape, matrix: ArrayLike<number>, eye: Vec3, widths?: ReadonlyArray<ReadonlyArray<number>>): Uint8Array {
  const mask = new Uint8Array(SIZE * SIZE);
  strips.forEach((points, line) => {
    const ribbon = lineRibbon(points, shape, { matrix, height: SIZE, viewer: [eye[0], eye[1], eye[2], 1] }, line, widths?.[line]);
    lineCoverage(ribbon, matrix, SIZE, SIZE).forEach((value, index) => {
      if (value === 1) mask[index] = 1;
    });
  });
  return mask;
}

describe("T1889b: a line is a ribbon of its own width, drawn between its points", () => {
  it("covers exactly width × length pixels, the ones the CPU reference names", async () => {
    await render({ strips: [ACROSS] }, (image, session) => {
      const mask = litMask(image);
      /* Radius 0.125 is 8 pixels of width; the line is 1 unit, 32 pixels: rows 28 to 35, columns 16 to 47. */
      expect(count(mask)).toBe(8 * 32);
      expect(Array.from(mask)).toEqual(Array.from(expectedMask([ACROSS], SHAPE, viewProjectionOf(session), [0, 0, 4])));
      expect(red(image, 16, 28)).toBe(255);
      expect(red(image, 47, 35)).toBe(255);
      expect(red(image, 15, 31)).toBe(0);
      expect(red(image, 31, 27)).toBe(0);
    });
  }, 60_000);

  it("keeps its width when the camera goes round the line's axis: the ribbon turns to face it", async () => {
    /* The eye at 45 and at 80 degrees above the line, on its axis' circle. A ribbon fixed in
       the plane it had from the front would show cos 45 = 0.71 and cos 80 = 0.17 of its width. */
    for (const degrees of [45, 80]) {
      const angle = (degrees * Math.PI) / 180;
      const eye: Vec3 = [0, 4 * Math.sin(angle), 4 * Math.cos(angle)];
      await render({ strips: [ACROSS], camera: { eye } }, (image, session) => {
        const mask = litMask(image);
        expect([degrees, count(mask)]).toEqual([degrees, 8 * 32]);
        expect(Array.from(mask)).toEqual(Array.from(expectedMask([ACROSS], SHAPE, viewProjectionOf(session), eye)));
      });
    }
  }, 120_000);

  it("a line aimed at the eye draws inside a width squared, orthographic and in perspective", async () => {
    const toward: ReadonlyArray<Vec3> = [[0, 0, -0.5], [0, 0, 0.5]];
    await render({ strips: [toward] }, (image) => {
      /* End on, the ribbon has no length on screen: nothing, or a sliver inside its own width. */
      expect(count(litMask(image))).toBeLessThanOrEqual(8 * 8);
    });
    await render({ strips: [toward], camera: { ortho: false, fov: 30 } }, (image) => {
      const mask = litMask(image);
      expect(count(mask)).toBeLessThanOrEqual(2 * 8 * 8);
      /* And it is where the line is: nothing outside the middle of the frame. */
      for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) if (mask[y * SIZE + x] === 1) expect(Math.max(Math.abs(x - 31.5), Math.abs(y - 31.5))).toBeLessThan(12);
    });
  }, 120_000);

  it("a padded line (its last point repeated) is the line, and draws nothing more", async () => {
    const padded: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0.5, 0, 0], [0.5, 0, 0], [0.5, 0, 0]];
    await render({ strips: [padded] }, (image) => {
      expect(count(litMask(image))).toBe(8 * 32);
    });
  }, 60_000);
});

describe("T1889b: width, taper and the floor", () => {
  it("Size in Map mode multiplies the radius per point, and the unmapped line is the whole width", async () => {
    const half: AuthoredAttribute = { name: "width", type: "f32", values: [0.5, 0.5] };
    await render({ strips: [ACROSS], extras: [half], geometry: { scale: mappedTo("width", SHAPE.radius) } }, (image) => {
      expect(count(litMask(image))).toBe(4 * 32);
    });
    /* The edge cut: the same points and attribute, Size a constant. */
    await render({ strips: [ACROSS], extras: [half] }, (image) => {
      expect(count(litMask(image))).toBe(8 * 32);
    });
  }, 120_000);

  it("a channel of a vector maps the width too", async () => {
    const wide: AuthoredAttribute = { name: "wide", type: "vec4f", values: [[0, 0, 0.25, 0], [0, 0, 0.25, 0]] };
    await render({ strips: [ACROSS], extras: [wide], geometry: { scale: mappedTo("wide", SHAPE.radius, "z") } }, (image) => {
      expect(count(litMask(image))).toBe(2 * 32);
    });
  }, 60_000);

  it("tapers toward the last point as the reference says, pixel for pixel", async () => {
    /* Off the pixel grid on purpose: a tapering edge is a diagonal, and no centre may sit on it. */
    const line: ReadonlyArray<Vec3> = [[-0.613, 0.0117, 0], [0.007, 0.0117, 0], [0.627, 0.0117, 0]];
    const shape: LineShape = { ...SHAPE, radius: 0.2, tipWidth: 0.25, taperFrom: 0 };
    await render({ strips: [line], geometry: { scale: 0.2, tipWidth: 0.25, taperFrom: 0 } }, async (image, session) => {
      const mask = litMask(image);
      expect(Array.from(mask)).toEqual(Array.from(expectedMask([line], shape, viewProjectionOf(session), [0, 0, 4])));
      /* Wide at its first point, a quarter of that at its last. */
      const column = (x: number): number => Array.from({ length: SIZE }, (_, y) => mask[y * SIZE + x] as number).reduce((sum, value) => sum + value, 0);
      expect(column(13)).toBe(13);
      expect(column(51)).toBe(3);
    });
    /* The edge cut: Tip Width 1 is a parallel ribbon. */
    await render({ strips: [line], geometry: { scale: 0.2, tipWidth: 1 } }, (image) => {
      const mask = litMask(image);
      const column = (x: number): number => Array.from({ length: SIZE }, (_, y) => mask[y * SIZE + x] as number).reduce((sum, value) => sum + value, 0);
      expect(column(51)).toBe(column(13));
    });
  }, 120_000);

  it("Min Pixel Width draws a line thinner than a pixel exactly that many pixels wide; without it, it is lost", async () => {
    /* A radius of 0.001 is 0.064 pixels of width, centred on a pixel boundary: no centre is inside it. */
    await render({ strips: [ACROSS], geometry: { scale: 0.001, minPixelWidth: 0 } }, (image) => {
      expect(count(litMask(image))).toBe(0);
    });
    await render({ strips: [ACROSS], geometry: { scale: 0.001, minPixelWidth: 2 } }, (image) => {
      const mask = litMask(image);
      expect(count(mask)).toBe(2 * 32);
      expect(mask[31 * SIZE + 20]).toBe(1);
      expect(mask[32 * SIZE + 20]).toBe(1);
      expect(mask[30 * SIZE + 20]).toBe(0);
    });
    /* A line already wider than the floor is not touched by it. */
    await render({ strips: [ACROSS], geometry: { minPixelWidth: 2 } }, (image) => {
      expect(count(litMask(image))).toBe(8 * 32);
    });
  }, 180_000);

  it("the floor is in pixels in perspective as well: the same two rows near and far", async () => {
    const near: ReadonlyArray<Vec3> = [[-0.2, 0, 2], [0.2, 0, 2]];
    const far: ReadonlyArray<Vec3> = [[-0.2, 0, -6], [0.2, 0, -6]];
    for (const line of [near, far]) {
      await render({ strips: [line], geometry: { scale: 0.0001, minPixelWidth: 2 }, camera: { ortho: false, fov: 40, far: 40 } }, (image) => {
        const mask = litMask(image);
        const rows = Array.from({ length: SIZE }, (_, y) => (mask.subarray(y * SIZE, (y + 1) * SIZE).some((value) => value === 1) ? y : -1)).filter((y) => y >= 0);
        expect(rows).toEqual([31, 32]);
      });
    }
  }, 120_000);
});

describe("T1889b: Density, tint, the object transform and blending", () => {
  it("Density keeps exactly the lines their own number says, and 1 keeps them all", async () => {
    /* Sixty-four lines, one to a pixel row. */
    const rows = Array.from({ length: SIZE }, (_, line): Vec3[] => {
      const y = 1 - (line + 0.5) / PIXELS_PER_UNIT;
      return [[-0.5, y, 0], [0.5, y, 0]];
    });
    const lit = (image: Image): boolean[] => Array.from({ length: SIZE }, (_, y) => red(image, 32, y) > 0);
    await render({ strips: rows, geometry: { scale: 0.5 / PIXELS_PER_UNIT, density: 0.5 } }, (image) => {
      const kept = Array.from({ length: SIZE }, (_, line) => lineKept(line, 0.5));
      expect(lit(image)).toEqual(kept);
      /* The hash is not a constant: some are kept and some are not. */
      expect(kept.filter(Boolean).length).toBeGreaterThan(16);
      expect(kept.filter(Boolean).length).toBeLessThan(48);
    });
    await render({ strips: rows, geometry: { scale: 0.5 / PIXELS_PER_UNIT, density: 1 } }, (image) => {
      expect(lit(image)).toEqual(Array<boolean>(SIZE).fill(true));
    });
  }, 120_000);

  it("Tint in Map mode colours each line by its own attribute", async () => {
    const upper: ReadonlyArray<Vec3> = [[-0.5, 0.5, 0], [0.5, 0.5, 0]];
    const lower: ReadonlyArray<Vec3> = [[-0.5, -0.5, 0], [0.5, -0.5, 0]];
    const colour: AuthoredAttribute = { name: "color", type: "vec4f", values: [[1, 0, 0, 1], [1, 0, 0, 1], [0, 1, 0, 1], [0, 1, 0, 1]] };
    await render({ strips: [upper, lower], extras: [colour], geometry: { tint: mappedTo("color", [1, 1, 1, 1]) } }, (image) => {
      expect(rgb(image, 32, 16)).toEqual([255, 0, 0]);
      expect(rgb(image, 32, 48)).toEqual([0, 255, 0]);
    });
    await render({ strips: [upper, lower], extras: [colour] }, (image) => {
      expect(rgb(image, 32, 16)).toEqual([255, 255, 255]);
    });
  }, 120_000);

  it("the Geometry's Transform moves the lines as one object", async () => {
    await render({ strips: [ACROSS], geometry: { translate: [0.25, -0.5, 0] } }, (image) => {
      const mask = litMask(image);
      expect(count(mask)).toBe(8 * 32);
      /* A quarter of a unit right is 8 pixels, half a unit down 16 rows. */
      expect(mask[44 * SIZE + 24]).toBe(1);
      expect(mask[44 * SIZE + 55]).toBe(1);
      expect(mask[44 * SIZE + 23]).toBe(0);
      expect(mask[35 * SIZE + 40]).toBe(0);
    });
  }, 60_000);

  it("additive lines sum where they cross, to the byte an opaque line of the summed colour has", async () => {
    const down: ReadonlyArray<Vec3> = [[0, -0.5, 0], [0, 0.5, 0]];
    const quarter = { type: "materialUnlit", parameters: { color: [0.25, 0.25, 0.25, 1] } };
    const crossing = await render({ strips: [ACROSS, down], material: quarter, geometry: { blend: "additive" } }, (image) => ({ cross: red(image, 32, 32), arm: red(image, 20, 32) }));
    const opaque = await render({ strips: [ACROSS, down], material: quarter }, (image) => ({ cross: red(image, 32, 32), arm: red(image, 20, 32) }));
    /* A colour is authored for the display and summed as light: twice the light of 0.25 is
       the display value whose linear value is twice 0.25's. */
    const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const toDisplay = (value: number): number => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);
    const doubled = toDisplay(2 * toLinear(0.25));
    const summed = await render({ strips: [ACROSS], material: { type: "materialUnlit", parameters: { color: [doubled, doubled, doubled, 1] } } }, (image) => red(image, 32, 32));
    expect(crossing.arm).toBe(opaque.arm);
    expect(Math.abs(crossing.cross - summed)).toBeLessThanOrEqual(1);
    /* Opaque lines do not sum: the nearer covers the other. */
    expect(opaque.cross).toBe(opaque.arm);
    expect(summed).toBeGreaterThan(opaque.arm + 20);
  }, 180_000);
});

describe("T1889b: under MSAA a line's edge is the rasteriser's own coverage", () => {
  it("a slanted line resolves to five levels, and they sum to its area", async () => {
    const slanted: ReadonlyArray<Vec3> = [[-0.6, -0.31, 0], [0.6, 0.29, 0]];
    const radius = 0.05;
    const toLinear = (byte: number): number => {
      const value = byte / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    await render({ strips: [slanted], geometry: { scale: radius }, render: { antialias: "msaa" } }, (image) => {
      const levels = new Set<number>();
      let covered = 0;
      for (let y = 0; y < SIZE; y += 1) {
        for (let x = 0; x < SIZE; x += 1) {
          const quarter = Math.round(toLinear(red(image, x, y)) * 4);
          levels.add(quarter);
          covered += quarter / 4;
        }
      }
      /* Nothing, a quarter, a half, three quarters, all of a pixel: four samples. */
      expect([...levels].sort()).toEqual([0, 1, 2, 3, 4]);
      /* The ribbon is its length by its width: hypot(1.2, 0.6) × 0.1 units, at 32 pixels a unit each way. */
      const area = Math.hypot(1.2, 0.6) * (2 * radius) * PIXELS_PER_UNIT * PIXELS_PER_UNIT;
      /* Its outline is 92 pixels long (two edges of 43, two ends of 3.2). Four samples place an
         edge to a quarter of a pixel at worst and far better on average: a twelfth of a pixel an edge pixel. */
      expect(Math.abs(covered - area)).toBeLessThan(92 / 12);
    });
    /* The edge cut: with no antialiasing a pixel is in or out. */
    await render({ strips: [slanted], geometry: { scale: radius } }, (image) => {
      const levels = new Set<number>();
      for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) levels.add(red(image, x, y));
      expect([...levels].sort((a, b) => a - b)).toEqual([0, 255]);
    });
  }, 120_000);
});

describe("T1889b: a line is lit as a round tube, and is a body in the camera's depth", () => {
  /* A light shining straight down the view: n·l across the width is sqrt(1 - a²), a the
     across coordinate at the pixel's centre. Rows 28 to 35 are a = ±0.125, ±0.375, ±0.625, ±0.875. */
  const lambert = (intensity: number): LinesCase => ({
    strips: [ACROSS],
    material: { type: "materialUnlit" },
    light: { kind: "directional", direction: [0, 0, -1], intensity, color: [1, 1, 1, 1] },
  });
  const tube = (intensity: number, material: string): LinesCase => ({ ...lambert(intensity), material: { type: material, parameters: material === "materialPbr" ? { color: [1, 1, 1, 1], roughness: 1, metallic: 0 } : { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] } } });

  it("is brightest along its middle and falls off to its edges as a cylinder's lambert does", async () => {
    const a = (row: number): number => (row + 0.5 - 32) / 4;
    const term = (row: number): number => Math.sqrt(1 - a(row) * a(row));
    const whole = await render(tube(0.8, "materialPhong"), (image) => Array.from({ length: 8 }, (_, k) => red(image, 32, 28 + k)));
    /* Symmetric about the axis, and rising to the middle. */
    expect(whole.slice(0, 4)).toEqual(whole.slice(4).reverse());
    expect(whole[3]).toBeGreaterThan(whole[2] as number);
    expect(whole[2]).toBeGreaterThan(whole[1] as number);
    expect(whole[1]).toBeGreaterThan(whole[0] as number);
    /* The law, without knowing the output's encoding: the edge row under a light is the
       middle row under that light dimmed by the ratio of their lambert terms. */
    for (const row of [28, 29, 30]) {
      const dimmed = await render(tube((0.8 * term(row)) / term(31), "materialPhong"), (image) => red(image, 32, 31));
      expect(Math.abs((whole[row - 28] as number) - dimmed)).toBeLessThanOrEqual(1);
    }
  }, 240_000);

  it("a line a pixel wide is lit on the direction it faces, not on whichever side its pixel fell", async () => {
    const term31 = Math.sqrt(1 - 0.125 * 0.125);
    const wide = await render(tube(0.8, "materialPhong"), (image) => red(image, 32, 31));
    /* Half a pixel above the axis, floored to one pixel: it covers row 31's centres and no other. */
    const thin: LinesCase = { ...tube(0.8 * term31, "materialPhong"), strips: [[[-0.5, 0.5 / PIXELS_PER_UNIT, 0], [0.5, 0.5 / PIXELS_PER_UNIT, 0]]], geometry: { scale: 0.0005, minPixelWidth: 1 } };
    await render(thin, (image) => {
      expect(red(image, 32, 30)).toBe(0);
      expect(red(image, 32, 32)).toBe(0);
      /* Facing the light, its lambert term is 1: the wide tube's row 31 has the term 0.992 under 0.8. */
      expect(Math.abs(red(image, 32, 31) - wide)).toBeLessThanOrEqual(1);
    });
  }, 120_000);

  it("is dark on the side away from the light: one-sided, as a body is", async () => {
    const behind: LinesCase = { ...tube(1, "materialPhong"), light: { kind: "directional", direction: [0, 0, 1], intensity: 1, color: [1, 1, 1, 1] } };
    await render(behind, (image) => {
      expect(count(litMask(image))).toBe(0);
    });
  }, 60_000);

  it("the Depth output holds the line's distance where the line is, and the far plate elsewhere", async () => {
    await render(
      { strips: [ACROSS], render: { depthOutput: true } },
      async (_image, session) => {
        const depth = await session.readPort(DEPTH.nodeId, DEPTH.portId);
        /* A port is read as the editor's preview reads it: a byte a channel. */
        const at = (x: number, y: number): number => depth.bytes[y * depth.rowStride + x * 4] as number;
        /* The line is 4 in front of the eye and the far plane is at 20: 0.2, byte 51. */
        expect(at(32, 31)).toBe(51);
        expect(at(16, 28)).toBe(51);
        expect(at(47, 35)).toBe(51);
        expect(at(32, 20)).toBe(255);
        expect(at(10, 31)).toBe(255);
      },
      [DEPTH],
    );
  }, 60_000);
});

describe("T1889b slice 5: Subdivisions draws a line as a curve through its points, and Keep Coverage holds a thinned coat's width", () => {
  /* Three points, a bend at the middle one. Off the pixel grid: the curve's edges are not on any centre. */
  const BENT: ReadonlyArray<Vec3> = [[-0.613, -0.3117, 0], [0.007, 0.3013, 0], [0.627, -0.3117, 0]];
  const shape: LineShape = { ...SHAPE, radius: 0.03 };
  const masked = (strips: ReadonlyArray<ReadonlyArray<Vec3>>, matrix: ArrayLike<number>, subdivisions: number): Uint8Array => {
    const mask = new Uint8Array(SIZE * SIZE);
    strips.forEach((points, line) => {
      lineCoverage(lineRibbon(points, shape, { matrix, height: SIZE, viewer: [0, 0, 4, 1] }, line, undefined, undefined, subdivisions), matrix, SIZE, SIZE).forEach((value, index) => {
        if (value === 1) mask[index] = 1;
      });
    });
    return mask;
  };

  it("at 4 the picture is the reference's spline, pixel for pixel, and it is not the polyline", async () => {
    const curved = await render({ strips: [BENT], geometry: { scale: 0.03, subdivisions: 4 } }, (image, session) => {
      const mask = litMask(image);
      expect(Array.from(mask)).toEqual(Array.from(masked([BENT], viewProjectionOf(session), 4)));
      return mask;
    });
    const straight = await render({ strips: [BENT], geometry: { scale: 0.03 } }, (image, session) => {
      const mask = litMask(image);
      expect(Array.from(mask)).toEqual(Array.from(masked([BENT], viewProjectionOf(session), 1)));
      return mask;
    });
    /* The curve passes through the middle point, as the polyline does: (0.007, 0.3013) is pixel (32, 22). */
    expect([curved[22 * SIZE + 32], straight[22 * SIZE + 32]]).toEqual([1, 1]);
    /* Half way along the first segment the polyline is at (−0.303, −0.005), pixel (22, 32). The
       spline bows outside the corner there: it is higher, and the polyline's pixels are not its. */
    const column = (mask: Uint8Array, x: number): number[] => Array.from({ length: SIZE }, (_, y) => y).filter((y) => mask[y * SIZE + x] === 1);
    expect(Math.min(...column(curved, 22))).toBeLessThan(Math.min(...column(straight, 22)));
    expect(count(curved)).toBeGreaterThan(count(straight));
  }, 120_000);

  it("the Depth output follows the same curve", async () => {
    await render(
      { strips: [BENT], geometry: { scale: 0.03, subdivisions: 4 }, render: { depthOutput: true } },
      async (image, session) => {
        const depth = await session.readPort(DEPTH.nodeId, DEPTH.portId);
        const lit = litMask(image);
        const drawn = Array.from({ length: SIZE * SIZE }, (_, pixel) => ((depth.bytes[Math.floor(pixel / SIZE) * depth.rowStride + (pixel % SIZE) * 4] as number) !== 255 ? 1 : 0));
        expect(drawn).toEqual(Array.from(lit));
      },
      [DEPTH],
    );
  }, 60_000);

  it("Keep Coverage draws the lines Density leaves wider by 1 ÷ Density; without it they are as they were", async () => {
    /* One line, and its number is 0.03: kept at every Density used here. Eight pixels wide at full count. */
    expect(lineKept(0, 0.25)).toBe(true);
    for (const [density, rows] of [[1, 8], [0.5, 16], [0.25, 32]] as const) {
      await render({ strips: [ACROSS], geometry: { density, keepCoverage: true } }, (image) => {
        expect([density, count(litMask(image))]).toEqual([density, rows * 32]);
      });
    }
    await render({ strips: [ACROSS], geometry: { density: 0.25 } }, (image) => {
      expect(count(litMask(image))).toBe(8 * 32);
    });
  }, 180_000);
});

describe("T1889b slice 4: a line thinner than a pixel covers its share of the pixel", () => {
  const popcount = (mask: number): number => [0, 1, 2, 3].filter((bit) => (mask >> bit) & 1).length;
  /** The quarter of a pixel's samples that are white, from its display byte. */
  const quarters = (byte: number): number => {
    const value = byte / 255;
    return Math.round((value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) * 4);
  };
  /* A line three tenths of a pixel wide on the centres of row 31, floored to that one row. */
  const ROW_Y = 0.5 / PIXELS_PER_UNIT;
  const THIN: ReadonlyArray<Vec3> = [[-0.5, ROW_Y, 0], [0.5, ROW_Y, 0]];
  const SHARE = 0.3;
  const covered = { scale: (SHARE * 0.5) / PIXELS_PER_UNIT, minPixelWidth: 1, thinLines: "coverage" };
  /* Columns well inside the line and before its tip's fade: along is under 0.9 up to column 44. */
  const COLUMNS = Array.from({ length: 28 }, (_, k) => 17 + k);

  /* Twelve lines, each with its own number, five rows apart; `shift` moves them off the row's centre (in pixels) and `rise` tilts them. */
  const IDS = Array.from({ length: 12 }, (_, k) => k);
  const rowOf = (k: number): number => 4 + 5 * k;
  const lay = (shift: number, rise: number): Vec3[][] =>
    IDS.map((k) => {
      const y = (SIZE / 2 - (rowOf(k) + 0.5 + shift)) / PIXELS_PER_UNIT;
      return [[-0.5, y - rise / PIXELS_PER_UNIT, 0], [0.5, y + rise / PIXELS_PER_UNIT, 0]];
    });
  const numbers: AuthoredAttribute[] = [{ name: "number", type: "f32", values: IDS.flatMap((k) => [k, k]) }];
  const thin = (share: number): Record<string, unknown> => ({ scale: (share * 0.5) / PIXELS_PER_UNIT, minPixelWidth: 1, thinLines: "coverage", lineId: mappedTo("number", 0) });
  /** The samples a line holds in one column: its own row and two either side. */
  const held = (image: Image, k: number, x: number): number => [-2, -1, 0, 1, 2].reduce((sum, dy) => sum + quarters(red(image, x, rowOf(k) + dy)), 0);

  it("a thin line keeps ONE count of samples from end to end, wherever it lies in the pixel grid: a line, never dots", async () => {
    /* The owner's fringe, 2026-12-01: the count was drawn anew in every pixel, so a line an
       eighth of a pixel wide was a sample here and nothing there (measured on this fixture:
       1001101110111110110000011111 down one line), and a coat's edge was sand. */
    for (const share of [0.3, 0.12]) {
      const kept = IDS.map((k) => popcount(lineMask(k, share, 4)));
      /* Of these twelve some are drawn with one sample more than others, and at an eighth of a pixel some are not drawn. */
      expect(new Set(kept).size).toBeGreaterThan(1);
      if (share < 0.25) expect(kept.includes(0) && kept.includes(1)).toBe(true);
      /* On the row's centre, across the boundary of two rows, a quarter of a pixel off: the count is the line's, in every column. */
      for (const shift of [0, 0.5, 0.25]) {
        await render({ strips: lay(shift, 0), extras: numbers, geometry: thin(share), render: { antialias: "msaa" } }, (image) => {
          IDS.forEach((k) => expect([share, shift, k, COLUMNS.map((x) => held(image, k, x)).join("")]).toEqual([share, shift, k, COLUMNS.map(() => kept[k]).join("")]));
        });
      }
      /* Tilted, 2.4 pixels over its length: the line runs on, and a line that is not drawn is in no column. */
      await render({ strips: lay(0, 1.2), extras: numbers, geometry: thin(share), render: { antialias: "msaa" } }, (image) => {
        IDS.forEach((k) => {
          const columns = COLUMNS.map((x) => held(image, k, x));
          /* The rasteriser places a vertex on a grid of its own, so where a sample passes from one row to the next
             a column can be one sample short: at most one such column in these 28, and the line is in all the others. */
          const total = columns.reduce((sum, value) => sum + value, 0);
          expect([share, k, Math.abs(total - (kept[k] as number) * columns.length) <= 1, columns.filter((value) => value !== kept[k]).length <= 1]).toEqual([share, k, true, true]);
        });
      });
      /* The share is met over the lines of a coat: the mean count of four thousand of them. */
      const mean = Array.from({ length: 4000 }, (_, k) => popcount(lineMask(k, share, 4))).reduce((sum, value) => sum + value, 0) / (4 * 4000);
      expect(Math.abs(mean - share)).toBeLessThan(0.01);
    }
    /* The edge cut: Solid, the same lines are every sample of their rows. */
    await render({ strips: lay(0, 0), extras: numbers, geometry: { ...thin(0.3), thinLines: "solid" }, render: { antialias: "msaa" } }, (image) => {
      IDS.forEach((k) => expect(COLUMNS.map((x) => held(image, k, x))).toEqual(COLUMNS.map(() => 4)));
    });
  }, 300_000);

  it("a line that tapers under a sample ends there: its count only falls along it, and nothing is drawn past its end", async () => {
    /* One pixel wide at its root, tapering to nothing from its first point: four samples, three, two, one, and then none. */
    await render({ strips: [THIN], geometry: { scale: 0.5 / PIXELS_PER_UNIT, tipWidth: 0, taperFrom: 0, minPixelWidth: 1, thinLines: "coverage" }, render: { antialias: "msaa" } }, (image) => {
      const counts = Array.from({ length: 32 }, (_, k) => quarters(red(image, 16 + k, 31)));
      expect(counts[0]).toBe(4);
      expect(counts[31]).toBe(0);
      expect(counts.every((value, k) => k === 0 || value <= (counts[k - 1] as number))).toBe(true);
      expect([...new Set(counts)].sort()).toEqual([0, 1, 2, 3, 4]);
    });
  }, 60_000);

  it("with one sample a pixel a thin line is whole or not drawn, by the same numbers, and the same on every frame", async () => {
    await onDawn(linesGraph({ strips: lay(0, 0), extras: numbers, geometry: thin(SHARE) }), async (session) => {
      const first = await session.readOutput();
      const drawn = IDS.map((k) => lineMask(k, SHARE, 1));
      IDS.forEach((k) => expect([k, COLUMNS.map((x) => (red(first, x, rowOf(k)) > 0 ? 1 : 0)).join("")]).toEqual([k, COLUMNS.map(() => drawn[k]).join("")]));
      expect(drawn.includes(1) && drawn.includes(0)).toBe(true);
      session.renderFrame(1);
      session.renderFrame(2);
      expect(Array.from((await session.readOutput()).bytes)).toEqual(Array.from(first.bytes));
    }, SIZE);
  }, 60_000);

  it("a wide line is whole, and fades out over its last twentieth", async () => {
    await render({ strips: [ACROSS], geometry: { thinLines: "coverage" }, render: { antialias: "msaa" } }, (image) => {
      /* The line runs from column 16 to 47: the centre of column x is (x + 0.5 − 16) ÷ 32 along it. */
      const along = (x: number): number => (x + 0.5 - 16) / 32;
      for (const y of [29, 31, 33]) {
        for (let x = 17; x < 48; x += 1) expect([x, y, quarters(red(image, x, y))]).toEqual([x, y, popcount(lineMask(0, lineAlpha(1, along(x)), 4))]);
      }
      expect(quarters(red(image, 40, 31))).toBe(4);
      /* The last pixel is 0.98 of the way along: about a fifth of it is left. */
      expect(quarters(red(image, 47, 31))).toBeLessThan(2);
    });
  }, 60_000);

  it("where two lines cross, each sample is the nearer line's if that line keeps it and the farther's if not", async () => {
    /* A wide green line across, and in front of it a red one half a pixel wide down column 32. Each carries its own number. */
    const COLUMN_X = 0.5 / PIXELS_PER_UNIT;
    const far: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0.5, 0, 0]];
    const near: ReadonlyArray<Vec3> = [[COLUMN_X, -0.5, 0.5], [COLUMN_X, 0.5, 0.5]];
    const extras = (order: "far first" | "near first"): AuthoredAttribute[] => {
      const farValues = { width: 1, color: [0, 1, 0, 1], number: 0 };
      const nearValues = { width: 1 / 16, color: [1, 0, 0, 1], number: 1 };
      const lines = order === "far first" ? [farValues, nearValues] : [nearValues, farValues];
      return [
        { name: "width", type: "f32", values: lines.flatMap((line) => [line.width, line.width]) },
        { name: "color", type: "vec4f", values: lines.flatMap((line) => [line.color, line.color]) },
        { name: "number", type: "f32", values: lines.flatMap((line) => [line.number, line.number]) },
      ];
    };
    const geometry = { scale: mappedTo("width", SHAPE.radius), tint: mappedTo("color", [1, 1, 1, 1]), lineId: mappedTo("number", 0), minPixelWidth: 1, thinLines: "coverage" };
    const shot = (order: "far first" | "near first"): Promise<Image> =>
      render({ strips: order === "far first" ? [far, near] : [near, far], extras: extras(order), geometry, render: { antialias: "msaa" } }, (image) => ({ ...image, bytes: Uint8Array.from(image.bytes) }));
    const one = await shot("far first");
    for (const y of [29, 31, 33]) {
      /* The red line is 1 ÷ 128 of a unit in radius, a quarter of a pixel: half the pixel it is floored to. */
      const kept = popcount(lineMask(1, 0.5, 4));
      expect([y, quarters(one.bytes[y * one.rowStride + 32 * 4] as number), quarters(one.bytes[y * one.rowStride + 32 * 4 + 1] as number)]).toEqual([y, kept, 4 - kept]);
    }
    /* Beside the red line the green one is whole. */
    expect(rgb(one, 30, 31)).toEqual([0, 255, 0]);
    /* The order they are drawn in is nothing: the same lines, the other way round in the buffer. */
    const other = await shot("near first");
    expect(Array.from(other.bytes)).toEqual(Array.from(one.bytes));
  }, 120_000);

  it("lines that are light carry their coverage in their colour, and sum", async () => {
    const white = { type: "materialUnlit", parameters: { color: [1, 1, 1, 1] } };
    await render({ strips: [THIN], material: white, geometry: { ...covered, blend: "additive" }, render: { antialias: "msaa" } }, (image) => {
      /* Three tenths of the light, in every pixel of its row: no mask, no dither. */
      const values = COLUMNS.map((x) => red(image, x, 31));
      expect(new Set(values).size).toBe(1);
      const light = (values[0] as number) / 255;
      expect(((light + 0.055) / 1.055) ** 2.4).toBeCloseTo(SHARE, 2);
    });
  }, 60_000);
});
