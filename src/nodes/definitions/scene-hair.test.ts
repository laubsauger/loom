import { describe, expect, it } from "vitest";

import type { DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { hairLight, hairNumbers, lineHash, type Vec3 } from "../../points/lines.ts";
import { authoredPoints, compileCurveGraph, curveEdge, curveGraph, curveNode, mappedTo } from "./curve-test-support.ts";
import { HAIR_DEFAULTS, hairUniforms, readHair } from "./material-hair.ts";

/**
 * T1889b slice 3 — MATERIAL · HAIR and what a line's points carry: what is refused, what
 * reaches the plan, and the CPU reference's own arithmetic. The pictures are
 * `scene-hair.gpu.test.ts`.
 */

const LINE: ReadonlyArray<Vec3> = [[-0.5, 0, 0], [0, 0, 0], [0.5, 0, 0]];
const EXTRAS = [
  { name: "body", type: "vec3f" as const, values: LINE.map(() => [0, 1, 0]) },
  { name: "depth", type: "f32" as const, values: [0, 0.5, 1] },
  { name: "number", type: "f32" as const, values: [7, 7, 7] },
];

interface Case {
  readonly mode?: string;
  readonly geometry?: Record<string, unknown>;
  readonly material?: readonly [string, Record<string, unknown>?];
  readonly light?: Record<string, unknown>;
  readonly render?: Record<string, unknown>;
}
function graph(options: Case = {}) {
  const lines = (options.mode ?? "lines") === "lines";
  return curveGraph(
    [
      authoredPoints("kernel_lines", LINE, EXTRAS).node,
      curveNode("topology_lines", "pointTopology", lines ? { connectivity: "strips", cols: 3, rows: 1 } : { connectivity: "grid", cols: 3, rows: 1 }),
      curveNode("material_coat", options.material?.[0] ?? "materialHair", options.material?.[1] ?? {}),
      curveNode("geometry_lines", "geometry", { mode: options.mode ?? "lines", material: "material_coat", ...options.geometry }),
      curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }),
      curveNode("light_key", "light", { kind: "directional", ...options.light }),
      curveNode("render_shot", "render", { scenes: "geometry_lines", camera: "camera_shot", lights: "light_key", ...options.render }),
      curveNode("output_probe", "output"),
    ],
    [curveEdge(["kernel_lines", "out"], ["topology_lines", "points"]), curveEdge(["topology_lines", "out"], ["geometry_lines", "points"]), curveEdge(["render_shot", "out"], ["output_probe", "input"])],
  );
}
const errorsOf = (plan: ReturnType<typeof compileCurveGraph>): string => plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => `${entry.code}: ${entry.message}`).join(" | ");
const litDraw = (plan: ReturnType<typeof compileCurveGraph>): DrawPassDescriptor | undefined =>
  plan.passes.find((pass) => pass.kind === "draw" && pass.id.includes("render_shot:scene:")) as DrawPassDescriptor | undefined;

describe("T1889b: the Hair model in the plan", () => {
  it("lights lines through the Render's light table, with its own rows and no occlusion map", () => {
    const plan = compileCurveGraph(graph({ material: ["materialHair", { shift: 6, wrap: 0.25 }], render: { ambientOcclusion: true } }), 64);
    expect(errorsOf(plan)).toBe("");
    const lit = litDraw(plan);
    const text = String(lit?.shader);
    expect(text).toContain("let hairPrimary");
    /* A Light that does not cast is a row of the table, walked by the same block. */
    expect(text).toContain("lightTable[0]");
    expect((lit?.uniforms?.["hairLobe"] as number[])[1]).toBeCloseTo((6 * Math.PI) / 180, 12);
    expect((lit?.uniforms?.["hairVary"] as number[])[3]).toBe(0.25);
    /* Screen-space occlusion is on for the Render and not read by this model. */
    expect(text).not.toContain("occlusionMap");
    expect((lit?.textures ?? []).map((texture) => texture.binding)).not.toContain("occlusionMap");
  });

  it("Shadow: Attenuated reads a casting light's map by depth; Hard by the compare every surface makes", () => {
    const text = (shadow: string): string => String(litDraw(compileCurveGraph(graph({ material: ["materialHair", { shadow }], light: { shadows: true } }), 64))?.shader);
    expect(text("attenuated")).toContain("exp(-params.hairShade.w * max(sc.z - bias - stored, 0.0)");
    expect(text("hard")).not.toContain("params.hairShade.w * max");
    expect(text("hard")).toContain("sc.z - bias > stored");
    expect(text("attenuated")).not.toContain("sc.z - bias > stored");
  });

  it("every value of the model is a value: changing one changes no shader text", () => {
    const text = (parameters: Record<string, unknown>): string => String(litDraw(compileCurveGraph(graph({ material: ["materialHair", parameters] }), 64))?.shader);
    expect(text({ color: [1, 0, 0, 1], roughness: 0.1, shift: 9, specular: 3, scatter: 0.5, wrap: 1, rootShade: 0, colorVariation: 1, shadowAbsorption: 5 })).toBe(text({}));
  });

  it("what the points carry is bound by name, from the one buffer, and a depth sweep reads none of what a material reads", () => {
    const geometry = { shadeNormal: mappedTo("body", [0, 0, 0]), occlusion: mappedTo("depth", 1), lineAlong: mappedTo("depth", 0), lineId: mappedTo("number", 0) };
    const plan = compileCurveGraph(graph({ geometry, render: { ambientOcclusion: true }, light: { shadows: true } }), 64);
    expect(errorsOf(plan)).toBe("");
    const lit = litDraw(plan);
    const text = String(lit?.shader);
    for (const accessor of ["fn linePointShadeNormal(", "fn linePointOcclusion(", "fn linePointAlong(", "fn linePointId("]) expect([accessor, text.includes(accessor)]).toEqual([accessor, true]);
    expect((lit?.buffers ?? []).filter((buffer) => buffer.binding.startsWith("packed")).length).toBe(1);
    const sweeps = plan.passes.filter((pass) => pass.kind === "draw" && pass.topology === "triangle-strip" && (pass.id.includes("shadow:") || pass.id.includes("ao:depth"))) as DrawPassDescriptor[];
    expect(sweeps.length).toBe(2);
    for (const sweep of sweeps) {
      const depth = String(sweep.shader);
      /* Where along and which line place it; the body's normal and its occlusion do not. */
      expect(depth).toContain("fn linePointAlong(");
      expect(depth).toContain("fn linePointId(");
      expect(depth).not.toContain("linePointShadeNormal");
      expect(depth).not.toContain("linePointOcclusion");
    }
  });

  it("the Lines geometry's own tile is lit by the model too", () => {
    const plan = compileCurveGraph(graph(), 64, [{ nodeId: "geometry_lines", portId: "out" }]);
    const row = plan.outputs.find((output) => output.resourceId === "preview:scene:geometry_lines:out");
    const object = (row?.synthesis?.passes ?? []).find((pass) => pass.id.includes("#scenePreview:")) as DrawPassDescriptor | undefined;
    expect(String(object?.shader)).toContain("let hairPrimary");
    /* The Root Color is authored for the display (0.35) and handed over as light (0.10); the extent as it is. */
    const root = object?.uniforms?.["hairRoot"] as number[];
    expect(root[0]).toBeCloseTo(((0.35 + 0.055) / 1.055) ** 2.4, 6);
    expect(root[3]).toBe(HAIR_DEFAULTS.rootExtent);
  });
});

describe("T1889b slice 6: Lobes in the plan", () => {
  const text = (parameters: Record<string, unknown>, light: Record<string, unknown> = {}): string => String(litDraw(compileCurveGraph(graph({ material: ["materialHair", parameters], light }), 64))?.shader);
  const rows = (parameters: Record<string, unknown>): string[] => Object.keys(litDraw(compileCurveGraph(graph({ material: ["materialHair", parameters] }), 64))?.uniforms ?? {}).filter((key) => key.startsWith("hair"));

  it("Primary is the text the model had: no lobe that is not asked for is in it", () => {
    expect(text({ lobes: "primary" })).toBe(text({}));
    for (const term of ["hairMore", "hairGlint", "hairShadeTint", "hairCosD"]) expect([term, text({}).includes(term)]).toEqual([term, false]);
    expect(rows({})).toEqual(["hairRoot", "hairTip", "hairLobe", "hairVary", "hairShade"]);
  });

  it("Secondary adds the coloured glint and the shade colour; Full adds the light through, and only Full", () => {
    const secondary = text({ lobes: "secondary" });
    const full = text({ lobes: "full" });
    expect(secondary).toContain("exp(17.0 * hairCosPhi - 16.78)");
    expect(secondary).toContain("hairShadeTint = pow(");
    expect(secondary).not.toContain("exp(-3.65 * hairCosPhi - 3.98)");
    expect(full).toContain("exp(-3.65 * hairCosPhi - 3.98)");
    expect(rows({ lobes: "full", secondary: 2, backlit: 3, shadeColor: 0.5 })).toContain("hairMore");
    expect(litDraw(compileCurveGraph(graph({ material: ["materialHair", { lobes: "full", secondary: 2, backlit: 3, shadeColor: 0.5 }] }), 64))?.uniforms?.["hairMore"]).toEqual([2, 3, 0.5, 0]);
    /* Their strengths are values. */
    expect(text({ lobes: "full", secondary: 2, backlit: 3, shadeColor: 0.5 })).toBe(full);
  });

  it("the shade colour reads a casting light's shadow, and the Geometry's occlusion alone under a light that casts none", () => {
    expect(text({ lobes: "secondary" }, { shadows: true })).toContain("clamp(shadow * lineLight, 0.0, 1.0)");
    expect(text({ lobes: "secondary" })).toContain("clamp(lineLight, 0.0, 1.0)");
  });

  it("a point light's map is read by depth too under Shadow: Attenuated", () => {
    const point = text({}, { kind: "point", shadows: true });
    expect(point).toContain("exp(-params.hairShade.w * max(current - bias - stored, 0.0) * params.shadow0Light.w)");
    expect(text({ shadow: "hard" }, { kind: "point", shadows: true })).toContain("select(1.0, 0.0, current - bias > stored)");
  });
});

describe("T1889b: what is refused, by name", () => {
  it("the Hair model on a surface, and on primitive instances", () => {
    expect(errorsOf(compileCurveGraph(graph({ mode: "surface" }), 64))).toMatch(/node\.scene\.hair: .*is a surface and wears a Material · Hair, which lights lines/);
    expect(errorsOf(compileCurveGraph(graph({ mode: "instances" }), 64))).toMatch(/node\.scene\.hair: .*is primitive instances and wears a Material · Hair/);
    expect(errorsOf(compileCurveGraph(graph({ mode: "points" }), 64))).toMatch(/node\.scene\.hair: .*is points and wears a Material · Hair/);
  });

  it("Material · WGSL with Model: Hair is the same model, refused the same way off lines", () => {
    const source = "fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  return surfaceDefaults(s);\n}";
    expect(errorsOf(compileCurveGraph(graph({ material: ["materialWgsl", { model: "hair", source }] }), 64))).toBe("");
    expect(errorsOf(compileCurveGraph(graph({ mode: "surface", material: ["materialWgsl", { model: "hair", source }] }), 64))).toMatch(/node\.scene\.hair/);
  });

  it("a line's map on a geometry that is not lines", () => {
    for (const [key, attribute] of [["shadeNormal", "body"], ["occlusion", "depth"], ["lineAlong", "depth"], ["lineId", "number"], ["lineTangent", "body"]] as const) {
      const refused = errorsOf(compileCurveGraph(graph({ mode: "surface", material: ["materialPbr"], geometry: { [key]: mappedTo(attribute, 0) } }), 64));
      expect([key, /node\.parameter\.map: .*is read along a line \(Mode: Lines\)/.test(refused)]).toEqual([key, true]);
    }
  });

  it("a map of the wrong type, with what it provides", () => {
    expect(errorsOf(compileCurveGraph(graph({ geometry: { shadeNormal: mappedTo("depth", [0, 0, 0]) } }), 64))).toMatch(/node\.parameter\.map: .*shadeNormal/);
    expect(errorsOf(compileCurveGraph(graph({ geometry: { occlusion: mappedTo("body", 1) } }), 64))).toMatch(/node\.parameter\.map: .*occlusion maps vec3f attribute "body" and needs a channel/);
    expect(errorsOf(compileCurveGraph(graph({ geometry: { occlusion: mappedTo("body", 1, "y") } }), 64))).toBe("");
  });
});

describe("T1889b: the model's parameters, one reader", () => {
  it("an unset parameter is its default, and a value is clamped where the schema bounds it", () => {
    const defaults = readHair({});
    expect(defaults.shift).toBe(3);
    expect(defaults.shadow).toBe("attenuated");
    expect(defaults.rootColor).toEqual([0.35, 0.35, 0.35]);
    const pushed = readHair({ wrap: 4, shift: -90, rootShade: -1, shadow: "hard", specular: 7 });
    expect([pushed.wrap, pushed.shift, pushed.rootShade, pushed.shadow, pushed.specular]).toEqual([1, -20, 0, "hard", 7]);
  });

  it("the uniform rows are the block the shader declares, the shift in radians", () => {
    const rows = hairUniforms({ kind: "material", model: "hair", baseColor: [1, 1, 1, 1], specularColor: [1, 1, 1], shininess: 32, metallic: 0, roughness: 0.3, maps: {}, hair: readHair({ shift: 18 }) });
    expect(Object.keys(rows)).toEqual(["hairRoot", "hairTip", "hairLobe", "hairVary", "hairShade"]);
    expect(rows["hairLobe"]?.[1]).toBeCloseTo(Math.PI / 10, 12);
    for (const row of Object.values(rows)) expect(row.length).toBe(4);
  });
});

const unitOf = (v: Vec3): Vec3 => {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
};

describe("T1889b: the CPU reference of the model", () => {
  const lobe = { roughness: 0.3, shift: 0, specular: 1, scatter: 1, wrap: 0.5 };
  const X: Vec3 = [1, 0, 0];
  const Z: Vec3 = [0, 0, 1];

  it("the primary lobe at its peak, by hand: the Gaussian's height × ¼ × the head-on Fresnel × 2", () => {
    /* Light and view both across the fiber and together: sin θ are 0, the half angle is 0, cos(half φ) is 1. */
    const [value] = hairLight(X, Z, Z, Z, [0, 0, 0], { ...lobe, scatter: 0 });
    const height = 1 / (2.50662827 * 0.09);
    /* To five places: the guard under the square root (1e-4) is in the reference as it is in the shader. */
    expect(value).toBeCloseTo(height * 0.25 * 0.0465 * 2, 5);
    /* Grazing, the Fresnel term is whole: light from behind the fiber, the view opposite. */
    const [grazing] = hairLight(X, [0, 0, -1], Z, Z, [0, 0, 0], { ...lobe, scatter: 0 });
    /* Round the fiber the two are opposite: cos(half φ) is 0 but for the guard under its square
       root, and next to no light comes off the surface that way though the Fresnel term is whole. */
    expect(grazing).toBeLessThan(0.02);
    expect(grazing).toBeLessThan(value / 5);
  });

  it("the highlight is where sin θ_light + sin θ_view is twice the shift, and a positive shift is toward the first point", () => {
    const at = (tilt: number, shift: number): number => hairLight([Math.cos(tilt), 0, -Math.sin(tilt)], Z, Z, Z, [0, 0, 0], { ...lobe, scatter: 0, roughness: 0.2, shift })[0];
    /* A fiber tilted by t toward the viewer's far side has both sines at −sin t. Peak: −2 sin t = 2 × shift... */
    const shift = 0.05;
    const tilts = Array.from({ length: 201 }, (_, k) => -0.2 + k * 0.002);
    const peak = tilts.reduce((best, tilt) => (at(tilt, shift) > at(best, shift) ? tilt : best), 0);
    expect(Math.sin(peak)).toBeCloseTo(-shift, 2);
    expect(at(0, 0)).toBeGreaterThan(at(0.1, 0));
  });

  it("the diffuse term: the wrapped body-form lambert, a third Kajiya", () => {
    const diffuse = (normal: Vec3, toLight: Vec3, wrap: number): number => hairLight(X, toLight, Z, normal, [1, 1, 1], { ...lobe, specular: 0, wrap })[0];
    /* Facing the light across the fiber: lambert (1 + w) ÷ (1 + w)², Kajiya 1. */
    expect(diffuse(Z, Z, 0)).toBeCloseTo(1, 12);
    expect(diffuse(Z, Z, 0.5)).toBeCloseTo(1 / 1.5 + (1 - 1 / 1.5) * 0.33, 12);
    /* Turned from the light with no wrap: no lambert, a third of Kajiya. */
    expect(diffuse([0, 0, -1], Z, 0)).toBeCloseTo(0.33, 12);
    /* A fiber ALONG the light: Kajiya is 0, and a normal that faces it leaves two thirds of the lambert. */
    expect(diffuse(X, X, 0)).toBeCloseTo(0.67, 12);
  });

  it("a line thinner than its pixel has a wider highlight of the same sum", () => {
    const at = (x: number, thin: number): number => hairLight(X, unitOf([x, 0, 1]), Z, Z, [0, 0, 0], { ...lobe, scatter: 0, thin })[0];
    /* At its peak a lobe twice as wide is half as high. */
    expect(at(0, 0) / at(0, 1)).toBeCloseTo(0.5, 3);
    expect(at(0, 0.5) / at(0, 1)).toBeCloseTo(1 / 1.5, 3);
    /* And off the peak it is the brighter one. */
    expect(at(0.3, 0)).toBeGreaterThan(at(0.3, 1));
  });

  it("slice 6: the secondary lobe is on the other side of the primary and takes the fiber's colour; the light through needs a clear body", () => {
    const peak = (lobes: "secondary" | undefined, strengths: Record<string, number>): number => {
      const tilts = Array.from({ length: 401 }, (_, k) => -0.4 + k * 0.002);
      const at = (tilt: number): number => hairLight([Math.cos(tilt), 0, -Math.sin(tilt)], Z, Z, Z, [1, 1, 1], { ...lobe, scatter: 0, roughness: 0.2, shift: 0.05, ...(lobes === undefined ? {} : { lobes }), ...strengths })[0];
      return tilts.reduce((best, tilt) => (at(tilt) > at(best) ? tilt : best), 0);
    };
    /* Primary: sin θ's sum is +2 × shift (toward the first point). Secondary: −4 × shift. Each is −2 sin(tilt). */
    expect(Math.sin(peak(undefined, {}))).toBeCloseTo(-0.05, 2);
    expect(Math.sin(peak("secondary", { specular: 0 }))).toBeCloseTo(0.1, 2);
    const red = hairLight(X, Z, Z, Z, [1, 0.2, 0.2], { ...lobe, scatter: 0, specular: 0, lobes: "secondary" });
    expect(red[0]).toBeGreaterThan(red[1] * 3);
    /* Light from behind, through: all of it where the body's normal is across the light, none where it faces away. */
    const back: Vec3 = [0, 0, -1];
    const through = (normal: Vec3): number => hairLight(X, back, Z, normal, [1, 1, 1], { ...lobe, scatter: 0, specular: 0, secondary: 0, lobes: "full" })[0];
    expect(through([0, 1, 0])).toBeGreaterThan(0.01);
    expect(through([0, 0, 1])).toBe(0);
    /* And with Lobes: Secondary there is none. */
    expect(hairLight(X, back, Z, [0, 1, 0], [1, 1, 1], { ...lobe, scatter: 0, specular: 0, secondary: 0, lobes: "secondary" })[0]).toBe(0);
  });

  it("slice 6: Shade Color raises the fiber's chroma by the light that did not arrive, and is 1 in full light", () => {
    const pink: Vec3 = [1, 0.3, 0.5];
    const lit = hairLight(X, Z, Z, Z, pink, { ...lobe, specular: 0, secondary: 0, lobes: "secondary", lit: 1 });
    const plain = hairLight(X, Z, Z, Z, pink, { ...lobe, specular: 0 });
    for (const channel of [0, 1, 2]) expect(lit[channel]).toBeCloseTo(plain[channel] as number, 12);
    const shaded = hairLight(X, Z, Z, Z, pink, { ...lobe, specular: 0, secondary: 0, lobes: "secondary", lit: 0.3 });
    const luma = 0.2126 * 1 + 0.7152 * 0.3 + 0.0722 * 0.5;
    for (const channel of [0, 1, 2]) expect((shaded[channel] as number) / (plain[channel] as number)).toBeCloseTo(((pink[channel] as number) / luma) ** 0.7, 10);
    expect((shaded[0] as number) / (shaded[1] as number)).toBeGreaterThan((plain[0] as number) / (plain[1] as number) * 2);
  });

  it("a line's three numbers are its own and apart", () => {
    const [a, b, c] = hairNumbers(5);
    expect(a).toBe(lineHash(5));
    expect(new Set([a, b, c]).size).toBe(3);
    expect(hairNumbers(5)).toEqual(hairNumbers(5));
    expect(hairNumbers(6)).not.toEqual(hairNumbers(5));
  });
});
