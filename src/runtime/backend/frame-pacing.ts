/**
 * The fps gate (T351, §V298; B333, §V1048): which scheduler ticks become frames when the
 * display refreshes faster than the target.
 *
 * The naive gate — `elapsed >= interval`, reset to the tick's own timestamp — has no
 * phase carry and no tolerance, so the due tick routinely lands a fraction of a
 * millisecond EARLY, gets skipped, and the frame runs a whole refresh late. On a
 * 120 Hz display asking for 60 that alternates 16.6 ms and 25 ms frames and averages
 * 45-55 fps on every graph — cost that looks like mystery per-frame overhead and is
 * actually arithmetic.
 *
 * This gate runs the tick CLOSEST to the due time and advances the due time by the exact
 * interval, so the long-run rate is the target BY CONSTRUCTION.
 *
 * B333 — "CLOSEST" IS DECIDED ON A CLOCK THAT DOES NOT JITTER, WITH HYSTERESIS. The first
 * paced gate compared the callback's own `performance.now()` with the due time, half a
 * tick either way. That is exact while the due time sits ON a tick and a coin toss while
 * it sits BETWEEN two, and no display is an exact multiple of a project's rate: a "60 Hz"
 * panel at 59.94 moves the due time through the ticks once every 16.7 s, and for the
 * seconds it spends near the half-way point each callback's sub-millisecond lateness
 * decided whether a 30 fps frame took two refreshes or three (then one). Measured on a
 * show machine at 9 ms of CPU a frame: intervals of 50 ms in two of every three 5 s
 * windows, in a 16.7 s rhythm. Two things end it:
 *
 *  - THE TICK CLOCK. A refresh is periodic; its callbacks are not. Each tick's time is the
 *    one before plus a whole number of measured refresh periods, pulled {@link CLOCK_GAIN}
 *    of the way toward the callback (a phase-locked loop, the period following by
 *    {@link PERIOD_GAIN}; the first {@link WARM_TICKS} intervals measure the period it
 *    starts from). A callback that ran late moves it by a twentieth of its lateness; a
 *    refresh the browser skipped is counted, not mistaken for a slow one.
 *  - HYSTERESIS. A frame renders on the first tick no earlier than half a tick before its
 *    due time — and that half is {@link HYSTERESIS} wider while the frame before it ran
 *    early, narrower while it ran late. So when the due time does cross from one tick to
 *    its neighbour, it crosses ONCE: one frame a refresh shorter (the display is slower
 *    than the project asks) or longer, which is what holding the exact rate on that
 *    display costs, and never the pair of a long frame and a short one.
 *
 * What a frame's length can be is then arithmetic: the two whole numbers of refreshes
 * either side of `refresh rate / frame rate`, and exactly that number when it is whole.
 * A tick that comes a whole refresh late (the browser skipped one, the page was busy)
 * renders at once and the cadence starts again from it: a lost refresh is not made up by
 * a short frame after it. A large gap — a hidden tab, a debugger pause — resyncs the same
 * way instead of bursting to catch up.
 */
export interface PacedGate {
  /**
   * True when this tick should render. Call once per scheduler tick, in order.
   * `intervalMs` is taken per call so a live fps change needs no gate rebuild.
   */
  due(nowMs: number, intervalMs: number): boolean;
  /** The measured time between two ticks (the display's refresh period), ms; undefined while it is being measured. */
  refreshMs(): number | undefined;
}

/** How far the tick clock moves toward a callback's own time. A 10 ms late callback moves it half a millisecond. */
export const CLOCK_GAIN = 1 / 20;
/** How far the period follows what the clock had to be moved by: the critically damped partner of {@link CLOCK_GAIN}. */
export const PERIOD_GAIN = (CLOCK_GAIN * CLOCK_GAIN) / 2;
/**
 * The intervals a run measures its period from before the lock holds: their sum over the
 * refreshes they count (each interval's count taken against their median, so a skipped
 * refresh among them is two).
 */
export const WARM_TICKS = 16;
/**
 * How far, in ticks, the render threshold leans toward the side the last frame ran on. The
 * band is twice this wide: a quarter either way leaves a quarter of a tick between a frame on
 * its due tick and the threshold, and takes half a tick of clock error to render a frame on
 * the wrong one.
 */
export const HYSTERESIS = 1 / 4;
/**
 * The refresh rate changed (another display): callbacks keep landing more than a quarter
 * period off the clock, or inside the tick before. Each one counts two and each that fits
 * takes one back; at this count the period is measured again. A lone late callback is
 * forgotten by the next two that fit.
 */
export const RELOCK_COUNT = 24;

export function createPacedGate(): PacedGate {
  /** The de-jittered time of the last tick. */
  let clock: number | undefined;
  let period: number | undefined;
  /** The callback times of a run's first ticks, while its period is being measured. */
  let warm: number[] = [];
  let astray = 0;
  let nextDueMs: number | undefined;
  /** The last frame rendered before its due time. */
  let early = false;

  /**
   * Moves the clock to this callback's tick and says how many refreshes that was: more than
   * one when the browser skipped some, 0 when the callback belongs to the tick before (two
   * callbacks, one refresh), which is no tick.
   */
  const advance = (nowMs: number): number => {
    if (period === undefined) {
      if (clock !== undefined && nowMs <= clock) return 0;
      clock = nowMs;
      warm.push(nowMs);
      if (warm.length > WARM_TICKS) {
        const intervals = warm.slice(1).map((at, index) => at - (warm[index] as number));
        const median = [...intervals].sort((a, b) => a - b)[intervals.length >> 1] as number;
        // An interval that is no whole number of medians (a callback that ran late, and the
        // short one after it; a first callback at an odd moment) is left out.
        let span = 0;
        let refreshes = 0;
        for (const interval of intervals) {
          const count = Math.round(interval / median);
          if (count < 1 || Math.abs(interval / median - count) > 0.25) continue;
          span += interval;
          refreshes += count;
        }
        // Nothing agreed with anything (no cadence in these callbacks at all): measure the next run.
        if (refreshes > 0) period = span / refreshes;
        warm = refreshes > 0 ? [] : [nowMs];
      }
      return 1;
    }
    const steps = Math.round((nowMs - (clock as number)) / period);
    const predicted = (clock as number) + steps * period;
    const error = nowMs - predicted;
    astray = steps < 1 || Math.abs(error) > period / 4 ? astray + 2 : Math.max(0, astray - 1);
    if (astray >= RELOCK_COUNT) {
      // Not jitter: the callbacks keep disagreeing. Measure again from this one.
      clock = nowMs;
      period = undefined;
      warm = [nowMs];
      astray = 0;
      return 1;
    }
    if (steps < 1) return 0;
    clock = predicted + CLOCK_GAIN * error;
    period += (PERIOD_GAIN * error) / steps;
    return steps;
  };

  return {
    due(nowMs, intervalMs) {
      const before = clock;
      const steps = advance(nowMs);
      if (steps === 0) return false;
      const at = clock as number;
      nextDueMs ??= at;
      // How late this tick is against the due time, in ticks. While the period is being
      // measured a tick is the interval just seen (the target's, on the very first).
      const tick = period ?? (before === undefined ? intervalMs : at - before);
      const late = (at - nextDueMs) / tick;
      // No lean while the period is being measured: those ticks are the callbacks' own times.
      const threshold = period === undefined ? -0.5 : -(0.5 + (early ? HYSTERESIS : -HYSTERESIS));
      if (late < threshold) return false;
      if ((steps > 1 && late - 1 >= threshold) || late > 1.5) {
        // The refresh this frame was due on never called back, or the display is slower than
        // the target and every tick renders. The cadence starts again here.
        nextDueMs = at + intervalMs;
        early = false;
        return true;
      }
      early = late < 0;
      nextDueMs += intervalMs;
      return true;
    },
    refreshMs: () => period,
  };
}
