import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import type { Vec3 } from "../../points/lines.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { decodeHalf, TOLERANCE_CROSS_GPU_HDR } from "../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, type AuthoredAttribute } from "./curve-test-support.ts";

/**
 * T2003b — MATERIAL · SCATTER, on a real device.
 *
 * The defect (pom-pom Fog Walker): a camera-facing card in a stock material is lit by |N·L| of a
 * normal that faces the camera, so a lamp BEHIND fog lights it least, and a body cannot shadow
 * it (points cast no shadow and the card's fragments read the map wherever they fall). The look
 * copied the six stage lamps into its kernel by expression and lit each puff by hand. Scatter
 * does it in the Render: every Light at the splat's CENTRE, through the Henyey-Greenstein phase
 * normalised to average 1,
 *
 *   p(g, cos θ) = (1 − g²) ÷ (1 + g² − 2g cos θ)^1.5,   cos θ = (way the light travels) · (way to the eye),
 *
 * through each casting light's shadow map at the centre; colour = Tint × Color × Density ×
 * (ambient + Σ radiance × p) + Tint × Emission × Strength (Loom shading; Physical puts ÷ π on
 * each light's term).
 *
 * THE STAGE: an orthographic camera 4 units high on 64 pixels at (0, 0, 4) looking at the origin:
 * 16 pixels a unit. A splat is an Additive card of Size 0.5 facing it (16 pixels across); one at
 * x = −1 covers columns 8..23, one at x = +1 columns 40..55, rows 24..39 for both. The backdrop
 * is black, the Ambient off unless a case says. The engine's view direction is toward the
 * camera's eye from the splat's centre, as for every lit draw: the expectation uses it.
 *
 * NUMBERS. The Render's `out` is read in half floats: a value v lands within v × 2^-11 of the
 * shader's f32, inside the relative HDR tolerance `pixel-compare.ts` states (§V147).
 */

const SIZE = 64;
const EYE: Vec3 = [0, 0, 4];
const LEFT: Vec3 = [-1, 0, 0];
const RIGHT: Vec3 = [1, 0, 0];
/** The interior of a splat's card, an edge column and row aside: its columns at x = −1 and +1, and its rows. */
const CARD_COLUMNS = { [-1]: [9, 22], [1]: [41, 54] } as const;
const CARD_ROWS = [25, 38] as const;

interface Splat {
  readonly name: string;
  /** One point, or several points of one geometry (in this order: instance 0, 1, …). */
  readonly at: Vec3 | ReadonlyArray<Vec3>;
  readonly attributes?: ReadonlyArray<AuthoredAttribute>;
  /** Over the defaults: points, Additive, Size 0.5. */
  readonly geometry?: Record<string, unknown>;
}

interface Stage {
  readonly splats: ReadonlyArray<Splat>;
  /** Material · Scatter's parameters over Color white. */
  readonly scatter?: Record<string, unknown>;
  /** Light nodes, by name: their parameters. */
  readonly lights?: Readonly<Record<string, Record<string, unknown>>>;
  /** A flat opaque roof over x in -2..0 at y = 1 (edge-on to the camera: no pixel of its own). */
  readonly roof?: boolean;
  readonly render?: Record<string, unknown>;
}

function stage(options: Stage) {
  const nodes: GraphNode[] = [curveNode("material_fog", "materialScatter", { color: [1, 1, 1, 1], ...options.scatter })];
  const edges: Array<ReturnType<typeof curveEdge>> = [];
  const scenes: string[] = [];
  if (options.roof === true) {
    nodes.push(
      authoredPoints("kernel_roof", [[-2, 1, -1.5], [0, 1, -1.5], [-2, 1, 1.5], [0, 1, 1.5]]).node,
      curveNode("topology_roof", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
      /* Lit, so that it casts (an unlit material exchanges no light and casts none). */
      curveNode("material_roof", "materialPhong", { color: [0, 0, 0, 1] }),
      curveNode("geometry_roof", "geometry", { mode: "surface", material: "material_roof" }),
    );
    edges.push(curveEdge(["kernel_roof", "out"], ["topology_roof", "points"]), curveEdge(["topology_roof", "out"], ["geometry_roof", "points"]));
    scenes.push("geometry_roof");
  }
  for (const splat of options.splats) {
    nodes.push(
      authoredPoints(`kernel_${splat.name}`, typeof splat.at[0] === "number" ? [splat.at as Vec3] : (splat.at as ReadonlyArray<Vec3>), splat.attributes ?? []).node,
      curveNode(`geometry_${splat.name}`, "geometry", { mode: "points", material: "material_fog", scale: 0.5, blend: "additive", ...splat.geometry }),
    );
    edges.push(curveEdge([`kernel_${splat.name}`, "out"], [`geometry_${splat.name}`, "points"]));
    scenes.push(`geometry_${splat.name}`);
  }
  const lights = Object.entries(options.lights ?? {});
  for (const [name, parameters] of lights) nodes.push(curveNode(name, "light", { color: [1, 1, 1, 1], ...parameters }));
  nodes.push(
    curveNode("camera_shot", "camera", { eye: EYE, lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 20 }),
    curveNode("render_shot", "render", {
      scenes: scenes.join(" "),
      camera: "camera_shot",
      lights: lights.map(([name]) => name).join(" "),
      shading: "loom",
      background: [0, 0, 0, 1],
      ambientColor: [1, 1, 1, 1],
      ambientIntensity: 0,
      antialias: "none",
      ...options.render,
    }),
    curveNode("output_probe", "output"),
  );
  edges.push(curveEdge(["render_shot", "out"], ["output_probe", "input"]));
  return curveGraph(nodes, edges);
}

type Rgb = readonly [number, number, number];
type Picture = (x: number, y: number) => Rgb;

async function picture(options: Stage): Promise<Picture> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: stage(options),
    settings: {
      outputResolution: { width: SIZE, height: SIZE },
      workingFormat: "rgba16float",
      randomSeed: 7,
      previewLongEdge: 192,
      previewFps: 20,
      limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
    } as never,
    frames: 1,
    capture: [0],
    outputNodeId: "render_shot",
    outputPortId: "out",
  });
  const errors = result.diagnostics.filter((entry) => entry.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((entry) => entry.message).join("; "));
  const frame = result.frames[0];
  if (frame === undefined || frame.format !== "rgba16float") throw new Error(`no half-float frame: ${frame?.format ?? "none"}`);
  const halves = new Uint16Array(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength / 2);
  const channel = (x: number, y: number, c: number): number => decodeHalf(halves[(y * frame.width + x) * 4 + c] ?? 0xffff);
  return (x, y) => [channel(x, y, 0), channel(x, y, 1), channel(x, y, 2)];
}

/** Within the relative HDR tolerance of `want` (and exactly 0 where it is 0). */
const near = (got: number, want: number, within = TOLERANCE_CROSS_GPU_HDR): boolean => Math.abs(got - want) <= Math.abs(want) * within;

/** Every pixel of the card of the splat at `x` (−1 or +1) that is not `want`, per pixel or for all. */
function wrongPixels(at: Picture, x: -1 | 1, want: Rgb | ((column: number, row: number) => Rgb), within = TOLERANCE_CROSS_GPU_HDR): string[] {
  const wrong: string[] = [];
  const [first, last] = CARD_COLUMNS[x];
  for (let row = CARD_ROWS[0]; row <= CARD_ROWS[1]; row += 1) {
    for (let column = first; column <= last; column += 1) {
      const rgb = typeof want === "function" ? want(column, row) : want;
      const got = at(column, row);
      if (got.some((value, c) => !near(value, rgb[c] ?? NaN, within))) wrong.push(`${column},${row}: ${got.join(" ")} (want ${rgb.join(" ")})`);
    }
  }
  return wrong;
}

const grey = (value: number): Rgb => [value, value, value];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** The phase, as the row states it. */
const phase = (g: number, cosine: number): number => (1 - g * g) / (1 + g * g - 2 * g * cosine) ** 1.5;
/** cos θ for a light travelling along `travel` seen from the eye at a splat's centre. */
const cosineAt = (travel: Vec3, centre: Vec3): number => dot(unit(travel), unit([EYE[0] - centre[0], EYE[1] - centre[1], EYE[2] - centre[2]]));

describe("T2003b: a puff takes each light at its centre through the Henyey-Greenstein phase", () => {
  /* One sun of intensity 1, Anisotropy 0.6, Density 0.5: the light a splat at the origin returns
     at four angles between the way the sun travels and the way to the eye (the eye straight in front). */
  it.each([
    ["behind the puff, toward the eye (0 degrees)", [0, 0, 1], 1],
    ["60 degrees off the eye", [Math.sin(Math.PI / 3), 0, Math.cos(Math.PI / 3)], 0.5],
    ["from the side (90 degrees)", [1, 0, 0], 0],
    ["from the eye's side, away from it (180 degrees)", [0, 0, -1], -1],
  ] as const)("a sun %s: Density x p(0.6, cos)", async (_, travel, cosine) => {
    const at = await picture({
      splats: [{ name: "a", at: [0, 0, 0], geometry: { scale: 0.5 } }],
      scatter: { anisotropy: 0.6, density: 0.5 },
      lights: { light_sun: { kind: "directional", direction: travel, intensity: 1 } },
    });
    const want = 0.5 * phase(0.6, cosine);
    /* The card is centred: columns 24..39. */
    const wrong: string[] = [];
    for (let row = CARD_ROWS[0]; row <= CARD_ROWS[1]; row += 1) {
      for (let column = 25; column <= 38; column += 1) if (!at(column, row).every((value) => near(value, want))) wrong.push(`${column},${row}: ${at(column, row).join(" ")} (want ${want})`);
    }
    expect(wrong).toEqual([]);
    /* The numbers in words: ten times the side's light from straight behind, a sixth of it from the front. */
    expect(phase(0.6, 1)).toBeCloseTo(10, 9);
    expect(phase(0.6, -1)).toBeCloseTo(0.15625, 9);
  }, 120_000);

  it("Anisotropy 0 scatters the same every way: from behind and from the front, Color x Density x the light", async () => {
    for (const travel of [[0, 0, 1], [0, 0, -1], [0, 1, 0]] as const) {
      const at = await picture({
        splats: [{ name: "a", at: RIGHT }],
        scatter: { anisotropy: 0, density: 0.75, color: [1, 0.5, 0, 1] },
        lights: { light_sun: { kind: "directional", direction: travel, intensity: 2 } },
      });
      /* Color 0.5 in display space is ((0.5 + 0.055) / 1.055)^2.4 linear. */
      const half = ((0.5 + 0.055) / 1.055) ** 2.4;
      expect(wrongPixels(at, 1, [1.5, 1.5 * half, 0])).toEqual([]);
    }
  }, 120_000);

  it("Physical shading puts the Lambertian card's 1/pi on each light's term, and not on the ambient", async () => {
    const at = await picture({
      splats: [{ name: "a", at: RIGHT }],
      scatter: { anisotropy: 0.6 },
      lights: { light_sun: { kind: "directional", direction: [0, 0, 1], intensity: 1 } },
      render: { shading: "physical", ambientIntensity: 0.25 },
    });
    expect(wrongPixels(at, 1, grey(0.25 + phase(0.6, cosineAt([0, 0, 1], RIGHT)) / Math.PI))).toEqual([]);
  }, 120_000);

  it("two lights add: a sun from behind and a lamp to one side, each by its own angle and falloff", async () => {
    /* The lamp stands 2 units above the right splat (inverse square: 1/4 there), so its light
       travels straight down, at 90 degrees to the eye; the sun travels toward the eye. */
    const at = await picture({
      splats: [{ name: "a", at: RIGHT }],
      scatter: { anisotropy: 0.5, density: 0.2 },
      lights: {
        light_sun: { kind: "directional", direction: [0, 0, 1], intensity: 1 },
        light_lamp: { kind: "point", position: [1, 2, 0], falloff: "inverseSquare", intensity: 8 },
      },
    });
    const sun = phase(0.5, cosineAt([0, 0, 1], RIGHT));
    const lamp = (8 / 4) * phase(0.5, cosineAt([0, -1, 0], RIGHT));
    expect(wrongPixels(at, 1, grey(0.2 * (sun + lamp)))).toEqual([]);
    /* Each alone, for the sum to be read as one: the same splat under the sun only. */
    const sunOnly = await picture({ splats: [{ name: "a", at: RIGHT }], scatter: { anisotropy: 0.5, density: 0.2 }, lights: { light_sun: { kind: "directional", direction: [0, 0, 1], intensity: 1 } } });
    expect(wrongPixels(sunOnly, 1, grey(0.2 * sun))).toEqual([]);
  }, 120_000);
});

describe("T2003b: a casting light's shadow map is read at the centre: a body shadows the fog", () => {
  /* A roof over x < 0 at y = 1 and a light above the splats. The right splat's way to the light
     misses the roof (it crosses y = 1 at x = 2/3); the left one's meets it (at x = -2/3 for the
     lamps, straight up for the sun). The shadowed splat keeps the ambient and nothing else. */
  const ambient = 0.1;
  it.each([
    ["a casting sun", { kind: "directional", direction: [0, -1, 0], intensity: 1, shadowExtent: 4 }, (centre: Vec3) => 1 * phase(0.5, cosineAt([0, -1, 0], centre))],
    [
      "a casting spot",
      { kind: "spot", position: [0, 3, 0], direction: [0, -1, 0], cone: 90, coneSoftness: 0, falloff: "inverseSquare", intensity: 10, shadowExtent: 10 },
      (centre: Vec3) => (10 / 10) * phase(0.5, cosineAt([centre[0], -3, 0], centre)),
    ],
    [
      "a casting point light",
      { kind: "point", position: [0, 3, 0], falloff: "inverseSquare", intensity: 10, shadowExtent: 10 },
      (centre: Vec3) => (10 / 10) * phase(0.5, cosineAt([centre[0], -3, 0], centre)),
    ],
  ] as const)("%s: the splat under the roof gets the ambient, the other the ambient and the light", async (_, light, lit) => {
    const stageOf = (roof: boolean): Stage => ({
      roof,
      splats: [
        { name: "left", at: LEFT },
        { name: "right", at: RIGHT },
      ],
      scatter: { anisotropy: 0.5 },
      lights: { light_key: { ...light, shadows: true, shadowSoftness: 0 } },
      render: { ambientIntensity: ambient },
    });
    const at = await picture(stageOf(true));
    expect(wrongPixels(at, -1, grey(ambient))).toEqual([]);
    expect(wrongPixels(at, 1, grey(ambient + lit(RIGHT)))).toEqual([]);
    /* What the roof takes, it takes: without it the left splat is lit by its own angle. */
    const open = await picture(stageOf(false));
    expect(wrongPixels(open, -1, grey(ambient + lit(LEFT)))).toEqual([]);
  }, 120_000);
});

describe("T2003b: per point, and with the Geometry's Blend and Spherical", () => {
  it("a mapped Tint multiplies Color and Emission per point; Emission needs no light", async () => {
    const tints = [[1, 0.5, 0.25, 1], [0.25, 1, 0.5, 1]] as const;
    const at = await picture({
      splats: [LEFT, RIGHT].map((centre, index) => ({
        name: index === 0 ? "left" : "right",
        at: centre,
        attributes: [{ name: "tint", type: "vec4f" as const, values: [tints[index] ?? [1, 1, 1, 1]] }],
        geometry: { tint: { mode: "map", bindings: { map: { kind: "map", attribute: "tint" }, static: { kind: "static", value: [1, 1, 1, 1] } } } },
      })),
      scatter: { anisotropy: 0, density: 0.5, emissionStrength: 0.3 },
      lights: { light_sun: { kind: "directional", direction: [0, -1, 0], intensity: 1 } },
    });
    /* Each splat: tint x (Density x the sun at Anisotropy 0, which is 1) + tint x Emission. */
    for (const [index, x] of [[0, -1], [1, 1]] as const) {
      const tint = tints[index];
      expect(wrongPixels(at, x, [tint[0] * (0.5 + 0.3), tint[1] * (0.5 + 0.3), tint[2] * (0.5 + 0.3)])).toEqual([]);
    }
    const dark = await picture({ splats: [{ name: "a", at: RIGHT }], scatter: { emissionStrength: 0.3, emission: [1, 1, 1, 1] } });
    expect(wrongPixels(dark, 1, grey(0.3))).toEqual([]);
  }, 120_000);

  it("Blend Transparent: the scattered light is added and Opacity of what is behind is hidden", async () => {
    const at = await picture({
      splats: [{ name: "a", at: RIGHT, geometry: { blend: "transparent", opacity: 0.5 } }],
      scatter: { anisotropy: 0.6, density: 0.1 },
      lights: { light_sun: { kind: "directional", direction: [0, 0, 1], intensity: 1 } },
      render: { background: [0.5, 0.5, 0.5, 1] },
    });
    const behind = at(30, 32)[0];
    expect(Math.abs(behind - 0.214)).toBeLessThan(1e-3);
    /* Twice the tolerance: the transparent layer holds its sums in half floats, and the picture rounds again (T2002b). */
    expect(wrongPixels(at, 1, grey(0.1 * phase(0.6, cosineAt([0, 0, 1], RIGHT)) + 0.5 * behind), 2 * TOLERANCE_CROSS_GPU_HDR)).toEqual([]);
  }, 120_000);

  /* At Soft 1 a Spherical splat's coverage is 1 - r over the card's radius, times its lit side:
     0.25 + 0.75 x max(N . L, 0), N the mote's normal at the pixel and L the way its light arrives
     from as the screen sees it, lifted toward the eye (0.55 out of the screen), as T940b's mote is
     lit from a kernel's azimuth. Here that way is the lights': the tint's alpha (0.25, an azimuth
     from below to a stock material) changes nothing. T2015b: the side is mixed in by the share s
     of that way that lies across the screen (1 - s) + s x (0.25 + 0.75 x max(N . L, 0)), so light
     along the view lights it evenly. */
  const motes = (light: Record<string, unknown>, scatter: Record<string, unknown> = {}, geometry: Record<string, unknown> = {}) =>
    picture({
      splats: [
        {
          /* Two points of one geometry: the right one is the second instance, which reads its own rows. */
          name: "a",
          at: [LEFT, RIGHT],
          attributes: [{ name: "tint", type: "vec4f", values: [[1, 1, 1, 0.25], [1, 1, 1, 0.25]] }],
          geometry: { spherical: true, soft: 1, tint: { mode: "map", bindings: { map: { kind: "map", attribute: "tint" }, static: { kind: "static", value: [1, 1, 1, 1] } } }, ...geometry },
        },
      ],
      scatter: { anisotropy: 0, ...scatter },
      lights: { light_key: light },
    });
  /**
   * A mote of light `value` at x = -1 or +1, glowing `glow` on every side. `screen` (right, up) is
   * the way its light arrives from (a unit vector) as the screen sees it: its length is the share
   * across the screen. `null`: Shade: Even, no side.
   */
  const mote = (centre: Vec3, value: number, screen: readonly [number, number] | null, glow = 0) => {
    const share = screen === null ? 0 : Math.hypot(screen[0], screen[1]);
    const light = screen === null || share === 0 ? ([0, 0, 1] as Vec3) : unit([screen[0] / share, screen[1] / share, 0.55]);
    return (column: number, row: number): Rgb => {
      const x = (-2 + (column + 0.5) / 16 - centre[0]) / 0.5;
      const y = (2 - (row + 0.5) / 16 - centre[1]) / 0.5;
      const r = Math.hypot(x, y);
      const normal: Vec3 = [x, y, Math.sqrt(Math.max(0, 1 - r * r))];
      const side = 1 - share + share * (0.25 + 0.75 * Math.max(dot(normal, light), 0));
      return grey(Math.min(1, Math.max(0, 1 - r)) * (value * side + glow));
    };
  };
  /* The lamp at (3, 0, 0), inverse square: 3.2 / 16 at the left mote and 3.2 / 4 at the right. Emission 0.1 on every side. */
  const LAMP_RIGHT = { kind: "point", position: [3, 0, 0], falloff: "inverseSquare", intensity: 3.2 } as const;

  it("Spherical: a lamp to the right lights each mote by its own falloff, on its right, and not by the tint's alpha; its glow has no side", async () => {
    const at = await motes(LAMP_RIGHT, { emissionStrength: 0.1 });
    expect(wrongPixels(at, -1, mote(LEFT, 0.2, [1, 0], 0.1))).toEqual([]);
    expect(wrongPixels(at, 1, mote(RIGHT, 0.8, [1, 0], 0.1))).toEqual([]);
  }, 120_000);

  /* T2015b: was "from the eye's side, brightest in the middle": a way with no length on the screen
     gave the side of a fixed lift toward the eye, and one just off the axis a whole side, picked by
     a vector of almost no length. */
  it.each([
    ["straight behind", [0, 0, 1]],
    ["straight in front", [0, 0, -1]],
  ] as const)("Spherical: a sun %s has no side on the screen, so the motes are lit evenly", async (_, direction) => {
    const at = await motes({ kind: "directional", direction, intensity: 0.8 });
    expect(wrongPixels(at, -1, mote(LEFT, 0.8, [0, 0]))).toEqual([]);
    expect(wrongPixels(at, 1, mote(RIGHT, 0.8, [0, 0]))).toEqual([]);
  }, 120_000);

  it("Spherical: a sun halfway between the right and the eye lights the side by its share across the screen, cos 45 degrees", async () => {
    /* It arrives from (1, 0, 1) / sqrt 2: on the screen (sqrt 1/2, 0). */
    const at = await motes({ kind: "directional", direction: [-1, 0, -1], intensity: 0.8 });
    expect(wrongPixels(at, -1, mote(LEFT, 0.8, [Math.SQRT1_2, 0]))).toEqual([]);
    expect(wrongPixels(at, 1, mote(RIGHT, 0.8, [Math.SQRT1_2, 0]))).toEqual([]);
  }, 120_000);

  it("Shade: Even, under the same lamp: the same round splat with no dark side, where Round Lit's left half is dark", async () => {
    const roundLit = await motes(LAMP_RIGHT, { emissionStrength: 0.1 });
    const even = await motes(LAMP_RIGHT, { emissionStrength: 0.1 }, { shade: "even" });
    expect(wrongPixels(even, -1, mote(LEFT, 0.2, null, 0.1))).toEqual([]);
    expect(wrongPixels(even, 1, mote(RIGHT, 0.8, null, 0.1))).toEqual([]);
    /* Read off the pictures: a pixel left of the right mote's centre and its mirror to the right (columns
       44 and 51, row 31): Even's two are one value, Round Lit's left one is darker than its right and than Even's. */
    const [left, right] = [44, 51] as const;
    expect(Math.abs((even(left, 31)[0] ?? NaN) - (even(right, 31)[0] ?? NaN))).toBeLessThanOrEqual(2 * TOLERANCE_CROSS_GPU_HDR * (even(right, 31)[0] ?? NaN));
    expect(roundLit(left, 31)[0]).toBeLessThan(0.75 * (roundLit(right, 31)[0] ?? NaN));
    expect(roundLit(left, 31)[0]).toBeLessThan(0.75 * (even(left, 31)[0] ?? NaN));
  }, 120_000);

  it("Shade: Even under Blend Transparent: the scattered light and the Opacity both take the round coverage", async () => {
    const at = await picture({
      splats: [{ name: "a", at: RIGHT, geometry: { spherical: true, shade: "even", soft: 1, blend: "transparent", opacity: 0.5 } }],
      scatter: { anisotropy: 0.6, density: 0.1 },
      lights: { light_sun: { kind: "directional", direction: [0, 0, 1], intensity: 1 } },
      render: { background: [0.5, 0.5, 0.5, 1] },
    });
    const behind = at(30, 32)[0] ?? NaN;
    const light = 0.1 * phase(0.6, cosineAt([0, 0, 1], RIGHT));
    const round = mote(RIGHT, 1, null);
    expect(wrongPixels(at, 1, (column, row) => grey((round(column, row)[0] ?? NaN) * light + (1 - 0.5 * (round(column, row)[0] ?? NaN)) * behind), 2 * TOLERANCE_CROSS_GPU_HDR)).toEqual([]);
  }, 120_000);
});
