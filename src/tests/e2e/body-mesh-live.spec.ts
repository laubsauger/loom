import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { buildProjectFile } from "@domain/project/project-file.ts";
import { document, edge, graph, named, settings } from "@/examples/documents/builders.ts";
import { startFakeHmrStudio, type FakeHmrStudio } from "@/devices/hmr-studio.fixture.ts";
import { APP_VIEWPORT, openApp } from "./app.ts";

/**
 * T1891b — THE PAGE DIALS HMR STUDIO ITSELF. A fake bridge (`devices/hmr-studio.fixture.ts`)
 * on a loopback port streams a square; the real app opens a document whose Body Mesh In
 * names it, connects from the page, measures the stream (the node is re-sized through the
 * bus), uploads each sample into its buffers and draws it. Then the bridge goes away: the
 * picture keeps the last pose and the problems list says why the body stopped.
 *
 * GPU LANE ONLY (`playwright.config.ts` routes it by basename): a plan is installed, and a
 * picture drawn, only on a real adapter.
 */
test.use({ viewport: APP_VIEWPORT });

const FACES = [0, 1, 2, 0, 2, 3];
const SQUARE: Array<[number, number, number]> = [[-0.5, -0.5, 0], [0.5, -0.5, 0], [0.5, 0.5, 0], [-0.5, 0.5, 0]];

/** The share of the viewer's picture that is lit. */
async function litShare(page: Page): Promise<number> {
  const shot = await page.getByTestId("viewer-canvas").screenshot();
  return page.evaluate(async (base64) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const copy = window.document.createElement("canvas");
    copy.width = image.naturalWidth;
    copy.height = image.naturalHeight;
    const context = copy.getContext("2d", { willReadFrequently: true });
    if (context === null) throw new Error("No 2D context for screenshot decoding");
    context.drawImage(image, 0, 0);
    const data = context.getImageData(0, 0, copy.width, copy.height).data;
    let lit = 0;
    for (let index = 0; index < data.length; index += 4) if (Math.max(data[index]!, data[index + 1]!, data[index + 2]!) > 96) lit += 1;
    return lit / (data.length / 4);
  }, shot.toString("base64"));
}

test("T1891b: the page streams a body from HMR Studio's bridge, draws it, and holds it when the bridge goes", async ({ page }) => {
  const fake: FakeHmrStudio = await startFakeHmrStudio({ faces: FACES });
  let streaming = true;
  // The bridge answers every pull, as HMR Studio does while someone is in view.
  void (async () => {
    while (streaming) await fake.send([{ trackId: 1, joints: [[0, 0, 0]], vertices: SQUARE }]);
  })();
  let closed = false;
  try {
    const project = document(
      "body-live",
      "Body live",
      settings({ outputResolution: { width: 640, height: 360 } }),
      graph(
        [
          named("live", "bodyMeshIn", [0, 0], { url: fake.url, recenter: "off" }),
          named("splat", "renderPoints", [320, 0], { count: 4, sizePixels: 24 }),
          named("stage", "output", [640, 0]),
        ],
        [edge("e0", ["body_live", "out"], ["points_splat", "points"]), edge("e1", ["points_splat", "out"], ["output_stage", "input"])],
      ),
    );
    const file = buildProjectFile({ document: project, now: () => project.updatedAt });
    await openApp(page);
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "File", exact: true }).click();
    await page.getByTestId("project-open").click();
    await (await chooser).setFiles({ name: "body-live.loom.json", mimeType: "application/json", buffer: Buffer.from(file.text) });
    const toggle = page.getByRole("button", { name: /^(Play|Pause)$/ });
    if ((await toggle.getAttribute("aria-label")) === "Play") await toggle.click();

    // Pulled: the page asks for frame after frame.
    await expect.poll(() => fake.pulls(), { message: "the page never pulled a frame" }).toBeGreaterThan(10);
    // Drawn: the square's four corners light the picture.
    await expect.poll(() => litShare(page), { message: "the streamed body never reached the picture", timeout: 15_000 }).toBeGreaterThan(0.002);

    // The bridge goes away.
    streaming = false;
    closed = true;
    await fake.close();
    await page.getByRole("tab", { name: /problems/ }).click();
    await expect(page.getByRole("tabpanel", { name: "problems" })).toContainText('Body Mesh In "body_live"');
    // Held, not zeroed: the last pose is still drawn.
    await page.waitForTimeout(500);
    expect(await litShare(page)).toBeGreaterThan(0.002);
  } finally {
    streaming = false;
    if (!closed) await fake.close();
  }
});
