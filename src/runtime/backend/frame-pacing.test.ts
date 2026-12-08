import { describe, expect, it } from "vitest";

import { createPacedGate } from "./frame-pacing.ts";

/**
 * T355 (§V298): the quantization bug, as arithmetic. Feed the gate synthetic tick
 * trains and count what renders — every scenario's expectation is derivable by hand.
 */

function run(gate: ReturnType<typeof createPacedGate>, ticks: number[], intervalMs: number): number[] {
  const rendered: number[] = [];
  for (const t of ticks) if (gate.due(t, intervalMs)) rendered.push(t);
  return rendered;
}

const train = (count: number, deltaMs: number, jitter = 0): number[] =>
  Array.from({ length: count }, (_, i) => i * deltaMs + (jitter ? Math.sin(i * 2.3) * jitter : 0));

describe("the paced fps gate (T355/§V298)", () => {
  it("120 Hz display, 60 fps target: EXACTLY every second tick — the bug this fixes", () => {
    // The naive gate skips the 16.66ms tick (< 16.667) and runs at 25ms, averaging
    // 45-55 fps. The paced gate must lock every-2nd-tick.
    const rendered = run(createPacedGate(), train(240, 1000 / 120), 1000 / 60);
    expect(rendered.length).toBe(120);
    const gaps = rendered.slice(1).map((t, i) => +(t - rendered[i]!).toFixed(2));
    expect(new Set(gaps).size).toBe(1); // steady, no 2-tick/3-tick mix
    expect(gaps[0]).toBeCloseTo(1000 / 60, 1);
  });

  it("survives sub-millisecond jitter without dropping to the 3-tick cadence", () => {
    const rendered = run(createPacedGate(), train(240, 1000 / 120, 0.9), 1000 / 60);
    // Long-run rate is the target by construction: 240 ticks ≈ 2 s ≈ 120 frames.
    expect(rendered.length).toBeGreaterThanOrEqual(118);
    expect(rendered.length).toBeLessThanOrEqual(122);
  });

  it("60 Hz display, 60 fps target: every tick is due", () => {
    const rendered = run(createPacedGate(), train(120, 1000 / 60), 1000 / 60);
    expect(rendered.length).toBe(120);
  });

  it("120 Hz display, 30 fps target: every fourth tick", () => {
    const rendered = run(createPacedGate(), train(240, 1000 / 120), 1000 / 30);
    expect(rendered.length).toBe(60);
  });

  it("144 Hz display, 60 fps target: long-run rate is exact despite no clean divisor", () => {
    const rendered = run(createPacedGate(), train(1440, 1000 / 144), 1000 / 60);
    // 10 seconds of ticks: 600 frames ± the two edge frames.
    expect(Math.abs(rendered.length - 600)).toBeLessThanOrEqual(2);
  });

  it("a stall resyncs instead of bursting to catch up", () => {
    const gate = createPacedGate();
    const interval = 1000 / 60;
    run(gate, train(24, 1000 / 120), interval);
    // Two seconds hidden, then ticks resume: the first resumed tick renders, the
    // next is gated normally — no burst of 120 make-up frames.
    const resumed = run(
      gate,
      [2200, 2200 + 8.33, 2200 + 16.66, 2200 + 25],
      interval,
    );
    expect(resumed.length).toBeLessThanOrEqual(2);
    expect(resumed[0]).toBe(2200);
  });

  it("a live fps change takes effect on the next tick — no gate rebuild", () => {
    const gate = createPacedGate();
    const ticks = train(240, 1000 / 120);
    const rendered: number[] = [];
    for (const [i, t] of ticks.entries()) {
      const interval = i < 120 ? 1000 / 60 : 1000 / 120;
      if (gate.due(t, interval)) rendered.push(t);
    }
    // First half at 60 (every 2nd of 120 ticks = 60), second half at 120 (every tick).
    expect(Math.abs(rendered.length - (60 + 120))).toBeLessThanOrEqual(2);
  });
});

/**
 * B333 (§V1048): THE SHOW MACHINE'S STUTTER, AS THE LOOP SEES IT. A display's refreshes are
 * simulated with the lateness a real `requestAnimationFrame` callback has (it never runs
 * early; it runs a millisecond or so after its refresh, and now and then several), the gate
 * is asked on every callback as `vgpu-backend.ts` asks it, and what is asserted is what a
 * viewer gets: how many refreshes each frame stayed on screen.
 */

/** A seeded generator (mulberry32): the same train every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Refreshes {
  /** The refresh each callback belongs to, and when it ran (ms). */
  readonly index: number[];
  readonly at: number[];
}

/**
 * `seconds` of a display at `hz`. Each callback runs 0.6 to 1.6 ms after its refresh; one in
 * fifty runs up to `spike` of a period later than that (a task in its way); `lost` of them
 * never run (the browser skipped the refresh).
 */
function display(hz: number, seconds: number, options: { seed?: number; spike?: number; lost?: number; firstLateMs?: number } = {}): Refreshes {
  const random = seeded(options.seed ?? 1);
  const period = 1000 / hz;
  const spike = options.spike ?? 0.4;
  const index: number[] = [];
  const at: number[] = [];
  const count = Math.round(seconds * hz);
  for (let tick = 0; tick < count; tick += 1) {
    const jitter = 0.6 + random();
    const late = random() < 0.02 ? random() * spike * period : 0;
    const skipped = random() < (options.lost ?? 0);
    if (skipped && tick > 0) continue;
    index.push(tick);
    at.push(1000 + tick * period + jitter + late + (tick === 0 ? (options.firstLateMs ?? 0) : 0));
  }
  return { index, at };
}

/** How many refreshes each rendered frame stayed up for: refreshes → frames of that length. */
function frameLengths(gate: ReturnType<typeof createPacedGate>, refreshes: Refreshes, fps: number, fromTick = 0): Map<number, number> {
  const lengths = new Map<number, number>();
  let last: number | undefined;
  refreshes.at.forEach((at, position) => {
    if (!gate.due(at, 1000 / fps)) return;
    const tick = refreshes.index[position] as number;
    if (last !== undefined && last >= fromTick) lengths.set(tick - last, (lengths.get(tick - last) ?? 0) + 1);
    last = tick;
  });
  return lengths;
}

const total = (lengths: Map<number, number>): number => [...lengths.values()].reduce((sum, count) => sum + count, 0);

describe("the paced gate on a real display's callbacks (B333/§V1048)", () => {
  const MINUTES_20 = 1200;

  it("60 Hz, 30 fps, twenty minutes of jittering callbacks: every frame is exactly two refreshes", () => {
    const lengths = frameLengths(createPacedGate(), display(60, MINUTES_20), 30);
    expect([...lengths.keys()]).toEqual([2]);
    // 72,000 refreshes, every second one a frame.
    expect(lengths.get(2)).toBe(35_999);
  });

  it("60 Hz, 30 fps, whatever the first callback's lateness put the due time at: still two refreshes, always", () => {
    // The due time starts at the first callback. Late by a quarter, a half, three quarters of a
    // refresh, it sits between two ticks for the whole run: the first gate tossed a coin on
    // every frame of it.
    for (const firstLateMs of [0, 2, 4.2, 6, 8.3, 10, 12.5, 15]) {
      // From the second second on: the first frames come while the period is being measured.
      const lengths = frameLengths(createPacedGate(), display(60, 300, { firstLateMs, seed: 7 }), 30, 60);
      expect({ firstLateMs, lengths: [...lengths.keys()] }).toEqual({ firstLateMs, lengths: [2] });
    }
  });

  it("59.94 Hz, 30 fps (the show machine): no frame of three refreshes, and one of one refresh per 16.7 s, which is the 0.06 Hz the display lacks", () => {
    const lengths = frameLengths(createPacedGate(), display(59.94, MINUTES_20), 30);
    expect([...lengths.keys()].sort()).toEqual([1, 2]);
    // 30 frames a second on 59.94 refreshes: 0.06 a second cannot be two refreshes long.
    // Twenty minutes: 72 of them, give or take the one at an end. Not 73 pairs of a long and a short.
    expect(Math.abs((lengths.get(1) as number) - 72)).toBeLessThanOrEqual(1);
    expect(Math.abs(total(lengths) - 30 * MINUTES_20)).toBeLessThanOrEqual(2);
  });

  it.each([
    [59.94, 24], [59.94, 25], [59.94, 60],
    [60, 24], [60, 25], [60, 60],
    [120, 24], [120, 25], [120, 30], [120, 60],
    [144, 24], [144, 25], [144, 30], [144, 60],
  ])("%d Hz, %d fps: a frame is one of the two whole numbers of refreshes around their ratio, at the project's rate", (hz, fps) => {
    const seconds = 300;
    const lengths = frameLengths(createPacedGate(), display(hz, seconds, { seed: hz + fps }), fps);
    const ratio = hz / fps;
    const allowed = ratio <= 1 ? [1] : Number.isInteger(ratio) ? [ratio] : [Math.floor(ratio), Math.ceil(ratio)];
    expect([...lengths.keys()].sort((a, b) => a - b)).toEqual(allowed);
    // The rate is the project's, or the display's where it cannot show that many.
    expect(Math.abs(total(lengths) - Math.min(fps, hz) * seconds)).toBeLessThanOrEqual(2);
  });

  it("a refresh the browser skipped costs the frame it was due on, and nothing after it", () => {
    // One refresh in two hundred never calls back. A frame due on one of them comes a refresh
    // late (three); it is not followed by a short one to make the time up.
    const refreshes = display(60, 300, { lost: 0.005, seed: 3 });
    const skipped = 60 * 300 - refreshes.index.length;
    const lengths = frameLengths(createPacedGate(), refreshes, 30);
    expect(skipped).toBeGreaterThan(50);
    expect([...lengths.keys()].sort()).toEqual([2, 3]);
    expect(lengths.get(3) as number).toBeLessThanOrEqual(skipped);
  });

  it("measures the display: the period it reports is the refresh period", () => {
    const gate = createPacedGate();
    expect(gate.refreshMs()).toBeUndefined();
    frameLengths(gate, display(59.94, 60), 30);
    expect(gate.refreshMs()).toBeCloseTo(1000 / 59.94, 2);
  });

  it("a window moved to a faster display is measured again and paced on its refreshes", () => {
    const gate = createPacedGate();
    frameLengths(gate, display(60, 10), 30);
    const moved = display(144, 60, { seed: 5 });
    // Its clock goes on from where the other stopped.
    const lengths = frameLengths(gate, { index: moved.index, at: moved.at.map((at) => at + 10_000) }, 30);
    expect(gate.refreshMs()).toBeCloseTo(1000 / 144, 2);
    // 144 / 30 is 4.8: fours and fives. The frames of the half second it took to notice are the rest.
    const settled = (lengths.get(4) ?? 0) + (lengths.get(5) ?? 0);
    expect(total(lengths) - settled).toBeLessThanOrEqual(20);
    expect(Math.abs(total(lengths) - 30 * 60)).toBeLessThanOrEqual(20);
  });
});
