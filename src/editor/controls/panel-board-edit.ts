import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { incomingEdgesInOrder } from "@domain/graph/edge-order.ts";
import type { BankCatalogue } from "@domain/presets/bank-view.ts";
import {
  BOARD_GROUP_MINIMUM,
  BOARD_MAX_COLUMNS,
  boardRectContains,
  joinsBoardByName,
  switchesOnBoard,
  PANEL_INPUT,
  boardDefaultSize,
  boardMemberSize,
  boardMinimumSize,
  boardRectsOverlap,
  controlNameOf,
  serializePanelBoard,
  storedBoardOf,
  type BoardRect,
  type CellSize,
  type PanelBoard,
  type PanelBoardItem,
  type StoredBoard,
  type StoredBoardItem,
} from "@nodes/definitions/controls.ts";

/**
 * T1516b — WHAT AN EDIT GESTURE ON A PANEL BOARD WRITES, as pure functions: the board in,
 * the next stored board (or a refusal) out. The Controls tab's edit mode calls these and
 * sends the answer through the bus as ONE patch (`boardOperations`), so every move, resize,
 * label and column change is one undo step.
 *
 * Every answer is the WHOLE derived board written back (`storedBoardOf`): an item that was
 * still flowing gets pinned where it is drawn, so editing one control never makes another
 * jump, and an item whose widget was unwired leaves storage here.
 *
 * ## The no-overlap rule: REFUSE
 *
 * A move or resize whose rect would cover another item, leave the board's columns, or
 * shrink below the item's minimum is refused — `null`, nothing written, the control stays
 * where it was. Pushing the neighbours aside was the alternative; it can cascade down the
 * board and move things the owner did not touch, which on a performance surface is worse
 * than a drop that does not take. The drag shows the refusal before the drop does.
 */

const sameRect = (a: BoardRect, b: BoardRect): boolean => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

const typeOf = (item: PanelBoardItem): string | null => (item.kind === "widget" ? item.node.type : null);

/** A group's whole area, when the item is a group's title (T1866b). */
const areaOf = (item: PanelBoardItem): BoardRect | undefined => (item.kind === "label" ? item.area : undefined);

/** The rect a gesture moves and sizes: a group's AREA, any other item's own rect. */
export const boardEditRect = (item: PanelBoardItem): BoardRect => areaOf(item) ?? item.rect;

/**
 * T1866b — the board with a group's area set to `area`: its title follows, and the items
 * inside it move by what the area moved. `null` when the item is not a group.
 */
function withGroupArea(board: PanelBoard, key: string, area: BoardRect): PanelBoardItem[] | null {
  const group = board.items.find((each) => each.key === key);
  const from = group === undefined ? undefined : areaOf(group);
  if (group === undefined || from === undefined) return null;
  const dx = area.x - from.x;
  const dy = area.y - from.y;
  return board.items.map((item): PanelBoardItem => {
    if (item.key === key && item.kind === "label") return { ...item, rect: { x: area.x, y: area.y, w: area.w, h: 1 }, area };
    if (areaOf(item) !== undefined || !boardRectContains(from, item.rect) || (dx === 0 && dy === 0)) return item;
    return { ...item, rect: { ...item.rect, x: item.rect.x + dx, y: item.rect.y + dy } };
  });
}

/**
 * Did the items a gesture `touched` land legally: inside the columns, on no other item, no
 * two groups sharing a cell, and no item across a group's edge (wholly in, or wholly out)?
 * A group's title is its top row, so "on no other item" keeps that row clear. Only what the
 * gesture touched is judged, so a hand-written board that already breaks a rule elsewhere
 * can still be arranged.
 */
function boardHolds(items: readonly PanelBoardItem[], columns: number, touched: ReadonlySet<number>): boolean {
  const crosses = (area: BoardRect, rect: BoardRect): boolean => boardRectsOverlap(area, rect) && !boardRectContains(area, rect);
  for (const index of touched) {
    const item = items[index]!;
    const rect = boardEditRect(item);
    const area = areaOf(item);
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > columns) return false;
    for (const [at, other] of items.entries()) {
      if (at === index) continue;
      if (boardRectsOverlap(item.rect, other.rect)) return false;
      const otherArea = areaOf(other);
      if (area !== undefined && otherArea !== undefined && boardRectsOverlap(area, otherArea)) return false;
      if (area !== undefined && otherArea === undefined && crosses(area, other.rect)) return false;
      if (area === undefined && otherArea !== undefined && crosses(otherArea, item.rect)) return false;
    }
  }
  return true;
}

/**
 * Would `rect` be a legal place for the item `key`: inside the columns, big enough, on
 * nothing else? T1866b: for a group, `rect` is its AREA and its controls move with it; for
 * anything else, a rect that crosses a group's edge is refused (in or out, not both).
 */
export function boardRectFits(board: PanelBoard, key: string, rect: BoardRect): boolean {
  const item = board.items.find((each) => each.key === key);
  if (item === undefined) return false;
  const group = areaOf(item) !== undefined;
  const minimum = group ? BOARD_GROUP_MINIMUM : boardMinimumSize(typeOf(item));
  if (rect.w < minimum.w || rect.h < minimum.h) return false;
  const next = group ? withGroupArea(board, key, rect) : board.items.map((each) => (each.key === key ? { ...each, rect } : each));
  if (next === null) return false;
  // A group that shrank must still hold what it held.
  if (group && !board.items.every((each, index) => !boardRectContains(areaOf(item)!, each.rect) || boardRectContains(rect, next[index]!.rect))) return false;
  const touched = new Set(next.flatMap((each, index) => (each === board.items[index] ? [] : [index])));
  return boardHolds(next, board.columns, touched);
}

/** The item `key` moved or resized to `rect` (a group: its area); `null` when refused or when nothing changed. */
export function boardWithRect(board: PanelBoard, key: string, rect: BoardRect): StoredBoard | null {
  const item = board.items.find((each) => each.key === key);
  if (item === undefined || sameRect(boardEditRect(item), rect) || !boardRectFits(board, key, rect)) return null;
  const moved = withGroupArea(board, key, rect);
  if (moved !== null) return storedBoardOf({ ...board, items: moved });
  const stored = storedBoardOf(board);
  return { ...stored, items: stored.items.map((entry, index) => (board.items[index]!.key === key ? { ...entry, rect } : entry)) };
}

/**
 * The first spot, row-major, where an item of `size` is legal: on nothing, and not across a
 * group's edge. `apart` (a new group) also keeps it clear of every group's area.
 */
function firstBoardRect(board: PanelBoard, size: CellSize, apart = false): BoardRect {
  const w = Math.min(board.columns, size.w);
  const areas = board.items.flatMap((item) => (areaOf(item) === undefined ? [] : [areaOf(item)!]));
  for (let y = 0; ; y += 1) {
    for (let x = 0; x + w <= board.columns; x += 1) {
      const rect = { x, y, w, h: size.h };
      if (board.items.some((item) => boardRectsOverlap(rect, item.rect))) continue;
      if (areas.some((area) => boardRectsOverlap(area, rect) && (apart || !boardRectContains(area, rect)))) continue;
      return rect;
    }
  }
}

/** The size a new group lands at: four cells across, its title and two rows. */
const NEW_GROUP_SIZE: CellSize = { w: 4, h: 3 };

/** T1866b — a new group in the first spot clear of everything; its key is the one the next derivation gives it. */
export function boardWithGroup(board: PanelBoard, title: string): { readonly stored: StoredBoard; readonly key: string } {
  const stored = storedBoardOf(board);
  const rect = firstBoardRect(board, NEW_GROUP_SIZE, true);
  const groups = board.items.filter((item) => areaOf(item) !== undefined).length;
  return { stored: { ...stored, items: [...stored.items, { group: title, rect }] }, key: `group:${String(groups)}` };
}

/** A new text label in the first free spot; its key is the one the next derivation gives it. */
export function boardWithLabel(board: PanelBoard, text: string): { readonly stored: StoredBoard; readonly key: string } {
  const stored = storedBoardOf(board);
  const rect = firstBoardRect(board, boardDefaultSize(null));
  const labels = board.items.filter((item) => item.kind === "label" && item.area === undefined).length;
  return { stored: { ...stored, items: [...stored.items, { label: text, rect }] }, key: `label:${String(labels)}` };
}

/**
 * T1501b — a bank, a layer or a cue list JOINS the board: an item naming it, in the first
 * free spot at the size the node asks for (`boardMemberSize`). `null` when it is not one of
 * those kinds or the board already shows it — for these nodes the item IS the membership.
 *
 * T1541b: a look's instance joins the same way, as its bank's strip (`joinsBoardByName`),
 * which only the catalogue can tell.
 */
export function boardWithMember(board: PanelBoard, node: GraphNode, catalogue?: BankCatalogue): StoredBoard | null {
  // T1771b: and any other node, as its on/off switch.
  if (!joinsBoardByName(node, catalogue) && !switchesOnBoard(node, catalogue)) return null;
  if (board.items.some((item) => item.kind === "widget" && item.node.id === node.id)) return null;
  const stored = storedBoardOf(board);
  const rect = firstBoardRect(board, boardMemberSize(node, catalogue));
  return { ...stored, items: [...stored.items, { member: controlNameOf(node), rect }] };
}

/** A label's text, or a group's title, changed; `null` when it is neither or the text is the same. */
export function boardWithLabelText(board: PanelBoard, key: string, text: string): StoredBoard | null {
  const item = board.items.find((each) => each.key === key);
  if (item?.kind !== "label" || item.text === text) return null;
  const stored = storedBoardOf(board);
  // T2031b: a renamed group stays on its tab.
  const renamed: StoredBoardItem =
    item.area !== undefined ? { group: text, rect: item.area, ...(item.tab === undefined ? {} : { tab: item.tab }) } : { label: text, rect: item.rect };
  return { ...stored, items: stored.items.map((entry, index) => (board.items[index]!.key === key ? renamed : entry)) };
}

/**
 * T2031b — a group put on the tab named `tab`, or (an empty name) on every tab. A tab exists
 * while a group names it, so this is also how a tab is made, renamed group by group, and
 * removed. `null` when the item is not a group or is on that tab already.
 */
export function boardWithGroupTab(board: PanelBoard, key: string, tab: string): StoredBoard | null {
  const item = board.items.find((each) => each.key === key);
  const name = tab.trim();
  if (item?.kind !== "label" || item.area === undefined || (item.tab ?? "") === name) return null;
  const stored = storedBoardOf(board);
  const moved: StoredBoardItem = { group: item.text, rect: item.area, ...(name === "" ? {} : { tab: name }) };
  return { ...stored, items: stored.items.map((entry, index) => (board.items[index]!.key === key ? moved : entry)) };
}

/** The board without the item `key`. */
export function boardWithout(board: PanelBoard, key: string): StoredBoard {
  const stored = storedBoardOf(board);
  return { ...stored, items: stored.items.filter((_entry, index) => board.items[index]!.key !== key) };
}

/**
 * The board at a new column count. Refused (`null`) when an item would fall outside it —
 * narrowing never moves the owner's controls — and outside 1…`BOARD_MAX_COLUMNS`.
 */
export function boardWithColumns(board: PanelBoard, columns: number): StoredBoard | null {
  if (!Number.isInteger(columns) || columns < 1 || columns > BOARD_MAX_COLUMNS || columns === board.columns) return null;
  if (board.items.some((item) => boardEditRect(item).x + boardEditRect(item).w > columns)) return null;
  return { ...storedBoardOf(board), columns };
}

/** The ONE write every board gesture makes. */
export function boardOperations(panelId: NodeId, stored: StoredBoard): GraphPatchOperation[] {
  return [{ op: "setParameters", nodeId: panelId, parameters: { board: serializePanelBoard(stored) } }];
}

/**
 * "Remove from panel": the widget's wires into the Panel's Controls are cut and its rect
 * leaves the board, in ONE patch — one undo brings both back. The widget node stays.
 *
 * T1501b: a bank, a layer or a cue list has no wire — its item was the membership — so
 * removing it is the board write alone.
 */
export function removeFromPanelOperations(
  graph: Pick<GraphDocument, "nodes" | "edges">,
  panelId: NodeId,
  board: PanelBoard,
  key: string,
): GraphPatchOperation[] {
  const item = board.items.find((each) => each.key === key);
  if (item?.kind !== "widget") return [];
  const edgeIds = incomingEdgesInOrder(graph, panelId, PANEL_INPUT)
    .filter((edge) => edge.source.nodeId === item.node.id)
    .map((edge) => edge.id);
  return [...(edgeIds.length === 0 ? [] : [{ op: "disconnect" as const, edgeIds }]), ...boardOperations(panelId, boardWithout(board, key))];
}
