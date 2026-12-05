import { boardRectContains, firstFreeRect, type BoardRect, type PanelBoard } from "@nodes/definitions/controls.ts";

/**
 * T1866b — A BOARD THAT FITS THE SPACE IT HAS. The owner: "could we make controls
 * responsive so columns and groups etc would adjust to available space". Until this the
 * Controls tab drew one fixed grid at 52 px cells and measured nothing, so a narrow pane cut
 * the board off.
 *
 * Pure arithmetic on the derived board and one width, so a test reads the layout without a
 * browser. Three rules, in this order:
 *
 *   1. GROUPS FLOW. A board's groups (`boardGroups`) sit side by side at their natural
 *      width while they fit the container, and wrap below when they do not.
 *   2. CELLS STRETCH AND SHRINK. A row of groups shares its spare width, each cell growing
 *      to at most `FLOW_CELL_MAX_PX`; a group wider than the container shrinks its cells to
 *      at least `FLOW_CELL_MIN_PX`.
 *   3. COLUMNS REDUCE. A group too wide even at the minimum is laid out again in as many
 *      columns as fit, its items in reading order, so two sliders a row become one. Nothing
 *      overlaps: the items are placed again by the board's own first-free rule.
 *
 * Rows keep their height (`FLOW_ROW_PX`) at every width: a control stays a thumb tall.
 *
 * A board with NO declared group is one group that never stretches past the natural cell,
 * so every board written before this draws as it did wherever it fits.
 */

/** The natural cell, in px: the tab's cell since T1516b. */
export const FLOW_CELL_PX = 52;
/** The narrowest a cell shrinks to before its group loses columns. */
export const FLOW_CELL_MIN_PX = 36;
/** The widest a cell stretches to in a board that declares groups. */
export const FLOW_CELL_MAX_PX = 72;
/** A row's height, in px, at every width. */
export const FLOW_ROW_PX = FLOW_CELL_PX;
/** The gap between cells, in px. */
export const FLOW_GAP_PX = 4;
/** The gap between groups, across and down, in px. */
export const FLOW_GROUP_GAP_PX = 16;
/** The height of a group's title line, in px. */
export const FLOW_TITLE_PX = 20;

/** One item's place inside its group, in the group's own cells. */
export interface FlowItem {
  readonly key: string;
  readonly rect: BoardRect;
}

/** A group before it is laid out: its own small grid. */
export interface BoardGroup {
  readonly key: string;
  /** `null`: the controls outside every declared group (or a whole board that declares none). */
  readonly title: string | null;
  readonly columns: number;
  readonly rows: number;
  readonly items: readonly FlowItem[];
  /** Whether its cells may grow past the natural size. False for a board that declares no group. */
  readonly stretches: boolean;
  /** T2031b: the tab a declared group is on; absent, it is drawn on every tab. */
  readonly tab?: string;
}

const bottom = (items: readonly FlowItem[]): number => items.reduce((most, item) => Math.max(most, item.rect.y + item.rect.h), 0);
const right = (items: readonly FlowItem[]): number => items.reduce((most, item) => Math.max(most, item.rect.x + item.rect.w), 0);

/**
 * The board as groups, in reading order of where each starts. A declared group holds the
 * items inside its area, in cells counted from under its title; everything else is one
 * untitled group. A board that declares none is that one group, exactly as stored.
 */
export function boardGroups(board: PanelBoard): BoardGroup[] {
  const declared = board.items.flatMap((item) => (item.kind === "label" && item.area !== undefined ? [{ item, area: item.area }] : []));
  if (declared.length === 0) {
    return board.items.length === 0
      ? []
      : [{ key: "board", title: null, columns: board.columns, rows: board.rows, items: board.items.map(({ key, rect }) => ({ key, rect })), stretches: false }];
  }
  const taken = new Set<string>(declared.map(({ item }) => item.key));
  const groups: Array<{ readonly group: BoardGroup; readonly at: { readonly x: number; readonly y: number } }> = [];
  for (const { item, area } of declared) {
    const inside = board.items.filter((other) => !taken.has(other.key) && boardRectContains(area, other.rect));
    for (const member of inside) taken.add(member.key);
    groups.push({
      at: area,
      group: {
        key: item.key,
        title: item.text,
        columns: area.w,
        rows: area.h - 1,
        items: inside.map(({ key, rect }) => ({ key, rect: { ...rect, x: rect.x - area.x, y: rect.y - area.y - 1 } })),
        stretches: true,
        ...(item.tab === undefined ? {} : { tab: item.tab }),
      },
    });
  }
  const loose = board.items.filter((item) => !taken.has(item.key));
  if (loose.length > 0) {
    // Pulled to its own corner, and the rows that only held declared groups closed up.
    const left = Math.min(...loose.map((item) => item.rect.x));
    const used = [...new Set(loose.flatMap((item) => Array.from({ length: item.rect.h }, (_unused, row) => item.rect.y + row)))].sort((a, b) => a - b);
    const items = loose.map(({ key, rect }) => ({ key, rect: { ...rect, x: rect.x - left, y: used.indexOf(rect.y) } }));
    groups.push({
      at: { x: left, y: used[0] ?? 0 },
      group: { key: "loose", title: null, columns: right(items), rows: bottom(items), items, stretches: true },
    });
  }
  return groups.sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x).map(({ group }) => group);
}

/** A group where the flow put it, in px from the board's top-left. */
export interface FlowedGroup {
  readonly key: string;
  readonly title: string | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The columns it is drawn in: its own, or fewer when the container is narrower than its minimum. */
  readonly columns: number;
  readonly rows: number;
  readonly cellPx: number;
  readonly items: readonly FlowItem[];
}

export interface BoardFlow {
  readonly width: number;
  readonly height: number;
  readonly groups: readonly FlowedGroup[];
}

const widthAt = (columns: number, cellPx: number): number => columns * cellPx + (columns - 1) * FLOW_GAP_PX;
const heightOf = (group: Pick<BoardGroup, "title" | "rows">): number =>
  (group.title === null ? 0 : FLOW_TITLE_PX) + Math.max(0, group.rows * FLOW_ROW_PX + (group.rows - 1) * FLOW_GAP_PX);

/** Rule 3: the group again in at most `columns` columns, items in reading order, on the first free spot. */
function reduced(group: BoardGroup, columns: number): Pick<FlowedGroup, "columns" | "rows" | "items"> {
  const ordered = [...group.items].sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  const placed: FlowItem[] = [];
  for (const item of ordered) {
    const rect = firstFreeRect(placed.map((each) => each.rect), columns, { w: item.rect.w, h: item.rect.h });
    placed.push({ key: item.key, rect });
  }
  return { columns: Math.max(1, right(placed)), rows: bottom(placed), items: placed };
}

/**
 * The board's groups laid out in `widthPx`. A width that is not a positive number (nothing
 * measured yet, or jsdom) is unbounded: every group on one row at its natural size.
 */
export function flowBoard(groups: readonly BoardGroup[], widthPx: number): BoardFlow {
  const room = Number.isFinite(widthPx) && widthPx > 0 ? widthPx : Number.POSITIVE_INFINITY;
  // Rule 1: fill a row while the next group still fits at its natural width.
  const lines: BoardGroup[][] = [];
  let used = 0;
  for (const group of groups) {
    const natural = widthAt(group.columns, FLOW_CELL_PX);
    const line = lines.at(-1);
    if (line !== undefined && used + FLOW_GROUP_GAP_PX + natural <= room) {
      line.push(group);
      used += FLOW_GROUP_GAP_PX + natural;
    } else {
      lines.push([group]);
      used = natural;
    }
  }
  const flowed: FlowedGroup[] = [];
  let top = 0;
  let widest = 0;
  for (const line of lines) {
    const only = line.length === 1 ? line[0]! : null;
    let shapes: Array<Pick<FlowedGroup, "columns" | "rows" | "items">> = line.map((group) => ({ columns: group.columns, rows: group.rows, items: group.items }));
    if (only !== null && widthAt(only.columns, FLOW_CELL_MIN_PX) > room) {
      const fits = Math.max(1, Math.floor((room + FLOW_GAP_PX) / (FLOW_CELL_MIN_PX + FLOW_GAP_PX)));
      shapes = [reduced(only, fits)];
    }
    // Rule 2: one cell size for the row, from the room left after the gaps.
    const columns = shapes.reduce((sum, shape) => sum + shape.columns, 0);
    const gaps = (line.length - 1) * FLOW_GROUP_GAP_PX + shapes.reduce((sum, shape) => sum + (shape.columns - 1) * FLOW_GAP_PX, 0);
    const most = line.every((group) => group.stretches) ? FLOW_CELL_MAX_PX : FLOW_CELL_PX;
    const cellPx = Number.isFinite(room) ? Math.max(1, Math.min(most, Math.floor((room - gaps) / columns))) : FLOW_CELL_PX;
    let x = 0;
    let tallest = 0;
    line.forEach((group, index) => {
      const shape = shapes[index]!;
      const width = widthAt(shape.columns, cellPx);
      const height = heightOf({ title: group.title, rows: shape.rows });
      flowed.push({ key: group.key, title: group.title, x, y: top, width, height, cellPx, ...shape });
      x += width + FLOW_GROUP_GAP_PX;
      tallest = Math.max(tallest, height);
    });
    widest = Math.max(widest, x - FLOW_GROUP_GAP_PX);
    top += tallest + FLOW_GROUP_GAP_PX;
  }
  return { width: widest, height: Math.max(0, top - FLOW_GROUP_GAP_PX), groups: flowed };
}
