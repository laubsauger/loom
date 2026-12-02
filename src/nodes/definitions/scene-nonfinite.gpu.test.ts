import { describe, expect, it } from "vitest";

import type { GraphDocument, GraphNode, ProjectSettings } from "../../domain/types/graph.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";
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
