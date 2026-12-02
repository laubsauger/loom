import { describe, expect, it } from "vitest";
import { MAX_POINT_COUNT, packedBytes } from "../../points/packing.ts";
import { createHash } from "node:crypto";

import { classifyEdit } from "../../compiler/recompile.ts";
import { testGraph, testNode } from "../../compiler/test-support.ts";
import { listExamples } from "../../examples/catalogue.ts";
import { runExample } from "../../examples/runner.ts";
import { effectiveParameterSchema } from "../../domain/parameters/resolve.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";
import { pointKernelAdvancedNode, pointKernelNode } from "./index.ts";
import { reflectParamsStruct as reflectFromNode } from "./custom-wgsl.ts";
import { reflectParamsStruct, extractParamsStruct } from "./params-reflection.ts";
import { compileContext } from "./test-support.ts";
import { pointStorageId } from "./point-storage.ts";
import type { ParameterValue } from "../../domain/types/parameters.ts";
import { readExecutionPlan, type PassDescriptor } from "../../runtime/backend/plan.ts";

/**
 * T900 — POINT KERNELS ON THE REFLECTION, NOT ON THE FIXED SLOTS.
 *
 * §T880 landed `struct Params` reflection "as the RIGHT design, not the fixed-slot shortcut",
 * and the point kernels stayed on `value1`..`value4` — four generic slots named for their
 * INDEX rather than their meaning, with a hard ceiling of four. This file is the gate for
 * bringing them across BY REUSE, and its four load-bearing claims are:
 *
 *  1. ONE reflector. `custom-wgsl.ts` and the kernels read the same function, so a kernel's
 *     `lightColor: vec4f` and a shader's cannot come to mean different things.
 *  2. THE INVALIDATION SPLIT (§V5 vs the compile-time class). One reflection pass yields two
 *     classes: a reflected field is a UNIFORM WRITE and must never rebuild; the attribute
 *     schema is `compileTime` and MUST rebuild. Both directions are asserted, because getting
 *     it wrong in either direction is a shipped bug — every knob-turn recompiling the
 *     pipeline, or a layout change that silently never takes effect.
 *  3. §V588's budget, LOUD. Nine attributes is a diagnostic that names the number, never a
 *     silent truncation and never B33's silent pipeline failure.
 *  4. MIGRATION: parse forever, emit never. Shipped looms hold `value1`..`value4` and their
 *     kernels read `ctx.value1`; both keep working, and every shipped kernel resolves
 *     BYTE-EQUAL at frame 0.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

/** A kernel that declares knobs the way `customWgsl` does — and reads them the same way. */
const PARAM_KERNEL = `struct Params {
  orbitSpeed: f32,
  lightColor: vec4f,
  offset: vec2f,
};

fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = q.position + vec3f(ctx.params.offset, 0.0) * ctx.params.orbitSpeed * ctx.delta;
  return q;
}`;

/** The historical shape: one numbered slot, a comment where the name should have been. */
const SLOT_KERNEL = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  // value1 is the orbit speed. It says so here because the parameter could not say it.
  q.position = q.position * (1.0 + ctx.value1 * ctx.delta);
  return q;
}`;

const attributesOf = (count: number): string =>
  JSON.stringify([
    { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
    ...Array.from({ length: count - 1 }, (_unused, index) => ({
      name: `extra${index}`,
      type: "f32",
      default: [0],
    })),
  ]);

const errorsOf = (result: { diagnostics?: ReadonlyArray<{ severity: string; message: string }> }): string =>
  (result.diagnostics ?? [])
    .filter((diagnostic) => diagnostic.severity === "error")
    .map((diagnostic) => diagnostic.message)
    .join(" | ");

const kernelShader = (parameters: Record<string, ParameterValue>): string => {
  const result = pointKernelNode.compile(compileContext({ nodeId: "sim", outputs: [], parameters }));
  expect(errorsOf(result)).toBe("");
  const pass = result.passes[0] as { shader: string; uniforms: Record<string, unknown> };
  return pass.shader;
};

const kernelPass = (parameters: Record<string, ParameterValue>) => {
  const result = pointKernelNode.compile(compileContext({ nodeId: "sim", outputs: [], parameters }));
  expect(errorsOf(result)).toBe("");
  return result.passes[0] as { shader: string; uniforms: Record<string, number | readonly number[]> };
};

describe("T900 — one reflector, shared with customWgsl", () => {
  it("is literally the same function the customWgsl node exports", () => {
    // Not "produces the same answer" — the SAME reference. A second implementation that
    // agrees today is the thing §V349 is about; this cannot drift because there is one.
    expect(reflectFromNode).toBe(reflectParamsStruct);
  });

  it("reads a kernel's struct Params exactly as it reads a shader's", () => {
    expect(reflectParamsStruct(PARAM_KERNEL)).toEqual([
      { name: "orbitSpeed", wgsl: "f32" },
      { name: "lightColor", wgsl: "vec4f" },
      { name: "offset", wgsl: "vec2f" },
    ]);
  });

  it("lifts the declaration out of the kernel body without touching the rest", () => {
    const { declaration, rest } = extractParamsStruct(PARAM_KERNEL);
    expect(declaration.startsWith("struct Params")).toBe(true);
    expect(rest).not.toContain("struct Params");
    expect(rest).toContain("fn process(p: Point, ctx: PointCtx) -> Point");
    // The author's own bytes, hoisted — not a re-emission that could disagree with them.
    expect(PARAM_KERNEL).toContain(declaration);
  });

  it("ignores a struct Params written inside a comment, and cuts nothing", () => {
    const commented = `// struct Params { fake: f32 };\n${SLOT_KERNEL}`;
    expect(reflectParamsStruct(commented)).toEqual([]);
    expect(extractParamsStruct(commented).rest).toBe(commented);
  });
});

describe("T900 — the kernel's Params become named typed controls (§V805)", () => {
  it("names the knobs after their meaning, with no ceiling of four", () => {
    const six = `struct Params { a: f32, b: f32, c: f32, d: f32, e: f32, f: f32 };\n${SLOT_KERNEL.replace("ctx.value1", "ctx.params.f")}`;
    const schema = pointKernelNode.parametersFor?.({ kernel: six }) ?? {};
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      expect(schema[name]?.type, name).toBe("number");
    }
    // The point of the whole task: six is more than four, and nothing had to be widened.
    expect(Object.keys(schema).filter((key) => /^[a-f]$/.test(key))).toHaveLength(6);
  });

  it("types each control from the field, and forks vec4f by NAME just as customWgsl does", () => {
    const schema = pointKernelNode.parametersFor?.({ kernel: PARAM_KERNEL }) ?? {};
    expect(schema["orbitSpeed"]).toMatchObject({ type: "number", label: "Orbit Speed" });
    expect(schema["lightColor"]).toMatchObject({ type: "color", space: "display" });
    expect(schema["offset"]).toMatchObject({ type: "vector", size: 2 });
  });

  it("reaches the kernel as ctx.params.<name>, mirrored into the ONE uniform block", () => {
    const pass = kernelPass({ kernel: PARAM_KERNEL, orbitSpeed: 2.5, lightColor: [1, 0, 0, 1], offset: [3, 4] });
    expect(pass.shader).toContain("params: Params,");
    expect(pass.shader).toContain("struct Params");
    // Declared before the PointCtx that carries it — WGSL has no forward declarations.
    expect(pass.shader.indexOf("struct Params")).toBeLessThan(pass.shader.indexOf("struct PointCtx"));
    expect(pass.uniforms["p_orbitSpeed"]).toBe(2.5);
    expect(pass.uniforms["p_lightColor"]).toEqual([1, 0, 0, 1]);
    expect(pass.uniforms["p_offset"]).toEqual([3, 4]);
  });

  it("costs a kernel that declares nothing exactly nothing (§V309)", () => {
    const shader = kernelShader({ kernel: SLOT_KERNEL });
    expect(shader).not.toContain("Params");
    expect(shader).not.toContain("kernelFrame.p_");
  });

  it("refuses a field it cannot turn into a control, by name (§V288)", () => {
    const result = pointKernelNode.compile(
      compileContext({
        nodeId: "sim",
        outputs: [],
        parameters: { kernel: `struct Params { m: mat4x4f };\n${SLOT_KERNEL}` },
      }),
    );
    expect(errorsOf(result)).toContain('struct Params field "m" is mat4x4f');
  });

  it("refuses a field that would shadow one of the node's own parameters", () => {
    const result = pointKernelNode.compile(
      compileContext({
        nodeId: "sim",
        outputs: [],
        parameters: { kernel: `struct Params { capacity: f32 };\n${SLOT_KERNEL}` },
      }),
    );
    expect(errorsOf(result)).toContain('struct Params declares "capacity"');
  });

  it("gives the advanced kernel's spawn hook the SAME knobs, from one declaration", () => {
    const result = pointKernelAdvancedNode.compile(
      compileContext({
        nodeId: "sim",
        outputs: [],
        parameters: {
          capacity: 256,
          kernel: PARAM_KERNEL,
          spawn: "fn spawn(child: Point, ctx: PointCtx) -> Point {\n  var q = child;\n  q.position = q.position * ctx.params.orbitSpeed;\n  return q;\n}",
          orbitSpeed: 1.5,
        },
      }),
    );
    expect(errorsOf(result)).toBe("");
    const hook = (result.passes as ReadonlyArray<{ id: string }>).find((pass) =>
      pass.id.endsWith(":spawnHook"),
    ) as { shader: string; uniforms: Record<string, unknown> } | undefined;
    expect(hook?.shader).toContain("params: Params,");
    expect(hook?.uniforms["p_orbitSpeed"]).toBe(1.5);
  });
});

describe("T900 — the invalidation split: one reflection, two classes", () => {
  const kernelGraph = (parameters: Record<string, ParameterValue>) =>
    testGraph([testNode("sim", "pointKernel", { parameters })]);

  it("TURNING A KNOB DOES NOT RECOMPILE (§V5) — the classifier says uniform-update", () => {
    const graph = kernelGraph({ kernel: PARAM_KERNEL, orbitSpeed: 1 });
    const decision = classifyEdit(
      { kind: "parameter", nodeId: "sim", parameters: ["orbitSpeed"] },
      { graph, registry },
    );
    expect(decision.work).toBe("uniform-update");
  });

  it("TURNING A KNOB DOES NOT RECOMPILE — and the generated WGSL proves it, byte for byte", () => {
    // The classifier's verdict is a claim about the pipeline; this is the pipeline. Same
    // shader text, different uniform value: a buffer write and nothing else (§V147's rule
    // applied to a compile-time claim — assert the artefact, not the intention).
    const cold = kernelPass({ kernel: PARAM_KERNEL, orbitSpeed: 1, lightColor: [1, 1, 1, 1], offset: [0, 0] });
    const warm = kernelPass({ kernel: PARAM_KERNEL, orbitSpeed: 9, lightColor: [1, 1, 1, 1], offset: [0, 0] });
    expect(warm.shader).toBe(cold.shader);
    expect(warm.uniforms["p_orbitSpeed"]).not.toBe(cold.uniforms["p_orbitSpeed"]);
  });

  it("A REFLECTED CONTROL IS NEVER compileTime — checked on the EFFECTIVE schema", () => {
    const node = testNode("sim", "pointKernel", { parameters: { kernel: PARAM_KERNEL } });
    const schema = effectiveParameterSchema(pointKernelNode, node.parameters);
    for (const key of ["orbitSpeed", "lightColor", "offset"]) {
      expect(schema[key]?.compileTime, key).not.toBe(true);
    }
    // …and the structural half of the SAME schema keeps its flag, or the split is one-sided.
    expect(schema["attributes"]?.compileTime).toBe(true);
    expect(schema["kernel"]?.compileTime).toBe(true);
  });

  it("AN ATTRIBUTE CHANGE DOES REBUILD — the classifier says recompile-region", () => {
    const graph = kernelGraph({ kernel: PARAM_KERNEL, attributes: attributesOf(2) });
    const decision = classifyEdit(
      { kind: "parameter", nodeId: "sim", parameters: ["attributes"] },
      { graph, registry },
    );
    expect(decision.work).toBe("recompile-region");
    expect(decision.reason).toContain("compile-time");
  });

  it("AN ATTRIBUTE CHANGE DOES REBUILD — and the module really is a different one", () => {
    // The half that would fail SILENTLY: a layout change classified as a uniform write
    // leaves the old pipeline bound and the new attribute never appears.
    const two = kernelPass({ kernel: SLOT_KERNEL, attributes: attributesOf(2) });
    const three = kernelPass({ kernel: SLOT_KERNEL, attributes: attributesOf(3) });
    expect(three.shader).not.toBe(two.shader);
    expect(three.shader).toContain("extra1");
    expect(two.shader).not.toContain("extra1");
  });

  it("EDITING THE STRUCT rebuilds, because the text it lives in is compileTime", () => {
    const graph = kernelGraph({ kernel: PARAM_KERNEL });
    const decision = classifyEdit(
      { kind: "parameter", nodeId: "sim", parameters: ["kernel"] },
      { graph, registry },
    );
    expect(decision.work).toBe("recompile-region");
  });
});

/**
 * §V588's budget after T1076 — the limit moved from a COUNT to a SIZE.
 *
 * It used to be nine attributes refused because 2n bindings exceeded the baseline 8 per
 * stage; the ceiling was four (B33's silent pipeline failure was the fifth). Packing made
 * the binding count independent of n, so the refusals below are the NEW bound: bytes in
 * one storage binding, against the baseline `maxStorageBufferBindingSize` of 128 MiB.
 *
 * Both halves are asserted, and the first is the whole ticket: nine attributes now COMPILE.
 */
describe("T1076 — §V588's budget is a SIZE now, and it is still LOUD", () => {
  it("compiles NINE attributes — the count ceiling is gone, and it costs two bindings", () => {
    const result = pointKernelNode.compile(
      compileContext({ nodeId: "sim", outputs: [], parameters: { attributes: attributesOf(9) } }),
    );
    expect(errorsOf(result)).toBe("");
    const pass = result.passes[0] as { buffers: ReadonlyArray<{ half?: string }> };
    // Its own read half and its own write half. Eighteen bindings, before.
    expect(pass.buffers.map((binding) => binding.half)).toEqual(["read", "write"]);
  });

  it("the layout no longer refuses bytes: the byte budget is the compiler's, against the device (T1894b)", () => {
    /* 30 × vec4f at a million points is 457.8 MiB per half. Until T1894b the NODE refused it
       at the WebGPU baseline, before anything that knows the device was asked; a device that
       grants 4 GiB was held to 128 MiB. The refusal, with the attribute and the fitting
       count, is asserted where it is made now: `point-budget.test.ts`. */
    const wide = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      ...Array.from({ length: 29 }, (_unused, index) => ({
        name: `wide${index}`,
        type: "vec4f",
        default: [0, 0, 0, 0],
      })),
    ]);
    const compiled = pointKernelNode.compile(
      compileContext({ nodeId: "sim", outputs: [], parameters: { attributes: wide, capacity: 1_000_000 } }),
    );
    expect(errorsOf(compiled)).toBe("");
    // 464 bytes a point (vec3f strides 16), in one packed pair: 4-byte words.
    const scratch = (compiled as { scratch?: ReadonlyArray<{ stride: number; capacity: number }> }).scratch?.[0];
    expect((scratch?.stride ?? 0) * (scratch?.capacity ?? 0)).toBe(packedBytes(Array.from({ length: 30 }, () => 16), 1_000_000));
  });

  it("refuses a count over the sanity ceiling, by its name (T1894b)", () => {
    const message = errorsOf(
      pointKernelNode.compile(compileContext({ nodeId: "sim", outputs: [], parameters: { capacity: MAX_POINT_COUNT + 1 } })),
    );
    expect(message).toBe(
      `Node "sim": ${MAX_POINT_COUNT + 1} points are over the ${MAX_POINT_COUNT} points one pointset may hold (the sanity ceiling, MAX_POINT_COUNT). Lower the count.`,
    );
    expect(errorsOf(pointKernelNode.compile(compileContext({ nodeId: "sim", outputs: [], parameters: { capacity: MAX_POINT_COUNT } })))).toBe("");
  });

  it("the SAME schema fits at a capacity that keeps every region inside one binding", () => {
    const wide = JSON.stringify([
      { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
      ...Array.from({ length: 29 }, (_unused, index) => ({
        name: `wide${index}`,
        type: "vec4f",
        default: [0, 0, 0, 0],
      })),
    ]);
    expect(
      errorsOf(
        pointKernelNode.compile(
          compileContext({ nodeId: "sim", outputs: [], parameters: { attributes: wide, capacity: 200_000 } }),
        ),
      ),
    ).toBe("");
  });

  it("the advanced kernel fits far past its old three-attribute ceiling", () => {
    /* Three plus the injected flags word was the whole budget. The lifecycle passes are a
       fixed list now, so what decides is the same size bound as above. */
    const message = errorsOf(
      pointKernelAdvancedNode.compile(
        compileContext({
          nodeId: "sim",
          outputs: [],
          parameters: {
            capacity: 256,
            attributes: JSON.stringify([
              { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
              { name: "id", type: "u32", semantic: "id", default: [0] },
              { name: "a", type: "f32", default: [0] },
              { name: "b", type: "f32", default: [0] },
              { name: "c", type: "vec4f", default: [0, 0, 0, 0] },
              { name: "d", type: "vec3f", default: [0, 0, 0] },
            ]),
          },
        }),
      ),
    );
    expect(message).toBe("");
  });
});

describe("T900 — migration: parse the legacy slots forever, emit them never (§V813's shape)", () => {
  it("keeps a slot a shipped kernel READS", () => {
    const schema = pointKernelNode.parametersFor?.({ kernel: SLOT_KERNEL }) ?? {};
    expect(schema["value1"]).toBeDefined();
    expect(schema["value2"]).toBeUndefined();
  });

  it("keeps a slot a shipped DOCUMENT stores, even when nothing reads it any more", () => {
    // A schema entry that vanished is a stored value with nowhere to land — the loader
    // preserves it and the inspector would never show it again.
    const schema = pointKernelNode.parametersFor?.({ kernel: SLOT_KERNEL, value3: 0.5 }) ?? {};
    expect(schema["value3"]).toBeDefined();
    expect(schema["value3"]?.inactiveWhen?.({ kernel: SLOT_KERNEL, value3: 0.5 })).toContain(
      "does not read ctx.value3",
    );
  });

  it("emits NONE onto a fresh kernel — four numbered knobs are no longer the greeting", () => {
    const schema = pointKernelNode.parametersFor?.({}) ?? {};
    for (const key of ["value1", "value2", "value3", "value4"]) {
      expect(schema[key], key).toBeUndefined();
    }
    // The structural controls are all still there, or a fresh node would lose its home.
    for (const key of ["capacity", "seed", "attributes", "kernel", "group"]) {
      expect(schema[key], key).toBeDefined();
    }
  });

  it("still generates ctx.valueN for a kernel that reads it", () => {
    expect(kernelShader({ kernel: SLOT_KERNEL })).toContain("value1: f32,");
  });
});

/**
 * Frame-0 byte equality for every shipped kernel (§T900's gate).
 *
 * Captured at `d7d9e26`, the commit before this work: a digest per shipped loom over every
 * pass belonging to a `pointKernel` or `pointKernelAdvanced` node — shader text, bindings,
 * workgroups and uniform VALUES. 22 looms carry 44 kernels between them (T940 added dust,
 * T918 added E13's wall-placing kernel, T1070 added E54's Laplacian). A single changed
 * character in any generated module moves a digest, which is the point: the reflection had to
 * arrive as a pure ADDITION, costing a kernel that declares no `struct Params` exactly nothing.
 *
 * T1070 leaned on that hard and it held: `pointAt` is emitted only for a kernel that names it,
 * so the 18 entries captured at `d7d9e26` still match to the character with the neighbour read
 * in the generator. That is §V309 checked across 41 shipped kernels rather than asserted.
 *
 * Fix a failure by finding what the generated module gained; do NOT restamp a digest without
 * knowing which loom's picture moved.
 *
 * ⚑ FULLY RE-STAMPED AT T1076, and this is the one change that legitimately moves EVERY row
 * at once. Packing rewrote the storage half of every generated module — `in_position[i]`
 * became `pointLoad_position(i)` over one `array<u32>` binding per producer instead of one
 * per attribute — so no kernel's text survives and no digest could. What the digests are
 * still worth is what they were worth before: from here on, one changed character in one
 * loom moves one row. The pictures are held by the examples' own claims (56 GPU tests, all
 * green across this change), never by these numbers.
 */
const FRAME_ZERO_DIGESTS: Readonly<Record<string, string>> = {
  /* ⚑ T1184 RE-STAMPED FOUR ROWS, AND THE MOVE IS PROVABLY TEXT AND NOT PICTURE.
     `struct Params` fields now declare their own default in the trailing comment
     (`octaves: f32, // @default 6`), so every kernel that gained an annotation gained
     BYTES — and this digest hashes the resolved passes, whose kernel text is those bytes.
     The check that says it is only a comment: strip every WGSL `//` comment and trailing
     space from HEAD's thirteen regenerated `.loom.json` files and from the new ones, and
     the two are byte-identical — nothing but comments moved, and WGSL comments cannot
     reach a pixel. E13/E34/E54/E63 are the four with kernels among those thirteen. The
     pictures are held where they always were: `quorum-claims`, `skin-claims`, `prism.gpu`
     and `prism-trace.gpu` all green across this change. */
  /* ⚑ T1593b RE-STAMPS A ROW WHEREVER A KERNEL'S COMMENT NAMES A NODE, AND THE MOVE IS
     TEXT AND NOT PICTURE. The naming sweep renamed every shipped node to `kind_role`. A
     node's name is not in a kernel's code, so the sweep moves no digest by itself: E9, E13,
     E16, E20, E25, E28 and E30 were renamed and kept theirs. But a kernel's own comments
     say which nodes feed it (`value1 is swell1's level`), those words ship inside the
     shader a person opens in the editor, and the sweep moved them with the nodes they
     name. A comment is bytes, and this digest hashes them.
     The check that says it is only a comment, run before each of these documents was
     regenerated: build the document from the rewritten source, take the SAME document
     renamed in memory (which does not touch a shader), rename the node names inside its
     shader COMMENTS and nowhere else, and the two are byte-identical
     (`apply-rename.ts --written --build-in`, "the same but for prose").
     Rows moved for that reason, as the batches landed: E27, E31, E32, E33, E34, E54. */
  /* T1290: E69-Burnish, new in this commit rather than re-stamped. Its digest is the
     resolved passes of its four sphere kernels — one `pointGrid` folded onto a ball four
     times, differing only in where each stands. */
  "E69-Burnish.loom.json": "771cd3f49dab46b3",
  /* T1994b re-pinned E9 and E41, the two looms whose kernels spawn: the lifecycle's block
     scans (`scanBlocks`, `spawnScanBlocks`) are one workgroup of 256 now, not one thread, so
     their text moved. The bytes they write did not (`point-lifecycle.gpu.test.ts`). */
  "E9-Ember.loom.json": "bb639d592353e867",
  // T915 (static aim: value1 0.5 → 1) and T918 (the wall kernel) both changed E13's
  // resolved kernel state deliberately, then T920 rebuilt the optics kernel as a
  // marched BEAM (SDF bevel boundary, 9x61x3 slots) and T915b handed the aim to the
  // pointer exclusively (y angle / x walk, no authority blend); re-pinned at each.
  "E13-Prism.loom.json": "656c57dc06b65a3d",
  "E16-Murmuration.loom.json": "2b02e7a2f6ae8dc8",
  "E20-Gooeyball.loom.json": "ae38e4e6b4c4a6be",
  "E25-Stage.loom.json": "39f2763f1195dd59",
  "E27-Relief.loom.json": "ea734f0522f5d94d",
  "E28-Sundial.loom.json": "fd30a6a5d8a12088",
  "E30-Nave.loom.json": "79f18c0c294ff3c0",
  "E31-Corona.loom.json": "8072ed2da615ef10",
  /* T1399b re-pinned: `kernel_herd`'s kernel changed on purpose — four roosts (`roost()`, keyed
     by `ctx.index % ROOSTS`), each herd seeded on its own roost, and the homing fence
     pulled in to 0.45…0.8 — and its capacity went 5 000 → 12 000, which moves the
     dispatch size. The picture is held by the example's look baseline and its .md's
     re-measured claims, not by this number. */
  "E32-Pasture.loom.json": "f3aa1a3557dbd524",
  "E33-Obol.loom.json": "30e1616cff75e4e0",
  /* T1053 re-pinned this one, and the module's gain is enumerable: `kernel_aim`, `kernel_sight`,
     `kernel_mark` and `kernel_mark2a` each grew a `struct Params` and its uniform members, and twelve
     literals became `ctx.params.<name>` reads. NO PICTURE MOVED — every promoted uniform
     carries the exact f32 the literal it replaced was, checked pass by pass against the
     HEAD file, and E34's other four kernels (kernel_unfold, kernel_raise, multiply_pool, kernel_ricochet) are
     byte-identical because nothing in them was artistic direction. */
  "E34-Lidar.loom.json": "948ea8f3284db431",
  "E35-Nova-Torus.loom.json": "738e4e77f2cf31d4",
  "E36-Facade.loom.json": "019eaf2401006054",
  "E37-Sirocco.loom.json": "2087d8858acc22c2",
  "E38-Sigil.loom.json": "e492f427a3823580",
  "E41-Cinder.loom.json": "f061d2aeeabfcb77",
  "E42-Current.loom.json": "86e6d8f32668e072",
  "E45-Pulse.loom.json": "b28aa4050cc9445e",
  /*
   * ⚠ THREE ENTRIES CAPTURED LATER THAN THE REST, AND SAID SO RATHER THAN BLENDED IN.
   *
   * E49 and E50 shipped kernels and their authors never extended this table, so BOTH
   * assertions above have been failing for everyone since — the coverage list and the
   * `kernelCount` total (41 → 44). §B150's shape exactly: a gate red for every worker is
   * nobody's. Their digests are therefore NOT the `d7d9e26` baseline the others are; they
   * are what those two looms resolve to TODAY, stamped by T1070's author as the price of
   * landing on a green tree. If either picture drifted between shipping and now, this table
   * cannot tell you — the two examples' own claims can.
   *
   * E54's is a genuine first capture, which is what a new example's entry always is.
   */
  "E49-Lissajous.loom.json": "a81e0294e38b699b",
  "E50-Galvo.loom.json": "c0dbaf5a20363773",
  /* RE-STAMPED THREE TIMES, and each reason is written down because a digest that moves
     without one is indistinguishable from a picture that broke.

     (1) c4e7483 (T1074) put a Courant bound on the layout step. (2) T1124/§V903 re-ranged
     two drive lanes, which moved a RESOLVED UNIFORM rather than the kernel — `coupling` at
     frame 0 went 0.449 → 0.867 and this digest hashes resolved passes, so it moved by
     construction. (3) T1138 REPLACED THE KERNEL OUTRIGHT: the graph Laplacian is gone and a
     trail kernel is in its place, with a different attribute schema, a different Params
     struct and a different capacity (480 → 3000). Nothing about this row is comparable to
     the one before it, which is the honest thing to say about a digest whose subject was
     rewritten. The picture is asserted by the ten claims in `quorum-claims.gpu.test.ts` —
     rewritten in the same commit — and by a re-measured §V885 look row (motion 0.02956 →
     0.05087, whole minute 0.03706 → 0.06468, both moving the same way, §V913). */
  "E54-Quorum.loom.json": "f091d626f54b8a3a",
  /* T1169: E63 Skin's kernels are the SKIN chain — one pointset rolled into a tube three
     times, differing only in where each stands. The digest covers all three, which is why
     one row stands for what reads on screen as three separate claims. */
  "E63-Skin.loom.json": "7c422382185bd253",
  // Resonance: both fitted shells now expose minimum radial travel; the inner layer
  // opens at 0.10 energy with aligned, wider fissures and 14%-thick pieces.
  // Emissive seams, grit and dust share seven palette stops; bounded transient travel
  // and neighbouring lightning arcs extend the same fitted-shell kernels.
  // E75: smooth core tendrils, mapped glow widths, and core/mirror light occluders.
  "E75-Resonance.loom.json": "520298dcb8de8522",
  // Resonance-family installations: independent faceted lotus blades, tectonic stone
  // volumes, and multi-axis orbital surfaces. Updated after crystal facet polish,
  // batched monolith geometry, beveled orbital metal/insets and spherical plasma beams.
  // E78 gains ten inset kernels and two filament kernels; E76 keeps its three tiers.
  "E76-Verdant-Lotus.loom.json": "06c3d91618daa84c",
  "E77-Ember-Monoliths.loom.json": "00402c8049030eaf",
  "E78-Aether-Orrery.loom.json": "2a989d66bce14a28",
  // T1349b — E79 Crucible (second cut): one halo torus, eight swarm grids of 24 hulls each
  // (one grid, many bodies), and two shard streams.
  "E79-Crucible.loom.json": "ac1ef142d3ab5092",
  // E86–E88 now add time-driven deformation and a separate attribute-lighting stage
  // after photo reconstruction. Their changed pictures are deliberate and held by
  // the fixed-camera / Amount-zero GPU controls in examples.gpu.test.ts.
  "E86-Photo-Mapping-Point-Cloud.loom.json": "9cc38b32abfe7d54",
  "E87-Photo-Mapping-Falling-Facade.loom.json": "f0f3112888228973",
  "E88-Photo-Mapping-Ribbon-Peel.loom.json": "a008916b8c0680c4",
  // §T1714b — E89 Cymatics: four sand kernels (a kernel holds at most a million grains),
  // each its own random stream, hopping on the plate's field.
  "E89-Cymatics.loom.json": "4de0890542928729",
};

const POINT_KERNEL_TYPES = new Set(["pointKernel", "pointKernelAdvanced"]);

/**
 * T1583b: shipped Point Kernels whose dispatch reads its own pair — the ones with a region.
 * Counted from the plans in the documents' own graphs. Component-internal kernels
 * are held by the component tests. E86–E88 each add an attribute-motion region; their
 * lighting stage reads that attribute from upstream and remains a pure processor.
 */
const SHIPPED_STEP_REGIONS = 75;

describe("T900 — every shipped kernel resolves byte-equal at frame 0", () => {
  const digests = new Map<string, string>();
  /** T1583b: the loop markers the kernels' dispatches sit between, per loom. */
  const stepMarkers = new Map<string, PassDescriptor[]>();
  let kernelCount = 0;
  for (const file of listExamples()) {
    const result = runExample(file);
    const graph = result.document?.graph;
    if (graph === undefined) continue;
    /* §T1718b: a loom whose kernels sit behind a Layer it ships OFF (E89's sand) compiles them
       only with that layer on, so the gate reads the plan the switch would install. */
    const read = result.layersOn ? readExecutionPlan(result.layersOn) : result.read;
    const owned = (read?.passes ?? []).filter((pass) => {
      const nodeId = (pass as { nodeId?: string }).nodeId;
      return nodeId !== undefined && POINT_KERNEL_TYPES.has(graph.nodes[nodeId]?.type ?? "");
    });
    /* T1583b: a Point Kernel's dispatch now sits between two loop markers that carry its
       node id (§V358: the region exists at count 1). They are held OUT of the digest and
       pinned field by field in their own case below, so what the digest covers is what it
       always covered — the dispatch and the passes beside it. Every digest in the table
       survived that row unchanged, which is the proof that no shipped kernel's shader
       text, bindings, workgroups or uniform values moved when steps arrived. */
    const passes = owned.filter((pass) => pass.kind !== "loop");
    stepMarkers.set(file.fileName, owned.filter((pass) => pass.kind === "loop"));
    if (passes.length === 0) continue;
    kernelCount += Object.values(graph.nodes).filter((node) => POINT_KERNEL_TYPES.has(node.type)).length;
    // T1523b: a pass's `sourceMap` says where the author's lines sit in its shader, for error
    // reporting; it reaches no GPU object and no pixel. Left out so the digest stays the
    // GPU-facing state it pins — and every digest below survived that row unchanged, which is
    // the proof its codegen split left every shipped module byte-identical.
    const digested = passes.map((pass) => {
      const { sourceMap: _sourceMap, ...gpuFacing } = pass as { sourceMap?: unknown };
      return gpuFacing;
    });
    digests.set(file.fileName, createHash("sha256").update(JSON.stringify(digested)).digest("hex").slice(0, 16));
  }

  it("covers exactly the looms that carry kernels — a shrinking gate is a passing gate", () => {
    expect([...digests.keys()].sort()).toEqual(Object.keys(FRAME_ZERO_DIGESTS).sort());
    // 63 existing kernels, 51 family kernels, two E75 core-occlusion kernels, and E79's
    // ten (T1349b): the halo, six swarm grids, the dust, the core and its heart;
    // E86–E88 each carry Carve, Paint, deformation and attribute lighting; E89 its four sand kernels.
    expect(kernelCount).toBe(142);
  });

  it.each(Object.keys(FRAME_ZERO_DIGESTS))("%s is unchanged at frame 0", (fileName) => {
    expect(digests.get(fileName)).toBe(FRAME_ZERO_DIGESTS[fileName]);
  });

  /*
   * T1583b — what the digest no longer hashes, asserted exactly instead. A region that
   * came out at any other count would run a shipped kernel more than once a frame, and a
   * `prepare` above 1 would allocate uniform blocks for kernels nobody steps.
   */
  it("every shipped Point Kernel region is one run per frame, with nothing prepared beyond it", () => {
    let regions = 0;
    for (const [fileName, markers] of stepMarkers) {
      for (const marker of markers) {
        if (marker.kind !== "loop" || marker.edge !== "begin") continue;
        regions += 1;
        const pair = marker.loopId;
        expect(marker, `${fileName} ${marker.id}`).toEqual({
          kind: "loop",
          id: `${pair}#loop:begin`,
          edge: "begin",
          loopId: pair,
          count: 1,
          nodeId: marker.nodeId,
          steps: { pair, iterations: 1, prepare: 1 },
        });
        expect(pair, fileName).toBe(pointStorageId(marker.nodeId ?? ""));
      }
      expect(markers.filter((marker) => marker.kind === "loop" && marker.edge === "end").length, fileName).toBe(
        markers.filter((marker) => marker.kind === "loop" && marker.edge === "begin").length,
      );
    }
    // The plain Point Kernels holding state of their own. The rest are advanced kernels,
    // which do not step, and processors whose whole schema the incoming point set
    // provides, which have nothing to carry from run to run.
    expect(regions).toBe(SHIPPED_STEP_REGIONS);
  });
});
