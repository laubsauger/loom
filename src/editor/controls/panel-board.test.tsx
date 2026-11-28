// @vitest-environment jsdom
import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NodeId } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { serializePanelBoard } from "@nodes/definitions/controls.ts";
import { createAppRuntime, type AppRuntime } from "../../app/app-runtime.ts";
import { ControlsPane } from "./controls-pane.tsx";
import { BOARD_CELL_PX, BOARD_GAP_PX } from "./panel-board.tsx";

/**
 * T1516b — THE CONTROLS TAB SPLITS PLAYING A PANEL FROM ARRANGING IT, as the owner meets it:
 * "we're trying to do managing of controls and usage in a single spot and don't do either
 * well". PLAY (the default) operates the controls and shows nothing else. The pencil is EDIT:
 * the controls stop operating and become things to place — dragged by whole cells, resized
 * from the corner, refused when they would land on each other — and each gesture is one undo.
 *
 * Mounted on the real app runtime and bus; a drag is real pointer events on the real DOM,
 * with jsdom's zero-size layout standing in only where the slider reads its own track box.
 */
afterEach(cleanup);

const PITCH = BOARD_CELL_PX + BOARD_GAP_PX;
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const add = (ref: string, type: string, label: string, parameters: Record<string, unknown> = {}): GraphPatchOperation =>
  ({ op: "addNode", ref: `$${ref}`, type, position: { x: 0, y: 0 }, label, parameters }) as GraphPatchOperation;
const wire = (from: string): GraphPatchOperation =>
  ({ op: "connect", source: { nodeId: `$${from}`, portId: "out" }, target: { nodeId: "$panel", portId: "controls" } }) as GraphPatchOperation;

/** heat 4×1 at (0,0), invert 2×1 at (4,0), warp 3×3 at (0,1); blur1.size reads heat. */
async function desk(): Promise<{ runtime: AppRuntime; ids: Record<string, NodeId> }> {
  const runtime = createAppRuntime({ identityStorage: null, actor: { kind: "human", id: "tester", label: "Tester" } });
  const result = await runtime.bus.execute(
    "graph.applyPatch",
    {
      baseRevision: runtime.bus.store.getRevision(),
      label: "setup",
      operations: [
        add("heat", "slider", "heat", { channel: "heat", caption: "Heat", value: 0.25 }),
        add("invert", "toggle", "invert", { channel: "invert", caption: "Invert" }),
        add("warp", "xyPad", "warp", { channel: "warp", caption: "Warp" }),
        add("panel", "panel", "panel1", {
          title: "Desk",
          board: serializePanelBoard({
            columns: 8,
            items: [
              { member: "heat", rect: { x: 0, y: 0, w: 4, h: 1 } },
              { member: "invert", rect: { x: 4, y: 0, w: 2, h: 1 } },
              { member: "warp", rect: { x: 0, y: 1, w: 3, h: 3 } },
            ],
          }),
        }),
        add("blur", "blur", "blur1", {
          size: { mode: "expression", bindings: { static: { kind: "static", value: 7 }, expression: { kind: "expression", source: "op('heat').chan.heat * 10" } } },
        }),
        wire("heat"),
        wire("invert"),
        wire("warp"),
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

const undoDepth = (runtime: AppRuntime) => runtime.bus.store.getHistory(runtime.invocation.actor).undo.length;
const rectOf = (key: string) => document.querySelector(`[data-controls-pane] [data-board-item="${key}"]`)?.getAttribute("data-rect");

async function edit(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Edit board" }));
    await settle();
  });
}

/** A pointer drag from `element` by whole cells, as a person's hand would do it. */
async function dragBy(element: HTMLElement, cells: { x: number; y: number }, drop = true): Promise<void> {
  await act(async () => {
    fireEvent.pointerDown(element, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(element, { clientX: 100 + (cells.x * PITCH) / 2, clientY: 100 + (cells.y * PITCH) / 2, pointerId: 1 });
    fireEvent.pointerMove(element, { clientX: 100 + cells.x * PITCH + 3, clientY: 100 + cells.y * PITCH - 3, pointerId: 1 });
    if (drop) fireEvent.pointerUp(element, { clientX: 100 + cells.x * PITCH + 3, clientY: 100 + cells.y * PITCH - 3, pointerId: 1 });
    await settle();
  });
}

describe("T1516b — PLAY mode only plays", () => {
  it("draws the board at fixed cells, operates a slider as one undo step, and shows no edit chrome", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    const board = document.querySelector("[data-controls-pane] [data-panel-board='tab']") as HTMLElement;
    // Fixed compact cells, not stretched to the pane.
    expect(board.style.gridTemplateColumns).toBe(`repeat(8, ${String(BOARD_CELL_PX)}px)`);
    expect(rectOf("member:heat")).toBe("0,0,4,1");
    // Nothing to arrange or unlink while playing.
    expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Resize / })).toBeNull();
    expect(document.querySelector("[data-target]")).toBeNull();

    const track = screen.getByRole("slider", { name: "Heat" });
    track.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 10, right: 100, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
    track.setPointerCapture = () => undefined;
    track.releasePointerCapture = () => undefined;
    track.hasPointerCapture = () => true;
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.pointerDown(track, { clientX: 30, clientY: 5, pointerId: 1 });
      fireEvent.pointerMove(track, { clientX: 50, clientY: 5, pointerId: 1 });
      fireEvent.pointerUp(track, { clientX: 60, clientY: 5, pointerId: 1 });
      await settle();
    });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["value"]).toBeCloseTo(0.6, 6);
    expect(undoDepth(runtime)).toBe(before + 1);
    // Caption and value read inside the one-row bar.
    expect(track.textContent).toBe("Heat0.60");
  });
});

describe("T1516b — EDIT mode arranges, through the bus", () => {
  it("the pencil makes the controls inert: a press on a control in edit mode writes nothing", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    expect(screen.getByRole("button", { name: "Edit board" }).getAttribute("aria-pressed")).toBe("true");
    const slider = document.querySelector(`[data-controls-pane] [data-control-node="${ids["$heat"]}"]`) as HTMLElement;
    expect(slider.closest("[inert]")).not.toBeNull();
    // The press lands on the mover laid over the control, which selects — it does not play.
    const before = undoDepth(runtime);
    await dragBy(screen.getByRole("button", { name: "Move Heat" }), { x: 0, y: 0 });
    expect(undoDepth(runtime)).toBe(before);
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["value"]).toBe(0.25);
  });

  it("dragging a control moves it by whole cells, one undo step, and the canvas and phone follow", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    const before = undoDepth(runtime);
    await dragBy(screen.getByRole("button", { name: "Move Invert" }), { x: 2, y: 1 });
    expect(rectOf("member:invert")).toBe("6,1,2,1");
    expect(undoDepth(runtime)).toBe(before + 1);
    await act(async () => {
      await runtime.bus.execute("graph.undo", {}, runtime.invocation);
      await settle();
    });
    expect(rectOf("member:invert")).toBe("4,0,2,1");
  });

  it("T1518b — the board area scrolls under a held control: scrolled a row, it lands a row lower", async () => {
    // In a short dock the spare rows are below the fold of the board area, which scrolls by
    // itself (the toolbar stays). A drag is measured in board space, so wheeling the board
    // while holding a control carries it down exactly as moving the pointer would.
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    const workspace = document.querySelector("[data-controls-pane] [data-board-workspace]") as HTMLElement;
    const mover = screen.getByRole("button", { name: "Move Invert" });
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.pointerDown(mover, { clientX: 100, clientY: 100, pointerId: 1 });
      workspace.scrollTop = PITCH;
      // The pointer has not moved on screen; the board moved under it.
      fireEvent.pointerMove(mover, { clientX: 100, clientY: 100, pointerId: 1 });
      fireEvent.pointerUp(mover, { clientX: 100, clientY: 100, pointerId: 1 });
      await settle();
    });
    expect(workspace.scrollTop).toBe(PITCH);
    expect(rectOf("member:invert")).toBe("4,1,2,1");
    expect(undoDepth(runtime)).toBe(before + 1);
  });

  it("dragging the corner resizes, one undo step", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    const before = undoDepth(runtime);
    await dragBy(screen.getByRole("button", { name: "Resize Warp" }), { x: 1, y: -1 });
    expect(rectOf("member:warp")).toBe("0,1,4,2");
    expect(undoDepth(runtime)).toBe(before + 1);
  });

  it("a drag onto another control shows a refused ghost and its drop writes nothing", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    const mover = screen.getByRole("button", { name: "Move Invert" });
    await dragBy(mover, { x: -2, y: 0 }, false);
    expect(document.querySelector("[data-board-ghost]")?.getAttribute("data-board-ghost")).toBe("blocked");
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.pointerUp(mover, { clientX: 100 - 2 * PITCH, clientY: 100, pointerId: 1 });
      await settle();
    });
    expect(undoDepth(runtime)).toBe(before);
    expect(rectOf("member:invert")).toBe("4,0,2,1");
    expect(document.querySelector("[data-board-ghost]")).toBeNull();
    // Into free cells the ghost says it fits.
    await dragBy(mover, { x: 2, y: 2 }, false);
    expect(document.querySelector("[data-board-ghost]")?.getAttribute("data-board-ghost")).toBe("fits");
  });

  it("adds a label, renames it, removes it — each one patch", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Label" }));
      await settle();
    });
    expect(undoDepth(runtime)).toBe(before + 1);
    expect(rectOf("label:0")).toBe("6,0,2,1");
    const text = screen.getByRole("textbox", { name: "Label text" });
    await act(async () => {
      fireEvent.change(text, { target: { value: "Look" } });
      fireEvent.keyDown(text, { key: "Enter" });
      await settle();
    });
    expect(undoDepth(runtime)).toBe(before + 2);
    expect(document.querySelector("[data-controls-pane] [data-board-item='label:0']")?.textContent).toBe("Look");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove label" }));
      await settle();
    });
    expect(document.querySelector("[data-controls-pane] [data-board-item='label:0']")).toBeNull();
  });

  it("a selected control lists what it drives with × unlink, and Remove from panel disconnects it", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    await dragBy(screen.getByRole("button", { name: "Move Heat" }), { x: 0, y: 0 });
    const inspect = document.querySelector("[data-board-inspect]") as HTMLElement;
    expect(within(inspect).getByText("blur1.size")).not.toBeNull();
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.click(within(inspect).getByRole("button", { name: "Remove from panel" }));
      await settle();
    });
    expect(undoDepth(runtime)).toBe(before + 1);
    const edges = Object.values(runtime.bus.store.getGraph().edges);
    expect(edges.some((edge) => edge.source.nodeId === ids["$heat"])).toBe(false);
    expect(rectOf("member:heat")).toBeUndefined();
  });
});

/**
 * VN74 — A WIDGET'S CAPTION IS RENAMED FROM THE BOARD'S EDITOR. Selecting a control in edit
 * mode showed what it drives but gave no way to rename it. Now its Caption field writes the
 * widget node's `caption` parameter through the bus, one undo step, and the same panel reads
 * the whole caption and the value a small cell may cut (VNB9).
 */
describe("T1866b — a group is made, filled and moved on the board, like everything on it", () => {
  const areaOf = (key: string) => document.querySelector(`[data-controls-pane] [data-board-group-area="${key}"]`)?.getAttribute("data-rect");

  it("+ Group adds a titled area; a control dragged into it goes where the group is dragged", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Group" }));
      await settle();
    });
    // The first four-by-three spot clear of heat, invert and warp.
    expect(areaOf("group:0")).toBe("3,1,4,3");
    // Selected as it lands, so its title is there to type.
    expect((screen.getByRole("textbox", { name: "Group title" }) as HTMLInputElement).value).toBe("Group");

    // Invert goes in: under the title, inside the area.
    await dragBy(screen.getByRole("button", { name: "Move Invert" }), { x: 0, y: 2 });
    expect(rectOf("member:invert")).toBe("4,2,2,1");
    // Across the group's edge is refused: it stays where it was.
    await dragBy(screen.getByRole("button", { name: "Move Invert" }), { x: 2, y: 0 });
    expect(rectOf("member:invert")).toBe("4,2,2,1");

    // The group is dragged a column right: one undo step, and invert went with it. Heat did not.
    const before = undoDepth(runtime);
    await dragBy(screen.getByRole("button", { name: "Move Group" }), { x: 1, y: 0 });
    expect(areaOf("group:0")).toBe("4,1,4,3");
    expect(rectOf("member:invert")).toBe("5,2,2,1");
    expect(rectOf("member:heat")).toBe("0,0,4,1");
    expect(undoDepth(runtime)).toBe(before + 1);

    // Playing it: the group is drawn under its title with invert in it, and the rest apart.
    await edit();
    expect(screen.getByRole("heading", { name: "Group" })).toBeTruthy();
    expect(document.querySelector('[data-board-group="group:0"] [data-board-item="member:invert"]')).not.toBeNull();
    expect(document.querySelector('[data-board-group="loose"] [data-board-item="member:heat"]')).not.toBeNull();
  });
});

describe("VN74 — a selected widget's caption, renamed in the board editor", () => {
  it("writes the new caption to the document as one undo step, and the board and the readout follow", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    await dragBy(screen.getByRole("button", { name: "Move Heat" }), { x: 0, y: 0 });
    const inspect = document.querySelector("[data-board-inspect]") as HTMLElement;
    // The whole caption and the value, as the slider prints them.
    expect(inspect.querySelector("[data-board-inspect-caption]")?.textContent).toBe("Heat");
    expect(inspect.querySelector("[data-board-inspect-value]")?.textContent).toBe("0.25");

    const field = within(inspect).getByRole("textbox", { name: "Caption" });
    expect((field as HTMLInputElement).value).toBe("Heat");
    const before = undoDepth(runtime);
    await act(async () => {
      fireEvent.change(field, { target: { value: "Side keystone H, ° (squares the floor image)" } });
      fireEvent.keyDown(field, { key: "Enter" });
      await settle();
    });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["caption"]).toBe("Side keystone H, ° (squares the floor image)");
    expect(undoDepth(runtime)).toBe(before + 1);
    // Leaving the field after Enter writes nothing more: the caption did not change again.
    await act(async () => {
      fireEvent.blur(field);
      await settle();
    });
    expect(undoDepth(runtime)).toBe(before + 1);
    expect(inspect.querySelector("[data-board-inspect-caption]")?.textContent).toBe("Side keystone H, ° (squares the floor image)");
    // The board's own control is now called by the new caption.
    expect(screen.getByRole("button", { name: "Move Side keystone H, ° (squares the floor image)" })).toBeTruthy();

    // One undo takes the rename back.
    await act(async () => {
      await runtime.bus.execute("graph.undo", {}, runtime.invocation);
      await settle();
    });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["caption"]).toBe("Heat");
    expect((field as HTMLInputElement).value).toBe("Heat");
    await act(async () => { fireEvent.blur(field); await settle(); });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["caption"]).toBe("Heat");
  });

  it("offers no caption for a label, which has its own Text field", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "+ Label" }));
      await settle();
    });
    const inspect = document.querySelector("[data-board-inspect]") as HTMLElement;
    expect(within(inspect).queryByRole("textbox", { name: "Caption" })).toBeNull();
    expect(within(inspect).getByRole("textbox", { name: "Label text" })).toBeTruthy();
  });
});


describe("review — a stored constant slot is still the visible value", () => {
  it("the board inspector reads the same constant that the widget shows", async () => {
    const { runtime, ids } = await desk();
    await runtime.bus.execute("graph.applyPatch", {
      baseRevision: runtime.bus.store.getRevision(), label: "constant slot",
      operations: [{ op: "setParameters", nodeId: ids["$heat"]!, parameters: { value: { mode: "static", bindings: { static: { kind: "static", value: 0.75 } } } } }],
    }, runtime.invocation);
    render(<Pane runtime={runtime} />);
    await edit();
    await dragBy(screen.getByRole("button", { name: "Move Heat" }), { x: 0, y: 0 });
    const inspect = document.querySelector("[data-board-inspect]") as HTMLElement;
    expect(inspect.querySelector("[data-board-inspect-value]")?.textContent).toBe("0.75");
    runtime.dispose();
  });
});


describe("review — undo cannot be reversed by leaving the caption field", () => {
  it("blur after undo does not reinstate the undone caption", async () => {
    const { runtime, ids } = await desk();
    render(<Pane runtime={runtime} />);
    await edit();
    await dragBy(screen.getByRole("button", { name: "Move Heat" }), { x: 0, y: 0 });
    const inspect = document.querySelector("[data-board-inspect]") as HTMLElement;
    const field = within(inspect).getByRole("textbox", { name: "Caption" });
    await act(async () => {
      fireEvent.change(field, { target: { value: "Renamed heat" } });
      fireEvent.keyDown(field, { key: "Enter" });
      await settle();
    });
    await act(async () => { await runtime.bus.execute("graph.undo", {}, runtime.invocation); await settle(); });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["caption"]).toBe("Heat");
    await act(async () => { fireEvent.blur(field); await settle(); });
    expect(runtime.bus.store.getGraph().nodes[ids["$heat"]!]!.parameters["caption"]).toBe("Heat");
    runtime.dispose();
  });
});

/**
 * T1866b — THE BOARD FITS THE PANE. The owner: "could we make controls responsive so columns
 * and groups etc would adjust to available space". The arithmetic is `board-flow.test.ts`;
 * this is the Controls tab doing it: the board is measured, and laid out again when the pane
 * is resized. jsdom measures nothing, so the width arrives the way a browser delivers it, by
 * the `ResizeObserver` the board itself registered.
 */
describe("T1866b — the Controls tab's board follows the width of its pane", () => {
  type Observed = { readonly element: Element; readonly notify: (width: number) => void };
  let observed: Observed[] = [];
  const globals = globalThis as unknown as { ResizeObserver: unknown };
  let before: unknown;
  beforeEach(() => {
    observed = [];
    before = globals.ResizeObserver;
    globals.ResizeObserver = class {
      readonly #callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.#callback = callback;
      }
      observe(element: Element): void {
        observed.push({ element, notify: (width) => this.#callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver) });
      }
      unobserve(): void {}
      disconnect(): void {}
    };
  });
  afterEach(() => {
    globals.ResizeObserver = before;
  });

  /** The pane is now `width` px wide. */
  async function resize(width: number): Promise<void> {
    const flow = document.querySelector("[data-controls-pane] [data-board-flow]");
    const watch = observed.find((each) => each.element === flow);
    if (watch === undefined) throw new Error("the board is not watching its own width");
    await act(async () => {
      watch.notify(width);
      await settle();
    });
  }
  /** Where a group is drawn: x, y, width, height in px from the board's corner. */
  const groupAt = (key: string): number[] =>
    (document.querySelector(`[data-controls-pane] [data-board-group="${key}"]`)?.getAttribute("data-group-rect") ?? "").split(",").map(Number);
  const flowRectOf = (key: string) => document.querySelector(`[data-controls-pane] [data-board-item="${key}"]`)?.getAttribute("data-flow-rect");

  /** `desk()`'s three controls in two groups: LIGHT holds heat and invert, PAD holds warp. Sixteen columns. */
  async function groupedDesk(): Promise<AppRuntime> {
    const { runtime, ids } = await desk();
    const result = await runtime.bus.execute(
      "graph.applyPatch",
      {
        baseRevision: runtime.bus.store.getRevision(),
        label: "group",
        operations: [
          {
            op: "setParameters",
            nodeId: ids["$panel"]!,
            parameters: {
              board: serializePanelBoard({
                columns: 16,
                items: [
                  { group: "Light", rect: { x: 0, y: 0, w: 8, h: 2 } },
                  { member: "heat", rect: { x: 0, y: 1, w: 4, h: 1 } },
                  { member: "invert", rect: { x: 4, y: 1, w: 2, h: 1 } },
                  { group: "Pad", rect: { x: 8, y: 0, w: 4, h: 4 } },
                  { member: "warp", rect: { x: 8, y: 1, w: 3, h: 3 } },
                ],
              }),
            },
          },
        ],
      },
      runtime.invocation,
    );
    expect(result.output.status).toBe("applied");
    return runtime;
  }

  it("groups sit side by side in a wide pane, wrap in a narrow one, and come back when it widens", async () => {
    render(<Pane runtime={await groupedDesk()} />);
    // Each group is drawn under its title, with its own controls.
    expect(screen.getByRole("heading", { name: "Light" })).toBeTruthy();
    expect(within(document.querySelector('[data-board-group="group:0"]') as HTMLElement).getByRole("slider", { name: "Heat" })).toBeTruthy();
    expect(document.querySelector('[data-board-group="group:1"] [data-board-item="member:warp"]')).not.toBeNull();
    expect(document.querySelector('[data-board-group="group:0"] [data-board-item="member:warp"]')).toBeNull();

    await resize(1200);
    expect(groupAt("group:0").slice(0, 2)).toEqual([0, 0]);
    const beside = groupAt("group:1");
    expect(beside[1]).toBe(0);
    expect(beside[0]).toBeGreaterThanOrEqual(groupAt("group:0")[2]!);

    // LIGHT alone is 444 px at its natural cells, so PAD cannot sit beside it in 500.
    await resize(500);
    const below = groupAt("group:1");
    expect(below[0]).toBe(0);
    expect(below[1]).toBeGreaterThanOrEqual(groupAt("group:0")[3]!);

    await resize(1200);
    expect(groupAt("group:1")[1]).toBe(0);
  });

  it("a board with no groups keeps its cells in a wide pane, and loses columns, not controls, in a narrow one", async () => {
    const { runtime } = await desk();
    render(<Pane runtime={runtime} />);
    const board = () => document.querySelector("[data-controls-pane] [data-panel-board='tab']") as HTMLElement;

    await resize(1200);
    expect(board().style.gridTemplateColumns).toBe(`repeat(8, ${String(BOARD_CELL_PX)}px)`);
    expect(flowRectOf("member:heat")).toBe("0,0,4,1");
    expect(flowRectOf("member:invert")).toBe("4,0,2,1");

    // 180 px holds four cells at the minimum width: invert goes under heat, the pad under that.
    await resize(180);
    expect(board().style.gridTemplateColumns).toBe("repeat(4, 42px)");
    expect(flowRectOf("member:heat")).toBe("0,0,4,1");
    expect(flowRectOf("member:invert")).toBe("0,1,2,1");
    expect(flowRectOf("member:warp")).toBe("0,2,3,3");
    // The document's board is not rewritten by a resize: these are still the stored cells.
    expect(rectOf("member:invert")).toBe("4,0,2,1");
    expect(screen.getByRole("slider", { name: "Heat" })).toBeTruthy();
    expect(document.querySelectorAll("[data-controls-pane] [data-board-item]").length).toBe(3);
  });
});
