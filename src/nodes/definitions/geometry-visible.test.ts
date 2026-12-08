import { describe, expect, it } from "vitest";

import { isUniformOnlyChange } from "../../compiler/index.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import { samePassStructure, type PassDescriptor } from "../../runtime/backend/plan.ts";
import { authoredPoints, compileCurveGraph, curveEdge, curveGraph, curveNode } from "./curve-test-support.ts";

/**
 * T2034b — A GEOMETRY'S VISIBLE IS A VALUE, AND OFF IT IS IN NO PICTURE, at the plan (no GPU).
 *
 * Why it matters: a look on a body nobody is in must vanish from the stage without a rebuild
 * (a rebuild is a hitch in front of an audience), and from EVERY picture the Render makes, or
 * the absent performer is still there as a shadow, a reflection in the floor, a silhouette in
 * the Depth output a later pass composites by. The pictures themselves are
 * `tooling/offline-render-absent.gpu.test.ts`'s, on Dawn; here the claim is made of every kind
 * of draw at once: with one geometry not Visible,
 *
 *  - the plan is the visible plan in everything but `skip` flags (same passes, texts, bindings),
 *    so turning it is a values-only change;
 *  - NO draw that is still made reads that geometry's points, in any target;
 *  - every draw that was made of the OTHER geometries is still made.
 */

type Vec3 = readonly [number, number, number];
const QUAD: ReadonlyArray<Vec3> = [[-1, 0, 0], [1, 0, 0], [-1, 1, 0], [1, 1, 0]];
const FLOOR: ReadonlyArray<Vec3> = [[-3, 0, -3], [3, 0, -3], [-3, 0, 3], [3, 0, 3]];

/** The subject's chain and Geometry, by the kind of draw it is. Its points come from `kernel_subject` in every case. */
const SUBJECTS: Record<string, { readonly topology?: Record<string, unknown>; readonly geometry: Record<string, unknown> }> = {
  surface: { topology: { connectivity: "grid", cols: 2, rows: 2 }, geometry: { mode: "surface", material: "material_matte" } },
  "glass surface": { topology: { connectivity: "grid", cols: 2, rows: 2 }, geometry: { mode: "surface", material: "material_glass" } },
  "additive surface": { topology: { connectivity: "grid", cols: 2, rows: 2 }, geometry: { mode: "surface", material: "material_matte", blend: "additive" } },
  lines: { topology: { connectivity: "strips", cols: 2, rows: 2 }, geometry: { mode: "lines", material: "material_matte", scale: 0.1 } },
  instances: { geometry: { mode: "instances", material: "material_matte", scale: 0.2 } },
  points: { geometry: { mode: "points", material: "material_matte", scale: 0.2 } },
  "transparent points": { geometry: { mode: "points", material: "material_matte", scale: 0.2, blend: "transparent" } },
};

function scene(kind: string, visible: boolean) {
  const subject = SUBJECTS[kind]!;
  const nodes: GraphNode[] = [
    authoredPoints("kernel_floor", FLOOR).node,
    curveNode("topology_floor", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("geometry_floor", "geometry", { mode: "surface", material: "material_floor" }),
    authoredPoints("kernel_other", QUAD).node,
    curveNode("geometry_other", "geometry", { mode: "instances", material: "material_matte", scale: 0.2 }),
    authoredPoints("kernel_subject", QUAD).node,
    ...(subject.topology === undefined ? [] : [curveNode("topology_subject", "pointTopology", subject.topology)]),
    curveNode("geometry_subject", "geometry", { ...subject.geometry, ...(visible ? {} : { visible: false }) }),
    curveNode("material_matte", "materialPhong", { color: [1, 1, 1, 1] }),
    curveNode("material_floor", "materialPhong", { color: [1, 1, 1, 1], mirrorPlane: true }),
    curveNode("material_glass", "materialGlass", {}),
    curveNode("camera_shot", "camera", { eye: [0, 2, 6], lookAt: [0, 0.5, 0] }),
    curveNode("light_sun", "light", { kind: "directional", direction: [-1, -1, -1], shadows: true, shadowExtent: 4 }),
    curveNode("light_lamp", "light", { kind: "point", position: [0, 3, 0], shadows: true, shadowExtent: 8 }),
    curveNode("render_shot", "render", {
      scenes: "geometry_floor geometry_other geometry_subject",
      camera: "camera_shot",
      lights: "light_sun light_lamp",
      mirrorPlane: true,
      depthOutput: true,
      lightDepthOutput: true,
      normalOutput: true,
      albedoOutput: true,
      shadowOutput: true,
      ambientOcclusion: true,
    }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_floor", "out"], ["topology_floor", "points"]),
    curveEdge(["topology_floor", "out"], ["geometry_floor", "points"]),
    curveEdge(["kernel_other", "out"], ["geometry_other", "points"]),
    ...(subject.topology === undefined
      ? [curveEdge(["kernel_subject", "out"], ["geometry_subject", "points"])]
      : [curveEdge(["kernel_subject", "out"], ["topology_subject", "points"]), curveEdge(["topology_subject", "out"], ["geometry_subject", "points"])]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

const PORTS = ["depth", "normal", "albedo"].map((portId) => ({ nodeId: "render_shot", portId }));
const compile = (kind: string, visible: boolean) => {
  const plan = compileCurveGraph(scene(kind, visible), 64, PORTS);
  expect(plan.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  return plan;
};
type Draw = Extract<PassDescriptor, { kind: "draw" }>;
const drawsOf = (plan: { readonly passes: ReadonlyArray<PassDescriptor> }): Draw[] => plan.passes.filter((pass): pass is Draw => pass.kind === "draw");
const reads = (pass: Draw, kernel: string): boolean => (pass.buffers ?? []).some((binding) => binding.resourceId.includes(kernel));
const made = (plan: { readonly passes: ReadonlyArray<PassDescriptor> }, kernel: string): string[] => drawsOf(plan).filter((pass) => pass.skip !== true && reads(pass, kernel)).map((pass) => pass.id);

describe("T2034b: a Geometry that is not Visible is in no picture, and turning it rebuilds nothing", () => {
  for (const kind of Object.keys(SUBJECTS)) {
    it(`${kind}: no draw still made reads its points, the other geometries' draws are all still made, and the plan is otherwise the visible one`, () => {
      const shown = compile(kind, true);
      const hidden = compile(kind, false);
      // The fixture draws the subject in more than the camera's colour (sweeps, the mirror, layers), or the claim below is thin.
      const targets = new Set(drawsOf(shown).filter((pass) => reads(pass, "kernel_subject")).map((pass) => pass.target));
      expect(targets.size).toBeGreaterThanOrEqual(kind === "surface" || kind === "instances" || kind === "lines" ? 4 : 2);
      expect(made(hidden, "kernel_subject")).toEqual([]);
      expect(made(hidden, "kernel_other")).toEqual(made(shown, "kernel_other"));
      expect(made(hidden, "kernel_floor")).toEqual(made(shown, "kernel_floor"));
      // Everything that reads no geometry at all (clears, far plates, pyramids, composites) is made as before.
      const neither = (plan: typeof shown): string[] => drawsOf(plan).filter((pass) => pass.skip !== true && !reads(pass, "kernel_subject")).map((pass) => pass.id);
      expect(neither(hidden)).toEqual(neither(shown));
      // The same passes, with the same structure: a value moved, nothing else.
      expect(hidden.passes.map((pass) => pass.id)).toEqual(shown.passes.map((pass) => pass.id));
      expect(hidden.passes.filter((pass, index) => !samePassStructure(pass, shown.passes[index]!)).map((pass) => pass.id)).toEqual([]);
      expect(isUniformOnlyChange(shown, hidden)).toBe(true);
    });
  }
});
