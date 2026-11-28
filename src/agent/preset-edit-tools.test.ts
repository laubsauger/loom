import { describe, expect, it } from "vitest";

import { createDomainBus } from "@domain/commands/index.ts";
import { createSequentialIdFactory } from "@domain/graph/ids.ts";
import { createGraphStore, type GraphStore } from "@domain/graph/store.ts";
import { parsePresetBank, type Preset } from "@domain/presets/bank.ts";
import { parseCueList, serializeCueList } from "@domain/presets/cue-list.ts";
import type { PresetEditOutput, PresetSetTargetsOutput } from "@domain/presets/edit-commands.ts";
import { presetBankNode } from "@domain/presets/test-support.ts";
import type { Actor } from "@domain/types/commands.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { StoredParameter } from "@domain/types/parameters.ts";
import { cueListNode } from "@nodes/definitions/cue-list.ts";
import { presetsNode } from "@nodes/definitions/presets.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { testNodeDefinitions } from "@nodes/registry/test-nodes.ts";

import { createAgentToolSurface, type AgentToolSurface } from "./surface.ts";
import type { PresetListing } from "./tools/presets.ts";
import type { ToolResult } from "./types.ts";

/**
 * T1868b — A BANK EDITED BY ITS PARTS, through the agent's tools and the real bus.
 *
 * Why these exist: the only way to change one value in one preset was to send the whole
 * bank back through `set_parameters`. So every test reads what a consumer reads after the
 * edit — the bank the document now stores, what a recall of it writes, what one undo
 * leaves — and that the rest of the bank is byte for byte what it was.
 *
 * THE STAGE
 *
 *   blur1 (radius 4)   solid1 (amount 0.25)
 *   looks   targets blur1.radius     a: radius 10 · b: radius 20 (own morph 3 s) · c: radius 30
 *   fx      targets solid1           shot: recalls looks/b
 *   set     cue 1 looks/a · cue 2 looks/b
 */

const AGENT: Actor = { kind: "agent", id: "claude", label: "Claude" };
const registry = createNodeRegistry([...testNodeDefinitions, presetsNode, cueListNode]).view();

function node(id: NodeId, type: string, label: string, parameters: Record<string, StoredParameter> = {}): GraphNode {
  return { id, type, label, definitionVersion: 1, position: { x: 0, y: 0 }, parameters };
}

const LOOKS: readonly Preset[] = [
  { name: "a", values: { blur1: { radius: 10 } } },
  { name: "b", values: { blur1: { radius: 20 } }, morph: { seconds: 3, curve: "smooth" } },
  { name: "c", values: { blur1: { radius: 30 } }, on: { solid1: false } },
];
const FX: readonly Preset[] = [{ name: "shot", values: { solid1: { amount: 0.9 } }, recalls: [{ bank: "looks", preset: "b" }] }];

function session(): { store: GraphStore; surface: AgentToolSurface } {
  const nodes = [
    node("blur", "test.blur", "blur1", { radius: 4 }),
    node("solid", "test.solid", "solid1", { amount: 0.25 }),
    presetBankNode("looks", "looks", "blur1.radius", LOOKS, { select: "b" }),
    presetBankNode("fx", "fx", "solid1", FX),
    node("list", "cueList", "set", {
      cues: serializeCueList({ version: 1, cues: [{ name: "1", bank: "looks", preset: "a" }, { name: "2", bank: "looks", preset: "b" }] }),
    }),
  ];
  const initialGraph: GraphDocument = { revision: 0, nodes: Object.fromEntries(nodes.map((each) => [each.id, each])), edges: {}, groups: {} };
  const store = createGraphStore({ ids: createSequentialIdFactory("t"), now: () => "2026-11-28T00:00:00.000Z", initialGraph });
  const { bus } = createDomainBus({ store, registry });
  return { store, surface: createAgentToolSurface({ bus, actor: AGENT, projectId: "p" }) };
}

const parameter = (store: GraphStore, nodeId: NodeId, key: string): StoredParameter | undefined =>
  store.view.getGraph().nodes[nodeId]?.parameters[key];

function bankOf(store: GraphStore, nodeId: NodeId): readonly Preset[] {
  const parsed = parsePresetBank(parameter(store, nodeId, "presets"));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.bank.presets;
}

const said = (outcome: ToolResult): string => outcome.diagnostics.map((each) => `${each.code}: ${each.message}`).join("; ");
const undoDepth = (store: GraphStore): number => store.view.getHistory(AGENT).undo.length;

describe("update_preset merges into one preset (T1868b)", () => {
  it("changes the named value, adds a new one, and leaves every other preset as it was", async () => {
    const { store, surface } = session();
    const before = String(parameter(store, "looks", "presets"));
    const outcome = await surface.callTool("update_preset", {
      nodeId: "looks",
      name: "a",
      values: { "blur1.radius": 12, "solid1.amount": { mode: "expression", bindings: { expression: { kind: "expression", source: "time * 0.1" } } } },
    });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(outcome.data as PresetEditOutput).toEqual({ ok: true, preset: "a", presets: ["a", "b", "c"], keyCount: 2 });

    const [a, b, c] = bankOf(store, "looks");
    expect(a?.values).toEqual({
      blur1: { radius: 12 },
      solid1: { amount: { mode: "expression", bindings: { expression: { kind: "expression", source: "time * 0.1" } } } },
    });
    expect([b, c]).toEqual([LOOKS[1], LOOKS[2]]);

    // What a consumer sees: recalling it writes the edited value.
    expect((await surface.callTool("recall_preset", { nodeId: "looks", name: "a" })).status).toBe("ok");
    expect(parameter(store, "blur", "radius")).toBe(12);

    // The recall, then the update: each its own step, and undoing the update restores the bank exactly.
    await surface.callTool("undo", {});
    await surface.callTool("undo", {});
    expect(parameter(store, "looks", "presets")).toBe(before);
  });

  it("sets and clears a preset's own morph and its on/off rows without touching its values", async () => {
    const { store, surface } = session();
    const set = await surface.callTool("update_preset", { nodeId: "looks", name: "a", morph: { seconds: 1.5, curve: "linear" }, on: { solid1: true } });
    expect(set.status, said(set)).toBe("ok");
    expect(bankOf(store, "looks")[0]).toEqual({ name: "a", values: { blur1: { radius: 10 } }, on: { solid1: true }, morph: { seconds: 1.5, curve: "linear" } });

    // The list reports the morph a plain recall of it now uses.
    const listed = (await surface.callTool("list_presets", { nodeId: "looks" })).data as PresetListing;
    expect(listed.banks[0]?.presets.map((preset) => [preset.name, preset.keyCount, preset.morph.seconds])).toEqual([
      ["a", 1, 1.5],
      ["b", 1, 3],
      ["c", 1, 0],
    ]);

    const cleared = await surface.callTool("update_preset", { nodeId: "looks", name: "b", morph: null });
    expect(cleared.status, said(cleared)).toBe("ok");
    expect(bankOf(store, "looks")[1]).toEqual({ name: "b", values: { blur1: { radius: 20 } } });
    const off = await surface.callTool("update_preset", { nodeId: "looks", name: "c", on: { solid1: null } });
    expect(off.status, said(off)).toBe("ok");
    expect(bankOf(store, "looks")[2]).toEqual({ name: "c", values: { blur1: { radius: 30 } } });
  });

  it("refuses an unknown preset, a value not written node.key, and a call that changes nothing", async () => {
    const { store, surface } = session();
    const before = String(parameter(store, "looks", "presets"));
    const depth = undoDepth(store);

    const unknown = await surface.callTool("update_preset", { nodeId: "looks", name: "zz", values: { "blur1.radius": 1 } });
    expect(unknown.status).toBe("rejected");
    expect(unknown.diagnostics[0]?.code).toBe("preset.edit.unknown");
    expect((unknown.data as PresetEditOutput).presets).toEqual(["a", "b", "c"]);

    const bare = await surface.callTool("update_preset", { nodeId: "looks", name: "a", values: { radius: 1 } });
    expect(bare.diagnostics[0]?.code).toBe("preset.edit.valueKey");
    const nothing = await surface.callTool("update_preset", { nodeId: "looks", name: "a" });
    expect(nothing.diagnostics[0]?.code).toBe("preset.edit.nothing");
    const notBank = await surface.callTool("update_preset", { nodeId: "blur", name: "a", values: { "blur1.radius": 1 } });
    expect(notBank.status).toBe("rejected");

    expect(parameter(store, "looks", "presets")).toBe(before);
    expect(undoDepth(store)).toBe(depth);
  });

  it("a dry run validates and stores nothing", async () => {
    const { store, surface } = session();
    const before = String(parameter(store, "looks", "presets"));
    const outcome = await surface.callTool("update_preset", { nodeId: "looks", name: "a", values: { "blur1.radius": 99 }, dryRun: true });
    expect(outcome.status, said(outcome)).toBe("validated");
    expect(parameter(store, "looks", "presets")).toBe(before);
  });
});

describe("rename_preset keeps what names the preset pointing at it (T1868b)", () => {
  it("renames it, and the cue, the shot and the bank's Select follow in the same undo step", async () => {
    const { store, surface } = session();
    const depth = undoDepth(store);
    const outcome = await surface.callTool("rename_preset", { nodeId: "looks", name: "b", to: "wide" });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(outcome.data as PresetEditOutput).toEqual({ ok: true, preset: "wide", presets: ["a", "wide", "c"], keyCount: 1, rewritten: ["fx", "set"] });
    expect(undoDepth(store)).toBe(depth + 1);

    expect(bankOf(store, "looks")[1]).toEqual({ ...LOOKS[1], name: "wide" });
    expect(parameter(store, "looks", "select")).toBe("wide");
    expect(bankOf(store, "fx")[0]?.recalls).toEqual([{ bank: "looks", preset: "wide" }]);
    const cues = parseCueList(parameter(store, "list", "cues"));
    expect(cues.ok && cues.list.cues.map((cue) => cue.preset)).toEqual(["a", "wide"]);

    // The consumer's proof that nothing was left behind: the cue that named it still fires.
    await surface.callTool("set_cue_standby", { nodeId: "list", cue: "2" });
    const go = await surface.callTool("cue_go", { nodeId: "list" });
    expect(go.status, said(go)).toBe("ok");
    expect(parameter(store, "blur", "radius")).toBe(20);

    await surface.callTool("undo", {});
    await surface.callTool("undo", {});
    await surface.callTool("undo", {});
    expect(bankOf(store, "looks")).toEqual(LOOKS);
    expect(bankOf(store, "fx")).toEqual(FX);
    expect(parameter(store, "looks", "select")).toBe("b");
  });

  it("refuses a name the bank holds, a name that is not an identifier, and an unknown preset", async () => {
    const { store, surface } = session();
    const taken = await surface.callTool("rename_preset", { nodeId: "looks", name: "a", to: "c" });
    expect(taken.diagnostics[0]?.code).toBe("preset.edit.nameTaken");
    const spelled = await surface.callTool("rename_preset", { nodeId: "looks", name: "a", to: "2 wide" });
    expect(spelled.diagnostics[0]?.code).toBe("preset.edit.name");
    const unknown = await surface.callTool("rename_preset", { nodeId: "looks", name: "zz", to: "y" });
    expect(unknown.diagnostics[0]?.code).toBe("preset.edit.unknown");
    expect(bankOf(store, "looks")).toEqual(LOOKS);
  });
});

describe("reorder_presets and copy_preset (T1868b)", () => {
  it("stores the stated order, with each preset whole, and one undo puts it back", async () => {
    const { store, surface } = session();
    const outcome = await surface.callTool("reorder_presets", { nodeId: "looks", names: ["c", "a", "b"] });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect((outcome.data as PresetEditOutput).presets).toEqual(["c", "a", "b"]);
    expect(bankOf(store, "looks")).toEqual([LOOKS[2], LOOKS[0], LOOKS[1]]);
    const listed = (await surface.callTool("list_presets", { nodeId: "looks" })).data as PresetListing;
    expect(listed.banks[0]?.presets.map((preset) => preset.name)).toEqual(["c", "a", "b"]);
    await surface.callTool("undo", {});
    expect(bankOf(store, "looks")).toEqual(LOOKS);
  });

  it("refuses an order that leaves one out, repeats one or names a stranger, saying which", async () => {
    const { store, surface } = session();
    const short = await surface.callTool("reorder_presets", { nodeId: "looks", names: ["c", "a"] });
    expect(short.diagnostics[0]?.code).toBe("preset.edit.order");
    expect(short.diagnostics[0]?.message).toContain("left out: b");
    const twice = await surface.callTool("reorder_presets", { nodeId: "looks", names: ["c", "a", "a", "b"] });
    expect(twice.diagnostics[0]?.message).toContain("named twice: a");
    const stranger = await surface.callTool("reorder_presets", { nodeId: "looks", names: ["c", "a", "b", "zz"] });
    expect(stranger.diagnostics[0]?.message).toContain("not in the bank: zz");
    expect(bankOf(store, "looks")).toEqual(LOOKS);
  });

  it("copies a preset whole under the new name, right after the original", async () => {
    const { store, surface } = session();
    const outcome = await surface.callTool("copy_preset", { nodeId: "looks", from: "b", to: "b_slow" });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(outcome.data as PresetEditOutput).toEqual({ ok: true, preset: "b_slow", presets: ["a", "b", "b_slow", "c"], keyCount: 1 });
    expect(bankOf(store, "looks")).toEqual([LOOKS[0], LOOKS[1], { ...LOOKS[1], name: "b_slow" }, LOOKS[2]]);
    // The copy is its own preset: recalling it writes the original's value.
    await surface.callTool("recall_preset", { nodeId: "looks", name: "b_slow", morph: { seconds: 0, curve: "linear" } });
    expect(parameter(store, "blur", "radius")).toBe(20);

    const taken = await surface.callTool("copy_preset", { nodeId: "looks", from: "a", to: "c" });
    expect(taken.diagnostics[0]?.code).toBe("preset.edit.nameTaken");
    const unknown = await surface.callTool("copy_preset", { nodeId: "looks", from: "zz", to: "y" });
    expect(unknown.diagnostics[0]?.code).toBe("preset.edit.unknown");
  });
});

describe("set_preset_targets keeps every preset in step with the targets (T1868b)", () => {
  it("an added target's CURRENT value goes into every preset that lacks it", async () => {
    const { store, surface } = session();
    const outcome = await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["solid1.amount"] });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(outcome.data as PresetSetTargetsOutput).toEqual({
      ok: true,
      targets: ["blur1.radius", "solid1.amount"],
      filled: ["solid1.amount"],
      dropped: [],
      presets: 3,
    });
    expect(parameter(store, "looks", "targets")).toBe("blur1.radius solid1.amount");
    // The live value is 0.25: every preset now holds it, beside what it held.
    expect(bankOf(store, "looks").map((preset) => preset.values)).toEqual([
      { blur1: { radius: 10 }, solid1: { amount: 0.25 } },
      { blur1: { radius: 20 }, solid1: { amount: 0.25 } },
      { blur1: { radius: 30 }, solid1: { amount: 0.25 } },
    ]);

    // WHY it matters: the parameter moves, a preset is recalled, and it comes back.
    await surface.callTool("set_parameters", { nodeId: "solid", parameters: { amount: 0.8 } });
    await surface.callTool("recall_preset", { nodeId: "looks", name: "a" });
    expect(parameter(store, "solid", "amount")).toBe(0.25);

    await surface.callTool("undo", {});
    await surface.callTool("undo", {});
    await surface.callTool("undo", {});
    expect(parameter(store, "looks", "targets")).toBe("blur1.radius");
    expect(bankOf(store, "looks")).toEqual(LOOKS);
  });

  it("a preset that already holds the added key keeps its own value", async () => {
    const { store, surface } = session();
    await surface.callTool("update_preset", { nodeId: "looks", name: "b", values: { "solid1.amount": 0.6 } });
    const outcome = await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["solid1.amount"] });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(bankOf(store, "looks").map((preset) => preset.values["solid1"]?.["amount"])).toEqual([0.25, 0.6, 0.25]);
  });

  it("a removed target is dropped from every preset, and from Targets", async () => {
    const { store, surface } = session();
    await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["solid1.amount"] });
    const outcome = await surface.callTool("set_preset_targets", { nodeId: "looks", remove: ["blur1.radius"] });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(outcome.data as PresetSetTargetsOutput).toEqual({ ok: true, targets: ["solid1.amount"], filled: [], dropped: ["blur1.radius"], presets: 3 });
    expect(parameter(store, "looks", "targets")).toBe("solid1.amount");
    expect(bankOf(store, "looks").map((preset) => preset.values)).toEqual([
      { solid1: { amount: 0.25 } },
      { solid1: { amount: 0.25 } },
      { solid1: { amount: 0.25 } },
    ]);
    // A recall no longer writes the removed target.
    await surface.callTool("set_parameters", { nodeId: "blur", parameters: { radius: 7 } });
    await surface.callTool("recall_preset", { nodeId: "looks", name: "a" });
    expect(parameter(store, "blur", "radius")).toBe(7);
  });

  it("removing a whole-node target keeps a key another target still names", async () => {
    const { store, surface } = session();
    // fx targets solid1 whole; name one of its keys too, then take the whole-node target away.
    await surface.callTool("set_preset_targets", { nodeId: "fx", add: ["solid1.amount"] });
    const held = Object.keys(bankOf(store, "fx")[0]?.values["solid1"] ?? {});
    expect(held).toContain("amount");
    const outcome = await surface.callTool("set_preset_targets", { nodeId: "fx", remove: ["solid1"] });
    expect(outcome.status, said(outcome)).toBe("ok");
    expect(bankOf(store, "fx")[0]?.values).toEqual({ solid1: { amount: 0.9 } });
    expect((outcome.data as PresetSetTargetsOutput).dropped).toEqual(held.filter((key) => key !== "amount").map((key) => `solid1.${key}`).sort());
  });

  it("refuses a target that is already one, one that is not, one that names nothing, and add with remove of the same", async () => {
    const { store, surface } = session();
    const before = String(parameter(store, "looks", "presets"));
    const held = await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["blur1.radius"] });
    expect(held.diagnostics[0]?.code).toBe("preset.targets.held");
    const absent = await surface.callTool("set_preset_targets", { nodeId: "looks", remove: ["solid1"] });
    expect(absent.diagnostics[0]?.code).toBe("preset.targets.unknown");
    expect((absent.data as PresetSetTargetsOutput).targets).toEqual(["blur1.radius"]);
    const ghost = await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["nobody.gain"] });
    expect(ghost.diagnostics[0]?.code).toBe("preset.targets.uncapturable");
    const both = await surface.callTool("set_preset_targets", { nodeId: "looks", add: ["solid1"], remove: ["solid1"] });
    expect(both.diagnostics[0]?.code).toBe("preset.targets.both");
    const nothing = await surface.callTool("set_preset_targets", { nodeId: "looks" });
    expect(nothing.diagnostics[0]?.code).toBe("preset.edit.nothing");
    expect(parameter(store, "looks", "presets")).toBe(before);
    expect(parameter(store, "looks", "targets")).toBe("blur1.radius");
  });
});

describe("list_presets is a listing, and values are asked for (T1868b)", () => {
  it("returns one named preset's stored values and no other's; refuses a name the bank lacks", async () => {
    const { surface } = session();
    const one = (await surface.callTool("list_presets", { nodeId: "looks", preset: "b" })).data as PresetListing;
    expect(one.banks[0]?.presets.map((preset) => preset.values)).toEqual([undefined, { blur1: { radius: 20 } }, undefined]);
    expect((await surface.callTool("list_presets", { nodeId: "looks", preset: "zz" })).diagnostics[0]?.code).toBe("preset.list.unknown");
    expect((await surface.callTool("list_presets", { preset: "b" })).diagnostics[0]?.code).toBe("preset.list.bankNeeded");
  });
});
