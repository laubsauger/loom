import { describe, expect, it } from "vitest";

import type { DispatchPassDescriptor, DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { compileCurveGraph, curveEdge, curveGraph, curveNode, authoredPoints } from "./curve-test-support.ts";
import { readScatter, SCATTER_ANISOTROPY_LIMIT } from "./material-scatter.ts";

/**
 * T2003b — MATERIAL · SCATTER in the plan: where it is refused, what its pass and its draw bind
 * and read, and that its values are values. The pictures (the phase, the shadow at the centre, two lights,
 * Tint, Emission, Transparent, Spherical) are `scene-scatter.gpu.test.ts`.
 */

interface Case {
  readonly geometry?: Record<string, unknown>;
  readonly material?: Record<string, unknown>;
  readonly render?: Record<string, unknown>;
  readonly projector?: boolean;
}
function graph(options: Case = {}) {
  return curveGraph(
    [
      authoredPoints("kernel_fog", [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]], [{ name: "tip", type: "vec3f", values: [[0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]] }]).node,
      curveNode("topology_fog", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
      curveNode("material_fog", "materialScatter", options.material ?? {}),
      curveNode("geometry_fog", "geometry", { mode: "points", material: "material_fog", blend: "additive", ...options.geometry }),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
      curveNode("light_key", "light", { kind: "spot", position: [0, 3, 0], direction: [0, -1, 0], shadows: true }),
      curveNode("light_fill", "light", { kind: "directional" }),
      ...(options.projector === true ? [curveNode("projector_logo", "projector", {})] : []),
      curveNode("render_shot", "render", {
        scenes: "geometry_fog",
        camera: "camera_shot",
        lights: "light_key light_fill",
        ...(options.projector === true ? { projectors: "projector_logo" } : {}),
        ...options.render,
      }),
      curveNode("output_probe", "output"),
    ],
    [curveEdge(["kernel_fog", "out"], ["topology_fog", "points"]), curveEdge(["topology_fog", "out"], ["geometry_fog", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
  );
}
const said = (plan: ReturnType<typeof compileCurveGraph>, severity: "error" | "warning"): string =>
  plan.diagnostics.filter((entry) => entry.severity === severity).map((entry) => `${entry.code}: ${entry.message}`).join(" | ");
const litDraw = (plan: ReturnType<typeof compileCurveGraph>): DrawPassDescriptor | undefined =>
  plan.passes.find((pass) => pass.kind === "draw" && pass.id.includes("render_shot:scene:")) as DrawPassDescriptor | undefined;
const scatterPass = (plan: ReturnType<typeof compileCurveGraph>): DispatchPassDescriptor | undefined =>
  plan.passes.find((pass) => pass.kind === "dispatch" && pass.id.endsWith(":scatter")) as DispatchPassDescriptor | undefined;

describe("T2003b: the Scatter model in the plan", () => {
  it("lights each point once, in a pass before the draw, through the casting light's map at its place; the draw reads it", () => {
    const plan = compileCurveGraph(graph({ material: { anisotropy: 0.6, density: 0.25, emission: [1, 1, 1, 1], emissionStrength: 2 }, render: { ambientOcclusion: true } }), 64);
    expect(said(plan, "error")).toBe("");
    const lit = litDraw(plan);
    const pass = scatterPass(plan);
    expect(pass?.kind).toBe("dispatch");
    /* Before the draw, and once a point: 4 points, one workgroup. */
    const ids = plan.passes.map((each) => each.id);
    expect(ids.indexOf(pass?.id ?? "")).toBeLessThan(ids.indexOf(lit?.id ?? ""));
    expect(pass?.kind === "dispatch" ? pass.workgroups : undefined).toEqual([1, 1, 1]);
    const light = String(pass?.shader);
    /* The spot's map is looked up at the point's place, and both lights are in the sum. */
    expect(light).toContain("let lightToFragment = centre - params.shadow0Light.xyz;");
    expect(light.split("scattered += radiance").length - 1).toBe(2);
    expect(light).toContain("scatterLights[index] = vec4f(scatterAt(positions[index]), 0.0);");
    expect(pass?.uniforms?.["scatter"]).toEqual([0.6, 0.25, 0, 0]);
    expect(pass?.uniforms?.["points"]).toBe(4);
    expect((pass?.textures ?? []).map((texture) => texture.binding)).toEqual(["shadowMap0"]);
    /* The draw reads it in the vertex stage and has no light, no map and no occlusion of its own. */
    const text = String(lit?.shader);
    const vertex = text.slice(text.indexOf("@vertex"), text.indexOf("@fragment"));
    expect(vertex).toContain("out.scatter = scatterLights[instance].rgb;");
    expect(text).not.toContain("lightMeta");
    expect(text).not.toContain("shadowMap");
    expect(text).not.toContain("occlusionMap");
    expect(text.slice(text.indexOf("@fragment"))).toContain("input.scatter");
    expect((lit?.textures ?? []).map((texture) => texture.binding)).toEqual([]);
    /* Both read one buffer: the pass writes it, the draw reads it. */
    const written = pass?.buffers?.find((buffer) => buffer.binding === "scatterLights")?.resourceId;
    expect(written).toBeDefined();
    expect(lit?.buffers?.find((buffer) => buffer.binding === "scatterLights")?.resourceId).toBe(written);
    /* Emission white times 2, as light. */
    expect(lit?.uniforms?.["emission"]).toEqual([2, 2, 2, 0]);
  });

  it("with Spherical the pass also writes the way the light arrives from, which the draw turns to the screen", () => {
    const plan = compileCurveGraph(graph({ geometry: { spherical: true } }), 64);
    expect(String(scatterPass(plan)?.shader)).toContain("scatterLights[2u * index + 1u] = vec4f(toward, 0.0);");
    expect(String(litDraw(plan)?.shader)).toContain("out.litFrom = vec2f(dot(toward, params.billboardRight.xyz), dot(toward, params.billboardUp.xyz));");
  });

  it("every value of the model is a value: changing one changes no shader text", () => {
    const text = (material: Record<string, unknown>): string => {
      const plan = compileCurveGraph(graph({ material }), 64);
      return `${String(scatterPass(plan)?.shader)}${String(litDraw(plan)?.shader)}`;
    };
    expect(text({ color: [1, 0, 0, 1], anisotropy: -0.4, density: 3, emission: [0, 1, 0, 1], emissionStrength: 5 })).toBe(text({}));
  });

  it("is refused by name on a geometry that is not points: primitive instances, a beam, a surface", () => {
    for (const [geometry, drawn] of [
      [{ mode: "instances", shape: "box" }, "primitive instances"],
      [{ mode: "beam", endpoint: "tip" }, "a beam"],
      [{ mode: "surface", blend: "opaque" }, "a surface"],
    ] as const) {
      const errors = said(compileCurveGraph(graph({ geometry }), 64), "error");
      expect(errors).toContain("node.scene.scatter");
      expect(errors).toContain(`is ${drawn} and wears a Material · Scatter`);
    }
  });

  it("says that a Projector does not light it, and binds none", () => {
    const plan = compileCurveGraph(graph({ projector: true }), 64);
    expect(said(plan, "warning")).toContain("node.scene.scatterProjectors");
    expect(String(litDraw(plan)?.shader)).not.toContain("projector");
  });

  it("clamps Anisotropy short of a delta and holds Density and Emission Strength at 0 or more", () => {
    expect(readScatter({ anisotropy: 2, density: -1, emissionStrength: -3 })).toEqual({ anisotropy: SCATTER_ANISOTROPY_LIMIT, density: 0, emission: [0, 0, 0] });
    expect(readScatter({ anisotropy: -2 }).anisotropy).toBe(-SCATTER_ANISOTROPY_LIMIT);
    expect(readScatter({})).toEqual({ anisotropy: 0, density: 1, emission: [0, 0, 0] });
  });
});
