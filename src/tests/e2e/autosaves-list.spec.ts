import { expect, test } from "@playwright/test";
import { addNode, openApp } from "./app.ts";

/**
 * T1884b — an autosave that the launch banner no longer offers is still reachable.
 *
 * Through the real app and the real IndexedDB ring: two edits a few seconds apart leave two
 * snapshots, the file menu lists both, and opening the OLDER one brings back the document as
 * it was then. That older snapshot is the one the banner could never offer again.
 */
test("file, Autosaves… lists the stored snapshots and opens an older one", async ({ page }, testInfo) => {
  await openApp(page);
  const first = await addNode(page, "generator", "Solid");
  // The ring writes after a pause in editing; the list is read from storage, so wait for the write.
  const list = async (): Promise<number> => {
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByTestId("project-autosaves").click();
    const dialog = page.getByTestId("autosaves-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Reading…")).toHaveCount(0);
    const count = await dialog.getByRole("button", { name: /revision \d+/ }).count();
    if (count < 2) await page.keyboard.press("Escape");
    return count;
  };
  await expect.poll(list, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
  await page.keyboard.press("Escape");

  const second = await addNode(page, "generator", "Noise");
  await expect.poll(list, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);

  const dialog = page.getByTestId("autosaves-dialog");
  await page.screenshot({ path: testInfo.outputPath("autosaves-dialog.png") });
  const rows = dialog.getByRole("button", { name: /revision \d+/ });
  // Newest first: the last row is the oldest snapshot, written before the second node existed.
  await rows.last().click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(`[data-id="${first}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-id="${second}"]`)).toHaveCount(0);
});
