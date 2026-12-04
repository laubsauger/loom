// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createAppRuntime } from "./app-runtime.ts";
import { registerProjectCommands } from "./project-commands.ts";
import { useDesktopStart } from "./use-desktop-start.ts";
import type { DesktopStartHost, DesktopStartRequest } from "./use-desktop-start.ts";

/**
 * T2026b — AN UNATTENDED START NEVER REPLACES UNSAVED WORK SILENTLY.
 *
 * `project.open` with the text in hand skips the unsaved-work question (it is the restore
 * path's door), and a start then counts the recalled state as saved. So a session that came
 * back holding work no file has would be replaced and the loss hidden, with nobody at the
 * box to be asked. The start refuses, naming the project, unless the launcher was told
 * `--discard-unsaved`. Asserted on what the app does: whether the open reaches the bus.
 */

const ACTOR = { kind: "human" as const, id: "tester", label: "Tester" };
const request: DesktopStartRequest = {
  fileName: "piece.loom.json",
  text: '{"the":"piece"}',
  recalls: [],
  play: false,
  present: false,
  discardUnsaved: false,
  frameTimeoutMs: 1000,
};

function started(asked: DesktopStartRequest, unsaved: string | null) {
  const runtime = createAppRuntime({ identityStorage: null, actor: ACTOR });
  const opened: Array<{ text?: string | undefined; fileName?: string | undefined }> = [];
  const holder = registerProjectCommands(runtime.bus);
  holder.current = {
    save: () => Promise.resolve({ saved: false, fileName: null, diagnostics: [] }),
    open: (input) => {
      opened.push(input);
      // The file is refused here, so the test ends at the open: what is asked is whether it was reached.
      return Promise.resolve({ opened: false, fileName: null, diagnostics: [{ severity: "error", code: "test.refused", message: "refused by the test" }] });
    },
    create: () => Promise.resolve({ created: false, diagnostics: [] }),
  };
  const failures: string[] = [];
  let taken = false;
  const host: DesktopStartHost = {
    take: () => {
      const first = !taken;
      taken = true;
      return Promise.resolve(first ? asked : null);
    },
    showing: () => Promise.resolve(),
    failed: (message) => {
      failures.push(message);
      return Promise.resolve();
    },
  };
  renderHook(() => useDesktopStart({ runtime, bootSettled: true, unsaved: () => unsaved, host }));
  return { opened, failures };
}

afterEach(cleanup);

describe("an unattended start and unsaved work (T2026b)", () => {
  it("refuses, naming the unsaved project, and does not open the file", async () => {
    const { opened, failures } = started(request, "evening-edit.loom.json");
    await waitFor(() => expect(failures).toHaveLength(1));
    expect(failures[0]).toBe(
      '"evening-edit.loom.json" is open with unsaved changes, and opening piece.loom.json would replace them. Save or discard them in the app, or start with --discard-unsaved.',
    );
    expect(opened).toEqual([]);
  });

  it("opens over unsaved work when the launcher said to discard it", async () => {
    const { opened, failures } = started({ ...request, discardUnsaved: true }, "evening-edit.loom.json");
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(opened[0]).toEqual({ text: request.text, fileName: "piece.loom.json" });
    await waitFor(() => expect(failures).toEqual(["refused by the test"]));
  });

  it("opens a clean app without being told anything", async () => {
    const { opened } = started(request, null);
    await waitFor(() => expect(opened).toHaveLength(1));
  });
});
