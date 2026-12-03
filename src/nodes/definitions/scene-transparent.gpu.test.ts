import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import type { TextureFormat } from "../../domain/types/node-definition.ts";
import type { Vec3 } from "../../points/lines.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { decodeHalf, TOLERANCE_CROSS_GPU_HDR } from "../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
import { authoredPoints, compileCurveGraph, CURVE_TEST_REGISTRY, curveEdge, curveGraph, curveNode, type AuthoredAttribute, type ReadPort } from "./curve-test-support.ts";

/**
 * T2002b — BLEND: TRANSPARENT, on a real device.
 *
 * The defect (pom-pom Fog Walker): additive fog only ever brightens. It cannot dim the body
 * behind it, and where puffs pile up it burns to white. Transparent adds a splat's colour C as
 * Additive does (premultiplied by its coverage) and hides its opacity a of what is behind,
 * without sorting: weighted blended order-independent transparency (McGuire and Bavoil 2013)
 * with the weight w = -ln(1 - a) / a. A splat adds (C w, a w) to one layer; the layer then
 * holds (S, A) = (sum C w, sum -ln(1 - a)), and is laid over the picture as
 *
 *   S x (1 - exp(-A)) / A  +  behind x exp(-A).
 *
 * So: one splat is exactly C + (1 - a) x behind; at a = 0 the splat is Additive's; what is
 * behind keeps exactly the product of (1 - a) (the paper's revealage), and the colours of
 * overlapping splats are their average weighted by -ln(1 - a), in any order. That is the
 * approximation: two splats over one another do not hide each other by depth.
 *
 * THE STAGE (the soft-depth test's): an orthographic camera 4 units high on 64 pixels at (0, 4, 4)
 * looking at the origin, 45 degrees down, 16 pixels a unit. Each splat is an unlit square card
 * (Soft 0) of half-width 1 facing the camera: rows and columns 16..47 about its centre. With a
 * floor (y = 0, x and z in -2..2, unlit), the card at the origin has its upper half (rows 16..31)
 * in front of the floor and its lower half behind it; the floor fills rows 10..54. Without one,
 * the backdrop (the Render's Background) is what is behind.
 *
 * NUMBERS. The Render's `out` is read in half floats. The layer stores both sums in half floats
 * (each rounded to 2^-11 of itself), and the picture rounds once more (2^-11 of a value under 2).
 * A colour part under 1 therefore lands within 2^-10 + 2^-10 of the analysis: twice the HDR
 * tolerance `pixel-compare.ts` defines (§V147).
 */

const SIZE = 64;
const WITHIN = 2 * TOLERANCE_CROSS_GPU_HDR;
const FLOOR: Vec3[] = [[-2, 0, -2], [2, 0, -2], [-2, 0, 2], [2, 0, 2]];
/** One unit along the camera's view: a point there is drawn exactly over the origin's. */
const BEHIND: Vec3 = [0, -Math.SQRT1_2, -Math.SQRT1_2];
/** Authored in display space, so drawn as its linear value: each test reads what is behind off the picture, beside the card. */
const GREY = 0.5;
const behindIn = (at: Picture, row = 24): number => at(8, row)[0] as number;

interface Splat {
  readonly name: string;
  readonly at?: Vec3;
  readonly color?: readonly [number, number, number];
  /** Over the defaults: points, Transparent, Size 1. */
  readonly geometry?: Record<string, unknown>;
  /** Per-point attributes the splat's single point carries. */
  readonly attributes?: ReadonlyArray<AuthoredAttribute>;
}

interface Stage {
  readonly splats: ReadonlyArray<Splat>;
  /** Scenes order of the splats (default: as listed). */
  readonly order?: ReadonlyArray<string>;
  /** The floor's colour (unlit grey) or a polished metal mirror; absent: no floor. */
  readonly floor?: "grey" | "mirror";
  readonly render?: Record<string, unknown>;
}

function stage(options: Stage) {
  const nodes: GraphNode[] = [];
  const edges: Array<ReturnType<typeof curveEdge>> = [];
  const scenes: string[] = [];
  if (options.floor !== undefined) {
    nodes.push(
      authoredPoints("kernel_floor", FLOOR).node,
      curveNode("topology_floor", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
      options.floor === "mirror"
        ? curveNode("material_floor", "materialPbr", { color: [1, 1, 1, 1], metallic: 1, roughness: 0, mirrorPlane: true })
        : curveNode("material_floor", "materialUnlit", { color: [GREY, GREY, GREY, 1] }),
      curveNode("geometry_floor", "geometry", { mode: "surface", material: "material_floor" }),
    );
    edges.push(curveEdge(["kernel_floor", "out"], ["topology_floor", "points"]), curveEdge(["topology_floor", "out"], ["geometry_floor", "points"]));
    scenes.push("geometry_floor");
  }
  for (const splat of options.splats) {
    const [r, g, b] = splat.color ?? [1, 1, 1];
    nodes.push(
      authoredPoints(`kernel_${splat.name}`, [splat.at ?? [0, 0, 0]], splat.attributes ?? []).node,
      curveNode(`material_${splat.name}`, "materialUnlit", { color: [r, g, b, 1] }),
      curveNode(`geometry_${splat.name}`, "geometry", { mode: "points", material: `material_${splat.name}`, scale: 1, blend: "transparent", ...splat.geometry }),
    );
    edges.push(curveEdge([`kernel_${splat.name}`, "out"], [`geometry_${splat.name}`, "points"]));
  }
  scenes.push(...(options.order ?? options.splats.map((splat) => splat.name)).map((name) => `geometry_${name}`));
  nodes.push(
    curveNode("camera_shot", "camera", { eye: [0, 4, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 20 }),
    curveNode("render_shot", "render", {
      scenes: scenes.join(" "),
      camera: "camera_shot",
      lights: "",
      background: [GREY, GREY, GREY, 1],
      ambientIntensity: 0,
      ...(options.floor === "mirror" ? { mirrorPlane: true } : {}),
      ...options.render,
    }),
    curveNode("output_probe", "output"),
  );
  edges.push(curveEdge(["render_shot", "out"], ["output_probe", "input"]));
  return curveGraph(nodes, edges);
}

const settingsIn = (workingFormat: TextureFormat = "rgba16float") => ({
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat,
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
});

type Rgb = readonly [number, number, number];
type Picture = (x: number, y: number) => Rgb;

/** The linear rgb of every pixel of the Render's `out` (or of another of its ports). */
async function picture(options: Stage, port = "out"): Promise<Picture> {
  return decoded(await frameOf(options, port));
}

function decoded(frame: Awaited<ReturnType<typeof frameOf>>): Picture {
  if (frame.format !== "rgba16float") throw new Error(`no half-float frame: ${frame.format}`);
  const halves = new Uint16Array(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength / 2);
  const channel = (x: number, y: number, c: number): number => decodeHalf(halves[(y * frame.width + x) * 4 + c] ?? 0xffff);
  return (x, y) => [channel(x, y, 0), channel(x, y, 1), channel(x, y, 2)];
}

/** The frame of the Render's `out` (or of another of its ports) as read back, in its own format. */
async function frameOf(options: Stage, port = "out") {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: stage(options),
    settings: settingsIn() as never,
    frames: 1,
    capture: [0],
    outputNodeId: "render_shot",
    outputPortId: port,
    ...(port === "out" ? {} : { sinks: [{ nodeId: "render_shot", portId: port }] }),
  });
  const errors = result.diagnostics.filter((entry) => entry.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((entry) => entry.message).join("; "));
  const frame = result.frames[0];
  if (frame === undefined) throw new Error("no frame");
  return frame;
}

/** Every pixel of the card's columns (the edge columns aside) in the rows given that does not hold what the analysis says. */
function wrongPixels(at: Picture, expected: (row: number) => Rgb | number, rows: readonly [number, number], within = WITHIN): string[] {
  const wrong: string[] = [];
  for (let y = rows[0]; y <= rows[1]; y += 1) {
    const want = expected(y);
    const rgb: Rgb = typeof want === "number" ? [want, want, want] : want;
    for (let x = 17; x <= 46; x += 1) {
      const got = at(x, y);
      if (got.some((value, c) => !(Math.abs(value - (rgb[c] ?? NaN)) <= within))) wrong.push(`${x},${y}: ${got.join(" ")} (want ${rgb.join(" ")})`);
    }
  }
  return wrong;
}

/** -ln(1 - a), as the draw computes it: 1 - a is held to 1e-7, so a = 1 hides all but 1e-7. */
const depthOf = (a: number): number => -Math.log(Math.max(1 - a, 1e-7));

/** The analysis above: splats of colour C and opacity a over `behind`, in any order. */
function layered(splats: ReadonlyArray<{ color: Rgb; a: number }>, behind: number): Rgb {
  const total = splats.reduce((sum, { a }) => sum + depthOf(a), 0);
  const share = total < 1e-9 ? 1 : (1 - Math.exp(-total)) / total;
  const channel = (c: number): number =>
    splats.reduce((sum, { color, a }) => sum + (color[c] ?? 0) * (a < 1e-9 ? 1 : depthOf(a) / a), 0) * share + behind * Math.exp(-total);
  return [channel(0), channel(1), channel(2)];
}

const WHITE: Rgb = [1, 1, 1];
const RED: Rgb = [1, 0, 0];

describe("T2002b: a transparent splat adds its colour and hides its Opacity of what is behind", () => {
  it.each([[0.25], [0.5], [1]])("Opacity %s: one splat over the backdrop is C + (1 - a) x behind", async (a) => {
    const at = await picture({ splats: [{ name: "a", geometry: { opacity: a } }] });
    const behind = behindIn(at);
    expect(wrongPixels(at, () => layered([{ color: WHITE, a }], behind), [17, 46])).toEqual([]);
    /* And in words: a whole white splat is 1 + (1 - a) x behind. Opacity 1 hides it. */
    expect(Math.abs((at(32, 24)[0] as number) - (1 + behind * (1 - a)))).toBeLessThanOrEqual(WITHIN);
    /* Beside the card, the backdrop (grey 0.5 in display space: 0.214 linear). */
    expect(Math.abs(behind - 0.214)).toBeLessThan(1e-3);
  }, 120_000);

  it("THE BUG: an Additive splat brightens what is behind it and never dims it; Transparent at Opacity 1 hides it", async () => {
    const additive = await picture({ splats: [{ name: "a", geometry: { blend: "additive" } }] });
    const transparent = await picture({ splats: [{ name: "a", geometry: { opacity: 1 } }] });
    expect(wrongPixels(additive, () => 1 + behindIn(additive), [17, 46])).toEqual([]);
    expect(wrongPixels(transparent, () => 1, [17, 46])).toEqual([]);
  }, 120_000);

  it("Opacity 0 hides nothing: over the floor, the picture is Additive's, to the floor line and behind it", async () => {
    /* The draw has no depth attachment: it hides behind the floor by the scene's depth map, in
       the fragment. Additive hides by the hardware's depth test. The two cuts are the same rows. */
    const additive = await picture({ floor: "grey", splats: [{ name: "a", geometry: { blend: "additive" } }] });
    const transparent = await picture({ floor: "grey", splats: [{ name: "a", geometry: { opacity: 0 } }] });
    const differ: string[] = [];
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        if (transparent(x, y).some((value, c) => !(Math.abs(value - (additive(x, y)[c] ?? NaN)) <= WITHIN))) differ.push(`${x},${y}`);
      }
    }
    expect(differ).toEqual([]);
    const floor = behindIn(transparent);
    expect(wrongPixels(transparent, () => 1 + floor, [17, 31])).toEqual([]);
    expect(wrongPixels(transparent, () => floor, [32, 54])).toEqual([]);
  }, 120_000);

  it("a beam is gathered the same way: a ribbon from the origin two units up the card's axis (rows 0..31)", async () => {
    const at = await picture({
      splats: [{ name: "a", attributes: [{ name: "tip", type: "vec3f", values: [[0, Math.SQRT2, -Math.SQRT2]] }], geometry: { mode: "beam", endpoint: "tip", taper: 1, opacity: 0.5 } }],
    });
    expect(wrongPixels(at, () => layered([{ color: WHITE, a: 0.5 }], behindIn(at)), [2, 30])).toEqual([]);
    expect(wrongPixels(at, () => behindIn(at), [34, 46])).toEqual([]);
  }, 120_000);

  it("a mapped Opacity multiplies it per point: a point's 0.5 at Opacity 0.8 is Opacity 0.4", async () => {
    const mapped = await picture({
      splats: [{ name: "a", attributes: [{ name: "dens", type: "f32", values: [0.5] }], geometry: { opacity: { mode: "map", bindings: { map: { kind: "map", attribute: "dens" }, static: { kind: "static", value: 0.8 } } } } }],
    });
    expect(wrongPixels(mapped, () => layered([{ color: WHITE, a: 0.4 }], behindIn(mapped)), [17, 46])).toEqual([]);
  }, 120_000);
});

describe("T2002b: two splats over one another read the same in either order", () => {
  /* A white splat at the origin and a red one a unit behind it along the view: the same pixels. */
  const pair = (front: number, back: number, order: ReadonlyArray<string>): Stage => ({
    splats: [
      { name: "front", geometry: { opacity: front } },
      { name: "back", at: BEHIND, color: RED, geometry: { opacity: back } },
    ],
    order,
  });

  it.each([
    [0.5, 0.5],
    [0.3, 0.8],
  ])("Opacity %s in front of %s: either Scenes order is the weighted average, and the backdrop keeps the product", async (front, back) => {
    const frontFirst = await picture(pair(front, back, ["front", "back"]));
    const backFirst = await picture(pair(front, back, ["back", "front"]));
    const expected = layered([{ color: WHITE, a: front }, { color: RED, a: back }], behindIn(frontFirst));
    expect(wrongPixels(frontFirst, () => expected, [17, 46])).toEqual([]);
    expect(wrongPixels(backFirst, () => expected, [17, 46])).toEqual([]);
    /* And the two pictures one another's, pixel for pixel: the layer's two sums commute. */
    expect(wrongPixels(backFirst, (row) => frontFirst(32, row), [17, 46], TOLERANCE_CROSS_GPU_HDR)).toEqual([]);
  }, 120_000);

  it("a fully opaque splat hides the backdrop behind both; the red splat behind it shows by its share of the weight, the approximation", async () => {
    /* The backdrop keeps exp(-(16.12 + 0.69)) of itself, under 1e-7. The colour is
       (16.12 x white + 1.386 x red) / 16.81: red at 1.000, green and blue at 0.959. A depth
       weight would favour the front splat; this weight has none, so it is the same whichever
       is in front, which is what the paper trades for having no order. */
    for (const order of [["front", "back"], ["back", "front"]]) {
      const at = await picture(pair(1, 0.5, order));
      const expected = layered([{ color: WHITE, a: 1 }, { color: RED, a: 0.5 }], behindIn(at));
      expect(Math.abs((expected[1] as number) - 0.9588)).toBeLessThan(1e-3);
      expect(wrongPixels(at, () => expected, [17, 46])).toEqual([]);
    }
  }, 120_000);
});

describe("T2002b: Soft Depth and the antialiasing modes", () => {
  /* Over the grey floor, Soft Depth 0.25: row r's coverage c = (31.5 - r) / 16 / 0.25 up to 1 (the
     soft-depth test's analysis), and both the colour and the opacity take it: c + (1 - a c) x grey. */
  const SOFT = 0.25;
  const coverAt = (row: number): number => Math.min(1, Math.max(0, (31.5 - row) / 16 / SOFT));
  it.each([["none"], ["msaa"], ["ssaa"]])("Antialias %s: the splat fades into the floor, its veil with it, and is gone behind it", async (antialias) => {
    const a = 0.5;
    const at = await picture({ floor: "grey", splats: [{ name: "a", geometry: { opacity: a, softDepth: SOFT } }], render: { antialias } });
    const floor = behindIn(at);
    expect(wrongPixels(at, (row) => coverAt(row) + (1 - a * coverAt(row)) * floor, [17, 31])).toEqual([]);
    expect(wrongPixels(at, () => floor, [32, 54])).toEqual([]);
  }, 120_000);
});

describe("T2002b: the mirror picture lays it over in its own order", () => {
  it("the Mirror output: the splat's image hides its Opacity of the mirrored backdrop, and fades at the plane", async () => {
    /* The soft-depth test's mirror: the image of the card's upper half is rows 32..47, row 32 + k
       the mirror of row 31 - k, over the backdrop the mirror picture draws (the Background). */
    const SOFT = 0.25;
    const a = 0.5;
    const cover = (row: number): number => Math.min(1, Math.max(0, (31.5 - (63 - row)) / 16 / SOFT));
    const at = await picture({ floor: "mirror", splats: [{ name: "a", geometry: { opacity: a, softDepth: SOFT } }], render: { mirrorOutput: true } }, "mirror");
    const behind = behindIn(at, 40);
    expect(wrongPixels(at, (row) => cover(row) + (1 - a * cover(row)) * behind, [32, 46])).toEqual([]);
  }, 120_000);
});

/*
 * T2015b — SHADE: EVEN, a Spherical splat with no lit side. At Soft 1 the card at the origin covers
 * 1 - r at the pixel (x, y), r = hypot(x + 0.5 - 32, y + 0.5 - 32) / 16 (its half-width is 16
 * pixels), the same whichever Shade; Round Lit's colour also takes the side lit from the tint
 * alpha's azimuth (an unmapped tint's alpha 1 is pi: from the left).
 */
describe("T2015b: Shade: Even is Spherical's round coverage without the lit side", () => {
  const coverAt = (x: number, y: number): number => Math.min(1, Math.max(0, 1 - Math.hypot(x + 0.5 - 32, y + 0.5 - 32) / 16));
  const round = (shade: "roundLit" | "even", more: Record<string, unknown> = {}) => ({ spherical: true, soft: 1, shade, ...more });
  /** Every pixel of the card's square that is not `want`, within `within`. */
  const offCard = (at: Picture, want: (x: number, y: number) => number, rows: readonly [number, number] = [16, 47], within = WITHIN): string[] => {
    const wrong: string[] = [];
    for (let y = rows[0]; y <= rows[1]; y += 1) {
      for (let x = 16; x <= 47; x += 1) if (!(Math.abs((at(x, y)[0] ?? NaN) - want(x, y)) <= within)) wrong.push(`${x},${y}: ${at(x, y)[0]} (want ${want(x, y)})`);
    }
    return wrong;
  };

  it("coverage: a black splat at Opacity 1 hides 1 - r of what is behind, Even's frame the same to the bit as Round Lit's", async () => {
    const even = await frameOf({ splats: [{ name: "a", color: [0, 0, 0], geometry: round("even") }] });
    const roundLit = await frameOf({ splats: [{ name: "a", color: [0, 0, 0], geometry: round("roundLit") }] });
    expect(Buffer.from(even.bytes).equals(Buffer.from(roundLit.bytes))).toBe(true);
    const at = decoded(even);
    const behind = behindIn(at);
    expect(offCard(at, (x, y) => (1 - coverAt(x, y)) * behind)).toEqual([]);
    /* Round: the card's corner keeps all of the backdrop, its middle almost none. */
    expect(at(16, 16)[0]).toBe(behind);
    expect(at(32, 32)[0]).toBeLessThan(0.1 * behind);
  }, 120_000);

  it("colour: an unlit Additive splat is 1 - r on every side under Even, and dark on its right under Round Lit", async () => {
    const even = await picture({ splats: [{ name: "a", geometry: round("even", { blend: "additive" }) }] });
    const roundLit = await picture({ splats: [{ name: "a", geometry: round("roundLit", { blend: "additive" }) }] });
    const behind = behindIn(even);
    expect(offCard(even, (x, y) => coverAt(x, y) + behind, [16, 47], TOLERANCE_CROSS_GPU_HDR * 2)).toEqual([]);
    /* T940b's side, from the azimuth pi: L = (-1, 0, 0.55) normalised. */
    const light = [-1 / Math.hypot(1, 0.55), 0, 0.55 / Math.hypot(1, 0.55)] as const;
    const sideAt = (x: number, y: number): number => {
      const [nx, ny] = [(x + 0.5 - 32) / 16, (32 - y - 0.5) / 16];
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      return 0.25 + 0.75 * Math.max(nx * light[0] + ny * light[1] + nz * light[2], 0);
    };
    expect(offCard(roundLit, (x, y) => coverAt(x, y) * sideAt(x, y) + behind, [16, 47], TOLERANCE_CROSS_GPU_HDR * 2)).toEqual([]);
    expect((roundLit(40, 32)[0] ?? NaN) - behind).toBeLessThan(0.5 * ((even(40, 32)[0] ?? NaN) - behind));
  }, 120_000);

  it("the Mirror output: Even's image over the mirror is 1 - r of the card above the plane, row 32 + k the mirror of row 31 - k", async () => {
    const at = await picture({ floor: "mirror", splats: [{ name: "a", geometry: round("even") }], render: { mirrorOutput: true } }, "mirror");
    const behind = behindIn(at, 40);
    expect(offCard(at, (x, y) => coverAt(x, 63 - y) + (1 - coverAt(x, 63 - y)) * behind, [32, 46])).toEqual([]);
  }, 120_000);

  it("the Depth output: an opaque Even splat's depth is Round Lit's to the bit, and round", async () => {
    const depth = async (shade: "roundLit" | "even") => frameOf({ splats: [{ name: "a", geometry: round(shade, { blend: "opaque" }) }], render: { depthOutput: true } }, "depth");
    const [even, roundLit] = [await depth("even"), await depth("roundLit")];
    expect(Buffer.from(even.bytes).equals(Buffer.from(roundLit.bytes))).toBe(true);
    const texel = even.bytes.byteLength / (even.width * even.height);
    const at = (x: number, y: number): string => Buffer.from(even.bytes.subarray((y * even.width + x) * texel, (y * even.width + x + 1) * texel)).toString("hex");
    /* The card's corner is outside the round (r = 1.37): the backdrop's depth there, the splat's inside it. */
    expect(at(16, 16)).toBe(at(4, 4));
    expect(at(20, 32)).not.toBe(at(4, 4));
  }, 120_000);
});

/*
 * Spherical at Soft 0 is the HARD DISC its help text promises: coverage 1 where r ≤ 1, 0 outside.
 * It was the square profile's Soft 0, coverage 1 over the whole card (found under T2015b). The card
 * at the origin, half-width 16 pixels about (32, 32): pixel (20, 20) is in its corner, just outside
 * the disc (r = 11.5 √2 / 16 = 1.016), and (21, 21) just inside it (r = 0.928).
 */
describe("Spherical at Soft 0 is a hard disc, not the square card", () => {
  const OUTSIDE = [20, 20] as const;
  const INSIDE = [21, 21] as const;
  const texel = (frame: Awaited<ReturnType<typeof frameOf>>, [x, y]: readonly [number, number]): string => {
    const size = frame.bytes.byteLength / (frame.width * frame.height);
    return Buffer.from(frame.bytes.subarray((y * frame.width + x) * size, (y * frame.width + x + 1) * size)).toString("hex");
  };
  it.each([
    ["Opaque, Even", { blend: "opaque", shade: "even" }],
    ["Opaque, Round Lit", { blend: "opaque" }],
    ["Additive, Even", { blend: "additive", shade: "even" }],
    ["Transparent, Round Lit", { blend: "transparent" }],
  ] as const)("%s: the corner just outside the disc is the backdrop, to the bit; just inside, the splat", async (_, geometry) => {
    const frame = await frameOf({ splats: [{ name: "a", geometry: { spherical: true, soft: 0, ...geometry } }] });
    /* The backdrop where no card is: the top-left texel. */
    expect(texel(frame, OUTSIDE)).toBe(texel(frame, [0, 0]));
    expect(texel(frame, INSIDE)).not.toBe(texel(frame, [0, 0]));
  }, 120_000);

  it("Opaque, Even: inside the disc an unlit white splat is exactly 1, whole coverage", async () => {
    const at = decoded(await frameOf({ splats: [{ name: "a", geometry: { spherical: true, soft: 0, blend: "opaque", shade: "even" } }] }));
    expect(at(...INSIDE)).toEqual([1, 1, 1]);
    expect(at(32, 32)).toEqual([1, 1, 1]);
  }, 120_000);
});

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
  limits: { maxTextureDimension2D: 8192 },
  timestampQuery: false,
} as never;

const compiled = (options: Stage, ports: ReadonlyArray<ReadPort> = []) =>
  compileGraph({
    graph: stage(options),
    settings: settingsIn() as never,
    registry: CURVE_TEST_REGISTRY,
    capabilities: CAPABILITIES,
    ...(ports.length === 0 ? {} : { sinks: ports.map((port) => ({ ...port, kind: "preview" as const })) }),
  });

describe("T2002b: the plan", () => {
  it("one layer for every transparent geometry: drawn ahead of the backdrop, laid over after the last colour draw", () => {
    const ids = compiled({ floor: "grey", splats: [{ name: "a" }, { name: "b", at: BEHIND }] }).passes.map((pass) => pass.id.replace("render_shot#", ""));
    const own = ids.filter((id) => id.startsWith("render_shot:"));
    expect(own).toEqual([
      "render_shot:softDepth:clear",
      "render_shot:softDepth:0",
      "render_shot:transparent:clear",
      "render_shot:transparent:1",
      "render_shot:transparent:2",
      "render_shot:backdrop",
      "render_shot:scene:0",
      "render_shot:transparent:composite",
    ]);
  });

  it("with the Depth output on (and in floats), the layer reads it: no sweep of its own", () => {
    const port = { nodeId: "render_shot", portId: "depth" };
    const ids = compiled({ floor: "grey", splats: [{ name: "a" }], render: { depthOutput: true } }, [port]).passes.map((pass) => pass.id);
    expect(ids.filter((id) => id.includes(":softDepth:"))).toEqual([]);
  });

  it("Opacity on an Additive geometry is inactive: the plan is the one without it, to the byte", () => {
    const plain = compileCurveGraph(stage({ floor: "grey", splats: [{ name: "a", geometry: { blend: "additive" } }] }), SIZE);
    const asked = compileCurveGraph(stage({ floor: "grey", splats: [{ name: "a", geometry: { blend: "additive", opacity: 0.3 } }] }), SIZE);
    expect(JSON.stringify(asked.passes)).toBe(JSON.stringify(plain.passes));
  });

  it("Blend: Transparent on a Surface is refused by name, and so is an Opacity map nothing reads", () => {
    const surface = compileCurveGraph(stage({ splats: [{ name: "a", geometry: { mode: "surface" } }] }), SIZE);
    expect(surface.diagnostics.filter((d) => d.severity === "error").map((d) => d.code)).toContain("node.scene.blend");
    const unread = compileCurveGraph(
      stage({ splats: [{ name: "a", attributes: [{ name: "dens", type: "f32", values: [1] }], geometry: { blend: "additive", opacity: { mode: "map", bindings: { map: { kind: "map", attribute: "dens" }, static: { kind: "static", value: 1 } } } } }] }),
      SIZE,
    );
    expect(unread.diagnostics.filter((d) => d.severity === "error").map((d) => d.message).join(" ")).toContain("opacity is in map mode");
  });
});
