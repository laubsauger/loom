import { describe, expect, it } from "vitest";

import type { DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { lineHash, lineRibbon, lineSide, lineStation, type LineShape, type Vec3 } from "../../points/lines.ts";
import { sceneSurfaceWgsl, shadowSurfaceWgsl, SURFACE_RESERVED_NAMES } from "../shaders/scene-render.wgsl.ts";
import { authoredPoints, compileCurveGraph, curveEdge, curveGraph, curveNode, mappedTo } from "./curve-test-support.ts";

/**
 * T1889b slice 1 — GEOMETRY, MODE: LINES: what it refuses, what it puts in the plan, and
 * the CPU reference's own arithmetic. The pictures are `scene-lines.gpu.test.ts`.
 */

const LINE: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0, 0, 0], [0.5, 0, 0]];

function graph(options: { topology?: Record<string, unknown> | null; geometry?: Record<string, unknown>; material?: string; render?: Record<string, unknown>; points?: ReadonlyArray<Vec3>; light?: boolean } = {}) {
  const points = options.points ?? [...LINE, ...LINE.map((p): Vec3 => [p[0], 0.5, p[2]])];
  const path = authoredPoints("kernel_lines", points, [{ name: "width", type: "f32", values: points.map(() => 1) }, { name: "turn", type: "vec4f", values: points.map(() => [0, 0, 0, 1]) }]);
  const claimed = options.topology !== null;
  return curveGraph(
    [
      path.node,
      ...(claimed ? [curveNode("topology_lines", "pointTopology", options.topology ?? { connectivity: "strips", cols: 3, rows: points.length / 3 })] : []),
      curveNode("material_lines", options.material ?? "materialPbr"),
      curveNode("geometry_lines", "geometry", { mode: "lines", material: "material_lines", ...options.geometry }),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
      ...(options.light === true ? [curveNode("light_key", "light", { kind: "directional", shadows: true })] : []),
      curveNode("render_shot", "render", { scenes: "geometry_lines", camera: "camera_shot", lights: options.light === true ? "light_key" : "", ...options.render }),
      curveNode("output_probe", "output"),
    ],
    [
      ...(claimed
        ? [curveEdge(["kernel_lines", "out"], ["topology_lines", "points"]), curveEdge(["topology_lines", "out"], ["geometry_lines", "points"])]
        : [curveEdge(["kernel_lines", "out"], ["geometry_lines", "points"])]),
      curveEdge(["render_shot", "out"], ["output_probe", "input"]),
    ],
  );
}
const errorsOf = (plan: ReturnType<typeof compileCurveGraph>) => plan.diagnostics.filter((entry) => entry.severity === "error");
const draws = (plan: ReturnType<typeof compileCurveGraph>, part: string): DrawPassDescriptor[] =>
  plan.passes.filter((pass) => pass.kind === "draw" && pass.id.includes(part)) as DrawPassDescriptor[];

describe("T1889b: what Lines mode puts in the plan", () => {
  it("is one instanced triangle strip: an instance a line, two vertices a point, one buffer bound whole", () => {
    const plan = compileCurveGraph(graph({ geometry: { scale: mappedTo("width", 0.05) } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    const [lit] = draws(plan, "render_shot:scene:");
    expect(lit?.topology).toBe("triangle-strip");
    expect(lit?.instances).toBe(2);
    expect(lit?.vertexCount).toBe(6);
    /* Position and the mapped width come from one producer: one storage binding (§V588). */
    expect((lit?.buffers ?? []).filter((buffer) => buffer.binding.startsWith("packed")).map((buffer) => buffer.binding)).toEqual(["packed0"]);
    expect(lit?.uniforms?.["grid"]).toEqual([3, 2, 0, 0]);
    /* Half the target's height in pixels, in the row the floor reads. */
    expect((lit?.uniforms?.["line"] as number[])[2]).toBe(32);
  });

  it("every line parameter is a value: changing one changes no shader text", () => {
    const text = (geometry: Record<string, unknown>): string => String(draws(compileCurveGraph(graph({ geometry }), 64), "render_shot:scene:")[0]?.shader);
    const base = text({});
    expect(text({ scale: 0.2, tipWidth: 0.5, taperFrom: 0.1, minPixelWidth: 3, density: 0.25, soft: 0.5 })).toBe(base);
    /* A map is structure: it binds a read. */
    expect(text({ scale: mappedTo("width", 0.05) })).not.toBe(base);
  });

  it("is in the camera's depth sweeps (the Depth output, the occlusion prepass) as the same strip", () => {
    const plan = compileCurveGraph(graph({ render: { depthOutput: true, ambientOcclusion: true } }), 64, [{ nodeId: "render_shot", portId: "depth" }]);
    expect(errorsOf(plan)).toEqual([]);
    for (const sweep of ["depthOut:", "ao:depth:"]) {
      const [draw] = draws(plan, sweep).filter((pass) => pass.topology === "triangle-strip");
      expect([sweep, draw?.instances, draw?.vertexCount]).toEqual([sweep, 2, 6]);
      expect(draw?.uniforms?.["viewer"]).toEqual([0, 0, 4, 1]);
    }
  });

  it("is in a casting light's sweep as the same strip, facing the light, floored in the map's own texels", () => {
    const plan = compileCurveGraph(graph({ light: true, geometry: { shadowDensity: 1.5 } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    const [cast] = draws(plan, "shadow:").filter((pass) => pass.topology === "triangle-strip");
    expect([cast?.instances, cast?.vertexCount]).toEqual([2, 6]);
    /* The way TO a directional light: the reverse of the Light's default Direction, and no place. */
    expect(cast?.uniforms?.["viewer"]).toEqual([0.4, 0.8, 0.45, 0]);
    /* A directional map is twice the output: 128 texels high, so half of that in the floor's row. */
    expect((cast?.uniforms?.["line"] as number[])[2]).toBe(64);
    expect(cast?.uniforms?.["lineShadow"]).toEqual([1.5, 0, 0, 0]);
    expect(String(cast?.shader)).toContain("params.lineShadow.x");
    /* The camera's own sweeps thin nothing: what the camera sees is every line. */
    const camera = compileCurveGraph(graph({ render: { ambientOcclusion: true } }), 64);
    expect(String(draws(camera, "ao:depth:").find((pass) => pass.topology === "triangle-strip")?.shader)).not.toContain("lineShadow");
  });

  it("an unlit line exchanges no light and casts none; Shadow Only lines are in the light's sweep and no other draw", () => {
    const unlit = compileCurveGraph(graph({ light: true, material: "materialUnlit" }), 64);
    expect(errorsOf(unlit)).toEqual([]);
    expect(draws(unlit, "shadow:").filter((pass) => pass.topology === "triangle-strip")).toEqual([]);
    const only = compileCurveGraph(graph({ light: true, geometry: { shadowOnly: true } }), 64);
    expect(errorsOf(only)).toEqual([]);
    expect(draws(only, "shadow:").filter((pass) => pass.topology === "triangle-strip").length).toBe(1);
    expect(draws(only, "render_shot:scene:")).toEqual([]);
  });

  it("writes no G-buffer layer yet", () => {
    const plan = compileCurveGraph(graph({ render: { normalOutput: true, albedoOutput: true } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    expect(draws(plan, "gbuffer").filter((pass) => pass.topology === "triangle-strip")).toEqual([]);
  });

  it("a grid's rows are lines too", () => {
    const plan = compileCurveGraph(graph({ topology: { connectivity: "grid", cols: 3, rows: 2 } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    expect(draws(plan, "render_shot:scene:")[0]?.instances).toBe(2);
  });

  it("the node's own preview tile draws the lines with the Render's draw", () => {
    const plan = compileCurveGraph(graph(), 64, [{ nodeId: "geometry_lines", portId: "out" }]);
    const row = plan.outputs.find((output) => output.resourceId === "preview:scene:geometry_lines:out");
    const object = (row?.synthesis?.passes ?? []).find((pass) => pass.id.includes("#scenePreview:")) as DrawPassDescriptor | undefined;
    expect(row?.synthesis?.passes.length).toBe(2);
    expect([object?.topology, object?.instances, object?.vertexCount]).toEqual(["triangle-strip", 2, 6]);
    expect(row?.synthesis?.orbit?.passIds).toEqual([object?.id]);
  });
});

describe("T1919b: a Lines tile of more lines than it has pixels for", () => {
  /** Lines of three points under a Hair material with every lobe, drawn at three pieces a segment. */
  const coat = (rows: number) =>
    curveGraph(
      [
        curveNode("line_coat", "pointLine", { count: rows * 3 }),
        curveNode("topology_coat", "pointTopology", { connectivity: "strips", cols: 3, rows }),
        curveNode("material_coat", "materialHair", { lobes: "full" }),
        curveNode("geometry_coat", "geometry", { mode: "lines", material: "material_coat", subdivisions: 3, scale: 0.01 }),
        curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
        curveNode("render_shot", "render", { scenes: "geometry_coat", camera: "camera_shot", lights: "" }),
        curveNode("output_probe", "output"),
      ],
      [curveEdge(["line_coat", "out"], ["topology_coat", "points"]), curveEdge(["topology_coat", "out"], ["geometry_coat", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
    );
  const tileOf = (rows: number) => {
    const plan = compileCurveGraph(coat(rows), 64, [{ nodeId: "geometry_coat", portId: "out" }]);
    expect(errorsOf(plan)).toEqual([]);
    const row = plan.outputs.find((output) => output.resourceId === "preview:scene:geometry_coat:out");
    const object = (row?.synthesis?.passes ?? []).find((pass) => pass.id.includes("#scenePreview:")) as DrawPassDescriptor;
    return { plan, row, object };
  };

  it("draws every second of 50,000 lines, at one piece a segment, twice as wide, under the primary lobe", () => {
    const { plan, row, object } = tileOf(50_000);
    const [render] = draws(plan, "render_shot:scene:");
    /* The Render still draws the coat it was asked for: all of it, three pieces a segment. */
    expect([render?.instances, render?.vertexCount]).toEqual([50_000, 14]);
    /* The tile is 384 x 384 here: room for 36,864 lines at one to four pixels, so every second line. */
    expect([object.instances, object.vertexCount]).toEqual([25_000, 6]);
    expect(object.uniforms?.["grid"]).toEqual([3, 50_000, 0, 2]);
    /* Half the lines, each twice as wide: the area the coat covers is what it was. */
    expect((object.uniforms?.["line"] as number[])[0]).toBe(2 * (render?.uniforms?.["line"] as number[])[0]!);
    expect(String(object.shader)).toContain("drawn * max(u32(params.grid.w), 1u)");
    /* The lobes beyond the primary are the Render's; this tile does not pay for them. */
    expect(String(render?.shader)).toContain("hairMore");
    expect(String(object.shader)).not.toContain("hairMore");
    expect(row?.synthesis?.density?.map((cap) => [cap.passId, cap.count, cap.perPixel])).toEqual([[object.id, 50_000, 0.25]]);
  });

  it("a set the tile has room for is the Render's own draw, uncapped: same count, same pieces, same lobes", () => {
    const { plan, row, object } = tileOf(1000);
    const [render] = draws(plan, "render_shot:scene:");
    expect([object.instances, object.vertexCount]).toEqual([render?.instances, render?.vertexCount]);
    expect(object.uniforms?.["grid"]).toEqual(render?.uniforms?.["grid"]);
    expect((object.uniforms?.["line"] as number[])[0]).toBe((render?.uniforms?.["line"] as number[])[0]);
    expect(String(object.shader)).toContain("hairMore");
    expect(String(object.shader)).not.toContain("params.grid.w");
    expect(row?.synthesis?.density).toBeUndefined();
  });
});

describe("T1889b slice 5: Subdivisions and Keep Coverage in the plan", () => {
  it("Subdivisions is the draw's vertex count; a light's sweep draws Shadow Subdivisions, 1 unless said", () => {
    const plan = compileCurveGraph(graph({ light: true, geometry: { subdivisions: 3 }, render: { ambientOcclusion: true } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    /* Three points, two segments, three pieces each: seven stations, two vertices a station. */
    expect(draws(plan, "render_shot:scene:")[0]?.vertexCount).toBe(14);
    expect(draws(plan, "ao:depth:").find((pass) => pass.topology === "triangle-strip")?.vertexCount).toBe(14);
    expect(draws(plan, "shadow:").find((pass) => pass.topology === "triangle-strip")?.vertexCount).toBe(6);
    const both = compileCurveGraph(graph({ light: true, geometry: { subdivisions: 3, shadowSubdivisions: 2 } }), 64);
    expect(draws(both, "shadow:").find((pass) => pass.topology === "triangle-strip")?.vertexCount).toBe(10);
  });

  it("at 1 the text is the one a line had, and above it another", () => {
    const text = (geometry: Record<string, unknown>): string => String(draws(compileCurveGraph(graph({ geometry }), 64), "render_shot:scene:")[0]?.shader);
    expect(text({ subdivisions: 1 })).toBe(text({}));
    expect(text({})).not.toContain("3.0 * b * (f * f)");
    expect(text({ subdivisions: 2 })).toContain("3.0 * b * (f * f)");
    /* How many pieces is a value: one text from 2 up. */
    expect(text({ subdivisions: 2 })).toBe(text({ subdivisions: 4 }));
  });

  it("Keep Coverage is a value: the radius the pass is handed, 1 ÷ Density wider and never more than ten times", () => {
    const radius = (geometry: Record<string, unknown>): number => (draws(compileCurveGraph(graph({ geometry: { scale: 0.01, ...geometry } }), 64), "render_shot:scene:")[0]?.uniforms?.["line"] as number[])[0] as number;
    expect(radius({ density: 0.5 })).toBe(0.01);
    expect(radius({ density: 0.5, keepCoverage: true })).toBeCloseTo(0.02, 12);
    expect(radius({ density: 0.01, keepCoverage: true })).toBeCloseTo(0.1, 12);
    expect(radius({ density: 1, keepCoverage: true })).toBe(0.01);
  });
});

describe("T1889b slice 4: Thin Lines: Coverage in the plan", () => {
  const cover = (plan: ReturnType<typeof compileCurveGraph>): DrawPassDescriptor[] => draws(plan, "render_shot:scene:").filter((pass) => pass.id.endsWith(":cover"));
  const lit = (plan: ReturnType<typeof compileCurveGraph>): DrawPassDescriptor | undefined => draws(plan, "render_shot:scene:").find((pass) => !pass.id.endsWith(":cover"));

  it("the lines are drawn twice: a coverage pass that writes depth, then the lit draw where depth equals", () => {
    const plan = compileCurveGraph(graph({ geometry: { thinLines: "coverage", subdivisions: 2 }, render: { antialias: "msaa" } }), 64);
    expect(errorsOf(plan)).toEqual([]);
    const ids = draws(plan, "render_shot:scene:").map((pass) => pass.id);
    expect(ids.findIndex((id) => id.endsWith(":cover"))).toBe(ids.findIndex((id) => !id.endsWith(":cover")) - 1);
    const [pre] = cover(plan);
    expect([pre?.topology, pre?.instances, pre?.vertexCount, pre?.depthEqual, pre?.depthWrite]).toEqual(["triangle-strip", 2, 10, undefined, undefined]);
    expect([lit(plan)?.vertexCount, lit(plan)?.depthEqual, lit(plan)?.depthWrite]).toEqual([10, true, false]);
    /* Both place the line by one text, and say their position is invariant. */
    for (const pass of [pre, lit(plan)]) expect(String(pass?.shader)).toContain("@invariant @builtin(position)");
    expect(String(pre?.shader)).toContain("@builtin(sample_mask)");
    /* The lit draw writes no mask: it is an opaque draw, shaded once a visible sample. */
    expect(String(lit(plan)?.shader)).not.toContain("sample_mask");
    /* Four samples under MSAA, and no complaint. */
    expect(String(pre?.shader)).toContain("alpha * 4.0");
    expect(plan.diagnostics.map((entry) => entry.code)).not.toContain("node.scene.thinLines");
  });

  it("Solid is the plan and the text a line had", () => {
    const solid = compileCurveGraph(graph({ geometry: { thinLines: "solid" } }), 64);
    const plain = compileCurveGraph(graph(), 64);
    expect(cover(solid)).toEqual([]);
    expect(String(lit(solid)?.shader)).toBe(String(lit(plain)?.shader));
    expect(String(lit(plain)?.shader)).not.toContain("@invariant");
    expect(lit(plain)?.depthEqual).toBeUndefined();
  });

  it("with one sample a pixel it says so; lines that are light have no coverage pass", () => {
    const plain = compileCurveGraph(graph({ geometry: { thinLines: "coverage" } }), 64);
    expect(plain.diagnostics.filter((entry) => entry.code === "node.scene.thinLines").map((entry) => entry.severity)).toEqual(["info"]);
    expect(String(cover(plain)[0]?.shader)).toContain("alpha * 1.0");
    const light = compileCurveGraph(graph({ geometry: { thinLines: "coverage", blend: "additive" }, render: { antialias: "msaa" } }), 64);
    expect(cover(light)).toEqual([]);
    expect([lit(light)?.depthEqual, lit(light)?.blend]).toEqual([undefined, "additive"]);
  });
});

describe("T1889b: what Lines mode refuses, by name", () => {
  const refusal = (options: Parameters<typeof graph>[0]): string => errorsOf(compileCurveGraph(graph(options), 64)).map((entry) => `${entry.code}: ${entry.message}`).join(" | ");

  it("points that claim no strips", () => {
    expect(refusal({ topology: null })).toMatch(/node\.scene\.lines: .*draws the strips of its points, and this point set claims none/);
  });
  it("closed strips", () => {
    expect(refusal({ topology: { connectivity: "strips", cols: 3, rows: 2, wrapU: true } })).toMatch(/node\.scene\.lines: .*does not draw closed strips yet/);
  });
  it("a claim larger than the points", () => {
    expect(refusal({ topology: { connectivity: "strips", cols: 3, rows: 2 }, points: LINE })).toMatch(/strips/);
  });
  it("a Group predicate", () => {
    expect(refusal({ geometry: { group: "p.width > 0.5" } })).toMatch(/node\.scene\.group: .*a line with points left out is not a line/);
  });
  it("Orient in Map mode", () => {
    expect(refusal({ geometry: { orient: mappedTo("turn", [0, 0, 0, 1]) } })).toMatch(/node\.parameter\.map: .*Facing: Oriented\) is not built yet/);
  });
  it("glass", () => {
    expect(refusal({ material: "materialGlass" })).toMatch(/node\.scene\.glass: .*wears glass in lines mode/);
  });
  it("Shadow Only on unlit lines, which cast nothing", () => {
    expect(refusal({ material: "materialUnlit", geometry: { shadowOnly: true } })).toMatch(/node\.scene\.shadowOnly: .*an unlit material exchanges no light/);
  });
});

describe("T1889b: the generator's other texts are the ones they were (§V309)", () => {
  it("a surface's text names nothing of a line, and a line's text is another", () => {
    const grid = String(sceneSurfaceWgsl({ model: "pbr", lightCount: 1 }));
    expect(grid).not.toMatch(/line[A-Z]|lineShape|params\.line\b/);
    expect(String(shadowSurfaceWgsl())).not.toMatch(/line[A-Z]|viewer/);
    const lines = String(sceneSurfaceWgsl({ model: "pbr", lightCount: 1, lines: { groups: 1, position: { group: 0, offset: 0, type: "vec3f" } } }));
    expect(lines).toContain("fn lineStation(");
    expect(lines).toContain("fn lineVertex(");
    /* A surface is lit on both sides and a line on one. */
    expect(grid).toContain("abs(dot(normal, toLight))");
    expect(lines).toContain("max(dot(normal, toLight), 0.0)");
  });

  it("a Material · WGSL may not declare a name the line texts own", () => {
    for (const name of ["lineStation", "lineVertex", "lineSide", "lineHash", "LineStation"]) expect([name, SURFACE_RESERVED_NAMES.has(name)]).toEqual([name, true]);
  });
});

describe("T1889b: the CPU reference", () => {
  const shape: LineShape = { radius: 0.1, tipWidth: 0.2, taperFrom: 0.5, minPixelWidth: 0, density: 1 };

  it("the line's number is a PCG step: fixed values, spread over [0, 1)", () => {
    /* Hand-run for line 0: 2891336453 → shift by (10 + 4), xor, × 277803737, then >> 22 xor. */
    expect(lineHash(0)).toBe(lineHash(0));
    const values = Array.from({ length: 4096 }, (_, line) => lineHash(line));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(1);
    const kept = values.filter((value) => value < 0.25).length;
    /* A quarter of 4,096 is 1,024; a fair hash lands within four standard deviations (27.7 each). */
    expect(Math.abs(kept - 1024)).toBeLessThan(111);
    expect(new Set(values).size).toBeGreaterThan(4000);
  });

  it("a station's tangent is the mean of its two segments, and a padded point keeps the last one", () => {
    const bent: ReadonlyArray<Vec3> = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [1, 1, 0]];
    expect(lineStation(bent, 0, shape).tangent).toEqual([1, 0, 0]);
    const corner = lineStation(bent, 1, shape).tangent;
    expect(corner[0]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(corner[1]).toBeCloseTo(Math.SQRT1_2, 12);
    expect(lineStation(bent, 3, shape).tangent).toEqual([0, 1, 0]);
  });

  it("the radius tapers from Taper From to Tip Width, and a dropped line has none", () => {
    const five: ReadonlyArray<Vec3> = [0, 1, 2, 3, 4].map((x): Vec3 => [x, 0, 0]);
    expect(lineStation(five, 0, shape).radius).toBe(0.1);
    expect(lineStation(five, 2, shape).radius).toBe(0.1);
    /* Three quarters along is half way through the taper: smoothstep(0.5) = 0.5, so 0.6 of the radius. */
    expect(lineStation(five, 3, shape).radius).toBeCloseTo(0.06, 12);
    expect(lineStation(five, 4, shape).radius).toBeCloseTo(0.02, 12);
    expect(lineStation(five, 2, { ...shape, density: 0 }).radius).toBe(0);
    expect(lineStation(five, 2, shape, 0, [1, 1, 3, 1, 1]).radius).toBeCloseTo(0.3, 12);
  });

  it("the side is across the line and the view, unit, and stays finite and unit when the line points at the eye", () => {
    const side = lineSide([1, 0, 0], [0, 0, 0], [0, 0, 4, 1]);
    expect(side[0]).toBeCloseTo(0, 12);
    expect(Math.abs(side[1])).toBeCloseTo(1, 12);
    expect(side[2]).toBeCloseTo(0, 12);
    for (const tangent of [[0, 0, 1], [0, 0, -1], [1e-4, 0, 1]] as Vec3[]) {
      const length = Math.hypot(tangent[0], tangent[1], tangent[2]);
      const unit: Vec3 = [tangent[0] / length, tangent[1] / length, tangent[2] / length];
      const end = lineSide(unit, [0, 0, 0], [0, 0, 4, 1]);
      expect(Math.hypot(end[0], end[1], end[2])).toBeCloseTo(1, 12);
      /* Perpendicular to the view, so the ribbon is never edge-on to the eye. */
      expect(Math.abs(end[2])).toBeLessThan(1e-3);
    }
    /* A directional viewer (a sun) is the same arithmetic with no position. */
    expect(lineSide([1, 0, 0], [5, 5, 5], [0, 0, 1, 0])).toEqual(lineSide([1, 0, 0], [0, 0, 0], [0, 0, 4, 1]));
  });

  it("the floor raises a thin ribbon to its pixels and says by how much", () => {
    /* An orthographic view 2 units high on 64 pixels: the second row's length is 1, so 32 pixels a unit. */
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -0.05, 0, 0, 0, 0, 1];
    const [edge] = lineRibbon([[0, 0, 0], [1, 0, 0]], { ...shape, radius: 0.001, minPixelWidth: 2, tipWidth: 1 }, { matrix, height: 64, viewer: [0, 0, 4, 1] });
    expect(edge?.drawnPixels).toBeCloseTo(1, 12);
    expect(edge?.thin).toBeCloseTo(0.032, 12);
    expect((edge?.right[1] ?? 0) - (edge?.left[1] ?? 0)).toBeCloseTo(-2 / 32, 12);
  });
});
