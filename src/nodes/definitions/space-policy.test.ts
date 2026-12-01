import { describe, expect, it } from "vitest";
import { compileGraph } from "../../compiler/index.ts";
import { createDomainBus } from "../../domain/commands/index.ts";
import { createSequentialIdFactory } from "../../domain/graph/ids.ts";
import { arePortsCompatible, declaredColorSpace } from "../../domain/graph/port-compat.ts";
import { createGraphStore } from "../../domain/graph/store.ts";
import type { GraphPatchOperation } from "../../domain/types/patch.ts";
import { settings } from "../../examples/documents/builders.ts";
import { TIER_B_CAPABILITIES } from "../../examples/runner.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { DATA_TEXTURE, RGBA_TEXTURE } from "./common-ports.ts";
import { allNodeDefinitions } from "./index.ts";

/**
 * T1905b — A STOCK FILTER TAKES A MATTE, AND THE MATTE STAYS A MATTE.
 *
 * Every definition that declares `spacePolicy: inherit`, through the real compiler: with
 * data on its input its output row is data, a node that reads colour refuses it by name
 * and a Level accepts it; with colour on the same input nothing is refused and the row is
 * colour. The table is the catalogue, so a node converted later is held to the same rule
 * without being added here.
 */
const registry = createNodeRegistry(allNodeDefinitions).view();
const projectSettings = settings({ outputResolution: { width: 8, height: 8 } });
const PRESERVING = allNodeDefinitions.filter((definition) => definition.spacePolicy !== undefined);

const node = (id: string, type: string, parameters: Record<string, unknown> = {}) =>
  ({ id, type, definitionVersion: registry.get(type)?.version ?? 1, position: { x: 0, y: 0 }, parameters });
const edge = (id: string, from: string, to: string, port: string) =>
  ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port } });

/** `source → subject → reader → output`, where the reader is hsv (colour maths) or level (the bridge). */
function chain(subjectType: string, sourceType: "uv" | "noise", readerType: "hsv" | "level") {
  const input = registry.get(subjectType)?.spacePolicy?.inputs[0];
  if (input === undefined) throw new Error(`${subjectType} names no input`);
  const graph = {
    revision: 1,
    nodes: {
      source: node("source", sourceType),
      subject: node("subject", subjectType),
      reader: node("reader", readerType),
      out: node("out", "output"),
    },
    edges: {
      a: edge("a", "source", "subject", input),
      b: edge("b", "subject", "reader", "input"),
      c: edge("c", "reader", "out", "input"),
    },
    groups: {},
  };
  return compileGraph({ graph: graph as never, settings: projectSettings, registry, capabilities: TIER_B_CAPABILITIES });
}
const refusals = (plan: ReturnType<typeof chain>) => plan.diagnostics.filter((d) => d.code === "compiler/port-incompatible");

describe("space-preserving nodes (T1905b)", () => {
  it("the converted set is the one the design note names", () => {
    expect(PRESERVING.map((definition) => definition.type).sort()).toEqual([
      "blur", "cache", "convolve", "cornerPin", "crop", "displace", "echo", "edge", "feedback", "flip",
      "gridWarp", "mirror", "null", "remap", "reorder", "switch", "tile", "transform",
    ]);
  });

  it.each(PRESERVING.map((definition) => [definition.type, definition] as const))(
    "%s declares the policy consistently",
    (_type, definition) => {
      const inputs = definition.spacePolicy?.inputs ?? [];
      expect(inputs.length).toBeGreaterThan(0);
      for (const id of inputs) {
        const port = definition.inputs.find((candidate) => candidate.id === id);
        // Each named input takes a picture and a matte alike, on the declared types alone,
        // so the canvas and the library let the wire be drawn.
        expect(port === undefined ? false : arePortsCompatible(DATA_TEXTURE, port.type)).toBe(true);
        expect(port === undefined ? false : arePortsCompatible(RGBA_TEXTURE, port.type)).toBe(true);
      }
      // The plan row's space is inherited with the FORMAT (compile.ts): the two agree only
      // while the policy's first input is the one the format comes from.
      expect(definition.formatPolicy).toEqual({ kind: "inherit", input: inputs[0] });
      // An output that declared a space would never inherit one.
      for (const output of definition.outputs) {
        expect(output.type.kind === "texture2d" ? declaredColorSpace(output.type) : undefined).toBeUndefined();
      }
    },
  );

  it.each(PRESERVING.map((definition) => definition.type))("%s hands data on as data, and colour as colour", (type) => {
    // Data in: colour maths refuses the output, by name, with the bridge in the suggestion.
    const intoColour = chain(type, "uv", "hsv");
    expect(refusals(intoColour).map((d) => [d.nodeId, d.portId])).toEqual([["reader", "input"]]);
    expect(refusals(intoColour)[0]?.message).toContain("data");
    expect(refusals(intoColour)[0]?.suggestion).toContain("Put a Level between them");

    // The same wire through a Level stands, and the subject's own row says data: what a
    // viewer reads to show it raw is what the gate read to refuse it above.
    const throughLevel = chain(type, "uv", "level");
    expect(refusals(throughLevel)).toEqual([]);
    const dataRow = throughLevel.outputs.find((row) => row.nodeId === "subject" && row.portId === "out");
    expect(dataRow?.space).toBe("data");

    // Colour in: nothing is refused into colour maths, and the row is colour. Cut the
    // inheritance and one of the two halves fails.
    const colour = chain(type, "noise", "hsv");
    expect(refusals(colour)).toEqual([]);
    expect(colour.outputs.find((row) => row.nodeId === "subject" && row.portId === "out")?.space).toBe("linear");
  });
});

describe("what §V13 still refuses (T1905b)", () => {
  const compile = (nodes: ReturnType<typeof node>[], edges: ReturnType<typeof edge>[]) =>
    compileGraph({
      graph: { revision: 1, nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: Object.fromEntries(edges.map((e) => [e.id, e])), groups: {} } as never,
      settings: projectSettings,
      registry,
      capabilities: TIER_B_CAPABILITIES,
    });

  it("a Switch between a picture and a matte: the second space is refused, the first input stands", () => {
    const plan = compile(
      [node("picture", "noise"), node("field", "uv"), node("pick", "switch"), node("out", "output")],
      [edge("a", "picture", "pick", "inputs"), edge("b", "field", "pick", "inputs"), edge("c", "pick", "out", "input")],
    );
    const found = plan.diagnostics.filter((d) => d.code === "compiler/port-incompatible");
    expect(found.map((d) => d.message)).toEqual([
      'Edge "b" connects "field" to "pick". It carries data into "switch", whose input "inputs" already carries linear.',
    ]);
    expect(found[0]?.suggestion).toContain("Put a Level on the data input");
  });

  it("two mattes on one Switch are not a mix, and neither are two pictures", () => {
    for (const type of ["uv", "noise"]) {
      const plan = compile(
        [node("one", type), node("two", type), node("pick", "switch"), node("read", "level"), node("out", "output")],
        [edge("a", "one", "pick", "inputs"), edge("b", "two", "pick", "inputs"), edge("c", "pick", "read", "input"), edge("d", "read", "out", "input")],
      );
      expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    }
  });

  it("data straight into colour maths is refused as before, and the suggestion now names the bridge", () => {
    const plan = compile([node("field", "uv"), node("grade", "hsv"), node("out", "output")], [edge("a", "field", "grade", "input"), edge("b", "grade", "out", "input")]);
    const found = plan.diagnostics.filter((d) => d.code === "compiler/port-incompatible");
    expect(found.map((d) => d.message)).toEqual(['Edge "a" connects texture2d<float,4,data> to texture2d<float,4,linear>.']);
    expect(found[0]?.suggestion).toContain("Put a Level between them");
  });

  it("the patch refuses the same two wires at the command, before any compile", async () => {
    const store = createGraphStore({ ids: createSequentialIdFactory("space"), initialSettings: projectSettings });
    const { bus } = createDomainBus({ store, registry });
    const apply = (operations: GraphPatchOperation[]) =>
      bus.execute("graph.applyPatch", { baseRevision: bus.store.getRevision(), operations },
        { actor: { kind: "human", id: "space-test" }, projectId: "space-test", capabilities: [] });
    const base: GraphPatchOperation[] = [
      { op: "addNode", ref: "$field", type: "uv", label: "uv_field", position: { x: 0, y: 0 } },
      { op: "addNode", ref: "$blur", type: "blur", label: "blur_field", position: { x: 200, y: 0 } },
      { op: "connect", source: { nodeId: "$field", portId: "out" }, target: { nodeId: "$blur", portId: "input" } },
    ];
    // The owner's wire: data into a Blur is applied.
    const matteIntoBlur = await apply([...base, { op: "addNode", ref: "$mask", type: "mask", label: "mask_use", position: { x: 400, y: 0 } },
      { op: "connect", source: { nodeId: "$blur", portId: "out" }, target: { nodeId: "$mask", portId: "mask" } }]);
    expect(matteIntoBlur.status, JSON.stringify(matteIntoBlur.diagnostics)).toBe("applied");
    const blur = Object.values(store.view.getGraph().nodes).find((entry) => entry.type === "blur");
    if (blur === undefined) throw new Error("no blur");
    // The blurred data into colour maths is refused, with the bridge named.
    const intoColour = await apply([
      { op: "addNode", ref: "$grade", type: "hsv", label: "hsv_grade", position: { x: 400, y: 200 } },
      { op: "connect", source: { nodeId: blur.id, portId: "out" }, target: { nodeId: "$grade", portId: "input" } },
    ]);
    expect(intoColour.status).not.toBe("applied");
    const said = intoColour.diagnostics.find((d) => d.code === "port.incompatible");
    expect(said?.message).toContain("that is data");
    expect(said?.suggestion).toContain("Put a Level between them");
  });
});

describe("32-bit float data into a filtering node (§V57b, T1905b)", () => {
  const plan = (withLevel: boolean, features: readonly string[]) => {
    const nodes = [
      node("map", "floatMapIn", { file: "", emptySource: "constant", emptyValue: 0.5, interpretation: "mask" }),
      { ...node("level", "level"), format: { mode: "fixed", format: "rgba16float" } },
      node("blur", "blur"),
      node("read", "level"),
      node("out", "output"),
    ].filter((entry) => withLevel || entry.id !== "level");
    const edges = withLevel
      ? [edge("a", "map", "level", "input"), edge("b", "level", "blur", "input"), edge("c", "blur", "read", "input"), edge("d", "read", "out", "input")]
      : [edge("a", "map", "blur", "input"), edge("c", "blur", "read", "input"), edge("d", "read", "out", "input")];
    return compileGraph({
      graph: { revision: 1, nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: Object.fromEntries(edges.map((e) => [e.id, e])), groups: {} } as never,
      settings: projectSettings,
      registry,
      capabilities: { ...TIER_B_CAPABILITIES, features: [...features] },
    });
  };
  const errors = (compiled: ReturnType<typeof plan>) => compiled.diagnostics.filter((d) => d.severity === "error");

  it("a Float Map In into Blur connects, and is refused by name where the device cannot filter r32float", () => {
    const found = errors(plan(false, []));
    // The wire itself stands (no port refusal): what is refused is the filtered read.
    expect([...new Set(found.map((d) => d.code))]).toEqual(["compiler/binding-unfilterable"]);
    // Both of Blur's passes: the second reads its own scratch, which inherits the format.
    const blur = found.filter((d) => d.nodeId === "blur");
    expect(blur.map((d) => d.message.includes("r32float"))).toEqual([true, true]);
    expect(blur[0]?.suggestion).toContain("set that node's Format to rgba16float");
  });

  it("the same graph compiles on a device that filters 32-bit floats", () => {
    expect(errors(plan(false, ["float32-filterable"]))).toEqual([]);
  });

  it("the documented way through compiles everywhere: a Level set to rgba16float in front", () => {
    const compiled = plan(true, []);
    expect(errors(compiled)).toEqual([]);
    expect(compiled.outputs.find((row) => row.nodeId === "blur")?.format).toBe("rgba16float");
  });
});
