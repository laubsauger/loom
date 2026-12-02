import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { hairLight, type HairLobe, type Vec3 } from "../../points/lines.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, CURVE_TEST_REGISTRY, mappedTo, type AuthoredAttribute } from "./curve-test-support.ts";

/**
 * T1889b slice 3 — THE HAIR MODEL, on a real device.
 *
 * The model's claim is a picture: a highlight that runs across fibers and travels along them
 * with the light, a coat with form, darker roots. Every expectation here is a pixel's value
 * against `hairLight` in `src/points/lines.ts`, the same terms on the CPU, or against
 * arithmetic stated in the test. The working format is rgba16float and the Output encodes
 * for the display, so a pixel is read back through the sRGB curve to the linear number the
 * shader wrote (a half float: about one part in two thousand), and every light here is at
 * half intensity so nothing reaches the 1 an output holds at most.
 *
 * One line a pixel wide, an orthographic camera 2 units high on 64 pixels. The shader's view
 * vector runs from the fragment to the camera's EYE (0, 0, 4) whatever the projection, and
 * the fragment's place is on the tube: the axis lifted toward the eye by the drawn radius,
 * half a pixel. The reference is given the same two.
 */

const SIZE = 64;
const EYE: Vec3 = [0, 0, 4];
/** Half a pixel in world units: the drawn radius of a line floored to one pixel. */
const HALF_PIXEL = 0.5 / (SIZE / 2);
/** The row whose centres a line at this height covers, alone. */
const ROW = 31;
const LINE_Y = (SIZE / 2 - (ROW + 0.5)) / (SIZE / 2);
/** Every light's intensity: what a fragment is handed as radiance. */
const INTENSITY = 0.5;
const STRAIGHT: ReadonlyArray<Vec3> = [-0.5, -0.25, 0, 0.25, 0.5].map((x): Vec3 => [x, LINE_Y, 0]);

const settings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;
const capabilities = { tier: "B", features: [], formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"], limits: { maxTextureDimension2D: 8192 }, timestampQuery: false } as never;

interface HairCase {
  readonly strips: ReadonlyArray<ReadonlyArray<Vec3>>;
  readonly extras?: ReadonlyArray<AuthoredAttribute>;
  readonly geometry?: Record<string, unknown>;
  /** Material · Hair's parameters over the test's neutral ones. */
  readonly hair?: Record<string, unknown>;
  /** Another material node altogether. */
  readonly material?: { readonly type: string; readonly parameters: Record<string, unknown> };
  readonly light: Record<string, unknown>;
  readonly screen?: ReadonlyArray<Vec3>;
}

/** No variation, no root, no tip, no shade: each test turns on the one thing it measures. */
const NEUTRAL = {
  color: [1, 1, 1, 1],
  roughness: 0.3,
  rootColor: [1, 1, 1, 1],
  tipColor: [1, 1, 1, 1],
  colorVariation: 0,
  roughnessVariation: 0,
  shiftVariation: 0,
  shift: 0,
  specular: 1,
  scatter: 1,
  wrap: 0.5,
  selfShadow: 0,
  shadow: "hard",
};

function hairGraph(options: HairCase): GraphDocument {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_lines", options.strips.flat(), options.extras ?? []).node,
    curveNode("topology_lines", "pointTopology", { connectivity: "strips", cols: options.strips[0]!.length, rows: options.strips.length }),
    options.material === undefined ? curveNode("material_coat", "materialHair", { ...NEUTRAL, ...options.hair }) : curveNode("material_coat", options.material.type, options.material.parameters),
    curveNode("geometry_lines", "geometry", { mode: "lines", material: "material_coat", scale: 0.0001, tipWidth: 1, minPixelWidth: 1, ...options.geometry }),
    ...(options.screen === undefined
      ? []
      : [
          authoredPoints("kernel_screen", options.screen).node,
          curveNode("topology_screen", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
          curveNode("material_screen", "materialPhong", {}),
          curveNode("geometry_screen", "geometry", { mode: "surface", material: "material_screen", shadowOnly: true }),
        ]),
    curveNode("camera_shot", "camera", { eye: [...EYE], lookAt: [0, 0, 0], ortho: true, orthoHeight: 2, near: 0.1, far: 20 }),
    curveNode("light_key", "light", { kind: "directional", intensity: INTENSITY, color: [1, 1, 1, 1], ...options.light }),
    curveNode("render_shot", "render", {
      shading: "loom",
      scenes: ["geometry_lines", ...(options.screen === undefined ? [] : ["geometry_screen"])].join(", "),
      camera: "camera_shot",
      lights: "light_key",
      background: [0, 0, 0, 1],
      ambientIntensity: 0,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_lines", "out"], ["topology_lines", "points"]),
    curveEdge(["topology_lines", "out"], ["geometry_lines", "points"]),
    ...(options.screen === undefined ? [] : [curveEdge(["kernel_screen", "out"], ["topology_screen", "points"]), curveEdge(["topology_screen", "out"], ["geometry_screen", "points"])]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

function halfFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction === 0 ? sign * Infinity : Number.NaN;
  return sign * (fraction + 1024) * 2 ** (exponent - 25);
}

type Picture = (x: number, y: number) => [number, number, number];
/** Render the case on Dawn and hand back its linear pixels. Required, never skipped. */
async function shoot(options: HairCase): Promise<Picture> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const plan = compileGraph({ graph: hairGraph(options), settings, registry: CURVE_TEST_REGISTRY, capabilities });
  const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
  if (refused.length > 0) throw new Error(`the graph did not compile: ${refused.join(" | ")}`);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const errors: string[] = [];
  backend.onDiagnostic((entry) => {
    if (entry.severity === "error") errors.push(`${entry.code}: ${entry.message}`);
  });
  try {
    await backend.initialize({});
    const compiled = await backend.compile(plan);
    backend.render(compiled, {
      frame: frameFromClock({ timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 7, fps: 60 }),
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [SIZE, SIZE],
    });
    if (errors.length > 0) throw new Error(`the device refused the frame: ${errors.join(" | ")}`);
    const image = await backend.readOutput((plan.outputs.find((output) => output.nodeId === "output_probe") ?? plan.outputs[0])?.resourceId ?? "");
    const view = new DataView(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
    /* The Output encodes for the display: back through the sRGB curve to what the shader wrote. */
    const linear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const channel = (x: number, y: number, c: number): number => linear(halfFloat(view.getUint16(y * image.rowStride + x * 8 + c * 2, true)));
    return (x, y) => [channel(x, y, 0), channel(x, y, 1), channel(x, y, 2)];
  } finally {
    backend.dispose();
  }
}

const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};
const worldX = (column: number): number => (column + 0.5) / (SIZE / 2) - 1;
/** The reference at one point of a line a pixel wide: its place on the tube, the view vector from there, the direction it faces. */
function expected(axis: Vec3, tangent: Vec3, toLight: Vec3, lobe: Partial<HairLobe> & { normal?: Vec3; shadeTangent?: Vec3; albedo?: number } = {}): number {
  return expectedColour(axis, tangent, toLight, lobe)[0];
}
/** The same, every channel: `colour` is the fibers' own, linear. */
function expectedColour(axis: Vec3, tangent: Vec3, toLight: Vec3, lobe: Partial<HairLobe> & { normal?: Vec3; shadeTangent?: Vec3; albedo?: number; colour?: Vec3 } = {}): Vec3 {
  const toEye = unit([EYE[0] - axis[0], EYE[1] - axis[1], EYE[2] - axis[2]]);
  const along = tangent[0] * toEye[0] + tangent[1] * toEye[1] + tangent[2] * toEye[2];
  const facing = unit([toEye[0] - tangent[0] * along, toEye[1] - tangent[1] * along, toEye[2] - tangent[2] * along]);
  const place: Vec3 = [axis[0] + facing[0] * HALF_PIXEL, axis[1] + facing[1] * HALF_PIXEL, axis[2] + facing[2] * HALF_PIXEL];
  const view = unit([EYE[0] - place[0], EYE[1] - place[1], EYE[2] - place[2]]);
  const albedo = lobe.albedo ?? 1;
  const light = hairLight(lobe.shadeTangent ?? tangent, toLight, view, lobe.normal ?? facing, lobe.colour ?? [albedo, albedo, albedo], {
    ...lobe,
    /* The line is 0.0002 wide and drawn a pixel wide: its lobe is nearly twice as wide (slice 4). */
    thin: 0.0001 / HALF_PIXEL,
    roughness: lobe.roughness ?? NEUTRAL.roughness,
    shift: lobe.shift ?? 0,
    specular: lobe.specular ?? NEUTRAL.specular,
    scatter: lobe.scatter ?? NEUTRAL.scatter,
    wrap: lobe.wrap ?? NEUTRAL.wrap,
  });
  return [INTENSITY * light[0], INTENSITY * light[1], INTENSITY * light[2]];
}
/** Within a half float's step and the device's own rounding of the terms. */
const near = (measured: number, reference: number): boolean => Math.abs(measured - reference) <= 1.5e-3 + 4e-3 * Math.abs(reference);
const toLightOf = (direction: Vec3): Vec3 => unit([-direction[0], -direction[1], -direction[2]]);
const COLUMNS = [18, 26, 32, 38, 46];

describe("T1889b: the Hair model's highlight is the reference's, pixel for pixel", () => {
  it("the primary lobe alone: every pixel along a straight line, under four lights", async () => {
    for (const direction of [[0, 0, -1], [-0.3, 0, -1], [0.6, 0.2, -1], [-1, 0.5, -0.4]] as Vec3[]) {
      const picture = await shoot({ strips: [STRAIGHT], hair: { scatter: 0, specular: 4, shift: 5 }, light: { direction } });
      for (const column of COLUMNS) {
        const reference = expected([worldX(column), LINE_Y, 0], [1, 0, 0], toLightOf(direction), { scatter: 0, specular: 4, shift: (5 * Math.PI) / 180 });
        const measured = picture(column, ROW)[0];
        expect([direction, column, measured, reference, near(measured, reference)]).toEqual([direction, column, measured, reference, true]);
      }
      /* It is a highlight: white, whatever the fibers' colour is. And only the line is drawn. */
      const [r, g, b] = picture(32, ROW);
      expect([r === g, g === b]).toEqual([true, true]);
      expect(picture(32, ROW - 2)).toEqual([0, 0, 0]);
    }
  }, 240_000);

  it("the diffuse term alone is the coat's colour under the body-form lambert and Kajiya's, a third", async () => {
    for (const direction of [[0, 0, -1], [0.6, 0.2, -1], [0, -1, -0.2]] as Vec3[]) {
      const picture = await shoot({ strips: [STRAIGHT], hair: { specular: 0, color: [1, 0, 0, 1] }, light: { direction } });
      for (const column of COLUMNS) {
        const reference = expected([worldX(column), LINE_Y, 0], [1, 0, 0], toLightOf(direction), { specular: 0 });
        const [r, g, b] = picture(column, ROW);
        expect([direction, column, r, reference, near(r, reference)]).toEqual([direction, column, r, reference, true]);
        expect([g, b]).toEqual([0, 0]);
      }
    }
  }, 180_000);
});

describe("T1889b: the highlight travels along the fibers with the light", () => {
  /* An arc in the x–z plane, bowed toward the camera: at angle θ its tangent is (cos θ, 0, −sin θ). */
  const RADIUS = 1.5;
  const ARC: ReadonlyArray<Vec3> = Array.from({ length: 41 }, (_, k): Vec3 => {
    const theta = ((-25 + (50 * k) / 40) * Math.PI) / 180;
    return [RADIUS * Math.sin(theta), LINE_Y, RADIUS * (Math.cos(theta) - 1)];
  });
  const lobe = { scatter: 0, specular: 4, roughness: 0.2 };
  /* A light turned `degrees` about the vertical, from the camera's side toward +x. */
  const lightAt = (degrees: number): Vec3 => [-Math.sin((degrees * Math.PI) / 180), 0, -Math.cos((degrees * Math.PI) / 180)];
  const peakOf = (row: (column: number) => number): number => {
    let best = 12;
    for (let column = 12; column < 52; column += 1) if (row(column) > row(best)) best = column;
    return best;
  };
  /* The reference's own row, the tangent the arc has at each pixel's place. */
  const referencePeak = (degrees: number, shiftDegrees: number, reversed: boolean): number =>
    peakOf((column) => {
      const theta = Math.asin(worldX(column) / RADIUS);
      const tangent: Vec3 = reversed ? [-Math.cos(theta), 0, Math.sin(theta)] : [Math.cos(theta), 0, -Math.sin(theta)];
      return expected([worldX(column), LINE_Y, RADIUS * (Math.cos(theta) - 1)], tangent, toLightOf(lightAt(degrees)), { ...lobe, shift: (shiftDegrees * Math.PI) / 180 });
    });

  it("its peak sits where the reference puts it, and moves by half the light's turn", async () => {
    const peaks: number[] = [];
    for (const degrees of [10, 20, 30]) {
      const picture = await shoot({ strips: [ARC], hair: { ...lobe, shift: 0 }, light: { direction: lightAt(degrees) } });
      const peak = peakOf((column) => picture(column, ROW)[0]);
      expect([degrees, Math.abs(peak - referencePeak(degrees, 0, false)) <= 1]).toEqual([degrees, true]);
      peaks.push(peak);
    }
    /* With no shift the lobe peaks where the fiber's tangent halves the angle between light and
       view: θ = half the light's turn. Ten degrees of light is five of arc: 1.5 × sin 5° × 32 = 4.2 pixels. */
    for (const step of [(peaks[1] as number) - (peaks[0] as number), (peaks[2] as number) - (peaks[1] as number)]) {
      expect(step).toBeGreaterThanOrEqual(3);
      expect(step).toBeLessThanOrEqual(5);
    }
  }, 240_000);

  it("Shift moves it toward the first point, and a line drawn the other way round moves it the other way", async () => {
    const reverse = [...ARC].reverse();
    const plain = peakOf(((picture) => (column: number) => picture(column, ROW)[0])(await shoot({ strips: [ARC], hair: { ...lobe, shift: 0 }, light: { direction: lightAt(10) } })));
    const forward = peakOf(((picture) => (column: number) => picture(column, ROW)[0])(await shoot({ strips: [ARC], hair: { ...lobe, shift: 6 }, light: { direction: lightAt(10) } })));
    const backward = peakOf(((picture) => (column: number) => picture(column, ROW)[0])(await shoot({ strips: [reverse], hair: { ...lobe, shift: 6 }, light: { direction: lightAt(10) } })));
    expect(Math.abs(forward - referencePeak(10, 6, false))).toBeLessThanOrEqual(1);
    expect(Math.abs(backward - referencePeak(10, 6, true))).toBeLessThanOrEqual(1);
    /* Six degrees of shift is six of arc either way: 4.7 pixels. The first point is at the left. */
    expect(plain - forward).toBeGreaterThanOrEqual(3);
    expect(backward - plain).toBeGreaterThanOrEqual(3);
  }, 240_000);

  it("slice 5: on a subdivided line the highlight follows the curve between the points", async () => {
    /* The same arc from FIVE points, each segment drawn in four pieces: the spline's own tangent is what is shaded. */
    const coarse = [0, 10, 20, 30, 40].map((k) => ARC[k] as Vec3);
    for (const degrees of [10, 30]) {
      const picture = await shoot({ strips: [coarse], geometry: { subdivisions: 4 }, hair: { ...lobe, shift: 0 }, light: { direction: lightAt(degrees) } });
      const peak = peakOf((column) => picture(column, ROW)[0]);
      expect([degrees, Math.abs(peak - referencePeak(degrees, 0, false)) <= 2]).toEqual([degrees, true]);
      /* One band, not one a segment: away from the peak the row only falls. */
      const row = Array.from({ length: 40 }, (_, k) => picture(12 + k, ROW)[0]);
      const rises = row.slice(peak - 12 + 2).filter((value, k, rest) => k > 0 && value > (rest[k - 1] as number) * 1.05 + 1e-3).length;
      expect([degrees, rises]).toEqual([degrees, 0]);
    }
  }, 120_000);
});

describe("T1889b: what the points carry reaches the model by name", () => {
  const DOWN: Vec3 = [0, 0, -1];
  const flat = { specular: 0 };

  it("a mapped Tangent moves the highlight and leaves the ribbon where its points are", async () => {
    const tilted: Vec3 = [Math.cos(0.35), 0, -Math.sin(0.35)];
    const combed: AuthoredAttribute = { name: "combed", type: "vec3f", values: STRAIGHT.map(() => [...tilted]) };
    const lobe = { scatter: 0, specular: 4, roughness: 0.4 };
    const mapped = await shoot({ strips: [STRAIGHT], extras: [combed], geometry: { lineTangent: mappedTo("combed", [0, 0, 0]) }, hair: lobe, light: { direction: [-0.5, 0, -1] } });
    const own = await shoot({ strips: [STRAIGHT], extras: [combed], hair: lobe, light: { direction: [-0.5, 0, -1] } });
    for (const column of COLUMNS) {
      const axis: Vec3 = [worldX(column), LINE_Y, 0];
      const toLight = toLightOf([-0.5, 0, -1]);
      expect(near(mapped(column, ROW)[0], expected(axis, [1, 0, 0], toLight, { ...lobe, shadeTangent: tilted }))).toBe(true);
      expect(near(own(column, ROW)[0], expected(axis, [1, 0, 0], toLight, lobe))).toBe(true);
    }
    expect(mapped(32, ROW)[0]).not.toBeCloseTo(own(32, ROW)[0], 2);
    /* The same pixels are drawn: the row above and the row below are empty in both. */
    for (const picture of [mapped, own]) expect([picture(32, ROW - 1)[0], picture(32, ROW + 1)[0], picture(14, ROW)[0], picture(49, ROW)[0]]).toEqual([0, 0, 0, 0]);
  }, 180_000);

  it("Shade Normal is the normal the coat is lit by; unmapped it is the line's own", async () => {
    const body: Vec3 = [0, 0.8, 0.6];
    const normals: AuthoredAttribute = { name: "body", type: "vec3f", values: STRAIGHT.map(() => [...body]) };
    const direction: Vec3 = [0, -0.8, -0.6];
    const hair = { ...flat, wrap: 0 };
    const mapped = await shoot({ strips: [STRAIGHT], extras: [normals], geometry: { shadeNormal: mappedTo("body", [0, 0, 0]) }, hair, light: { direction } });
    const own = await shoot({ strips: [STRAIGHT], extras: [normals], hair, light: { direction } });
    const axis: Vec3 = [worldX(32), LINE_Y, 0];
    expect(near(mapped(32, ROW)[0], expected(axis, [1, 0, 0], toLightOf(direction), { specular: 0, wrap: 0, normal: body }))).toBe(true);
    expect(near(own(32, ROW)[0], expected(axis, [1, 0, 0], toLightOf(direction), { specular: 0, wrap: 0 }))).toBe(true);
    /* Facing the light it takes all of it; on its own roundness it faces the camera, 0.6 of it. */
    expect(mapped(32, ROW)[0]).toBeGreaterThan(own(32, ROW)[0] * 1.2);
  }, 120_000);

  it("Occlusion multiplies the light: its constant, and a mapped attribute per point", async () => {
    const depth: AuthoredAttribute = { name: "depth", type: "f32", values: [0, 0.25, 0.5, 0.75, 1] };
    const open = await shoot({ strips: [STRAIGHT], extras: [depth], hair: flat, light: { direction: DOWN } });
    const constant = await shoot({ strips: [STRAIGHT], extras: [depth], geometry: { occlusion: 0.25 }, hair: flat, light: { direction: DOWN } });
    const mapped = await shoot({ strips: [STRAIGHT], extras: [depth], geometry: { occlusion: mappedTo("depth", 1) }, hair: flat, light: { direction: DOWN } });
    for (const column of COLUMNS) {
      expect(near(constant(column, ROW)[0], 0.25 * open(column, ROW)[0])).toBe(true);
      /* The attribute runs 0 to 1 along the line: the point at world x is x + 0.5 along it. */
      expect(near(mapped(column, ROW)[0], (worldX(column) + 0.5) * open(column, ROW)[0])).toBe(true);
    }
  }, 180_000);

  it("Root Color and Root Shade follow the place along the line, and a mapped Along says where that is", async () => {
    const smooth = (t: number): number => t * t * (3 - 2 * t);
    const reversed: AuthoredAttribute = { name: "u", type: "f32", values: [1, 0.75, 0.5, 0.25, 0] };
    const light = { direction: DOWN };
    const plain = await shoot({ strips: [STRAIGHT], extras: [reversed], hair: flat, light });
    const rooted = await shoot({ strips: [STRAIGHT], extras: [reversed], hair: { ...flat, rootColor: [0, 0, 0, 1], rootExtent: 1 }, light });
    const shaded = await shoot({ strips: [STRAIGHT], extras: [reversed], hair: { ...flat, selfShadow: 1, rootShade: 0.4, shadeExtent: 1 }, light });
    const other = await shoot({ strips: [STRAIGHT], extras: [reversed], geometry: { lineAlong: mappedTo("u", 0) }, hair: { ...flat, rootColor: [0, 0, 0, 1], rootExtent: 1 }, light });
    for (const column of COLUMNS) {
      const along = worldX(column) + 0.5;
      expect(near(rooted(column, ROW)[0], smooth(along) * plain(column, ROW)[0])).toBe(true);
      expect(near(shaded(column, ROW)[0], (0.4 + 0.6 * smooth(along)) * plain(column, ROW)[0])).toBe(true);
      expect(near(other(column, ROW)[0], smooth(1 - along) * plain(column, ROW)[0])).toBe(true);
    }
  }, 240_000);

  it("Material · WGSL reads the line: s.along, s.across and s.tangent come back as colours", async () => {
    const source = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(s.along, s.across * 0.5 + 0.5, s.tangent.x, 1.0);
  return o;
}`;
    const thick: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0.5, 0, 0]];
    const picture = await shoot({ strips: [thick], geometry: { scale: 0.125, minPixelWidth: 0 }, material: { type: "materialWgsl", parameters: { model: "unlit", color: [1, 1, 1, 1], source } }, light: { direction: DOWN } });
    for (const [column, row] of [[20, 29], [32, 31], [44, 34]] as Array<[number, number]>) {
      const [along, across, tangent] = picture(column, row);
      expect(near(along, worldX(column) + 0.5)).toBe(true);
      /* The side is cross(tangent, view): for a line along +x seen down −z it is −y, so across rises down the picture. */
      expect(near(across, ((row + 0.5 - SIZE / 2) / 4) * 0.5 + 0.5)).toBe(true);
      expect(near(tangent, 1)).toBe(true);
    }
  }, 60_000);

  it("a material's struct Instance is one value a line: its attribute at the line's first point, or its default", async () => {
    const source = `struct Instance {
  glow: f32, // @default 0.25
};
fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(s.instance.glow, f32(s.instanceId) * 0.5, 0.0, 1.0);
  return o;
}`;
    const upper: ReadonlyArray<Vec3> = [[-0.5, 0.5, 0], [0, 0.5, 0], [0.5, 0.5, 0]];
    const lower: ReadonlyArray<Vec3> = [[-0.5, -0.5, 0], [0, -0.5, 0], [0.5, -0.5, 0]];
    /* The first point of each line says 0.75 and 0.5; the others say something else, and are not read. */
    const glow: AuthoredAttribute = { name: "glow", type: "f32", values: [0.75, 0.1, 0.1, 0.5, 0.9, 0.9] };
    const material = { type: "materialWgsl", parameters: { model: "unlit", color: [1, 1, 1, 1], source } };
    const geometry = { scale: 0.125, minPixelWidth: 0 };
    const bound = await shoot({ strips: [upper, lower], extras: [glow], geometry, material, light: { direction: DOWN } });
    for (const column of [20, 32, 44]) {
      expect(near(bound(column, 16)[0], 0.75)).toBe(true);
      expect(near(bound(column, 48)[0], 0.5)).toBe(true);
    }
    /* instanceId is the line's row. */
    expect([near(bound(32, 16)[1], 0), near(bound(32, 48)[1], 0.5)]).toEqual([true, true]);
    /* The edge cut: no attribute of that name on the points, and the field is its default. */
    const other: AuthoredAttribute = { ...glow, name: "warmth" };
    const unbound = await shoot({ strips: [upper, lower], extras: [other], geometry, material, light: { direction: DOWN } });
    expect([near(unbound(32, 16)[0], 0.25), near(unbound(32, 48)[0], 0.25)]).toEqual([true, true]);
    /* And Instance Attributes names another attribute for it. */
    const renamed = await shoot({ strips: [upper, lower], extras: [other], geometry: { ...geometry, instanceAttributes: "glow = warmth" }, material, light: { direction: DOWN } });
    expect([near(renamed(32, 16)[0], 0.75), near(renamed(32, 48)[0], 0.5)]).toEqual([true, true]);
  }, 180_000);

  it("Material · WGSL with Model: Hair is Material · Hair when its code changes nothing", async () => {
    const source = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  return surfaceDefaults(s);
}`;
    const hair = { shift: 4, specular: 3, wrap: 0.3, rootColor: [0.2, 0.2, 0.2, 1], rootExtent: 0.6 };
    const light = { direction: [-0.4, 0.1, -1] };
    const node = await shoot({ strips: [STRAIGHT], hair, light });
    /* On Material · WGSL the model's rows carry a prefix, so they cannot take a name the code's own struct Params has. */
    const prefixed = Object.fromEntries(Object.entries({ ...NEUTRAL, ...hair }).map(([key, value]) => [key === "color" || key === "roughness" ? key : `hair${key.charAt(0).toUpperCase()}${key.slice(1)}`, value]));
    const code = await shoot({ strips: [STRAIGHT], material: { type: "materialWgsl", parameters: { ...prefixed, model: "hair", source } }, light });
    for (const column of COLUMNS) expect([column, code(column, ROW)]).toEqual([column, node(column, ROW)]);
    expect(node(32, ROW)[0]).toBeGreaterThan(0.02);
  }, 120_000);
});

describe("T1889b: a line under Hair takes a shadow by its depth in the coat", () => {
  /* The light shines down the view. A screen at z = 0.5, seen by the light alone, and three
     lines behind it at three depths, each on a row of its own. */
  const DEPTHS = [0.3, 0.1, -0.3];
  const ROWS = [15, 31, 47];
  const strips = DEPTHS.map((z, index): Vec3[] => {
    const y = (SIZE / 2 - ((ROWS[index] as number) + 0.5)) / (SIZE / 2);
    return [[-0.5, y, z], [0.5, y, z]];
  });
  const screen: ReadonlyArray<Vec3> = [[-1, -1, 0.5], [1, -1, 0.5], [-1, 1, 0.5], [1, 1, 0.5]];
  const light = { direction: [0, 0, -1], shadows: true, shadowExtent: 1, shadowSoftness: 0 };
  const ABSORPTION = 4;

  it("Attenuated: exp(−absorption × depth behind what the light saw first), at three depths", async () => {
    const hair = { specular: 0, shadow: "attenuated", shadowAbsorption: ABSORPTION };
    const open = await shoot({ strips, hair, light });
    const behind = await shoot({ strips, hair, light, screen });
    /* The map's depth runs over far − near = 3 × the extent − 0.01. The receiver's bias is
       0.0015 + 0.012 × (1 − lambert) of that, and the body-form term facing the light at
       Wrap 0.5 is 1.5 ÷ 2.25. */
    const bias = (0.0015 + 0.012 * (1 - 1.5 / 2.25)) * 2.99;
    DEPTHS.forEach((z, index) => {
      const row = ROWS[index] as number;
      /* The fragment is on the tube: half a pixel nearer the light than the axis. */
      const depth = 0.5 - (z + HALF_PIXEL) - bias;
      const through = Math.exp(-ABSORPTION * depth);
      expect(open(32, row)[0]).toBeGreaterThan(0.25);
      expect([z, Math.abs(behind(32, row)[0] / open(32, row)[0] - through) < 0.01]).toEqual([z, true]);
    });
    /* Deeper is darker. */
    expect(behind(32, 15)[0]).toBeGreaterThan(behind(32, 31)[0] * 1.5);
    expect(behind(32, 31)[0]).toBeGreaterThan(behind(32, 47)[0] * 1.5);
  }, 120_000);

  it("Hard: in or out, as any surface; and with no screen a line is not in its own shadow either way", async () => {
    const hard = await shoot({ strips, hair: { specular: 0, shadow: "hard" }, light, screen });
    const openHard = await shoot({ strips, hair: { specular: 0, shadow: "hard" }, light });
    const openSoft = await shoot({ strips, hair: { specular: 0, shadow: "attenuated", shadowAbsorption: 400 }, light });
    const plain = await shoot({ strips, hair: { specular: 0 }, light: { direction: [0, 0, -1] } });
    for (const row of ROWS) {
      expect(hard(32, row)[0]).toBe(0);
      expect(openHard(32, row)).toEqual(plain(32, row));
      expect(openSoft(32, row)).toEqual(plain(32, row));
    }
  }, 180_000);
});

describe("T1889b slice 6: the lobes beyond the primary", () => {
  /* The fibers' colour, authored for the display and handed to the shader as light. */
  const display: Vec3 = [1, 0.5, 0.25];
  const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  const colour: Vec3 = [toLinear(display[0]), toLinear(display[1]), toLinear(display[2])];
  const tinted = { color: [...display, 1] };

  it("the secondary lobe is the reference's: coloured by the fiber, on the other side of the white one", async () => {
    const hair = { ...tinted, lobes: "secondary", specular: 0, scatter: 0, secondary: 6, shift: 5, roughness: 0.35 };
    const lobe = { colour, lobes: "secondary" as const, specular: 0, scatter: 0, secondary: 6, shift: (5 * Math.PI) / 180, roughness: 0.35 };
    for (const direction of [[0, 0, -1], [-0.3, 0, -1], [0.3, 0.1, -1]] as Vec3[]) {
      const picture = await shoot({ strips: [STRAIGHT], hair, light: { direction } });
      for (const column of COLUMNS) {
        const reference = expectedColour([worldX(column), LINE_Y, 0], [1, 0, 0], toLightOf(direction), lobe);
        const measured = picture(column, ROW);
        for (const channel of [0, 1, 2]) expect([direction, column, channel, measured[channel], reference[channel], near(measured[channel] as number, reference[channel] as number)]).toEqual([direction, column, channel, measured[channel], reference[channel], true]);
      }
      /* It has the fiber's colour: red most, blue least. */
      const [r, g, b] = picture(32, ROW);
      expect(r).toBeGreaterThan(g * 1.5);
      expect(g).toBeGreaterThan(b);
    }
    /* The edge cut: Secondary at 0 leaves nothing of it, and Lobes: Primary has no such term at all. */
    const none = await shoot({ strips: [STRAIGHT], hair: { ...hair, secondary: 0 }, light: { direction: [0, 0, -1] } });
    const primary = await shoot({ strips: [STRAIGHT], hair: { ...hair, lobes: "primary" }, light: { direction: [0, 0, -1] } });
    expect(none(32, ROW)).toEqual([0, 0, 0]);
    expect(primary(32, ROW)).toEqual([0, 0, 0]);
  }, 240_000);

  it("light through the fibers reaches a fiber whose body is not in the way, and no other", async () => {
    /* A light behind the line, shining at the camera. */
    const behind: Vec3 = [0.2, 0, 1];
    const hair = { ...tinted, lobes: "full", specular: 0, scatter: 0, secondary: 0, backlit: 0.5, roughness: 0.4 };
    const lobe = { colour, lobes: "full" as const, specular: 0, scatter: 0, secondary: 0, backlit: 0.5, roughness: 0.4 };
    /* The body's normal across the light: the fiber is at the outline. */
    const outline: Vec3 = [0, 1, 0];
    const normals = (normal: Vec3): AuthoredAttribute => ({ name: "body", type: "vec3f", values: STRAIGHT.map(() => [...normal]) });
    const fringe = await shoot({ strips: [STRAIGHT], extras: [normals(outline)], geometry: { shadeNormal: mappedTo("body", [0, 0, 0]) }, hair, light: { direction: behind } });
    for (const column of COLUMNS) {
      const reference = expectedColour([worldX(column), LINE_Y, 0], [1, 0, 0], toLightOf(behind), { ...lobe, normal: outline });
      const measured = fringe(column, ROW);
      for (const channel of [0, 1, 2]) expect([column, channel, near(measured[channel] as number, reference[channel] as number)]).toEqual([column, channel, true]);
    }
    expect(fringe(32, ROW)[0]).toBeGreaterThan(0.02);
    /* The body's normal toward the camera: the body is between the fiber and that light. */
    const chest = await shoot({ strips: [STRAIGHT], extras: [normals([0, 0, 1])], geometry: { shadeNormal: mappedTo("body", [0, 0, 0]) }, hair, light: { direction: behind } });
    expect(chest(32, ROW)[0]).toBeLessThan(fringe(32, ROW)[0] / 50);
    /* The edge cut: with Lobes: Primary + Secondary there is no light through at all. */
    const without = await shoot({ strips: [STRAIGHT], extras: [normals(outline)], geometry: { shadeNormal: mappedTo("body", [0, 0, 0]) }, hair: { ...hair, lobes: "secondary" }, light: { direction: behind } });
    expect(without(32, ROW)).toEqual([0, 0, 0]);
  }, 240_000);

  it("in a shadow the coat keeps its colour: the shaded fiber is the reference's, and more saturated than a darker copy", async () => {
    /* The light shines down the view; a screen the light alone sees, and one line behind it. */
    const screen: ReadonlyArray<Vec3> = [[-1, -1, 0.5], [1, -1, 0.5], [-1, 1, 0.5], [1, 1, 0.5]];
    const light = { direction: [0, 0, -1], shadows: true, shadowExtent: 1, shadowSoftness: 0 };
    const hair = { ...tinted, lobes: "secondary", specular: 0, secondary: 0, shadow: "attenuated", shadowAbsorption: 4 };
    const bias = (0.0015 + 0.012 * (1 - 1.5 / 2.25)) * 2.99;
    const reached = Math.exp(-4 * (0.5 - (0 + HALF_PIXEL) - bias));
    const lobe = { colour, lobes: "secondary" as const, specular: 0, secondary: 0 };
    const shaded = await shoot({ strips: [STRAIGHT], hair, light, screen });
    const reference = expectedColour([worldX(32), LINE_Y, 0], [1, 0, 0], [0, 0, 1], { ...lobe, lit: reached });
    const measured = shaded(32, ROW);
    for (const channel of [0, 1, 2]) expect([channel, Math.abs((measured[channel] as number) / ((reference[channel] as number) * reached) - 1) < 0.02]).toEqual([channel, true]);
    /* The edge cut: Shade Color 0 is the lit colour, darker, channel for channel. */
    const plain = await shoot({ strips: [STRAIGHT], hair: { ...hair, shadeColor: 0 }, light, screen });
    const open = await shoot({ strips: [STRAIGHT], hair: { ...hair, shadeColor: 0 }, light });
    const ratio = (picture: Picture): number => picture(32, ROW)[0] / picture(32, ROW)[2];
    expect(Math.abs(ratio(plain) / ratio(open) - 1)).toBeLessThan(0.02);
    expect(ratio(shaded)).toBeGreaterThan(ratio(plain) * 1.5);
    /* In full light Shade Color changes nothing. */
    const lit = await shoot({ strips: [STRAIGHT], hair, light });
    for (const channel of [0, 1, 2]) expect(near(lit(32, ROW)[channel] as number, open(32, ROW)[channel] as number)).toBe(true);
  }, 240_000);

  it("under a POINT light the attenuated shadow is the same law, on the cube's own depth", async () => {
    const screen: ReadonlyArray<Vec3> = [[-1, -1, 0.5], [1, -1, 0.5], [-1, 1, 0.5], [1, 1, 0.5]];
    const lamp = { kind: "point", position: [0, LINE_Y, 2], intensity: 2, shadows: true, shadowExtent: 6, shadowSoftness: 0 };
    const hair = { specular: 0, shadow: "attenuated", shadowAbsorption: 4 };
    const open = await shoot({ strips: [STRAIGHT], hair, light: lamp });
    const behind = await shoot({ strips: [STRAIGHT], hair, light: lamp, screen });
    const hard = await shoot({ strips: [STRAIGHT], hair: { ...hair, shadow: "hard" }, light: lamp, screen });
    expect(open(32, ROW)[0]).toBeGreaterThan(0.05);
    expect(hard(32, ROW)[0]).toBe(0);
    /* Straight under the lamp the fragment is 2 − half a pixel from it and the screen 1.5: the
       depth behind is their difference less the cube's bias, one texel of its face at that
       distance, widened by the slope term (the body-form lambert is 1.5 ÷ 2.25), and a
       millimetre. The face is a tile of the 96-texel atlas, 32 texels across and 48 down, and
       the texel is the coarser side's (B313): a 32nd of the face. */
    const distance = 2 - HALF_PIXEL;
    const bias = ((2 * distance) / 32) * (1 + 2 * (1 - 1.5 / 2.25)) + 1e-3;
    const through = Math.exp(-4 * (distance - 1.5 - bias));
    expect(Math.abs(behind(32, ROW)[0] / open(32, ROW)[0] / through - 1)).toBeLessThan(0.04);
  }, 180_000);

  it("T1915b: under a casting SPOT the attenuated shadow is the same law, on its one map's depth, inside its cone", async () => {
    const screen: ReadonlyArray<Vec3> = [[-1, -1, 0.5], [1, -1, 0.5], [-1, 1, 0.5], [1, 1, 0.5]];
    const lamp = { kind: "spot", position: [0, LINE_Y, 2], direction: [0, 0, -1], cone: 60, coneSoftness: 0, intensity: 2, shadows: true, shadowExtent: 6, shadowSoftness: 0 };
    const hair = { specular: 0, shadow: "attenuated", shadowAbsorption: 4 };
    const open = await shoot({ strips: [STRAIGHT], hair, light: lamp });
    const behind = await shoot({ strips: [STRAIGHT], hair, light: lamp, screen });
    const hard = await shoot({ strips: [STRAIGHT], hair: { ...hair, shadow: "hard" }, light: lamp, screen });
    expect(open(32, ROW)[0]).toBeGreaterThan(0.05);
    expect(hard(32, ROW)[0]).toBe(0);
    /* As under the point light, with the spot's texel: its map is 64 texels on its shorter
       side, which spans the cone of 60 degrees and a texel of margin either side (the hard
       edge's reach), so a texel at the fragment is 2 × distance × tan 30° × (64 ÷ 62) ÷ 64. */
    const distance = 2 - HALF_PIXEL;
    const texel = (2 * distance * Math.tan(Math.PI / 6) * (64 / 62)) / 64;
    const bias = texel * (1 + 2 * (1 - 1.5 / 2.25)) + 1e-3;
    const through = Math.exp(-4 * (distance - 1.5 - bias));
    expect(Math.abs(behind(32, ROW)[0] / open(32, ROW)[0] / through - 1)).toBeLessThan(0.04);
    /* The spot is the point light inside its cone: the same fragment, the same light. */
    const point = await shoot({ strips: [STRAIGHT], hair, light: { ...lamp, kind: "point" } });
    expect(near(open(32, ROW)[0], point(32, ROW)[0])).toBe(true);
    /* And nothing outside it: at Cone 20 the line is lit to 0.35 either side of the axis, and
       column 46 is 0.45 from it. The point light lights it there. */
    const narrow = await shoot({ strips: [STRAIGHT], hair, light: { ...lamp, cone: 20 } });
    expect(near(narrow(32, ROW)[0], open(32, ROW)[0])).toBe(true);
    expect(narrow(46, ROW)[0]).toBe(0);
    expect(point(46, ROW)[0]).toBeGreaterThan(0.05);
  }, 240_000);
});
