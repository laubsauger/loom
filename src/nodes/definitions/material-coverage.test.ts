import { describe, expect, it } from "vitest";

import type { DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { shadowSurfaceWgsl } from "../shaders/scene-render.wgsl.ts";
import { authoredPoints, compileCurveGraph, curveEdge, curveGraph, curveNode } from "./curve-test-support.ts";

/**
 * T1910b — A MATERIAL THAT CUTS, in the plan: who pays for it and who does not. The pictures
 * are `material-coverage.gpu.test.ts`.
 *
 * A depth sweep whose fragment stage can drop a fragment costs the GPU its rejection of
 * hidden fragments before any runs (measured, `docs/strands-hair-design-2026-12-01.md` M2).
 * So the rule is in two halves and both are held here: a material that declares `coverage`
 * is swept through its own program, and a material that declares none is drawn by exactly
 * the programs it always was, a `discard` in its `surface()` included.
 */

const CARD: ReadonlyArray<readonly [number, number, number]> = [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]];
const SURFACE = `fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  if (s.world.x < 0.0) { discard; }
  return surfaceDefaults(s);
}`;
const COVERAGE = `fn coverage(s: SurfaceIn, p: Params) -> f32 {
  return select(0.0, 1.0, s.world.x >= 0.0);
}
`;

function graph(source: string, options: { mode?: string; render?: Record<string, unknown> } = {}) {
  const lines = options.mode === "lines";
  return curveGraph(
    [
      authoredPoints("kernel_card", CARD).node,
      curveNode("topology_card", "pointTopology", lines ? { connectivity: "strips", cols: 2, rows: 2 } : { connectivity: "grid", cols: 2, rows: 2 }),
      curveNode("material_card", "materialWgsl", { model: "lambert", source }),
      curveNode("geometry_card", "geometry", { mode: options.mode ?? "surface", material: "material_card" }),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
      curveNode("light_key", "light", { kind: "directional", shadows: true }),
      curveNode("render_shot", "render", { scenes: "geometry_card", camera: "camera_shot", lights: "light_key", depthOutput: true, ambientOcclusion: true, normalOutput: true, shadowOutput: true, ...options.render }),
      curveNode("output_probe", "output"),
    ],
    [curveEdge(["kernel_card", "out"], ["topology_card", "points"]), curveEdge(["topology_card", "out"], ["geometry_card", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
  );
}
const compiled = (source: string, options: Parameters<typeof graph>[1] = {}) =>
  compileCurveGraph(graph(source, options), 64, ["depth", "normal", "shadow"].map((portId) => ({ nodeId: "render_shot", portId })));
const drawsOf = (plan: ReturnType<typeof compileCurveGraph>): DrawPassDescriptor[] =>
  plan.passes.filter((pass) => pass.kind === "draw" && pass.nodeId === "render_shot" && /:0$/.test(pass.id)) as DrawPassDescriptor[];
const textOf = (plan: ReturnType<typeof compileCurveGraph>, id: string): string => String(drawsOf(plan).find((pass) => pass.id === id)?.shader);
/** The geometry's draw in each sweep that asks where a surface is, and in each pass that runs its material. */
const SWEEPS = ["render_shot#render_shot:shadow:0:0", "render_shot#render_shot:depthOut:0", "render_shot#render_shot:ao:depth:0"];
const SHADED = ["render_shot#render_shot:scene:0", "render_shot#render_shot:gbuffer:0", "render_shot#render_shot:gbuffer:shadow:0"];

describe("T1910b: a material that declares no coverage is drawn by the programs it always was", () => {
  it("its sweeps are the position-only depth programs, though its surface() discards", () => {
    const plan = compiled(SURFACE);
    expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(drawsOf(plan).map((pass) => pass.id)).toEqual(expect.arrayContaining([...SWEEPS, ...SHADED]));
    /* The light's sweep: the grid's own depth program, to the byte, with nothing of the material in it. */
    expect(textOf(plan, "render_shot#render_shot:shadow:0:0")).toBe(String(shadowSurfaceWgsl({})));
    for (const id of SWEEPS) expect([id, /SurfaceIn|discard/.test(textOf(plan, id))]).toEqual([id, false]);
    for (const id of SWEEPS) expect([id, drawsOf(plan).find((pass) => pass.id === id)?.sharedBinding]).toEqual([id, undefined]);
  });

  it("and declaring one adds one test to each pass that shades, and nothing else", () => {
    const whole = compiled(SURFACE);
    const cut = compiled(`${COVERAGE}${SURFACE}`);
    expect(cut.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    /* The same passes in the same order: a cut is no extra pass. */
    expect(cut.passes.map((pass) => pass.id)).toEqual(whole.passes.map((pass) => pass.id));
    for (const id of SHADED) {
      const text = textOf(cut, id);
      const call = /\n {2}\/\* T1910b: [^\n]*\n {2}if \(coverage\(surfaceIn, Params\(0\.0\)\) < 0\.5\) \{ discard; \}/;
      expect([id, call.test(text)]).toEqual([id, true]);
      /* Take the author's function and the generator's one call out, and it is the other material's text. */
      expect([id, text.replace(call, "").replace(COVERAGE, "") === textOf(whole, id)]).toEqual([id, true]);
    }
  });
});

describe("T1910b: a material that declares coverage is swept through its own program", () => {
  it("every sweep runs the coverage and not the surface, and binds what the material's own draws bind", () => {
    const plan = compiled(`${COVERAGE}${SURFACE}`);
    /* The Normal layer: the material's draw with no light bound. */
    const lit = drawsOf(plan).find((pass) => pass.id === "render_shot#render_shot:gbuffer:0");
    for (const id of SWEEPS) {
      const pass = drawsOf(plan).find((entry) => entry.id === id);
      const text = String(pass?.shader);
      expect([id, /if \(coverage\(surfaceIn, Params\(0\.0\)\) < 0\.5\) \{ discard; \}/.test(text)]).toEqual([id, true]);
      /* The author's surface() is declared (it is their module) and never called. */
      expect([id, /= surface\(surfaceIn/.test(text)]).toEqual([id, false]);
      expect([id, pass?.buffers]).toEqual([id, lit?.buffers]);
      expect([id, pass?.sharedBinding, pass?.vertexCount]).toEqual([id, lit?.sharedBinding, lit?.vertexCount]);
      /* A sweep binds no light, no map of a light and no occlusion. */
      expect([id, /shadowMap|occlusionMap|light0/.test(text)]).toEqual([id, false]);
    }
  });

  it("a coverage with another signature is refused on the material, by name", () => {
    const plan = compiled(`fn coverage(x: f32) -> f32 { return x; }\n${SURFACE}`);
    const said = plan.diagnostics.filter((entry) => entry.code === "node.materialWgsl.source");
    expect(said.map((entry) => [entry.severity, entry.nodeId])).toEqual([["error", "material_card"]]);
    expect(said[0]?.message).toContain("fn coverage(s: SurfaceIn, p: Params) -> f32");
  });

  it("on Lines the cut is the picture's alone, and that is said", () => {
    const plan = compiled(`${COVERAGE}${SURFACE}`, { mode: "lines", render: { normalOutput: false, shadowOutput: false } });
    expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    expect(plan.diagnostics.filter((entry) => entry.code === "node.scene.coverageLines").map((entry) => [entry.severity, entry.nodeId])).toEqual([["warning", "render_shot"]]);
    /* The picture is cut; the light's sweep is the line program, which carries no material. */
    expect(/coverage\(surfaceIn/.test(textOf(plan, "render_shot#render_shot:scene:0"))).toBe(true);
    expect(/coverage/.test(textOf(plan, "render_shot#render_shot:shadow:0:0"))).toBe(false);
    /* Without a coverage nothing is said. */
    expect(compiled(SURFACE, { mode: "lines", render: { normalOutput: false, shadowOutput: false } }).diagnostics.filter((entry) => entry.code === "node.scene.coverageLines")).toEqual([]);
  });
});
