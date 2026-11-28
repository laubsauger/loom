import { describe, expect, it } from "vitest";
import { createMemoryStorage } from "@ui/testing/install-dom-stubs.ts";
import {
  VIEWER_PINS_STORAGE_KEY,
  VIEWER_PIN_PROJECT_CAP,
  forgetViewerPins,
  readViewerPin,
  viewerPinProject,
  writeViewerPin,
} from "./viewer-pins.ts";

/**
 * §T1865b — what the store promises a viewer. The reload itself is gated through the real
 * app in `tests/integration/viewer-pin-boundary.test.tsx`; these are the rules a reload
 * cannot reach in one sitting: the bound, the project boundary, and two windows.
 */
describe("viewer pins (T1865b)", () => {
  const A = viewerPinProject({ projectId: "local", name: "Reaction Diffusion" });
  const B = viewerPinProject({ projectId: "local", name: "Audio Reaction Diffusion" });

  it("keeps two projects that share an id apart by name (examples are restamped to one id)", () => {
    const storage = createMemoryStorage();
    writeViewerPin(A, "viewer-9", "rd:out", storage);
    expect(readViewerPin(A, "viewer-9", storage)).toBe("rd:out");
    expect(readViewerPin(B, "viewer-9", storage)).toBeNull();
  });

  it("a write from one window does not erase what another window wrote", () => {
    // Two windows share the storage and hold no copy of it between writes.
    const storage = createMemoryStorage();
    writeViewerPin(A, "viewer-9", "rd:out", storage);
    writeViewerPin(B, "viewer-9", "blur:out", storage);
    writeViewerPin(A, "viewer-14", "noise:out", storage);
    expect(readViewerPin(A, "viewer-9", storage)).toBe("rd:out");
    expect(readViewerPin(A, "viewer-14", storage)).toBe("noise:out");
    expect(readViewerPin(B, "viewer-9", storage)).toBe("blur:out");
  });

  it("drops the project written longest ago beyond the cap, and keeps one that was written again", () => {
    const storage = createMemoryStorage();
    const project = (index: number) => viewerPinProject({ projectId: `p${index}`, name: "n" });
    for (let index = 0; index < VIEWER_PIN_PROJECT_CAP; index += 1) writeViewerPin(project(index), "viewer-9", "a:out", storage);
    // Project 0 is used again, so project 1 is now the oldest.
    writeViewerPin(project(0), "viewer-9", "b:out", storage);
    writeViewerPin(project(VIEWER_PIN_PROJECT_CAP), "viewer-9", "a:out", storage);
    expect(readViewerPin(project(0), "viewer-9", storage)).toBe("b:out");
    expect(readViewerPin(project(1), "viewer-9", storage)).toBeNull();
    expect(readViewerPin(project(2), "viewer-9", storage)).toBe("a:out");
    expect(readViewerPin(project(VIEWER_PIN_PROJECT_CAP), "viewer-9", storage)).toBe("a:out");
  });

  it("forgets a closed tab in every project and leaves the other tabs", () => {
    const storage = createMemoryStorage();
    writeViewerPin(A, "viewer-9", "rd:out", storage);
    writeViewerPin(A, "viewer-14", "noise:out", storage);
    writeViewerPin(B, "viewer-14", "blur:out", storage);
    forgetViewerPins(["viewer-14"], storage);
    expect(readViewerPin(A, "viewer-9", storage)).toBe("rd:out");
    expect(readViewerPin(A, "viewer-14", storage)).toBeNull();
    expect(readViewerPin(B, "viewer-14", storage)).toBeNull();
  });

  it("picking nothing forgets the entry, and an empty record leaves no key behind", () => {
    const storage = createMemoryStorage();
    writeViewerPin(A, "viewer-9", "rd:out", storage);
    writeViewerPin(A, "viewer-9", null, storage);
    expect(readViewerPin(A, "viewer-9", storage)).toBeNull();
    expect(storage.getItem(VIEWER_PINS_STORAGE_KEY)).toBeNull();
  });

  it("reads a corrupt record as nothing remembered", () => {
    const storage = createMemoryStorage({ [VIEWER_PINS_STORAGE_KEY]: "{not json" });
    expect(readViewerPin(A, "viewer-9", storage)).toBeNull();
    writeViewerPin(A, "viewer-9", "rd:out", storage);
    expect(readViewerPin(A, "viewer-9", storage)).toBe("rd:out");
  });
});
