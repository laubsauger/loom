import type { TimelineWindow } from "./timeline.ts";

/**
 * T2032b — HOW EVENLY FRAMES CAME, over a window of the timeline the hub already keeps
 * (`timeline.ts`): nothing new is measured per frame for it. A live show that stutters has
 * to be told apart from a body stream that stutters, and one frame rate does not do that:
 * 58 fps is a steady loop or two long frames a second.
 *
 * Read on demand (the runtime metrics query, the desktop app's timing line), never per
 * frame. GPU figures follow §V86: a real timestamp-query extent or null, and the frames
 * whose timing was lost are counted, not hidden.
 */

/** A window's spread, milliseconds; null where there is nothing to spread. */
export interface PacingSpread {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** A frame is over budget when it came later than this many target intervals after the one before. */
export const OVER_BUDGET_FACTOR = 1.5;

/** The buckets of {@link FramePacing.refreshes}: the last holds every longer frame. */
export const REFRESH_BUCKETS = 4;

/** How many of a window's dearest passes are named. */
export const PACING_TOP_PASSES = 3;

export interface FramePacing {
  /** Frames in the window, and those with an interval before them (a frame after a pause has none). */
  readonly frames: number;
  /** The interval the project's frame rate asks for, ms. */
  readonly targetMs: number;
  /** Time between one rendered frame and the next. */
  readonly intervalMs: PacingSpread | null;
  /** Frames that came more than {@link OVER_BUDGET_FACTOR} target intervals after the one before: a missed refresh at least. */
  readonly overBudget: number;
  /** B333: the display's refresh period, ms, as the loop's pacing measured it. Null where nothing did. */
  readonly refreshMs: number | null;
  /**
   * B333: how long each frame stayed up, counted in refreshes (its interval over
   * {@link refreshMs}, to the nearest, at least one): frames of one refresh, two, three, and
   * {@link REFRESH_BUCKETS} or more. A loop that holds its rate has every frame in the one or
   * two buckets either side of `refresh rate / frame rate`; a frame beyond them waited for a
   * refresh it should have had. Null without a refresh period.
   */
  readonly refreshes: readonly number[] | null;
  /** Main-thread time of a frame: values, encode, observers. Null where no frame loop times it. */
  readonly cpuMs: PacingSpread | null;
  /** GPU extent of a frame (earliest pass begin to latest pass end). Null without timestamp queries. */
  readonly gpuMs: PacingSpread | null;
  /** Timed frames in the window whose GPU timing was lost: `gpuMs` is over the others only. */
  readonly gpuTimingLost: number;
  /**
   * The passes that cost most GPU time, dearest first: each one's mean over the frames in
   * which it was among that frame's three dearest (`frames` says in how many).
   */
  readonly topPasses: ReadonlyArray<{ readonly passId: string; readonly ms: number; readonly frames: number }>;
}

/** Nearest rank, as `devices/stream-timing.ts` spreads a series: the two read alike. */
function spread(values: number[]): PacingSpread | null {
  const n = values.length;
  if (n === 0) return null;
  values.sort((a, b) => a - b);
  const rank = (fraction: number): number => values[Math.max(0, Math.ceil(fraction * n) - 1)] as number;
  return { n, p50: rank(0.5), p95: rank(0.95), max: values[n - 1] as number };
}

export function framePacing(window: TimelineWindow, fps: number): FramePacing {
  const targetMs = 1000 / fps;
  const intervals = window.intervalMs.filter((ms) => Number.isFinite(ms));
  const overBudget = intervals.reduce((count, ms) => count + (ms > OVER_BUDGET_FACTOR * targetMs ? 1 : 0), 0);
  const passes = new Map<string, { sum: number; frames: number }>();
  for (const sample of window.gpu) {
    for (const { passId, ms } of sample.top) {
      const entry = passes.get(passId) ?? { sum: 0, frames: 0 };
      entry.sum += ms;
      entry.frames += 1;
      passes.set(passId, entry);
    }
  }
  const topPasses = [...passes]
    .map(([passId, { sum, frames }]) => ({ passId, ms: sum / frames, frames }))
    .sort((a, b) => b.ms - a.ms || (a.passId < b.passId ? -1 : 1))
    .slice(0, PACING_TOP_PASSES);
  const refreshMs = window.refreshMs ?? null;
  let refreshes: number[] | null = null;
  if (refreshMs !== null && refreshMs > 0) {
    refreshes = new Array<number>(REFRESH_BUCKETS).fill(0);
    for (const ms of intervals) {
      const bucket = Math.min(REFRESH_BUCKETS, Math.max(1, Math.round(ms / refreshMs))) - 1;
      refreshes[bucket] = (refreshes[bucket] as number) + 1;
    }
  }
  return {
    frames: window.frameAt.length,
    targetMs,
    // Spread sorts in place: the buckets above read the intervals in order first.
    intervalMs: spread(intervals),
    overBudget,
    refreshMs,
    refreshes,
    cpuMs: spread((window.cpuMs ?? []).filter((ms) => Number.isFinite(ms))),
    gpuMs: spread(window.gpu.map((sample) => sample.gpuMs)),
    gpuTimingLost: window.marks.reduce((count, mark) => count + (mark.kind === "timing-lost" ? 1 : 0), 0),
    topPasses,
  };
}
