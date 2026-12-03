import { describe, expect, it } from "vitest";

import type { GraphNode } from "../../domain/types/graph.ts";
import type { DispatchPassDescriptor, DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { RESOLVE_WIDE_FROM } from "../shaders/instance-resolve.wgsl.ts";
import { compileCurveGraph, curveEdge, curveGraph, curveNode, onDawn, type ReadPort } from "./curve-test-support.ts";

/**
 * T1992b — POINTS A GROUP PICKS ARE SELECTED, NOT GATED, on a real device (§V147).
 *
 * A Geometry in Points mode with a Group used to draw every slot in every pass and collapse
 * the rejected ones in the vertex stage: six vertex invocations a rejected point a pass,
 * 4.3 ms of the pom-pom Dust's frame when every grain was rejected. It now lists the slots
 * its Group keeps once a frame, in passes it owns (as a mesh instance's resolve does, wide
 * over RESOLVE_WIDE_FROM slots), and its draws run that many and read each point at its slot.
 *
 * What a consumer reads back must not move: the picture of the points a Group keeps is the
 * picture of a pointset that only ever held those points, in the same order, byte for byte;
 * its Depth output and its mirror's picture too, where the mirror's draw runs culled
 * vertices after each point's card (`SELECT_SPREAD`).
 *
 * The camera is orthographic, 8 units high on 64 pixels: 8 pixels a unit. A splat's
 * half-width is the Geometry's Size; at 0.125 a splat is 2 × 2 pixels.
 */

const SIZE = 64;

/**
 * `count` points. Slot i stands on a 48 × 48 lattice of eighths, from its INDEX `source(i)`,
 * so a pointset holding only the kept points can stand them where the whole one does.
 * `keep` is 1 where `kept(i)` holds.
 */
const kernel = (source: string, kept: string): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let i = ctx.index;
  let s = ${source};
  q.position = vec3f(f32(s % 48u) / 8.0 - 3.0, f32((s / 48u) % 48u) / 8.0 - 3.0, -f32(s) * 0.00001);
  q.keep = select(0.0, 1.0, ${kept});
  return q;
}`;

const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "keep", type: "f32", default: [0] },
]);

function stage(capacity: number, body: string, geometry: Record<string, unknown> = {}, render: Record<string, unknown> = {}) {
  const nodes: GraphNode[] = [
    curveNode("kernel_dots", "pointKernel", { capacity, seed: 1, group: "", attributes: ATTRIBUTES, kernel: body, value1: 0, value2: 0, value3: 0, value4: 0 }),
    curveNode("material_dots", "materialUnlit", { color: [1, 1, 1, 1] }),
    curveNode("geometry_dots", "geometry", { mode: "points", material: "material_dots", scale: 0.125, ...geometry }),
    curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 8, near: 0.1, far: 10 }),
    curveNode("render_shot", "render", { scenes: "geometry_dots", camera: "camera_shot", lights: "", background: [0, 0, 0, 1], ...render }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [curveEdge(["kernel_dots", "out"], ["geometry_dots", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])]);
}

/**
 * The Render with its Depth output and a MIRROR whose picture is an output too. The plane is
 * y = -2.5, so the eye (y = 0) stands above it and the lattice's fifth row (y = -2.5, in both
 * sizes below) straddles it: those cards are cut by the mirror's near plane, which is what
 * the mirror's spread draw is for, and the rows above are reflected whole.
 */
const MIRRORED = { depthOutput: true, mirrorPlane: true, mirrorOutput: true, mirrorPoint: [0, -2.5, 0] };

interface Drawn {
  readonly bytes: Uint8Array;
  readonly depth: Uint8Array;
  readonly mirror: Uint8Array;
  /** The geometry's own indirect arguments: (6, points drawn, 0, 0). Absent where it selects nothing. */
  readonly args?: number[];
  /** The mirror's: (6 × SELECT_SPREAD, points drawn, 0, 0). */
  readonly spreadArgs?: number[];
  /** The first `args[1]` slots of its selection. */
  readonly slots?: number[];
}

async function drawn(graph: ReturnType<typeof stage>): Promise<Drawn> {
  const ports: ReadPort[] = [{ nodeId: "render_shot", portId: "out" }, { nodeId: "render_shot", portId: "depth" }, { nodeId: "render_shot", portId: "mirror" }];
  return onDawn(
    graph,
    async (session) => {
      session.renderFrame(1);
      const bytes = (await session.readPort("render_shot", "out")).bytes;
      const depth = (await session.readPort("render_shot", "depth")).bytes;
      const mirror = (await session.readPort("render_shot", "mirror")).bytes;
      const selects = session.plan.passes.some((pass) => pass.id.endsWith("geometry_dots:points:select"));
      if (!selects) return { bytes, depth, mirror };
      const args = Array.from(new Uint32Array((await session.readScratch("geometry_dots", "instanceArgs")).buffer));
      const spreadArgs = Array.from(new Uint32Array((await session.readScratch("geometry_dots", "selectedSpreadArgs")).buffer));
      const slots = Array.from(new Uint32Array((await session.readScratch("geometry_dots", "selectedSlots")).buffer).subarray(0, args[1]));
      return { bytes, depth, mirror, args, spreadArgs, slots };
    },
    SIZE,
    0,
    ports,
  );
}

/** The Render's draws of the one geometry: the picture's and the Depth output's. */
const DOTS_DRAW = /render_shot:(scene|depthOut):0$/;

const lit = (bytes: Uint8Array): number => Array.from({ length: SIZE * SIZE }, (_, pixel) => bytes[pixel * 4] as number).filter((red) => red > 0).length;

describe("T1992b: points a Group picks are selected once a frame, and drawn as if they were all there is", () => {
  it("compiles to a select pass the Geometry owns, and draws that read the selection, ungated", () => {
    const passesOf = (capacity: number, geometry: Record<string, unknown>) => {
      const plan = compileCurveGraph(stage(capacity, kernel("i", "i % 3u == 1u"), geometry, MIRRORED), SIZE, [{ nodeId: "render_shot", portId: "depth" }, { nodeId: "render_shot", portId: "mirror" }]);
      expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
      return plan.passes as ReadonlyArray<DrawPassDescriptor | DispatchPassDescriptor>;
    };
    const small = passesOf(300, { group: "p.keep > 0.5" });
    const selects = small.filter((pass) => pass.id.includes("points:select"));
    expect(selects.map((pass) => [pass.id.slice(pass.id.indexOf("#") + 1), (pass as DispatchPassDescriptor).workgroups])).toEqual([["geometry_dots:points:select", [1, 1, 1]]]);
    // Every draw of the points, the picture and the Depth output alike: indirect off the
    // geometry's arguments, the selection bound, no gate in its text and no group binding.
    const draws = small.filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && DOTS_DRAW.test(pass.id));
    expect(draws.map((pass) => pass.id.slice(pass.id.indexOf("#") + 1)).sort()).toEqual(["render_shot:depthOut:0", "render_shot:scene:0"]);
    for (const draw of draws) {
      expect([draw.id, draw.instances]).toEqual([draw.id, { indirect: "scratch:geometry_dots:instanceArgs" }]);
      expect([draw.id, draw.buffers?.map((buffer) => buffer.binding)]).toEqual([draw.id, ["positions", "visibleSlots"]]);
      expect([draw.id, String(draw.shader).includes("groupMatch")]).toEqual([draw.id, false]);
      expect([draw.id, String(draw.shader).includes("vertex >= 6u")]).toEqual([draw.id, false]);
    }
    // The mirror's draw runs the spread arguments: each point's card, then culled vertices.
    const mirrored = small.filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && pass.id.endsWith("render_shot:mirror:scene:0"));
    expect(mirrored.map((draw) => [draw.instances, draw.vertexCount, draw.buffers?.map((buffer) => buffer.binding)])).toEqual([
      [{ indirect: "scratch:geometry_dots:selectedSpreadArgs" }, 12, ["positions", "visibleSlots"]],
    ]);
    expect(String(mirrored[0]?.shader).includes("if (vertex >= 6u)")).toBe(true);
    // Over RESOLVE_WIDE_FROM slots, the wide three.
    const wide = passesOf(RESOLVE_WIDE_FROM + 1, { group: "p.keep > 0.5" }).filter((pass) => pass.id.includes("points:select"));
    expect(wide.map((pass) => pass.id.slice(pass.id.indexOf("#") + 1))).toEqual(["geometry_dots:points:select", "geometry_dots:points:select:count", "geometry_dots:points:select:list"]);
    // The wire cut: without a Group nothing is selected and the draw takes a literal count.
    const ungrouped = passesOf(300, {});
    expect(ungrouped.some((pass) => pass.id.includes("points:select"))).toBe(false);
    expect(ungrouped.filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && DOTS_DRAW.test(pass.id)).map((pass) => pass.instances)).toEqual([300, 300]);
  });

  for (const capacity of [300, RESOLVE_WIDE_FROM + 1_000]) {
    it(`${capacity} points, one in three kept: the selection is those slots, and the picture and depth are those points' alone`, async () => {
      const keptCount = Math.floor((capacity + 1) / 3);
      const kept = Array.from({ length: keptCount }, (_, k) => 3 * k + 1);
      const grouped = await drawn(stage(capacity, kernel("i", "i % 3u == 1u"), { group: "p.keep > 0.5" }, MIRRORED));
      expect(grouped.args).toEqual([6, keptCount, 0, 0]);
      expect(grouped.spreadArgs).toEqual([12, keptCount, 0, 0]);
      expect(grouped.slots).toEqual(kept);
      // A pointset that only ever held the kept points, slot k standing where slot 3k + 1 does.
      const alone = await drawn(stage(keptCount, kernel("3u * i + 1u", "true"), {}, MIRRORED));
      expect(alone.args).toBeUndefined();
      expect(lit(grouped.bytes)).toBeGreaterThan(0);
      expect(Array.from(grouped.bytes)).toEqual(Array.from(alone.bytes));
      expect(Array.from(grouped.depth)).toEqual(Array.from(alone.depth));
      // The mirror's picture, cut at its plane through a row of cards, drawn spread.
      expect(Array.from(grouped.mirror)).toEqual(Array.from(alone.mirror));
      // The wire cut: a Group that keeps every point draws them all, and that is another picture.
      const all = await drawn(stage(capacity, kernel("i", "true"), { group: "p.keep > 0.5" }, MIRRORED));
      expect(all.args).toEqual([6, capacity, 0, 0]);
      expect(lit(all.bytes)).toBeGreaterThan(lit(grouped.bytes));
      // And the mirror shows the points (its picture is float, so it is compared, not counted).
      expect(Array.from(all.mirror)).not.toEqual(Array.from(grouped.mirror));
    }, 180_000);
  }
});
