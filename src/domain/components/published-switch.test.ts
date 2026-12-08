import { describe, expect, it } from "vitest";
import { flattenComponents } from "../../compiler/flatten.ts";
import { alice, contextFor } from "../commands/test-support.ts";
import type { GraphComponentDefinition } from "../types/components.ts";
import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { StoredParameter } from "../types/parameters.ts";
import { componentNodeType } from "./component-type.ts";
import { validateComponentDefinition } from "./definition.ts";
import { SWITCH_TARGET_KEY } from "./instance.ts";
import { createComponentHarness, graphOf, node } from "./test-support.ts";

/**
 * T2040b (§V1050) — A PUBLISHED SWITCH: one definition, and each instance decides which of
 * its nodes are on.
 *
 * Why it exists: a show has one component per performer and four instances of it. Each
 * performer wears a different look, and a look is "these geometries on, the rest off". On
 * and off were only writable on a node of the root graph (a bank's `node.@on`), so four
 * performers needed four hand copies of every node. A published boolean aimed at a node's
 * `@on` lets the instance's page carry it.
 *
 * What a reader gets back is the flattened graph: a node that is off is bypassed there, per
 * instance, and nothing else about it moves. The picture and the pass count are asserted on
 * Dawn in `src/tests/headless/published-switch.gpu.test.ts`.
 */

const ctx = contextFor(alice);

const boolean = (label: string, fallback: boolean) => ({ type: "boolean" as const, label, default: fallback });
const on = (nodeId: string) => ({ nodeId, key: SWITCH_TARGET_KEY });

/** `coat` is held by a look switch AND a mode switch; `skin` by one; `plain` by none; `parked` is bypassed in the definition. */
function look(): GraphComponentDefinition {
  return {
    componentId: "look",
    version: 1,
    name: "Look",
    graph: graphOf([
      node("coat", "test.blur", { radius: 4 }, { label: "blur_coat" }),
      node("skin", "test.blur", { radius: 5 }, { label: "blur_skin" }),
      node("plain", "test.blur", { radius: 6 }, { label: "blur_plain" }),
      node("parked", "test.blur", { radius: 7 }, { label: "blur_parked", ui: { bypassed: true } }),
    ]),
    inputs: [],
    outputs: [],
    parameters: [
      { key: "showCoat", definition: boolean("Show coat", false), targets: [on("coat")] },
      { key: "modeCoat", definition: boolean("Mode coat", true), targets: [on("coat")] },
      { key: "showSkin", definition: boolean("Show skin", false), targets: [on("skin")] },
      { key: "showParked", definition: boolean("Show parked", true), targets: [on("parked")] },
    ],
  };
}

function instance(id: string, page: Record<string, StoredParameter>): GraphNode {
  return { id, type: componentNodeType("look", 1), definitionVersion: 1, label: id, position: { x: 0, y: 0 }, parameters: page };
}

function flattened(instances: GraphNode[]) {
  const harness = createComponentHarness("t", graphOf(instances));
  harness.components.register(look());
  return { harness, flat: flattenComponents({ graph: harness.store.view.getGraph(), registry: harness.nodes, components: harness.components }) };
}

const bypassed = (graph: GraphDocument, id: string): boolean => graph.nodes[id]?.ui?.bypassed === true;

describe("T2040b — a published switch turns an internal node on and off per instance", () => {
  it("the definition is valid with a boolean aimed at `@on`, and refused with any other type or a node that is not there", () => {
    const harness = createComponentHarness();
    expect(validateComponentDefinition(look(), harness.nodes).filter((each) => each.severity === "error")).toEqual([]);

    const number: GraphComponentDefinition = {
      ...look(),
      parameters: [{ key: "showCoat", definition: { type: "number", label: "Show coat", default: 1 }, targets: [on("coat")] }],
    };
    expect(validateComponentDefinition(number, harness.nodes).map((each) => each.code)).toContain("component.parameter.typeMismatch");

    const nowhere: GraphComponentDefinition = { ...look(), parameters: [{ key: "showCoat", definition: boolean("Show coat", false), targets: [on("gone")] }] };
    expect(validateComponentDefinition(nowhere, harness.nodes).map((each) => each.code)).toContain("component.parameter.missingTarget");
  });

  it("two instances of one definition hold different nodes on", () => {
    const { flat } = flattened([
      instance("a", { showCoat: true, showSkin: false }),
      instance("b", { showCoat: false, showSkin: true }),
    ]);
    expect(flat.diagnostics).toEqual([]);
    expect([bypassed(flat.graph, "a/coat"), bypassed(flat.graph, "a/skin")]).toEqual([false, true]);
    expect([bypassed(flat.graph, "b/coat"), bypassed(flat.graph, "b/skin")]).toEqual([true, false]);
    // A node no switch aims at is never touched.
    expect([bypassed(flat.graph, "a/plain"), bypassed(flat.graph, "b/plain")]).toEqual([false, false]);
  });

  it("an instance that writes nothing takes each switch's default", () => {
    const { flat } = flattened([instance("a", {})]);
    // showCoat and showSkin default off; modeCoat defaults on and cannot turn the coat on alone.
    expect([bypassed(flat.graph, "a/coat"), bypassed(flat.graph, "a/skin")]).toEqual([true, true]);
  });

  it("two switches on one node AND: the look shows it and the mode holds it, or it is off", () => {
    const coat = (showCoat: boolean, modeCoat: boolean) => bypassed(flattened([instance("a", { showCoat, modeCoat })]).flat.graph, "a/coat");
    expect([coat(true, true), coat(true, false), coat(false, true), coat(false, false)]).toEqual([false, true, true, true]);
  });

  it("a switch only takes a node away: one the definition bypasses stays bypassed with its switch on", () => {
    const { flat } = flattened([instance("a", { showParked: true })]);
    expect(bypassed(flat.graph, "a/parked")).toBe(true);
  });

  it("a switch is not a parameter of the node it switches", () => {
    const { flat } = flattened([instance("a", { showCoat: true, showSkin: false })]);
    expect(flat.graph.nodes["a/coat"]?.parameters).toEqual({ radius: 4 });
    expect(flat.graph.nodes["a/skin"]?.parameters).toEqual({ radius: 5 });
  });

  it("the flattening names every node a switch aims at, on or off, and no other", () => {
    const { flat } = flattened([instance("a", { showCoat: true })]);
    expect([...(flat.switchedNodes ?? [])].sort()).toEqual(["a/coat", "a/parked", "a/skin"]);
  });

  it("a switch written as an expression is said, and read as its retained value", () => {
    const slot: StoredParameter = { mode: "expression", bindings: { expression: { kind: "expression", source: "time > 1" }, static: { kind: "static", value: true } } };
    const { flat } = flattened([instance("a", { showCoat: slot })]);
    const said = flat.diagnostics.filter((each) => each.severity === "warning" && each.message.includes("showCoat"));
    expect(said).toHaveLength(1);
    expect(said[0]?.nodeId).toBe("a");
    expect(bypassed(flat.graph, "a/coat")).toBe(false);
  });

  it("detach: each copy is on or off as the instance had it", async () => {
    const harness = createComponentHarness("t", graphOf([instance("a", { showCoat: true, showSkin: false })]));
    harness.components.register(look());
    const result = await harness.bus.execute("component.detach", { nodeId: "a" }, ctx);
    expect(result.status, result.diagnostics.map((each) => each.message).join("; ")).toBe("applied");
    const after = harness.store.view.getGraph();
    const copy = (label: string) => result.output.nodeIds.map((id) => after.nodes[id]!).find((each) => each.label === label);
    expect(copy("blur_coat")?.ui?.bypassed === true).toBe(false);
    expect(copy("blur_skin")?.ui?.bypassed).toBe(true);
    expect(copy("blur_coat")?.parameters).toEqual({ radius: 4 });
    expect(copy("blur_skin")?.parameters).toEqual({ radius: 5 });
  });
});
