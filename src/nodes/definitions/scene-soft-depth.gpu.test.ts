import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import type { TextureFormat } from "../../domain/types/node-definition.ts";
import type { Vec3 } from "../../points/lines.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { decodeHalf, TOLERANCE_CROSS_GPU_HDR } from "../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
import { authoredPoints, compileCurveGraph, CURVE_TEST_REGISTRY, curveEdge, curveGraph, curveNode, type ReadPort } from "./curve-test-support.ts";

/**
 * T2001b — SOFT DEPTH, on a real device.
 *
 * The defect (pom-pom Fog Walker): an additive splat that meets the floor or the body is cut
 * along a hard line, where the depth test starts to hide it. Soft Depth multiplies its
 * coverage by saturate((scene depth − own depth) ÷ Soft Depth), so it fades to nothing where
 * it meets what is behind it.
 *
 * THE STAGE (the mirror test's): a black floor in the plane y = 0 (x, z −2..2), an orthographic
 * camera 4 units high on 64 pixels at (0, 4, 4) looking at the origin: 45 degrees down, 16
 * pixels a unit. ONE white unlit splat at the origin, ON the floor, drawn additively as a
 * square card (Soft 0) of half-width 1. The card faces the camera, so all of it is at one view
 * depth, and its point b units up the card lands on row 32 − 16 b; the floor seen behind that
 * point is exactly b deeper along the view (the ray (0, −1, −1)/√2 from (0, b/√2, −b/√2) meets
 * y = 0 after b). So row r, whose centre is b = (31.5 − r) / 16, has coverage
 * min(1, b ÷ Soft Depth), and the half of the card below the floor line (rows 32..47) is
 * behind the floor.
 *
 * With Soft Depth 0.25 (4 rows): rows 31, 30, 29, 28 hold 1/8, 3/8, 5/8, 7/8 of the splat's
 * white, and row 27 up holds all of it. The Render's own `out` is read in half floats, linear,
 * where those eighths are exact; the device's f32 arithmetic lands within an ulp of them, so a
 * pixel is compared at the HDR tolerance `pixel-compare.ts` defines (§V147).
 */

const SIZE = 64;
const SOFT = 0.25;
const FLOOR: Vec3[] = [[-2, 0, -2], [2, 0, -2], [-2, 0, 2], [2, 0, 2]];

interface Stage {
  /** The splat's Geometry parameters, over the defaults (points, additive, Size 1). */
  readonly splat?: Record<string, unknown>;
  readonly render?: Record<string, unknown>;
  /** The floor is a polished metal mirror (Mirror Plane on it and on the Render) instead of black. */
  readonly mirror?: boolean;
}

function stage(options: Stage = {}) {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_floor", FLOOR).node,
    curveNode("topology_floor", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    options.mirror === true
      ? curveNode("material_floor", "materialPbr", { color: [1, 1, 1, 1], metallic: 1, roughness: 0, mirrorPlane: true })
      : curveNode("material_floor", "materialUnlit", { color: [0, 0, 0, 1] }),
    curveNode("geometry_floor", "geometry", { mode: "surface", material: "material_floor" }),
    authoredPoints("kernel_splat", [[0, 0, 0]], [{ name: "tip", type: "vec3f", values: [[0, Math.SQRT2, -Math.SQRT2]] }]).node,
    curveNode("material_splat", "materialUnlit", { color: [1, 1, 1, 1] }),
    curveNode("geometry_splat", "geometry", { mode: "points", material: "material_splat", scale: 1, blend: "additive", ...options.splat }),
    curveNode("camera_shot", "camera", { eye: [0, 4, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 20 }),
    curveNode("render_shot", "render", {
      scenes: "geometry_floor geometry_splat",
      camera: "camera_shot",
      lights: "",
      background: [0, 0, 0, 1],
      ambientIntensity: 0,
      ...(options.mirror === true ? { mirrorPlane: true } : {}),
      ...options.render,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_floor", "out"], ["topology_floor", "points"]),
    curveEdge(["topology_floor", "out"], ["geometry_floor", "points"]),
    curveEdge(["kernel_splat", "out"], ["geometry_splat", "points"]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

const settingsIn = (workingFormat: TextureFormat) => ({
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat,
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
});

const DEPTH_PORT: ReadPort = { nodeId: "render_shot", portId: "depth" };

/** The linear red of every pixel of the Render's own `out` (the splat is white and the floor black, so one channel is the picture). */
type Picture = (x: number, y: number) => number;
async function picture(options: Stage = {}, readDepth = false, workingFormat: TextureFormat = "rgba16float"): Promise<Picture> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: stage(options),
    settings: settingsIn(workingFormat) as never,
    frames: 1,
    capture: [0],
    outputNodeId: "render_shot",
    outputPortId: "out",
    ...(readDepth ? { sinks: [DEPTH_PORT] } : {}),
  });
  const errors = result.diagnostics.filter((entry) => entry.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((entry) => entry.message).join("; "));
  const frame = result.frames[0];
  if (frame === undefined || frame.format !== "rgba16float") throw new Error(`no half-float frame: ${frame?.format ?? "none"}`);
  const halves = new Uint16Array(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength / 2);
  return (x, y) => decodeHalf(halves[(y * frame.width + x) * 4] ?? 0xffff);
}

/** Row r's coverage above the floor line, by the analysis above: its centre is (31.5 − r) / 16 up the card. */
const coverageAt = (row: number, soft: number): number => Math.min(1, Math.max(0, (31.5 - row) / 16 / soft));

/** Every pixel of the card's columns (the edge columns aside) that does not hold what the analysis says. */
function wrongPixels(at: Picture, expected: (row: number) => number, rows: readonly [number, number], within = TOLERANCE_CROSS_GPU_HDR): string[] {
  const wrong: string[] = [];
  for (let y = rows[0]; y <= rows[1]; y += 1) {
    for (let x = 17; x <= 46; x += 1) {
      if (Math.abs(at(x, y) - expected(y)) > within) wrong.push(`${x},${y}: ${at(x, y)} (want ${expected(y)})`);
    }
  }
  return wrong;
}

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
  limits: { maxTextureDimension2D: 8192 },
  timestampQuery: false,
} as never;

/** The plan's pass ids, compiled in a working format (the Depth output's format is the node's). */
const passIds = (options: Stage, ports: ReadonlyArray<ReadPort> = [], workingFormat: TextureFormat = "rgba16float"): string[] =>
  compileGraph({
    graph: stage(options),
    settings: settingsIn(workingFormat) as never,
    registry: CURVE_TEST_REGISTRY,
    capabilities: CAPABILITIES,
    ...(ports.length === 0 ? {} : { sinks: ports.map((port) => ({ ...port, kind: "preview" as const })) }),
  }).passes.map((pass) => pass.id.replace("render_shot#", ""));

describe("T2001b: Soft Depth 0 is the hard cut, unchanged", () => {
  it("THE BUG: at 0 the splat is whole right down to the floor line and gone below it", async () => {
    const at = await picture({ splat: { softDepth: 0 } });
    /* Rows 16..31: the card in front of the floor, all of it. Rows 32..47: behind the floor. */
    expect(wrongPixels(at, () => 1, [16, 31])).toEqual([]);
    expect(wrongPixels(at, () => 0, [32, 54])).toEqual([]);
  }, 120_000);

  it("at 0 the plan and the picture are those of the document without the parameter, to the byte", async () => {
    const plain = compileCurveGraph(stage(), SIZE);
    const zero = compileCurveGraph(stage({ splat: { softDepth: 0 } }), SIZE);
    expect(JSON.stringify(zero.passes)).toBe(JSON.stringify(plain.passes));
    const before = await picture();
    const after = await picture({ splat: { softDepth: 0 } });
    const differ: string[] = [];
    for (let y = 0; y < SIZE; y += 1) for (let x = 0; x < SIZE; x += 1) if (!Object.is(after(x, y), before(x, y))) differ.push(`${x},${y}`);
    expect(differ).toEqual([]);
  }, 120_000);

  it("an opaque splat takes none: it is the scene, and the parameter is inactive on it", () => {
    const plain = compileCurveGraph(stage({ splat: { blend: "opaque" } }), SIZE);
    const asked = compileCurveGraph(stage({ splat: { blend: "opaque", softDepth: SOFT } }), SIZE);
    expect(JSON.stringify(asked.passes)).toBe(JSON.stringify(plain.passes));
  });
});

describe("T2001b: Soft Depth fades the splat to nothing where it meets the floor", () => {
  it.each([["none"], ["msaa"], ["ssaa"]])(
    "Antialias %s: coverage is (scene depth − own depth) ÷ Soft Depth, 0 at the floor line, whole 0.25 above it",
    async (antialias) => {
      const at = await picture({ splat: { softDepth: SOFT }, render: { antialias } });
      /* The ramp, the whole card above it, and nothing below the floor line. Under SSAA each
         sample reads the depth map at its own pixel, and the card is at one depth, so every
         sample of a pixel holds the pixel's value: every Antialias reads the same numbers. */
      expect(wrongPixels(at, (row) => coverageAt(row, SOFT), [27, 31])).toEqual([]);
      expect(wrongPixels(at, () => 1, [17, 26])).toEqual([]);
      expect(wrongPixels(at, () => 0, [32, 54])).toEqual([]);
      /* And the claim in words: the row on the floor line keeps an eighth of the light, not all. */
      expect(Math.abs(at(32, 31) - 0.125)).toBeLessThanOrEqual(TOLERANCE_CROSS_GPU_HDR);
    },
    120_000,
  );

  it("a beam fades the same way: Soft Depth is the generator's, not the billboard's", async () => {
    /* A beam from the origin to (0, √2, −√2) runs straight up the card's own up axis for 2
       units, Size 1 its half-width across it: rows 0..31, at one view depth, and the floor seen
       behind its point b up the axis is again b deeper. */
    const at = await picture({ splat: { mode: "beam", endpoint: "tip", taper: 1, softDepth: SOFT } });
    expect(wrongPixels(at, (row) => coverageAt(row, SOFT), [27, 31])).toEqual([]);
    expect(wrongPixels(at, () => 1, [2, 26])).toEqual([]);
    expect(wrongPixels(at, () => 0, [32, 54])).toEqual([]);
  }, 120_000);
});

describe("T2001b: the scene depth is the Render's own, swept once", () => {
  it("with the Depth output on (and held in floats), the fade reads it: no sweep of its own", () => {
    const own = passIds({ splat: { softDepth: SOFT } });
    expect(own.filter((id) => id.includes(":softDepth:"))).toEqual(["render_shot:softDepth:clear", "render_shot:softDepth:0"]);
    const reused = passIds({ splat: { softDepth: SOFT }, render: { depthOutput: true } }, [DEPTH_PORT]);
    expect(reused.filter((id) => id.includes(":softDepth:"))).toEqual([]);
    expect(reused.length).toBe(passIds({ render: { depthOutput: true } }, [DEPTH_PORT]).length);
  });

  it("read from a half-float Depth output, the fade is the swept one to within the half float's step", async () => {
    /* The Depth output stores view distance ÷ far (20) in a half float: at the floor here, about
       5.66 ÷ 20 = 0.28, where a half float's step is 2^-12, and a conversion to a half float may
       land on either neighbour (measured here: toward zero): a depth error under 20 × 2^-12 =
       4.9 mm, which is under 4.9 mm ÷ 0.25 of coverage. Plus the pixel tolerance of a half-float
       picture. */
    const swept = await picture({ splat: { softDepth: SOFT } });
    const read = await picture({ splat: { softDepth: SOFT }, render: { depthOutput: true } }, true);
    const bound = (20 * 2 ** -12) / SOFT + TOLERANCE_CROSS_GPU_HDR;
    expect(wrongPixels(read, (row) => swept(32, row), [16, 54], bound)).toEqual([]);
    expect(wrongPixels(read, (row) => coverageAt(row, SOFT), [27, 31], bound)).toEqual([]);
  }, 120_000);

  it("an eight-bit Depth output is too coarse to fade by (a 255th of the far plane): it sweeps its own", () => {
    const ids = passIds({ splat: { softDepth: SOFT }, render: { depthOutput: true } }, [DEPTH_PORT], "rgba8unorm");
    expect(ids.filter((id) => id.includes(":softDepth:"))).toEqual(["render_shot:softDepth:clear", "render_shot:softDepth:0"]);
  });

  it("an additive geometry with In Depth Output is not what a soft splat fades against: it sweeps its own", () => {
    const ids = passIds({ splat: { softDepth: SOFT, inDepthOutput: true }, render: { depthOutput: true } }, [DEPTH_PORT]);
    expect(ids.filter((id) => id.includes(":softDepth:"))).toEqual(["render_shot:softDepth:clear", "render_shot:softDepth:0"]);
  });
});

describe("T2001b: the mirror picture fades at the plane", () => {
  /* The floor is a polished metal mirror: it shows the mirror picture and nothing else. The card's
     upper half is seen directly in rows 16..31 (over the floor reflecting the black backdrop); its
     image is the reflection of that half, rows 32..47, row 32 + k the mirror of row 31 − k. The
     mirror picture has no depth of its own and is clipped at the plane, so the splat there fades
     to the plane along the mirrored view: the same distance, so the image fades as the splat. */
  it("Soft Depth: the splat and its image both fade to nothing at the floor line, symmetric about it", async () => {
    const at = await picture({ mirror: true, splat: { softDepth: SOFT } });
    expect(wrongPixels(at, (row) => coverageAt(row, SOFT), [27, 31])).toEqual([]);
    expect(wrongPixels(at, (row) => coverageAt(63 - row, SOFT), [32, 36])).toEqual([]);
    expect(wrongPixels(at, () => 1, [37, 46])).toEqual([]);
  }, 120_000);

  it("at 0 the image is cut at the plane as the splat is: whole on both sides of the floor line", async () => {
    const at = await picture({ mirror: true, splat: { softDepth: 0 } });
    expect(wrongPixels(at, () => 1, [26, 37])).toEqual([]);
  }, 120_000);
});
