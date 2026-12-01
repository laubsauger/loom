import { describe, expect, it } from "vitest";
import { createHarness } from "@domain/commands/test-support.ts";
import { AUTHORABLE_PARAMETER_MODES, PARAMETER_MODES } from "@domain/parameters/slots.ts";
import type { ParameterMode } from "@domain/types/parameters.ts";
import { MODE_LABELS } from "@ui/controls/parameter-slot.ts";
import type { MenuEntry, MenuItem, MenuSchema } from "@domain/types/menus.ts";
import { hasMenuInputBuilder, menuInputBuilderCommands } from "./input.ts";
import { isMenuSeparator } from "@domain/types/menus.ts";
import { allNodeDefinitions } from "@nodes/definitions/index.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { isMenuGuardName } from "./guards.ts";
import { PLANNED_COMMANDS, TOGGLE_GUARD, addNodeSubmenu, menuSchemaFor } from "./schemas.ts";

/**
 * The menus themselves (T127, §V78).
 *
 * These are the anti-drift tests for the SCHEMA half of the track: a menu is data that
 * names bus commands, so what can rot is a label that hardcodes a key, a guard name
 * nobody implements, or a promise about a command that quietly changed hands.
 */

const { bus } = createHarness();
const registry = bus.registry;
// T1619b: "control" — a live control's menu — is held to every rule below like the others.
const SURFACES = ["canvas", "node", "port", "edge", "parameter", "control"] as const;

const schemas: MenuSchema[] = SURFACES.map((surface) => menuSchemaFor(surface, registry));

function items(entries: readonly MenuEntry[]): MenuItem[] {
  return entries.flatMap((entry): MenuItem[] => {
    if (isMenuSeparator(entry)) return [];
    return [entry, ...items(entry.submenu ?? [])];
  });
}

const everyItem = schemas.flatMap((schema) => items(schema.entries));

describe("every item names a command (§V78)", () => {
  it("names a non-empty command on every actionable item, at every depth", () => {
    expect(everyItem.length).toBeGreaterThan(10);
    // A submenu parent is allowed to name none — it has no action of its own.
    const actionable = everyItem.filter((item) => item.submenu === undefined);
    const commands = actionable.map((item) => item.command);
    expect(commands.filter((command) => typeof command !== "string" || command.length === 0)).toEqual([]);
  });

  it("never writes a key into a label — the keymap owns that text (§V55)", () => {
    // "⌘Z" in a label is a lie the moment someone rebinds the key.
    const keyish = /[⌘⇧⌥⌃]|\b(ctrl|cmd|alt|shift|meta)\b/i;
    expect(everyItem.filter((item) => keyish.test(item.label))).toEqual([]);
  });

  it("uses only guard names this module implements", () => {
    const guards = everyItem.flatMap((item) => (item.when === undefined ? [] : [item.when]));
    expect(guards.length).toBeGreaterThan(0);
    expect(guards.filter((when) => !isMenuGuardName(when.replace(/^!/, "")))).toEqual([]);
  });

  it("marks only destructive items as dangerous", () => {
    const dangerous = everyItem.filter((item) => item.danger === true).map((item) => item.label);
    expect(dangerous).toEqual(["Delete", "Delete"]);
  });
});

/**
 * Registered by the app when it wires the editor (`src/app/selection-commands.ts`),
 * not by the domain bus — selection is view state, so its owner registers it there.
 */
const APP_REGISTERED = [
  "graph.selectAll",
  // T145: registered by the mounted `NodeInfoHost` (`src/editor/inspect/command.ts`).
  // Popup visibility is not document state and produces no patch, so there is nothing
  // for `ctx.apply` to write and no reason for the domain bus to own it — but it IS
  // registered, so it is live rather than planned.
  "ui.showNodeInfo",
  // T132, found by T365's gate: `registerComponentCommands` puts this on the app's bus
  // (`app-runtime.ts`), but not on the bare domain harness this file constructs. It spent
  // that whole time in `PLANNED_COMMANDS` — a built command the menus called a promise —
  // because "is it live" asked here can only mean "is it on THIS bus".
  "component.publishParameter",
  // T1494b: the same registration, the same reason — the file rows' commands.
  "component.import",
  "component.export",
  // T415: registered by the mounted graph canvas (`src/editor/nodes/rename-session.ts`),
  // for the same reason as `ui.showNodeInfo` — WHICH node title is an input box is not
  // document state, so the domain bus does not own it. Live, not planned: the menu row
  // that names it opens a real editor.
  "ui.beginRename",
  // T709: registered by the mounted graph canvas (`src/editor/library/node-search-command.ts`),
  // for the same reason as `ui.beginRename` — whether a browser is OPEN, and at which
  // point, is view state and produces no patch, so the domain bus does not own it. The
  // node it creates is a separate `graph.applyPatch`, and that is the one that undoes.
  // Live, not planned: "Search nodes…", `tab` and the background double-click all open it.
  "ui.openNodeSearch",
  // T423: registered by the mounted canvas chrome — `graph.diveIn`/`graph.jumpUp` by
  // `registerComponentNavigationCommands` (`src/app/component-navigation.ts`) and
  // `ui.createComponent` by `ComponentBar` (`src/app/component-bar.tsx`). WHICH component
  // you are inside is view state like the viewport, so the domain bus does not own it
  // (§V16). Live, not planned: "Dive in" opens a real surface now, which is why it left
  // `PLANNED_COMMANDS`.
  "graph.diveIn",
  "graph.jumpUp",
  "ui.createComponent",
  // B68/T441: registered by the mounted graph canvas too — `registerReferenceLinesCommand`
  // returns the store the canvas subscribes to, and the command comes with it. Whether a
  // line is DRAWN is a property of a look at the graph, not of the graph, so the domain
  // bus does not own it. Live, not planned: this row is the FIRST door the command has
  // ever had (§V153, §V356).
  "ui.toggleReferenceLines",
  // T1010: registered by the mounted graph canvas too — `registerTimingOverlayCommand`
  // returns the store every node subscribes to, and the command comes with it. Whether a
  // debug readout is DRAWN is a property of a look at the graph, not of the graph, so the
  // domain bus does not own it. Live, not planned: the Debug ▸ Node timings row is its door.
  "ui.toggleTimingOverlay",
  // T1013: registered by the mounted graph canvas, same shape and same reason — whether a
  // wire is ANIMATED is a property of a look at the graph. The Debug ▸ Edge flow row is
  // its door, and off by default because a graph where every wire moves never settles.
  "ui.toggleEdgeFlow",
  // T430/§V354: registered by the mounted graph pane (`src/app/view-commands.ts`) — only
  // the canvas can move its own camera, and framing is view state that writes no patch.
  // Live, not planned: `F` and this row both fit the graph in the window.
  "view.frameAll",
  // T1257: registered by the mounted graph canvas (`src/editor/graph-canvas/minimap-command.ts`)
  // on its bus and its door buses — whether the overview map is on screen is a property
  // of a look at the graph, persisted per person. Live, not planned: this row and `o`.
  "view.toggleMinimap",
  // T1724b: registered beside it by the mounted graph canvas (`scroll-pan-command.ts`): what
  // a two-finger scroll does, persisted per person. Live, not planned: the canvas menu's row.
  "view.toggleScrollPan",
  // T1820b: registered beside them by the mounted graph canvas (`wire-style-command.ts`): how
  // the data wires are drawn, persisted per person. Live, not planned: View ▸ Wires ▸ rows.
  "view.setWireStyle",
  // T1919b: registered by the app shell (`usePerformMode` in `src/app/perform-mode.ts`,
  // from `app.tsx`): whether the editor draws its own pictures is a property of this
  // person's session, never of the graph. Live, not planned: View ▸ Perform, the top
  // bar's button and `mod+alt+o` are its doors.
  "perform.mode",
  // T1514b: registered by the composition root (`registerControlCommands` in
  // `app-runtime.ts`), like the component commands — the plans live with the controls
  // editor, not in the domain. Live, not planned: the parameter menu's three control rows.
  "control.fromParameter",
  "control.bindParameter",
  "control.unbindParameter",
];

describe("what the menus promise but nobody has built", () => {
  it("declares every menu command no track implements, so none is a silent dead item", () => {
    // The anti-drift check for the disabled half of the menus: a menu item naming a
    // command nobody registered and nobody PLANNED fails here.
    //
    // This is a subset check, not equality, since T365: `PLANNED_COMMANDS` is shared with
    // the default keymap, which names ten planned commands these menus do not. The
    // equality — nothing in the list that no menu and no binding names — moved to
    // `composition-seams.test.ts`, the one place that can see both tables at once.
    const named = new Set(
      everyItem.map((item) => item.command).filter((command): command is NonNullable<typeof command> => command !== undefined),
    );
    const missing = [...named]
      .filter((command) => !bus.hasCommand(command) && !APP_REGISTERED.includes(command))
      .sort();
    const declaredPlanned = new Set<string>(PLANNED_COMMANDS);
    expect(missing.filter((command) => !declaredPlanned.has(command))).toEqual([]);
    // Non-vacuity: the menus really do name unimplemented commands, so an empty `missing`
    // would mean the walk broke rather than that the menus got finished.
    // T463 displaced the planned "Set colour…" row (still keymap-reachable) and B84 built
    // the canvas menu's "Layout", so the menus promised four unbuilt commands rather than
    // six; T423 built "Dive in" and it is three; T709 built "Search nodes…" and it is two;
    // T1821b built the edge menu's "Reroute" (now "Add tie") and it is one.
    // The floor tracks that number down as rows get built — it is a non-vacuity guard, not
    // a quota, and the day it reaches zero this assertion should be DELETED along with the
    // disabled-item machinery, not weakened to `>= 0`.
    expect(missing.length).toBeGreaterThan(0);
  });

  it("every command it treats as live is really on a bus", () => {
    const planned = new Set<string>([...PLANNED_COMMANDS, ...APP_REGISTERED]);
    const live = [...new Set(everyItem.map((item) => item.command))]
      .filter((command): command is NonNullable<typeof command> => command !== undefined)
      .filter((command) => !planned.has(command));
    expect(live.filter((command) => !bus.hasCommand(command))).toEqual([]);
  });
});

describe("shape", () => {
  it.each(SURFACES)("%s stays a menu rather than a list", (surface) => {
    const schema = menuSchemaFor(surface, registry);
    const top = schema.entries.filter((entry) => !isMenuSeparator(entry));
    // A twenty-item menu is a failure of design; nesting goes in submenus. Eleven is the
    // node menu with TouchDesigner's Info action added (T145) — raised deliberately, and
    // only once. The next item that wants in should displace one or open a submenu.
    // T1514b: the parameter menu carries the owner's parameter-first mapping rows ("Control
    // from Panel", "Drive from ▸", "Unlink control") on top of its eleven, by his ruling —
    // raised by exactly those three, for that surface only.
    expect(top.length).toBeLessThanOrEqual(surface === "parameter" ? 14 : 11);
    expect(top.length).toBeGreaterThan(0);
  });

  it("answers with the schema for the surface it was asked about", () => {
    for (const surface of SURFACES) expect(menuSchemaFor(surface, registry).surface).toBe(surface);
  });

  it("gives the four node toggles a state guard, so each shows a checkmark", () => {
    const nodeItems = items(menuSchemaFor("node", registry).entries);
    const toggles = nodeItems.filter((item) => item.command !== undefined && TOGGLE_GUARD[item.command] !== undefined);
    // "Pin preview" is `node.togglePin` since T353: the preview SWITCH left the menu when
    // it stopped being a pin, because it has the `P` button and the `d` key and the item
    // cap below has no room for both.
    // T463 added "Graph background", displacing the planned "Set colour…" row per the
    // item cap's own instruction rather than raising the cap a second time.
    expect(toggles.map((item) => item.label)).toEqual(["Bypass", "Mute", "Pin preview", "Graph background"]);
  });
});

describe("the Mode submenu is the mode UNION (B45/T372, §V316)", () => {
  it("offers exactly the ParameterMode members, labelled from the one caption table", () => {
    const modeParent = items(menuSchemaFor("parameter", registry).entries).find(
      (item) => item.label === "Mode" && item.submenu !== undefined,
    );
    expect(modeParent).toBeDefined();
    const offered = (modeParent?.submenu ?? []).map((item) => (item.input as { mode: ParameterMode }).mode);
    // Structural equality with the union's runtime pin, not with a hand-written list:
    // `PARAMETER_MODES` derives from a `Record<ParameterMode, true>`, so a sixth binding
    // kind breaks THAT at compile time — and this test the moment the menu stops
    // following. The first version of this submenu enumerated four of five modes and
    // nothing noticed `map` was gone. The set is the AUTHORABLE one (§T897): the menu
    // offered the raw union for a while and so kept serving a retired mode, which is the
    // mirror of the original bug — deriving from the union, but the wrong union.
    expect(offered).toEqual([...AUTHORABLE_PARAMETER_MODES]);
    // §T897: `driven` is retired as an AUTHORING choice but stays in `ParameterMode`
    // forever so the load-time upgrade can parse documents that still hold it. Asserted
    // by name and separately, because the equality above would keep passing if the
    // authorable set itself silently regained it.
    expect(offered).not.toContain("driven");
    expect(PARAMETER_MODES).toContain("driven");
    for (const item of modeParent?.submenu ?? []) {
      expect(item.command).toBe("parameter.setMode");
      expect(item.label).toBe(MODE_LABELS[(item.input as { mode: ParameterMode }).mode]);
    }
  });
});

describe("add node here", () => {
  const submenu = addNodeSubmenu(registry);

  // T1262: the annotation row is an "Add node" leaf promoted to the top level — same
  // command, same static input, so the SAME builder places it at the click's graph point.
  // A row that went through a different door could land somewhere else.
  it("offers Add annotation as a top-level row shaped exactly like an Add node leaf", () => {
    const top = menuSchemaFor("canvas", registry).entries.flatMap((entry): MenuItem[] =>
      isMenuSeparator(entry) ? [] : [entry],
    );
    const row = top.find((item) => item.label === "Add annotation");
    expect(row).toEqual({ command: "graph.applyPatch", input: { type: "annotate" }, label: "Add annotation" });
    // The harness registry is the spike trio; the leaf lives in the shipped catalogue.
    const leaf = addNodeSubmenu(createNodeRegistry(allNodeDefinitions).view())
      .flatMap((entry) => entry.submenu ?? [])
      .find((item) => item.label === "Annotation");
    expect(leaf).toEqual({ command: "graph.applyPatch", input: { type: "annotate" }, label: "Annotation" });
    // Directly under "Add node": the two ways of adding something sit together.
    expect(top.findIndex((item) => item.label === "Add annotation")).toBe(top.findIndex((item) => item.label === "Add node") + 1);
  });

  it("groups every registered node type under its own category", () => {
    const categories = submenu.map((entry) => entry.label);
    expect(categories).toEqual([...new Set(registry.list().map((d) => d.category))].sort());

    const leaves = submenu.flatMap((entry) => entry.submenu ?? []);
    expect(leaves.length).toBe(registry.list().length);
  });

  it("carries the node type as static input, not a handler", () => {
    const leaves = submenu.flatMap((entry) => entry.submenu ?? []);
    for (const leaf of leaves) {
      expect(leaf.command).toBe("graph.applyPatch");
      expect((leaf.input as { type: string }).type).toBeTypeOf("string");
    }
  });
});

/**
 * B87's standing gate: a registered, guarded, labelled command can still dispatch
 * NOTHING — if the input-builder table lacks it, the menu sends the item's static
 * input (empty for a toggle) and the command rejects "no target" while every suite
 * stays green. The pair below is the checkable form of the enumerate-the-right-set
 * rule: TOGGLE_GUARD's domain ⊆ the builder table ⊆ registered-or-planned commands.
 */
describe("every guarded toggle can actually dispatch (B87)", () => {
  it("each TOGGLE_GUARD command has a menu input builder", () => {
    for (const command of Object.keys(TOGGLE_GUARD)) {
      expect(hasMenuInputBuilder(command), `${command} has no input builder — it will dispatch empty input`).toBe(true);
    }
  });

  it("each TOGGLE_GUARD command is registered on the bus", () => {
    for (const command of Object.keys(TOGGLE_GUARD)) {
      expect(bus.hasCommand(command), `${command} is guarded but nothing registers it`).toBe(true);
    }
  });

  // T486 closes the chain's middle link: a BUILDER for a command nothing registers or
  // plans is a menu row that resolves perfect input for a dispatch that cannot land —
  // B87's failure one enumeration to the left.
  it("each input-builder command is registered, app-registered, or named as planned", () => {
    for (const command of menuInputBuilderCommands()) {
      expect(
        bus.hasCommand(command) ||
          APP_REGISTERED.includes(command) ||
          (PLANNED_COMMANDS as readonly string[]).includes(command),
        `${command} has an input builder but is neither registered nor planned`,
      ).toBe(true);
    }
  });
});

/**
 * §B87's hole, closed (T720).
 *
 * `input.ts` has carried the diagnosis since B87: "a command whose input must carry a
 * TARGET but has no builder dispatches its static input — empty — and rejects with 'no
 * target' while every unit suite stays green." The gate that came out of it checks the
 * TOGGLES the menus guard. `ui.showNodeInfo` is not a toggle, so the "Info" row walked
 * straight through and shipped dead — for as long as T145 has existed.
 *
 * A row on a node, port, edge or parameter menu is BY CONSTRUCTION about the thing under
 * the cursor: that is what those surfaces mean. So the rule is the surface's own
 * definition rather than a hand-list of commands to remember — the shape §T675 asks for.
 *
 * The exemption list is deliberately tiny and each entry has to say why it needs nothing
 * from the target. An exemption is a claim, and a wrong one shows up here as a row that
 * cannot be exempted rather than as a silent dispatch of `{}`.
 */
const TARGET_BEARING = ["node", "port", "edge", "parameter", "control"] as const;

/**
 * Commands that legitimately want NOTHING from the thing under the cursor, even though
 * they are offered on a surface that has one.
 */
const TARGET_INDEPENDENT: ReadonlySet<string> = new Set<string>([
  // Pastes at the cursor from the clipboard; the clicked node is irrelevant to it.
  "graph.paste",
]);

describe("a row that needs its target has a builder to carry it (§B87, T720)", () => {
  it("every actionable row on a target-bearing surface resolves target input", () => {
    const offenders = TARGET_BEARING.flatMap((surface) =>
      items(menuSchemaFor(surface, registry).entries)
        .filter((item) => item.submenu === undefined)
        .filter((item) => typeof item.command === "string")
        .filter((item) => !TARGET_INDEPENDENT.has(item.command as string))
        .filter((item) => !hasMenuInputBuilder(item.command as string))
        .map((item) => `${surface}: ${item.label} → ${item.command as string}`),
    );

    // The list is the failure message: a new row lands here by name, before a user finds
    // it by clicking it and getting nothing.
    expect(offenders).toEqual([]);
  });

  it("has not been switched off by exempting the whole menu", () => {
    // A guard whose exemption list grows to cover everything is a guard that has been
    // deleted slowly (§V516's family). The exemptions must stay a rounding error against
    // the rows actually checked.
    const checked = TARGET_BEARING.flatMap((surface) =>
      items(menuSchemaFor(surface, registry).entries).filter(
        (item) => item.submenu === undefined && typeof item.command === "string",
      ),
    );
    expect(checked.length).toBeGreaterThan(15);
    expect(TARGET_INDEPENDENT.size).toBeLessThan(checked.length / 5);
  });
});

/**
 * T1619b — a live control's menu. Short on purpose (it is opened mid-show), and every row is
 * one of the control default commands; which Panel the second pair means is the document's.
 */
describe("the control menu (T1619b)", () => {
  const graph = {
    revision: 1,
    groups: {},
    nodes: {
      heat: { id: "heat", type: "slider", definitionVersion: 2, position: { x: 0, y: 0 }, label: "slider_heat", parameters: { value: 1, defaultValue: 1 } },
      desk: { id: "desk", type: "panel", definitionVersion: 1, position: { x: 0, y: 0 }, label: "panel_desk", parameters: { title: "Robot" } },
    },
    edges: { e: { id: "e", source: { nodeId: "heat", portId: "out" }, target: { nodeId: "desk", portId: "controls" }, order: 0 } },
  };
  const context = { graph, revision: 1, selection: [], registry };
  const rows = (schema: MenuSchema) => items(schema.entries).map((item) => [item.label, item.command, item.input]);

  it("on a Panel: Reset, Set as default, and the two rows for THAT Panel, named by its title", () => {
    expect(rows(menuSchemaFor("control", registry, context, { surface: "control", nodeId: "heat", panelId: "desk" }))).toEqual([
      ["Reset", "control.reset", { scope: "control" }],
      ["Set as default", "control.setDefault", { scope: "control" }],
      ["Reset all on Robot", "control.reset", { scope: "panel" }],
      ["Set all as default on Robot", "control.setDefault", { scope: "panel" }],
    ]);
    // Clicked on its own node, it is on exactly one Panel: the same four.
    expect(rows(menuSchemaFor("control", registry, context, { surface: "control", nodeId: "heat" })).map(([label]) => label)).toEqual([
      "Reset",
      "Set as default",
      "Reset all on Robot",
      "Set all as default on Robot",
    ]);
  });

  it("on no Panel there is no \"this Panel\": the second pair is the whole document, by the commands that take no input", () => {
    const alone = { ...context, graph: { ...graph, edges: {} } };
    expect(rows(menuSchemaFor("control", registry, alone, { surface: "control", nodeId: "heat" })).slice(2)).toEqual([
      ["Reset all controls", "control.resetAll", undefined],
      ["Set all controls as default", "control.setAllDefaults", undefined],
    ]);
  });

  it("prints no chord beside Reset: the chord resets the canvas selection, the row what was clicked", () => {
    const reset = items(menuSchemaFor("control", registry, context, { surface: "control", nodeId: "heat", panelId: "desk" }).entries).filter((item) => item.command === "control.reset");
    expect(reset.map((item) => item.noShortcut)).toEqual([true, true]);
  });
});
