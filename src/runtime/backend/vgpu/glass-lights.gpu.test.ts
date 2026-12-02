import { describe, expect, it } from "vitest";

import { cameraPayloadMatrix, transformPoint } from "../../../domain/geometry/camera.ts";
import { cubePrimitive, encodeFixtureGlb } from "../../../domain/mesh/glb.fixture.ts";
import type { GraphDocument, ProjectSettings } from "../../../domain/types/graph.ts";
import { prepareMesh } from "../../../points/mesh.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1983b on a REAL device (§V147): Material · Glass takes the lights' specular.
 *
 * Why it matters: glass reflected only the environment, so a lit glass ball showed no
 * highlight from the scene's lights, and a show faked one with a second, additive draw of
 * the same ball in a black PBR material (whose F0 is not the glass's and which added the
 * environment a second time). The lobe is the PBR model's GGX at the glass's roughness and
 * its IOR's F0, on top of what the glass shows.
 *
 * The stage is black: a black Background, no environment, nothing behind the glass. So the
 * transmitted picture and the reflected Background are both black, and every byte the glass
 * shows is its lights' lobe. That makes the picture a function this file can compute: the
 * highlight stands where the sphere's normal halves the way to the light and the way to the
 * eye, and its value is the GGX lobe there, the shader's own arithmetic in TypeScript below.
 */

const SIZE = 128;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

type Vec3 = readonly [number, number, number];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));

/** A smooth unit sphere about Z, 128 segments by 64 rings, its normals its positions. */
function ballPrimitive(material: number) {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const segments = 128;
  const rings = 64;
  for (let k = 0; k <= rings; k += 1) {
    const theta = (k * Math.PI) / rings;
    for (let j = 0; j < segments; j += 1) {
      const phi = (j * 2 * Math.PI) / segments;
      const point = [Math.sin(theta) * Math.cos(phi), Math.sin(theta) * Math.sin(phi), Math.cos(theta)];
      positions.push(...point);
      normals.push(...point);
    }
  }
  for (let k = 0; k < rings; k += 1) {
    for (let j = 0; j < segments; j += 1) {
      const [a, b, c, d] = [k * segments + j, k * segments + ((j + 1) % segments), (k + 1) * segments + ((j + 1) % segments), (k + 1) * segments + j];
      indices.push(a, d, c, a, c, b);
    }
  }
  return { positions, normals, indices, material };
}

const GLB = encodeFixtureGlb({
  materials: [{ name: "grey", baseColor: [1, 1, 1, 1] }],
  nodes: [
    { name: "ball", mesh: [ballPrimitive(0)] },
    // An opaque block on the way from the spot to the highlight, outside the camera's view.
    { name: "block", translation: [1.25, 1.25, 1.95], scale: [0.5, 0.5, 0.5], mesh: [cubePrimitive(0)] },
  ],
});

const EYE: Vec3 = [0, 0, 4];
const FOV = 40;
const SPOT: Vec3 = [2, 2, 3];
const INTENSITY = 30;
const IOR = 1.5;
const ROUGHNESS = 0.35;

type Parameters = Record<string, unknown>;
const node = (id: string, type: string, parameters: Parameters) => ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label: id });
const edge = (id: string, from: string, to: string, port: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });
const meshNode = (id: string, select: string) => node(id, "meshFileIn", { select, ...prepareMesh(GLB, select)?.facts });

interface Stage {
  /** The ball as mesh instances (T1982b): one instance at the origin, at size 1. */
  readonly instanced?: boolean;
  readonly light?: Parameters | null;
  /** The opaque block between the spot and the highlight. */
  readonly block?: boolean;
}

function stage(options: Stage = {}): GraphDocument {
  const light = options.light === null ? undefined : { kind: "spot", position: SPOT, direction: scale(SPOT, -1), cone: 90, coneSoftness: 0.2, intensity: INTENSITY, ...options.light };
  const nodes = [
    meshNode("mesh_ball", "ball"),
    node("material_glass", "materialGlass", { ior: IOR, roughness: ROUGHNESS, thickness: 0.5, absorption: [0, 0, 0, 1], dispersion: 0 }),
    ...(options.instanced === true
      ? [
          node("kernel_one", "pointKernel", {
            capacity: 1,
            attributes: JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]),
            kernel: "fn process(p: Point, ctx: PointCtx) -> Point {\n  var q = p;\n  q.position = vec3f(0.0);\n  return q;\n}",
          }),
          node("geometry_ball", "geometry", { mode: "instances", shape: "mesh", scale: 1, material: "material_glass" }),
        ]
      : [node("geometry_ball", "geometry", { mode: "surface", material: "material_glass" })]),
    ...(options.block === true ? [meshNode("mesh_block", "block"), node("geometry_block", "geometry", { mode: "surface" })] : []),
    node("camera_shot", "camera", { eye: EYE, lookAt: [0, 0, 0], fov: FOV }),
    ...(light === undefined ? [] : [node("light_spot", "light", light)]),
    node("render_shot", "render", {
      scenes: options.block === true ? "geometry_ball geometry_block" : "geometry_ball",
      camera: "camera_shot",
      lights: light === undefined ? "" : "light_spot",
      background: [0, 0, 0, 1],
    }),
    node("output_frame", "output", {}),
  ];
  const edges = [
    ...(options.instanced === true ? [edge("e_shape", "mesh_ball", "geometry_ball", "mesh"), edge("e_points", "kernel_one", "geometry_ball", "points")] : [edge("e_ball", "mesh_ball", "geometry_ball", "points")]),
    ...(options.block === true ? [edge("e_block", "mesh_block", "geometry_block", "points")] : []),
    edge("e_out", "render_shot", "output_frame", "input"),
  ];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}

async function render(graph: GraphDocument): Promise<Uint8Array> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const meshes = Object.fromEntries(Object.values(graph.nodes).filter((entry) => entry.type === "meshFileIn").map((entry) => [entry.id, GLB]));
  const result = await renderHeadless({ host: nodeGpuHost(), graph, settings: SETTINGS, frames: 2, fps: 60, outputNodeId: "render_shot", outputPortId: "out", meshes });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  return frame.bytes;
}

const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: FOV, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
/** Where a world point lands, in pixels (continuous: pixel x's centre is x + 0.5). */
function pixelOf(world: Vec3): [number, number] {
  const clip = transformPoint(matrix, world);
  return [((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE, (0.5 - (clip[1] / clip[3]) * 0.5) * SIZE];
}
/** The unit sphere's point a pixel's centre sees, by the camera's own ray. */
function hitOf(x: number, y: number): Vec3 | undefined {
  const ndc = [((x + 0.5) / SIZE) * 2 - 1, 1 - ((y + 0.5) / SIZE) * 2];
  const tan = Math.tan((FOV * Math.PI) / 360);
  const ray = unit([ndc[0]! * tan, ndc[1]! * tan, -1]);
  const b = dot(EYE, ray);
  const disc = b * b - (dot(EYE, EYE) - 1);
  return disc < 0 ? undefined : add(EYE, scale(ray, -b - Math.sqrt(disc)));
}

/**
 * The shader's lobe in TypeScript (`ggxSpecularWgsl` with the glass's F0, the spot as the
 * light table walks a row of it), at one place on the sphere. The spot's cone leaves all of
 * its light there (asserted), and its falloff is the default soft law, 1 / (1 + d²).
 */
function lobeAt(place: Vec3): number {
  const normal = unit(place);
  const toLight = unit(sub(SPOT, place));
  const view = unit(sub(EYE, place));
  const halfway = unit(add(toLight, view));
  const NoV = Math.max(Math.abs(dot(normal, view)), 1e-4);
  const NoL = Math.max(Math.abs(dot(normal, toLight)), 1e-4);
  const NoH = Math.abs(dot(normal, halfway));
  const VoH = Math.abs(dot(view, halfway));
  const alpha = Math.max(ROUGHNESS * ROUGHNESS, 1e-3);
  const alpha2 = alpha * alpha;
  const denom = NoH * NoH * (alpha2 - 1) + 1;
  const distribution = alpha2 / (Math.PI * denom * denom);
  const visibility = 0.5 / Math.max(NoL * Math.sqrt(NoV * NoV * (1 - alpha2) + alpha2) + NoV * Math.sqrt(NoL * NoL * (1 - alpha2) + alpha2), 1e-5);
  const f0 = ((IOR - 1) / (IOR + 1)) ** 2;
  const fresnel = f0 + (1 - f0) * (1 - VoH) ** 5;
  const reach = Math.hypot(...sub(SPOT, place));
  const radiance = INTENSITY / (1 + reach * reach);
  // The spot's cone: the way to this place is inside its whole-light core (36 of its 45 degrees).
  expect(dot(unit(sub(place, SPOT)), unit(scale(SPOT, -1)))).toBeGreaterThan(Math.cos((36 * Math.PI) / 180));
  return radiance * distribution * visibility * fresnel * NoL;
}

/** Where the highlight peaks: the sphere's point whose normal halves the way to the light and the way to the eye. */
function highlight(): Vec3 {
  let place: Vec3 = unit(add(unit(SPOT), unit(EYE)));
  for (let step = 0; step < 50; step += 1) place = unit(add(unit(sub(SPOT, place)), unit(sub(EYE, place))));
  return place;
}

/** The brightest pixel (by red: the light is white and the glass clear) and its value. */
function brightest(bytes: Uint8Array): { x: number; y: number; value: number } {
  let best = { x: -1, y: -1, value: -1 };
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const value = bytes[(y * SIZE + x) * 4] ?? 0;
      if (value > best.value) best = { x, y, value };
    }
  }
  return best;
}
const red = (bytes: Uint8Array, x: number, y: number): number => bytes[(Math.floor(y) * SIZE + Math.floor(x)) * 4] ?? -1;

/**
 * Stated tolerances. POSITION: the brightest pixel's centre within 1.5 pixels of where the
 * analytic highlight projects (the lobe's peak in the picture moves off the half-vector point
 * by its falloff and its cosines, by under a pixel here). VALUE: within 3 of 255 of the lobe
 * computed at the place that pixel's centre sees on the true sphere: the drawn sphere is 16,384
 * triangles whose normals are interpolated, and the byte is a rounding.
 */
function expectAnalyticHighlight(bytes: Uint8Array): void {
  const peak = brightest(bytes);
  const [px, py] = pixelOf(highlight());
  expect(Math.hypot(peak.x + 0.5 - px, peak.y + 0.5 - py)).toBeLessThan(1.5);
  const seen = hitOf(peak.x, peak.y);
  expect(seen).toBeDefined();
  if (seen === undefined) return;
  const expected = lobeAt(seen) * 255;
  // Not clipped: the stage is lit so that the peak is well inside a byte.
  expect(expected).toBeLessThan(230);
  expect(expected).toBeGreaterThan(80);
  expect(Math.abs(peak.value - expected)).toBeLessThanOrEqual(3);
}

describe("glass takes the lights' specular (T1983b, §V147)", () => {
  it("a glass sphere under one spot: the highlight stands where the half-vector says, as bright as GGX at the glass's IOR says", async () => {
    // The spot as a row of the Render's light table (it does not cast).
    const table = await render(stage());
    expectAnalyticHighlight(table);
    // The spot as a casting light, a block of the draw with its shadow lookup: the same light.
    const casting = await render(stage({ light: { shadows: true, shadowExtent: 8, shadowSoftness: 0 } }));
    expectAnalyticHighlight(casting);
  }, 240_000);

  it("is the light's: with no light, or the light at 0 or behind the glass, the glass is what it was (black here)", async () => {
    const none = await render(stage({ light: null }));
    // The black stage: the glass with no light is black to the byte.
    expect(brightest(none).value).toBe(0);
    expect(Array.from(await render(stage({ light: { intensity: 0 } })))).toEqual(Array.from(none));
    // Behind the ball, aimed at it: the camera sees no surface that faces this light.
    expect(Array.from(await render(stage({ light: { position: [0, 0, -4], direction: [0, 0, 1] } })))).toEqual(Array.from(none));
  }, 240_000);

  it("takes the light's shadow: an opaque block between the spot and the highlight puts it out", async () => {
    const [px, py] = pixelOf(highlight());
    // The block stands outside the view, so only its shadow can reach the picture.
    const unblocked = await render(stage({ block: true }));
    expect(red(unblocked, px, py)).toBeGreaterThan(80);
    const shadowed = await render(stage({ block: true, light: { shadows: true, shadowExtent: 8, shadowSoftness: 0 } }));
    expect(red(shadowed, px, py)).toBe(0);
    // And the shadow is the block's: the same casting spot without it lights the highlight.
    expect(red(await render(stage({ light: { shadows: true, shadowExtent: 8, shadowSoftness: 0 } })), px, py)).toBe(red(unblocked, px, py));
  }, 240_000);

  it("T1982b: on mesh instances, the glass refracts and reflects as the Surface does", async () => {
    const instanced = await render(stage({ instanced: true }));
    expectAnalyticHighlight(instanced);
    expect(brightest(await render(stage({ instanced: true, light: null }))).value).toBe(0);
  }, 240_000);
});
