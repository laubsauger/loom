import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { APP_VIEWPORT, addNode, connect, fitAll, modKey, moveNode, openApp, selectNode } from "./app.ts";

/**
 * T1919b — Perform, and the viewer's independence from a tile's switch, in the real app.
 *
 * The owner's fur network ran at 16 to 20 frames a second with the graph on screen and 45
 * with node previews off: the editor's own pictures were more than half the frame, and no
 * switch stopped them short of turning every tile off one by one (which blanked the
 * viewer on the Output). What is checked here is what they would see and what the GPU is
 * asked for: the render passes the page begins are counted in the page, the way the
 * investigation's driver counted them.
 *
 * GPU LANE ONLY (`playwright.config.ts` routes it by basename): a plan is installed, and a
 * tile drawn, only on a real adapter.
 */
test.use({ viewport: APP_VIEWPORT });

/** Counts the render passes the page begins, from before the app's first module runs. */
async function countRenderPasses(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const counter = ((window as unknown as { __passes: { count: number } }).__passes = { count: 0 });
    if (typeof GPUCommandEncoder === "undefined") return;
    const original = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (...args) {
      counter.count += 1;
      return original.apply(this, args);
    };
  });
}

/** Render passes begun over `ms` of wall time. */
async function passesOver(page: Page, ms: number): Promise<number> {
  const before = await page.evaluate(() => (window as unknown as { __passes: { count: number } }).__passes.count);
  await page.waitForTimeout(ms);
  return (await page.evaluate(() => (window as unknown as { __passes: { count: number } }).__passes.count)) - before;
}

/** Noise into an Output, laid out side by side and playing. */
async function playingNoise(page: Page): Promise<{ noise: string; output: string }> {
  await openApp(page);
  const noise = await addNode(page, "generator", "Noise");
  const output = await addNode(page, "output", "Output");
  await moveNode(page, output, 420, 0);
  await fitAll(page);
  await connect(page, { nodeId: noise, portId: "out" }, { nodeId: output, portId: "input" });
  await expect(page.getByTestId("viewer-picture")).toBeVisible({ timeout: 15_000 });
  const toggle = page.getByRole("button", { name: /^(Play|Pause)$/ });
  if ((await toggle.getAttribute("aria-label")) === "Play") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "Pause");
  return { noise, output };
}

test("Perform holds the tiles and says so; the output keeps rendering; the graph stays editable", async ({ page }) => {
  await countRenderPasses(page);
  await playingNoise(page);
  const button = page.getByTestId("perform-mode");
  const surface = page.getByTestId("node-preview-surface");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(surface).not.toHaveAttribute("data-held", "true");

  /* Playing, with two tiles on screen: the frame's own passes and the tiles'. */
  await page.waitForTimeout(1000);
  const withTiles = await passesOver(page, 2000);
  expect(withTiles).toBeGreaterThan(0);

  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await expect(surface).toHaveAttribute("data-held", "true");
  /* Each tile says it is held, at its corner. */
  await expect(page.locator('[data-testid^="preview-camera-note-"]')).toHaveCount(2);
  await expect(page.locator('[data-testid^="preview-camera-note-"]').first()).toHaveText("paused");

  await page.waitForTimeout(500);
  const held = await passesOver(page, 2000);
  /* The output is still rendered and presented: passes go on. */
  expect(held).toBeGreaterThan(0);
  /* And the tiles' share is gone. Each preview tick was two refreshes and a composite of two
     tiles; over two seconds that is far more than the frame-rate noise between two windows,
     so the held count is under four fifths of the count with tiles. */
  expect(held).toBeLessThan(withTiles * 0.8);

  /* The graph is still edited under held tiles: a third node lands. (It lands on the first
     Noise, so its corner mark is the one a covered tile does not show, T1655b.) */
  await addNode(page, "generator", "Noise");
  await expect(page.locator(".react-flow__node")).toHaveCount(3);

  /* The key is the same command: off again, and the tiles draw. */
  const mod = await modKey(page);
  await page.keyboard.press(`${mod}+Alt+KeyO`);
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(surface).not.toHaveAttribute("data-held", "true");
  await expect(page.locator('[data-testid^="preview-camera-note-"]')).toHaveCount(0);
});

test("an Output whose tile is switched off is still the viewer's picture; an intermediate node's is not, and the sentence names the key", async ({ page }) => {
  const { noise, output } = await playingNoise(page);

  /* D on the Output: its tile goes, the viewer keeps the picture the plan draws anyway. */
  await selectNode(page, output);
  await page.keyboard.press("d");
  await expect(page.getByTestId("viewer-picture")).toBeVisible();
  await expect(page.getByTestId("viewer-preview-off")).toHaveCount(0);

  /* The Noise, sent to the viewer with its tile off: nothing keeps its target, so the
     viewer says why, and names the key that the keymap binds. */
  await selectNode(page, noise);
  await page.keyboard.press("d");
  await page.keyboard.press("v");
  await expect(page.getByTestId("viewer-preview-off")).toHaveText("Preview is off for this node (D on the node re-enables)");
});
