import { describe, expect, it } from "vitest";

import { classifyEdit, compileGraph } from "../../compiler/index.ts";
import type { CompiledGraph } from "../../compiler/index.ts";
import { prepareFrameCompiler } from "../../compiler/frame-compile.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { effectiveParameterSchema } from "../../domain/parameters/resolve.ts";
import type { GraphDocument } from "../../domain/types/graph.ts";
import { generateKernelModule } from "../../points/codegen.ts";
import { nbrIndexWords, nbrWorkWords } from "../../points/neighbours.ts";
import type { DispatchPassDescriptor } from "../../runtime/backend/plan.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointKernelNode } from "./points.ts";
import { pointStorageId } from "./point-storage.ts";

/**
 * T1946b — the Point Kernel's neighbour grid at the compiler: what a kernel that calls
 * `nbrQuery` gets (seven build passes before its own, two buffers, one binding), what one
 * that does not call it is left with (exactly what it had: §V309), and what is refused by name
 * (§V288). What the grid HOLDS and what a query finds is asserted on a device, in
 * `runtime/backend/vgpu/neighbours.gpu.test.ts`.
 *
 * The cost of getting the second half wrong is every shipped kernel recompiled, or worse,
 * re-bound, for a feature it never asked for.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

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

const ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "alive", type: "f32", default: [1] },
  { name: "near", type: "u32", default: [0] },
  { name: "tint", type: "vec4f", default: [1, 1, 1, 1] },
]);

const QUERYING = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  var it = nbrQuery(p.position, 0.1);
  var n = 0u;
  while (nbrNext(&it)) {
    n += 1u;
  }
  q.near = n;
  return q;
}`;

const PLAIN = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.near = ctx.index;
  return q;
}`;

const kernelNode = (parameters: Record<string, unknown>): Record<string, unknown> => ({
  id: "subject",
  type: "pointKernel",
  definitionVersion: 1,
  position: { x: 0, y: 0 },
  parameters: { capacity: 1000, attributes: ATTRIBUTES, ...parameters },
});

function documentOf(subject: Record<string, unknown>): GraphDocument {
  return {
    revision: 1,
    nodes: {
      subject,
      draw: { id: "draw", type: "renderPoints", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { count: 1000, sizePixels: 2 } },
      out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
    },
    edges: {
      draw: { id: "draw", source: { nodeId: "subject", portId: "out" }, target: { nodeId: "draw", portId: "points" } },
      out: { id: "out", source: { nodeId: "draw", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
    groups: {},
  } as never;
}

const requestFor = (document: GraphDocument, extra: Record<string, unknown> = {}) =>
  ({ graph: document, settings: SETTINGS, registry, capabilities: CAPABILITIES, ...extra }) as never;

const compile = (parameters: Record<string, unknown>): CompiledGraph => compileGraph(requestFor(documentOf(kernelNode(parameters))));

/** The subject's dispatches, in plan order (the loop markers of its steps left out). */
const subjectPasses = (plan: CompiledGraph): DispatchPassDescriptor[] =>
  plan.passes.filter((pass) => pass.kind === "dispatch" && (pass as { nodeId?: string }).nodeId === "subject") as never;

/** The subject's errors (a refused kernel leaves the drawing downstream with nothing to draw). */
const errorsOf = (plan: CompiledGraph): string[] =>
  plan.diagnostics.filter((d) => d.severity === "error" && d.nodeId === "subject").map((d) => d.message);

describe("Point Kernel neighbour grid at the compiler (T1946b)", () => {
  it("a kernel that calls nbrQuery builds the grid in seven passes before its own, and binds it once", () => {
    const plan = compile({ kernel: QUERYING, neighbourGrid: "32", neighbourCell: 0.05 });
    expect(errorsOf(plan)).toEqual([]);
    const passes = subjectPasses(plan);
    expect(passes.map((pass) => pass.id.split("#")[1])).toEqual([
      "subject:nbr:clear",
      "subject:nbr:count",
      "subject:nbr:blocks",
      "subject:nbr:top",
      "subject:nbr:add",
      "subject:nbr:scatter",
      "subject:nbr:rank",
      "subject:kernel",
    ]);
    const index = scratchResourceId("subject" as never, "neighbours");
    const work = scratchResourceId("subject" as never, "neighboursWork");
    // 32³ buckets: 64 scan blocks; 1000 slots: four workgroups of 256.
    expect(passes.map((pass) => pass.workgroups)).toEqual([[129, 1, 1], [4, 1, 1], [64, 1, 1], [1, 1, 1], [64, 1, 1], [4, 1, 1], [4, 1, 1], [16, 1, 1]]);
    expect(plan.resources.find((resource) => resource.id === index)).toMatchObject({ kind: "buffer" });
    expect((plan.resources.find((resource) => resource.id === index) as { size?: number; bytes?: number }) ?? {}).toBeTruthy();
    // The count pass reads the positions where pointAt reads them: this node's own read half.
    const count = passes[1] as DispatchPassDescriptor;
    expect(count.buffers?.find((buffer) => buffer.binding === "positions")).toMatchObject({ resourceId: pointStorageId("subject"), half: "read", bytes: 1000 * 16 });
    // The kernel binds the index, read-only, and nothing else new.
    const kernel = passes[7] as DispatchPassDescriptor;
    expect(kernel.buffers?.filter((buffer) => buffer.resourceId === index).map((buffer) => buffer.binding)).toEqual(["nbrGrid"]);
    expect(kernel.buffers?.some((buffer) => buffer.resourceId === work)).toBe(false);
    // Every build pass carries the cell and its inverse.
    expect(passes.slice(0, 7).map((pass) => pass.uniforms)).toEqual(new Array(7).fill({ count: 1000, grid: 32, cell: 0.05, inverse: 20 }));
  });

  it("sizes its two buffers from the grid and the capacity", () => {
    const plan = compile({ kernel: QUERYING, neighbourGrid: "16" });
    const size = (id: string): number | undefined => {
      const resource = plan.resources.find((entry) => entry.id === id) as { stride?: number; capacity?: number } | undefined;
      return resource === undefined ? undefined : (resource.stride ?? 0) * (resource.capacity ?? 0);
    };
    expect(size(scratchResourceId("subject" as never, "neighbours"))).toBe(4 * nbrIndexWords(16, 1000));
    expect(size(scratchResourceId("subject" as never, "neighboursWork"))).toBe(4 * nbrWorkWords(16, 1000));
    expect(nbrIndexWords(16, 1000)).toBe(4 + 4096 + 1 + 1000);
    expect(nbrWorkWords(16, 1000)).toBe(3 * 1000 + 8);
  });

  it("a kernel that does not call it builds nothing, binds nothing and is the text it was, whatever is stored", () => {
    const before = subjectPasses(compile({ kernel: PLAIN }));
    const stored = subjectPasses(compile({ kernel: PLAIN, neighbourCell: 0.3, neighbourGrid: "64", neighbourMask: "alive" }));
    expect(before.map((pass) => pass.id)).toEqual(["subject#subject:kernel"]);
    expect(stored).toEqual(before);
    // The module itself: offered a grid it does not call, it writes the same bytes.
    const request = {
      attributes: [{ name: "position", type: "vec3f" as const, default: [0, 0, 0] }],
      reads: ["position"],
      writes: ["position"],
      storage: { reads: { position: { group: "g:read", offset: 0 } }, writes: { position: { group: "g:write", offset: 0 } } },
      kernel: "fn process(p: Point, ctx: PointCtx) -> Point {\n  return p;\n}",
    };
    const plain = generateKernelModule(request);
    const offered = generateKernelModule({ ...request, neighbours: { grid: 32 } });
    expect(plain.ok && offered.ok).toBe(true);
    if (plain.ok && offered.ok) {
      expect(String(offered.wgsl)).toBe(String(plain.wgsl));
      expect(offered.buffers).toEqual(plain.buffers);
      expect(offered.usesNeighbours).toBe(false);
    }
  });

  it("shows its parameters on a kernel that calls the helpers, or that stored one, and on no other", () => {
    const keys = (stored: Record<string, unknown>): string[] =>
      Object.keys(effectiveParameterSchema(pointKernelNode, stored)).filter((key) => key.startsWith("neighbour")).sort();
    expect(keys({ kernel: PLAIN })).toEqual([]);
    expect(keys({ kernel: `// nbrQuery(p, r) in a comment asks for nothing\n${PLAIN}` })).toEqual([]);
    expect(keys({ kernel: QUERYING })).toEqual(["neighbourCell", "neighbourGrid", "neighbourMask", "neighbours"]);
    expect(keys({ kernel: PLAIN, neighbourMask: "alive" })).toEqual(["neighbourMask"]);
    // In the group predicate too: it compiles into the same module.
    expect(keys({ kernel: PLAIN, group: "nbrCount() > 0u" })).toEqual(["neighbourCell", "neighbourGrid", "neighbourMask", "neighbours"]);
  });

  it("Neighbour Mask binds the attribute it names, where the kernel reads it", () => {
    const passes = subjectPasses(compile({ kernel: QUERYING, neighbourMask: "alive" }));
    expect(errorsOf(compile({ kernel: QUERYING, neighbourMask: "alive" }))).toEqual([]);
    const mask = passes[1]?.buffers?.find((buffer) => buffer.binding === "mask");
    expect(mask).toMatchObject({ resourceId: pointStorageId("subject"), half: "read", bytes: 1000 * 4 });
    expect(String(passes[1]?.shader)).toContain("bitcast<f32>(mask[i]) != 0.0");
    expect(String(subjectPasses(compile({ kernel: QUERYING, neighbourMask: "near" }))[1]?.shader)).toContain("mask[i] != 0u");
  });

  it("refuses by name what it cannot build", () => {
    expect(errorsOf(compile({ kernel: QUERYING, neighbourMask: "ghost" }))).toEqual([
      'Node "subject": Neighbour Mask is "ghost", which is not an attribute of this kernel (f32 and u32 attributes: alive, near).',
    ]);
    expect(errorsOf(compile({ kernel: QUERYING, neighbourMask: "tint" }))).toEqual([
      'Node "subject": Neighbour Mask is "tint", which is vec4f, not f32 or u32 (f32 and u32 attributes: alive, near).',
    ]);
    // A grid that is not a power of two would not wrap: the choice is refused where it resolves.
    expect(errorsOf(compile({ kernel: QUERYING, neighbourGrid: "48" }))).toEqual([
      'Parameter "neighbourGrid" got "48", which is not one of: 16, 32, 64, 128.',
    ]);
    // The grid keys points by position: a Point Kernel's schema cannot lack it (its output promises it).
    const noPosition = JSON.stringify([{ name: "spot", type: "vec3f", default: [0, 0, 0] }]);
    expect(errorsOf(compile({ kernel: QUERYING.replaceAll("position", "spot"), attributes: noPosition })).join("\n")).toContain(
      'the schema must include { name: "position", type: "vec3f" }',
    );
  });

  it("refuses the helpers on the advanced kernel and in its spawn hook, by name", () => {
    const advanced = (parameters: Record<string, unknown>): string[] =>
      errorsOf(
        compileGraph(
          requestFor(
            documentOf({
              id: "subject",
              type: "pointKernelAdvanced",
              definitionVersion: 1,
              position: { x: 0, y: 0 },
              parameters: {
                capacity: 64,
                attributes: JSON.stringify([
                  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
                  { name: "id", type: "u32", semantic: "id", default: [0] },
                ]),
                ...parameters,
              },
            }),
          ),
        ),
      );
    expect(advanced({ kernel: QUERYING.replace("q.near = n;", "q.position.x += f32(n);") }).join("\n")).toContain(
      "kernel calls nbrQuery(...)/nbrNext(...), which the advanced (lifecycle) kernel does not offer",
    );
    expect(
      advanced({ spawn: "fn spawn(child: Point, ctx: PointCtx) -> Point {\n  var c = child;\n  c.position.x = f32(nbrCount());\n  return c;\n}\n" }).join("\n"),
    ).toContain("spawn hook calls nbrQuery(...)/nbrNext(...), but the neighbour grid is a plain Point Kernel's");
  });

  it("Neighbour Cell is a value: driven, it changes the build's uniforms and nothing else", () => {
    const driven = {
      mode: "expression",
      bindings: { expression: { kind: "expression", source: "0.05 + 0.05 * (frame >= 1)" }, static: { kind: "static", value: 0.05 } },
    };
    const document = documentOf(kernelNode({ kernel: QUERYING, neighbourCell: driven }));
    const frameAt = (frameIndex: number) => ({ frame: { timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "offline" as const, randomSeed: 7 } });
    const prepared = prepareFrameCompiler(requestFor(document));
    expect(prepared.uniformOnly, prepared.reason ?? "").toBe(true);
    const spliced = prepared.compileFrame(frameAt(1));
    const full = compileGraph(requestFor(document, { resolution: frameAt(1) }));
    expect(spliced?.passes).toEqual(full.passes);
    const count = (spliced?.passes ?? []).find((pass) => pass.id === "subject#subject:nbr:count") as DispatchPassDescriptor;
    expect(count.uniforms).toEqual({ count: 1000, grid: 32, cell: 0.1, inverse: 10 });
  });
});

/**
 * T1980b — NEIGHBOURS OFF. Use is detected from the kernel's text, so a kernel whose queries
 * sit behind one of its own values at 0 (cable contact a look switches off) built the grid
 * every frame all the same: seven passes and two buffers for nothing. Off is STRUCTURE, as a
 * Mesh SDF's Build Once is: the passes and buffers leave the plan, and the helpers, still
 * called, walk nothing (what they hand back is asserted on Dawn, `neighbours.gpu.test.ts`).
 */
describe("Point Kernel Neighbours Off (T1980b)", () => {
  /** The cable shape: the search is gated by a value, so the text calls the helpers either way. */
  const GATED = QUERYING.replace("var n = 0u;", "var n = 0u;\n  if (ctx.params.contact == 0.0) { q.near = 0u; return q; }").replace(
    "fn process",
    "struct Params {\n  contact: f32, // @default 0  Contact on (1) or off (0).\n}\n\nfn process",
  );
  const index = scratchResourceId("subject" as never, "neighbours");
  const work = scratchResourceId("subject" as never, "neighboursWork");

  it("off: the plan is the kernel without the helpers, pass for pass, with no grid buffer and no binding", () => {
    const off = compile({ kernel: GATED, neighbours: false });
    expect(errorsOf(off)).toEqual([]);
    expect(subjectPasses(off).map((pass) => pass.id)).toEqual(["subject#subject:kernel"]);
    expect(off.passes.length).toBe(compile({ kernel: PLAIN }).passes.length);
    expect(off.resources.some((resource) => resource.id === index || resource.id === work)).toBe(false);
    const kernel = subjectPasses(off)[0] as DispatchPassDescriptor;
    expect(kernel.buffers?.map((buffer) => buffer.binding)).toEqual(subjectPasses(compile({ kernel: PLAIN }))[0]?.buffers?.map((buffer) => buffer.binding));
    // The helpers are still there for the kernel's calls, over no binding: every walk ends at once.
    expect(String(kernel.shader)).toContain("fn nbrNext(q: ptr<function, NbrQuery>) -> bool { return false; }");
    expect(String(kernel.shader)).not.toContain("nbrGrid");
  });

  it("off reads none of the grid's other parameters: a mask it would not use is not refused", () => {
    expect(errorsOf(compile({ kernel: GATED, neighbours: false, neighbourMask: "ghost" }))).toEqual([]);
    // On, the same values are refused by name as before.
    expect(errorsOf(compile({ kernel: GATED, neighbourMask: "ghost" }))).toHaveLength(1);
  });

  it("on: exactly the plan the kernel had before the switch existed, stored or left at its default", () => {
    const before = compile({ kernel: GATED });
    expect(compile({ kernel: GATED, neighbours: true }).passes).toEqual(before.passes);
    expect(subjectPasses(before).map((pass) => pass.id.split(":").at(-1))).toEqual(["clear", "count", "blocks", "top", "add", "scatter", "rank", "kernel"]);
  });

  it("the Neighbours parameter is shown with the others, and greys them while off", () => {
    const schema = effectiveParameterSchema(pointKernelNode, { kernel: GATED, neighbours: false });
    expect(schema["neighbours"]).toMatchObject({ type: "boolean", default: true, compileTime: true });
    for (const key of ["neighbourCell", "neighbourGrid", "neighbourMask"]) {
      expect(schema[key]?.inactiveWhen?.({ neighbours: false }), key).toBe("Neighbours is Off: no grid is built.");
      expect(schema[key]?.inactiveWhen?.({ neighbours: true }), key).toBeNull();
    }
  });

  it("flipping it rebuilds the plan: an edit is a recompile, never a uniform write", () => {
    const document = documentOf(kernelNode({ kernel: GATED, neighbours: true }));
    expect(classifyEdit({ kind: "parameter", nodeId: "subject" as never, parameters: ["neighbours"] }, { graph: document, registry }).work).toBe("recompile-region");
    // Neighbour Cell, beside it, stays a value.
    expect(classifyEdit({ kind: "parameter", nodeId: "subject" as never, parameters: ["neighbourCell"] }, { graph: document, registry }).work).toBe("uniform-update");
  });

  it("driven by an expression it is still structure: every frame compiles in full, and the plan follows the value", () => {
    const driven = {
      mode: "expression",
      bindings: { expression: { kind: "expression", source: "frame >= 1" }, static: { kind: "static", value: false } },
    };
    const document = documentOf(kernelNode({ kernel: GATED, neighbours: driven }));
    const prepared = prepareFrameCompiler(requestFor(document));
    expect(prepared.uniformOnly).toBe(false);
    expect(prepared.reason).toContain('animates "neighbours", which is structural');
    const frameAt = (frameIndex: number) => ({ frame: { timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "offline" as const, randomSeed: 7 } });
    const at = (frameIndex: number): number => subjectPasses(compileGraph(requestFor(document, { resolution: frameAt(frameIndex) }))).length;
    expect([at(0), at(1)]).toEqual([1, 8]);
  });
});
