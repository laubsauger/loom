import type { HmrFrameTiming } from "./hmr-studio-protocol.ts";

/**
 * T2032b — WHERE A LIVE BODY LOSES TIME, MEASURED ON ARRIVAL. The owner, running a show
 * (camera → HMR Studio → Loom → WHIP → projector) and seeing it stutter: *"make sure to
 * instrument stuff so we know where we may lose stuff. different hmr stack parts, loom and
 * the inbetweens"*.
 *
 * This is the stream's half: what one address's socket did, counted as it happens and read
 * when somebody asks. Pure: it is TOLD every time (the stream's clock, and a wall clock for
 * the one comparison that needs it), so a test scripts a sequence of arrivals and reads back
 * exact numbers. Always on: an arrival costs a few array writes, and the sorting a
 * percentile needs happens only in `read`.
 *
 * THE CLOCKS, stated once. Intervals, the pull's round trip and the handling time are
 * differences on ONE clock, the stream's (`performance.now()` in the app): exact. The
 * sender's own figures (`cameraMs`, `senderMs`, `computeMs`, `queueMs`) are differences on
 * ITS clock, or measured by it: exact too.
 * Only `transitMs` and `transportMs` compare the two machines' clocks, and they are given only
 * while the sender's timestamp reads within {@link CLOCK_AGREE_MS} of this machine's wall
 * clock (`senderClock: "wall"`). That holds when HMR Studio stamps frames with the wall
 * clock and runs on this machine, or on one whose clock is synchronised to it; an offset
 * between two machines' clocks is in those figures one for one, and a negative figure is
 * that offset showing. A sender that stamps with a clock of its own (seconds since it
 * started, a video's time) reads `"unrelated"`, and nothing is guessed from it.
 */

/** A rolling window's spread, milliseconds. */
export interface TimingSpread {
  /** Samples it is over. */
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** Samples a series keeps: seventeen seconds of a 30 Hz stream, eight of a 60 Hz one. */
export const TIMING_SERIES_CAPACITY = 512;

export interface TimingSeries {
  push(value: number): void;
  /** Samples pushed since the series was made (not capped by what it keeps). */
  count(): number;
  /** The spread of the newest `last` samples it keeps (all of them when absent); null with none. */
  spread(last?: number): TimingSpread | null;
}

/** The value at `fraction` of `sorted` by nearest rank: the smallest value with that share at or below it. */
const rank = (sorted: Float64Array, fraction: number): number => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] as number;

export function timingSeries(capacity = TIMING_SERIES_CAPACITY): TimingSeries {
  const values = new Float64Array(capacity);
  let pushed = 0;
  return {
    push(value) {
      values[pushed % capacity] = value;
      pushed += 1;
    },
    count: () => pushed,
    spread(last = capacity) {
      const n = Math.min(pushed, capacity, Math.max(0, Math.floor(last)));
      if (n === 0) return null;
      const newest = new Float64Array(n);
      for (let back = 0; back < n; back += 1) newest[back] = values[(pushed - 1 - back) % capacity] as number;
      newest.sort();
      return { n, p50: rank(newest, 0.5), p95: rank(newest, 0.95), max: newest[n - 1] as number };
    },
  };
}

/** How many whole seconds a rate is averaged over. */
export const RATE_SECONDS = 5;

/** Events a second, over the last {@link RATE_SECONDS} WHOLE seconds of the clock it is told (so it steps once a second). */
export interface RateMeter {
  note(at: number, count?: number): void;
  perSecond(now: number): number;
}

export function createRateMeter(): RateMeter {
  const slots = RATE_SECONDS + 1;
  const second = new Float64Array(slots).fill(Number.NaN);
  const counts = new Float64Array(slots);
  return {
    note(at, count = 1) {
      const which = Math.floor(at / 1000);
      const slot = ((which % slots) + slots) % slots;
      if (second[slot] !== which) {
        second[slot] = which;
        counts[slot] = 0;
      }
      counts[slot] = (counts[slot] as number) + count;
    },
    perSecond(now) {
      const current = Math.floor(now / 1000);
      let sum = 0;
      for (let slot = 0; slot < slots; slot += 1) {
        const which = second[slot] as number;
        if (which < current && which >= current - RATE_SECONDS) sum += counts[slot] as number;
      }
      return sum / RATE_SECONDS;
    },
  };
}

/** How far the sender's timestamp may read from this machine's wall clock and still be the same clock (ms). */
export const CLOCK_AGREE_MS = 60_000;

/** `none`: no sender timestamp, or no wall clock here. `wall`: it reads as this wall clock. `unrelated`: it does not. */
export type SenderClock = "none" | "wall" | "unrelated";

/** What an arriving frame says about itself: the fields of an `HmrMeshFrame` this reads. */
export interface ArrivedFrame {
  readonly frameId?: number;
  /** The frame's time on the sender's clock, SECONDS (the header's `ts`). */
  readonly sourceTs?: number;
  readonly timing?: HmrFrameTiming;
}

export interface StreamTimingRead {
  /** Mesh frames received, and pulls answered with nothing new (the sender had no frame for half a second). */
  readonly frames: number;
  readonly empties: number;
  /**
   * Frame numbers missing between one arrival and the next, summed: source frames that never
   * reached Loom. Whether the sender dropped them or Loom pulled too slowly, its own counters say.
   */
  readonly skipped: number;
  readonly skippedPerSec: number;
  /** Arrivals that carried the frame number of the one before. */
  readonly repeated: number;
  /** Frame numbers that went BACK (a replay looped, the sender restarted): not counted as skipped. */
  readonly restarts: number;
  /** Time between one frame's arrival and the next (a stall the sender answered `depth-empty` in is inside it). */
  readonly arrivalMs: TimingSpread | null;
  /**
   * A pull sent to its frame's bytes received. The bridge answers a pull with the NEXT frame, so
   * this is mostly the wait for that frame: about one sender period when Loom keeps up.
   */
  readonly pullMs: TimingSpread | null;
  /** A frame's bytes received to everything done with them on arrival: the header and people parsed, the slot table, every reading node's copy and smoothing. */
  readonly decodeMs: TimingSpread | null;
  readonly senderClock: SenderClock;
  /** AGE AT ARRIVAL: the sender's capture time (else its send time, else its `ts`) to the bytes received here. Only while `senderClock` is `wall`. */
  readonly transitMs: TimingSpread | null;
  /** TRANSPORT: the sender's send time to the bytes received here: the socket, and this page's turn to read it. Only while `wall`. */
  readonly transportMs: TimingSpread | null;
  /** HMR QUEUE: the sender's finish time to its send time, on its own clock: a finished frame waiting to be pulled. */
  readonly queueMs: TimingSpread | null;
  /** Capture to the sender picking the frame up, as it reports it: the camera's side. */
  readonly cameraMs: TimingSpread | null;
  /** Capture to finish on the sender's own clock, when it sends both. */
  readonly senderMs: TimingSpread | null;
  /** The sender's compute total, as it reports it. */
  readonly computeMs: TimingSpread | null;
}

export interface StreamTiming {
  /** A pull was sent at `at`. */
  pulled(at: number): void;
  /**
   * A mesh frame's bytes arrived at `at`; `wallAt` is this machine's wall clock then (epoch ms),
   * when the host has one. Returns the frame's transit (ms) while the sender's clock compares.
   */
  arrived(at: number, wallAt: number | undefined, frame: ArrivedFrame): number | undefined;
  /** Everything done with the last arrival took `ms`. */
  handled(ms: number): void;
  /** A pull was answered with nothing new. */
  empty(): void;
  /** The socket closed or opened: nothing is measured from before it to after it. */
  reset(): void;
  /** Rises with every arrival and every empty answer: what a cached read is good until. */
  version(): number;
  /** `last`: how many of the newest arrivals the spreads are over (all kept when absent). */
  read(now: number, last?: number): StreamTimingRead;
}

export function createStreamTiming(): StreamTiming {
  const arrival = timingSeries();
  const pull = timingSeries();
  const decode = timingSeries();
  const transit = timingSeries();
  const transport = timingSeries();
  const queue = timingSeries();
  const camera = timingSeries();
  const sender = timingSeries();
  const compute = timingSeries();
  const skips = createRateMeter();
  let frames = 0;
  let empties = 0;
  let skipped = 0;
  let repeated = 0;
  let restarts = 0;
  let pulledAt: number | undefined;
  let lastAt: number | undefined;
  let lastFrameId: number | undefined;
  let clock: SenderClock = "none";
  return {
    pulled(at) {
      pulledAt = at;
    },
    arrived(at, wallAt, frame) {
      frames += 1;
      if (pulledAt !== undefined) pull.push(at - pulledAt);
      pulledAt = undefined;
      if (lastAt !== undefined) arrival.push(at - lastAt);
      lastAt = at;
      if (frame.frameId !== undefined && lastFrameId !== undefined) {
        const step = frame.frameId - lastFrameId;
        if (step === 0) repeated += 1;
        else if (step < 0) restarts += 1;
        else if (step > 1) {
          skipped += step - 1;
          skips.note(at, step - 1);
        }
      }
      lastFrameId = frame.frameId;
      const timing = frame.timing;
      if (timing?.computeMs !== undefined) compute.push(timing.computeMs);
      if (timing?.pickupMs !== undefined) camera.push(timing.pickupMs);
      if (timing?.captureMs !== undefined && timing.doneMs !== undefined) sender.push(timing.doneMs - timing.captureMs);
      if (timing?.sentMs !== undefined && timing.doneMs !== undefined) queue.push(timing.sentMs - timing.doneMs);
      const stamped = timing?.captureMs ?? timing?.sentMs ?? (frame.sourceTs === undefined ? undefined : frame.sourceTs * 1000);
      if (stamped === undefined || wallAt === undefined) {
        clock = "none";
        return undefined;
      }
      if (Math.abs(wallAt - stamped) > CLOCK_AGREE_MS) {
        clock = "unrelated";
        return undefined;
      }
      clock = "wall";
      transit.push(wallAt - stamped);
      if (timing?.sentMs !== undefined) transport.push(wallAt - timing.sentMs);
      return wallAt - stamped;
    },
    handled(ms) {
      decode.push(ms);
    },
    empty() {
      empties += 1;
      pulledAt = undefined;
    },
    reset() {
      pulledAt = undefined;
      lastAt = undefined;
      lastFrameId = undefined;
    },
    version: () => frames + empties,
    read(now, last) {
      const wall = clock === "wall";
      return {
        frames,
        empties,
        skipped,
        skippedPerSec: skips.perSecond(now),
        repeated,
        restarts,
        arrivalMs: arrival.spread(last),
        pullMs: pull.spread(last),
        decodeMs: decode.spread(last),
        senderClock: clock,
        transitMs: wall ? transit.spread(last) : null,
        transportMs: wall ? transport.spread(last) : null,
        queueMs: queue.spread(last),
        cameraMs: camera.spread(last),
        senderMs: sender.spread(last),
        computeMs: compute.spread(last),
      };
    },
  };
}
