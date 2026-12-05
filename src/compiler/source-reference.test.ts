import { describe, expect, it } from "vitest";

import { compileGraph } from "./index.ts";
import { CompilerDiagnosticCode } from "./diagnostics.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { componentNodeType, createComponentSystem } from "../domain/components/index.ts";
import { migrateProjectDocument } from "../domain/migrations/document-migrations.ts";
import type { GraphDocument } from "../domain/types/graph.ts";

/**
 * T350 (§V285): feedback by REFERENCE. The centrepiece claim is EQUALITY BY
 * CONSTRUCTION — a referenced loop and a wired loop compile to the IDENTICAL plan,
 * because the reference synthesizes the exact edge the wire was. Identical bytes
 * cannot sample a different frame, which is strictly stronger than a pixel test.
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

/** The minimal loop: noise → over ← feedback(over), over → out. */
function loopGraph(shape: "wired" | "reference"): GraphDocument {
  const nodes: Record<string, unknown> = {
    src: { id: "src", type: "noise", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
    mix: { id: "mix", type: "over", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {}, label: "over1" },
    echo: {
      id: "echo",
      type: "feedback",
      definitionVersion: 1,
      position: { x: 0, y: 0 },
      parameters: shape === "reference" ? { source: "over1" } : {},
    },
    out: { id: "out", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
  };
  const edges: Record<string, unknown> = {
    e1: { id: "e1", source: { nodeId: "src", portId: "out" }, target: { nodeId: "mix", portId: "in1" } },
    e2: { id: "e2", source: { nodeId: "echo", portId: "out" }, target: { nodeId: "mix", portId: "in2" } },
    e3: { id: "e3", source: { nodeId: "mix", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  };
  if (shape === "wired") {
    // The synthesized edge id, deliberately: the two plans must be BYTE-identical,
    // and pass/resource ids fold edge ids in nowhere — but keeping every input equal
    // except the mechanism under test is what makes the comparison an experiment.
    edges["ref:echo"] = { id: "ref:echo", source: { nodeId: "mix", portId: "out" }, target: { nodeId: "echo", portId: "in" } };
  }
  return { revision: 1, nodes, edges, groups: {} } as never;
}

describe("feedback by reference (T350/§V285)", () => {
  it("a referenced loop compiles to the IDENTICAL plan the wired loop had", () => {
    const wired = compileGraph({ graph: loopGraph("wired"), settings: SETTINGS, registry, capabilities: CAPABILITIES });
    const referenced = compileGraph({
      graph: loopGraph("reference"),
      settings: SETTINGS,
      registry,
      capabilities: CAPABILITIES,
    });
    expect(wired.ok).toBe(true);
    expect(referenced.ok).toBe(true);
    // Equality by construction: same signature, same passes, same uniforms — the
    // whole plan, byte for byte.
    expect(referenced.signature).toBe(wired.signature);
    expect(JSON.stringify(referenced.passes)).toBe(JSON.stringify(wired.passes));
    expect(referenced.feedback).toEqual(wired.feedback);
  });

  it("a dangling source name is an error that names the name", () => {
    const graph = loopGraph("reference");
    (graph.nodes["echo"] as { parameters: Record<string, unknown> }).parameters["source"] = "ghost1";
    const plan = compileGraph({ graph, settings: SETTINGS, registry, capabilities: CAPABILITIES });
    const diagnostic = plan.diagnostics.find((d) => d.code === CompilerDiagnosticCode.sourceReferenceMissing);
    expect(diagnostic?.message).toContain('"ghost1"');
  });

  it("a reference AND a wire on one loop is refused — one loop, one truth", () => {
    const graph = loopGraph("wired");
    (graph.nodes["echo"] as { parameters: Record<string, unknown> }).parameters["source"] = "over1";
    const plan = compileGraph({ graph, settings: SETTINGS, registry, capabilities: CAPABILITIES });
    expect(plan.diagnostics.some((d) => d.code === CompilerDiagnosticCode.sourceReferenceAmbiguous)).toBe(true);
  });
});

describe("the wired-loop migration (T350) — THE ONLY WIRED-PATH LOADER COVERAGE", () => {
  /**
   * E1/E2 now ship in the reference shape, so no shipped file exercises the loader's
   * conversion. This test CONSTRUCTS the old wired document — a fixture that happens
   * to be old decays; a constructed one keeps working forever (§V283's lesson).
   */
  it("converts a schema-2 wired loop to the reference, assigning a label when the source has none", () => {
    const raw = {
      schemaVersion: 2,
      projectId: "p",
      name: "legacy",
      graph: {
        revision: 1,
        nodes: {
          mix: { id: "mix", type: "over", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
          echo: { id: "echo", type: "feedback", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
        },
        edges: {
          loop: { id: "loop", source: { nodeId: "mix", portId: "out" }, target: { nodeId: "echo", portId: "in" } },
        },
        groups: {},
      },
      settings: {},
      assets: [],
      createdAt: "2026-08-29T00:00:00.000Z",
      updatedAt: "2026-08-29T00:00:00.000Z",
    };
    const result = migrateProjectDocument(raw as never);
    if (!result.ok) throw new Error(result.reason);
    const graph = (result.document as { graph: { nodes: Record<string, Record<string, unknown>>; edges: Record<string, unknown> } }).graph;
    // The wire is gone; the name is real (assigned, since `mix` had no label).
    expect(graph.edges["loop"]).toBeUndefined();
    expect(graph.nodes["mix"]?.["label"]).toBe("over1");
    expect((graph.nodes["echo"]?.["parameters"] as Record<string, unknown>)["source"]).toBe("over1");
  });

  it("keeps an existing label rather than renaming the source", () => {
    const raw = {
      schemaVersion: 2,
      projectId: "p",
      name: "legacy",
      graph: {
        revision: 1,
        nodes: {
          mix: { id: "mix", type: "over", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {}, label: "blend" },
          echo: { id: "echo", type: "feedback", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
        },
        edges: {
          loop: { id: "loop", source: { nodeId: "mix", portId: "out" }, target: { nodeId: "echo", portId: "in" } },
        },
        groups: {},
      },
      settings: {},
      assets: [],
      createdAt: "2026-08-29T00:00:00.000Z",
      updatedAt: "2026-08-29T00:00:00.000Z",
    };
    const result = migrateProjectDocument(raw as never);
    if (!result.ok) throw new Error(result.reason);
    const graph = (result.document as { graph: { nodes: Record<string, Record<string, unknown>> } }).graph;
    expect((graph.nodes["echo"]?.["parameters"] as Record<string, unknown>)["source"]).toBe("blend");
  });
});

describe("the editor never CREATES a wired loop (T350 amendment)", () => {
  it("connecting into a source-reference input is refused, pointing at the parameter", async () => {
    const { createGraphStore } = await import("../domain/graph/store.ts");
    const { createDomainBus } = await import("../domain/commands/index.ts");
    const store = createGraphStore();
    const { bus } = createDomainBus({ store, registry });
    const build = await bus.execute(
      "graph.applyPatch",
      {
        baseRevision: 0,
        label: "seed",
        operations: [
          { op: "addNode", ref: "$a", type: "over", position: { x: 0, y: 0 } },
          { op: "addNode", ref: "$b", type: "feedback", position: { x: 0, y: 100 } },
        ],
      },
      { actor: { kind: "human", id: "t350" }, projectId: "t350" } as never,
    );
    expect(build.status).toBe("applied");
    const ids = Object.keys(store.view.getGraph().nodes);
    const over = ids.find((id) => store.view.getGraph().nodes[id]?.type === "over");
    const feedback = ids.find((id) => store.view.getGraph().nodes[id]?.type === "feedback");

    const wired = await bus.execute(
      "graph.applyPatch",
      {
        baseRevision: store.view.getGraph().revision,
        label: "wire the loop",
        operations: [
          {
            op: "connect",
            source: { nodeId: over as string, portId: "out" },
            target: { nodeId: feedback as string, portId: "in" },
          },
        ],
      },
      { actor: { kind: "human", id: "t350" }, projectId: "t350" } as never,
    );
    // Loader compatibility is not editor licence: the wire is refused with the fix
    // named — set the source parameter instead.
    expect(wired.status).not.toBe("applied");
    const message = JSON.stringify(wired);
    expect(message).toContain("source");
    expect(Object.keys(store.view.getGraph().edges)).toHaveLength(0);
  });
});

/**
 * §V1046 (§B330) — A RENDER NAMING A GEOMETRY INSIDE A SWITCHED-OFF INSTANCE, THROUGH THE COMPILER.
 *
 * The show shape: a look is a component (points, material, geometry), an instance of it is
 * switched off by a bank, and the stage Render lists `look_a/geometry_look` in `scenes`
 * all the time. Off must cost nothing and say nothing: the plan is the plan of the same
 * document with the name left out. A root geometry that is bypassed already behaves so.
 */
describe("a reference into a switched-off component instance (§V1046)", () => {
  const ATTRIBUTES = JSON.stringify([{ name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] }]);
  const KERNEL = "fn process(p: Point, ctx: PointCtx) -> Point { return p; }";
  const node = (id: string, type: string, label: string, parameters: Record<string, unknown>, ui?: Record<string, boolean>): unknown => ({
    id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, ...(ui === undefined ? {} : { ui }),
  });
  const points = (id: string, label: string): unknown =>
    node(id, "pointKernel", label, { capacity: 4, seed: 7, group: "", attributes: ATTRIBUTES, kernel: KERNEL, value1: 0, value2: 0, value3: 0, value4: 0 });
  const geometry = (id: string, label: string, material: string): unknown =>
    node(id, "geometry", label, { mode: "points", scale: 0.2, blend: "opaque", material, tint: [1, 1, 1, 1] });
  const material = (id: string, label: string, ui?: Record<string, boolean>): unknown => node(id, "materialUnlit", label, { color: [1, 1, 1, 1] }, ui);
  const camera = (id: string, label: string, ui?: Record<string, boolean>): unknown =>
    node(id, "camera", label, { eye: [0, 0, 3], lookAt: [0, 0, 0], fov: 45, near: 0.1, far: 20, ortho: false }, ui);
  const wire = (id: string, from: string, to: string): unknown => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: "points" } });

  /** One look: its own points, material, geometry and camera, and no socket. The stage reaches them by name. */
  const look = {
    componentId: "look",
    version: 1,
    name: "Look",
    graph: {
      revision: 1,
      groups: {},
      nodes: {
        gen: points("gen", "kernel_look"),
        mat: material("mat", "material_look"),
        tile: geometry("tile", "geometry_look", "material_look"),
        eye: camera("eye", "camera_look"),
      },
      edges: { e: wire("e", "gen", "tile") },
    },
    inputs: [],
    outputs: [],
    parameters: [],
  } as never;
  const system = createComponentSystem(registry, [look]);

  interface Stage {
    readonly scenes: string;
    readonly look: "on" | "bypassed" | "muted";
    /** The material the ROOT geometry names. */
    readonly material?: string;
    /** The camera the Render names. */
    readonly camera?: string;
    /** The flags of the second root material and the second root camera. */
    readonly spare?: Record<string, boolean>;
  }
  function compileStage(stage: Stage) {
    const nodes: Record<string, unknown> = {
      gen: points("gen", "kernel_root"),
      mat: material("mat", "material_root"),
      spare: material("spare", "material_spare", stage.spare),
      tile: geometry("tile", "geometry_root", stage.material ?? "material_root"),
      eye: camera("eye", "camera_stage"),
      eye2: camera("eye2", "camera_spare", stage.spare),
      shot: node("shot", "render", "render_stage", { scenes: stage.scenes, camera: stage.camera ?? "camera_stage", lights: "" }),
      out: node("out", "output", "output_stage", {}),
      look: node("look", componentNodeType("look", 1), "look_a", {}, stage.look === "on" ? undefined : { [stage.look]: true }),
    };
    const edges = { e0: wire("e0", "gen", "tile"), e1: { id: "e1", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } } };
    return compileGraph({
      graph: { revision: 1, nodes, edges, groups: {} } as never,
      settings: SETTINGS,
      registry: system.nodes,
      capabilities: CAPABILITIES,
      components: system.components.view(),
    });
  }
  const errors = (compiled: ReturnType<typeof compileStage>) => compiled.diagnostics.filter((d) => d.severity === "error");

  it("compiles to the IDENTICAL plan the same document has with the name left out, bypassed or muted", () => {
    for (const off of ["bypassed", "muted"] as const) {
      const named = compileStage({ scenes: "geometry_root look_a/geometry_look", look: off });
      const unnamed = compileStage({ scenes: "geometry_root", look: off });
      expect(errors(named), off).toEqual([]);
      expect(named.ok, off).toBe(true);
      expect(named.diagnostics, off).toEqual(unnamed.diagnostics);
      expect(named.passes, off).toEqual(unnamed.passes);
      expect(named.resources, off).toEqual(unnamed.resources);
      expect(named.order, off).toEqual(unnamed.order);
      // The root geometry is drawn, and nothing of the look is in the plan: structural off, zero passes.
      expect(named.order, off).toContain("tile");
      expect(named.order.filter((id) => id.startsWith("look")), off).toEqual([]);
    }
  });

  it("switched on, the same name draws: the look's nodes are in the plan, and it has more passes", () => {
    const on = compileStage({ scenes: "geometry_root look_a/geometry_look", look: "on" });
    const off = compileStage({ scenes: "geometry_root look_a/geometry_look", look: "bypassed" });
    expect(errors(on)).toEqual([]);
    expect(on.order).toEqual(expect.arrayContaining(["look/gen", "look/tile"]));
    expect(on.passes.length).toBeGreaterThan(off.passes.length);
  });

  it("refuses a name the switched-off look never wrote", () => {
    const typo = compileStage({ scenes: "geometry_root look_a/geometry_loko", look: "bypassed" });
    expect(typo.ok).toBe(false);
    expect(errors(typo).map((d) => d.code)).toEqual([CompilerDiagnosticCode.sourceReferenceMissing]);
    expect(errors(typo)[0]?.message).toContain('"look_a/geometry_loko", a path that reaches no node');
  });

  /**
   * A single reference stays written and gets no edge, so its input is unfilled under a name.
   * What that means is the consumer's own business, and it is the SAME business a switched-off
   * root node leaves it with, since the compiler's splice drops that node's edge before the
   * required-input check runs. Both halves are held against the root case, not against a guess.
   */
  const told = (compiled: ReturnType<typeof compileStage>) =>
    compiled.diagnostics
      // The root case has one thing more to say, about the root node that is off.
      .filter((d) => d.nodeId !== "spare" && d.nodeId !== "eye2")
      .map((d) => ({ severity: d.severity, code: d.code, nodeId: d.nodeId, message: d.message }));

  it("an OPTIONAL single reference into it falls back exactly as one naming a switched-off ROOT node does", () => {
    // The root case, as it has always been: the geometry names a root material that is bypassed.
    const root = compileStage({ scenes: "geometry_root", material: "material_spare", spare: { bypassed: true }, look: "bypassed" });
    const inside = compileStage({ scenes: "geometry_root", material: "look_a/material_look", look: "bypassed" });
    // The geometry wears the default material, and the Render says what that costs it.
    expect(told(root).map((d) => d.code)).toContain("node.scene.unlit");
    expect(told(inside)).toEqual(told(root));
    expect(inside.ok).toBe(true);
    expect(inside.passes).toEqual(root.passes);
    expect(inside.resources).toEqual(root.resources);
    // Its own material, named, says no such thing: the fallback above is the reference's doing.
    expect(compileStage({ scenes: "geometry_root", look: "bypassed" }).diagnostics.map((d) => d.code)).not.toContain("node.scene.unlit");
    // Switched on, the name binds and the geometry has the look's material.
    const on = compileStage({ scenes: "geometry_root", material: "look_a/material_look", look: "on" });
    expect(errors(on)).toEqual([]);
    expect(on.order).toContain("look/mat");
    expect(on.diagnostics.map((d) => d.code)).not.toContain("node.scene.unlit");
  });

  it("a REQUIRED single reference into it is reported exactly as one naming a switched-off ROOT node is", () => {
    const root = compileStage({ scenes: "geometry_root", camera: "camera_spare", spare: { bypassed: true }, look: "bypassed" });
    const inside = compileStage({ scenes: "geometry_root", camera: "look_a/camera_look", look: "bypassed" });
    // The root case refuses by name rather than framing with the Render's inline camera.
    expect(errors(root).map((d) => d.code)).toEqual(["node.camera.reference"]);
    // Word for word the same, but for the name each wrote.
    expect(told(inside).map((d) => ({ ...d, message: d.message.replace("look_a/camera_look", "camera_spare") }))).toEqual(told(root));
    expect(errors(inside)[0]?.message).toContain('camera "look_a/camera_look" is named here');
    expect(inside.ok).toBe(false);
    expect(inside.passes).toEqual(root.passes);
    // Neither is the error a typo gets.
    expect(inside.diagnostics.map((d) => d.code)).not.toContain(CompilerDiagnosticCode.sourceReferenceMissing);
    const on = compileStage({ scenes: "geometry_root", camera: "look_a/camera_look", look: "on" });
    expect(errors(on)).toEqual([]);
    expect(on.order).toContain("look/eye");
  });
});
