import { describe, expect, it } from "vitest";
import type { PortType } from "../types/ports.ts";
import { arePortsCompatible } from "./port-compat.ts";
import { carriedSpace, incompatibilitySuggestion, spaceRefusal, type SpaceGraphView } from "./port-space.ts";

/**
 * T1905b: what a texture wire CARRIES once a filter hands on the space of its input, and
 * the two things §V13 still refuses. The fixture is four definitions in the three shapes
 * the catalogue has: a data producer, a colour producer, a space-preserving filter (one
 * input, and one with a variadic input) and a node that reads colour.
 */
const COLOUR: PortType = { kind: "texture2d", sample: "float", channels: 4 };
const DATA: PortType = { ...COLOUR, space: "data" };
const ANY: PortType = { ...COLOUR, acceptsData: true };

const DEFINITIONS = {
  matte: { type: "matte", inputs: [], outputs: [{ id: "out", label: "Out", type: DATA }] },
  picture: { type: "picture", inputs: [], outputs: [{ id: "out", label: "Out", type: COLOUR }] },
  blur: {
    type: "blur",
    inputs: [{ id: "input", label: "Input", type: ANY }],
    outputs: [{ id: "out", label: "Out", type: COLOUR }],
    spacePolicy: { kind: "inherit" as const, inputs: ["input"] },
  },
  pick: {
    type: "pick",
    inputs: [{ id: "inputs", label: "Inputs", type: ANY, variadic: true }],
    outputs: [{ id: "out", label: "Out", type: COLOUR }],
    spacePolicy: { kind: "inherit" as const, inputs: ["inputs"] },
  },
  grade: { type: "grade", inputs: [{ id: "input", label: "Input", type: COLOUR }], outputs: [{ id: "out", label: "Out", type: COLOUR }] },
  bridge: { type: "bridge", inputs: [{ id: "input", label: "Input", type: ANY }], outputs: [{ id: "out", label: "Out", type: COLOUR }] },
  field: { type: "field", inputs: [{ id: "map", label: "Map", type: DATA }], outputs: [] },
};

/** `[source node, target node, target port]`; a node's id is its definition's name plus an optional suffix. */
type Wire = readonly [string, string, string];
function view(wires: readonly Wire[]): SpaceGraphView {
  return {
    definitionOf: (nodeId) => DEFINITIONS[nodeId.replace(/\d+$/, "") as keyof typeof DEFINITIONS],
    sourcesOf: (nodeId, portId) =>
      wires.filter(([, target, port]) => target === nodeId && port === portId).map(([source]) => ({ nodeId: source, portId: "out" })),
  };
}
const out = (nodeId: string) => ({ nodeId, portId: "out" });

describe("carriedSpace (T1905b)", () => {
  it("a filter's output carries the space of its input, through a chain", () => {
    const graph = view([["matte", "blur1", "input"], ["blur1", "blur2", "input"], ["picture", "blur3", "input"]]);
    expect(carriedSpace(graph, out("blur2"))).toBe("data");
    expect(carriedSpace(graph, out("blur3"))).toBe("linear");
    // Unwired, it carries what its port declares.
    expect(carriedSpace(graph, out("blur4"))).toBe("linear");
  });

  it("a declared space and a node with no policy do not depend on their wires", () => {
    const graph = view([["matte", "bridge", "input"]]);
    expect(carriedSpace(graph, out("matte"))).toBe("data");
    // The bridge takes data and its output is a picture: that is what makes it the bridge.
    expect(carriedSpace(graph, out("bridge"))).toBe("linear");
  });

  it("a loop takes its space from what enters it, whichever edge is listed first", () => {
    for (const wires of [
      [["matte", "pick", "inputs"], ["blur", "pick", "inputs"], ["pick", "blur", "input"]],
      [["blur", "pick", "inputs"], ["matte", "pick", "inputs"], ["pick", "blur", "input"]],
    ] as const) {
      const graph = view(wires);
      expect(carriedSpace(graph, out("blur"))).toBe("data");
      expect(spaceRefusal(graph, out("blur"), { nodeId: "pick", portId: "inputs" })).toBeUndefined();
      expect(spaceRefusal(graph, out("matte"), { nodeId: "pick", portId: "inputs" })).toBeUndefined();
    }
    // A loop nothing enters carries the working space rather than recursing.
    expect(carriedSpace(view([["blur1", "blur2", "input"], ["blur2", "blur1", "input"]]), out("blur1"))).toBe("linear");
  });
});

describe("spaceRefusal (§V13, T1905b)", () => {
  it("refuses data into colour maths after any number of filters, and names Level", () => {
    const graph = view([["matte", "blur1", "input"], ["blur1", "blur2", "input"], ["blur2", "grade", "input"]]);
    // The declared types allow the edge: this refusal is the only one there is.
    expect(arePortsCompatible(COLOUR, COLOUR)).toBe(true);
    const refusal = spaceRefusal(graph, out("blur2"), { nodeId: "grade", portId: "input" });
    expect(refusal?.message).toContain("data");
    expect(refusal?.suggestion).toContain("Put a Level between them");
  });

  it("lets the same chain into everything that takes data, and lets colour through to colour", () => {
    const graph = view([["matte", "blur1", "input"], ["picture", "blur2", "input"]]);
    for (const target of [{ nodeId: "field", portId: "map" }, { nodeId: "bridge", portId: "input" }, { nodeId: "blur3", portId: "input" }]) {
      expect(spaceRefusal(graph, out("blur1"), target)).toBeUndefined();
    }
    // The legitimate case the guard could swallow: a blurred PICTURE into colour maths.
    expect(spaceRefusal(graph, out("blur2"), { nodeId: "grade", portId: "input" })).toBeUndefined();
    // And a Level in between makes the matte a picture.
    expect(spaceRefusal(view([["matte", "bridge", "input"]]), out("bridge"), { nodeId: "grade", portId: "input" })).toBeUndefined();
  });

  it("refuses a second space on one node; the first wired input leads and stands", () => {
    const graph = view([["picture", "pick", "inputs"], ["matte", "pick", "inputs"]]);
    expect(spaceRefusal(graph, out("picture"), { nodeId: "pick", portId: "inputs" })).toBeUndefined();
    const refusal = spaceRefusal(graph, out("matte"), { nodeId: "pick", portId: "inputs" });
    expect(refusal?.message).toContain('carries data into "pick"');
    expect(refusal?.message).toContain("already carries linear");
    // A patch asks before the edge exists: same answer.
    expect(spaceRefusal(view([["picture", "pick", "inputs"]]), out("matte"), { nodeId: "pick", portId: "inputs" })).toEqual(refusal);
    // Two of a kind is not a mix.
    expect(spaceRefusal(view([["matte1", "pick", "inputs"]]), out("matte2"), { nodeId: "pick", portId: "inputs" })).toBeUndefined();
  });
});

describe("incompatibilitySuggestion (§V13)", () => {
  it("names the bridge for data into colour and keeps the general sentence for the rest", () => {
    expect(incompatibilitySuggestion(DATA, COLOUR)).toContain("Put a Level between them");
    expect(incompatibilitySuggestion({ kind: "scalar", scalar: "f32" }, COLOUR)).toContain("explicit conversion node");
    expect(incompatibilitySuggestion({ ...DATA, channels: 1 }, COLOUR)).toContain("explicit conversion node");
  });
});
