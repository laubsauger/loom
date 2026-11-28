import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";

import { openApp } from "./app.ts";

/**
 * T1866b — A PANEL BOARD FITS THE PANE IT IS IN, in a browser that lays things out.
 *
 * The owner: "could we make controls responsive so columns and groups etc would adjust to
 * available space". `board-flow.test.ts` pins the arithmetic and `panel-board.test.tsx` that
 * the Controls tab runs it on a resize; neither can say what a person SEES, because jsdom
 * has no boxes. This does: at three window widths every control on the board has a box, the
 * box is inside the pane, and no two boxes share a pixel. The groups share a row where the
 * pane has room and stack where it does not.
 *
 * The document is E81 Phone Desk with its board rewritten into two groups. No GPU is needed:
 * the board is DOM.
 *
 * `LOOM_PANEL_SHOTS=<dir>` also writes a picture of the Controls tab at each width, to be
 * looked at (a board change is looked at before it ships, not only measured).
 */

const BOARD = {
  columns: 16,
  items: [
    { group: "Picture", rect: { x: 0, y: 0, w: 6, h: 3 } },
    { member: "slider_heat", rect: { x: 0, y: 1, w: 4, h: 1 } },
    { member: "toggle_invert", rect: { x: 4, y: 1, w: 2, h: 1 } },
    { member: "button_flash", rect: { x: 0, y: 2, w: 3, h: 1 } },
    { group: "Warp", rect: { x: 6, y: 0, w: 4, h: 4 } },
    { member: "xypad_warp", rect: { x: 6, y: 1, w: 3, h: 3 } },
  ],
};

async function openGroupedDesk(page: Page, board: unknown): Promise<void> {
  const shipped = JSON.parse(await readFile(join(process.cwd(), "examples/E81-Phone-Desk.loom.json"), "utf8")) as {
    graph: { nodes: Record<string, { parameters: Record<string, unknown> }> };
  };
  const panel = shipped.graph.nodes["panel"];
  if (panel === undefined) throw new Error("E81 no longer has its panel");
  panel.parameters["board"] = JSON.stringify(board);
  await openApp(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByTestId("project-open").click();
  await (await chooser).setFiles({ name: "grouped-desk.loom.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(shipped)) });
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.getByRole("tab", { name: "controls" }).click();
  await expect(page.locator("[data-controls-pane] [data-board-flow]")).toBeVisible();
}

interface Box {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

async function boxesOf(page: Page, selector: string, attribute: string): Promise<Box[]> {
  return page.locator(`[data-controls-pane] ${selector}`).evaluateAll(
    (elements, name) =>
      elements.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { name: element.getAttribute(name) ?? "", x, y, width, height };
      }),
    attribute,
  );
}

const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;

/** Every control has a box inside the board's own width, and no two are drawn on each other. */
async function expectSound(page: Page, count: number): Promise<void> {
  const flow = await page.locator("[data-controls-pane] [data-board-flow]").boundingBox();
  if (flow === null) throw new Error("the board has no box");
  const items = await boxesOf(page, "[data-board-item]", "data-board-item");
  expect(items.map((item) => item.name).sort()).toHaveLength(count);
  for (const item of items) {
    expect(item.width, `${item.name} has no width`).toBeGreaterThan(0);
    expect(item.x, `${item.name} starts left of the board`).toBeGreaterThanOrEqual(flow.x - 0.5);
    expect(item.x + item.width, `${item.name} runs past the pane`).toBeLessThanOrEqual(flow.x + flow.width + 0.5);
  }
  for (const [index, a] of items.entries()) {
    for (const b of items.slice(index + 1)) expect(overlap(a, b), `${a.name} is drawn on ${b.name}`).toBe(false);
  }
}

async function shot(page: Page, name: string): Promise<void> {
  const directory = process.env["LOOM_PANEL_SHOTS"];
  if (directory === undefined || directory === "") return;
  await page.locator("[data-controls-pane]").screenshot({ path: join(directory, `${name}.png`) });
}

const WIDE = { width: 1600, height: 900 } as const;

for (const [name, viewport] of [
  ["wide", WIDE],
  ["half", { width: 900, height: 900 }],
  ["narrow", { width: 480, height: 900 }],
] as const) {
  test(`a grouped board is whole and nothing overlaps at ${name} width`, async ({ page }) => {
    // Opened wide and then resized: the board follows a pane that changes under it.
    await page.setViewportSize(WIDE);
    await openGroupedDesk(page, BOARD);
    await page.setViewportSize(viewport);
    await expectSound(page, 4);
    const groups = await boxesOf(page, "[data-board-group]", "data-board-group");
    expect(groups).toHaveLength(2);
    const [picture, warp] = groups as [Box, Box];
    const flow = await page.locator("[data-controls-pane] [data-board-flow]").boundingBox();
    if (flow === null) throw new Error("the board has no box");
    // 348 px of Picture, a 16 px gap and 220 px of Warp at natural cells: side by side from 584 px.
    if (flow.width >= 584) {
      expect(warp.y).toBeCloseTo(picture.y, 0);
      expect(warp.x).toBeGreaterThanOrEqual(picture.x + picture.width);
    } else {
      expect(warp.x).toBeCloseTo(picture.x, 0);
      expect(warp.y).toBeGreaterThanOrEqual(picture.y + picture.height);
    }
    await shot(page, `grouped-${name}-${String(Math.round(flow.width))}px`);
  });
}

test("the shipped E81 board, which declares no group, is whole at a narrow width too", async ({ page }) => {
  await page.setViewportSize(WIDE);
  const shipped = JSON.parse(await readFile(join(process.cwd(), "examples/E81-Phone-Desk.loom.json"), "utf8")) as {
    graph: { nodes: Record<string, { parameters: Record<string, unknown> }> };
  };
  await openGroupedDesk(page, JSON.parse(String(shipped.graph.nodes["panel"]?.parameters["board"])));
  await page.setViewportSize({ width: 480, height: 900 });
  const items = await boxesOf(page, "[data-board-item]", "data-board-item");
  await expectSound(page, items.length);
  const flow = await page.locator("[data-controls-pane] [data-board-flow]").boundingBox();
  await shot(page, `e81-flat-narrow-${String(Math.round(flow?.width ?? 0))}px`);
});

test("and at a wide width it is the fixed 52 px grid it shipped as", async ({ page }) => {
  await page.setViewportSize(WIDE);
  const shipped = JSON.parse(await readFile(join(process.cwd(), "examples/E81-Phone-Desk.loom.json"), "utf8")) as {
    graph: { nodes: Record<string, { parameters: Record<string, unknown> }> };
  };
  await openGroupedDesk(page, JSON.parse(String(shipped.graph.nodes["panel"]?.parameters["board"])));
  const grid = page.locator('[data-controls-pane] [data-panel-board="tab"]');
  await expect(grid).toHaveCount(1);
  expect(await grid.evaluate((element) => (element as HTMLElement).style.gridTemplateColumns)).toBe("repeat(8, 52px)");
  // Every item is drawn at the cell the document stores for it.
  const places = await page.locator("[data-controls-pane] [data-board-item]").evaluateAll((elements) =>
    elements.map((element) => [element.getAttribute("data-rect"), element.getAttribute("data-flow-rect")]),
  );
  for (const [stored, drawn] of places) expect(drawn).toBe(stored);
  const flow = await page.locator("[data-controls-pane] [data-board-flow]").boundingBox();
  await shot(page, `e81-flat-wide-${String(Math.round(flow?.width ?? 0))}px`);
});
