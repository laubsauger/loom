import { describe, expect, it, vi } from "vitest";

import type { GraphDocument, GraphNode } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import type { FrameEvaluationInput } from "../types/frame.ts";
import { publishesValueChannels } from "../types/node-definition.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createValueGraphSession } from "./value-graph.ts";
import { flatDocument } from "../../compiler/test-support.ts";
import { NO_FLATTENING } from "../parameters/node-references.ts";
import { valueFilterNode, valueLagNode } from "../../nodes/definitions/value-graph-nodes.ts";
import { controlSliderNode } from "../../nodes/definitions/controls.ts";
import * as parameterDependencyModule from "../graph/parameter-dependencies.ts";
import type { ParameterSlot } from "../types/parameters.ts";

/**
 * The value graph (T273-T277, §V179): `mouse1 → lag1 → parameter` as a GRAPH — ordered,
 * cycle-rejecting, stateful where declared, deterministic always.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

function node(id: string, type: string, extra: Partial<GraphNode> = {}): GraphNode {
  return {
    id: id as NodeId,
    type,
    definitionVersion: 1,
    position: { x: 0, y: 0 },
    parameters: {},
    label: id,
    ...extra,
  };
}

function graphOf(nodes: GraphNode[], edges: Array<[string, string, string, string]>): GraphDocument {
  const edgeRecord: Record<string, unknown> = {};
  edges.forEach(([sn, sp, tn, tp], index) => {
    edgeRecord[`e${index}`] = { id: `e${index}`, source: { nodeId: sn, portId: sp }, target: { nodeId: tn, portId: tp } };
  });
  return {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: edgeRecord,
    groups: {},
  } as unknown as GraphDocument;
}

const frameAt = (timeSeconds: number, deltaSeconds = 1 / 60): FrameEvaluationInput => ({
  timeSeconds,
  deltaSeconds,
  frameIndex: Math.round(timeSeconds * 60),
  mode: "realtime",
  randomSeed: 7,
});

describe("same-frame value parameter dependencies", () => {
  const expression = (source: string): ParameterSlot => ({ mode: "expression", bindings: {
    static: { kind: "static", value: 0.125 }, expression: { kind: "expression", source },
  } });

  it.each(["expression", "driven"] as const)("orders an unwired %s widget after its source, regardless of IDs", mode => {
    const value: ParameterSlot = mode === "expression" ? expression("op('knob').chan.value") : {
      mode: "driven", bindings: { static: { kind: "static", value: 0.125 }, driven: { kind: "driven", channel: "knob:value" } },
    };
    const document = graphOf([node("a-widget", "slider", { parameters: { value } }),
      node("z-source", "slider", { label: "knob", parameters: { value: 0.75 } })], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.byId.get("a-widget")).toEqual({ value: 0.75 });
    expect(result.diagnostics).toEqual([]);
  });

  it("evaluates a stateful source once, shares current-frame channels, and caches dependencies by graph identity", () => {
    const evaluateSource = vi.fn(({ state }: Parameters<NonNullable<typeof controlSliderNode.valueEvaluate>>[0]) => {
      const count = Number(state["count"] ?? 0) + 1; state["count"] = count;
      return { value: count / 10 };
    });
    const definitions = createNodeRegistry([...allNodeDefinitions,
      { ...controlSliderNode, type: "test-count-source", valueEvaluate: evaluateSource }]).view();
    const document = graphOf([node("a-widget", "slider", { parameters: { value: expression("op('knob').chan.value") } }),
      node("b-widget", "slider", { parameters: { value: expression("op('knob').par.value") } }),
      node("z-source", "test-count-source", { label: "knob", parameters: { value: expression("op('driver').chan.value") } }),
      node("y-driver", "slider", { label: "driver", parameters: { value: 0.8 } })], []);
    // B293: the walk is over (node, key) and reads each node's expressions once, through keyReads.
    const dependencies = vi.spyOn(parameterDependencyModule, "keyReads");
    try {
      const session = createValueGraphSession(definitions);
      const first = session.evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
      const second = session.evaluate(flatDocument(document), frameAt(1 / 60), { flattening: NO_FLATTENING });
      expect(first.byId.get("a-widget")).toEqual({ value: 0.1 });
      expect(second.byId.get("a-widget")).toEqual({ value: 0.2 });
      expect(second.byId.get("b-widget")).toEqual({ value: 0.8 });
      expect(evaluateSource).toHaveBeenCalledTimes(2);
      // Once a node whose parameters are walked (the four here), on the first frame and never on the second.
      const parsed = dependencies.mock.calls.length;
      expect(parsed).toBeGreaterThan(0);
      expect(parsed).toBeLessThanOrEqual(4);
      session.evaluate(flatDocument(document), frameAt(2 / 60), { flattening: NO_FLATTENING });
      expect(dependencies).toHaveBeenCalledTimes(parsed);
      session.evaluate(flatDocument({ ...document, revision: 2 }), frameAt(3 / 60), { flattening: NO_FLATTENING });
      expect(dependencies).toHaveBeenCalledTimes(parsed * 2);
    } finally { dependencies.mockRestore(); }
  });

  it("reports a cycle combining a parameter reference and a value wire", () => {
    const document = graphOf([node("a", "slider", { parameters: { value: expression("op('b').chan.value") } }),
      node("b", "valueMath")], [["a", "out", "b", "a"]]);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics.map(d => d.code)).toContain("valueGraph.cycle");
    expect(result.byId.size).toBe(0);
  });

  it("orders channels used through a nonvalue node's parameter reference", () => {
    const document = graphOf([
      node("a-widget", "slider", { parameters: { value: expression("op('grade').par.brightness") } }),
      node("b-grade", "level", { label: "grade", parameters: { brightness: expression("op('knob').chan.value") } }),
      node("z-source", "slider", { label: "knob", parameters: { value: 0.75 } }),
    ], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.byId.get("a-widget")).toEqual({ value: 0.75 });
    expect(result.byId.has("b-grade")).toBe(false);
    expect(result.diagnostics).toEqual([]);
  });

  it("⚑ B293 — a value node whose parameter reads ANOTHER parameter of its own node is not a cycle, and publishes", () => {
    // The order was walked node to node, so this node waited for ITSELF: a "cycle", and it emitted nothing.
    const document = graphOf([
      node("a-widget", "slider", { label: "fader", parameters: { value: expression("op('fader').par.max * 0.5"), max: 0.8 } }),
    ], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics).toEqual([]);
    expect(result.byId.get("a-widget")).toEqual({ value: 0.4 });
  });

  it("⚑ B293 — it still waits for a bag that own parameter reads on the way: the order is by what each KEY reads", () => {
    // fader.value reads fader.max; fader.max reads the knob's channel. The knob sorts LAST by id.
    const document = graphOf([
      node("a-widget", "slider", { label: "fader", parameters: { value: expression("op('fader').par.max * 0.5"), max: expression("op('knob').chan.value") } }),
      node("z-source", "slider", { label: "knob", parameters: { value: 0.6 } }),
    ], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics).toEqual([]);
    expect(result.byId.get("a-widget")).toEqual({ value: 0.3 });
  });

  it("⚑ B293 — two value nodes that read each other's UNRELATED parameters are not a cycle", () => {
    const document = graphOf([
      node("a", "slider", { label: "left", parameters: { value: expression("op('right').par.max * 0.5"), max: 1 } }),
      node("b", "slider", { label: "right", parameters: { value: expression("op('left').par.max * 0.25"), max: 0.8 } }),
    ], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics).toEqual([]);
    expect(result.byId.get("a")).toEqual({ value: 0.4 });
    expect(result.byId.get("b")).toEqual({ value: 0.25 });
  });

  it("⚑ STILL A CYCLE: a value node whose parameter reads its own CHANNEL, and two that read each other's", () => {
    const own = graphOf([node("a", "slider", { label: "fader", parameters: { max: expression("op('fader').chan.value + 1") } })], []);
    const first = createValueGraphSession(registry).evaluate(flatDocument(own), frameAt(0), { flattening: NO_FLATTENING });
    expect(first.diagnostics.map(d => d.code)).toContain("valueGraph.cycle");
    expect(first.byId.size).toBe(0);
    const pair = graphOf([
      node("a", "slider", { label: "left", parameters: { value: expression("op('right').chan.value") } }),
      node("b", "slider", { label: "right", parameters: { value: expression("op('left').chan.value") } }),
    ], []);
    const second = createValueGraphSession(registry).evaluate(flatDocument(pair), frameAt(0), { flattening: NO_FLATTENING });
    expect(second.diagnostics.map(d => d.code)).toContain("valueGraph.cycle");
    expect(second.byId.size).toBe(0);
  });

  it("reads external reference channels without replacing a muted value node's silence", () => {
    const document = graphOf([node("a-widget", "slider", { parameters: { value: expression("op('knob').chan.value") } }),
      node("b-widget", "slider", { parameters: { value: expression("op('meter').chan.mean") } }),
      node("knob", "slider", { ui: { muted: true } }), node("meter", "analyze")], []);
    const result = createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(0), { flattening: NO_FLATTENING, channels: () => 0.75 });
    expect(result.byId.get("a-widget")).toEqual({ value: 0.125 });
    expect(result.byId.get("b-widget")).toEqual({ value: 0.75 });
    expect(result.byId.has("knob")).toBe(false);
  });
});

describe("value graph evaluation (T273/T274)", () => {
  it("evaluates a chain in topological order, channel bags flowing through", () => {
    // mouse → math(×2) → limit(0..1): per-channel through the whole chain.
    const graph = graphOf(
      [
        node("mouse1", "mouse"),
        node("math1", "valueMath", { parameters: { operation: "multiply", operand: 2 } }),
        node("limit1", "valueLimit"),
      ],
      [
        ["mouse1", "out", "math1", "a"],
        ["math1", "out", "limit1", "in"],
      ],
    );
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING, pointer: { x: 0.3, y: 0.9, buttons: 1 } });

    expect(result.diagnostics).toEqual([]);
    expect(result.byName.get("mouse1")).toEqual({ x: 0.3, y: 0.9, buttons: 1 });
    expect(result.byName.get("math1")).toEqual({ x: 0.6, y: 1.8, buttons: 2 });
    expect(result.byName.get("limit1")).toEqual({ x: 0.6, y: 1, buttons: 1 });

    // T274 addressing: `name:channel` reads a named channel; bare `name` needs `value`.
    expect(result.resolver("limit1:y", {} as never)).toBe(1);
    expect(result.resolver("limit1:x", {} as never)).toBe(0.6);
    expect(result.resolver("nope:x", {} as never)).toBeUndefined();
  });

  it("keeps the trio addressable as the degenerate case — an LFO is a one-channel bag", () => {
    const graph = graphOf([node("lfo1", "lfo", { parameters: { shape: "sine", frequency: 1, amplitude: 1, offset: 0, phase: 0 } })], []);
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0.25), { flattening: NO_FLATTENING });
    expect(result.resolver("lfo1", {} as never)).toBeCloseTo(1, 10);
    expect(result.resolver("lfo1:value", {} as never)).toBeCloseTo(1, 10);
  });

  it("rejects a cycle with a diagnostic; the members emit nothing, nothing hangs (§V152)", () => {
    const graph = graphOf(
      [node("m1", "valueMath"), node("m2", "valueMath")],
      [
        ["m1", "out", "m2", "a"],
        ["m2", "out", "m1", "a"],
      ],
    );
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics.some((d) => d.code === "valueGraph.cycle")).toBe(true);
    expect(result.byName.get("m1")).toBeUndefined();
  });
});

/**
 * T509 — the merge stays (V457: last-wins over sorted edge ids, deliberately); the
 * SILENCE was the bug. Two LFOs both publish `value`; wiring both into one port made
 * one vanish with no symptom anywhere. The diagnostic names the port, both sources
 * and the winner — and a clash-free merge stays clean, so the warning cannot become
 * noise on every composed bag.
 */
describe("a shadowed channel says so (T509)", () => {
  it("two sources supplying one channel name on one port warn, naming winner and loser", () => {
    const session = createValueGraphSession(registry);
    const graph = graphOf(
      [
        node("lfoA", "lfo"),
        node("lfoB", "lfo"),
        node("lag1", "valueLag"),
      ],
      [
        ["lfoA", "out", "lag1", "in"],
        ["lfoB", "out", "lag1", "in"],
      ],
    );
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING });
    const shadowed = result.diagnostics.filter((d) => d.code === "valueGraph.channelShadowed");
    expect(shadowed).toHaveLength(1);
    expect(shadowed[0]?.severity).toBe("warning");
    // Sorted edge ids: e1 (lfoB) arrives after e0 (lfoA), so lfoB wins and lfoA is named
    // as ignored — the exact fact the user needs to pick a wire to cut.
    expect(shadowed[0]?.message).toContain('"lfoB" wins');
    expect(shadowed[0]?.message).toContain('"lfoA"');
    expect(shadowed[0]?.message).toContain('"value"');
    // And the merge behaviour itself is UNCHANGED: the winner's value flows.
    expect(shadowed[0]?.nodeId).toBe("lag1");
  });

  it("T1793b: three wires into one port — every loser is named, the FIRST arrival included, and the last value flows", () => {
    // The first bag to reach a port is recorded lazily (most ports get one wire). It must
    // still be the named loser when a second arrives, and the second when a third does.
    const session = createValueGraphSession(registry);
    const graph = graphOf(
      [
        node("cA", "constant", { parameters: { value: 1 } }),
        node("cB", "constant", { parameters: { value: 2 } }),
        node("cC", "constant", { parameters: { value: 3 } }),
        node("sel1", "valueSelect"),
      ],
      [
        ["cA", "out", "sel1", "in"],
        ["cB", "out", "sel1", "in"],
        ["cC", "out", "sel1", "in"],
      ],
    );
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING });
    const shadowed = result.diagnostics.filter((d) => d.code === "valueGraph.channelShadowed").map((d) => d.message);
    expect(shadowed).toHaveLength(2);
    expect(shadowed[0]).toContain('arrives from both "cA" and "cB"');
    expect(shadowed[1]).toContain('arrives from both "cB" and "cC"');
    expect(result.byName.get("sel1")).toEqual({ value: 3 });
  });

  it("a clash-free composition stays silent — the warning is for losses, not for merges", () => {
    const session = createValueGraphSession(registry);
    // One source: nothing shadowed, nothing to say.
    const graph = graphOf(
      [node("lfoA", "lfo"), node("lag1", "valueLag")],
      [["lfoA", "out", "lag1", "in"]],
    );
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING });
    expect(result.diagnostics.filter((d) => d.code === "valueGraph.channelShadowed")).toEqual([]);
  });
});

describe("stateful stages (T276/T277, §V181)", () => {
  it("lag eases toward the input across frames, and reset() clears the trajectory", () => {
    const graph = graphOf(
      [node("mouse1", "mouse"), node("lag1", "valueLag", { parameters: { lag: 0.1 } })],
      [["mouse1", "out", "lag1", "in"]],
    );
    const session = createValueGraphSession(registry);
    const at = (t: number, x: number) =>
      session.evaluate(flatDocument(graph), frameAt(t), { flattening: NO_FLATTENING, pointer: { x, y: 0, buttons: 0 } }).byName.get("lag1")?.["x"] ?? NaN;

    expect(at(0, 0)).toBe(0); // first sight starts ON the input — no swoop-in
    const step1 = at(1 / 60, 1); // input jumps to 1; the lag chases
    const step2 = at(2 / 60, 1);
    expect(step1).toBeGreaterThan(0);
    expect(step1).toBeLessThan(1);
    expect(step2).toBeGreaterThan(step1); // monotone convergence

    session.reset();
    expect(at(0, 1)).toBe(1); // §V181: state cleared; first sight again
  });

  it("slope differentiates per channel; trigger pulses exactly once per crossing", () => {
    const graph = graphOf(
      [
        node("mouse1", "mouse"),
        node("slope1", "valueSlope"),
        node("trig1", "valueTrigger", { parameters: { threshold: 0.5 } }),
      ],
      [
        ["mouse1", "out", "slope1", "in"],
        ["mouse1", "out", "trig1", "in"],
      ],
    );
    const session = createValueGraphSession(registry);
    const step = (t: number, x: number) => session.evaluate(flatDocument(graph), frameAt(t), { flattening: NO_FLATTENING, pointer: { x, y: 0, buttons: 0 } });

    step(0, 0);
    const rising = step(1 / 60, 0.6);
    expect(rising.byName.get("slope1")?.["x"]).toBeCloseTo(0.6 * 60, 6);
    expect(rising.byName.get("trig1")?.["x"]).toBe(1); // the crossing frame
    const held = step(2 / 60, 0.7);
    expect(held.byName.get("trig1")?.["x"]).toBe(0); // a pulse, not a level
  });

  it("drops state for nodes that left the document — no inherited trajectories", () => {
    const withLag = graphOf(
      [node("mouse1", "mouse"), node("lag1", "valueLag", { parameters: { lag: 1 } })],
      [["mouse1", "out", "lag1", "in"]],
    );
    const session = createValueGraphSession(registry);
    session.evaluate(flatDocument(withLag), frameAt(0), { flattening: NO_FLATTENING, pointer: { x: 1, y: 0, buttons: 0 } });

    const without = graphOf([node("mouse1", "mouse")], []);
    session.evaluate(flatDocument(without), frameAt(1 / 60), { flattening: NO_FLATTENING, pointer: { x: 0, y: 0, buttons: 0 } });

    // lag1 comes back: fresh state, first sight is ON the new input, not the old 1.0.
    const returned = session.evaluate(flatDocument(withLag), frameAt(2 / 60), { flattening: NO_FLATTENING, pointer: { x: 0, y: 0, buttons: 0 } });
    expect(returned.byName.get("lag1")?.["x"]).toBe(0);
  });
});

describe("value nodes and the GPU plan (T273, §V179)", () => {
  it("a value chain compiles alongside a texture chain: no passes, no resources, no dead badges", async () => {
    const { compileGraph } = await import("../../compiler/compile.ts");
    const graph = graphOf(
      [
        node("gen", "solid"),
        node("sink", "output"),
        node("mouse1", "mouse"),
        node("lag1", "valueLag"),
      ],
      [
        ["gen", "out", "sink", "input"],
        ["mouse1", "out", "lag1", "in"],
      ],
    );
    const compiled = compileGraph({
      graph,
      settings: {
        outputResolution: { width: 64, height: 64 },
        workingFormat: "rgba16float",
        randomSeed: 1,
        previewLongEdge: 192,
        previewFps: 20,
        limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
      },
      registry,
      capabilities: {
        tier: "B",
        features: [],
        formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
        timestampQuery: false,
        limits: { maxTextureDimension2D: 8192 },
      },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    // Never in the GPU plan: no pass, no resource carries a value node's id...
    expect(compiled.passes.some((p) => "nodeId" in p && (p["nodeId"] === "mouse1" || p["nodeId"] === "lag1"))).toBe(false);
    // ...and never reported dead either (§V173): by-design non-residents.
    expect(compiled.pruned).toEqual([]);
  });
});

describe("channelIn (T654, §V615) — the external crossing", () => {
  // channelIn exists so a channel produced OUTSIDE the value graph (analyze's GPU
  // readback, via session extras) can enter it, get processed, and drive a parameter.
  // These gates pin the seam: extras.channels reaches valueEvaluate, the measured
  // number flows through downstream math, and every absence lands on `fallback` —
  // loudly steady, never NaN, never a stall.
  it("reads an external channel through extras.channels and feeds downstream math", () => {
    const graph = graphOf(
      [
        node("in1", "channelIn", { parameters: { channel: "meter1", fallback: 0.5 } }),
        node("math1", "valueMath", { parameters: { operation: "multiply", operand: 2 } }),
      ],
      [["in1", "out", "math1", "a"]],
    );
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0), {
      flattening: NO_FLATTENING,
      channels: (name) => (name === "meter1" ? 0.25 : undefined),
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.byName.get("in1")).toEqual({ value: 0.25 });
    expect(result.byName.get("math1")).toEqual({ value: 0.5 });
  });

  it("falls back — resolver absent, name unanswered, or name blank — and says so with a steady number", () => {
    const doc = (parameters: GraphNode["parameters"]) =>
      graphOf([node("in1", "channelIn", { parameters })], []);
    const session = createValueGraphSession(registry);

    // No extras.channels at all: a headless evaluate that wired nothing.
    expect(session.evaluate(flatDocument(doc({ channel: "meter1", fallback: 0.7 })), frameAt(0), { flattening: NO_FLATTENING }).byName.get("in1")).toEqual({ value: 0.7 });

    // A resolver that does not know the name.
    expect(
      session.evaluate(flatDocument(doc({ channel: "ghost", fallback: -1 })), frameAt(0), { flattening: NO_FLATTENING, channels: () => undefined }).byName.get("in1"),
    ).toEqual({ value: -1 });

    // A blank name never queries the resolver — an unconfigured node is fallback, not a lookup of "".
    let asked = 0;
    const result = session.evaluate(flatDocument(doc({ channel: "  ", fallback: 3 })), frameAt(0), {
      flattening: NO_FLATTENING,
      channels: () => {
        asked += 1;
        return 9;
      },
    });
    expect(result.byName.get("in1")).toEqual({ value: 3 });
    expect(asked).toBe(0);
  });

  it("reads EXTERNAL channels only — a sibling value node's channel is not in scope", () => {
    // The value graph's own channels travel by WIRE (§V349). channelIn naming a
    // sibling lfo answers fallback, not the lfo — otherwise it would be a second,
    // orderless way to plumb the same graph.
    const graph = graphOf(
      [
        node("lfo1", "lfo", { parameters: { shape: "sine", frequency: 1, amplitude: 1, offset: 0, phase: 0 } }),
        node("in1", "channelIn", { parameters: { channel: "lfo1", fallback: 42 } }),
      ],
      [],
    );
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0.25), { flattening: NO_FLATTENING, channels: () => undefined });
    expect(result.byName.get("in1")).toEqual({ value: 42 });
  });
});

/**
 * T814 — THE SMOOTHING FAMILY GROWS TWO KNOBS, AND BOTH HAVE TO BE FREE AT REST.
 *
 * The owner's complaint was that Filter had exactly one parameter. What went on is a
 * RELEASE RATIO (both twins, unitless, so it means one thing in seconds and in hertz) and a
 * MODE (Filter only — the high-pass is the low-pass's residual, and "Lag" is the wrong word
 * for a node that outputs one).
 *
 * Every assertion here is an EXACT value against the closed form rather than a range,
 * because the closed form is the thing that must not move (§V218): a range assertion
 * tolerates exactly the drift this block exists to catch. The identity claim is measured on
 * the picture separately — the ten shipped examples containing a Lag render byte-identically
 * before and after — and this is the arithmetic underneath it, where an exact answer exists.
 */
describe("T814 — asymmetric release and the high-pass tap", () => {
  const DT = 1 / 60;

  /** One smoothing stage fed by the pointer, so the input is ours to move frame by frame. */
  function chain(type: string, parameters: GraphNode["parameters"]): GraphDocument {
    return graphOf([node("src", "mouse"), node("stage", type, { parameters })], [["src", "out", "stage", "in"]]);
  }

  /** Runs `xs` through one stage, one frame each, and returns the stage's `x` channel. */
  function trajectory(
    graph: GraphDocument,
    xs: readonly number[],
    clock: readonly number[] = xs.map((_x, index) => index * DT),
  ): number[] {
    const session = createValueGraphSession(registry);
    return xs.map((x, index) => {
      const frame = frameAt(clock[index] ?? 0, DT);
      const bag = session.evaluate(flatDocument(graph), frame, { flattening: NO_FLATTENING, pointer: { x, y: 0, buttons: 0 } }).byName.get("stage");
      return bag?.["x"] ?? NaN;
    });
  }

  it("ships both knobs NEUTRAL, so an existing document meets the node it already had", () => {
    // The manifest half of the identity claim: flip either default and this reddens before
    // anyone has to notice a picture changed.
    expect(valueLagNode.parameters?.["releaseRatio"]).toMatchObject({ type: "number", default: 1 });
    expect(valueFilterNode.parameters?.["releaseRatio"]).toMatchObject({ type: "number", default: 1 });
    expect(valueFilterNode.parameters?.["mode"]).toMatchObject({ type: "enum", default: "lowpass" });
  });

  it("ratio 1 IS the one-pole this node always was — omitted and 1 agree, to the closed form", () => {
    const lag = 0.2;
    const k = 1 - Math.exp(-DT / lag);
    // Two frames rising, then a frame falling: at ratio 1 the fall uses the SAME coefficient,
    // which is precisely the behaviour every shipped document was tuned against.
    const rise1 = 0 + (1 - 0) * k;
    const rise2 = rise1 + (1 - rise1) * k;
    const fall = rise2 + (0 - rise2) * k;

    const omitted = trajectory(chain("valueLag", { lag }), [0, 1, 1, 0]);
    expect(omitted).toEqual([0, rise1, rise2, fall]);
    // Not "close to": the same doubles. `attack * 1 === attack`, so there is one coefficient.
    expect(trajectory(chain("valueLag", { lag, releaseRatio: 1 }), [0, 1, 1, 0])).toEqual(omitted);
  });

  it("ratio 4 leaves the RISE untouched and slows only the FALL — fast attack, slow release", () => {
    const lag = 0.2;
    const kRise = 1 - Math.exp(-DT / lag);
    const kFall = 1 - Math.exp(-DT / (lag * 4));
    const rise1 = 0 + (1 - 0) * kRise;
    const rise2 = rise1 + (1 - rise1) * kRise;

    const asymmetric = trajectory(chain("valueLag", { lag, releaseRatio: 4 }), [0, 1, 1, 0]);
    // The rise is bit-identical to the symmetric run: the ratio must not cost attack speed.
    expect(asymmetric.slice(0, 3)).toEqual(trajectory(chain("valueLag", { lag }), [0, 1, 1, 0]).slice(0, 3));
    expect(asymmetric[3]).toBe(rise2 + (0 - rise2) * kFall);
    // And the shape claim in words, so a sign error cannot pass the arithmetic above:
    // one frame of falling covers LESS ground than one frame of rising.
    expect(kFall).toBeLessThan(kRise);
    expect(asymmetric[3]).toBeGreaterThan(rise2 + (0 - rise2) * kRise);
  });

  it("a ratio below 1 mirrors it: snap down, ease up — the knob is not one-sided", () => {
    const lag = 0.2;
    const kFast = 1 - Math.exp(-DT / (lag * 0.25));
    const run = trajectory(chain("valueLag", { lag, releaseRatio: 0.25 }), [0, 1, 1, 0]);
    expect(run[3]).toBe((run[2] ?? NaN) + (0 - (run[2] ?? NaN)) * kFast);
    expect(run[3]).toBeLessThan(0.5);
  });

  it("stays DELTA-DRIVEN with the ratio on: a timeline lap cannot reach the held value (§V436)", () => {
    // §V453 makes this the author's decision, not a default, and the ratio is exactly the
    // shape that could smuggle a second clock in — "how long have I been falling" would be a
    // clock POSITION. It is not: direction is this frame's input against the held state.
    // So a clock that jumps BACKWARDS mid-run, with the frame STEP unchanged (T464), must
    // produce the same trajectory as a clock that never wrapped.
    const graph = chain("valueLag", { lag: 0.2, releaseRatio: 6 });
    const xs = [0, 1, 1, 0, 0, 1, 0];
    const straight = [0, 1, 2, 3, 4, 5, 6].map((index) => index * DT);
    const lapped = [0, 1, 2, 0, 1, 2, 0].map((index) => index * DT); // the loop, twice
    expect(trajectory(graph, xs, lapped)).toEqual(trajectory(graph, xs, straight));
  });

  it("mode lowpass is the Filter that shipped — omitted and named agree exactly", () => {
    const xs = [0, 1, 1, 1, 0, 0];
    const omitted = trajectory(chain("valueFilter", { cutoff: 3 }), xs);
    expect(trajectory(chain("valueFilter", { cutoff: 3, mode: "lowpass" }), xs)).toEqual(omitted);
    // Non-vacuous: the run has to actually MOVE, or every mode would "agree".
    expect(new Set(omitted).size).toBeGreaterThan(3);
  });

  it("high-pass IS the residual: low + high === input every frame, and steady reads zero", () => {
    // Why the mode was nearly free, stated as the thing that must stay true. If this ever
    // fails, the high-pass has grown a second pole and stopped being a tap on the first.
    const cutoff = 3;
    const k = 1 - Math.exp(-DT / (1 / (2 * Math.PI * cutoff)));
    const xs = [0, ...Array.from({ length: 16 }, () => 1), 0, 0];
    const low = trajectory(chain("valueFilter", { cutoff }), xs);
    const high = trajectory(chain("valueFilter", { cutoff, mode: "highpass" }), xs);

    // THE EXACT TRAJECTORY, iterated the way the node iterates it (§V218) — not a bound.
    let heldValue = 0;
    const expectedLow = xs.map((x, index) => {
      heldValue = index === 0 ? x : heldValue + (x - heldValue) * k;
      return heldValue;
    });
    expect(low).toEqual(expectedLow);
    expect(high).toEqual(expectedLow.map((value, index) => (xs[index] ?? NaN) - value));

    // It opens at 0 rather than at the signal's level: first sight holds the input, so the
    // residual is zero — a transient reading from the very first frame.
    expect(high[0]).toBe(0);
    // The transient: the frame the step lands is the largest reading in the run.
    expect(high[1]).toBe(Math.max(...high));
    expect(high[1]).toBeGreaterThan(0.7);
    // And it DECAYS, strictly, for as long as the input holds: what is steady is not a
    // transient. By frame 16 — a quarter of a second of an unchanging signal — it is gone.
    for (let index = 2; index <= 16; index += 1) {
      expect(high[index], `frame ${String(index)}`).toBeLessThan(high[index - 1] ?? NaN);
    }
    expect(high[16]).toBeLessThan(0.01);
    // A fall is a transient too, and it reads negative — direction survives the tap.
    expect(high[17]).toBeLessThan(-0.7);
  });

  it("T822 — a value boundary forwards its channel bag, so a number crosses the boundary", () => {
    // The whole reason the value boundary exists: a component that hears the track inside
    // must PUBLISH its channels to the parent, and a component can pass pictures and points
    // but not numbers without this node. The boundary is a passthrough, so the walk sees a
    // number arrive on `in` and leave on `out` UNCHANGED — and because it is a value node
    // (valueEvaluate), the walk does not break AT it the way it would at a bare wire.
    // src → In(value) → math(×3) → Out(value): the multiply on the far side of the input
    // boundary proves the number truly flowed through and was not merely re-sourced.
    const graph = graphOf(
      [
        node("src1", "constant", { parameters: { value: 0.5 } }),
        node("in1", "componentInValue"),
        node("math1", "valueMath", { parameters: { operation: "multiply", operand: 3 } }),
        node("out1", "componentOutValue"),
      ],
      [
        ["src1", "out", "in1", "in"],
        ["in1", "out", "math1", "a"],
        ["math1", "out", "out1", "in"],
      ],
    );
    const session = createValueGraphSession(registry);
    const result = session.evaluate(flatDocument(graph), frameAt(0), { flattening: NO_FLATTENING, pointer: { x: 0, y: 0, buttons: 0 } });

    expect(result.diagnostics).toEqual([]);
    // The input boundary hands the constant through untouched…
    expect(result.byName.get("in1")).toEqual({ value: 0.5 });
    // …the far side sees a real number to multiply…
    expect(result.byName.get("math1")).toEqual({ value: 1.5 });
    // …and the output boundary publishes it unchanged: the channel reached the parent.
    expect(result.byName.get("out1")).toEqual({ value: 1.5 });
  });
});

describe("T1179 — a node's stored constants are resolved once per node object, never past an edit", () => {
  const expression = (source: string): ParameterSlot => ({ mode: "expression", bindings: {
    static: { kind: "static", value: 0 }, expression: { kind: "expression", source },
  } });

  it("a constant edited between two frames reads its new value, and a moving key moves beside it", () => {
    const session = createValueGraphSession(registry);
    const at = (graph: GraphDocument, time: number) =>
      session.evaluate(flatDocument(graph), frameAt(time), { flattening: NO_FLATTENING, pointer: { x: 0, y: 0, buttons: 0 } });
    // `math1` holds one constant (`operation`) and one moving key (`operand`, read off the clock).
    const graphWith = (operation: string) =>
      graphOf(
        [
          node("src1", "constant", { parameters: { value: 2 } }),
          node("math1", "valueMath", { parameters: { operation, operand: expression("time * 10") } }),
        ],
        [["src1", "out", "math1", "a"]],
      );
    const first = graphWith("multiply");
    expect(at(first, 0.5).byName.get("math1")).toEqual({ value: 10 });
    // The same node object a frame later: the moving key moved, the constant held.
    expect(at(first, 1).byName.get("math1")).toEqual({ value: 20 });
    // An edit is another node object: the constant it stores now is the one read.
    expect(at(graphWith("add"), 1).byName.get("math1")).toEqual({ value: 12 });
  });
});

/**
 * T1832b — A MODEL NODE'S INFO PORT: the timing numbers its inference source publishes
 * under its name (`op('depth_cam').chan.fps`), handed on by a value wire, so a Null shows
 * and plots them — TouchDesigner's MediaPipe CHOP output. Through the real Depth
 * definition, because the port and its declared channels are the node's claim.
 */
describe("T1832b — Depth's Info port carries the model's measured channels on a wire", () => {
  const documentOf = (muted = false) => graphOf([
    node("depth", "depth", { label: "depth_cam", ...(muted ? { ui: { muted: true } } : {}) }),
    node("info", "valueNull", { label: "null_info" }),
  ], [["depth", "info", "info", "in"]]);
  /** What the inference source answers four seconds into a Depth Pro 2 run on a webcam. */
  const measured: Record<string, number> = {
    "depth_cam:ready": 1, "depth_cam:fps": 4, "depth_cam:realtimeFactor": 4 / 60,
    "depth_cam:delaySeconds": 0.5, "depth_cam:lagFrames": 30,
  };
  const evaluate = (document: GraphDocument, channels?: (name: string) => number | undefined) =>
    createValueGraphSession(registry).evaluate(flatDocument(document), frameAt(4), {
      flattening: NO_FLATTENING, ...(channels === undefined ? {} : { channels }),
    });

  it("hands a Null the numbers an expression reads under the node's name, and only the ones the source answers", () => {
    const result = evaluate(documentOf(), (name) => measured[name]);
    // cacheFrames is declared and unanswered (the desktop app's path publishes none): left out, not 0.
    expect(result.byName.get("null_info")).toEqual({ ready: 1, fps: 4, realtimeFactor: 4 / 60, delaySeconds: 0.5, lagFrames: 30 });
    // Depth itself is no member: no bag of its own, so `op('depth_cam').chan.fps` still
    // reads the source, and nothing waits on it (a cycle would leave the Null silent).
    expect(result.byId.has("depth")).toBe(false);
    expect(result.diagnostics).toEqual([]);
  });

  it("is silent, never zeros, when the node is muted or nothing measures it", () => {
    expect(evaluate(documentOf(true), (name) => measured[name]).byName.has("null_info")).toBe(false);
    expect(evaluate(documentOf(), () => undefined).byName.has("null_info")).toBe(false);
    // No external source at all: the structural compile's zero-frame walk.
    expect(evaluate(documentOf()).byName.has("null_info")).toBe(false);
  });

  it("names a channel the source failed to measure, and still carries the rest", () => {
    const result = evaluate(documentOf(), (name) => {
      if (name === "depth_cam:cacheFrames") throw new Error("no rendered input provenance");
      return measured[name];
    });
    expect(result.byName.get("null_info")?.["fps"]).toBe(4);
    expect(result.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message])).toEqual([
      ["valueGraph.measured", '"depth_cam" could not measure cacheFrames: no rendered input provenance'],
    ]);
  });

  it("keeps the Depth tile a picture; the Null wired to Info is the plot", () => {
    expect(publishesValueChannels(registry.get("depth"))).toBe(false);
    expect(publishesValueChannels(registry.get("valueNull"))).toBe(true);
  });
});
