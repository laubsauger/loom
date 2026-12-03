import { describe, expect, it } from "vitest";

import type { GraphDocument, GraphNode, ProjectSettings } from "../../domain/types/graph.ts";
import type { AccumulatedSum } from "../../runtime/backend/backend-types.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
import { linearDecodeFor } from "../../tooling/offline-render.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode } from "./curve-test-support.ts";

/**
 * B312 — ONE BAD FRAGMENT AND THE REST OF THE FRAME, on Dawn (found building pom-pom Silk:
 * a cloth sheet under Transmission, the cyc and the mirror floor in bands).
 *
 * The stage is the Silk's in small: a grid sheet hanging from a pin over a floor that is a
 * Mirror Plane, a wall behind, a key light in front and one behind the sheet, both casting.
 * Every frame is the Render's own output in the working format (rgba16float), so a value that
 * is not a number is seen as one, and compared to the byte.
 *
 *  - A grid whose rows lie on one point (the cloth still in its seam) has a zero central
 *    difference there. It must shade a defined normal and put nothing else in the picture:
 *    the frame is the frame of the same sheet without those rows.
 *  - One non-finite fragment of one draw must stay that fragment. The mirror floor reads the
 *    mirror picture through a blur pyramid (`GLASS_DOWN_WGSL`), and one NaN texel in it reached
 *    every coarser level and so every floor pixel that reads them.
 */

const SIZE = 128;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

type Vec3 = readonly [number, number, number];
const FLOOR_Y = -0.6;
const PIN: Vec3 = [0, 1.4, 0];

/** A sheet four points across: `pinned` rows on the pin, then three rows spread down to y = −0.1. */
function sheetPoints(pinned: number): Vec3[] {
  const points: Vec3[] = [];
  for (let row = 0; row < pinned; row += 1) for (let column = 0; column < 4; column += 1) points.push(PIN);
  for (const y of [0.9, 0.4, -0.1]) for (const x of [-0.9, -0.3, 0.3, 0.9]) points.push([x, y, 0]);
  return points;
}

interface Stage {
  readonly pinned: number;
  readonly material: { readonly type: string; readonly parameters: Record<string, unknown> };
}

function stage(options: Stage): GraphDocument {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_floor", [[-3, FLOOR_Y, -3], [3, FLOOR_Y, -3], [-3, FLOOR_Y, 3], [3, FLOOR_Y, 3]]).node,
    curveNode("topology_floor", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    /* Rough enough that every floor pixel reads the mirror's blurred levels, never its sharp picture. */
    curveNode("material_floor", "materialPbr", { color: [0.8, 0.8, 0.8, 1], roughness: 0.9, metallic: 0, mirrorPlane: true, mirrorPlaneReflection: 2 }),
    curveNode("geometry_floor", "geometry", { mode: "surface", material: "material_floor" }),
    authoredPoints("kernel_wall", [[-3, FLOOR_Y, -2], [3, FLOOR_Y, -2], [-3, 3, -2], [3, 3, -2]]).node,
    curveNode("topology_wall", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("material_wall", "materialPbr", { color: [0.8, 0.8, 0.8, 1], roughness: 0.7, metallic: 0 }),
    curveNode("geometry_wall", "geometry", { mode: "surface", material: "material_wall" }),
    authoredPoints("kernel_sheet", sheetPoints(options.pinned)).node,
    curveNode("topology_sheet", "pointTopology", { connectivity: "grid", cols: 4, rows: options.pinned + 3 }),
    curveNode("material_sheet", options.material.type, options.material.parameters),
    curveNode("geometry_sheet", "geometry", { mode: "surface", material: "material_sheet" }),
    curveNode("camera_shot", "camera", { eye: [0, 0.8, 5], lookAt: [0, 0.3, 0], fov: 50, near: 0.1, far: 100 }),
    curveNode("light_key", "light", { kind: "directional", color: [1, 1, 1, 1], direction: [-0.3, -0.6, -0.7], intensity: 1, shadows: true, shadowExtent: 4 }),
    curveNode("light_back", "light", { kind: "directional", color: [1, 0.9, 0.8, 1], direction: [0.2, -0.3, 1], intensity: 1, shadows: true, shadowExtent: 4 }),
    curveNode("render_shot", "render", {
      scenes: "geometry_floor, geometry_wall, geometry_sheet",
      camera: "camera_shot",
      lights: "light_key, light_back",
      background: [0, 0, 0, 1],
      ambientIntensity: 0.1,
      mirrorPlane: true,
      mirrorPoint: [0, FLOOR_Y, 0],
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_floor", "out"], ["topology_floor", "points"]),
    curveEdge(["topology_floor", "out"], ["geometry_floor", "points"]),
    curveEdge(["kernel_wall", "out"], ["topology_wall", "points"]),
    curveEdge(["topology_wall", "out"], ["geometry_wall", "points"]),
    curveEdge(["kernel_sheet", "out"], ["topology_sheet", "points"]),
    curveEdge(["topology_sheet", "out"], ["geometry_sheet", "points"]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

interface Shot {
  readonly bytes: Uint8Array;
  /** Channels whose half float has every exponent bit set: Inf or NaN. */
  readonly nonFinite: number;
}

/** The Render's own picture, rgba16float. Required on Dawn, never skipped. */
async function shoot(graph: GraphDocument): Promise<Shot> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({ host: nodeGpuHost(), graph, settings: SETTINGS, frames: 2, outputNodeId: "render_shot", outputPortId: "out" });
  expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  expect(frame.format).toBe("rgba16float");
  const halves = new Uint16Array(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength / 2);
  let nonFinite = 0;
  for (const half of halves) if ((half & 0x7c00) === 0x7c00) nonFinite += 1;
  return { bytes: frame.bytes, nonFinite };
}

const same = (a: Shot, b: Shot): boolean => Buffer.from(a.bytes).equals(Buffer.from(b.bytes));

describe("B312: a grid sheet's coincident rows and one bad fragment, under a mirror floor", () => {
  it("rows lying on the pin shade a finite normal and add nothing: the frame is the frame without them, under Transmission", async () => {
    /* The Silk's lobes on a Material · WGSL that keeps the stock surface. */
    const silk = {
      type: "materialWgsl",
      parameters: {
        model: "pbr",
        color: [0.8, 0.3, 0.4, 1],
        roughness: 0.5,
        sheenLobe: true,
        fibreLobe: true,
        fibreLobeTangent: "v",
        transmissionLobe: true,
        transmissionLobeAmount: 0.45,
        source: "fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  return surfaceDefaults(s);\n}",
      },
    };
    const seam = await shoot(stage({ pinned: 3, material: silk }));
    const paidOut = await shoot(stage({ pinned: 1, material: silk }));
    expect([seam.nonFinite, paidOut.nonFinite]).toEqual([0, 0]);
    expect(same(seam, paidOut)).toBe(true);
  }, 60_000);

  it("a NaN fragment in the mirror picture stays that fragment: the floor is the floor of a black one, to the byte", async () => {
    /* Unlit, so a black fragment is exactly 0, what the guard reads a non-finite one as. The
       material is bad only in the mirror's draw (its eye is the mirrored one, below the floor),
       so the camera's own picture of the sheet is the same in every shot. */
    const region = (fill: "nan" | "black" | "none") => ({
      type: "materialWgsl",
      parameters: {
        model: "unlit",
        color: [0.8, 0.3, 0.4, 1],
        source: `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  let zero = s.uv.x * 0.0;
  let nan = zero / zero;
  if (${fill === "none" ? "false" : `s.eye.y < ${FLOOR_Y.toFixed(1)} && s.uv.y < 0.7`}) {
    o.albedo = ${fill === "nan" ? "vec4f(nan, nan, nan, 1.0)" : "vec4f(0.0, 0.0, 0.0, 1.0)"};
  }
  return o;
}`,
      },
    });
    const clean = await shoot(stage({ pinned: 3, material: region("none") }));
    const black = await shoot(stage({ pinned: 3, material: region("black") }));
    const bad = await shoot(stage({ pinned: 3, material: region("nan") }));
    // Not vacuous: the region is in the mirror, and the floor shows it.
    expect(same(clean, black)).toBe(false);
    // The bad fragments are read as nothing; every other pixel is the black shot's.
    expect(bad.nonFinite).toBe(0);
    expect(same(bad, black)).toBe(true);
  }, 60_000);
});

/**
 * B328 — A SHEEN FACING ITS LIGHT PUT A NaN IN THE PICTURE (found 2026-12-03 in the pom-pom music
 * video: half-transparent dark squares on the Marshmallow, `pnpm render --spp 4` with the Render's
 * Antialias at SSAA).
 *
 * The sheen's visibility (Estevez and Kulla's Λ) reads its fitted exponent at 1 − cos for a cosine
 * of a half or more, through pow(x, c). N·L and N·V are dots of two unit vectors, and where the two
 * nearly agree the device's dot lands an ulp past 1: 1 − cos is −1e−7, and pow of a negative base
 * is NaN. One such sample of the 2x surface made its pixel NaN through the resolve; the show's own
 * haze, depth of field and bloom spread it into a square and its grade clamped the square black,
 * in one sub-frame of four. The place is sub-pixel (where the shell faces a lamp), so four SHADED
 * samples a pixel and four sub-frames a frame found it in about half the frames; one sub-frame a
 * frame found it less often (a whole black square, 2 frames of 10 in the show), and MSAA's one shade
 * a pixel left no NaN in its resolve (the card's picture was still wrong there). The guard is
 * `max(1 − cos, 0)`: the value at a cosine of 1, and the same bits as before for every cosine at
 * or below it.
 *
 * The card makes that place wide: its Material · WGSL turns every sample's normal to within 1e-5
 * of the light's way, each a little differently, so the device's dot of the two lands on 1 or an
 * ulp either side all over the card (a witness draws where it passes 1). Summed on the GPU as
 * `pnpm render --spp` sums sub-frames, a BLACK sheen must then draw exactly the material without a
 * sheen (it takes nothing from what is under it and adds nothing), and a coloured one must be
 * finite and drawn.
 */
describe("B328: a sheen facing its light, summed over sub-frames", () => {
  const CARD = 64;
  /** The light's way back, a unit vector (0.36² + 0.48² + 0.8² = 1) on no axis. */
  const TOWARD = "vec3f(0.36, 0.48, 0.8)";
  const cardSettings: ProjectSettings = { ...SETTINGS, outputResolution: { width: CARD, height: CARD } };
  const normalNearTheLight = `  o.normal = ${TOWARD} + vec3f(s.world.xy, 0.0) * 1e-5;\n`;

  function card(material: Record<string, unknown>, antialias: "msaa" | "ssaa"): GraphDocument {
    const nodes: GraphNode[] = [
      authoredPoints("kernel_card", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node,
      curveNode("topology_card", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
      curveNode("material_card", "materialWgsl", material),
      curveNode("geometry_card", "geometry", { mode: "surface", material: "material_card" }),
      curveNode("camera_card", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 2.4, near: 0.1, far: 100 }),
      curveNode("light_head", "light", { kind: "directional", color: [1, 1, 1, 1], direction: [-0.36, -0.48, -0.8], intensity: 1 }),
      curveNode("render_card", "render", { scenes: "geometry_card", camera: "camera_card", lights: "light_head", background: [0, 0, 0, 1], ambientIntensity: 0, antialias }),
      curveNode("output_probe", "output"),
    ];
    return curveGraph(nodes, [
      curveEdge(["kernel_card", "out"], ["topology_card", "points"]),
      curveEdge(["topology_card", "out"], ["geometry_card", "points"]),
      curveEdge(["render_card", "out"], ["output_probe", "input"]),
    ]);
  }
  /** The Marshmallow's skin in small: a matte PBR, its sheen as the node's rows say. */
  const skin = (sheen: "off" | "black" | "coloured") => ({
    model: "pbr",
    color: [0.6, 0.5, 0.55, 1],
    roughness: 0.85,
    metallic: 0,
    ...(sheen === "off" ? {} : { sheenLobe: true, sheenLobeColor: sheen === "black" ? [0, 0, 0, 1] : [0.55, 0.52, 0.55, 1], sheenLobeRoughness: 0.7 }),
    source: `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  var o = surfaceDefaults(s);\n${normalNearTheLight}  return o;\n}`,
  });

  /** `subFrames` frames of the Render's own output, summed `every` at a time on the GPU (the `--spp` path). */
  async function summed(graph: GraphDocument, every: number, subFrames: number): Promise<AccumulatedSum[]> {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
    const sums: AccumulatedSum[] = [];
    const result = await renderHeadless({
      host: nodeGpuHost(),
      graph,
      settings: cardSettings,
      frames: subFrames,
      capture: Array.from({ length: subFrames }, (_, index) => index),
      fps: 30 * every,
      subframes: every,
      outputNodeId: "render_card",
      outputPortId: "out",
      accumulate: { every, decode: (output) => linearDecodeFor(output.format, output.space), onSum: (sum) => void sums.push(sum) },
    });
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    // Every group was summed on the device: none fell back to a readback a sub-frame.
    expect(sums.map((sum) => sum.count)).toEqual(Array.from({ length: subFrames / every }, () => every));
    return sums;
  }
  const nonFinite = (sums: readonly AccumulatedSum[]): number => sums.reduce((total, entry) => total + entry.sum.filter((value) => !Number.isFinite(value)).length, 0);
  const bytesOf = (sums: readonly AccumulatedSum[]): Buffer => Buffer.concat(sums.map((entry) => Buffer.from(entry.sum.buffer, entry.sum.byteOffset, entry.sum.byteLength)));
  /** Red at the card's centre, as summed. */
  const centre = (sums: readonly AccumulatedSum[]): number => sums[0]!.sum[((CARD / 2) * CARD + CARD / 2) * 4]!;

  for (const { antialias, every, name } of [
    { antialias: "ssaa", every: 4, name: "SSAA, four sub-frames a frame (the show's render)" },
    { antialias: "msaa", every: 4, name: "MSAA, four sub-frames a frame" },
    { antialias: "ssaa", every: 1, name: "SSAA, one sub-frame a frame" },
  ] as const) {
    it(`${name}: a black sheen draws exactly the material without one, a coloured one is finite and drawn`, async () => {
      /* The witness: the device's own dot of the card's normal and the light's way passes 1 on the card. */
      const witness = await summed(
        card({ model: "unlit", source: `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  var o = surfaceDefaults(s);\n${normalNearTheLight}  let past = dot(o.normal / length(o.normal), normalize(${TOWARD})) > 1.0;\n  o.albedo = select(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(1.0), past);\n  return o;\n}` }, antialias),
        every,
        every,
      );
      expect(witness[0]!.sum.filter((value, index) => index % 4 === 0 && value > 0).length).toBeGreaterThan(0);

      const subFrames = every * 4;
      const off = await summed(card(skin("off"), antialias), every, subFrames);
      const black = await summed(card(skin("black"), antialias), every, subFrames);
      const coloured = await summed(card(skin("coloured"), antialias), every, subFrames);
      expect([nonFinite(off), nonFinite(black), nonFinite(coloured)]).toEqual([0, 0, 0]);
      expect(bytesOf(black).equals(bytesOf(off))).toBe(true);
      // Not vacuous: the card is lit, and the coloured sheen changes it.
      expect(centre(off)).toBeGreaterThan(0);
      expect(centre(coloured)).not.toBe(centre(off));
    }, 120_000);
  }
});
