import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { CompiledGraph } from "../../compiler/index.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { generateKernelModule, type KernelModuleRequest } from "../../points/codegen.ts";
import { meshRingWords } from "../../points/mesh-ring.ts";
import { meshSourceIdsFor } from "../../points/mesh.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1930b — a mesh's ONE-RING and a Geometry's NORMALS: FROM TRIANGLES, at the compiler. What a
 * kernel and a Geometry read on a device is asserted in `mesh-ring.gpu.test.ts`; this file holds
 * what the plan must say: who feeds which copy of the ring from which source, that the claim
 * rides through a kernel, what is refused by name (§V288), and that nobody pays for a ring
 * nobody reads (§V309) — the reason the claim names a feed rather than a buffer.
 */

const SETTINGS = {
  outputResolution: { width: 32, height: 32 },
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

/** An octahedron's counts: what a Mesh File In is sized by (the bytes never matter to a compile). */
const VERTICES = 6;
const TRIANGLES = 8;

const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "acc", type: "vec4f", default: [0, 0, 0, 0] },
]);

const kernelOf = (body: string): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  ${body}
  return q;
}`;

type Node = { readonly id: string; readonly type: string; readonly parameters: Record<string, unknown>; readonly label?: string };
const node = (id: string, type: string, parameters: Record<string, unknown>, label?: string): Node => ({ id, type, parameters, ...(label === undefined ? {} : { label }) });

interface Scene {
  /** The kernel's body between the mesh and the Geometry; undefined wires the mesh straight in. */
  readonly kernel?: string;
  /** What feeds the kernel instead of the mesh. */
  readonly kernelFrom?: "grid";
  readonly normals?: "attribute" | "triangles";
  /** Every pass that can shade the mesh: the mirror's second draw, the Normal output, a casting key. */
  readonly everyPass?: boolean;
}

/** Mesh File In → [Point Kernel] → Geometry (Surface) → Render → Output. */
function compile(scene: Scene): CompiledGraph {
  const nodes: Node[] = [
    node("mesh", "meshFileIn", { file: "media/octahedron.glb", vertices: VERTICES, triangles: TRIANGLES, parts: "0:octahedron" }, "mesh_shell"),
    node("grid", "pointGrid", { cols: 3, rows: 2, count: VERTICES }, "grid_shell"),
    node("mat", "materialPbr", {}, "material_shell"),
    node("geo", "geometry", { mode: "surface", material: "material_shell", ...(scene.normals === undefined ? {} : { normals: scene.normals }) }, "geometry_shell"),
    node("cam", "camera", { eye: [0, 0, 5], lookAt: [0, 0, 0] }, "camera_lens"),
    node("key", "light", { shadows: true }, "light_key"),
    node(
      "shot",
      "render",
      { scenes: "geometry_shell", camera: "camera_lens", lights: "light_key", ...(scene.everyPass === true ? { normalOutput: true, mirrorPlane: true, mirrorOutput: true, mirrorPoint: [0, -2, 0], mirrorNormal: [0, 1, 0] } : {}) },
      "render_shot",
    ),
    node("out", "output", {}, "output_main"),
  ];
  const edges: Array<{ id: string; source: { nodeId: string; portId: string }; target: { nodeId: string; portId: string } }> = [
    { id: "e-out", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  ];
  if (scene.kernel === undefined) {
    edges.push({ id: "e-geo", source: { nodeId: "mesh", portId: "out" }, target: { nodeId: "geo", portId: "points" } });
  } else {
    nodes.push(node("kern", "pointKernel", { capacity: VERTICES, attributes: ATTRIBUTES, kernel: kernelOf(scene.kernel) }, "kernel_shell"));
    edges.push(
      { id: "e-in", source: { nodeId: scene.kernelFrom ?? "mesh", portId: "out" }, target: { nodeId: "kern", portId: "in" } },
      { id: "e-geo", source: { nodeId: "kern", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
    );
  }
  const graph = {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, { ...entry, definitionVersion: 1, position: { x: 0, y: 0 } }])),
    edges: Object.fromEntries(edges.map((entry) => [entry.id, entry])),
    groups: {},
  } as never as GraphDocument;
  return compileGraph({
    graph,
    settings: SETTINGS,
    registry: createNodeRegistry(allNodeDefinitions).view(),
    capabilities: CAPABILITIES,
    sinks: [{ nodeId: "out" as never, kind: "output" }, ...(scene.everyPass === true ? (["normal", "mirror"] as const).map((port) => ({ nodeId: "shot" as never, portId: port as never, kind: "output" as const })) : [])],
  });
}

const errorsOf = (plan: CompiledGraph): string[] => plan.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

type Bound = { readonly binding: string; readonly resourceId: string };
const passOf = (plan: CompiledGraph, id: string) =>
  plan.passes.find((pass) => pass.id === id) as { shader: string; buffers: ReadonlyArray<Bound> } | undefined;
const bufferOf = (plan: CompiledGraph, id: string) =>
  plan.resources.find((resource) => resource.id === id) as { kind: string; capacity: number; stride: number; sourceId?: string } | undefined;

const RING_SOURCE = meshSourceIdsFor("mesh").ring;
const MESH_INDICES = "scratch:mesh:meshIndices";

describe("a kernel over a mesh reads its one-ring (T1930b)", () => {
  it("feeds its own copy of the ring from the source the claim names, and binds the triangles only for ringTriangle", () => {
    const reads = compile({ kernel: "q.acc = vec4f(f32(ringCount(ctx.index)), f32(ringAt(ctx.index, 1u)), 0.0, 0.0);" });
    expect(errorsOf(reads)).toEqual([]);
    expect(bufferOf(reads, "scratch:kern:meshRing")).toMatchObject({ kind: "buffer", stride: 4, capacity: meshRingWords(VERTICES, TRIANGLES), sourceId: RING_SOURCE });
    const kernel = passOf(reads, "kern#kern:kernel");
    expect(kernel?.buffers.find((bound) => bound.binding === "ringTable")?.resourceId).toBe("scratch:kern:meshRing");
    expect(kernel?.buffers.some((bound) => bound.resourceId === MESH_INDICES)).toBe(false);

    const corners = compile({ kernel: "q.acc = vec4f(vec3f(ringTriangle(ctx.index, 0u)), f32(ringTriangleCount(ctx.index)));" });
    expect(errorsOf(corners)).toEqual([]);
    expect(passOf(corners, "kern#kern:kernel")?.buffers.find((bound) => bound.binding === "ringIndices")?.resourceId).toBe(MESH_INDICES);
  });

  it("costs nothing unread: no copy, no binding, and the claim's ring changes no shader text (§V309)", () => {
    const incurious = compile({ kernel: "q.acc = vec4f(1.0);" });
    expect(errorsOf(incurious)).toEqual([]);
    expect(bufferOf(incurious, "scratch:kern:meshRing")).toBeUndefined();
    // The producer allocates none either: the claim names a feed, which nothing here asks for.
    expect(incurious.resources.some((resource) => (resource as { sourceId?: string }).sourceId === RING_SOURCE)).toBe(false);

    // The module text, with the mesh on the edge and without it, is one text when nothing reads it.
    const request = (mesh: KernelModuleRequest["mesh"]): KernelModuleRequest => ({
      attributes: JSON.parse(ATTRIBUTES),
      reads: ["position", "acc"],
      writes: ["position", "acc"],
      storage: {
        reads: { position: { group: "own", offset: 0 }, acc: { group: "own", offset: 256 } },
        writes: { position: { group: "own", offset: 0 }, acc: { group: "own", offset: 256 } },
      },
      kernel: kernelOf("q.acc = vec4f(1.0);"),
      ...(mesh === undefined ? {} : { mesh }),
    });
    const bare = generateKernelModule(request(undefined));
    const meshed = generateKernelModule(request({ vertices: VERTICES, triangles: TRIANGLES, ring: true }));
    if (!bare.ok || !meshed.ok) throw new Error("the incurious kernel must compile");
    expect(meshed.wgsl).toBe(bare.wgsl);
    expect(meshed.buffers).toEqual(bare.buffers);
    // The guard's legitimate case: the same request, read, binds the ring.
    const curious = generateKernelModule({ ...request({ vertices: VERTICES, triangles: TRIANGLES, ring: true }), kernel: kernelOf("q.acc = vec4f(f32(ringCount(ctx.index)));") });
    expect(curious.ok && curious.buffers.map((binding) => binding.role)).toEqual(["storage", "ring"]);
  });

  it("refuses the ring of a point set that claims no mesh, and of a mesh whose producer builds none, by name", () => {
    const grid = compile({ kernel: "q.acc = vec4f(f32(ringAt(ctx.index, 0u)));", kernelFrom: "grid" });
    expect(errorsOf(grid).find((message) => message.startsWith('Node "kern"'))).toContain("the point set on Points In claims no mesh (T1930b)");

    const ringless = generateKernelModule({
      attributes: JSON.parse(ATTRIBUTES),
      reads: ["position"],
      writes: ["position"],
      storage: { reads: { position: { group: "own", offset: 0 } }, writes: { position: { group: "own", offset: 0 } } },
      kernel: kernelOf("let n = ringTriangleCount(ctx.index);"),
      mesh: { vertices: VERTICES, triangles: TRIANGLES, ring: false },
    });
    expect(ringless.ok ? [] : ringless.errors).toEqual([
      "kernel calls ringCount, ringAt, ringTriangleCount or ringTriangle, and the mesh on Points In publishes no one-ring: its producer builds none (T1930b). Mesh File In and Body Mesh In do.",
    ]);
  });
});

describe("a Geometry's Normals: From Triangles (T1930b)", () => {
  /** Every pass of the Render that shades the mesh by a normal, and the buffer each reads it from. */
  const normalReads = (plan: CompiledGraph): string[] =>
    plan.passes.flatMap((pass) => ((pass as { buffers?: ReadonlyArray<Bound> }).buffers ?? []).filter((bound) => bound.binding === "meshNormals").map((bound) => `${pass.id} <- ${bound.resourceId}`));

  it("sums the triangles of the mesh a kernel moved, and every pass that shades it reads those normals", () => {
    const plan = compile({ kernel: "q.position = p.position * 1.5;", normals: "triangles", everyPass: true });
    expect(errorsOf(plan)).toEqual([]);
    const normals = passOf(plan, "geo#geo:normals");
    // The claim rode through the kernel: the pass reads the FILE's triangles and ring feed, and the kernel's positions.
    expect(normals?.buffers.find((bound) => bound.binding === "indices")?.resourceId).toBe(MESH_INDICES);
    expect(normals?.buffers.find((bound) => bound.binding === "ring")?.resourceId).toBe("scratch:geo:meshRing");
    expect(normals?.buffers.find((bound) => bound.binding === "positions")?.resourceId).toBe(pointStorageId("kern"));
    expect(bufferOf(plan, "scratch:geo:meshRing")?.sourceId).toBe(RING_SOURCE);
    expect(plan.order.indexOf("kern" as never)).toBeLessThan(plan.order.indexOf("geo" as never));
    // Colour, the mirror's second draw and the Normal output: each reads the recomputed buffer.
    expect(normalReads(plan).sort()).toEqual(
      ["shot#shot:gbuffer:0", "shot#shot:mirror:scene:0", "shot#shot:scene:0"].map((pass) => `${pass} <- scratch:geo:meshNormals`),
    );
    // The key's shadow sweep is in the plan and binds no normal: depth needs none.
    expect(passOf(plan, "shot#shot:shadow:0:0")?.buffers.some((bound) => bound.resourceId === MESH_INDICES)).toBe(true);
  });

  it("Point Attribute is the plan without the option, and reads the file's normal, ringing nothing", () => {
    const omitted = compile({ kernel: "q.position = p.position * 1.5;", everyPass: true });
    const attribute = compile({ kernel: "q.position = p.position * 1.5;", normals: "attribute", everyPass: true });
    expect(errorsOf(attribute)).toEqual([]);
    expect(attribute.passSignatures).toEqual(omitted.passSignatures);
    expect(attribute.resourceSignatures).toEqual(omitted.resourceSignatures);
    expect(passOf(attribute, "geo#geo:normals")).toBeUndefined();
    expect(normalReads(attribute).sort()).toEqual(
      ["shot#shot:gbuffer:0", "shot#shot:mirror:scene:0", "shot#shot:scene:0"].map((pass) => `${pass} <- scratch:mesh:meshPoints`),
    );
    expect(attribute.resources.some((resource) => (resource as { sourceId?: string }).sourceId === RING_SOURCE)).toBe(false);
  });
});
