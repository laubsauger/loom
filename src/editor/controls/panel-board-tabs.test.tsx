// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NodeId } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { parsePanelBoard, serializePanelBoard, type StoredBoardItem } from "@nodes/definitions/controls.ts";
import { buildPhoneSnapshot } from "@devices/phone/phone-snapshot.ts";
import { createAppRuntime, type AppRuntime } from "../../app/app-runtime.ts";
import { ControlsPane } from "./controls-pane.tsx";

/**
 * T2031b — TABS ON A PANEL BOARD, as the operator meets them. The owner runs a show from a
 * board of about forty groups: "still not getting things grouped in tabs ... its too long".
 * What a tab has to be for him:
 *
 *   - he sees the chosen tab's groups and the few he needs everywhere (the groups on no tab),
 *     and NOT the rest — that is the whole point, the board gets short;
 *   - choosing a tab is looking somewhere else and nothing more: it writes nothing to the
 *     document, and a control he cannot see right now still holds its value, still takes a
 *     write from whatever else drives it (a preset, a cue, an agent, the phone) and shows
 *     that value when he comes back;
 *   - a board with no tabs is the board it was.
 *
 * Mounted on the real app runtime and bus, in the real Controls tab.
 */
afterEach(cleanup);

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const add = (ref: string, type: string, label: string, parameters: Record<string, unknown> = {}): GraphPatchOperation =>
  ({ op: "addNode", ref: `$${ref}`, type, position: { x: 0, y: 0 }, label, parameters }) as GraphPatchOperation;
const wire = (from: string): GraphPatchOperation =>
  ({ op: "connect", source: { nodeId: `$${from}`, portId: "out" }, target: { nodeId: "$panel", portId: "controls" } }) as GraphPatchOperation;

/** Invert in a group on no tab; Heat in a group on "Show"; Glow in a group on "Looks". `tabbed: false` is the same board before tabs. */
async function desk(tabbed = true): Promise<{ runtime: AppRuntime; ids: Record<string, NodeId> }> {
  const on = (tab: string): { tab?: string } => (tabbed ? { tab } : {});
  const items: StoredBoardItem[] = [
    { group: "Always", rect: { x: 0, y: 0, w: 8, h: 2 } },
    { member: "invert", rect: { x: 0, y: 1, w: 2, h: 1 } },
    { group: "Master", rect: { x: 0, y: 2, w: 8, h: 2 }, ...on("Show") },
    { member: "heat", rect: { x: 0, y: 3, w: 4, h: 1 } },
    { group: "Aurora", rect: { x: 0, y: 4, w: 8, h: 2 }, ...on("Looks") },
    { member: "glow", rect: { x: 0, y: 5, w: 4, h: 1 } },
  ];
  const runtime = createAppRuntime({ identityStorage: null, actor: { kind: "human", id: "tester", label: "Tester" } });
  const result = await runtime.bus.execute(
    "graph.applyPatch",
    {
      baseRevision: runtime.bus.store.getRevision(),
      label: "setup",
      operations: [
        add("invert", "toggle", "invert", { channel: "invert", caption: "Invert" }),
        add("heat", "slider", "heat", { channel: "heat", caption: "Heat", value: 0.25 }),
        add("glow", "slider", "glow", { channel: "glow", caption: "Glow", value: 0.5 }),
        add("panel", "panel", "panel1", { title: "Desk", remote: true, board: serializePanelBoard({ columns: 8, items }) }),
        wire("invert"),
        wire("heat"),
        wire("glow"),
      ],
    },
    runtime.invocation,
  );
  expect(result.output.status).toBe("applied");
  return { runtime, ids: result.output.createdIds as Record<string, NodeId> };
}

function Pane({ runtime }: { runtime: AppRuntime }) {
  const graph = useSyncExternalStore(runtime.bus.store.subscribe, runtime.bus.store.getGraph);
  return <ControlsPane graph={graph} registry={runtime.registry} bus={runtime.bus} invocation={runtime.invocation} />;
}

/** What the operator can see and operate right now: the group titles, and the controls by caption. */
const seen = () => ({
  groups: screen.queryAllByRole("heading", { level: 3 }).map((heading) => heading.textContent),
  // A slider is named by its label; a toggle by the caption printed on it.
  controls: [...screen.queryAllByRole("slider"), ...screen.queryAllByRole("switch")].map((control) => control.getAttribute("aria-label") ?? control.querySelector("span")?.textContent).sort(),
});
const tabs = () => within(screen.getByRole("tablist", { name: "Board tabs" })).getAllByRole("tab");
const chosen = () => tabs().filter((tab) => tab.getAttribute("aria-selected") === "true").map((tab) => tab.textContent);
const choose = async (name: string): Promise<void> => {
  await act(async () => {
    fireEvent.click(screen.getByRole("tab", { name }));
    await settle();
  });
};
const undoDepth = (runtime: AppRuntime) => runtime.bus.store.getHistory(runtime.invocation.actor).undo.length;
const valueOf = (runtime: AppRuntime, id: NodeId) => runtime.bus.store.getGraph().nodes[id]!.parameters["value"];

describe("T2031b — the operator sees the chosen tab and what is on every tab, and nothing else", () => {
  it("opens on the first tab: its group and the always-visible one are drawn, the other tab's is not", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Show", "Looks"]);
    expect(chosen()).toEqual(["Show"]);
    expect(seen()).toEqual({ groups: ["Always", "Master"], controls: ["Heat", "Invert"] });
  });

  it("choosing the other tab swaps the tab's groups and keeps the always-visible one where it was", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await choose("Looks");
    expect(chosen()).toEqual(["Looks"]);
    expect(seen()).toEqual({ groups: ["Always", "Aurora"], controls: ["Glow", "Invert"] });
    // The board got shorter, not holed: Aurora sits where Master sat, straight under Always.
    const top = (key: string) => document.querySelector(`[data-board-group="${key}"]`)?.getAttribute("data-group-rect")?.split(",")[1];
    const aurora = top("group:2");
    await choose("Show");
    expect(seen()).toEqual({ groups: ["Always", "Master"], controls: ["Heat", "Invert"] });
    expect(top("group:1")).toBe(aurora);
  });

  it("a board with no tabs has no tab bar and shows every group, as it always did", async () => {
    const { runtime } = await desk(false);
    render(<Pane runtime={runtime} />);
    expect(screen.queryByRole("tablist", { name: "Board tabs" })).toBeNull();
    expect(seen()).toEqual({ groups: ["Always", "Master", "Aurora"], controls: ["Glow", "Heat", "Invert"] });
  });
});

describe("T2031b — a tab is where the operator looks, never what the show is", () => {
  it("a control on a tab that is not chosen holds its value, takes a write from elsewhere, reports to the phone, and shows it on the way back", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    const heat = ids["$heat"]!;
    // He sets Heat on the Show tab, by hand.
    const track = screen.getByRole("slider", { name: "Heat" });
    track.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 10, right: 100, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
    track.setPointerCapture = () => undefined;
    track.releasePointerCapture = () => undefined;
    track.hasPointerCapture = () => true;
    await act(async () => {
      fireEvent.pointerDown(track, { clientX: 30, clientY: 5, pointerId: 1 });
      fireEvent.pointerMove(track, { clientX: 50, clientY: 5, pointerId: 1 });
      fireEvent.pointerUp(track, { clientX: 60, clientY: 5, pointerId: 1 });
      await settle();
    });
    expect(valueOf(runtime, heat)).toBeCloseTo(0.6, 6);

    // Looking at the other tab is not an edit: the document does not move, and there is nothing to undo.
    const revision = runtime.bus.store.getRevision();
    const depth = undoDepth(runtime);
    await choose("Looks");
    expect(screen.queryByRole("slider", { name: "Heat" })).toBeNull();
    expect(runtime.bus.store.getRevision()).toBe(revision);
    expect(undoDepth(runtime)).toBe(depth);
    // HOLDS: the control he cannot see is still the node it was, at the value he left.
    expect(valueOf(runtime, heat)).toBeCloseTo(0.6, 6);
    // REPORTS: another surface still gets it. The phone's snapshot carries Heat, its value, and the tab it is on.
    const phoneHeat = () =>
      buildPhoneSnapshot(runtime.bus.store.getGraph(), 1).panels[0]!.board!.items.flatMap((item) => (item.kind === "widget" && item.widget.caption === "Heat" ? [item] : []))[0]!;
    expect(phoneHeat()).toMatchObject({ tab: "Show", widget: { kind: "slider", value: valueOf(runtime, heat) } });
    // The phone is told the tabs, not which one the desk is on: it chooses its own.
    expect(buildPhoneSnapshot(runtime.bus.store.getGraph(), 1).panels[0]!.board!.tabs).toEqual(["Show", "Looks"]);

    // DRIVABLE: what a preset recall, a cue or an agent does is a write through the bus. It lands while the tab is away.
    const written = await runtime.bus.execute(
      "graph.applyPatch",
      { baseRevision: runtime.bus.store.getRevision(), label: "from elsewhere", operations: [{ op: "setParameters", nodeId: heat, parameters: { value: 0.9 } }] },
      runtime.invocation,
    );
    expect(written.output.status).toBe("applied");
    expect(phoneHeat()).toMatchObject({ widget: { value: 0.9 } });

    // And back on its tab the slider shows what it was driven to, not what he last saw.
    await choose("Show");
    expect(screen.getByRole("slider", { name: "Heat" }).getAttribute("aria-valuenow")).toBe("0.9");
  });

  it("the chosen tab outlives a visit to edit mode, where every tab's groups are on the one board", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await choose("Looks");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit board" }));
      await settle();
    });
    // Arranging is done on the whole board: both tabs' controls are there to move.
    expect(screen.getByRole("button", { name: "Move Heat" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move Glow" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit board" }));
      await settle();
    });
    expect(chosen()).toEqual(["Looks"]);
    expect(seen().controls).toEqual(["Glow", "Invert"]);
  });
});

describe("T2031b — the tab bar from the keyboard", () => {
  it("is one tab stop; Left and Right move the choice and the focus together and wrap; Home and End go to the ends", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    const [show, looks] = tabs() as [HTMLElement, HTMLElement];
    // One stop in the Tab order: the chosen tab. The other is reached with the arrows.
    expect([show.tabIndex, looks.tabIndex]).toEqual([0, -1]);
    show.focus();
    const press = async (key: string): Promise<void> => {
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key });
        await settle();
      });
    };
    await press("ArrowRight");
    expect(chosen()).toEqual(["Looks"]);
    expect(document.activeElement?.textContent).toBe("Looks");
    expect(seen().controls).toEqual(["Glow", "Invert"]);
    expect(tabs().map((tab) => tab.tabIndex)).toEqual([-1, 0]);
    await press("ArrowRight");
    expect(chosen()).toEqual(["Show"]);
    await press("ArrowLeft");
    expect(chosen()).toEqual(["Looks"]);
    await press("Home");
    expect(chosen()).toEqual(["Show"]);
    expect(document.activeElement?.textContent).toBe("Show");
    await press("End");
    expect(chosen()).toEqual(["Looks"]);
  });
});

describe("T2031b — a group is put on a tab where the board is arranged", () => {
  const storedTabs = (runtime: AppRuntime, panel: NodeId) =>
    parsePanelBoard(runtime.bus.store.getGraph().nodes[panel]!.parameters["board"]).items.flatMap((item) => ("group" in item ? [`${item.group}: ${item.tab ?? "every tab"}`] : []));
  const select = async (name: string): Promise<void> => {
    const mover = screen.getByRole("button", { name: `Move ${name}` });
    await act(async () => {
      fireEvent.pointerDown(mover, { clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerUp(mover, { clientX: 10, clientY: 10, pointerId: 1 });
      await settle();
    });
  };
  const type = async (field: HTMLElement, value: string): Promise<void> => {
    await act(async () => {
      fireEvent.change(field, { target: { value } });
      fireEvent.keyDown(field, { key: "Enter" });
      await settle();
    });
  };

  it("the selected group's Tab field names its tab: one undo step, and the play board follows", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit board" }));
      await settle();
    });
    await select("Always");
    // A group on no tab says so by being empty.
    const field = screen.getByRole("combobox", { name: "Group tab" }) as HTMLInputElement;
    expect(field.value).toBe("");
    const before = undoDepth(runtime);
    await type(field, "Looks");
    expect(undoDepth(runtime)).toBe(before + 1);
    expect(storedTabs(runtime, ids["$panel"]!)).toEqual(["Always: Looks", "Master: Show", "Aurora: Looks"]);

    // Aurora is taken off its tab: an empty name, and it is on every tab.
    await select("Aurora");
    expect((screen.getByRole("combobox", { name: "Group tab" }) as HTMLInputElement).value).toBe("Looks");
    await type(screen.getByRole("combobox", { name: "Group tab" }), "");
    expect(storedTabs(runtime, ids["$panel"]!)).toEqual(["Always: Looks", "Master: Show", "Aurora: every tab"]);

    // Playing it. The tabs are in the order their groups sit on the board, so Looks, whose
    // group is now the top one, comes first: the order is arranged by moving groups.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit board" }));
      await settle();
    });
    expect(tabs().map((tab) => tab.textContent)).toEqual(["Looks", "Show"]);
    // Looks has Always (with Invert) and Aurora, which is on every tab; Show has Master and Aurora.
    expect(seen()).toEqual({ groups: ["Always", "Aurora"], controls: ["Glow", "Invert"] });
    await choose("Show");
    expect(seen()).toEqual({ groups: ["Master", "Aurora"], controls: ["Glow", "Heat"] });
  });
});
