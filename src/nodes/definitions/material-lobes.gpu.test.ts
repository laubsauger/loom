import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
import { sheenAlbedoAt, sheenLobe } from "../shaders/surface-lobes.wgsl.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, CURVE_TEST_REGISTRY } from "./curve-test-support.ts";
import { SHADOW_MESH_MESHES, SUN_AT_WALL, shadowMeshScene } from "./shadow-mesh.fixture.ts";

/**
 * T1928b, T1935b — THE SURFACE LOBES, on a real device (`docs/surface-lobes-design-2026-12-01.md`).
 *
 * Every expectation is a pixel against the lobe's own arithmetic on the CPU
 * (`surface-lobes.wgsl.ts` for the sheen, the Hair model's primary lobe for the fibre) or
 * against arithmetic stated here. The working format is rgba16float and the Output encodes
 * for the display, so a pixel is read back through the sRGB curve to the linear number the
 * shader wrote (a half float: about one part in two thousand); nothing is lit past 1.
 *
 * The camera is orthographic, 2.4 units high on 64 pixels, so a pixel's centre is a known
 * world x and y. The shader's view vector runs from the fragment to the camera's EYE.
 */

const SIZE = 64;
type Vec3 = readonly [number, number, number];
const HEIGHT = 2.4;
const worldX = (column: number): number => ((column + 0.5) / SIZE) * HEIGHT - HEIGHT / 2;
const worldY = (row: number): number => HEIGHT / 2 - ((row + 0.5) / SIZE) * HEIGHT;

const settings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;
const capabilities = { tier: "B", features: [], formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"], limits: { maxTextureDimension2D: 8192 }, timestampQuery: false } as never;

function halfFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction === 0 ? sign * Infinity : Number.NaN;
  return sign * (fraction + 1024) * 2 ** (exponent - 25);
}

interface Shot {
  readonly linear: (column: number, row: number) => [number, number, number];
  readonly bytes: Uint8Array;
  readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly message: string }>;
}
/** Render the graph on Dawn and hand back its linear pixels. Required, never skipped. */
async function shoot(graph: GraphDocument): Promise<Shot> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const plan = compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities });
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
    const linear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const channel = (x: number, y: number, c: number): number => linear(halfFloat(view.getUint16(y * image.rowStride + x * 8 + c * 2, true)));
    return { linear: (x, y) => [channel(x, y, 0), channel(x, y, 1), channel(x, y, 2)], bytes: image.bytes.slice(), diagnostics: plan.diagnostics };
  } finally {
    backend.dispose();
  }
}

/** Within a half float's step and the device's own rounding of the terms. */
const near = (measured: number, reference: number): boolean => Math.abs(measured - reference) <= 1.5e-3 + 4e-3 * Math.abs(reference);
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** A display colour as the shader reads it (the sRGB curve), and back. */
const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const fromLinear = (value: number): number => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);

interface Stage {
  /** The body: a card in z = 0 facing the camera, or the front of a unit sphere. */
  readonly body: "card" | "sphere";
  readonly material: { readonly type: string; readonly parameters: Record<string, unknown> };
  /** Each Light's parameters (Single mode). */
  readonly lights: ReadonlyArray<Record<string, unknown>>;
  /** A shadow-only card at z = −1 over x < 0: between a light behind the card and its left half. */
  readonly occluder?: boolean;
  readonly eye?: Vec3;
  /** A white Solid as the Render's environment. */
  readonly environment?: boolean;
  /** T1940b: the Render's Shading. The pixels below were written for Loom's, the default here. */
  readonly shading?: "loom" | "physical";
}

/** The front of a unit sphere about the origin: 33 columns round z (wrapped), 17 rows from the pole at +z to 100 degrees. */
function spherePoints(): Vec3[] {
  const points: Vec3[] = [];
  for (let row = 0; row < 17; row += 1) {
    const theta = (row / 16) * (100 * Math.PI) / 180;
    for (let column = 0; column < 33; column += 1) {
      const phi = (column / 33) * 2 * Math.PI;
      points.push([Math.sin(theta) * Math.cos(phi), Math.sin(theta) * Math.sin(phi), Math.cos(theta)]);
    }
  }
  return points;
}

function stage(options: Stage): GraphDocument {
  const body =
    options.body === "card"
      ? { points: authoredPoints("kernel_body", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node, topology: { connectivity: "grid", cols: 2, rows: 2 } }
      : { points: authoredPoints("kernel_body", spherePoints()).node, topology: { connectivity: "grid", cols: 33, rows: 17, wrapU: true } };
  const eye = options.eye ?? [0, 0, 4];
  const nodes: GraphNode[] = [
    body.points,
    curveNode("topology_body", "pointTopology", body.topology),
    curveNode("material_body", options.material.type, options.material.parameters),
    curveNode("geometry_body", "geometry", { mode: "surface", material: "material_body" }),
    ...(options.occluder === true
      ? [
          authoredPoints("kernel_screen", [[-3, -3, -1], [0, -3, -1], [-3, 3, -1], [0, 3, -1]]).node,
          curveNode("topology_screen", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
          curveNode("material_screen", "materialPhong", {}),
          curveNode("geometry_screen", "geometry", { mode: "surface", material: "material_screen", shadowOnly: true }),
        ]
      : []),
    ...(options.environment === true ? [curveNode("solid_sky", "solid", { color: [1, 1, 1, 1] })] : []),
    curveNode("camera_shot", "camera", { eye: [...eye], lookAt: [0, 0, 0], ortho: true, orthoHeight: HEIGHT, near: 0.1, far: 100 }),
    ...options.lights.map((parameters, index) => curveNode(`light_l${index}`, "light", { kind: "directional", color: [1, 1, 1, 1], ...parameters })),
    curveNode("render_shot", "render", {
      shading: options.shading ?? "loom",
      scenes: options.occluder === true ? "geometry_body, geometry_screen" : "geometry_body",
      camera: "camera_shot",
      lights: options.lights.map((_, index) => `light_l${index}`).join(", "),
      background: [0, 0, 0, 1],
      ambientIntensity: 0,
      /* Half: an Output holds 1 at most, and a furnace at 1 could not show a pixel over it. */
      ...(options.environment === true ? { environmentIntensity: 0.5 } : {}),
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_body", "out"], ["topology_body", "points"]),
    curveEdge(["topology_body", "out"], ["geometry_body", "points"]),
    ...(options.occluder === true ? [curveEdge(["kernel_screen", "out"], ["topology_screen", "points"]), curveEdge(["topology_screen", "out"], ["geometry_screen", "points"])] : []),
    ...(options.environment === true ? [curveEdge(["solid_sky", "out"], ["render_shot", "environment"])] : []),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

/**
 * A sphere whose normal is the analytic one at the pixel's own x and y (the facets' normals
 * are not), black so that GGX alone is under the sheen. `sheen` is the material's Sheen
 * switch; its colour and roughness are the node's rows, which `surfaceDefaults` hands on.
 */
const SPHERE_SOURCE = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  let xy = s.world.xy;
  o.normal = vec3f(xy, sqrt(max(1.0 - dot(xy, xy), 0.0)));
  o.albedo = vec4f(0.0, 0.0, 0.0, 1.0);
  return o;
}`;
const sphereMaterial = (parameters: Record<string, unknown>) => ({ type: "materialWgsl", parameters: { model: "pbr", roughness: 1, metallic: 0, source: SPHERE_SOURCE, ...parameters } });
/** The sphere's surface at a pixel, where the pixel's centre falls on it (with a margin from the silhouette). */
function sphereAt(column: number, row: number): Vec3 | undefined {
  const x = worldX(column);
  const y = worldY(row);
  const r2 = x * x + y * y;
  return r2 < 0.97 ? [x, y, Math.sqrt(1 - r2)] : undefined;
}

/** The sheen a light of intensity `intensity` from `toLight` adds at a sphere pixel: the CPU spelling of the lobe. */
function sheenAt(column: number, row: number, toLight: Vec3, roughness: number, intensity: number, eye: Vec3): number {
  const place = sphereAt(column, row) as Vec3;
  const normal = place;
  const view = unit([eye[0] - place[0], eye[1] - place[1], eye[2] - place[2]]);
  const half = unit([toLight[0] + view[0], toLight[1] + view[1], toLight[2] + view[2]]);
  const nov = Math.max(Math.abs(dot(normal, view)), 1e-4);
  const nol = Math.max(Math.abs(dot(normal, toLight)), 1e-4);
  const noh = Math.abs(dot(normal, half));
  return (intensity * sheenLobe(nol, nov, noh, roughness)) / Math.max(1, sheenAlbedoAt(nov, roughness));
}

describe("T1928b: sheen on a sphere, pixel for pixel", () => {
  const EYE: Vec3 = [0, 0, 50];
  const ROUGHNESS = 0.5;

  it("adds the Charlie lobe where the CPU says, rising toward the silhouette under a light behind the camera", async () => {
    for (const toLight of [[0, 0, 1], unit([0.6, 0.2, 1])] as Vec3[]) {
      const light = { direction: [-toLight[0], -toLight[1], -toLight[2]], intensity: 0.5 };
      const base = await shoot(stage({ body: "sphere", eye: EYE, material: sphereMaterial({}), lights: [light] }));
      const lit = await shoot(stage({ body: "sphere", eye: EYE, material: sphereMaterial({ sheenLobe: true, sheenLobeColor: [1, 1, 1, 1], sheenLobeRoughness: ROUGHNESS }), lights: [light] }));
      const checked: number[] = [];
      for (let row = 4; row < SIZE; row += 6) {
        for (let column = 2; column < SIZE; column += 3) {
          const place = sphereAt(column, row);
          if (place === undefined) continue;
          const view = unit([EYE[0] - place[0], EYE[1] - place[1], EYE[2] - place[2]]);
          const nov = Math.max(Math.abs(dot(place, view)), 1e-4);
          /* What is under the sheen gives up its share; the sheen adds its lobe. */
          const scale = 1 - Math.min(sheenAlbedoAt(nov, ROUGHNESS), 1);
          const reference = base.linear(column, row)[0] * scale + sheenAt(column, row, toLight, ROUGHNESS, 0.5, EYE);
          const measured = lit.linear(column, row)[0];
          expect([toLight, column, row, measured, reference, near(measured, reference)]).toEqual([toLight, column, row, measured, reference, true]);
          checked.push(column);
        }
      }
      expect(checked.length).toBeGreaterThan(60);
    }
  });

  it("is brighter at grazing than head-on: along a radius under a headlight, it grows toward the rim", async () => {
    const light = { direction: [0, 0, -1], intensity: 0.5 };
    const shot = await shoot(stage({ body: "sphere", eye: EYE, material: sphereMaterial({ sheenLobe: true, sheenLobeRoughness: ROUGHNESS }), lights: [light] }));
    const base = await shoot(stage({ body: "sphere", eye: EYE, material: sphereMaterial({}), lights: [light] }));
    const row = 31;
    const along = [32, 38, 44, 50, 54, 57].map((column) => shot.linear(column, row)[0] - base.linear(column, row)[0] * (1 - Math.min(sheenAlbedoAt(sphereAt(column, row)![2], ROUGHNESS), 1)));
    expect(along.every((value, index) => index === 0 || value > (along[index - 1] as number))).toBe(true);
    /* Head-on the Charlie lobe is nothing (its half vector is the normal): the first value is ~0. */
    expect(along[0]).toBeLessThan(2e-3);
  });
});

describe("T1928b: energy, under a uniform white environment (the white furnace)", () => {
  /* A white environment of radiance ½ (Environment Intensity 0.5: an Output holds 1 at most):
     a white PBR base returns its radiance (its reflection F and its diffuse (1 − F) sum to
     1), and with a white sheen over it the base gives up what the sheen takes. So every pixel
     of the sphere is the base's, the bound, to a half float. */
  const card = (parameters: Record<string, unknown>) => ({ type: "materialPbr", parameters: { color: [1, 1, 1, 1], metallic: 0, roughness: 0.6, ...parameters } });

  /* T1940b: in both shadings. The furnace is the environment's, which Physical leaves as it was
     (it was physical already): the bound and the sheen under it are the same pixels in each. */
  it.each(["loom", "physical"] as const)("%s: a white base under a white sheen never exceeds the base's white furnace bound", async (shading) => {
    const base = await shoot(stage({ body: "sphere", eye: [0, 0, 50], material: card({}), lights: [], environment: true, shading }));
    if (shading === "physical") {
      const loom = await shoot(stage({ body: "sphere", eye: [0, 0, 50], material: card({}), lights: [], environment: true }));
      expect(Buffer.from(base.bytes).equals(Buffer.from(loom.bytes))).toBe(true);
    }
    for (const roughness of [0.125, 0.5, 1]) {
      const shot = await shoot(stage({ body: "sphere", eye: [0, 0, 50], material: card({ sheenLobe: true, sheenLobeRoughness: roughness }), lights: [], environment: true, shading }));
      const over: string[] = [];
      let inside = 0;
      for (let row = 0; row < SIZE; row += 1) {
        for (let column = 0; column < SIZE; column += 1) {
          if (sphereAt(column, row) === undefined) continue;
          inside += 1;
          const bound = base.linear(column, row)[0];
          const measured = shot.linear(column, row)[0];
          /* The stated tolerance class: a half float's step at 1. */
          if (measured > bound + 1e-3) over.push(`${column},${row}: ${measured} over ${bound}`);
        }
      }
      expect([roughness, inside > 2000, over.slice(0, 4)]).toEqual([roughness, true, []]);
      /* And the bound is met, not merely respected: the sheen did not just darken it. */
      expect(Math.abs(shot.linear(32, 31)[0] - base.linear(32, 31)[0])).toBeLessThan(2e-3);
    }
  });
});

describe("T1928b: the fibre highlight runs across the tangent, where the Hair model puts it", () => {
  /* A card at z = 0, the eye at (0, 0, 2): at a pixel (x, y) the view is (−x, −y, 2) made
     unit. A fibre along x has its highlight where sin θL + sin θV = 0, so along the middle
     row (y ≈ 0) at x = 2 Lx / √(1 − Lx²). Black, Fibre Weight 1: the fibre lobe alone. */
  const EYE: Vec3 = [0, 0, 2];
  const toLight = unit([0.3, 0, 1]);
  const light = { direction: [-toLight[0], -toLight[1], -toLight[2]], intensity: 0.5 };
  const material = (tangent: string) => ({
    type: "materialPbr",
    parameters: { color: [0, 0, 0, 1], roughness: 0.5, fibreLobe: true, fibreLobeTangent: tangent, fibreLobeWeight: 1, fibreLobeRoughness: 0.3 },
  });
  /** The Hair model's primary lobe (Shift 0, strength 1) for a fibre along `tangent`, as the shader spells it. */
  function fibreAt(column: number, row: number, tangent: Vec3): number {
    const place: Vec3 = [worldX(column), worldY(row), 0];
    const view = unit([EYE[0] - place[0], EYE[1] - place[1], EYE[2] - place[2]]);
    const width = 0.3 * 0.3;
    const sinL = dot(tangent, toLight);
    const sinV = dot(tangent, view);
    const x = sinL + sinV;
    const m = Math.exp((-0.5 * x * x) / (width * width)) / (2.50662827 * width);
    const lp: Vec3 = [toLight[0] - sinL * tangent[0], toLight[1] - sinL * tangent[1], toLight[2] - sinL * tangent[2]];
    const vp: Vec3 = [view[0] - sinV * tangent[0], view[1] - sinV * tangent[1], view[2] - sinV * tangent[2]];
    const cosPhi = dot(lp, vp) / Math.sqrt(dot(lp, lp) * dot(vp, vp) + 1e-4);
    const cosHalfPhi = Math.sqrt(Math.min(1, Math.max(0, 0.5 + 0.5 * cosPhi)));
    const fresnel = 0.0465 + 0.9535 * Math.pow(1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 + 0.5 * dot(view, toLight)))), 5);
    return 0.5 * (m * 0.25 * cosHalfPhi * fresnel * 2);
  }

  it("U: the band crosses the middle row at the column the cone predicts, every pixel as the CPU says", async () => {
    const shot = await shoot(stage({ body: "card", eye: EYE, material: material("u"), lights: [light] }));
    for (let row = 8; row < SIZE - 8; row += 8) {
      for (let column = 6; column < SIZE - 6; column += 2) {
        const reference = fibreAt(column, row, [1, 0, 0]);
        const measured = shot.linear(column, row)[0];
        expect([column, row, measured, reference, near(measured, reference)]).toEqual([column, row, measured, reference, true]);
      }
    }
    const middle = 31;
    const brightest = Array.from({ length: SIZE }, (_, column) => column).reduce((best, column) => (shot.linear(column, middle)[0] > shot.linear(best, middle)[0] ? column : best), 0);
    const predicted = (2 * toLight[0]) / Math.sqrt(1 - toLight[0] * toLight[0]);
    expect(Math.abs(worldX(brightest) - predicted)).toBeLessThanOrEqual(HEIGHT / SIZE);
  });

  it("a Material · WGSL that returns its own tangent draws by it, on a surface that has none (Attribute with no `tangent` points)", async () => {
    const source = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(0.0, 0.0, 0.0, 1.0);
  o.tangent = vec3f(1.0, 0.0, 0.0);
  return o;
}`;
    const shot = await shoot(
      stage({ body: "card", eye: EYE, material: { type: "materialWgsl", parameters: { model: "pbr", roughness: 0.5, fibreLobe: true, fibreLobeTangent: "attribute", fibreLobeWeight: 1, fibreLobeRoughness: 0.3, source } }, lights: [light] }),
    );
    expect(shot.diagnostics.filter((entry) => entry.code === "node.scene.lobes").length).toBe(1);
    for (let row = 8; row < SIZE - 8; row += 8) {
      for (let column = 6; column < SIZE - 6; column += 4) {
        const reference = fibreAt(column, row, [1, 0, 0]);
        const measured = shot.linear(column, row)[0];
        expect([column, row, measured, reference, near(measured, reference)]).toEqual([column, row, measured, reference, true]);
      }
    }
  });

  it("V: the same light puts the band along the other axis (the tangent is the grid's columns)", async () => {
    const shot = await shoot(stage({ body: "card", eye: EYE, material: material("v"), lights: [light] }));
    for (let row = 6; row < SIZE - 6; row += 4) {
      for (let column = 6; column < SIZE - 6; column += 6) {
        const reference = fibreAt(column, row, [0, 1, 0]);
        const measured = shot.linear(column, row)[0];
        expect([column, row, measured, reference, near(measured, reference)]).toEqual([column, row, measured, reference, true]);
      }
    }
  });
});

describe("T1935b: light through a thin sheet from behind, through that light's own shadow", () => {
  /* A card at z = 0 facing the camera, a sun BEHIND it shining toward the camera. Seen from
     the front, the card's face gets nothing reflected (the light is on its far side) and the
     transmitted colour times the light: base × Transmission Color × Transmission Amount, or
     what a Material · WGSL returns in SurfaceOut.transmission. A shadow-only card over x < 0
     between the sun and the card: its shadow map holds that card there, so the left half
     takes no light through it. */
  /* The colours are display colours, as a person picks them: the shader reads them linear. */
  const BASE = [0.5, 0.8, 0.3] as const;
  const AMOUNT = 0.5;
  const TINT = [1, 0.9, 0.5] as const;
  const behind = { direction: [0, 0, 1], intensity: 0.5, shadows: true, shadowExtent: 3, shadowSoftness: 0 };
  const expected = BASE.map((value, index) => 0.5 * toLinear(value) * toLinear(TINT[index] as number) * AMOUNT);
  const pbr = { type: "materialPbr", parameters: { color: [...BASE, 1], roughness: 0.5, transmissionLobe: true, transmissionLobeAmount: AMOUNT, transmissionLobeColor: [...TINT, 1] } };
  const wgsl = {
    type: "materialWgsl",
    parameters: {
      model: "pbr",
      roughness: 0.5,
      transmissionLobe: true,
      source: `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.albedo = vec4f(${BASE.map((value) => toLinear(value) * (1 - AMOUNT)).join(", ")}, 1.0);
  o.transmission = vec3f(${BASE.map((value, index) => toLinear(value) * toLinear(TINT[index] as number) * AMOUNT).join(", ")});
  return o;
}`,
    },
  };

  /* T1940b: transmission is a Lambertian BTDF (KHR's color / π), so Physical gives it its 1/π. */
  for (const [name, material, shading] of [
    ["Material · PBR", pbr, "loom"],
    ["Material · WGSL", wgsl, "loom"],
    ["Material · PBR, Physical", pbr, "physical"],
    ["Material · WGSL, Physical", wgsl, "physical"],
  ] as const) {
    it(`${name}: lit through where the lamp is behind it, dark where the shadow map holds another body`, async () => {
      const open = await shoot(stage({ body: "card", material, lights: [behind], shading }));
      const shaded = await shoot(stage({ body: "card", material, lights: [behind], occluder: true, shading }));
      const transmitted = expected.map((value) => (shading === "physical" ? value / Math.PI : value));
      let checked = 0;
      for (let row = 6; row < SIZE - 6; row += 5) {
        for (let column = 6; column < SIZE - 6; column += 5) {
          const x = worldX(column);
          /* Clear of the occluder's edge by more than a shadow texel each way. */
          if (Math.abs(x) < 0.1) continue;
          const through = open.linear(column, row);
          expect([column, row, through.map((value, index) => near(value, transmitted[index] as number))]).toEqual([column, row, [true, true, true]]);
          const cut = shaded.linear(column, row);
          const reference = x < 0 ? [0, 0, 0] : transmitted;
          expect([column, row, x < 0, cut.map((value, index) => near(value, reference[index] as number))]).toEqual([column, row, x < 0, [true, true, true]]);
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(80);
    });
  }

  it("a lamp IN FRONT is reflected by the share that does not go through, and adds no transmission", async () => {
    /* Transmission Amount 0.5 reflects half the base: the same card with a base of that half
       and no lobe is the same picture, to the device's rounding (another program). */
    const front = { direction: [0.2, -0.1, -1], intensity: 0.5 };
    const halfBase = BASE.map((value) => fromLinear(toLinear(value) * (1 - AMOUNT)));
    const lobed = await shoot(stage({ body: "card", material: pbr, lights: [front] }));
    const plain = await shoot(stage({ body: "card", material: { type: "materialPbr", parameters: { color: [...halfBase, 1], roughness: 0.5 } }, lights: [front] }));
    for (const [column, row] of [[10, 10], [32, 32], [50, 20], [20, 50]] as const) {
      const measured = lobed.linear(column, row);
      const reference = plain.linear(column, row);
      expect([column, row, measured.map((value, index) => near(value, reference[index] as number))]).toEqual([column, row, [true, true, true]]);
    }
  });
});

describe("T1928b: mesh instances wear the lobes (the shadow-mesh rings)", () => {
  /* The rings of `shadow-mesh.fixture.ts`, drawn as mesh instances in front of a wall, a sun
     straight at the wall and a lamp BEHIND the ring (between the ring and the wall). Every
     lobe on: the program compiles on the device and the rings change. The torus's uv is the
     zero a Mesh File In publishes for a file with none, so its Fibre Tangent: U has no
     direction and draws no fibre highlight (nothing a compile can see: it is a value). */
  const ringSettings = { ...(settings as object), outputResolution: { width: 96, height: 96 } } as never;
  async function rings(parameters: Record<string, unknown>): Promise<{ readonly bytes: Uint8Array; readonly diagnostics: ReadonlyArray<{ readonly code: string; readonly message: string }> }> {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
    const scene = shadowMeshScene({ geometry: { material: "material_rings" }, lights: [SUN_AT_WALL, { kind: "point", position: [0, 0, 1], intensity: 3, shadows: true, shadowExtent: 10, shadowSoftness: 0 }] }) as unknown as { nodes: Record<string, GraphNode> } & GraphDocument;
    const graph = { ...scene, nodes: { ...scene.nodes, material_rings: curveNode("material_rings", "materialPbr", { color: [0.2, 0.4, 0.9, 1], roughness: 0.3, ...parameters }) } } as GraphDocument;
    const result = await renderHeadless({ host: nodeGpuHost(), graph, settings: ringSettings, frames: 1, outputNodeId: "render_shot", outputPortId: "out", meshes: SHADOW_MESH_MESHES });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    const frame = result.frames[result.frames.length - 1];
    if (frame === undefined) throw new Error("no frame captured");
    return { bytes: frame.bytes, diagnostics: result.diagnostics };
  }

  it("Sheen, Fibre, Wrap and Transmission draw on the rings and change them, and nothing else", async () => {
    const off = await rings({});
    const on = await rings({ sheenLobe: true, wrapLobe: true, transmissionLobe: true, fibreLobe: true, fibreLobeTangent: "u" });
    /* Pixels the rings cover differ; the bare wall far from them does not change by a byte. */
    const pixel = (bytes: Uint8Array, x: number, y: number): string => Buffer.from(bytes.subarray((y * 96 + x) * 8, (y * 96 + x) * 8 + 8)).toString("hex");
    const ring: Array<[number, number]> = [[48 + 12, 48], [48 - 12, 48], [48, 48 + 12], [48, 48 - 12]];
    expect(ring.filter(([x, y]) => pixel(on.bytes, x, y) !== pixel(off.bytes, x, y)).length).toBe(ring.length);
    expect(pixel(on.bytes, 2, 2)).toBe(pixel(off.bytes, 2, 2));
    expect(on.diagnostics.filter((entry) => entry.code === "node.scene.lobes")).toEqual([]);
  });
});

describe("T1928b: a switch that is off is the material that was", () => {
  it("every lobe off, with its values set, draws the same bytes as a material that never had them", async () => {
    const plain = { type: "materialPbr", parameters: { color: [0.6, 0.3, 0.2, 1], roughness: 0.4 } };
    const valued = {
      type: "materialPbr",
      parameters: {
        ...plain.parameters,
        sheenLobe: false,
        sheenLobeColor: [1, 0, 0, 1],
        sheenLobeRoughness: 0.2,
        fibreLobe: false,
        fibreLobeWeight: 0.3,
        wrapLobe: false,
        wrapLobeAmount: 1,
        transmissionLobe: false,
        transmissionLobeAmount: 1,
      },
    };
    const lights = [{ direction: [0.3, -0.2, -1], intensity: 0.5, shadows: true, shadowExtent: 3 }];
    const a = await shoot(stage({ body: "sphere", material: plain, lights }));
    const b = await shoot(stage({ body: "sphere", material: valued, lights }));
    expect(Buffer.from(b.bytes).equals(Buffer.from(a.bytes))).toBe(true);
  });
});
