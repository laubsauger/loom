// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { TooltipProvider } from "@ui/primitives/tooltip.tsx";
import type { FrameInputs } from "@domain/types/backend.ts";
import type { FrameClockVerdict } from "@runtime/telemetry/frame-clock.ts";
import { TimelineMetrics, TimelineReadout } from "./timeline-readout.tsx";
import { TimelineScrubber } from "./timeline-scrubber.tsx";

/**
 * T2082b — THE HEADER WHILE A DOCUMENT PLAYS AND NOBODY TOUCHES IT.
 *
 * Three 10 Hz samples live in the header: the scrubber's rendered frame, the frame and
 * time readout, and the clock. Each was state of a component that also holds a Radix
 * tooltip, so each sample rendered a tooltip's root, trigger, popper and presence, and the
 * scrubber's rendered both range ends and (through `readout`) the frame field's tooltip a
 * second time: on the show document, about 16 commits and 59 tooltip renders a second for
 * four numbers.
 *
 * The header is mounted here as the app mounts it. What is counted is the cost itself:
 * how often a tooltip renders. `Tooltip` is the real one, wrapped to count.
 */
const tooltipRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("@ui/primitives/tooltip.tsx", async (original) => {
  const actual = await original<typeof import("@ui/primitives/tooltip.tsx")>();
  return {
    ...actual,
    Tooltip: (props: Parameters<typeof actual.Tooltip>[0]) => {
      tooltipRenders.count += 1;
      return actual.Tooltip(props);
    },
  };
});

beforeAll(installDomStubs);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const RANGE = { start: 0, end: 599 };

function frameAt(frameIndex: number): FrameInputs {
  return {
    frame: { frameIndex, timeSeconds: frameIndex / 30, deltaSeconds: 1 / 30, mode: "realtime", randomSeed: 1 },
    pointer: { x: 0, y: 0, buttons: 0 },
    resolution: [64, 64],
  } as FrameInputs;
}

function header() {
  vi.useFakeTimers();
  const world = {
    frame: 0,
    clock: { kind: "live", observedFps: 30, realtime: true } as FrameClockVerdict,
  };
  const latestFrame = () => frameAt(world.frame);
  const frameClock = () => world.clock;
  const onSeek = vi.fn();
  render(
    <TooltipProvider>
      <TimelineScrubber
        latestFrame={latestFrame}
        range={RANGE}
        onSeek={onSeek}
        onChangeRange={vi.fn()}
        playing
        fps={30}
        readout={(endPoint) => <TimelineReadout latestFrame={latestFrame} onSeek={onSeek} endPoint={endPoint} />}
      />
      <TimelineMetrics latestFrame={latestFrame} frameClock={frameClock} />
    </TooltipProvider>,
  );
  /** One 10 Hz sample of all three, three rendered frames later. */
  const sample = (): void => {
    world.frame += 3;
    act(() => { vi.advanceTimersByTime(100); });
  };
  return { world, sample, onSeek };
}

const frameField = (): HTMLInputElement => screen.getByRole("textbox", { name: "Frame" });

describe("the header's readouts while a document plays (T2082b)", () => {
  it("twenty samples move every number and render no tooltip", () => {
    const t = header();
    t.sample();
    const before = tooltipRenders.count;
    for (let index = 0; index < 20; index += 1) {
      // The rate it is achieving wanders by a tenth, as a real one does.
      t.world.clock = { kind: "live", observedFps: 30 - (index % 2) * 0.1, realtime: true } as FrameClockVerdict;
      t.sample();
    }
    // The numbers did follow: a header that stopped sampling would also render nothing.
    expect(frameField().value).toBe("63");
    expect(screen.getByLabelText("Elapsed time").textContent).toBe("2.10s");
    expect(screen.getByRole("slider", { name: "Playhead" }).getAttribute("aria-valuenow")).toBe("63");
    expect(screen.getByLabelText("Frames per second").textContent).toBe("29.9");
    expect(tooltipRenders.count - before).toBe(0);
  });

  it("the clock's dot and its tooltip follow a change of the clock's state", () => {
    const t = header();
    t.sample();
    const dot = screen.getByTestId("frame-clock-notice");
    expect(dot.getAttribute("data-kind")).toBe("live");
    const before = tooltipRenders.count;
    t.world.clock = { kind: "paused", realtime: false } as FrameClockVerdict;
    t.sample();
    expect(dot.getAttribute("data-kind")).toBe("paused");
    expect(dot.getAttribute("aria-label")).toBe("Paused");
    expect(screen.getByLabelText("Frames per second").textContent).toBe("—");
    expect(tooltipRenders.count - before).toBe(1);
  });

  it("the frame field is still its tooltip's trigger, still seeks, and the arrow keys step from the rendered frame", () => {
    const t = header();
    t.sample();
    // Focus is how a tooltip opens for the keyboard: the trigger's handlers reached the input.
    act(() => { fireEvent.focus(frameField()); });
    expect(screen.getByRole("tooltip").textContent).toContain("Type a frame to seek");
    fireEvent.change(frameField(), { target: { value: "120" } });
    fireEvent.blur(frameField());
    expect(t.onSeek).toHaveBeenLastCalledWith(120);

    t.sample();
    fireEvent.keyDown(screen.getByRole("slider", { name: "Playhead" }), { key: "ArrowRight" });
    expect(t.onSeek).toHaveBeenLastCalledWith(7);
  });
});
