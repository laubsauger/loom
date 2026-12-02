import { describe, expect, it } from "vitest";

import { DEFAULT_SMOOTHING, createBodySmoother, smoothingFromParameters, type SmoothingSettings } from "./body-smoothing.ts";

/**
 * T1996b — the One Euro filter a live body's samples pass through. What it is for: a body that
 * holds still must not tremble (HMR Studio's estimation jitter, measured at 2 to 4 mm and a
 * step that reverses on a third of the samples), and a body that moves fast must not trail
 * behind itself. The velocity it hands the looks must be steady at rest and true in a move.
 */

const PERIOD_MS = 1000 / 30;

/** Runs one point through the filter: positions along x, one sample a period. */
function run(xs: readonly number[], settings: SmoothingSettings | undefined = DEFAULT_SMOOTHING): { x: number[]; v: number[] } {
  const smoother = createBodySmoother();
  const x: number[] = [];
  const v: number[] = [];
  xs.forEach((value, index) => {
    const points = new Float32Array([value, 1, 0]);
    const velocity = new Float32Array(3);
    smoother.next(points, velocity, index * PERIOD_MS, settings);
    x.push(points[0]!);
    v.push(velocity[0]!);
  });
  return { x, v };
}

const rms = (values: readonly number[]): number => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
const reversals = (values: readonly number[]): number => {
  let count = 0;
  for (let index = 2; index < values.length; index += 1) {
    if ((values[index]! - values[index - 1]!) * (values[index - 1]! - values[index - 2]!) < 0) count += 1;
  }
  return count / (values.length - 2);
};

describe("smoothing a live body's samples (T1996b)", () => {
  it("holds a still body steady: 3 mm of jitter shrinks several times, and its velocity stops flicking back and forth", () => {
    // Still at x = 0.5 m, with 3 mm of jitter whose sign changes as HMR Studio's does (pseudo-random, fixed).
    let seed = 7;
    const noise = Array.from({ length: 120 }, () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed / 2147483648 - 0.5) * 2 * 0.0052;
    });
    const raw = noise.map((n) => 0.5 + n);
    const smoothed = run(raw);
    const settled = (list: number[]): number[] => list.slice(30).map((value) => value - 0.5);
    expect(rms(settled(raw))).toBeGreaterThan(0.0025);
    expect(rms(settled(smoothed.x))).toBeLessThan(rms(settled(raw)) / 3);
    // The velocity a look would difference out of the raw pose, against the one published.
    const rawVelocity = raw.slice(1).map((value, index) => (value - raw[index]!) * 30);
    expect(rms(rawVelocity.slice(30))).toBeGreaterThan(0.1);
    expect(rms(smoothed.v.slice(30))).toBeLessThan(rms(rawVelocity.slice(30)) / 8);
    // And the steps of the shown pose: the raw ones go back and forth on most samples; what is left
    // of that after the filter is a fraction of a millimetre.
    const steps = (list: number[]): number[] => list.slice(31).map((value, index) => value - list[30 + index]!);
    expect(reversals(raw.slice(30))).toBeGreaterThan(0.5);
    expect(rms(steps(smoothed.x))).toBeLessThan(rms(steps(raw)) / 5);
  });

  it("hardly delays a fast move: at 2 m/s the pose trails its path by under 10 ms, and the velocity reads 2 m/s", () => {
    const xs = Array.from({ length: 60 }, (_, index) => (index * 2) / 30);
    const { x, v } = run(xs);
    const lagMs = ((xs[59]! - x[59]!) / 2) * 1000;
    expect(lagMs).toBeGreaterThan(0);
    // Under 10 ms, less than a frame at 60 fps (a first-order low-pass at its 1 Hz rest cutoff would
    // trail by 159 ms): the cutoff has risen to minCutoff + β v and a little more, the speed it reads
    // being the step from the filtered pose.
    expect(lagMs).toBeLessThan(10);
    expect(v[59]).toBeCloseTo(2, 3);
    // Smoothing off has no lag at all: the comparison the owner makes.
    const off = run(xs, { ...DEFAULT_SMOOTHING, on: false });
    expect(off.x[59]).toBe(Math.fround(xs[59]!));
  });

  it("lets a new motion through at rest after a reset, and goes on from a held pose", () => {
    const smoother = createBodySmoother();
    const velocity = new Float32Array(3);
    smoother.next(new Float32Array([0, 0, 0]), velocity, 0, DEFAULT_SMOOTHING);
    smoother.next(new Float32Array([0.01, 0, 0]), velocity, PERIOD_MS, DEFAULT_SMOOTHING);
    // A discontinuity: the new person shows where they are, not smoothed toward the old one.
    smoother.reset();
    const jump = new Float32Array([3, 0, 0]);
    smoother.next(jump, velocity, 2 * PERIOD_MS, DEFAULT_SMOOTHING);
    expect(Array.from(jump)).toEqual([3, 0, 0]);
    expect(Array.from(velocity)).toEqual([0, 0, 0]);
    // T1995b's bridge: the screen held 3.2; the return is filtered from there, not from 3.
    smoother.hold(new Float32Array([3.2, 0, 0]), 5 * PERIOD_MS);
    const back = new Float32Array([3.2, 0, 0]);
    smoother.next(back, velocity, 6 * PERIOD_MS, DEFAULT_SMOOTHING);
    expect(Array.from(back)).toEqual([Math.fround(3.2), 0, 0]);
    expect(Array.from(velocity)).toEqual([0, 0, 0]);
  });

  it("with Smoothing off passes the samples as they came, and the velocity is their backward difference", () => {
    const { x, v } = run([0, 0.25, 0.25, 1], { ...DEFAULT_SMOOTHING, on: false });
    expect(x).toEqual([0, 0.25, 0.25, 1]);
    expect(v.map((value) => value / 30)).toEqual([0, 0.25, 0, 0.75].map((value) => Math.fround(value * 30) / 30));
  });

  it("reads a node's Smoothing, Min Cutoff, Beta and Speed Cutoff, falling back to the defaults", () => {
    expect(smoothingFromParameters({})).toEqual(DEFAULT_SMOOTHING);
    expect(smoothingFromParameters({ smoothing: false, minCutoff: 0.5, beta: 0, dCutoff: 3 })).toEqual({ on: false, minCutoff: 0.5, beta: 0, dCutoff: 3 });
    expect(smoothingFromParameters({ minCutoff: -1, beta: -2, dCutoff: "x" })).toEqual(DEFAULT_SMOOTHING);
  });
});
