import { describe, expect, it } from "vitest";

import { alice, contextFor, patch } from "../domain/commands/test-support.ts";
import { buildMorphHolds, mergeStructureStates, withoutHold } from "../domain/presets/morph-holds.ts";
import { parseMorphRecords } from "../domain/presets/morph.ts";
import { presetBankNode, presetSession } from "../domain/presets/test-support.ts";
import { DOCUMENT_STRUCTURE, type TimelineStructureState } from "../domain/presets/timeline-cues.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { compileGraph } from "./compile.ts";
import { timelineStructureRequest } from "./timeline-structure.ts";
import { testCapabilities, testSettings } from "./test-support.ts";

/**
 * T1885b — A LOOK THAT FADES OUT IS SEEN FADING.
 *
 * The owner's fire `off`: a preset that fades the look's amount to nothing and switches its
 * Layer off. The Layer left the plan on the first frame of the fade, so the fade was a cut.
 * Every assertion below is on the plan that compiles at a moment of the fade, through the
 * real recall and the real compiler: what renders is the only thing a person sees.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

const node = (id: string, type: string, parameters: Record<string, unknown>): GraphNode =>
  ({ id, type, label: id, definitionVersion: 1, position: { x: 0, y: 0 }, parameters }) as GraphNode;

const FADE = { seconds: 2, curve: "linear" } as const;

/** blue → layer_fire(below), whose picture is red through level_fade. A bank fades the level and switches the Layer. */
const stage = (): GraphDocument => ({
  revision: 1,
  nodes: {
    blue: node("blue", "solid", { color: [0, 0, 1, 1] }),
    red: node("red", "solid", { color: [1, 0, 0, 1] }),
    level_fade: node("level_fade", "level", { brightness: 1 }),
    layer_fire: node("layer_fire", "layer", { picture: "level_fade", opacity: 1, blend: "replace" }),
    out: node("out", "output", {}),
    presets_fire: presetBankNode("presets_fire", "presets_fire", "level_fade.brightness, layer_fire.@on", [
      { name: "flames", values: { level_fade: { brightness: 1 } }, on: { layer_fire: true } },
      { name: "off", values: { level_fade: { brightness: 0 } }, on: { layer_fire: false } },
    ]),
  },
  edges: {
    e0: { id: "e0", source: { nodeId: "blue", portId: "out" }, target: { nodeId: "layer_fire", portId: "below" } },
    e1: { id: "e1", source: { nodeId: "red", portId: "out" }, target: { nodeId: "level_fade", portId: "input" } },
    e2: { id: "e2", source: { nodeId: "layer_fire", portId: "out" }, target: { nodeId: "out", portId: "input" } },
  },
  groups: {},
});

/** The node each pass of the plan belongs to, as the plan that compiles under `state` has them. */
const rendered = (graph: GraphDocument, state: TimelineStructureState): string[] => {
  const request = timelineStructureRequest({ graph, settings: testSettings(), registry, capabilities: testCapabilities(), sinks: [] }, state);
  return [...new Set(compileGraph(request).passes.map((pass) => pass.id.split("#")[0] as string))].sort();
};

const START = { epoch: "session-1", absTimeSeconds: 10 };

async function fadedOut(morph: { seconds: number; curve: "linear" } = FADE) {
  const session = presetSession(stage(), registry);
  const before = rendered(session.graph(), DOCUMENT_STRUCTURE);
  session.at(START);
  await session.recall("presets_fire", "off", morph);
  return { session, before };
}

describe("T1885b — a node a fading recall switched off renders until the fade ends", () => {
  it("the document holds the end state at once, and the record names what it switched off", async () => {
    const { session } = await fadedOut();
    expect(session.graph().nodes["layer_fire"]?.ui?.bypassed).toBe(true);
    const records = parseMorphRecords(session.graph().nodes["presets_fire"]?.parameters["morphs"]);
    expect(records.map((record) => record.off)).toEqual([["layer_fire"]]);
  });

  it("mid-fade the plan is the one from before the recall; when the fade ends the look is gone", async () => {
    const { session, before } = await fadedOut();
    const holds = buildMorphHolds(session.graph());
    expect(holds).not.toBeNull();
    // The look's own passes were in the plan before the recall. Without them a fade shows nothing.
    expect(before).toContain("level_fade");

    const midFade = holds?.at({ epoch: START.epoch, absTimeSeconds: START.absTimeSeconds + 1 }) ?? DOCUMENT_STRUCTURE;
    expect(rendered(session.graph(), midFade)).toEqual(before);

    const ended = holds?.at({ epoch: START.epoch, absTimeSeconds: START.absTimeSeconds + FADE.seconds }) ?? DOCUMENT_STRUCTURE;
    expect(ended).toBe(DOCUMENT_STRUCTURE);
    expect(rendered(session.graph(), ended)).not.toContain("level_fade");
  });

  it("holds the same state object for the same moment of the fade, so a per-frame question recompiles nothing", async () => {
    const { session } = await fadedOut();
    const holds = buildMorphHolds(session.graph());
    const a = holds?.at({ epoch: START.epoch, absTimeSeconds: START.absTimeSeconds + 0.5 });
    const b = holds?.at({ epoch: START.epoch, absTimeSeconds: START.absTimeSeconds + 1.5 });
    expect(a?.key).not.toBe("");
    expect(b).toBe(a);
  });

  it("another run of the clock, or no clock, holds nothing: an export and a reopened file render the end state", async () => {
    const { session } = await fadedOut();
    const holds = buildMorphHolds(session.graph());
    expect(holds?.at({ epoch: "a-render", absTimeSeconds: START.absTimeSeconds + 1 })).toBe(DOCUMENT_STRUCTURE);
    expect(holds?.at(null)).toBe(DOCUMENT_STRUCTURE);
    expect(holds?.at({})).toBe(DOCUMENT_STRUCTURE);
  });

  it("a cut holds nothing: with no fade there is nothing to wait for", async () => {
    const { session } = await fadedOut({ seconds: 0, curve: "linear" });
    expect(session.graph().nodes["layer_fire"]?.ui?.bypassed).toBe(true);
    expect(buildMorphHolds(session.graph())).toBeNull();
  });

  it("a node switched back on mid-fade is the document's business again", async () => {
    const { session } = await fadedOut();
    const result = await session.bus.execute(
      "graph.applyPatch",
      patch(session.graph().revision, [{ op: "setNodeUi", nodeId: "layer_fire", ui: { bypassed: false } }]),
      contextFor(alice),
    );
    expect(result.status).toBe("applied");
    expect(buildMorphHolds(session.graph())).toBeNull();
  });

  it("no frame waits for a hold: the key a frame is held for carries the timeline's part only", () => {
    // Waiting froze the picture for a compile's length at every faded switch.
    expect(withoutHold("hold:layer_fire")).toBe("");
    expect(withoutHold("cue-3|hold:layer_fire,layer_room")).toBe("cue-3");
    // A timeline crossing is still exact.
    expect(withoutHold("cue-3")).toBe("cue-3");
    expect(withoutHold("")).toBe("");
  });

  it("the timeline's word on a node wins over a hold", () => {
    const hold: TimelineStructureState = { key: "hold:layer_fire", bypassed: new Map([["layer_fire", false]]), parameters: new Map() };
    const cue: TimelineStructureState = { key: "cue", bypassed: new Map([["layer_fire", true]]), parameters: new Map() };
    expect(mergeStructureStates(cue, hold).bypassed.get("layer_fire")).toBe(true);
    expect(mergeStructureStates(DOCUMENT_STRUCTURE, hold)).toBe(hold);
    expect(mergeStructureStates(cue, DOCUMENT_STRUCTURE)).toBe(cue);
  });
});
