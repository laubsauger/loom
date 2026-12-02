import { describe, expect, it } from "vitest";

import {
  EXTRAPOLATE_PERIODS,
  FIT_WINDOW,
  PLAYOUT_EXTRAPOLATE,
  PLAYOUT_HOLD,
  PLAYOUT_INTERPOLATE,
  choosePlayout,
  createCadence,
  createGpuSlots,
  type PlayoutSample,
} from "./body-playout.ts";

/**
 * T1922b — the playout buffer, on its own: what a frame shows is a function of when it is
 * presented and of when the samples arrived. The cases are the ones the owner saw at 30 fps
 * (a sample in nearly every frame, arrivals bunched by a busy page), and what must hold for
 * a performer: no motion invented across a discontinuity, nothing extrapolated for long.
 */

const PERIOD = 1000 / 30;

const sample = (seq: number, stamp: number, motion = 1): PlayoutSample => ({
  seq,
  motion,
  generation: motion,
  arrival: stamp,
  stamp,
  bytes: new Uint8Array(4),
});

describe("the cadence fit (T1922b)", () => {
  it("stamps a sample the page took late where the source's cadence puts it", () => {
    const cadence = createCadence();
    // A 30 Hz source; the page took some frames up to 16 ms late (its main thread was busy),
    // so the raw intervals run from 17 to 50 ms, as measured against HMR Studio's replay.
    const pattern = [0, 12, 3, 0, 15, 1, 16, 0, 4, 13, 0, 2, 16, 0, 9, 1, 0, 14, 2, 0];
    const late = [...pattern, ...pattern, ...pattern];
    const arrivals = late.map((delay, frame) => frame * PERIOD + delay);
    const stamps = arrivals.map((arrival) => cadence.stamp(arrival));
    const raw = arrivals.slice(1).map((arrival, index) => arrival - arrivals[index]!);
    expect(Math.min(...raw)).toBeLessThan(20);
    expect(Math.max(...raw)).toBeGreaterThan(45);
    // Locked (after a window), consecutive stamps sit a period apart to within a millisecond
    // and a half, where the arrivals were up to 16 ms either way of it.
    const locked = stamps.slice(FIT_WINDOW);
    const steps = locked.slice(1).map((stamp, index) => stamp - locked[index]!);
    for (const step of steps) expect(Math.abs(step - PERIOD)).toBeLessThan(1.5);
    // And never later than the arrival by more than the delay leaves room for (one period).
    for (const [index, stamp] of stamps.entries()) expect(arrivals[index]! - stamp).toBeLessThan(PERIOD);
    expect(cadence.period()).toBeCloseTo(PERIOD, 0);
  });

  it("counts a frame a slow pull skipped, so the period is not stretched by it", () => {
    const cadence = createCadence();
    for (let frame = 0; frame < 8; frame += 1) cadence.stamp(frame * PERIOD);
    // Frame 8 never came: the next arrival is frame 9.
    const stamp = cadence.stamp(9 * PERIOD);
    expect(stamp).toBeCloseTo(9 * PERIOD, 6);
    expect(cadence.period()).toBeCloseTo(PERIOD, 6);
  });

  it("with HMR Studio's frame number and clock: skips counted exactly, the period fitted to its clock, a leap starts again", () => {
    const cadence = createCadence();
    // A jittery pair (50 ms, then 17) with consecutive frame numbers is one frame each, not a skip.
    const late = [0, 16, 0, 0, 12, 1, 0, 9];
    const stamps = late.map((delay, frame) => cadence.stamp(frame * PERIOD + delay, { frameId: 100 + frame, sourceMs: 5000 + frame * PERIOD }));
    expect(cadence.period()).toBeCloseTo(PERIOD, 9);
    const steps = stamps.slice(3).map((stamp, index) => stamp - stamps[index + 2]!);
    for (const step of steps) expect(Math.abs(step - PERIOD)).toBeLessThan(4);
    // Frame 109 skipped: the next stamp is two periods on.
    const skipped = cadence.stamp(10 * PERIOD + 3, { frameId: 110, sourceMs: 5000 + 10 * PERIOD });
    expect(skipped - stamps[stamps.length - 1]!).toBeGreaterThan(1.5 * PERIOD);
    // The frame number went back (the replay looped): the stamp is the arrival.
    expect(cadence.stamp(11 * PERIOD + 7, { frameId: 3, sourceMs: 100 })).toBe(11 * PERIOD + 7);
  });

  it("starts again after a stall and on a discontinuity: the first sample is stamped when it came", () => {
    const cadence = createCadence();
    for (let frame = 0; frame < 6; frame += 1) cadence.stamp(frame * PERIOD + (frame % 2) * 6);
    expect(cadence.stamp(2000)).toBe(2000);
    cadence.restart();
    expect(cadence.stamp(2100)).toBe(2100);
  });
});

describe("what a frame shows (T1922b)", () => {
  const settings = { interpolate: true, delayMs: 2 * PERIOD };
  const run = [sample(1, 0), sample(2, PERIOD), sample(3, 2 * PERIOD), sample(4, 3 * PERIOD)];

  it("the two samples around now less the delay, mixed by where that moment falls between them", () => {
    const choice = choosePlayout(run, 2 * PERIOD + PERIOD * 1.25, settings, PERIOD)!;
    expect([choice.from.seq, choice.to.seq, choice.mode]).toEqual([2, 3, PLAYOUT_INTERPOLATE]);
    expect(choice.weight).toBeCloseTo(0.25, 12);
    expect(choice.marginMs).toBeCloseTo(PERIOD * 1.75, 9);
  });

  it("before the first sample is due, the first sample, held", () => {
    const choice = choosePlayout(run, PERIOD, settings, PERIOD)!;
    expect([choice.from.seq, choice.to.seq, choice.weight, choice.mode]).toEqual([1, 1, 0, PLAYOUT_HOLD]);
  });

  it("past the newest: extrapolates from the last two for half a period, then holds there", () => {
    const due = 3 * PERIOD + settings.delayMs;
    const ahead = choosePlayout(run, due + PERIOD / 4, settings, PERIOD)!;
    expect([ahead.from.seq, ahead.to.seq, ahead.mode]).toEqual([3, 4, PLAYOUT_EXTRAPOLATE]);
    expect(ahead.weight).toBeCloseTo(1.25, 12);
    expect(ahead.marginMs).toBeLessThan(0);
    const stalled = choosePlayout(run, due + 10 * PERIOD, settings, PERIOD)!;
    expect(stalled.mode).toBe(PLAYOUT_HOLD);
    expect(stalled.weight).toBeCloseTo(1 + EXTRAPOLATE_PERIODS, 12);
  });

  it("never mixes across a discontinuity: the old pose holds until the new one is due", () => {
    const jump = [sample(1, 0), sample(2, PERIOD), sample(3, 2 * PERIOD, 2)];
    const between = choosePlayout(jump, PERIOD * 1.5 + settings.delayMs, settings, PERIOD)!;
    expect([between.from.seq, between.to.seq, between.weight]).toEqual([2, 2, 0]);
    const after = choosePlayout(jump, 2 * PERIOD + settings.delayMs, settings, PERIOD)!;
    expect([after.from.seq, after.to.seq]).toEqual([3, 3]);
    // And a lone sample after a discontinuity is held, not extrapolated from the old person.
    expect(choosePlayout(jump, 5 * PERIOD + settings.delayMs, settings, PERIOD)!.mode).toBe(PLAYOUT_HOLD);
  });

  it("with Interpolate off, the newest sample, whatever the time", () => {
    const choice = choosePlayout(run, 0, { interpolate: false, delayMs: 0 }, PERIOD)!;
    expect([choice.from.seq, choice.to.seq, choice.delayMs]).toEqual([4, 4, 0]);
  });
});

describe("the two GPU slots (T1922b)", () => {
  it("uploads each sample once, into the slot the pair does not need, and moves only the selector in between", () => {
    const slots = createGpuSlots();
    const [a, b, c, d] = [sample(1, 0), sample(2, 1), sample(3, 2), sample(4, 3)];
    const choose = (from: PlayoutSample, to: PlayoutSample, weight: number) =>
      slots.assign({ from, to, weight, mode: PLAYOUT_INTERPOLATE, delayMs: 0, marginMs: 0, moving: true });
    const ids = () => [slots.slot(0)?.frameId, slots.slot(1)?.frameId];
    const selector = () => {
      const view = new DataView(slots.selector()!.bytes.buffer);
      return [view.getUint32(0, true), view.getUint32(4, true), view.getFloat32(8, true), view.getUint32(12, true)];
    };
    choose(a!, b!, 0.25);
    expect(ids()).toEqual([1, 1]);
    expect(selector()).toEqual([0, 1, 0.25, 1]);
    const before = slots.selector()!.frameId;
    choose(a!, b!, 0.5);
    // Same pair: no slot is written again; the selector is.
    expect(ids()).toEqual([1, 1]);
    expect(slots.selector()!.frameId).toBe(before + 1);
    // The pair moves on: the new sample goes where the old `from` was.
    choose(b!, c!, 0);
    expect(ids()).toEqual([2, 1]);
    expect(slots.slot(0)!.bytes).toBe(c!.bytes);
    expect(selector()).toEqual([1, 0, 0, 1]);
    // Two steps at once (a slow frame): both slots written in the one frame.
    slots.release(b!.bytes);
    choose(d!, d!, 0);
    expect(selector().slice(0, 2)).toEqual([0, 0]);
    expect(slots.slot(0)!.bytes).toBe(d!.bytes);
  });
});
