import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { createDomainBus } from "../../domain/commands/index.ts";
import { loadProject, serializeProjectDocument } from "../../domain/project/index.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { document } from "../../examples/documents/builders.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, CURVE_TEST_REGISTRY } from "./curve-test-support.ts";
import { renderNode } from "./scene.ts";

/**
 * T1940b — THE RENDER'S SHADING, on a real device.
 *
 * Loom: a matte surface of albedo A under a light that delivers E at it returns A × E × N·L.
 * Physical: A × E × N·L ÷ π, as Blender, Unreal and glTF have it, while the GGX lobe stays
 * D × V × F × N·L × E in both. Every number here is that arithmetic on the CPU, against a
 * pixel. The working format is rgba16float and the Output encodes for the display, so a pixel
 * is read back through the sRGB curve to the linear number the shader wrote (a half float,
 * about one part in two thousand). Nothing is lit past 1.
 *
 * The card: z = 0, facing the camera, two units square. The camera is orthographic, 2.4 units
 * high on 64 pixels, so a pixel's centre is a known world x and y; the shader's view vector
 * runs from the fragment to the camera's EYE.
 */

const SIZE = 64;
const HEIGHT = 2.4;
type Vec3 = readonly [number, number, number];
const worldX = (column: number): number => ((column + 0.5) / SIZE) * HEIGHT - HEIGHT / 2;
const worldY = (row: number): number => HEIGHT / 2 - ((row + 0.5) / SIZE) * HEIGHT;
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
/** Within a half float's step and the device's own rounding of the terms. */
const near = (measured: number, reference: number): boolean => Math.abs(measured - reference) <= 1.5e-3 + 4e-3 * Math.abs(reference);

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
  readonly red: (column: number, row: number) => number;
  readonly bytes: Buffer;
}
/** Render the graph on Dawn and hand back its linear red channel and its bytes. Required, never skipped. */
async function shoot(graph: GraphDocument): Promise<Shot> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const plan = compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities });
  const said = plan.diagnostics.filter((entry) => entry.severity !== "info").map((entry) => `${entry.code}: ${entry.message}`);
  if (said.length > 0) throw new Error(`the graph compiled with: ${said.join(" | ")}`);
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
    const image = await backend.readOutput(plan.outputs.find((output) => output.nodeId === "output_probe")?.resourceId ?? "");
    const view = new DataView(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
    return { red: (x, y) => toLinear(halfFloat(view.getUint16(y * image.rowStride + x * 8, true))), bytes: Buffer.from(image.bytes) };
  } finally {
    backend.dispose();
  }
}

type Shading = "loom" | "physical";
const AT_ITS_VERSION = { definitionVersion: renderNode.version };

/** The card under one light, in the default material (Lambert, albedo 0.8) or the one given. */
function card(options: { readonly light: Record<string, unknown>; readonly material?: Record<string, unknown>; readonly eye?: Vec3; readonly shading?: Shading; readonly render?: GraphNode }): GraphDocument {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_card", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node,
    curveNode("topology_card", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    ...(options.material === undefined ? [] : [curveNode("material_card", "materialPbr", options.material)]),
    curveNode("geometry_card", "geometry", { mode: "surface", ...(options.material === undefined ? {} : { material: "material_card" }) }),
    curveNode("camera_shot", "camera", { eye: [...(options.eye ?? [0, 0, 4])], lookAt: [0, 0, 0], ortho: true, orthoHeight: HEIGHT, near: 0.1, far: 100 }),
    curveNode("light_key", "light", { color: [1, 1, 1, 1], ...options.light }),
    options.render ?? {
      ...curveNode("render_shot", "render", {
        ...(options.shading === undefined ? {} : { shading: options.shading }),
        scenes: "geometry_card",
        camera: "camera_shot",
        lights: "light_key",
        background: [0, 0, 0, 1],
        ambientIntensity: 0,
      }),
      ...AT_ITS_VERSION,
    },
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_card", "out"], ["topology_card", "points"]),
    curveEdge(["topology_card", "out"], ["geometry_card", "points"]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

/** A point light, inverse square: at a place on the card it delivers I ÷ d², from the direction of the lamp. */
const LAMP: Vec3 = [0.3, -0.2, 1.5];
const LAMP_INTENSITY = 1.2;
const POINT = { kind: "point", position: [...LAMP], intensity: LAMP_INTENSITY, falloff: "inverseSquare" };
const ALBEDO = 0.8;
/** The Lambert term at a pixel, Loom's: albedo × E × N·L, the card's normal +z. */
function lambertAt(column: number, row: number): number {
  const toLamp: Vec3 = [LAMP[0] - worldX(column), LAMP[1] - worldY(row), LAMP[2]];
  const distance = Math.hypot(...toLamp);
  return ALBEDO * (LAMP_INTENSITY / (distance * distance)) * (toLamp[2] / distance);
}
const SAMPLES: ReadonlyArray<readonly [number, number]> = Array.from({ length: 9 }, (_, r) => Array.from({ length: 9 }, (_, c) => [6 + c * 6.5, 6 + r * 6.5] as const)).flat().map(([c, r]) => [Math.round(c), Math.round(r)] as const);

describe("T1940b: a Lambert plane under a point light", () => {
  it("Physical returns albedo × E ÷ π at every pixel, and Loom albedo × E, as it always did", async () => {
    const loom = await shoot(card({ light: POINT, shading: "loom" }));
    const physical = await shoot(card({ light: POINT, shading: "physical" }));
    for (const [column, row] of SAMPLES) {
      const reference = lambertAt(column, row);
      expect([column, row, loom.red(column, row), reference, near(loom.red(column, row), reference)]).toEqual([column, row, loom.red(column, row), reference, true]);
      const divided = reference / Math.PI;
      expect([column, row, physical.red(column, row), divided, near(physical.red(column, row), divided)]).toEqual([column, row, physical.red(column, row), divided, true]);
    }
    /* The centre, by number: the lamp a metre and a half off delivers about half its intensity there. */
    expect(lambertAt(32, 32)).toBeGreaterThan(0.35);
  });
});

describe("T1940b: a GGX highlight against its diffuse", () => {
  /* A PBR card, metallic 0, under a sun along `toLight`, seen from an eye two units off: the
     view turns across the card, so the highlight is a lobe. Black, the card is GGX alone; with
     a colour, GGX plus the diffuse half (1 − F) of that colour. */
  const toLight = unit([0.3, 0.1, 1]);
  const SUN = { kind: "directional", direction: [-toLight[0], -toLight[1], -toLight[2]], intensity: 0.8 };
  const EYE: Vec3 = [0, 0, 2];
  const ROUGHNESS = 0.4;
  const COLOR = 0.6;
  /** The shader's GGX/Smith/Schlick at a pixel, per unit of the light: D × V × F × N·L, and F. */
  function ggxAt(column: number, row: number): { readonly lobe: number; readonly fresnel: number; readonly noL: number } {
    const normal: Vec3 = [0, 0, 1];
    const view = unit([EYE[0] - worldX(column), EYE[1] - worldY(row), EYE[2]]);
    const half = unit([toLight[0] + view[0], toLight[1] + view[1], toLight[2] + view[2]]);
    const noV = Math.max(Math.abs(dot(normal, view)), 1e-4);
    const noL = Math.max(Math.abs(dot(normal, toLight)), 1e-4);
    const noH = Math.abs(dot(normal, half));
    const voH = Math.abs(dot(view, half));
    const alpha = Math.max(ROUGHNESS * ROUGHNESS, 1e-3);
    const alpha2 = alpha * alpha;
    const denom = noH * noH * (alpha2 - 1) + 1;
    const distribution = alpha2 / (Math.PI * denom * denom);
    const lambdaV = noL * Math.sqrt(noV * noV * (1 - alpha2) + alpha2);
    const lambdaL = noV * Math.sqrt(noL * noL * (1 - alpha2) + alpha2);
    const visibility = 0.5 / Math.max(lambdaV + lambdaL, 1e-5);
    const fresnel = 0.04 + 0.96 * (1 - voH) ** 5;
    return { lobe: distribution * visibility * fresnel * noL, fresnel, noL };
  }
  const material = (color: number) => ({ color: [color, color, color, 1], roughness: ROUGHNESS, metallic: 0 });

  it.each(["loom", "physical"] as const)("%s: the highlight is the GGX lobe in both, and the diffuse under it carries 1/π in Physical only", async (shading: Shading) => {
    const black = await shoot(card({ light: SUN, material: material(0), eye: EYE, shading }));
    const coloured = await shoot(card({ light: SUN, material: material(COLOR), eye: EYE, shading }));
    const albedo = toLinear(COLOR);
    const share = shading === "physical" ? 1 / Math.PI : 1;
    let peak: readonly [number, number] = [0, 0];
    for (const [column, row] of SAMPLES) {
      const { lobe, fresnel, noL } = ggxAt(column, row);
      const highlight = 0.8 * lobe;
      const diffuse = 0.8 * albedo * noL * (1 - fresnel) * share;
      expect([column, row, black.red(column, row), highlight, near(black.red(column, row), highlight)]).toEqual([column, row, black.red(column, row), highlight, true]);
      const both = highlight + diffuse;
      expect([column, row, coloured.red(column, row), both, near(coloured.red(column, row), both)]).toEqual([column, row, coloured.red(column, row), both, true]);
      if (lobe > ggxAt(peak[0], peak[1]).lobe) peak = [column, row];
    }
    /* At the brightest sample, the highlight against the diffuse under it, measured, is the
       analytic ratio D·V·F ÷ (A (1 − F)) for Loom and π times it for Physical. */
    const [column, row] = peak;
    const { lobe, fresnel, noL } = ggxAt(column, row);
    const measured = black.red(column, row) / (coloured.red(column, row) - black.red(column, row));
    const analytic = lobe / (albedo * noL * (1 - fresnel) * share);
    expect(analytic).toBeGreaterThan(shading === "physical" ? 1 : 0.3);
    expect(Math.abs(measured / analytic - 1)).toBeLessThan(0.02);
  });

  it("the GGX lobe alone is the same bytes in both: Physical moves the diffuse, not the highlight", async () => {
    const loom = await shoot(card({ light: SUN, material: material(0), eye: EYE, shading: "loom" }));
    const physical = await shoot(card({ light: SUN, material: material(0), eye: EYE, shading: "physical" }));
    expect(physical.bytes.equals(loom.bytes)).toBe(true);
  });
});

describe("T1940b: what a document says decides the shading, and an old one says Loom", () => {
  const context = { actor: { kind: "human", id: "operator" }, projectId: "p", capabilities: [] } as never;

  it("a document saved before Shading existed opens as Loom and renders the bytes it rendered", async () => {
    const before = card({ light: POINT });
    /* As a version-1 file stores it: no Shading, at the version it had. */
    const old = { ...before, nodes: { ...before.nodes, render_shot: { ...(before.nodes["render_shot"] as GraphNode), definitionVersion: 1 } } } as GraphDocument;
    const text = serializeProjectDocument(document("t1940b-old", "Old Render", settings, old));
    const loaded = loadProject(text, { nodes: CURVE_TEST_REGISTRY });
    if (!loaded.ok) throw new Error("the old document did not load");
    const render = loaded.document.graph.nodes["render_shot"] as GraphNode;
    expect([render.definitionVersion, render.parameters["shading"]]).toEqual([renderNode.version, "loom"]);
    const opened = await shoot(loaded.document.graph);
    const loom = await shoot(card({ light: POINT, shading: "loom" }));
    const physical = await shoot(card({ light: POINT, shading: "physical" }));
    expect(opened.bytes.equals(loom.bytes)).toBe(true);
    expect(opened.bytes.equals(physical.bytes)).toBe(false);
  });

  it("a Render made on the bus is born Physical and stores it", async () => {
    const whole = card({ light: POINT });
    /* The card, its light and its Output, with no Render yet. */
    const nodes = Object.fromEntries(Object.entries(whole.nodes).filter(([id]) => id !== "render_shot"));
    const edges = Object.fromEntries(Object.entries(whole.edges).filter(([, edge]) => edge.source.nodeId !== "render_shot"));
    const { bus, store } = createDomainBus({ registry: CURVE_TEST_REGISTRY, initialGraph: { ...whole, nodes, edges } as GraphDocument, initialSettings: settings });
    const made = (await bus.execute(
      "graph.applyPatch",
      {
        baseRevision: store.view.getRevision(),
        operations: [
          { op: "addNode", ref: "$shot", type: "render", position: { x: 0, y: 0 }, label: "render_shot", parameters: { scenes: "geometry_card", camera: "camera_shot", lights: "light_key", background: [0, 0, 0, 1], ambientIntensity: 0 } },
          { op: "connect", source: { nodeId: "$shot", portId: "out" }, target: { nodeId: "output_probe", portId: "input" } },
        ],
      } as never,
      context,
    )) as { status: string };
    expect(made.status).toBe("applied");
    const graph = store.view.getGraph();
    const render = Object.values(graph.nodes).find((node) => node.type === "render") as GraphNode;
    expect([render.definitionVersion, render.parameters["shading"]]).toEqual([renderNode.version, "physical"]);
    const born = await shoot(graph);
    const physical = await shoot(card({ light: POINT, shading: "physical" }));
    expect(born.bytes.equals(physical.bytes)).toBe(true);
  });
});
