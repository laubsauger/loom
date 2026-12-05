import { describe, expect, it } from "vitest";

import { componentNodeType, createComponentSystem } from "../domain/components/index.ts";
import type { GraphComponentDefinition } from "../domain/types/components.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { ComponentId } from "../domain/types/ids.ts";
import type { ParameterSlot } from "../domain/types/parameters.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { flattenComponents } from "./flatten.ts";
import { synthesizeSourceReferenceEdges } from "./source-reference-edges.ts";
import { CompilerDiagnosticCode } from "./diagnostics.ts";
import { createCompilerTestRegistry, testNode } from "./test-support.ts";

/**
 * VN35 — PATHS NAME ONE COPY OF A COMPONENT'S NODE (proposal 01 §2.2, §4 stage 1).
 *
 * B41 makes every label of the flattening unique by renumbering the copies inside the
 * second and later instances, so a bare name from outside reaches the FIRST copy and no
 * other. These tests follow what a reference actually binds: the edge the synthesis makes
 * from it, whose source is the flattened id of the node it reached.
 */

const base = createCompilerTestRegistry(allNodeDefinitions).view();

const expressionSlot = (source: string, retained: number): ParameterSlot => ({
  mode: "expression",
  bindings: { static: { kind: "static", value: retained }, expression: { kind: "expression", source } },
});

const graphOf = (nodes: GraphNode[]): GraphDocument => ({
  revision: 1,
  nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
  edges: {},
  groups: {},
});

const instance = (id: string, componentId: ComponentId, label: string): GraphNode =>
  testNode(id, componentNodeType(componentId, 1), { label });

/** One projector, named `projector_beam` in its definition. */
const projector: GraphComponentDefinition = {
  componentId: "projector",
  version: 1,
  name: "Projector",
  graph: graphOf([testNode("beam", "projector", { label: "projector_beam", parameters: { brightness: 1 } })]),
  inputs: [],
  outputs: [{ externalId: "out", label: "Out", nodeId: "beam", portId: "out" }],
  parameters: [],
};

/** A rig holding a Projector instance and a Render naming it by a path, and the stage camera from outside. */
const rig: GraphComponentDefinition = {
  componentId: "rig",
  version: 1,
  name: "Rig",
  graph: graphOf([
    instance("lamp", "projector", "projector_lamp"),
    testNode("shot", "render", {
      label: "render_rig",
      parameters: { scenes: "", lights: "", camera: "../camera_stage", projectors: "projector_lamp/projector_beam" },
    }),
  ]),
  inputs: [],
  outputs: [{ externalId: "out", label: "Out", nodeId: "shot", portId: "out" }],
  parameters: [],
};

function flatten(definitions: GraphComponentDefinition[], nodes: GraphNode[]) {
  const system = createComponentSystem(base, definitions);
  const flattened = flattenComponents({ graph: graphOf(nodes), registry: system.nodes, components: system.components.view() });
  const synthesized = synthesizeSourceReferenceEdges(flattened.graph, system.nodes, flattened.dormantReferences);
  /** The flattened ids the names feeding a node's input bound, in list order. */
  const bound = (nodeId: string, input: string): string[] =>
    Object.values(synthesized.graph.edges)
      .filter((edge) => edge.id.startsWith("ref:") && edge.target.nodeId === nodeId && edge.target.portId === input)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((edge) => edge.source.nodeId);
  return { flattened, synthesized, bound };
}

const threeProjectors = (projectors: string): GraphNode[] => [
  instance("left", "projector", "projector_left"),
  instance("mid", "projector", "projector_mid"),
  instance("right", "projector", "projector_right"),
  testNode("cam", "camera", { label: "camera_stage" }),
  testNode("shot", "render", { label: "render_stage", parameters: { scenes: "", lights: "", camera: "camera_stage", projectors } }),
];

describe("a path names one copy of a component's node (VN35)", () => {
  it("resolves a single source path whose target label contains spaces", () => {
    const cameraRig: GraphComponentDefinition = {
      ...projector, componentId: "cameraRig", name: "Camera Rig",
      graph: graphOf([testNode("cam", "camera", { label: "Camera One" })]),
      outputs: [{ externalId: "out", label: "Out", nodeId: "cam", portId: "out" }],
    };
    const { bound, synthesized } = flatten([cameraRig], [
      instance("a", "cameraRig", "rig_a"),
      testNode("shot", "render", { label: "render_stage", parameters: { scenes: "", lights: "", camera: "rig_a/Camera One" } }),
    ]);
    expect(synthesized.diagnostics).toEqual([]);
    expect(bound("shot", "camera")).toEqual(["a/cam"]);
  });

  it("resolves published expressions in the scope where the instance page was authored", () => {
    const reader: GraphComponentDefinition = {
      componentId: "reader", version: 1, name: "Reader",
      graph: graphOf([testNode("value", "constant", { label: "constant_value" })]),
      inputs: [], outputs: [{ externalId: "out", label: "Out", nodeId: "value", portId: "out" }],
      parameters: [{ key: "gain", definition: { type: "number", label: "Gain", default: 0 }, targets: [{ nodeId: "value", key: "value" }] }],
    };
    const { flattened } = flatten([projector, reader], [
      ...threeProjectors(""),
      { ...instance("reader", "reader", "reader_a"), parameters: { gain: expressionSlot("op('projector_right/projector_beam').par.brightness", 0) } },
    ]);
    const slot = flattened.graph.nodes["reader/value"]!.parameters.value as ParameterSlot;
    expect(slot.bindings.expression).toEqual({ kind: "expression", source: `op('${flattened.graph.nodes["right/beam"]!.label}').par.brightness` });
  });

  it("keeps a nested instance's own published expression in its enclosing definition's scope", () => {
    const reader: GraphComponentDefinition = {
      componentId: "reader", version: 1, name: "Reader",
      graph: graphOf([testNode("value", "constant", { label: "constant_value" })]),
      inputs: [], outputs: [{ externalId: "out", label: "Out", nodeId: "value", portId: "out" }],
      parameters: [{ key: "gain", definition: { type: "number", label: "Gain", default: 0 }, targets: [{ nodeId: "value", key: "value" }] }],
    };
    const outer: GraphComponentDefinition = {
      componentId: "outer", version: 1, name: "Outer",
      graph: graphOf([
        instance("lamp", "projector", "projector_local"),
        { ...instance("reader", "reader", "reader_inner"), parameters: { gain: expressionSlot("op('projector_local/projector_beam').par.brightness", 0) } },
      ]), inputs: [], outputs: [{ externalId: "out", label: "Out", nodeId: "reader", portId: "out" }], parameters: [],
    };
    const { flattened } = flatten([projector, reader, outer], [instance("a", "outer", "outer_a"), instance("b", "outer", "outer_b")]);
    for (const copy of ["a", "b"]) {
      const slot = flattened.graph.nodes[`${copy}/reader/value`]!.parameters.value as ParameterSlot;
      expect(slot.bindings.expression).toEqual({ kind: "expression", source: `op('${flattened.graph.nodes[`${copy}/lamp/beam`]!.label}').par.brightness` });
    }
  });

  it("keeps a parent-bound source path in its root authoring scope", () => {
    const cameraRig: GraphComponentDefinition = {
      ...projector, componentId: "cameraRig", name: "Camera Rig",
      graph: graphOf([testNode("cam", "camera", { label: "camera_stage" })]),
      outputs: [{ externalId: "out", label: "Out", nodeId: "cam", portId: "out" }],
    };
    const reader: GraphComponentDefinition = {
      componentId: "reader", version: 1, name: "Reader",
      graph: graphOf([testNode("shot", "render", { label: "render_reader", parameters: { scenes: "", lights: "", camera: {
        mode: "bind", bindings: { static: { kind: "static", value: "" }, bind: { kind: "bind", ref: "parent.camera" } },
      } } })]), inputs: [], outputs: [{ externalId: "out", label: "Out", nodeId: "shot", portId: "out" }],
      parameters: [{ key: "camera", definition: { type: "string", label: "Camera", default: "" }, targets: [] }],
    };
    const { synthesized, bound } = flatten([cameraRig, reader], [
      instance("camera", "cameraRig", "rig_b"),
      { ...instance("reader", "reader", "reader_a"), parameters: { camera: "rig_b/camera_stage" } },
    ]);
    expect(synthesized.diagnostics).toEqual([]);
    expect(bound("reader/shot", "camera")).toEqual(["camera/cam"]);
  });

  it("binds three projectors in three instances, one each, in list order", () => {
    const { bound, synthesized } = flatten(
      [projector],
      threeProjectors("projector_left/projector_beam projector_mid/projector_beam projector_right/projector_beam"),
    );
    expect(synthesized.diagnostics).toEqual([]);
    expect(bound("shot", "projectors")).toEqual(["left/beam", "mid/beam", "right/beam"]);
  });

  it("the bare name, the old way, binds the first copy alone and now says so", () => {
    const { bound, flattened } = flatten([projector], threeProjectors("projector_beam"));
    // The bug, as it always was: three copies, one bind, and it is the first.
    expect(bound("shot", "projectors")).toEqual(["left/beam"]);
    const crossing = flattened.diagnostics.filter((d) => d.code === CompilerDiagnosticCode.referenceCrossScope);
    expect(crossing).toHaveLength(1);
    expect(crossing[0]).toMatchObject({ severity: "warning", nodeId: "shot" });
    expect(crossing[0]?.message).toContain("3 nodes in the document are named \"projector_beam\"");
    expect(crossing[0]?.suggestion).toContain("\"projector_left/projector_beam\"");
  });

  it("resolves inside a component, and climbs out of it with ../, per instance", () => {
    const { bound, synthesized, flattened } = flatten(
      [projector, rig],
      [
        instance("a", "rig", "rig_a"),
        instance("b", "rig", "rig_b"),
        testNode("cam", "camera", { label: "camera_stage" }),
      ],
    );
    expect(synthesized.diagnostics).toEqual([]);
    expect(flattened.diagnostics.filter((d) => d.code === CompilerDiagnosticCode.referenceCrossScope)).toEqual([]);
    // Each rig's Render binds its OWN projector — B41 renumbered the second copy's names,
    // and the path is read in the names the definition wrote.
    expect(bound("a/shot", "projectors")).toEqual(["a/lamp/beam"]);
    expect(bound("b/shot", "projectors")).toEqual(["b/lamp/beam"]);
    expect(bound("a/shot", "camera")).toEqual(["cam"]);
    expect(bound("b/shot", "camera")).toEqual(["cam"]);
  });

  it("rewrites op('instance/node') to the copy it names", () => {
    const { flattened } = flatten([projector], [
      ...threeProjectors(""),
      testNode("reader", "constant", {
        label: "constant_reader",
        parameters: { value: expressionSlot("op('projector_right/projector_beam').par.brightness * 2", 0) },
      }),
    ]);
    const source = (flattened.graph.nodes["reader"]?.parameters["value"] as { bindings: { expression: { source: string } } }).bindings
      .expression.source;
    const label = flattened.graph.nodes["right/beam"]?.label;
    expect(label).not.toBe("projector_beam"); // the third copy was renumbered
    expect(source).toBe(`op('${label}').par.brightness * 2`);
  });

  it("leaves a path that reaches nothing as written, and the synthesis refuses it by name", () => {
    for (const written of ["projector_left/nope", "camera_stage/projector_beam", "../camera_stage", "/projector_left/projector_beam", "projector_left"]) {
      const { synthesized, flattened } = flatten([projector], threeProjectors(written));
      expect(flattened.graph.nodes["shot"]?.parameters["projectors"]).toBe(written);
      const missing = synthesized.diagnostics.filter((d) => d.code === CompilerDiagnosticCode.sourceReferenceMissing);
      expect(missing, written).toHaveLength(1);
      if (written.includes("/")) expect(missing[0]?.message).toContain("a path that reaches no node");
    }
  });

  it("does not warn when a component reads OUTWARD by a bare name — that is lexical scope", () => {
    const outward: GraphComponentDefinition = {
      ...rig,
      componentId: "outward",
      graph: graphOf([
        instance("lamp", "projector", "projector_lamp"),
        testNode("shot", "render", {
          label: "render_rig",
          parameters: { scenes: "", lights: "", camera: "camera_stage", projectors: "projector_lamp/projector_beam" },
        }),
      ]),
    };
    const { flattened, bound } = flatten([projector, outward], [instance("a", "outward", "rig_a"), testNode("cam", "camera", { label: "camera_stage" })]);
    expect(bound("a/shot", "camera")).toEqual(["cam"]);
    expect(flattened.diagnostics.filter((d) => d.code === CompilerDiagnosticCode.referenceCrossScope)).toEqual([]);
  });
});

/**
 * §V1046 (§B330) — A PATH INTO AN INSTANCE THAT IS SWITCHED OFF NAMES NOTHING, QUIETLY.
 *
 * A show with one component per look, instanced per performer, switches whole instances
 * off from a presets bank. A muted or bypassed instance is not inlined (§T1032), so the
 * Render that names `look/geometry_x` was refused with "a path that reaches no node" the
 * moment its look went off. A bypassed geometry at the root is silent. So is this, and
 * only this: a name the definition never wrote is still refused.
 */
describe("a path into a switched-off instance (§V1046)", () => {
  const off = (id: string, componentId: ComponentId, label: string, flag: "bypassed" | "muted" = "bypassed"): GraphNode => ({
    ...instance(id, componentId, label),
    ui: { [flag]: true },
  });
  const stage = (mid: GraphNode, projectors: string): GraphNode[] => [
    instance("left", "projector", "projector_left"),
    mid,
    instance("right", "projector", "projector_right"),
    testNode("cam", "camera", { label: "camera_stage" }),
    testNode("shot", "render", { label: "render_stage", parameters: { scenes: "", lights: "", camera: "camera_stage", projectors } }),
  ];
  const ALL = "projector_left/projector_beam projector_mid/projector_beam projector_right/projector_beam";

  it("drops the name of a list from the reference, for a bypassed and for a muted instance, and keeps the others in order", () => {
    for (const flag of ["bypassed", "muted"] as const) {
      const { bound, synthesized, flattened } = flatten([projector], stage(off("mid", "projector", "projector_mid", flag), ALL));
      expect(synthesized.diagnostics, flag).toEqual([]);
      expect(bound("shot", "projectors"), flag).toEqual(["left/beam", "right/beam"]);
      // Nothing of the instance's inside was made to carry the name: it is still the one node.
      expect(Object.keys(flattened.graph.nodes).filter((id) => id.startsWith("mid")), flag).toEqual(["mid"]);
    }
  });

  it("leaves the list exactly as it would be written without that name, wherever the name stands", () => {
    const written = (projectors: string): unknown =>
      flatten([projector], stage(off("mid", "projector", "projector_mid"), projectors)).flattened.graph.nodes["shot"]?.parameters["projectors"];
    const DORMANT = "projector_mid/projector_beam";
    // What the same stage writes when the author leaves the name out (the labels are the flattening's own).
    const without = written("projector_left/projector_beam projector_right/projector_beam");
    expect(without).toMatch(/^\S+ \S+$/);
    expect(written(`projector_left/projector_beam ${DORMANT} projector_right/projector_beam`)).toBe(without);
    expect(written(`${DORMANT} projector_left/projector_beam projector_right/projector_beam`)).toBe(without);
    expect(written(`projector_left/projector_beam projector_right/projector_beam, ${DORMANT}`)).toBe(without);
    expect(written(DORMANT)).toBe("");
  });

  it("still refuses a name the switched-off instance's definition never wrote: off is not a licence for a typo", () => {
    const { synthesized, flattened } = flatten(
      [projector],
      stage(off("mid", "projector", "projector_mid"), "projector_left/projector_beam projector_mid/projector_baem"),
    );
    expect(flattened.graph.nodes["shot"]?.parameters["projectors"]).toContain("projector_mid/projector_baem");
    const missing = synthesized.diagnostics.filter((d) => d.code === CompilerDiagnosticCode.sourceReferenceMissing);
    expect(missing).toHaveLength(1);
    expect(missing[0]?.message).toContain('"projector_mid/projector_baem", a path that reaches no node');
  });

  it("still refuses a node of the wrong kind inside it, as it would were the instance on", () => {
    // `scenes` takes a scene; the projector inside publishes a projector.
    const nodes = (mid: GraphNode): GraphNode[] => [
      mid,
      testNode("cam", "camera", { label: "camera_stage" }),
      testNode("shot", "render", { label: "render_stage", parameters: { scenes: "projector_mid/projector_beam", lights: "", camera: "camera_stage" } }),
    ];
    const on = flatten([projector], nodes(instance("mid", "projector", "projector_mid"))).synthesized.diagnostics;
    const dormant = flatten([projector], nodes(off("mid", "projector", "projector_mid"))).synthesized.diagnostics;
    expect(on.filter((d) => d.severity === "error")).toHaveLength(1);
    expect(dormant.filter((d) => d.severity === "error")).toHaveLength(1);
    expect(dormant[0]?.code).toBe(CompilerDiagnosticCode.sourceReferenceMissing);
  });

  it("changes nothing for an instance that is on", () => {
    const { bound, synthesized } = flatten([projector], stage(instance("mid", "projector", "projector_mid"), ALL));
    expect(synthesized.diagnostics).toEqual([]);
    expect(bound("shot", "projectors")).toEqual(["left/beam", "mid/beam", "right/beam"]);
  });

  it("reaches through a switched-off parent into the instance nested in it, and refuses a typo at either depth", () => {
    const nodes = (rigA: GraphNode, projectors: string): GraphNode[] => [
      rigA,
      testNode("cam", "camera", { label: "camera_stage" }),
      testNode("shot", "render", { label: "render_stage", parameters: { scenes: "", lights: "", camera: "camera_stage", projectors } }),
    ];
    const PATH = "rig_a/projector_lamp/projector_beam";
    // On, the path binds the nested projector: this is the name being switched off below.
    expect(flatten([projector, rig], nodes(instance("a", "rig", "rig_a"), PATH)).bound("shot", "projectors")).toEqual(["a/lamp/beam"]);
    const dormant = flatten([projector, rig], nodes(off("a", "rig", "rig_a"), PATH));
    expect(dormant.synthesized.diagnostics).toEqual([]);
    expect(dormant.bound("shot", "projectors")).toEqual([]);
    expect(Object.keys(dormant.flattened.graph.nodes).sort()).toEqual(["a", "cam", "shot"]);
    for (const typo of ["rig_a/projector_lamp/projector_baem", "rig_a/projector_lmap/projector_beam", "rig_a/projector_lamp"]) {
      const refused = flatten([projector, rig], nodes(off("a", "rig", "rig_a"), typo)).synthesized.diagnostics;
      expect(refused.filter((d) => d.code === CompilerDiagnosticCode.sourceReferenceMissing), typo).toHaveLength(1);
    }
  });

  it("keeps a single reference written and makes no edge for it, as a switched-off root node keeps its name and loses its edge", () => {
    const cameraRig: GraphComponentDefinition = {
      ...projector, componentId: "cameraRig", name: "Camera Rig",
      graph: graphOf([testNode("cam", "camera", { label: "camera_one" })]),
      outputs: [{ externalId: "out", label: "Out", nodeId: "cam", portId: "out" }],
    };
    const shot = (camera: string): GraphNode => testNode("shot", "render", { label: "render_stage", parameters: { scenes: "", lights: "", camera } });
    const dormant = flatten([cameraRig], [off("a", "cameraRig", "rig_a"), shot("rig_a/camera_one")]);
    expect(dormant.synthesized.diagnostics).toEqual([]);
    // Written still: a renderer that finds a camera NAMED and none arrived refuses, where one
    // that finds no name frames with its inline camera, which nobody asked for.
    expect(dormant.flattened.graph.nodes["shot"]?.parameters["camera"]).toBe("rig_a/camera_one");
    expect(dormant.bound("shot", "camera")).toEqual([]);
    expect(dormant.flattened.dormantReferences).toEqual(new Map([["shot", new Set(["camera"])]]));
    // A name the rig never wrote is not dormant, and is refused.
    const typo = flatten([cameraRig], [off("a", "cameraRig", "rig_a"), shot("rig_a/camera_two")]);
    expect(typo.flattened.dormantReferences).toBeUndefined();
    expect(typo.synthesized.diagnostics.map((d) => d.code)).toEqual([CompilerDiagnosticCode.sourceReferenceMissing]);
    // On, the same name binds.
    expect(flatten([cameraRig], [instance("a", "cameraRig", "rig_a"), shot("rig_a/camera_one")]).bound("shot", "camera")).toEqual(["a/cam"]);
  });

  it("leaves an op() into it as written: the rule is for source references, and an expression keeps its fallback", () => {
    const { flattened } = flatten([projector], [
      off("mid", "projector", "projector_mid"),
      testNode("reader", "constant", { label: "constant_reader", parameters: { value: expressionSlot("op('projector_mid/projector_beam').par.brightness", 0.5) } }),
    ]);
    // An `op()` into it is left as written and falls back to its retained value (§V108), as before.
    const source = (flattened.graph.nodes["reader"]?.parameters["value"] as { bindings: { expression: { source: string } } }).bindings.expression.source;
    expect(source).toBe("op('projector_mid/projector_beam').par.brightness");
  });
});
