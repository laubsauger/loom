import { describe, expect, it } from "vitest";
import { switchNode } from "../nodes/definitions/switch.ts";
import { compileGraph } from "./compile.ts";
import {
  createCompilerTestRegistry,
  testCapabilities,
  testEdge,
  testGraph,
  testNode,
  testSettings,
} from "./test-support.ts";
import type { GraphDocument } from "../domain/types/graph.ts";
import { NO_MORPHS } from "../domain/parameters/resolve.ts";

/*
 * T1882b — owner, 2026-11-29: "Switch should prune, yes."
 *
 * A show file picked its scene with a Switch and rendered every scene, always: a Switch drew
 * all of its inputs whatever its index (120 passes where 62 were needed). TouchDesigner's
 * Switch TOP cooks the input it shows. The rule built here is narrower than "always", and
 * the narrowing is the part that can go wrong in both directions: prune when the index is a
 * value somebody chose, never when it is a value that moves.
 */
const registry = createCompilerTestRegistry([switchNode]).view();

const compile = (graph: GraphDocument) =>
  compileGraph({ graph, settings: testSettings(), registry, capabilities: testCapabilities() });

/** a -> blurA, b -> blurB, c -> blurC, all three into one Switch, the Switch into the output. */
const threeScenes = (parameters: Record<string, unknown>, order: readonly [number, number, number] = [0, 1, 2]): GraphDocument =>
  testGraph(
    [
      testNode("a", "fx.generator"),
      testNode("blurA", "fx.blur"),
      testNode("b", "fx.generator"),
      testNode("blurB", "fx.blur"),
      testNode("c", "fx.generator"),
      testNode("blurC", "fx.blur"),
      testNode("pick", "switch", { parameters: parameters as never }),
      testNode("out", "fx.output"),
    ],
    [
      testEdge("ea", ["a", "out"], ["blurA", "source"]),
      testEdge("eb", ["b", "out"], ["blurB", "source"]),
      testEdge("ec", ["c", "out"], ["blurC", "source"]),
      { ...testEdge("sa", ["blurA", "out"], ["pick", "inputs"]), order: order[0] },
      { ...testEdge("sb", ["blurB", "out"], ["pick", "inputs"]), order: order[1] },
      { ...testEdge("sc", ["blurC", "out"], ["pick", "inputs"]), order: order[2] },
      testEdge("eo", ["pick", "out"], ["out", "source"]),
    ],
  );

const prunedOf = (graph: GraphDocument): string[] => [...compile(graph).pruned].sort();
const errorsOf = (graph: GraphDocument): string[] =>
  compile(graph)
    .diagnostics.filter((diagnostic) => diagnostic.severity === "error")
    .map((diagnostic) => diagnostic.message);

describe("a Switch with a fixed index renders only the input it shows", () => {
  it("prunes the scenes not shown, and what fed only them", () => {
    expect(prunedOf(threeScenes({ index: 1 }))).toEqual(["a", "blurA", "blurC", "c"]);
    expect(prunedOf(threeScenes({ index: 0 }))).toEqual(["b", "blurB", "blurC", "c"]);
    expect(errorsOf(threeScenes({ index: 1 }))).toEqual([]);
  });

  it("with no index stored shows the first input, as the node always did", () => {
    expect(prunedOf(threeScenes({}))).toEqual(["b", "blurB", "blurC", "c"]);
  });

  it("counts inputs in their wired ORDER, not in the order their edges were made", () => {
    // Index 0 is the input ordered first. Here that is the edge from blurC.
    expect(prunedOf(threeScenes({ index: 0 }, [2, 1, 0]))).toEqual(["a", "b", "blurA", "blurB"]);
  });

  it("wraps an index past the end exactly as the node does when it renders", () => {
    expect(prunedOf(threeScenes({ index: 4 }))).toEqual(prunedOf(threeScenes({ index: 1 })));
    expect(prunedOf(threeScenes({ index: -1 }))).toEqual(prunedOf(threeScenes({ index: 2 })));
  });

  it("takes a static mode envelope for what it is: a fixed value", () => {
    const envelope = { mode: "static", bindings: { static: { kind: "static", value: 2 } } };
    expect(prunedOf(threeScenes({ index: envelope }))).toEqual(["a", "b", "blurA", "blurB"]);
  });
});

describe("a Switch whose choice can move renders every input", () => {
  it("an index that is an expression prunes nothing, even while it happens to sit on one input", () => {
    // The retained static 1 under the expression must not be read as the choice.
    const driven = {
      mode: "expression",
      bindings: { expression: { kind: "expression", source: "time" }, static: { kind: "static", value: 1 } },
    };
    expect(prunedOf(threeScenes({ index: driven }))).toEqual([]);
  });

  it("crossfade on prunes nothing: a blend reads two inputs, and which two changes with the index", () => {
    expect(prunedOf(threeScenes({ index: 1, crossfade: true }))).toEqual([]);
  });

  it("a crossfade that is driven prunes nothing: it may be on at the next frame", () => {
    const driven = { mode: "expression", bindings: { expression: { kind: "expression", source: "time > 1" } } };
    expect(prunedOf(threeScenes({ index: 1, crossfade: driven }))).toEqual([]);
  });
});

describe("a Switch whose index a preset is fading renders every input until the fade is over", () => {
  it("prunes nothing while a morph covers the index, though the stored value is a plain number", () => {
    const graph = threeScenes({ index: 1 });
    const fading = compileGraph({
      graph,
      settings: testSettings(),
      registry,
      capabilities: testCapabilities(),
      resolution: { morphs: { ...NO_MORPHS, keysOf: (nodeId) => (nodeId === "pick" ? new Set(["index"]) : undefined) } },
    });
    expect([...fading.pruned]).toEqual([]);
    // And the same document with nothing fading is pruned: the morph was the only reason.
    expect(prunedOf(graph)).toEqual(["a", "blurA", "blurC", "c"]);
  });
});

describe("a fixed Switch with more inputs than a Switch binds", () => {
  it("is still refused by name: it must not compile fixed and stop compiling when its index is driven", () => {
    const sources = Array.from({ length: 9 }, (_, index) => `g${String(index)}`);
    const graph = testGraph(
      [...sources.map((id) => testNode(id, "fx.generator")), testNode("pick", "switch", { parameters: { index: 0 } as never }), testNode("out", "fx.output")],
      [
        ...sources.map((id, index) => ({ ...testEdge(`s${String(index)}`, [id, "out"], ["pick", "inputs"]), order: index })),
        testEdge("eo", ["pick", "out"], ["out", "source"]),
      ],
    );
    expect(errorsOf(graph).join("\n")).toContain("9 inputs");
  });
});
