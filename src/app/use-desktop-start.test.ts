import { describe, expect, it } from "vitest";

import { createDomainBus } from "@domain/commands/index.ts";
import { alice, contextFor } from "@domain/commands/test-support.ts";
import { createSequentialIdFactory } from "@domain/graph/ids.ts";
import { createGraphStore } from "@domain/graph/store.ts";
import { parseMorphRecords } from "@domain/presets/morph.ts";
import { presetBankNode } from "@domain/presets/test-support.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import { presetsNode } from "@nodes/definitions/presets.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { testNodeDefinitions } from "@nodes/registry/test-nodes.ts";
import { desktopStartHost, recallStartPresets } from "./use-desktop-start.ts";

/**
 * T2026b — the recalls of an unattended start, through the real bus. A show box that comes
 * up on the wrong preset looks healthy to its manager, so what is asserted is the document
 * a frame is rendered from, and that a name the project does not hold stops the start with
 * a sentence a person can act on instead of leaving the saved state on screen.
 */

const registry = createNodeRegistry([...testNodeDefinitions, presetsNode]).view();

const blur: GraphNode = { id: "blur", type: "test.blur", label: "blur_soft", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { radius: 4 } };
const solid: GraphNode = { id: "solid", type: "test.solid", label: "solid_wash", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: { amount: 0.25 } };

function session() {
  const nodes = [
    blur,
    solid,
    presetBankNode("bankSource", "presets_source", "blur_soft", [
      { name: "Fixture", values: { blur_soft: { radius: 4 } } },
      // A morph on the preset: a start must still land on the value at once.
      { name: "Live", values: { blur_soft: { radius: 32 } }, morph: { seconds: 8, curve: "linear" } },
    ]),
    presetBankNode("bankMirror", "presets_mirror", "solid_wash", [
      { name: "Off", values: { solid_wash: { amount: 0.25 } } },
      { name: "On", values: { solid_wash: { amount: 1 } } },
    ]),
  ];
  const initialGraph: GraphDocument = { revision: 0, nodes: Object.fromEntries(nodes.map((each) => [each.id, each])), edges: {}, groups: {} };
  const store = createGraphStore({ ids: createSequentialIdFactory("t"), now: () => "2026-12-04T00:00:00.000Z", initialGraph });
  const { bus } = createDomainBus({ store, registry });
  // A frame clock, as the running app has: without one every recall is a cut anyway.
  bus.attachFrameClock(() => ({ epoch: "start", absTimeSeconds: 10, timeSeconds: 10, timelineRate: 1 }));
  const stored = (nodeId: string, key: string): unknown => store.view.getGraph().nodes[nodeId]?.parameters[key];
  return { bus, stored };
}

describe("recallStartPresets (T2026b)", () => {
  it("recalls each bank's preset by the bank's name, in order, as a cut", async () => {
    const { bus, stored } = session();
    const refused = await recallStartPresets(bus, contextFor(alice), [
      { bank: "presets_source", preset: "Live" },
      { bank: "presets_mirror", preset: "On" },
    ]);
    expect(refused).toBeNull();
    expect(stored("blur", "radius")).toBe(32);
    expect(stored("solid", "amount")).toBe(1);
    // The preset asks for an eight second fade; the start left no fade running.
    expect(parseMorphRecords(stored("bankSource", "morphs"))).toEqual([]);
  });

  it("names a preset the bank does not hold, and stops before the recalls after it", async () => {
    const { bus, stored } = session();
    const refused = await recallStartPresets(bus, contextFor(alice), [
      { bank: "presets_source", preset: "Lvie" },
      { bank: "presets_mirror", preset: "On" },
    ]);
    expect(refused).toContain("Lvie");
    expect(refused).toContain("presets_source");
    expect(stored("blur", "radius")).toBe(4);
    expect(stored("solid", "amount")).toBe(0.25);
  });

  it("names a bank the project does not hold, and lists the banks it does", async () => {
    const { bus } = session();
    expect(await recallStartPresets(bus, contextFor(alice), [{ bank: "presets_sauce", preset: "Live" }])).toBe(
      'The bank "presets_sauce" does not exist in this project. Its banks: presets_source, presets_mirror.',
    );
  });

  it("refuses a node that is not a bank instead of reporting a recall", async () => {
    const { bus } = session();
    expect(await recallStartPresets(bus, contextFor(alice), [{ bank: "blur_soft", preset: "Live" }])).toContain("blur_soft");
  });
});

describe("desktopStartHost (T2026b)", () => {
  it("is absent in a browser tab and present only with the preload's three calls", () => {
    expect(desktopStartHost({})).toBeNull();
    expect(desktopStartHost({ loomDesktop: {} })).toBeNull();
    expect(desktopStartHost({ loomDesktop: { start: { take: () => Promise.resolve(null) } } })).toBeNull();
    const start = { take: () => Promise.resolve(null), showing: () => Promise.resolve(), failed: () => Promise.resolve() };
    expect(desktopStartHost({ loomDesktop: { start } })).toBe(start);
  });
});
