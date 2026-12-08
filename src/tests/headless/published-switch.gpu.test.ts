import { Buffer } from "node:buffer";

import { beforeAll, describe, expect, it } from "vitest";

import { componentNodeType, createComponentSystem, SWITCH_TARGET_KEY } from "../../domain/components/index.ts";
import type { GraphComponentDefinition } from "../../domain/types/components.ts";
import type { GraphDocument, GraphNode, ProjectSettings } from "../../domain/types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { toRgba8 } from "../../runtime/export/image.ts";
import { BYTES_PER_PIXEL } from "../../runtime/export/pixel-format.ts";
import { renderHeadless } from "./render-harness.ts";

/**
 * T2040b (§V1050) — A PUBLISHED SWITCH, IN THE PICTURE.
 *
 * The show shape it was built for: ONE component per performer, an instance of it per
 * person on stage, and each instance wearing a different look. A look is "these geometries
 * on, the rest off", and a stage Render names every geometry of every instance all the
 * time. Before, on and off could only be written on a root node, so each performer was a
 * hand copy of every node.
 *
 * Here a look holds two bars, one in the middle of the frame and one on the right, each on
 * a published switch. Two instances of it stand in one document. What must hold:
 *  - each instance draws the bars ITS page switches on, and only those;
 *  - an instance with every switch off renders byte for byte what a bypassed instance
 *    renders, in the same number of passes (a switched-off look costs nothing);
 *  - two switches on one geometry AND (a look shows it, a mode of that look holds it);
 *  - a node that is off by a switch says nothing at compile: it is how the definition is
 *    written, not a mistake.
 * The flattening's own cells are in `src/domain/components/published-switch.test.ts`.
 */

let dawnError: string | undefined;
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
}, 60_000);

const SIZE = 64;
const settings: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 1,
  previewLongEdge: SIZE,
  previewFps: 30,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const node = (id: string, type: string, label: string, parameters: Record<string, unknown>, ui?: GraphNode["ui"]): GraphNode =>
  ({ id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, ...(ui === undefined ? {} : { ui }) }) as never;

const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "tip", type: "vec3f", default: [0, 0, 0] },
]);
/** One vertical bar at `x`. */
const bar = (id: string, label: string, x: string): GraphNode =>
  node(id, "pointKernel", label, {
    capacity: 1, seed: 7, group: "", attributes: ATTRIBUTES, value1: 0, value2: 0, value3: 0, value4: 0,
    kernel: `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(${x}, -0.8, 0.0);
  q.tip = vec3f(${x}, 0.8, 0.0);
  return q;
}`,
  });
const beam = (id: string, label: string, material: string): GraphNode =>
  node(id, "geometry", label, { mode: "beam", endpoint: "tip", scale: 0.3, taper: 1, soft: 0, blend: "opaque", material, tint: [1, 1, 1, 1] });
const white = (id: string, label: string): GraphNode => node(id, "materialUnlit", label, { color: [1, 1, 1, 1] });
const points = (id: string, from: string, to: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: "points" } });
const flag = (label: string, fallback: boolean) => ({ type: "boolean" as const, label, default: fallback });

/** A look: a bar in the middle and a bar on the right. The right one is held by two switches. */
const look: GraphComponentDefinition = {
  componentId: "look",
  version: 1,
  name: "Look",
  graph: {
    revision: 1,
    groups: {},
    nodes: {
      genMiddle: bar("genMiddle", "kernel_middle", "0.0"),
      genRight: bar("genRight", "kernel_right", "0.6"),
      mat: white("mat", "material_look"),
      tileMiddle: beam("tileMiddle", "geometry_middle", "material_look"),
      tileRight: beam("tileRight", "geometry_right", "material_look"),
    },
    edges: { e0: points("e0", "genMiddle", "tileMiddle"), e1: points("e1", "genRight", "tileRight") },
  },
  inputs: [],
  outputs: [],
  parameters: [
    { key: "showMiddle", definition: flag("Show middle", false), targets: [{ nodeId: "tileMiddle", key: SWITCH_TARGET_KEY }] },
    { key: "showRight", definition: flag("Show right", false), targets: [{ nodeId: "tileRight", key: SWITCH_TARGET_KEY }] },
    { key: "modeRight", definition: flag("Mode right", true), targets: [{ nodeId: "tileRight", key: SWITCH_TARGET_KEY }] },
  ],
} as never;

const system = createComponentSystem(createNodeRegistry(allNodeDefinitions).view(), [look]);

type Page = Record<string, boolean>;
const NAMED = "geometry_stage look_a/geometry_middle look_a/geometry_right look_b/geometry_middle look_b/geometry_right";

/** The stage: its own bar on the left, and two instances of the look, each with its own page. */
function stage(a: Page, b: Page, ui?: GraphNode["ui"]): GraphDocument {
  return {
    revision: 1,
    groups: {},
    nodes: {
      gen: bar("gen", "kernel_stage", "-0.6"),
      mat: white("mat", "material_stage"),
      tile: beam("tile", "geometry_stage", "material_stage"),
      eye: node("eye", "camera", "camera_stage", { eye: [0, 0, 3], lookAt: [0, 0, 0], fov: 45, near: 0.1, far: 20, ortho: false }),
      shot: node("shot", "render", "render_stage", {
        scenes: NAMED, camera: "camera_stage", lights: "", ambientColor: [0, 0, 0, 1], ambientIntensity: 0, background: [0, 0, 0, 1], antialias: "none",
      }),
      out: node("out", "output", "output_stage", {}),
      a: node("a", componentNodeType("look", 1), "look_a", a, ui),
      b: node("b", componentNodeType("look", 1), "look_b", b, ui),
    },
    edges: {
      e0: points("e0", "gen", "tile"),
      e1: { id: "e1", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
  } as never;
}

interface Shot {
  readonly bytes: Buffer;
  readonly passes: number;
  readonly warnings: readonly string[];
  /** Red of the pixel at (x, y), 0..255, in the output's own space. */
  readonly red: (x: number, y: number) => number;
}

async function shoot(graph: GraphDocument): Promise<Shot> {
  const result = await renderHeadless({
    host: nodeGpuHost(), graph, settings, frames: 1, capture: [0], animate: true, outputNodeId: "out", components: system.components.view(),
  });
  const errors = result.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) throw new Error(errors.map((d) => d.message).join("; "));
  const frame = result.frames[0];
  if (frame === undefined) throw new Error("no frame captured");
  const space = result.plan.outputs.find((output) => output.nodeId === "out")?.space ?? "linear";
  const image = toRgba8(
    { width: frame.width, height: frame.height, format: frame.format, bytes: frame.bytes, rowStride: frame.width * (BYTES_PER_PIXEL[frame.format] ?? 8) },
    { space },
  );
  return {
    bytes: Buffer.from(frame.bytes),
    passes: result.plan.passes.length,
    warnings: result.diagnostics.filter((d) => d.severity === "warning").map((d) => `${d.code}: ${d.message}`),
    red: (x, y) => image.data[(y * SIZE + x) * 4] ?? -1,
  };
}

/*
 * Where the bars are. The camera sits 3 away with a 45 degree field of view, so half the
 * frame is 3 * tan(22.5 deg) = 1.2426 wide at the bars' depth: x = -0.6 lands at pixel
 * 16.5, x = 0 at pixel 32 and x = +0.6 at pixel 47.5, each bar several pixels wide.
 */
const STAGE_BAR = 16;
const MIDDLE_BAR = 32;
const RIGHT_BAR = 47;
const ROW = SIZE / 2;
const bars = (shot: Shot): [number, number, number] => [shot.red(STAGE_BAR, ROW), shot.red(MIDDLE_BAR, ROW), shot.red(RIGHT_BAR, ROW)];

const OFF: Page = { showMiddle: false, showRight: false };

describe("T2040b — a published switch turns a geometry on and off per component instance", () => {
  it("each instance draws what its own page switches on", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
    const middleOnly = await shoot(stage({ showMiddle: true, showRight: false }, OFF));
    const rightOnly = await shoot(stage(OFF, { showMiddle: false, showRight: true }));
    const split = await shoot(stage({ showMiddle: true, showRight: false }, { showMiddle: false, showRight: true }));

    expect(bars(middleOnly)).toEqual([255, 255, 0]);
    expect(bars(rightOnly)).toEqual([255, 0, 255]);
    // One definition, two instances, two different looks, in one frame.
    expect(bars(split)).toEqual([255, 255, 255]);
    // One geometry on costs the same whichever instance and whichever bar it is; two cost more.
    expect(rightOnly.passes).toBe(middleOnly.passes);
    expect(split.passes).toBeGreaterThan(middleOnly.passes);
  }, 120_000);

  it("every switch off is byte for byte a bypassed instance, in the same number of passes", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
    const bypassed = await shoot(stage(OFF, OFF, { bypassed: true }));
    const off = await shoot(stage(OFF, OFF));
    const on = await shoot(stage({ showMiddle: true, showRight: true }, OFF));

    expect(bars(off)).toEqual([255, 0, 0]);
    expect(Buffer.compare(off.bytes, bypassed.bytes)).toBe(0);
    expect(off.passes).toBe(bypassed.passes);
    // The instrument reads: switched on, the same document is more passes and both bars.
    expect(bars(on)).toEqual([255, 255, 255]);
    expect(on.passes).toBeGreaterThan(off.passes);
  }, 120_000);

  it("two switches on one geometry AND", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
    const held = await shoot(stage({ showMiddle: false, showRight: true, modeRight: true }, OFF));
    const modeOff = await shoot(stage({ showMiddle: false, showRight: true, modeRight: false }, OFF));
    const lookOff = await shoot(stage({ showMiddle: false, showRight: false, modeRight: true }, OFF));

    expect(bars(held)).toEqual([255, 0, 255]);
    expect(bars(modeOff)).toEqual([255, 0, 0]);
    expect(bars(lookOff)).toEqual([255, 0, 0]);
    expect(Buffer.compare(modeOff.bytes, lookOff.bytes)).toBe(0);
    expect(modeOff.passes).toBe(lookOff.passes);
  }, 120_000);

  it("a geometry a switch holds off says nothing at compile", async () => {
    if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
    const split = await shoot(stage({ showMiddle: true, showRight: false }, OFF));
    // The fixture's own notes (a definition version) are not the subject: nothing may name a bypass.
    expect(split.warnings.filter((warning) => warning.startsWith("compiler/bypass"))).toEqual([]);
  }, 120_000);
});
