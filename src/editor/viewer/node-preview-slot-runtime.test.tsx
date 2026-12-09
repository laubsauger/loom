// @vitest-environment jsdom
import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ReactFlowProvider } from "@xyflow/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { installFlowStubs } from "@editor/graph-canvas/testing.tsx";
import type { NodeId } from "@domain/types/ids.ts";
import { createNodeRuntimeStore } from "@editor/graph-canvas/node-runtime.ts";
import { NodePreviewSlot } from "./node-preview-slot.tsx";
import { createPreviewSlotBounds } from "./preview-slot-bounds.ts";

/**
 * T2082b — A NODE'S GPU TIME TICKING IS NOT A REASON TO RENDER ITS PREVIEW SLOT.
 *
 * The slot draws one thing from the node's runtime slice: `preview` (which output, its
 * state, its size). It subscribed to the whole slice, so it rendered whenever any field
 * moved, and `gpuMs` moves ten times a second on every node whose pass is timed: 476 slot
 * renders in 10 s on the show document with nobody touching it, each with its tooltip.
 *
 * The REAL store and the real slot; React's own profiler counts the commits under it.
 */
beforeAll(() => {
  installDomStubs();
  installFlowStubs();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const NODE = "n1" as NodeId;
const OUTPUT = { nodeId: NODE, portId: "out" };

function mount() {
  vi.useFakeTimers();
  const runtime = createNodeRuntimeStore();
  runtime.publish(NODE, { preview: { output: OUTPUT, state: { kind: "live" } } });
  vi.advanceTimersByTime(200);
  let commits = 0;
  render(
    <ReactFlowProvider>
      <div className="react-flow__node">
        <Profiler id="slot" onRender={() => { commits += 1; }}>
          <NodePreviewSlot nodeId={NODE} runtime={runtime} bounds={createPreviewSlotBounds()} />
        </Profiler>
      </div>
    </ReactFlowProvider>,
  );
  /** One of the store's 10 Hz ticks, with whatever was published before it. */
  const tick = (): void => {
    act(() => { vi.advanceTimersByTime(200); });
  };
  return { runtime, commits: () => commits, tick, dispose: () => runtime.dispose() };
}

const state = (): string | null => screen.getByRole("img").getAttribute("data-preview-state");

describe("the preview slot follows its preview, not the node's numbers (T2082b)", () => {
  it("twenty ticks of a moving GPU time and result age render it not once", () => {
    const t = mount();
    expect(state()).toBe("live");
    const before = t.commits();
    for (let index = 0; index < 20; index += 1) {
      // What a playing document publishes beside the preview: the pass's time, and the
      // preview itself restated every frame as a fresh object that says the same thing.
      t.runtime.publish(NODE, { gpuMs: 1 + index * 0.1, resultAgeFrames: index });
      t.runtime.publish(NODE, { preview: { output: OUTPUT, state: { kind: "live" } } });
      t.tick();
    }
    // The numbers did reach the store: a store that dropped them would also render nothing.
    expect(t.runtime.get(NODE).gpuMs).toBeCloseTo(2.9, 6);
    expect(t.commits()).toBe(before);
    t.dispose();
  });

  it("a change of the preview's state still reaches the slot", () => {
    const t = mount();
    t.runtime.publish(NODE, { gpuMs: 2, preview: { output: OUTPUT, state: { kind: "suspended", reason: "budget" } } });
    t.tick();
    expect(state()).toBe("suspended");
    t.runtime.publish(NODE, { preview: { output: OUTPUT, state: { kind: "live" } } });
    t.tick();
    expect(state()).toBe("live");
    t.dispose();
  });
});
