import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";

import { createPhoneWrites } from "@/app/phone-writes.ts";
import { createPhoneDoor } from "@devices/phone/phone-door.ts";
import type { PhoneSet } from "@devices/phone/phone-protocol.ts";
import { buildPhoneSnapshot } from "@devices/phone/phone-snapshot.ts";
import { createDomainBus } from "@domain/commands/index.ts";
import { createGraphStore } from "@domain/graph/store.ts";
import type { InvocationContext } from "@domain/types/commands.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { controlNodeDefinitions, serializePanelBoard, type StoredBoardItem } from "@nodes/definitions/controls.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";

import { openApp } from "./app.ts";

/**
 * T2031b — A PANEL BOARD IN TABS, in a browser that lays things out, on both surfaces that
 * show a board to an operator: the Controls tab on the desk and the phone page.
 *
 * The owner, on a board of about forty groups: "still not getting things grouped in tabs ...
 * its too long". `panel-board-tabs.test.tsx` and `phone-page.test.ts` pin what a tab shows
 * and that choosing one writes nothing; neither can say that the board got SHORTER, because
 * jsdom has no boxes. This does: the chosen tab's group sits straight under the
 * always-visible one, wherever it was authored, and what is on another tab has no box.
 *
 * No GPU is needed: a board is DOM.
 *
 * `LOOM_PANEL_SHOTS=<dir>` also writes pictures of each tab, desk and phone, to be looked at
 * (a board change is looked at before it ships, not only measured).
 */

async function shot(target: Page | Locator, name: string): Promise<void> {
  const directory = process.env["LOOM_PANEL_SHOTS"];
  if (directory === undefined || directory === "") return;
  await target.screenshot({ path: join(directory, `${name}.png`) });
}

/* ------------------------------------------------------------------ the desk */

/** E81's four controls: two on every tab, one on Show, one on Looks A-M; Looks N-Z holds a note. */
const DESK_BOARD = {
  columns: 8,
  items: [
    { group: "Always", rect: { x: 0, y: 0, w: 8, h: 2 } },
    { member: "toggle_invert", rect: { x: 0, y: 1, w: 2, h: 1 } },
    { member: "button_flash", rect: { x: 2, y: 1, w: 3, h: 1 } },
    { group: "Picture", rect: { x: 0, y: 2, w: 8, h: 2 }, tab: "Show" },
    { member: "slider_heat", rect: { x: 0, y: 3, w: 4, h: 1 } },
    { group: "Warp", rect: { x: 0, y: 4, w: 8, h: 4 }, tab: "Looks A-M" },
    { member: "xypad_warp", rect: { x: 0, y: 5, w: 3, h: 3 } },
    { group: "Notes", rect: { x: 0, y: 8, w: 8, h: 2 }, tab: "Looks N-Z" },
    { label: "Nothing here yet", rect: { x: 0, y: 9, w: 4, h: 1 } },
  ],
};

async function openTabbedDesk(page: Page): Promise<void> {
  const shipped = JSON.parse(await readFile(join(process.cwd(), "examples/E81-Phone-Desk.loom.json"), "utf8")) as {
    graph: { nodes: Record<string, { parameters: Record<string, unknown> }> };
  };
  const panel = shipped.graph.nodes["panel"];
  if (panel === undefined) throw new Error("E81 no longer has its panel");
  panel.parameters["board"] = JSON.stringify(DESK_BOARD);
  await openApp(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "File", exact: true }).click();
  await page.getByTestId("project-open").click();
  await (await chooser).setFiles({ name: "tabbed-desk.loom.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(shipped)) });
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.getByRole("tab", { name: "controls" }).click();
  await expect(page.locator("[data-controls-pane] [data-board-flow]")).toBeVisible();
}

test("the Controls tab draws the chosen tab's group straight under the always-visible one, by mouse and by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openTabbedDesk(page);
  const pane = page.locator("[data-controls-pane]");
  const group = (title: string) => pane.getByRole("heading", { name: title, exact: true });
  const boardTab = (name: string) => pane.getByRole("tab", { name, exact: true });
  const item = (key: string) => pane.locator(`[data-board-item="member:${key}"]`);

  await expect(pane.getByRole("tablist", { name: "Board tabs" }).getByRole("tab")).toHaveText(["Show", "Looks A-M", "Looks N-Z"]);
  await expect(boardTab("Show")).toHaveAttribute("aria-selected", "true");
  await expect(group("Always")).toBeVisible();
  await expect(group("Picture")).toBeVisible();
  await expect(item("slider_heat")).toBeVisible();
  // On another tab: not on the page at all, so nothing to scroll past.
  await expect(group("Warp")).toHaveCount(0);
  await expect(item("xypad_warp")).toHaveCount(0);
  const under = (await group("Picture").boundingBox())!.y;
  await shot(pane, "desk-show-1600");

  await boardTab("Looks A-M").click();
  await expect(group("Warp")).toBeVisible();
  await expect(item("xypad_warp")).toBeVisible();
  await expect(group("Picture")).toHaveCount(0);
  await expect(item("toggle_invert")).toBeVisible();
  // Warp was authored two rows below Picture. Chosen, it is drawn where Picture was.
  expect((await group("Warp").boundingBox())!.y).toBeCloseTo(under, 0);
  await shot(pane, "desk-looks-a-m-1600");

  // The keyboard: the chosen tab has the focus after a click; Right goes on, Home goes back.
  await page.keyboard.press("ArrowRight");
  await expect(boardTab("Looks N-Z")).toHaveAttribute("aria-selected", "true");
  await expect(boardTab("Looks N-Z")).toBeFocused();
  await expect(group("Notes")).toBeVisible();
  await shot(pane, "desk-looks-n-z-1600");
  await page.keyboard.press("Home");
  await expect(boardTab("Show")).toHaveAttribute("aria-selected", "true");
  await expect(item("slider_heat")).toBeVisible();

  // A narrow pane: the tab bar and the board both fit it.
  await page.setViewportSize({ width: 480, height: 900 });
  const bar = (await pane.getByRole("tablist", { name: "Board tabs" }).boundingBox())!;
  const flow = (await pane.locator("[data-board-flow]").boundingBox())!;
  expect(bar.x + bar.width).toBeLessThanOrEqual(flow.x + flow.width + 0.5);
  await shot(pane, "desk-show-480");
});

/* ------------------------------------------------------------------ the phone */

const DESK: InvocationContext = { actor: { kind: "human", id: "desk" }, projectId: "panel-tabs", capabilities: [] };

/** One certificate for the file: the door mints it with openssl on first opening. */
let certDir = "";
test.beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), "loom-panel-tabs-"));
});
test.afterAll(() => {
  rmSync(certDir, { recursive: true, force: true });
});

/**
 * A show board on a real bus, published through the helper's real door, as
 * `phone-touch.spec.ts` does it: Blackout and Master on every tab; Speed and Fade on Show;
 * two looks on Looks A-M; one look with a pad on Looks N-Z.
 */
async function tabbedStage() {
  const store = createGraphStore();
  const { bus } = createDomainBus({ store, registry: createNodeRegistry(controlNodeDefinitions).view() });
  const operations: GraphPatchOperation[] = [];
  const items: StoredBoardItem[] = [];
  let row = 0;
  const group = (title: string, tab: string | null, controls: ReadonlyArray<readonly [type: string, name: string, caption: string, h?: number]>): void => {
    const height = 1 + controls.reduce((sum, control) => sum + (control[3] ?? 1), 0);
    items.push({ group: title, rect: { x: 0, y: row, w: 8, h: height }, ...(tab === null ? {} : { tab }) });
    row += 1;
    for (const [type, name, caption, h = 1] of controls) {
      operations.push({ op: "addNode", ref: `$${name}`, type, position: { x: 0, y: row * 40 }, label: name, parameters: { caption, ...(type === "slider" ? { value: 0.5 } : {}) } } as GraphPatchOperation);
      items.push({ member: name, rect: { x: 0, y: row, w: 8, h } });
      row += h;
    }
  };
  group("Always", null, [["toggle", "toggle_blackout", "Blackout"], ["slider", "slider_master", "Master"]]);
  group("Timing", "Show", [["slider", "slider_speed", "Speed"], ["slider", "slider_fade", "Fade"]]);
  group("Aurora", "Looks A-M", [["slider", "slider_aurora_glow", "Aurora glow"], ["slider", "slider_aurora_hue", "Aurora hue"]]);
  group("Ember", "Looks A-M", [["slider", "slider_ember_heat", "Ember heat"], ["slider", "slider_ember_sparks", "Ember sparks"]]);
  group("Nebula", "Looks N-Z", [["slider", "slider_nebula_depth", "Nebula depth"], ["xyPad", "xypad_nebula_drift", "Nebula drift", 4]]);
  operations.push({
    op: "addNode",
    ref: "$panel_show",
    type: "panel",
    position: { x: 400, y: 0 },
    label: "panel_show",
    parameters: { title: "Show", remote: true, board: serializePanelBoard({ columns: 8, items }) },
  } as GraphPatchOperation);
  for (const item of items) {
    if ("member" in item) operations.push({ op: "connect", source: { nodeId: `$${item.member}`, portId: "out" }, target: { nodeId: "$panel_show", portId: "controls" } } as GraphPatchOperation);
  }
  const created = await bus.execute("graph.applyPatch", { baseRevision: bus.store.getRevision(), label: "the tabbed board", operations }, DESK);
  expect(created.status).toBe("applied");

  const door = createPhoneDoor({ lanAddress: () => "127.0.0.1", port: 0, certDir, firewall: () => Promise.resolve(null) });
  const writes: PhoneSet[] = [];
  const refused: string[] = [];
  const phoneWrites = createPhoneWrites({ bus, invocation: DESK, onRefused: (_phone, reason) => refused.push(reason) });
  const state = await door.open({
    onWrite: (phone, set) => {
      writes.push(set);
      void phoneWrites.write(phone, set);
    },
    onState: () => undefined,
    onSignal: () => undefined,
  });
  if (!state.open) throw new Error(`the phone door did not open: ${state.reason}`);
  let seq = 0;
  const publish = (): void => door.publish(buildPhoneSnapshot(bus.store.getGraph(), (seq += 1)));
  publish();
  const stop = bus.store.subscribe(publish);
  return {
    url: state.url,
    writes,
    refused,
    /** What a preset, a cue or the desk does to a control: a write through the bus. */
    async drive(name: string, value: number): Promise<void> {
      const node = Object.values(bus.store.getGraph().nodes).find((each) => each.label === name);
      if (node === undefined) throw new Error(`no node named ${name}`);
      const result = await bus.execute("graph.applyPatch", { baseRevision: bus.store.getRevision(), label: "driven", operations: [{ op: "setParameters", nodeId: node.id, parameters: { value } }] }, DESK);
      expect(result.status).toBe("applied");
    },
    close(): void {
      stop();
      phoneWrites.dispose();
      door.dispose();
    },
  };
}

test("the phone draws the chosen tab under the always-visible controls, sends nothing for a tab, and a control on another tab is at Loom's value when its tab is tapped", async ({ browser }) => {
  const stage = await tabbedStage();
  // A phone: touch, a phone's viewport (the size `phone-touch.spec.ts` uses).
  const context = await browser.newContext({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(stage.url);
    const bar = page.getByRole("tablist", { name: "Board tabs" });
    const boardTab = (name: string) => bar.getByRole("tab", { name, exact: true });
    const control = (caption: string) => page.locator(".board .w").filter({ has: page.locator(".name", { hasText: new RegExp(`^${caption}$`) }) });
    const label = (text: string) => page.locator(".board .label", { hasText: new RegExp(`^${text}$`) });
    const bottom = async (locator: Locator): Promise<number> => {
      const box = (await locator.boundingBox())!;
      return box.y + box.height;
    };

    await expect(bar.getByRole("tab")).toHaveText(["Show", "Looks A-M", "Looks N-Z"]);
    await expect(boardTab("Show")).toHaveAttribute("aria-selected", "true");
    await expect(control("Master")).toBeVisible();
    await expect(control("Speed")).toBeVisible();
    await expect(control("Aurora glow")).toBeHidden();
    await expect(control("Nebula drift")).toBeHidden();
    // Thirteen authored rows of other tabs are not there to scroll through: the whole tab fits one screen.
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await shot(page, "phone-show-390");

    // While this phone is on Show, Loom drives a control on another tab.
    await stage.drive("slider_aurora_glow", 0.9);
    await boardTab("Looks A-M").tap();
    await expect(boardTab("Looks A-M")).toHaveAttribute("aria-selected", "true");
    await expect(control("Aurora glow")).toBeVisible();
    await expect(control("Aurora glow").locator(".val")).toHaveText("0.90");
    await expect(control("Speed")).toBeHidden();
    await expect(control("Master")).toBeVisible();
    // Aurora's title sits straight under Master: closed up, a gap and no more.
    const gap = (await label("Aurora").boundingBox())!.y - (await bottom(control("Master")));
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(12);
    await shot(page, "phone-looks-a-m-390");

    await boardTab("Looks N-Z").tap();
    await expect(control("Nebula drift")).toBeVisible();
    await expect(control("Aurora glow")).toBeHidden();
    const nebula = (await label("Nebula").boundingBox())!.y - (await bottom(control("Master")));
    expect(nebula).toBeGreaterThanOrEqual(0);
    expect(nebula).toBeLessThan(12);
    await shot(page, "phone-looks-n-z-390");

    // Three tabs looked at: nothing was sent, nothing was refused, and the page said nothing.
    expect(stage.writes).toEqual([]);
    expect(stage.refused).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    stage.close();
  }
});
