import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { CompiledGraph } from "../../compiler/index.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1582b — the Point Kernel's LOOKUP input, at the compiler: what is refused, by name
 * (§V288), and what a lookup nobody reads costs (§V309). What a lookup READS is asserted
 * on a device, in `runtime/backend/vgpu/kernel-lookup.gpu.test.ts`.
 *
 * A refusal here stands between an author and a picture that is plausible and wrong: an
 * attribute that is not there read as zeros, a vec4 read as a vec3, a mesh read off a
 * point cloud. Each case names the attribute and says what the other point set carries,
 * because the whole error class is a typo or a wrong wire.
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

const SOURCE_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "tag", type: "f32", default: [0] },
]);
const READER_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "acc", type: "f32", default: [0] },
]);

const SOURCE = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.tag = f32(ctx.index);
  return q;
}`;

/** A reader whose body is the case: `declares` is its struct Lookup, `reads` one statement. */
const reader = (declares: string, reads: string): string => `${declares}
fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  ${reads}
  return q;
}`;

interface Node {
  readonly id: string;
  readonly type?: string;
  readonly kernel?: string;
  readonly capacity?: number;
  readonly attributes?: string;
  readonly lookup?: string;
  readonly parameters?: Record<string, unknown>;
}

function compile(nodes: ReadonlyArray<Node>): CompiledGraph {
  const last = nodes[nodes.length - 1] as Node;
  const graphNodes: Record<string, unknown> = {
    draw: { id: "draw", type: "renderPoints", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: last.capacity ?? 8, sizePixels: 2 } },
    out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
  };
  const edges: Record<string, unknown> = {
    draw: { id: "draw", source: { nodeId: last.id, portId: "out" }, target: { nodeId: "draw", portId: "points" } },
    out: { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  };
  for (const node of nodes) {
    graphNodes[node.id] = {
      id: node.id,
      type: node.type ?? "pointKernel",
      definitionVersion: 1,
      position: { x: 0, y: 0 },
      parameters: node.parameters ?? {
        capacity: node.capacity ?? 8,
        attributes: node.attributes ?? READER_ATTRIBUTES,
        kernel: node.kernel,
      },
    };
    if (node.lookup !== undefined) {
      edges[`lookup:${node.id}`] = {
        id: `lookup:${node.id}`,
        source: { nodeId: node.lookup, portId: "out" },
        target: { nodeId: node.id, portId: "lookup" },
      };
    }
  }
  const graph = { revision: 1, nodes: graphNodes, edges, groups: {} } as never as GraphDocument;
  return compileGraph({ graph, settings: SETTINGS, registry: createNodeRegistry(allNodeDefinitions).view(), capabilities: CAPABILITIES });
}

/** Errors on the kernels. A refused kernel publishes no edge, and the draw after it says so too. */
const errorsOf = (plan: CompiledGraph): Array<{ code: string; message: string }> =>
  plan.diagnostics
    .filter((d) => d.severity === "error" && d.nodeId !== "draw")
    .map((d) => ({ code: d.code, message: d.message }));

const source: Node = { id: "src", kernel: SOURCE, capacity: 5, attributes: SOURCE_ATTRIBUTES };
const GOOD = reader("struct Lookup { tag: f32 }", "q.acc = lookupAt(ctx.index).tag;");

const kernelPass = (plan: CompiledGraph, nodeId: string) =>
  plan.passes.find((pass) => pass.kind === "dispatch" && pass.id === `${nodeId}#${nodeId}:kernel`) as
    | { shader: string; buffers: ReadonlyArray<{ binding: string; resourceId: string; half?: string }> }
    | undefined;

describe("kernel lookup: what compiles (T1582b)", () => {
  it("a reader of another capacity compiles, and binds the producer's buffer at the half its edge names", () => {
    const plan = compile([source, { id: "reader", kernel: GOOD, lookup: "src" }]);
    expect(errorsOf(plan)).toEqual([]);
    const bound = kernelPass(plan, "reader")?.buffers.filter((buffer) => buffer.resourceId === pointStorageId("src"));
    // The write half is where an ordinary producer's THIS-frame data is (§V231).
    expect(bound?.map((buffer) => buffer.half)).toEqual(["write"]);
    // The producer is ordered first: that, and the half, are what "this frame" means.
    expect(plan.order.indexOf("src" as never)).toBeLessThan(plan.order.indexOf("reader" as never));
  });

  it("a wired lookup the kernel never reads binds nothing and changes no shader text (§V309)", () => {
    const incurious = reader("", "q.acc = 1.0;");
    const wired = kernelPass(compile([source, { id: "reader", kernel: incurious, lookup: "src" }]), "reader");
    const bare = kernelPass(compile([{ id: "reader", kernel: incurious }]), "reader");
    expect(wired?.shader).toBe(bare?.shader);
    expect(wired?.buffers).toEqual(bare?.buffers);
    // The guard's legitimate case: the same wire, read, does bind.
    const curious = kernelPass(compile([source, { id: "reader", kernel: GOOD, lookup: "src" }]), "reader");
    expect(curious?.buffers.length).toBe((bare?.buffers.length ?? 0) + 1);
  });
});

describe("kernel lookup: what is refused, by name (T1582b, §V288)", () => {
  it("an attribute the other point set does not carry: names it and lists what is carried", () => {
    const kernel = reader("struct Lookup { normal: vec3f }", "q.position = lookupAt(ctx.index).normal;");
    expect(errorsOf(compile([source, { id: "reader", kernel, lookup: "src" }]))).toEqual([
      {
        code: "node.points.input",
        message:
          'Node "reader": struct Lookup declares "normal", which the point set on the lookup input does not carry (carries: position: vec3f, tag: f32).',
      },
    ]);
  });

  it("an attribute at another type: says both types", () => {
    const kernel = reader("struct Lookup { tag: vec3f }", "q.position = lookupAt(ctx.index).tag;");
    expect(errorsOf(compile([source, { id: "reader", kernel, lookup: "src" }]))).toEqual([
      {
        code: "node.points.input",
        message:
          'Node "reader": struct Lookup declares "tag" as vec3f, but it is f32 on the lookup input (carries: position: vec3f, tag: f32).',
      },
    ]);
  });

  it("lookupAt with nothing wired", () => {
    const errors = errorsOf(compile([{ id: "reader", kernel: GOOD }]));
    expect(errors.map((error) => error.code)).toEqual(["node.points.kernel"]);
    expect(errors[0]?.message).toContain("nothing is wired to the lookup input");
  });

  it("lookupAt with no struct Lookup to return", () => {
    const kernel = reader("", "q.acc = lookupAt(ctx.index).tag;");
    const errors = errorsOf(compile([source, { id: "reader", kernel, lookup: "src" }]));
    expect(errors.map((error) => error.code)).toEqual(["node.points.kernel"]);
    expect(errors[0]?.message).toContain("declares no `struct Lookup { … }`");
  });

  it("triangles and a grid asked of a point set that claims neither", () => {
    const triangles = reader("", "q.acc = f32(lookupTriangle(ctx.index).x);");
    expect(errorsOf(compile([source, { id: "reader", kernel: triangles, lookup: "src" }]))[0]?.message).toContain("claims no mesh");
    const grid = reader("", "q.acc = f32(ctx.lookup.cols);");
    expect(errorsOf(compile([source, { id: "reader", kernel: grid, lookup: "src" }]))[0]?.message).toContain(
      "publishes no grid topology and no strips",
    );
    // The legitimate case beside them: the count needs no claim.
    const count = reader("", "q.acc = f32(ctx.lookup.count);");
    expect(errorsOf(compile([source, { id: "reader", kernel: count, lookup: "src" }]))).toEqual([]);
  });

  it("a point set with a live count, whose dead slots a slot read cannot tell from live ones", () => {
    const counted: Node = { id: "src", type: "pointKernelAdvanced", parameters: { capacity: 5 } };
    const kernel = reader("struct Lookup { position: vec3f }", "q.position = lookupAt(ctx.index).position;");
    const errors = errorsOf(compile([counted, { id: "reader", kernel, lookup: "src" }]));
    expect(errors.map((error) => error.code)).toEqual(["node.points.input"]);
    expect(errors[0]?.message).toContain("carries a GPU live count");
  });

  it("two kernels that read each other are a cycle, refused like any other", () => {
    const a: Node = { id: "a", kernel: GOOD, attributes: SOURCE_ATTRIBUTES, lookup: "b" };
    const b: Node = { id: "b", kernel: GOOD, attributes: SOURCE_ATTRIBUTES, lookup: "a" };
    const errors = errorsOf(compile([a, b]));
    expect(errors.map((error) => error.code)).toContain("compiler/cycle");
  });

  it("the advanced kernel and its spawn hook are refused the same way, each named for itself", () => {
    const body = reader("struct Lookup { tag: f32 }", "q.position.x = lookupAt(ctx.index).tag;");
    const unwired = errorsOf(compile([{ id: "adv", type: "pointKernelAdvanced", parameters: { capacity: 8, kernel: body } }]));
    expect(unwired.map((error) => error.code)).toEqual(["node.points.kernel"]);
    expect(unwired[0]?.message).toContain("kernel calls lookupAt(...) or lookupTriangle(...), but nothing is wired to the lookup input");

    /* The hook is its own module: the kernel's struct does not reach it, and a hook that
       names an attribute the body lacks is refused for the hook's own struct. */
    const hookOf = (declares: string): string => `${declares}
fn spawn(child: Point, ctx: PointCtx) -> Point {
  var q = child;
  q.position.x = lookupAt(0u).tag;
  return q;
}`;
    const advanced = (spawn: string): Node => ({ id: "adv", type: "pointKernelAdvanced", lookup: "src", parameters: { capacity: 8, kernel: body, spawn } });
    const bare = errorsOf(compile([source, advanced(hookOf(""))]));
    expect(bare.map((error) => error.code)).toEqual(["node.points.spawn"]);
    expect(bare[0]?.message).toContain("spawn hook calls lookupAt(...), but declares no `struct Lookup { … }`");
    const missing = errorsOf(compile([source, advanced(hookOf("struct Lookup { normal: vec3f }"))]));
    expect(missing.map((error) => error.code)).toEqual(["node.points.input"]);
    expect(missing[0]?.message).toContain('struct Lookup declares "normal"');
    // The legitimate case beside them: kernel and hook each with a struct the body answers.
    expect(errorsOf(compile([source, advanced(hookOf("struct Lookup { tag: f32 }"))]))).toEqual([]);
  });

  it("a spawn hook that reads no lookup keeps its text and its bindings with the lookup wired (§V309)", () => {
    const body = reader("", "q.position.x = 1.0;");
    const spawn = "fn spawn(child: Point, ctx: PointCtx) -> Point {\n  return child;\n}";
    const hookPass = (plan: CompiledGraph) =>
      plan.passes.find((pass) => pass.id === "adv#adv:spawnHook") as { shader: string; buffers: ReadonlyArray<unknown> } | undefined;
    const wired = hookPass(compile([source, { id: "adv", type: "pointKernelAdvanced", lookup: "src", parameters: { capacity: 8, kernel: body, spawn } }]));
    const unwired = hookPass(compile([{ id: "adv", type: "pointKernelAdvanced", parameters: { capacity: 8, kernel: body, spawn } }]));
    expect(wired?.shader).toBeDefined();
    expect(wired?.shader).toBe(unwired?.shader);
    expect(wired?.buffers).toEqual(unwired?.buffers);
  });
});
