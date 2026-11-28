import { describe, expect, it } from "vitest";

import type { GraphDocument } from "../types/graph.ts";
import { allNodeDefinitions } from "../../nodes/definitions/index.ts";
import { createNodeRegistry } from "../../nodes/registry/registry.ts";
import { dependsOnLiveCapture, isLiveCaptureSource } from "./live-capture.ts";
import { NODE_REPRODUCIBILITY } from "./reproducibility.ts";

/**
 * §T1871b part c: a picture handed to an agent may be a camera frame, and above thumb size
 * that takes a grant of its own. Whether a picture IS one is derived here, and the two
 * ways to get it wrong point in different directions: missing a capture source hands the
 * camera to an agent that was not given it; calling everything a capture makes the grant
 * mean nothing. So both directions are asserted, and where the walk cannot see it must say
 * yes.
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

function graph(
  nodes: Record<string, string>,
  edges: ReadonlyArray<readonly [string, string, string?]>,
  parameters: Record<string, Record<string, unknown>> = {},
): GraphDocument {
  return {
    revision: 1,
    nodes: Object.fromEntries(
      Object.entries(nodes).map(([id, type]) => [
        id,
        { id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters: parameters[id] ?? {} },
      ]),
    ),
    edges: Object.fromEntries(
      edges.map(([from, to, port], index) => [
        `e${index}`,
        { id: `e${index}`, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: port ?? "input" } },
      ]),
    ),
    groups: {},
  } as never;
}

describe("which nodes are live capture sources", () => {
  it("is every live device that has a picture to give, read off the catalogue's own ledger", () => {
    const sources = allNodeDefinitions.filter(isLiveCaptureSource).map((definition) => definition.type).sort();
    // Named, so a capture node added tomorrow shows up here as a decision someone reads.
    expect(sources).toEqual(["ndiIn", "screenIn", "spoutIn", "syphonIn", "webcam"]);
    for (const type of sources) expect(NODE_REPRODUCIBILITY[type]).toBe("external-live");
  });

  it("is not a live device without a picture, and not a file", () => {
    for (const type of ["audioIn", "mouse", "midiIn"]) {
      expect(NODE_REPRODUCIBILITY[type], type).toBe("external-live");
      expect(isLiveCaptureSource(registry.get(type)), type).toBe(false);
    }
    // A movie is part of the document: its frames are not somebody's room.
    expect(isLiveCaptureSource(registry.get("movieFileIn"))).toBe(false);
    expect(isLiveCaptureSource(undefined)).toBe(false);
  });
});

describe("does this output depend on a live capture", () => {
  const camera = graph(
    { webcam_me: "webcam", blur_soft: "blur", noise_field: "noise", level_field: "level", output_out: "output" },
    [
      ["webcam_me", "blur_soft"],
      ["blur_soft", "output_out"],
      ["noise_field", "level_field"],
    ],
  );

  it("says yes for the camera, and for everything downstream of it", () => {
    expect(dependsOnLiveCapture(camera, registry, "webcam_me")).toBe(true);
    expect(dependsOnLiveCapture(camera, registry, "blur_soft")).toBe(true);
    expect(dependsOnLiveCapture(camera, registry, "output_out")).toBe(true);
  });

  it("says no for a branch the camera does not feed, in the same document", () => {
    expect(dependsOnLiveCapture(camera, registry, "noise_field")).toBe(false);
    expect(dependsOnLiveCapture(camera, registry, "level_field")).toBe(false);
  });

  it("says no anywhere in a document that has no capture source", () => {
    const plain = graph({ noise_field: "noise", feedback_trail: "feedback", output_out: "output" }, [
      ["noise_field", "feedback_trail"],
      ["feedback_trail", "output_out"],
    ]);
    expect(dependsOnLiveCapture(plain, registry, "output_out")).toBe(false);
    expect(dependsOnLiveCapture(plain, registry, "not_in_the_graph")).toBe(false);
  });

  it("says yes where it cannot see: a node that takes its input by name, a component instance, a node the graph does not hold", () => {
    // A feedback reads its source by NAME: no edge leads to the camera, and it may be it.
    const byName = graph(
      { webcam_me: "webcam", feedback_trail: "feedback", output_out: "output" },
      [["feedback_trail", "output_out"]],
      { feedback_trail: { source: "webcam_me" } },
    );
    expect(dependsOnLiveCapture(byName, registry, "output_out")).toBe(true);

    // An instance in a graph that was not flattened: what it holds is not in view.
    const instance = graph({ rig1: "component:rig", blur_soft: "blur" }, [["rig1", "blur_soft"]]);
    expect(dependsOnLiveCapture(instance, registry, "blur_soft")).toBe(true);

    // A dissolved instance's id, asked of the flattened graph that no longer holds it.
    expect(dependsOnLiveCapture(camera, registry, "rig1")).toBe(true);
  });
});
