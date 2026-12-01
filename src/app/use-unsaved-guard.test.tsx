// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMemoryStorage, installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { installFlowStubs } from "@editor/graph-canvas/testing.tsx";
import { App } from "./app.tsx";
import { createAppRuntime } from "./app-runtime.ts";
import type { GpuStatus } from "./gpu-status.ts";
import { useUnsavedGuard } from "./use-unsaved-guard.ts";

/**
 * LEAVING WITH UNSAVED CHANGES ASKS FIRST (owner, 2026-12-01: "there is no warning when
 * closing the desktop app or the tab if there are unsaved changes in the file").
 *
 * A browser shows its "Leave site?" question exactly when the page cancels `beforeunload`,
 * so the claim is the event's `defaultPrevented`: true while the document holds work no
 * file has, false for a clean one (a prompt on every close teaches people to click through
 * it). Inside the desktop app the main process asks with its own dialog and the page must
 * not cancel the unload itself, or main's resumed close would be cancelled again.
 */

beforeAll(() => {
  installDomStubs();
  installFlowStubs();
});

const NO_GPU: GpuStatus = { kind: "unavailable", reason: "No WebGPU in this environment." };
const ACTOR = { kind: "human" as const, id: "tester", label: "Tester" };

afterEach(() => {
  cleanup();
  delete (window as Window & { loomDesktop?: unknown }).loomDesktop;
});

/** What the browser does before it unloads: a cancelable `beforeunload`. */
function leave(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("the tab asks before it closes on unsaved work", () => {
  it("a clean document leaves without a question; one edit later, leaving asks", async () => {
    const runtime = createAppRuntime({ identityStorage: null, actor: ACTOR });
    await act(async () => {
      render(
        <App
          runtime={runtime}
          storage={createMemoryStorage()}
          gpuProbe={() => Promise.resolve(NO_GPU)}
          createSnapshotStore={() => undefined}
        />,
      );
    });
    expect(leave()).toBe(false);

    await act(async () => {
      await runtime.bus.execute(
        "graph.applyPatch",
        {
          baseRevision: runtime.bus.store.getRevision(),
          operations: [{ op: "addNode", ref: "$n", type: "noise", position: { x: 200, y: 0 } }],
          label: "an edit nobody saved",
        },
        runtime.invocation,
      );
    });
    await waitFor(() => expect(leave()).toBe(true));
  });

  it("a save (the flag going clean) takes the question away again", () => {
    const { rerender } = renderHook(({ dirty }) => useUnsavedGuard(dirty), { initialProps: { dirty: true } });
    expect(leave()).toBe(true);
    rerender({ dirty: false });
    expect(leave()).toBe(false);
  });
});

describe("the desktop app asks with its own dialog", () => {
  it("the page tells the preload the flag and never cancels the unload itself", () => {
    const told: boolean[] = [];
    (window as Window & { loomDesktop?: unknown }).loomDesktop = {
      lifecycle: { setUnsaved: (unsaved: boolean) => told.push(unsaved) },
    };
    const { rerender, unmount } = renderHook(({ dirty }) => useUnsavedGuard(dirty), { initialProps: { dirty: false } });
    expect(told).toEqual([]);
    rerender({ dirty: true });
    expect(told).toEqual([true]);
    // Main resumes the close after its drain; a page that still cancelled it would loop.
    expect(leave()).toBe(false);
    rerender({ dirty: false });
    expect(told).toEqual([true, false]);
    rerender({ dirty: true });
    unmount();
    expect(told).toEqual([true, false, true, false]);
  });
});
