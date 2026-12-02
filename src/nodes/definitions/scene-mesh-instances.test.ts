import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { geometryNode } from "./scene.ts";
import { meshFileInNode } from "./mesh-file-in.ts";
import { effectiveParameterSchema } from "../../domain/parameters/resolve.ts";
import { cubePrimitive, encodeFixtureGlb } from "../../domain/mesh/glb.fixture.ts";
import { prepareMesh } from "../../points/mesh.ts";
import { SURFACE_RESERVED_NAMES } from "../shaders/scene-render.wgsl.ts";
import { RESOLVE_WIDE_FROM } from "../shaders/instance-resolve.wgsl.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import type { DispatchPassDescriptor, DrawPassDescriptor } from "../../runtime/backend/plan.ts";
import { authoredPosition } from "../../runtime/backend/wgsl-source-map.ts";

/**
 * T1581b — mesh instancing at the definition (no GPU): what the Geometry says about itself,
 * where it refuses and in which words, and the SHAPE of what it emits — one resolve pass
 * the node owns, and draws that bind a buffer per producer whatever is mapped. What reaches
 * a pixel is `mesh-instances.gpu.test.ts`'s claim, on Dawn.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

const SETTINGS = {
  outputResolution: { width: 64, height: 64 },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
} as never;

const node = (id: string, type: string, parameters: Record<string, unknown>, label: string): GraphNode =>
  ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label }) as never;
const edge = (id: string, from: string, to: string, port: string) => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });
const mapped = (attribute: string, value: unknown, extra: Record<string, unknown> = {}) => ({
  mode: "map",
  bindings: { static: { kind: "static", value }, map: { kind: "map", attribute, ...extra } },
});

const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "place", type: "vec3f", default: [0, 0, 0] },
  { name: "orient", type: "vec4f", qualifier: "quaternion", default: [0, 0, 0, 1] },
  { name: "size", type: "f32", default: [1] },
  { name: "tint", type: "vec4f", qualifier: "color", default: [1, 1, 1, 1] },
  { name: "keep", type: "f32", default: [1] },
]);

interface Options {
  readonly geometry?: Record<string, unknown>;
  /** What feeds Shape Mesh: a mesh file, a plain grid (no normals), a cloud with normals and no triangles, or nothing. */
  readonly shape?: "mesh" | "grid" | "cloud" | "none";
  readonly material?: { readonly type: string; readonly parameters: Record<string, unknown> };
  readonly renders?: number;
  readonly render?: Record<string, unknown>;
}

function graph(options: Options = {}): GraphDocument {
  const shape = options.shape ?? "mesh";
  const renders = Array.from({ length: options.renders ?? 1 }, (_, index) => `shot${index}`);
  const nodes = [
    node("file", "meshFileIn", { vertices: 24, triangles: 12 }, "mesh_file"),
    node("grid", "pointGrid", { cols: 4, rows: 4 }, "grid_plain"),
    node(
      "cloud",
      "pointKernel",
      {
        capacity: 8,
        seed: 1,
        group: "",
        attributes: JSON.stringify([
          { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
          { name: "normal", type: "vec3f", qualifier: "direction", default: [0, 1, 0] },
        ]),
        kernel: "fn process(p: Point, ctx: PointCtx) -> Point { return p; }",
        value1: 0, value2: 0, value3: 0, value4: 0,
      },
      "kernel_cloud",
    ),
    node("pts", "pointKernel", { capacity: 16, seed: 1, group: "", attributes: ATTRIBUTES, kernel: "fn process(p: Point, ctx: PointCtx) -> Point { return p; }", value1: 0, value2: 0, value3: 0, value4: 0 }, "kernel_points"),
    ...(options.material === undefined ? [] : [node("mat", options.material.type, options.material.parameters, "material_worn")]),
    node("geo", "geometry", { mode: "instances", shape: "mesh", ...(options.material === undefined ? {} : { material: "material_worn" }), ...options.geometry }, "geometry_instances"),
    node("cam", "camera", {}, "camera_lens"),
    node("key", "light", { shadows: true }, "light_key"),
    ...renders.map((id) => node(id, "render", { scenes: "geometry_instances", camera: "camera_lens", lights: "light_key", normalOutput: true, ...options.render }, `render_${id}`)),
    ...(renders.length === 1 ? [] : [node("mix", "over", {}, "over_mix")]),
    node("out", "output", {}, "output_main"),
  ];
  const edges = [
    edge("e1", "pts", "geo", "points"),
    ...(shape === "none" ? [] : [edge("e2", shape === "mesh" ? "file" : shape, "geo", "mesh")]),
    ...renders.map((id, index) => edge(`r${index}`, id, renders.length === 1 ? "out" : "mix", renders.length === 1 ? "input" : `in${index + 1}`)),
    ...(renders.length === 1 ? [] : [edge("m1", "mix", "out", "input")]),
  ];
  return { revision: 1, nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])), edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])), groups: {} } as never;
}

const compile = (document: GraphDocument) =>
  compileGraph({ graph: document, settings: SETTINGS, registry, capabilities: CAPABILITIES, sinks: [{ nodeId: "shot0", portId: "normal", kind: "preview" as const }] } as never);

type Pass = DrawPassDescriptor | DispatchPassDescriptor;
const passesOf = (compiled: { passes: ReadonlyArray<unknown> }): Pass[] => (compiled.passes as Pass[]).map((pass) => ({ ...pass, id: pass.id.slice(pass.id.indexOf("#") + 1) }));
const errors = (compiled: { diagnostics: ReadonlyArray<{ severity: string; code: string; message: string }> }) => compiled.diagnostics.filter((d) => d.severity === "error");

describe("a Geometry drawing a mesh at every point (T1581b)", () => {
  it("defaults a mesh instance's Size to 1, never the primitives' 0.05 (O3)", () => {
    // The schema one placed node carries, through the one funnel (§T903).
    const sizeOf = (stored: Record<string, unknown>): unknown => (effectiveParameterSchema(geometryNode, stored)["scale"] as { default?: unknown }).default;
    expect(sizeOf({ mode: "instances", shape: "mesh" })).toBe(1);
    expect(sizeOf({ mode: "instances", shape: "box" })).toBe(0.05);
    expect(sizeOf({ mode: "instances" })).toBe(0.05);
    expect(sizeOf({ mode: "surface", shape: "mesh" })).toBe(0.05);
    expect(sizeOf({})).toBe(0.05);
    // Nothing else about the schema differs: same keys, in the same order.
    expect(Object.keys(effectiveParameterSchema(geometryNode, { mode: "instances", shape: "mesh" }))).toEqual(Object.keys(effectiveParameterSchema(geometryNode, {})));
    // … and it is what the compile resolves an unset Size to: the resolve pass is handed 1.
    const resolve = passesOf(compile(graph())).find((pass) => pass.id === "geo:instances:resolve");
    expect(resolve?.uniforms?.["scale"]).toEqual([1, 0, 0, 0]);
  });

  it("says which rows apply to a mesh instance (§V146)", () => {
    const parameters = effectiveParameterSchema(geometryNode, { mode: "instances", shape: "mesh" });
    const mesh = { mode: "instances", shape: "mesh" };
    const box = { mode: "instances", shape: "box" };
    // Instance Translate is the mesh instance's own target.
    expect(parameters["instanceTranslate"]?.inactiveWhen?.(mesh)).toBeNull();
    expect(typeof parameters["instanceTranslate"]?.inactiveWhen?.(box)).toBe("string");
    expect(typeof parameters["instanceTranslate"]?.inactiveWhen?.({ mode: "surface" })).toBe("string");
    // The object Transform reaches mesh instances (through their records) and not primitives.
    for (const key of ["translate", "rotate", "objectScale", "pivot"]) {
      expect([key, parameters[key]?.inactiveWhen?.(mesh)]).toEqual([key, null]);
      expect([key, typeof parameters[key]?.inactiveWhen?.(box)]).toEqual([key, "string"]);
    }
    // Group says what it costs on a mesh instance, where the choice is made: nothing for the
    // instances it rejects, an indirect draw a pass for having one at all.
    expect(parameters["group"]?.description).toContain("A rejected mesh instance is in no draw and costs nothing");
    expect(parameters["group"]?.description).toContain("leave it empty on a geometry that draws every point");
    // Mesh is a Shape, and the shape arrives on a second pointset input AFTER points (§V306).
    const shape = parameters["shape"] as { options: ReadonlyArray<{ value: string }> };
    expect(shape.options.map((option) => option.value)).toEqual(["quad", "box", "octahedron", "mesh"]);
    // T1689b: and the shape's stand-in for the shadow sweeps after it, optional.
    expect(geometryNode.inputs.filter((port) => port.type.kind === "pointset").map((port) => [port.id, port.optional === true])).toEqual([["points", false], ["mesh", true], ["shadowMesh", true]]);
  });

  it("resolves every instance ONCE, in a pass the Geometry owns, however many Renders draw it", () => {
    const compiled = compile(graph({ renders: 2, geometry: { orient: mapped("orient", [0, 0, 0, 1]), scale: mapped("size", 1), tint: mapped("tint", [1, 1, 1, 1]), group: "p.keep > 0.5" } }));
    expect(errors(compiled)).toEqual([]);
    const passes = passesOf(compiled);
    const resolves = passes.filter((pass) => pass.id.includes("instances:resolve"));
    expect(resolves.map((pass) => [pass.id, pass.kind])).toEqual([["geo:instances:resolve", "dispatch"]]);
    // It reads the points' one packed buffer whole and writes the records and the draws'
    // arguments: three bindings for five mapped things (place, orient, size, tint, the
    // group's attribute).
    expect(resolves[0]?.buffers?.map((buffer) => buffer.binding)).toEqual(["records", "drawArgs", "source0"]);
    expect(resolves[0]?.buffers?.map((buffer) => buffer.resourceId).slice(0, 2)).toEqual(["scratch:geo:instanceRecords", "scratch:geo:instanceArgs"]);
    // F1: this geometry has a Group, so it leaves instances out: ONE dispatch of one workgroup
    // resolves, compacts and counts — no pass more per Geometry.
    expect((resolves[0] as DispatchPassDescriptor).workgroups).toEqual([1, 1, 1]);
    // It runs before either Render's draws.
    const firstDraw = passes.findIndex((pass) => pass.kind === "draw" && pass.id.startsWith("shot"));
    expect(passes.findIndex((pass) => pass.id === "geo:instances:resolve")).toBeLessThan(firstDraw);
  });

  it("draws by a buffer per PRODUCER, whatever is mapped (§V588)", () => {
    const plain = passesOf(compile(graph()));
    const loaded = passesOf(compile(graph({ geometry: { instanceTranslate: mapped("place", [0, 0, 0]), orient: mapped("orient", [0, 0, 0, 1]), scale: mapped("size", 1), tint: mapped("tint", [1, 1, 1, 1]), group: "p.keep > 0.5" } })));
    // F1: who counts the instances. The plain geometry draws every point, so the CPU knows
    // the number and the draw is literal. The loaded one has a Group: the GPU counts what it
    // keeps, and every pass of every Render reads that one count from the geometry's arguments.
    const counts = [16, { indirect: "scratch:geo:instanceArgs" }] as const;
    for (const [which, passes] of [plain, loaded].entries()) {
      // The lit draw, the Normal layer and the light's sweep of the one geometry.
      const draws = passes.filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && /^shot0:(scene|gbuffer|shadow:0):0$/.test(pass.id));
      expect(draws.map((pass) => pass.id).sort()).toEqual(["shot0:gbuffer:0", "shot0:scene:0", "shot0:shadow:0:0"]);
      for (const draw of draws) {
        // The shape's packed buffer, the records, the index list — and nothing per attribute.
        // The LIT draw reads one buffer more, and it is the Render's, not the geometry's: the
        // light table every lit surface draw walks (T1623b slice 3). The Normal layer and the
        // light's sweep shade by no light and bind the producers' three.
        const lit = draw.id === "shot0:scene:0";
        expect([draw.id, draw.buffers?.map((buffer) => buffer.binding)]).toEqual([draw.id, ["packed0", "packed1", "meshIndices", ...(lit ? ["lightTable"] : [])]]);
        expect([draw.id, draw.buffers?.map((buffer) => buffer.resourceId)]).toEqual([
          draw.id,
          ["scratch:file:meshPoints", "scratch:geo:instanceRecords", "scratch:file:meshIndices", ...(lit ? ["scratch:shot0:lightTable"] : [])],
        ]);
        // The mesh's 12 triangles, once per counted instance.
        expect([draw.id, draw.instances, draw.vertexCount]).toEqual([draw.id, counts[which], 36]);
        // The object matrix is already in the records: the draw is handed no model matrix.
        expect([draw.id, draw.uniforms?.["model"]]).toEqual([draw.id, undefined]);
      }
    }
  });

  it("compacts only a geometry that can leave an instance out: an indirect draw is not free (F1)", () => {
    const resolveOf = (geometry: Record<string, unknown>) => passesOf(compile(graph({ geometry }))).find((pass) => pass.id === "geo:instances:resolve") as DispatchPassDescriptor;
    // Every point drawn: the plain pass, a slot an invocation, and nothing for a draw to read a count from.
    const plain = resolveOf({ orient: mapped("orient", [0, 0, 0, 1]) });
    expect(plain.buffers?.map((buffer) => buffer.binding)).toEqual(["records", "source0"]);
    expect(plain.workgroups).toEqual([1, 1, 1]); // 16 slots, 64 to a workgroup
    expect(String(plain.shader)).not.toContain("workgroupBarrier");
    expect(String(plain.shader)).toContain("@workgroup_size(64)");
    // A Group: the compacting pass, its list and its count.
    const grouped = resolveOf({ group: "p.keep > 0.5" });
    expect(grouped.buffers?.map((buffer) => buffer.binding)).toEqual(["records", "drawArgs", "source0"]);
    expect(String(grouped.shader)).toContain("workgroupBarrier");
    expect(String(grouped.shader)).toContain("@workgroup_size(256)");
  });

  it("hands a counted pointset's live count to the resolve pass, and asks no Render for arguments (F1)", () => {
    // The points come from a lifecycle kernel: slots beyond the live count are dead.
    const counted = (): GraphDocument => {
      const document = graph({ renders: 2 });
      const nodes = { ...document.nodes } as Record<string, GraphNode>;
      nodes["pts"] = node("pts", "pointKernelAdvanced", { capacity: 16, seed: 1 }, "kernel_points");
      return { ...document, nodes } as never;
    };
    const compiled = compile(counted());
    expect(errors(compiled)).toEqual([]);
    const passes = passesOf(compiled);
    const resolve = passes.find((pass) => pass.id === "geo:instances:resolve");
    expect(resolve?.buffers?.map((buffer) => buffer.binding)).toEqual(["records", "drawArgs", "liveCount", "source0"]);
    // The live count is rejected with the Group's, once, by the geometry: neither Render
    // builds arguments of its own for these draws (the per-Render dispatch a counted
    // primitive still needs), and both draw off the geometry's.
    expect(passes.filter((pass) => /drawArgs/.test(pass.id)).map((pass) => pass.id)).toEqual([]);
    const lit = passes.filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && /^shot\d:scene:0$/.test(pass.id));
    expect(lit.map((pass) => [pass.id, pass.instances])).toEqual([
      ["shot0:scene:0", { indirect: "scratch:geo:instanceArgs" }],
      ["shot1:scene:0", { indirect: "scratch:geo:instanceArgs" }],
    ]);
  });

  it("compacts WIDE over more than RESOLVE_WIDE_FROM slots: resolve, count and list, each the GPU wide (T1990b)", () => {
    const over = (capacity: number, geometry: Record<string, unknown>): Pass[] => {
      const document = graph({ geometry });
      const nodes = { ...document.nodes } as Record<string, GraphNode>;
      nodes["pts"] = { ...nodes["pts"]!, parameters: { ...nodes["pts"]!.parameters, capacity } } as GraphNode;
      const compiled = compile({ ...document, nodes } as never);
      expect(errors(compiled)).toEqual([]);
      return passesOf(compiled);
    };
    const capacity = RESOLVE_WIDE_FROM + 1;
    const blocks = Math.ceil(capacity / 256);
    const passes = over(capacity, { group: "p.keep > 0.5" });
    const resolves = passes.filter((pass): pass is DispatchPassDescriptor => pass.id.includes("instances:resolve"));
    // Three dispatches the Geometry owns, in this order, before any draw.
    expect(resolves.map((pass) => [pass.id, pass.workgroups])).toEqual([
      ["geo:instances:resolve", [blocks, 1, 1]],
      ["geo:instances:resolve:count", [1, 1, 1]],
      ["geo:instances:resolve:list", [blocks, 1, 1]],
    ]);
    const firstDraw = passes.findIndex((pass) => pass.kind === "draw");
    expect(passes.findIndex((pass) => pass.id === "geo:instances:resolve:list")).toBeLessThan(firstDraw);
    // They hand each other one scratch buffer no draw binds; the count writes the arguments.
    expect(resolves.map((pass) => [pass.id, pass.buffers?.map((buffer) => `${buffer.binding}=${buffer.resourceId}`)])).toEqual([
      ["geo:instances:resolve", ["records=scratch:geo:instanceRecords", "scan=scratch:geo:instanceScan", "source0=scratch:pts:@points"]],
      ["geo:instances:resolve:count", ["scan=scratch:geo:instanceScan", "drawArgs=scratch:geo:instanceArgs"]],
      ["geo:instances:resolve:list", ["records=scratch:geo:instanceRecords", "scan=scratch:geo:instanceScan"]],
    ]);
    // The count and the list are told only how many slots and the arguments' vertex count.
    expect(resolves[1]?.uniforms).toEqual({ count: capacity, vertexCount: 36 });
    expect(resolves[2]?.uniforms).toEqual({ count: capacity, vertexCount: 36 });
    // The draws read the count exactly as before: from the geometry's arguments.
    const lit = passes.find((pass) => pass.id === "shot0:scene:0") as DrawPassDescriptor;
    expect(lit.instances).toEqual({ indirect: "scratch:geo:instanceArgs" });
    // At the threshold, the one workgroup; and a geometry that leaves nothing out never compacts.
    expect(over(RESOLVE_WIDE_FROM, { group: "p.keep > 0.5" }).filter((pass) => pass.id.includes("instances:resolve")).map((pass) => [pass.id, (pass as DispatchPassDescriptor).workgroups])).toEqual([
      ["geo:instances:resolve", [1, 1, 1]],
    ]);
    expect(over(capacity, {}).filter((pass) => pass.id.includes("instances:resolve")).map((pass) => [pass.id, (pass as DispatchPassDescriptor).workgroups])).toEqual([
      ["geo:instances:resolve", [Math.ceil(capacity / 64), 1, 1]],
    ]);
  });

  it("leaves Quad, Box and Octahedron on the generator they had", () => {
    const passes = passesOf(compile(graph({ shape: "none", geometry: { shape: "box" } })));
    expect(passes.some((pass) => pass.id.includes("instances:resolve"))).toBe(false);
    const lit = passes.find((pass) => pass.id === "shot0:scene:0") as DrawPassDescriptor;
    expect(lit.vertexCount).toBe(36);
    expect(lit.buffers?.map((buffer) => buffer.binding)).toEqual(["positions"]);
    expect(String(lit.shader)).toContain("fn shapeVertex(");
    expect(String(lit.shader)).not.toContain("instanceSlot");
  });

  it("refuses by name what it cannot draw (§V288)", () => {
    const refusal = (options: Options, code: string): string => {
      const found = errors(compile(graph(options))).find((d) => d.code === code);
      expect(found, `expected a ${code} refusal`).toBeDefined();
      return found?.message ?? "";
    };
    // Shape: Mesh with nothing on Shape Mesh.
    expect(refusal({ shape: "none" }, "node.scene.shape")).toContain("no mesh arrives on it");
    // A pointset with positions and normals but no triangles is not a shape.
    expect(refusal({ shape: "cloud" }, "node.scene.shape")).toContain("carries points with no triangles, and an instance shape needs a mesh's triangles");
    expect(refusal({ shape: "grid" }, "node.scene.shape")).toContain("carries a grid, and an instance shape needs a mesh's triangles");
    // A Map reads the points, never the shape.
    expect(refusal({ geometry: { tint: mapped("color", [1, 1, 1, 1], { port: "mesh" }) } }, "node.parameter.map")).toContain('tint maps port "mesh", but a Map reads a per-instance value and those are on the Points input');
    // Instance Translate maps a vec3f, and says so when handed something else.
    expect(refusal({ geometry: { instanceTranslate: mapped("orient", [0, 0, 0]) } }, "node.parameter.map")).toContain('instanceTranslate needs a vec3f attribute to map the whole compound; "orient" is vec4f');
    expect(refusal({ geometry: { instanceTranslate: mapped("nowhere", [0, 0, 0]) } }, "node.parameter.map")).toContain('"nowhere", which the incoming pointset does not carry');
    // … and belongs to mesh instances: MAPPED on a primitive it would be dropped, so the map refuses.
    expect(refusal({ shape: "none", geometry: { shape: "box", instanceTranslate: mapped("place", [0, 0, 0]) } }, "node.parameter.map")).toContain("this geometry is box instances and would ignore it");
    // Its constant value there is inactive, not a refusal: a value never decides the plan's structure (§V453).
    expect(errors(compile(graph({ shape: "none", geometry: { shape: "box", instanceTranslate: [1, 0, 0] } })))).toEqual([]);
    // The object Transform is taken by a mesh instance: it is in the resolve pass's uniforms …
    const moved = compile(graph({ geometry: { translate: [1, 2, 3], objectScale: [2, 1, 1] } }));
    expect(errors(moved)).toEqual([]);
    expect(passesOf(moved).find((pass) => pass.id === "geo:instances:resolve")?.uniforms?.["object0"]).toEqual([2, 0, 0, 1]);
    // … and ignored by a primitive, never refused (scene-transform.test.ts says why and how exactly).
    expect(errors(compile(graph({ shape: "none", geometry: { shape: "box", translate: [1, 0, 0] } })))).toEqual([]);
  });

  it("T1982b: glass on mesh instances refracts the shape at every instance, never a box", () => {
    const glassy = compile(graph({ material: { type: "materialGlass", parameters: {} } }));
    expect(errors(glassy)).toEqual([]);
    const lit = passesOf(glassy).find((pass) => pass.id === "shot0:scene:0") as DrawPassDescriptor;
    const glass = passesOf(glassy).find((pass) => pass.id === "shot0:glass:0") as DrawPassDescriptor;
    // No lit draw: glass has its own phase. Its draw is the shape's triangles at the instances' records.
    expect(lit).toBeUndefined();
    expect(String(glass.shader)).toContain("instanceSlot");
    expect(String(glass.shader)).toContain("fn samplePyramid(");
    // The shape's own index list and packed buffers, never the primitive generator's `positions` box.
    expect(glass.buffers?.map((buffer) => buffer.binding)).toContain("meshIndices");
    expect(glass.buffers?.map((buffer) => buffer.binding)).not.toContain("positions");
    expect(String(glass.shader)).not.toContain("fn shapeVertex(");
  });

  it("reserves the names an instanced draw declares, so a Material · WGSL cannot shadow them", () => {
    for (const name of ["instanceSlot", "recordM0", "recordM2", "recordTint", "meshPositionAt", "meshNormalAt", "meshUvAt", "meshColorAt", "meshSurfaceAt", "meshEmissiveAt"]) {
      expect([name, SURFACE_RESERVED_NAMES.has(name)]).toEqual([name, true]);
    }
    const clash = errors(
      compile(graph({ material: { type: "materialWgsl", parameters: { source: "fn instanceSlot(i: u32) -> u32 { return i; }\nfn surface(s: SurfaceIn, p: Params) -> SurfaceOut { return surfaceDefaults(s); }" } } })),
    );
    expect(clash.map((d) => d.message).join(" ")).toContain('"instanceSlot" is declared by the surface generator');
  });
});

/**
 * T1581b slice E (D9) — the material's `struct Instance`, at the definition: what the plan
 * carries for it and what refuses. The binding rule itself is `instance-attributes.test.ts`;
 * the painted value is `mesh-instances.gpu.test.ts`.
 */
describe("custom instance attributes on a mesh-instancing Geometry (T1581b)", () => {
  const SURFACE = "fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  var o = surfaceDefaults(s);\n  o.albedo = vec4f(s.instance.size, s.instance.keep, s.instance.glow, 1.0);\n  return o;\n}";
  const wearing = (instance: string, surface = SURFACE) => ({ type: "materialWgsl", parameters: { source: `struct Instance {\n${instance}\n};\n\n${surface}` } });
  /** The points carry `size` and `keep` (f32) and no `glow`. */
  const MATERIAL = wearing("  size: f32, // @default 1\n  keep: f32,\n  glow: f32, // @default 0.5");
  const litShader = (compiled: { passes: ReadonlyArray<unknown> }) => String((passesOf(compiled).find((pass) => pass.id === "shot0:scene:0") as DrawPassDescriptor).shader);

  it("reads a bound field from the instance's record and the rest as constants, with no binding more", () => {
    const compiled = compile(graph({ material: MATERIAL }));
    expect(errors(compiled)).toEqual([]);
    // Declared order; `size` and `keep` from the record at the fragment's slot, `glow` its default.
    expect(litShader(compiled)).toContain("surfaceIn.instance = Instance(instanceField_size(input.slot), instanceField_keep(input.slot), 0.5);");
    const draws = passesOf(compiled).filter((pass): pass is DrawPassDescriptor => pass.kind === "draw" && /^shot0:(scene|gbuffer|shadow:0):0$/.test(pass.id));
    for (const draw of draws) {
      // Still a buffer per producer (§V588): the fields are regions of the records the draw already binds.
      // (The lit draw's fourth buffer is the Render's light table, T1623b slice 3: none of it is a field's.)
      expect([draw.id, draw.buffers?.map((buffer) => buffer.binding)]).toEqual([draw.id, ["packed0", "packed1", "meshIndices", ...(draw.id === "shot0:scene:0" ? ["lightTable"] : [])]]);
    }
    // A depth sweep shades nothing and reads no field.
    expect(String(draws.find((pass) => pass.id === "shot0:shadow:0:0")?.shader)).not.toContain("instanceField_");
    // The points are bound by the resolve pass alone, which copies the two fields across.
    const resolve = passesOf(compiled).find((pass) => pass.id === "geo:instances:resolve");
    expect(resolve?.buffers?.map((buffer) => buffer.binding)).toEqual(["records", "source0"]);
  });

  it("gives every field its default where nothing binds it", () => {
    // `keep` renamed away from the points, with a default: nothing left to bind but `size`.
    const compiled = compile(graph({ material: wearing("  size: f32, // @default 1\n  kept: f32, // @default 0.25\n  glow: vec3f, // @default [0, 0.5, 1]", SURFACE.replace("s.instance.keep", "s.instance.kept").replace("s.instance.glow", "s.instance.glow.z")) }));
    expect(errors(compiled)).toEqual([]);
    expect(litShader(compiled)).toContain("surfaceIn.instance = Instance(instanceField_size(input.slot), 0.25, vec3f(0.0, 0.5, 1.0));");
  });

  it("takes a line of Instance Attributes, and refuses one that names nothing (§V288)", () => {
    const renamed = compile(graph({ material: MATERIAL, geometry: { instanceAttributes: "glow = tint.y" } }));
    expect(errors(renamed)).toEqual([]);
    expect(litShader(renamed)).toContain("Instance(instanceField_size(input.slot), instanceField_keep(input.slot), instanceField_glow(input.slot));");

    const refused = (geometry: Record<string, unknown>, material = MATERIAL): string[] => errors(compile(graph({ material, geometry }))).filter((d) => d.code === "node.scene.instanceAttribute").map((d) => d.message);
    expect(refused({ instanceAttributes: "glow = nowhere" }).join(" ")).toContain('binds "glow" to "nowhere", but the points carry no such attribute');
    expect(refused({ instanceAttributes: "heat = size" }).join(" ")).toContain('binds "heat", but the material\'s `struct Instance` has no such field');
    // No attribute and no default: `glow` here declares none.
    expect(refused({}, wearing("  size: f32,\n  keep: f32,\n  glow: f32,")).join(" ")).toContain('instance field "glow" finds no attribute "glow" on the points and declares no default');
    // A field whose name the points carry in another type: `tint` is vec4f.
    expect(refused({}, wearing("  size: f32,\n  keep: f32,\n  glow: f32, // @default 0\n  tint: f32, // @default 0")).join(" ")).toContain('instance field "tint" is f32, but the points\' attribute "tint" is vec4f');
  });

  it("refuses, at the material, a field no point attribute could fill and a name the generator declares", () => {
    const said = (material: ReturnType<typeof wearing>): string => errors(compile(graph({ material }))).filter((d) => d.code === "node.materialWgsl.source").map((d) => d.message).join(" ");
    expect(said(wearing("  size: f32,\n  frame: mat3x3f,"))).toContain('`struct Instance` field "frame" is mat3x3f; an instance field is read from a point attribute, so it is f32, vec2f, vec3f, vec4f, u32 or vec4u.');
    expect(said(wearing("  size: f32, // @default 1\n  keep: f32, // @default 0\n  glow: f32, // @default 0", `fn instanceField_size(slot: u32) -> f32 { return 0.0; }\n${SURFACE}`))).toContain('"instanceField_size" is declared by the surface generator');
  });

  it("still sends a device error in the material's code to the author's line", () => {
    // `SurfaceIn` is one member longer for this material, so everything after it moved down.
    const pass = passesOf(compile(graph({ material: MATERIAL }))).find((entry) => entry.id === "shot0:scene:0") as DrawPassDescriptor;
    const source = String(MATERIAL.parameters.source).split("\n");
    const generated = String(pass.shader).split("\n");
    for (const text of ["o.albedo = vec4f(s.instance.size", "glow: f32, // @default 0.5", "fn surface("]) {
      const line = generated.findIndex((entry) => entry.includes(text)) + 1;
      const authored = source.findIndex((entry) => entry.includes(text)) + 1;
      const column = (lines: string[], at: number) => lines[at - 1]!.indexOf(text) + 1;
      expect([text, line > 0, authoredPosition(pass.sourceMap ?? [], { line, column: column(generated, line) })]).toEqual([
        text,
        true,
        { parameter: "source", line: authored, column: column(source, authored), nodeId: "mat" },
      ]);
    }
  });

  it("is a mesh instance's row: inactive, and ignored, on every other geometry (§V146)", () => {
    const row = effectiveParameterSchema(geometryNode, {})["instanceAttributes"];
    expect(row?.inactiveWhen?.({ mode: "instances", shape: "mesh" })).toBeNull();
    for (const values of [{ mode: "instances", shape: "box" }, { mode: "surface" }, { mode: "points" }, { mode: "beam" }]) {
      expect([values, typeof row?.inactiveWhen?.(values)]).toEqual([values, "string"]);
    }
    // Which attributes a draw reads is its bindings: structural.
    expect(row?.compileTime).toBe(true);
    // A primitive under a stock material with the text left set draws as it did.
    const boxes = (geometry: Record<string, unknown>) => passesOf(compile(graph({ shape: "none", geometry: { shape: "box", ...geometry } })));
    expect(boxes({ instanceAttributes: "glow = tint.y" })).toEqual(boxes({}));
  });
});

/**
 * T1929b — SIZE PER AXIS, at the definition: a whole vec3f attribute on Size's map sizes a
 * mesh instance along its own three axes, and where nothing maps one every pass a Render
 * draws mesh instances in is the text it was. The pixels are `mesh-instances.gpu.test.ts`'s.
 */
describe("Size per axis on mesh instances (T1929b)", () => {
  /** Every pass a mesh instance is drawn in: the lit draw, the G-buffer layers, Depth, the AO
      prepass, a sweep of each kind of casting light, the mirror picture and (with a material
      that cuts) the coverage sweeps. */
  const everyPass = (geometry: Record<string, unknown>, material?: Options["material"]): GraphDocument => {
    const document = graph({
      geometry,
      ...(material === undefined ? {} : { material }),
      render: {
        lights: "light_key light_lamp light_spot",
        depthOutput: true,
        albedoOutput: true,
        shadowOutput: true,
        ambientOcclusion: true,
        mirrorPlane: true,
        mirrorOutput: true,
      },
    });
    const nodes = {
      ...document.nodes,
      lamp: node("lamp", "light", { kind: "point", position: [0, 3, 2], shadows: true }, "light_lamp"),
      spot: node("spot", "light", { kind: "spot", position: [0, 4, 0], direction: [0, -1, 0], cone: 60, shadows: true }, "light_spot"),
    } as Record<string, GraphNode>;
    return { ...document, nodes } as never;
  };
  const PORTS = ["out", "depth", "normal", "albedo", "shadow", "mirror"];
  const compiledAll = (document: GraphDocument) =>
    compileGraph({ graph: document, settings: SETTINGS, registry, capabilities: CAPABILITIES, sinks: PORTS.map((portId) => ({ nodeId: "shot0", portId, kind: "preview" as const })) } as never);
  const digest = (document: GraphDocument): string => {
    const compiled = compiledAll(document);
    expect(errors(compiled)).toEqual([]);
    return createHash("sha256")
      .update(passesOf(compiled).map((pass) => `${pass.id}\u0001${String(pass.shader)}`).join("\u0000"))
      .digest("hex")
      .slice(0, 16);
  };
  const CUTS = { type: "materialWgsl", parameters: { model: "lambert", source: "fn coverage(s: SurfaceIn, p: Params) -> f32 {\n  return select(0.0, 1.0, s.local.x >= 0.0);\n}\nfn surface(s: SurfaceIn, p: Params) -> SurfaceOut {\n  return surfaceDefaults(s);\n}" } };

  it("leaves the text of every pass as it was where no attribute sizes per axis", () => {
    // The passes this compares, so a digest cannot pass by having lost one.
    const ids = passesOf(compiledAll(everyPass({ scale: mapped("size", 1) }))).map((pass) => pass.id);
    for (const expected of ["geo:instances:resolve", "shot0:scene:0", "shot0:gbuffer:0", "shot0:gbuffer:albedo:0", "shot0:gbuffer:shadow:0", "shot0:depthOut:0", "shot0:ao:depth:0", "shot0:shadow:0:0", "shot0:shadow:1:face5:0", "shot0:shadow:2:0", "shot0:mirror:scene:0"]) {
      expect([expected, ids.includes(expected)]).toEqual([expected, true]);
    }
    expect({
      unmapped: digest(everyPass({})),
      f32: digest(everyPass({ scale: mapped("size", 1) })),
      channel: digest(everyPass({ scale: mapped("place", 1, { channel: "y" }) })),
      turned: digest(everyPass({ scale: mapped("size", 2), orient: mapped("orient", [0, 0, 0, 1]), group: "p.keep > 0.5" })),
      cuts: digest(everyPass({ scale: mapped("size", 1) }, CUTS)),
    }).toEqual(TEXT_WITHOUT_PER_AXIS);
  });

  it("sizes per axis in the resolve pass alone: every draw reads the record it always read", () => {
    const texts = (geometry: Record<string, unknown>) => new Map(passesOf(compiledAll(everyPass(geometry))).map((pass) => [pass.id, String(pass.shader)]));
    const uniform = texts({ scale: mapped("size", 1), orient: mapped("orient", [0, 0, 0, 1]) });
    const perAxis = texts({ scale: mapped("place", 1), orient: mapped("orient", [0, 0, 0, 1]) });
    expect([...perAxis.keys()]).toEqual([...uniform.keys()]);
    expect([...perAxis.keys()].filter((id) => perAxis.get(id) !== uniform.get(id))).toEqual(["geo:instances:resolve"]);
    // Size's value times the whole vec3f, one component to each of the shape's own axes, before the turn.
    const resolve = perAxis.get("geo:instances:resolve") ?? "";
    expect(resolve).toContain("fn scaleAt(slot: u32) -> vec3f");
    expect(resolve).toContain("let size = params.scale.x * scaleAt(slot);");
    expect(resolve).toContain("let cx = turn(q, vec3f(size.x, 0.0, 0.0));\n  let cy = turn(q, vec3f(0.0, size.y, 0.0));\n  let cz = turn(q, vec3f(0.0, 0.0, size.z));");
    // Unturned, the stretched axes are the record's columns as they stand.
    expect(texts({ scale: mapped("place", 1) }).get("geo:instances:resolve")).toContain("let cx = vec3f(size.x, 0.0, 0.0);\n  let cy = vec3f(0.0, size.y, 0.0);\n  let cz = vec3f(0.0, 0.0, size.z);");
  });

  it("refuses a whole vector where a size is one number (§V288)", () => {
    const said = (options: Options): string => errors(compile(graph(options))).filter((d) => d.code === "node.parameter.map").map((d) => d.message).join(" ");
    // Per axis is the mesh instances' own: a primitive and a billboard take one number a point.
    expect(said({ shape: "none", geometry: { shape: "box", scale: mapped("place", 1) } })).toContain(
      'scale maps the whole vec3f attribute "place", which sizes per axis only on mesh instances (Mode: Instances, Shape: Mesh); this geometry draws box instances and takes one number a point.',
    );
    expect(said({ shape: "none", geometry: { mode: "points", scale: mapped("place", 1) } })).toContain("this geometry draws points and takes one number a point.");
    // A whole vec4f or vec2f is neither one number nor three.
    expect(said({ geometry: { scale: mapped("orient", 1) } })).toContain('scale maps vec4f attribute "orient" and needs a channel (x/y/z/w).');
    // One channel of a vec3f is one number, on a mesh instance as on a box.
    expect(errors(compile(graph({ geometry: { scale: mapped("place", 1, { channel: "y" }) } })))).toEqual([]);
    expect(errors(compile(graph({ shape: "none", geometry: { shape: "box", scale: mapped("place", 1, { channel: "y" }) } })))).toEqual([]);
  });
});

/**
 * The digests of `everyPass`'s texts as main emitted them before T1929b. T1961b (2026-12-02)
 * moved all five on purpose: their lit instanced draw reads a casting light's shadow, so its
 * vertex stage hands on the smooth patch's rows and the light's block moves its lookup. Before:
 * unmapped 2fe5dcc6801612f3, f32 67ad7f9bab9b0796, channel bc16bad23471ac29, turned
 * c9d11428e6b524d0, cuts cf4ef34d87be0a79. T1967b and B313 (2026-12-02) moved all five again:
 * the shadow kernel is the box centred where the fragment falls in the map, its outer ring weighted by the sub-texel fraction, and a lamp's (and a coarse sun's) bias covers a plane's own depth over the kernel's reach. Before: unmapped 70c2a6ae9591c259, f32 42b467d48f1b883e, channel
 * 8132ce7041df5024, turned c0406c6f149c10ea, cuts e9ef942c1e520e7d. B311 (2026-12-02) moved
 * all five again: a mesh's roughness and metallic below 0 (a file object with no material)
 * read the material's. Before: unmapped bd7ecaeda59b15d4, f32 50e94e415c557723, channel
 * 4f7572c123ae8fb7, turned 1c63d9023d4627c0, cuts d052db727fcdf890.
 */
const TEXT_WITHOUT_PER_AXIS = {
  unmapped: "d35b06d36b04a036",
  f32: "4bd3a41e40f420c6",
  channel: "93fd48964d3e8786",
  turned: "8ac3e80cebb0bf03",
  cuts: "b796cf64bc0d97a8",
};

describe("the frame a Mesh File In decodes in (T1581b)", () => {
  it("is a choice on the node, and the loader reports the frame it found", () => {
    const parameters = effectiveParameterSchema(meshFileInNode, {});
    const frame = parameters["frame"] as { default: string; options: ReadonlyArray<{ value: string }> };
    expect(frame.default).toBe("world");
    expect(frame.options.map((option) => option.value)).toEqual(["world", "object", "part"]);
    // Measured, like Vertices and Parts: the loader writes it.
    expect(typeof parameters["frameOrigin"]?.inactiveWhen?.({})).toBe("string");

    const glb = encodeFixtureGlb({ nodes: [{ name: "rig", translation: [0, 2, 0], children: [{ name: "ring one", translation: [1, 0, 0.25], mesh: [cubePrimitive()] }] }] });
    expect(prepareMesh(glb, "")?.facts.frameOrigin).toBe("");
    // The frame node's name (whitespace made safe) and where it stands in the file's world.
    expect(prepareMesh(glb, "", {}, "", "object")?.facts.frameOrigin).toBe("ring_one@1,2,0.25");
  });
});
