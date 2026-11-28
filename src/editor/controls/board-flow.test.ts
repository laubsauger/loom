import { describe, expect, it } from "vitest";
import { boardRectsOverlap, type BoardRect, type PanelBoard, type PanelBoardItem } from "@nodes/definitions/controls.ts";
import {
  FLOW_CELL_MAX_PX,
  FLOW_CELL_MIN_PX,
  FLOW_CELL_PX,
  FLOW_GAP_PX,
  FLOW_GROUP_GAP_PX,
  boardGroups,
  flowBoard,
  type BoardFlow,
  type FlowedGroup,
} from "./board-flow.ts";

/**
 * T1866b — A BOARD FITS THE SPACE IT HAS. The owner: "could we make controls responsive so
 * columns and groups etc would adjust to available space". What a person sees at three pane
 * widths is what these pin: which groups share a row, that nothing is drawn on top of
 * anything else or past the pane's edge, and that a board written before groups existed is
 * the grid it always was wherever it fits.
 */

const label = (key: string, text: string, rect: BoardRect, area?: BoardRect): PanelBoardItem =>
  area === undefined ? { kind: "label", key, text, rect } : { kind: "label", key, text, rect, area };
/** A stand-in for a widget: the flow reads only keys and rects. */
const control = (name: string, rect: BoardRect): PanelBoardItem => label(`member:${name}`, name, rect);
const group = (index: number, title: string, area: BoardRect): PanelBoardItem =>
  label(`group:${String(index)}`, title, { x: area.x, y: area.y, w: area.w, h: 1 }, area);

const boardOf = (columns: number, items: PanelBoardItem[]): PanelBoard => ({
  columns,
  rows: items.reduce((most, item) => Math.max(most, (item.kind === "label" && item.area !== undefined ? item.area : item.rect).y + (item.kind === "label" && item.area !== undefined ? item.area : item.rect).h), 0),
  items,
});

/**
 * A lighting desk in three groups across 24 columns: LIGHT (two sliders a row, twice),
 * COLOUR (a pad and two toggles) and SCENES (one wide strip).
 */
const DESK = boardOf(24, [
  group(0, "Light", { x: 0, y: 0, w: 8, h: 3 }),
  control("key", { x: 0, y: 1, w: 4, h: 1 }),
  control("fill", { x: 4, y: 1, w: 4, h: 1 }),
  control("rim", { x: 0, y: 2, w: 4, h: 1 }),
  control("haze", { x: 4, y: 2, w: 4, h: 1 }),
  group(1, "Colour", { x: 8, y: 0, w: 5, h: 4 }),
  control("hue", { x: 8, y: 1, w: 3, h: 3 }),
  control("invert", { x: 11, y: 1, w: 2, h: 1 }),
  control("strobe", { x: 11, y: 2, w: 2, h: 1 }),
  group(2, "Scenes", { x: 13, y: 0, w: 8, h: 2 }),
  control("looks", { x: 13, y: 1, w: 8, h: 1 }),
]);

const px = (columns: number, cell: number): number => columns * cell + (columns - 1) * FLOW_GAP_PX;

/** Every item's box in px from the board's corner, as it is drawn. */
function boxes(flow: BoardFlow): Array<{ key: string; x: number; y: number; w: number; h: number }> {
  return flow.groups.flatMap((each) =>
    each.items.map((item) => ({
      key: item.key,
      x: each.x + item.rect.x * (each.cellPx + FLOW_GAP_PX),
      y: each.y + (each.title === null ? 0 : 20) + item.rect.y * (FLOW_CELL_PX + FLOW_GAP_PX),
      w: px(item.rect.w, each.cellPx),
      h: px(item.rect.h, FLOW_CELL_PX),
    })),
  );
}

/** What must hold at EVERY width: every control drawn once, inside the pane, on nothing else. */
function expectSound(flow: BoardFlow, board: PanelBoard, widthPx: number): void {
  const drawn = boxes(flow);
  const titles = new Set(flow.groups.map((each) => each.key));
  expect(drawn.map((box) => box.key).sort()).toEqual(board.items.filter((item) => !titles.has(item.key)).map((item) => item.key).sort());
  for (const box of drawn) expect(box.x + box.w).toBeLessThanOrEqual(widthPx);
  for (const [index, a] of drawn.entries()) {
    for (const b of drawn.slice(index + 1)) {
      expect(boardRectsOverlap(a, b), `${a.key} is drawn on ${b.key}`).toBe(false);
    }
  }
  for (const [index, a] of flow.groups.entries()) {
    for (const b of flow.groups.slice(index + 1)) {
      const overlap = boardRectsOverlap({ x: a.x, y: a.y, w: a.width, h: a.height }, { x: b.x, y: b.y, w: b.width, h: b.height });
      expect(overlap, `group ${a.key} is drawn on group ${b.key}`).toBe(false);
    }
  }
}

const byKey = (flow: BoardFlow, key: string): FlowedGroup => {
  const found = flow.groups.find((each) => each.key === key);
  if (found === undefined) throw new Error(`no group ${key}`);
  return found;
};

describe("T1866b — groups flow into the width the pane has", () => {
  const groups = boardGroups(DESK);

  it("reads a group as its own small grid: the controls inside its area, counted from under its title", () => {
    expect(groups.map((each) => [each.title, each.columns, each.rows])).toEqual([
      ["Light", 8, 2],
      ["Colour", 5, 3],
      ["Scenes", 8, 1],
    ]);
    expect(groups[1]!.items).toEqual([
      { key: "member:hue", rect: { x: 0, y: 0, w: 3, h: 3 } },
      { key: "member:invert", rect: { x: 3, y: 0, w: 2, h: 1 } },
      { key: "member:strobe", rect: { x: 3, y: 1, w: 2, h: 1 } },
    ]);
  });

  it("WIDE: the three groups share one row, and their cells grow into the spare width", () => {
    const flow = flowBoard(groups, 1700);
    expect(flow.groups.map((each) => each.y)).toEqual([0, 0, 0]);
    expect(flow.groups.map((each) => each.x)).toEqual([0, px(8, FLOW_CELL_MAX_PX) + FLOW_GROUP_GAP_PX, px(8, FLOW_CELL_MAX_PX) + px(5, FLOW_CELL_MAX_PX) + 2 * FLOW_GROUP_GAP_PX]);
    expect(flow.groups.map((each) => each.cellPx)).toEqual([FLOW_CELL_MAX_PX, FLOW_CELL_MAX_PX, FLOW_CELL_MAX_PX]);
    expectSound(flow, DESK, 1700);
  });

  it("HALF: the third group no longer fits beside the first two and wraps below them", () => {
    const flow = flowBoard(groups, 800);
    expect(byKey(flow, "group:0").y).toBe(0);
    expect(byKey(flow, "group:1").y).toBe(0);
    expect(byKey(flow, "group:1").x).toBeGreaterThan(0);
    const scenes = byKey(flow, "group:2");
    expect(scenes.x).toBe(0);
    // Under the taller of the two above it, not under the first one's bottom.
    expect(scenes.y).toBe(Math.max(byKey(flow, "group:0").height, byKey(flow, "group:1").height) + FLOW_GROUP_GAP_PX);
    // Every group keeps its own columns: nothing had to be laid out again.
    expect(flow.groups.map((each) => each.columns)).toEqual([8, 5, 8]);
    expectSound(flow, DESK, 800);
  });

  it("NARROW (a phone's width): one group a row, cells shrunk to fit, still nothing overlapping", () => {
    const flow = flowBoard(groups, 375);
    expect(flow.groups.map((each) => each.x)).toEqual([0, 0, 0]);
    const tops = flow.groups.map((each) => each.y);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
    expect(new Set(tops).size).toBe(3);
    // Eight columns at the natural 52 px are 444 px: here they shrink, and stay eight.
    const light = byKey(flow, "group:0");
    expect(light.columns).toBe(8);
    expect(light.cellPx).toBeLessThan(FLOW_CELL_PX);
    expect(light.cellPx).toBeGreaterThanOrEqual(FLOW_CELL_MIN_PX);
    expectSound(flow, DESK, 375);
  });

  it("NARROWER than a group's minimum: its columns reduce, so two sliders a row become one", () => {
    const flow = flowBoard(groups, 200);
    const light = byKey(flow, "group:0");
    expect(light.columns).toBe(4);
    // In reading order, one under the other, each still four cells wide.
    expect(light.items).toEqual([
      { key: "member:key", rect: { x: 0, y: 0, w: 4, h: 1 } },
      { key: "member:fill", rect: { x: 0, y: 1, w: 4, h: 1 } },
      { key: "member:rim", rect: { x: 0, y: 2, w: 4, h: 1 } },
      { key: "member:haze", rect: { x: 0, y: 3, w: 4, h: 1 } },
    ]);
    // The four columns use the room the dropped ones left.
    expect(light.cellPx).toBe(Math.floor((200 - 3 * FLOW_GAP_PX) / 4));
    // A strip wider than the pane is as wide as the pane, not cut off.
    expect(byKey(flow, "group:2").items[0]!.rect.w).toBe(byKey(flow, "group:2").columns);
    expectSound(flow, DESK, 200);
  });

  it("controls outside every group are one more group, in the place they start at", () => {
    const board = boardOf(24, [...DESK.items, control("master", { x: 0, y: 5, w: 4, h: 1 }), control("blackout", { x: 4, y: 5, w: 2, h: 1 })]);
    const all = boardGroups(board);
    expect(all.map((each) => each.title)).toEqual(["Light", "Colour", "Scenes", null]);
    // Pulled to its own corner: the five rows of groups above it are not empty rows in it.
    expect(all[3]!.items).toEqual([
      { key: "member:master", rect: { x: 0, y: 0, w: 4, h: 1 } },
      { key: "member:blackout", rect: { x: 4, y: 0, w: 2, h: 1 } },
    ]);
    expectSound(flowBoard(all, 375), board, 375);
  });
});

describe("T1866b — a board written before groups is one group, and is not moved", () => {
  /** `panel-board.test.tsx`'s desk: heat 4×1, invert 2×1, warp 3×3, eight columns. */
  const FLAT = boardOf(8, [
    control("heat", { x: 0, y: 0, w: 4, h: 1 }),
    control("invert", { x: 4, y: 0, w: 2, h: 1 }),
    control("warp", { x: 0, y: 1, w: 3, h: 3 }),
  ]);
  const groups = boardGroups(FLAT);

  it("wide, or not measured at all: every control at its stored cell, at the 52 px cell it always had", () => {
    for (const width of [1600, 444, Number.NaN]) {
      const flow = flowBoard(groups, width);
      expect(flow.groups).toHaveLength(1);
      const only = flow.groups[0]!;
      expect([only.x, only.y, only.columns, only.cellPx]).toEqual([0, 0, 8, FLOW_CELL_PX]);
      expect(only.items).toEqual(FLAT.items.map(({ key, rect }) => ({ key, rect })));
    }
  });

  it("narrower than it: the cells shrink first, then the columns reduce; never cut off", () => {
    const shrunk = flowBoard(groups, 340).groups[0]!;
    expect(shrunk.columns).toBe(8);
    expect(shrunk.cellPx).toBe(Math.floor((340 - 7 * FLOW_GAP_PX) / 8));
    expect(shrunk.items).toEqual(FLAT.items.map(({ key, rect }) => ({ key, rect })));
    const reduced = flowBoard(groups, 180);
    expect(reduced.groups[0]!.columns).toBe(4);
    expectSound(reduced, FLAT, 180);
  });
});
