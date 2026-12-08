import { describe, expect, it } from "vitest";
import { createTelemetryHub } from "./hub.ts";
import { framePacing } from "./pacing.ts";
import { createFrameTimeline } from "./timeline.ts";

/**
 * T2032b — "58 fps" is a steady loop or two long frames a second, and only the second is
 * what an audience sees. These script frames at known times and read the pacing a report
 * shows: the spread of the interval, the frames that came late, and the frame's cost on
 * each machine, with what was never measured left out and not read as zero.
 */

describe("frame pacing over a window of the timeline (T2032b)", () => {
  it("spreads the interval and counts the frames that came more than 1.5 target intervals late", () => {
    const timeline = createFrameTimeline();
    // 60 fps (16 ms apart here), with one frame 40 ms and one 25 ms after its predecessor.
    const at = [1000, 1016, 1032, 1072, 1088, 1113, 1129];
    at.forEach((time, index) => {
      timeline.noteFrame(time);
      timeline.noteCpu(index === 3 ? 30 : 2);
    });
    const pacing = framePacing(timeline.window(1200, 5000), 60);
    expect(pacing.frames).toBe(7);
    // Intervals 16, 16, 40, 16, 25, 16.
    expect(pacing.intervalMs).toEqual({ n: 6, p50: 16, p95: 40, max: 40 });
    // The target is 16.7 ms, so over budget is past 25 ms: the 40 is, the 25 is exactly not.
    expect(pacing.overBudget).toBe(1);
    expect(pacing.cpuMs).toEqual({ n: 7, p50: 2, p95: 30, max: 30 });
    // Nothing timed the GPU: no figure, never a zero (§V86).
    expect(pacing.gpuMs).toBeNull();
    expect(pacing.topPasses).toEqual([]);
    // At 30 fps the same 40 ms frame is on time: the budget is the project's, not a constant.
    expect(framePacing(timeline.window(1200, 5000), 30).overBudget).toBe(0);
  });

  it("does not read a pause as a slow frame, nor a frame nobody timed as a free one", () => {
    const timeline = createFrameTimeline();
    timeline.noteFrame(1000);
    timeline.noteCpu(3);
    timeline.noteFrame(1016); // not timed
    timeline.noteFrame(9000); // the transport was stopped in between
    timeline.noteCpu(4);
    // A second figure for one frame is not the next frame's.
    timeline.noteCpu(99);
    const pacing = framePacing(timeline.window(9100, 10_000), 60);
    expect(pacing.intervalMs).toEqual({ n: 1, p50: 16, p95: 16, max: 16 });
    expect(pacing.overBudget).toBe(0);
    expect(pacing.cpuMs).toEqual({ n: 2, p50: 3, p95: 4, max: 4 });
  });

  it("gives the GPU extent's spread, the frames whose timing was lost, and the dearest passes by their mean", () => {
    const timeline = createFrameTimeline();
    timeline.noteGpu(1000, 6, { blur: 3, feedback: 2, noise: 0.5 });
    timeline.noteGpu(1016, 8, { blur: 5, feedback: 2, noise: 0.5 });
    timeline.noteGpu(1032, 20, { blur: 4, march: 15, feedback: 1 });
    timeline.mark(1040, "timing-lost");
    timeline.mark(1041, "compile");
    const pacing = framePacing(timeline.window(1100, 5000), 60);
    expect(pacing.gpuMs).toEqual({ n: 3, p50: 8, p95: 20, max: 20 });
    expect(pacing.gpuTimingLost).toBe(1);
    expect(pacing.topPasses).toEqual([
      { passId: "march", ms: 15, frames: 1 },
      { passId: "blur", ms: 4, frames: 3 },
      { passId: "feedback", ms: 5 / 3, frames: 3 },
    ]);
  });

  // B333: "p95 50 ms" does not say whether a 30 fps frame on a 60 Hz display waited a refresh
  // it should have had. Its length in refreshes does: two is the cadence, three is a stutter.
  it("counts each frame's length in refreshes of the display the loop measured, and none where nothing measured one", () => {
    const timeline = createFrameTimeline();
    // 30 fps on a 59.94 Hz display (16.683 ms): two refreshes, with one frame of three, one of
    // one after it, and one that waited five.
    const refresh = 1000 / 59.94;
    let at = 1000;
    for (const refreshes of [2, 2, 3, 1, 2, 5, 2]) {
      timeline.noteFrame(at);
      at += refreshes * refresh + 0.4;
    }
    timeline.noteFrame(at);
    // Nothing measured the display yet: no histogram, never a guess from the frame rate.
    expect(framePacing(timeline.window(at + 1, 5000), 30)).toMatchObject({ refreshMs: null, refreshes: null });
    timeline.noteRefresh(refresh);
    const pacing = framePacing(timeline.window(at + 1, 5000), 30);
    expect(pacing.refreshMs).toBe(refresh);
    // One refresh, two, three, four or more.
    expect(pacing.refreshes).toEqual([1, 4, 1, 1]);
    // The spread beside it is still the intervals', in order of size.
    expect(pacing.intervalMs?.max).toBeCloseTo(5 * refresh + 0.4, 3);
  });

  it("reaches the hub's own timeline: the refresh period told to the hub is the one the frames are counted in", () => {
    const hub = createTelemetryHub();
    hub.noteRefresh(8);
    expect(hub.timeline!(60_000).refreshMs).toBe(8);
    hub.noteRefresh(null);
    expect(hub.timeline!(60_000).refreshMs).toBeNull();
    hub.dispose();
  });

  it("reaches the hub's own timeline: a frame's main-thread time noted on the hub is the one read back", () => {
    const hub = createTelemetryHub();
    hub.noteFrame(0);
    hub.noteFrameCpu(7.5);
    hub.noteFrame(1);
    hub.noteFrameCpu(2.5);
    expect(framePacing(hub.timeline!(60_000), 60).cpuMs).toEqual({ n: 2, p50: 2.5, p95: 7.5, max: 7.5 });
    hub.dispose();
  });
});
