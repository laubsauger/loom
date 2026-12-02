import { describe, expect, it } from "vitest";

import type { GraphDocument, ProjectSettings } from "../../domain/types/graph.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { decodeComponents } from "../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";

/**
 * T1997b, the Distance node on a real device, exact (§V147).
 *
 * The shape is a hard-edged Rectangle on a 64 x 64 picture: columns 16..47, rows 16..31.
 * Its contour is the box [15.5, 47.5] x [15.5, 31.5] in pixel-centre coordinates, because
 * a hard matte's crossing is the midpoint between two centres. It is off centre vertically
 * on purpose: a field that came back upside down would put it on rows 32..47.
 *
 * Along the row and the column through the shape the nearest contour point is straight
 * across, so the distance is a whole number of half pixels, which a half float holds
 * exactly. Those two lines are asserted exactly. The corners are not: a pixel keeps one
 * crossing, so a corner is rounded by up to half a pixel (said in `distance.ts`).
 */

const SIZE = 64;
const ROW = 24;
const COLUMN = 32;
const BOX = { left: 15.5, right: 47.5, top: 15.5, bottom: 31.5 };
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const node = (id: string, type: string, parameters: Record<string, unknown>, label: string) =>
  ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label });

/** Rectangle → Distance → Level → Output: the tail keeps the Distance port under test alive (data needs a Level before an Output, §V13). */
function graph(distance: Record<string, unknown>, portId: string): GraphDocument {
  const nodes = [
    node("shape", "rectangle", { center: [0.5, 0.375], size: [0.25, 0.125], softness: 0, aspectcorrect: false }, "rectangle_shape"),
    node("dist", "distance", distance, "distance_shape"),
    node("show", "level", {}, "level_show"),
    node("out", "output", {}, "out1"),
  ];
  const wire = (id: string, from: string, port: string, to: string) =>
    ({ id, source: { nodeId: from, portId: port }, target: { nodeId: to, portId: "input" } });
  return {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])),
    edges: { e1: wire("e1", "shape", "out", "dist"), e2: wire("e2", "dist", portId, "show"), e3: wire("e3", "show", "out", "out") },
    groups: {},
  } as never;
}

/** One output of the Distance node as floats, four per pixel, row 0 at the top. */
async function read(distance: Record<string, unknown>, portId = "out"): Promise<Float64Array> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: graph(distance, portId),
    settings: SETTINGS,
    frames: 1,
    outputNodeId: "dist",
    outputPortId: portId,
  });
  expect(result.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.code}: ${d.message}`)).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  expect([frame.width, frame.height, frame.format]).toEqual([SIZE, SIZE, "rgba16float"]);
  return decodeComponents(frame.bytes, frame.format);
}

const at = (pixels: Float64Array, x: number, y: number, channel = 0): number => pixels[(y * SIZE + x) * 4 + channel] as number;
const range = Array.from({ length: SIZE }, (_, index) => index);

/** The box's signed distance in pixels, on the two lines where it is exact. */
function alongRow(x: number): number {
  if (x < BOX.left) return BOX.left - x;
  if (x > BOX.right) return x - BOX.right;
  return -Math.min(x - BOX.left, BOX.right - x, BOX.bottom - ROW);
}
function alongColumn(y: number): number {
  if (y < BOX.top) return BOX.top - y;
  if (y > BOX.bottom) return y - BOX.bottom;
  return -Math.min(y - BOX.top, BOX.bottom - y);
}

describe("Distance on Dawn (T1997b, §V147)", () => {
  it("measures the signed distance to the contour in pixels, negative inside, the right way up", async () => {
    const field = await read({ unit: "pixels", reach: 64 });
    expect(range.map((x) => at(field, x, ROW))).toEqual(range.map(alongRow));
    expect(range.map((y) => at(field, COLUMN, y))).toEqual(range.map(alongColumn));
    // Every colour channel carries it, and alpha is 1: any channel reader works.
    expect([at(field, 4, ROW, 1), at(field, 4, ROW, 2), at(field, 4, ROW, 3)]).toEqual([11.5, 11.5, 1]);
  });

  it("gives the same field in image heights and in fractions of the reach", async () => {
    const heights = await read({ unit: "uv", reach: 64 });
    expect(range.map((x) => at(heights, x, ROW))).toEqual(range.map((x) => alongRow(x) / SIZE));
    const reaches = await read({ unit: "reach", reach: 32 });
    expect(range.map((y) => at(reaches, COLUMN, y))).toEqual(range.map((y) => alongColumn(y) / 32));
  });

  it("reads exactly Reach past the reach, on both sides", async () => {
    const field = await read({ unit: "pixels", reach: 4 });
    const clamp = (value: number) => Math.max(-4, Math.min(4, value));
    expect(range.map((x) => at(field, x, ROW))).toEqual(range.map((x) => clamp(alongRow(x))));
  });

  it("turns the shape inside out under Invert", async () => {
    const field = await read({ unit: "pixels", reach: 64, invert: true });
    expect(range.map((x) => at(field, x, ROW))).toEqual(range.map((x) => -alongRow(x)));
  });

  it("points the normal away from the shape on both sides of the contour", async () => {
    const normal = await read({ reach: 64, vectors: "normal" }, "vector");
    // `+ 0`: the shader's sign flip writes -0 for a zero component, and -0 is 0 to every reader.
    const xy = (x: number, y: number) => [at(normal, x, y, 0) + 0, at(normal, x, y, 1) + 0];
    // Left of the shape and just inside its left edge: both point left.
    expect([xy(4, ROW), xy(18, ROW)]).toEqual([[-1, 0], [-1, 0]]);
    expect([xy(60, ROW), xy(45, ROW)]).toEqual([[1, 0], [1, 0]]);
    // Above and below. y grows downward, as uv does.
    expect([xy(COLUMN, 4), xy(COLUMN, 18)]).toEqual([[0, -1], [0, -1]]);
    expect([xy(COLUMN, 50), xy(COLUMN, 30)]).toEqual([[0, 1], [0, 1]]);
  });

  it("gives the way to the nearest contour point in uv, what Displace reads", async () => {
    const offset = await read({ reach: 64, vectors: "offset" }, "vector");
    const xy = (x: number, y: number) => [at(offset, x, y, 0), at(offset, x, y, 1)];
    expect(xy(4, ROW)).toEqual([11.5 / SIZE, 0]);
    expect(xy(18, ROW)).toEqual([-2.5 / SIZE, 0]);
    expect(xy(COLUMN, 50)).toEqual([0, -18.5 / SIZE]);
  });
});
