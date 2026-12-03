import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { CompiledGraph } from "../../compiler/index.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { MESH_SDF_HEADER_BYTES, meshSdfFillSteps, meshSdfOtherWord, meshSdfPartWord, meshSdfWords } from "../../points/mesh-sdf.ts";
import { BUILD_KEY_UNIFORM, passStructureKey, readPass } from "../../runtime/backend/plan.ts";
import type { PassDescriptor } from "../../runtime/backend/plan.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1955b — the Mesh SDF node and the Point Kernel's `sdf` input, at the compiler: what the
 * field's edge carries, what a kernel binds to read it, what is refused by name (§V288) and
 * what an unread field costs (§V309). What the field HOLDS is asserted on a device, in
 * `runtime/backend/vgpu/mesh-sdf.gpu.test.ts`.
 *
 * The refusals stand between an author and a collider that looks like it works: a kernel
 * reading a field nothing supplies would read zeros, every point "on the surface", nothing
 * pushed, no error.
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

const READER_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "d", type: "f32", default: [0] },
]);

/** The advanced kernel's schema must carry an id (spawning mints identity, §V73). */
const ADVANCED_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "id", type: "u32", semantic: "id", default: [0] },
  { name: "d", type: "f32", default: [0] },
]);

const reader = (body: string): string => `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  ${body}
  return q;
}`;

interface Wire {
  readonly from: string;
  readonly to: string;
  readonly port: string;
}

function compile(nodes: Record<string, { type: string; parameters: Record<string, unknown> }>, wires: ReadonlyArray<Wire>, drawn: string): CompiledGraph {
  const graphNodes: Record<string, unknown> = {
    draw: { id: "draw", type: "renderPoints", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: 4, sizePixels: 2 } },
    out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
  };
  for (const [id, node] of Object.entries(nodes)) {
    graphNodes[id] = { id, type: node.type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters: node.parameters };
  }
  const edges: Record<string, unknown> = {
    draw: { id: "draw", source: { nodeId: drawn, portId: "out" }, target: { nodeId: "draw", portId: "points" } },
    out: { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  };
  for (const wire of wires) {
    const id = `${wire.from}:${wire.to}:${wire.port}`;
    edges[id] = { id, source: { nodeId: wire.from, portId: "out" }, target: { nodeId: wire.to, portId: wire.port } };
  }
  const graph = { revision: 1, nodes: graphNodes, edges, groups: {} } as never as GraphDocument;
  return compileGraph({ graph, settings: SETTINGS, registry: createNodeRegistry(allNodeDefinitions).view(), capabilities: CAPABILITIES });
}

const MESH = { type: "meshFileIn", parameters: { file: "media/body.glb", vertices: 8, triangles: 12 } };
const SDF = { type: "meshSdf", parameters: { resolution: 40, bandCells: 3 } };
const kernelNode = (kernel: string, type = "pointKernel") => ({
  type,
  parameters: { capacity: 4, attributes: type === "pointKernel" ? READER_ATTRIBUTES : ADVANCED_ATTRIBUTES, kernel },
});
const FIELD_WIRES: ReadonlyArray<Wire> = [
  { from: "mesh", to: "sdf", port: "mesh" },
  { from: "sdf", to: "reader", port: "sdf" },
];

const errorsOf = (plan: CompiledGraph): Array<{ code: string; message: string }> =>
  plan.diagnostics.filter((d) => d.severity === "error" && d.nodeId !== "draw").map((d) => ({ code: d.code, message: d.message }));

const passOf = (plan: CompiledGraph, nodeId: string, suffix: string) =>
  plan.passes.find((pass) => pass.kind === "dispatch" && pass.id === `${nodeId}#${nodeId}:${suffix}`) as
    | { shader: string; buffers: ReadonlyArray<{ binding: string; resourceId: string; half?: string }>; workgroups: readonly number[] }
    | undefined;

describe("Mesh SDF: the field's edge and its build (T1955b)", () => {
  it("builds in four passes over the mesh's own buffers into this frame's half, and publishes a cube lattice with its frame", () => {
    // Fill Interior off: the build as T1955b landed it (the fill's passes are the next test's).
    const unfilled = { ...SDF, parameters: { ...SDF.parameters, fillInterior: false } };
    const plan = compile({ mesh: MESH, sdf: unfilled, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, FIELD_WIRES, "reader");
    expect(errorsOf(plan)).toEqual([]);
    const ids = plan.passes.filter((pass) => pass.id.startsWith("sdf#")).map((pass) => pass.id);
    expect(ids).toEqual(["sdf#sdf:sdf:frame", "sdf#sdf:sdf:clear", "sdf#sdf:sdf:splat", "sdf#sdf:sdf:sign"]);
    // One thread a triangle: 12 triangles in one workgroup of 64; the clear runs a z slice a row.
    expect(passOf(plan, "sdf", "sdf:splat")?.workgroups).toEqual([1, 1, 1]);
    expect(passOf(plan, "sdf", "sdf:clear")?.workgroups).toEqual([Math.ceil((40 * 40) / 256), 40, 1]);
    // The splat binds the mesh's index buffer, the one its topology claim names.
    const splat = passOf(plan, "sdf", "sdf:splat");
    expect(splat?.buffers.find((buffer) => buffer.binding === "lattice")).toMatchObject({ resourceId: pointStorageId("sdf"), half: "write" });
    // The pair is sized for the frame plus 40³ cells.
    const pair = plan.resources.find((resource) => resource.id === pointStorageId("sdf")) as { kind: string; capacity: number } | undefined;
    expect(pair).toMatchObject({ kind: "bufferPair", capacity: meshSdfWords(40) });
    // The producer is ordered before its reader: that, and the write half, are "this frame".
    expect(plan.order.indexOf("sdf" as never)).toBeLessThan(plan.order.indexOf("reader" as never));
  });

  it("Fill Interior (the default) adds a jump-flooding pass a jump, largest first, ping-ponging two seed buffers, then a resolve (T1963b)", () => {
    /* Resolution 40, Band Cells 3: 32 cells across, a cell inside at most 16 from the surface,
       so jumps 16, 8, 4, 2, 1 (16 + 8 + 4 + 2 + 1 = 31 >= 16; 8 + … + 1 = 15 is not). */
    expect(meshSdfFillSteps(40, 3)).toEqual([16, 8, 4, 2, 1]);
    expect(meshSdfFillSteps(96, 3)).toEqual([32, 16, 8, 4, 2, 1]);
    const plan = compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, FIELD_WIRES, "reader");
    expect(errorsOf(plan)).toEqual([]);
    const ids = plan.passes.filter((pass) => pass.id.startsWith("sdf#")).map((pass) => pass.id.slice("sdf#sdf:".length));
    expect(ids).toEqual(["sdf:frame", "sdf:clear", "sdf:splat", "sdf:sign", "sdf:fill:16", "sdf:fill:8", "sdf:fill:4", "sdf:fill:2", "sdf:fill:1", "sdf:resolve"]);
    // Each jump reads the seeds the one before wrote; the first reads the winding buffer the
    // sign pass seeded, and the resolve reads the last jump's.
    const seedsOf = (suffix: string) => {
      const buffers = passOf(plan, "sdf", suffix)?.buffers ?? [];
      return [buffers.find((b) => b.binding === "seedsIn")?.resourceId, buffers.find((b) => b.binding === "seedsOut")?.resourceId];
    };
    const [first, second] = seedsOf("sdf:fill:16");
    expect(first).toContain("winding");
    expect(seedsOf("sdf:fill:8")).toEqual([second, first]);
    expect(seedsOf("sdf:fill:1")).toEqual([first, second]);
    expect(passOf(plan, "sdf", "sdf:resolve")?.buffers.find((b) => b.binding === "seeds")?.resourceId).toBe(second);
    // One more Resolution³ buffer of words than without the fill.
    const scratch = (fill: boolean) =>
      compile({ mesh: MESH, sdf: { ...SDF, parameters: { ...SDF.parameters, fillInterior: fill } }, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, FIELD_WIRES, "reader")
        .resources.filter((resource) => resource.id.startsWith("scratch:sdf:") && resource.kind === "buffer")
        .map((resource) => (resource as { capacity: number }).capacity);
    expect(scratch(true)).toEqual([...scratch(false), 40 ** 3]);
  });

  it("Build Once marks every pass a build, keeps the field in one plain buffer, and carries Generation as the build key (T1966b)", () => {
    /* The backend runs a build pass only when it must (the first frame, a fresh, cleared or
       uploaded binding, a new build key); a pair would swap under a field built once, so the
       field is one buffer, read in place by sdfAt and sdfPrevAt alike. */
    const once = (generation: unknown) => ({ ...SDF, parameters: { ...SDF.parameters, build: "once", generation } });
    const plan = compile({ mesh: MESH, sdf: once(4), reader: kernelNode(reader("q.d = sdfPrevAt(p.position);")) }, FIELD_WIRES, "reader");
    expect(errorsOf(plan)).toEqual([]);
    const field = plan.passes.filter((pass) => pass.id.startsWith("sdf#")) as unknown as ReadonlyArray<{ build?: boolean; uniforms: Record<string, unknown> }>;
    expect(field.length).toBe(10);
    expect(field.every((pass) => pass.build === true && pass.uniforms[BUILD_KEY_UNIFORM] === 4)).toBe(true);
    const storage = plan.resources.find((resource) => resource.id === pointStorageId("sdf"));
    expect(storage).toMatchObject({ kind: "buffer", capacity: meshSdfWords(40) });
    // The plan reader keeps the mark (the backend reads the plan through it), and it is structure.
    const frame = plan.passes.find((pass) => pass.id === "sdf#sdf:sdf:frame") as PassDescriptor;
    expect(readPass(frame)).toMatchObject({ build: true });
    expect(passStructureKey(frame)).not.toBe(passStructureKey({ ...frame, build: false } as PassDescriptor));
    // Both of the kernel's bindings name the one buffer.
    expect(passOf(plan, "reader", "kernel")?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("sdf")).map((buffer) => buffer.binding)).toEqual(["sdfNow", "sdfPrev"]);
    // Every Frame (the default) marks nothing and keeps the pair.
    const everyFrame = compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, FIELD_WIRES, "reader");
    expect(everyFrame.passes.some((pass) => (pass as { build?: boolean }).build === true)).toBe(false);
    expect(everyFrame.resources.find((resource) => resource.id === pointStorageId("sdf"))?.kind).toBe("bufferPair");
  });

  it("a kernel that reads only this frame binds the field's write half once; sdfPrevAt binds the other half too", () => {
    const now = passOf(compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader("q.d = sdfAt(p.position) + sdfGrad(p.position).x + sdfBand();")) }, FIELD_WIRES, "reader"), "reader", "kernel");
    expect(now?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("sdf"))).toEqual([
      { binding: "sdfNow", resourceId: pointStorageId("sdf"), half: "write" },
    ]);
    const both = passOf(compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader("q.d = sdfPrevAt(p.position);")) }, FIELD_WIRES, "reader"), "reader", "kernel");
    expect(both?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("sdf"))).toEqual([
      { binding: "sdfNow", resourceId: pointStorageId("sdf"), half: "write" },
      { binding: "sdfPrev", resourceId: pointStorageId("sdf"), half: "read" },
    ]);
    // The cells start after the frame, at the offset the helpers address.
    expect(now?.shader).toContain(`${MESH_SDF_HEADER_BYTES / 4}u + (i.z * 40u + i.y) * 40u + i.x`);
  });

  it("sdfSample binds this frame's half once; sdfPrevSample binds the other half too (T1965b)", () => {
    /* The one-read helpers are found by use like the others: a kernel switched from the
       sdfAt/sdfGrad pairs to them binds what it bound before, and one that reads only
       sdfPrevSample still gets this frame's half for its first frame. */
    const field = (body: string) =>
      passOf(compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader(body)) }, FIELD_WIRES, "reader"), "reader", "kernel")?.buffers.filter(
        (buffer) => buffer.resourceId === pointStorageId("sdf"),
      );
    expect(field("q.d = sdfSample(p.position).w;")).toEqual([{ binding: "sdfNow", resourceId: pointStorageId("sdf"), half: "write" }]);
    expect(field("q.d = sdfPrevSample(p.position).w;")).toEqual([
      { binding: "sdfNow", resourceId: pointStorageId("sdf"), half: "write" },
      { binding: "sdfPrev", resourceId: pointStorageId("sdf"), half: "read" },
    ]);
    // With nothing wired, the new names are refused like the old ones.
    const errors = errorsOf(compile({ reader: kernelNode(reader("q.d = sdfSample(p.position).w;")) }, [], "reader"));
    expect(errors[0]?.message).toContain("nothing is wired to the sdf input");
  });

  it("a substepped kernel that reads last frame's field still steps: the field's two halves are input, not its state", () => {
    /* Found on the pom-pom ribbons: binding both halves of the Mesh SDF's pair made the
       compiler see two pairs read and written, take neither as the one that steps, and run
       the 24-substep cloth solver once a frame. The kernel's own pair is the one it steps. */
    const stepped = {
      type: "pointKernel",
      parameters: { capacity: 4, attributes: READER_ATTRIBUTES, substeps: 4, kernel: reader("q.d = mix(sdfPrevAt(p.position), sdfAt(p.position), 0.5);") },
    };
    const plan = compile({ mesh: MESH, sdf: SDF, reader: stepped }, FIELD_WIRES, "reader");
    expect(plan.diagnostics.filter((d) => d.code === "compiler/substeps-refused")).toEqual([]);
    const loop = plan.passes.find((pass) => pass.kind === "loop" && (pass as { edge?: string }).edge === "begin") as
      | { steps?: { pair: string } }
      | undefined;
    expect(loop?.steps?.pair).toBe(pointStorageId("reader"));
  });

  it("a wired field the kernel never reads binds nothing and changes no shader text (§V309)", () => {
    const incurious = kernelNode(reader("q.d = 1.0;"));
    const wired = passOf(compile({ mesh: MESH, sdf: SDF, reader: incurious }, FIELD_WIRES, "reader"), "reader", "kernel");
    const bare = passOf(compile({ reader: incurious }, [], "reader"), "reader", "kernel");
    expect(wired?.shader).toBe(bare?.shader);
    expect(wired?.buffers).toEqual(bare?.buffers);
  });

  it("the advanced kernel reads it too", () => {
    const advanced = kernelNode(reader("q.d = sdfAt(p.position);"), "pointKernelAdvanced");
    const plan = compile({ mesh: MESH, sdf: SDF, reader: advanced }, FIELD_WIRES, "reader");
    expect(errorsOf(plan)).toEqual([]);
    expect(passOf(plan, "reader", "kernel")?.buffers.some((buffer) => buffer.binding === "sdfNow")).toBe(true);
  });
});

/* T2006b: a kernel over the mesh that names each vertex's part, the way the pom-pom's labeller does. */
const labeller = (type: "f32" | "u32" | "vec3f") => ({
  type: "pointKernel",
  parameters: {
    capacity: 8,
    attributes: JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      { name: "part", type, default: type === "vec3f" ? [0, 0, 0] : [0] },
    ]),
    kernel: reader(type === "vec3f" ? "q.part = vec3f(1.0);" : `q.part = select(0${type === "u32" ? "u" : ".0"}, 1${type === "u32" ? "u" : ".0"}, p.position.x > 0.0);`),
  },
});
const PART_WIRES: ReadonlyArray<Wire> = [
  { from: "mesh", to: "label", port: "in" },
  { from: "label", to: "sdf", port: "mesh" },
  { from: "sdf", to: "reader", port: "sdf" },
];
const withPart = (part: string) => ({ ...SDF, parameters: { ...SDF.parameters, part } });

describe("Mesh SDF: parts (T2006b)", () => {
  it("a Part attribute adds one pass over the triangles after the splat, both bind the attribute, and the field carries two more arrays the edge names", () => {
    const plan = compile({ mesh: MESH, label: labeller("f32"), sdf: withPart("part"), reader: kernelNode(reader("q.d = sdfOtherSample(p.position, 1u).w + f32(sdfPart(p.position));")) }, PART_WIRES, "reader");
    expect(errorsOf(plan)).toEqual([]);
    const ids = plan.passes.filter((pass) => pass.id.startsWith("sdf#")).map((pass) => pass.id.slice("sdf#sdf:".length));
    expect(ids).toEqual(["sdf:frame", "sdf:clear", "sdf:splat", "sdf:other", "sdf:sign", "sdf:fill:16", "sdf:fill:8", "sdf:fill:4", "sdf:fill:2", "sdf:fill:1", "sdf:resolve"]);
    for (const suffix of ["sdf:splat", "sdf:other"]) {
      expect(passOf(plan, "sdf", suffix)?.buffers.find((buffer) => buffer.binding === "parts")?.resourceId).toBe(pointStorageId("label"));
      expect(passOf(plan, "sdf", suffix)?.shader).toContain("var<storage, read> parts: array<f32>;");
    }
    // Three arrays of 40³ words, the two new ones each starting on a 256-byte boundary.
    expect(meshSdfPartWord(40)).toBe(MESH_SDF_HEADER_BYTES / 4 + 64_000);
    expect(meshSdfOtherWord(40)).toBe(MESH_SDF_HEADER_BYTES / 4 + 128_000);
    expect(meshSdfPartWord(41) % 64).toBe(0);
    expect(meshSdfOtherWord(41) % 64).toBe(0);
    expect(plan.resources.find((resource) => resource.id === pointStorageId("sdf"))).toMatchObject({ kind: "bufferPair", capacity: meshSdfWords(40, true) });
    expect(meshSdfWords(40, true)).toBe(MESH_SDF_HEADER_BYTES / 4 + 3 * 64_000);
    // The kernel reads them from this frame's half alone; its text addresses the arrays where the build put them.
    const kernel = passOf(plan, "reader", "kernel");
    expect(kernel?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("sdf"))).toEqual([{ binding: "sdfNow", resourceId: pointStorageId("sdf"), half: "write" }]);
    expect(kernel?.shader).toContain(`sdfNow[${meshSdfPartWord(40)}u + cell]`);
    expect(kernel?.shader).toContain(`sdfNow[${meshSdfOtherWord(40)}u + cell]`);
    // sdfPrevOtherSample reads last frame's half too.
    const prev = passOf(compile({ mesh: MESH, label: labeller("u32"), sdf: withPart("part"), reader: kernelNode(reader("q.d = sdfPrevOtherSample(p.position, 0u).w;")) }, PART_WIRES, "reader"), "reader", "kernel");
    expect(prev?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("sdf")).map((buffer) => buffer.binding)).toEqual(["sdfNow", "sdfPrev"]);
  });

  it("without a Part the build, the field and a kernel that reads only the distance are what they were: no part pass, no part text", () => {
    const parted = compile({ mesh: MESH, label: labeller("f32"), sdf: withPart("part"), reader: kernelNode(reader("q.d = sdfSample(p.position).w;")) }, PART_WIRES, "reader");
    const plain = compile({ mesh: MESH, label: labeller("f32"), sdf: withPart(""), reader: kernelNode(reader("q.d = sdfSample(p.position).w;")) }, PART_WIRES, "reader");
    expect(errorsOf(plain)).toEqual([]);
    expect(plain.passes.some((pass) => pass.id === "sdf#sdf:sdf:other")).toBe(false);
    for (const pass of plain.passes.filter((each) => each.id.startsWith("sdf#"))) expect((pass as { shader: string }).shader).not.toContain("partBase");
    expect(plain.resources.find((resource) => resource.id === pointStorageId("sdf"))).toMatchObject({ capacity: meshSdfWords(40) });
    // A kernel that does not call the part helpers reads a parted field with the text it had.
    expect(passOf(parted, "reader", "kernel")?.shader).toBe(passOf(plain, "reader", "kernel")?.shader);
  });

  it("refuses, by name: a Part the mesh does not carry, a Part that is not f32 or u32, and the part helpers on a field without parts", () => {
    const missing = errorsOf(compile({ mesh: MESH, label: labeller("f32"), sdf: withPart("limb"), reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, PART_WIRES, "reader"));
    expect(missing.find((error) => error.message.startsWith('Node "sdf"'))?.message).toContain('Part is "limb", which the mesh does not carry (its f32 and u32 attributes: part)');
    const vector = errorsOf(compile({ mesh: MESH, label: labeller("vec3f"), sdf: withPart("part"), reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, PART_WIRES, "reader"));
    expect(vector.find((error) => error.message.startsWith('Node "sdf"'))?.message).toContain('Part is "part", which is vec3f, not f32 or u32');
    const partless = errorsOf(compile({ mesh: MESH, sdf: SDF, reader: kernelNode(reader("q.d = sdfOtherSample(p.position, 0u).w;")) }, FIELD_WIRES, "reader"));
    expect(partless.some((error) => error.message.includes("the Mesh SDF on the sdf input has no Part attribute"))).toBe(true);
  });
});

describe("Mesh SDF: what is refused, by name (T1955b, §V288)", () => {
  it("a kernel that calls sdfAt with nothing on its sdf input", () => {
    const errors = errorsOf(compile({ reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, [], "reader"));
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain("nothing is wired to the sdf input");
  });

  it("a point set on the sdf input that is not a Mesh SDF's field: the edge itself, even from a kernel carrying distance: f32", () => {
    const impostor = {
      type: "pointKernel",
      parameters: {
        capacity: 4,
        attributes: JSON.stringify([
          { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
          { name: "distance", type: "f32", default: [0] },
        ]),
        kernel: reader("q.distance = 1.0;"),
      },
    };
    const errors = errorsOf(
      compile({ impostor, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, [{ from: "impostor", to: "reader", port: "sdf" }], "reader"),
    );
    // A kernel's output port promises position only, so the wire is refused before any
    // compile: only a Mesh SDF's port promises distance: f32. (The kernel's own check, a
    // lattice frame on the edge, stands behind it for a payload that arrives without one.)
    expect(errors[0]).toEqual({
      code: "compiler/port-incompatible",
      message: 'Edge "impostor:reader:sdf" connects pointset<points position:vec3f> to pointset<points distance:f32>.',
    });
  });

  it("a mesh input that is not a mesh, and a Resolution that leaves the mesh no room", () => {
    const grid = { type: "pointGrid", parameters: { count: 16, cols: 4, rows: 4 } };
    const notMesh = errorsOf(compile({ grid, sdf: SDF, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, [{ from: "grid", to: "sdf", port: "mesh" }, { from: "sdf", to: "reader", port: "sdf" }], "reader"));
    expect(notMesh.find((error) => error.message.startsWith('Node "sdf"'))?.message).toContain("claims grid:4x4, not a mesh");
    const tight = errorsOf(compile({ mesh: MESH, sdf: { type: "meshSdf", parameters: { resolution: 8, bandCells: 3 } }, reader: kernelNode(reader("q.d = sdfAt(p.position);")) }, FIELD_WIRES, "reader"));
    expect(tight.find((error) => error.message.startsWith('Node "sdf"'))?.message).toContain("Resolution is at least 9");
  });

  it("the advanced kernel's spawn hook, which the field does not reach", () => {
    const advanced = {
      type: "pointKernelAdvanced",
      parameters: {
        capacity: 4,
        attributes: ADVANCED_ATTRIBUTES,
        kernel: reader("q.d = 1.0;"),
        spawn: "fn spawn(child: Point, ctx: PointCtx) -> Point {\n  var q = child;\n  q.d = sdfAt(child.position);\n  return q;\n}",
      },
    };
    const errors = errorsOf(compile({ mesh: MESH, sdf: SDF, reader: advanced }, FIELD_WIRES, "reader"));
    expect(errors.some((error) => error.message.includes("the sdf input reaches the kernel only"))).toBe(true);
  });
});
