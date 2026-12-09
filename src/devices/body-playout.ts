import { resolveParameters, type ChannelResolver, type ParameterDriverContext, type ParameterRead } from "../domain/parameters/resolve.ts";
import { isParameterSlot } from "../domain/parameters/slots.ts";
import type { GraphNode } from "../domain/types/graph.ts";
import type { NodeDefinition } from "../domain/types/node-definition.ts";
import { BODY_SELECTOR_BYTES } from "../points/body-stream.ts";
import { smoothingFromParameters, type SmoothingSettings } from "./body-smoothing.ts";

/**
 * T1922b — THE PLAYOUT BUFFER for a live body: which recent sample, or which two and how far
 * between, a frame shows. Pure: no socket and no clock; every time is handed in. The session
 * (`hmr-studio.ts`) feeds it the samples as they arrive; a take (`body-take.ts`) feeds it the
 * same samples at their recorded arrival times, so a take plays back exactly as live did.
 *
 * Network interpolation's standard answer (a jitter buffer, as a game client or an RTP
 * receiver keeps one):
 *
 *  - each sample gets a DE-JITTERED timestamp at arrival, locked to the source's steady
 *    cadence: the period is the least-squares slope of the last {@link FIT_WINDOW} arrivals of
 *    the run against their frame numbers (a frame number counts the frames a slow pull
 *    skipped), and each stamp is the last one plus a period, moved {@link PHASE_GAIN} of the way
 *    toward the arrival. A sample the page took late, because its main thread was busy, is
 *    stamped where the cadence puts it. A gap longer than {@link GAP_PERIODS} periods or a
 *    discontinuity starts again from the arrival.
 *  - a frame presented at `now` shows the body at `T = now − D`: the two samples whose stamps
 *    bracket T, mixed by where T falls between them. D is the delay: Delay ms, or (0, the
 *    default) {@link AUTO_DELAY_PERIODS} periods of the fitted cadence, which leaves one period of
 *    room for a sample that arrives late before the frame has nothing to go to.
 *  - nothing after T (underflow: the stream is late or has stopped): the last two samples are
 *    EXTRAPOLATED for at most {@link EXTRAPOLATE_PERIODS} of a period past the newest, then the
 *    newest is HELD. The mode says which.
 *  - a discontinuity (a new person, one lost and found, a reconnect, a new topology) is never
 *    crossed: the old pose holds until T reaches the new sample, which then shows whole.
 *  - T1995b: a sample that arrives while the playout HOLDS (the person was missing, or the
 *    stream fell more than half a period behind the delay) is never shown by a jump: the session
 *    keeps the held pose as a bridge sample at the arrival's display time, and the lock's phase
 *    moves so the new sample is due a delay (or the glide its distance needs) after it arrived.
 *    A lasting rise in latency is re-locked on its first late sample; jitter that the delay
 *    rides out never holds, so it never moves the phase.
 *
 * The pose is then a function of the presentation time alone: no frame carries a glide into
 * the next, so frames that see two samples, or none, cannot beat against the source's clock.
 */

/** Arrivals the cadence fit runs over: about a second at 30 Hz. */
export const FIT_WINDOW = 30;
/** The fewest arrivals a period is fitted through; before that it is the run's mean interval. */
export const FIT_MIN = 4;
/**
 * How far a stamp moves toward its sample's arrival: a phase-locked loop on the fitted period.
 * Measured on HMR Studio's replay in the browser (15 s, 450 arrivals whose intervals ran 14 to
 * 58 ms): a gain of 1/8 left consecutive stamps 0.9 ms (sd) from a period apart, against 2.5 ms
 * for the fitted line's own endpoint and 8.9 ms for the raw arrivals.
 */
export const PHASE_GAIN = 1 / 8;
/** An interval longer than this many periods counts the frames it skipped. */
export const SKIP_PERIODS = 1.8;
/** An interval longer than this many periods is a stall: the fit starts again. */
export const GAP_PERIODS = 4;
/** The default delay, in periods of the fitted cadence. */
export const AUTO_DELAY_PERIODS = 2;
/** How far past the newest sample an underflow extrapolates, in periods, before it holds. */
export const EXTRAPOLATE_PERIODS = 0.5;

/** One sample as the playout keeps it. `bytes` is the GPU slot's layout (`points/body-stream.ts`). */
export interface PlayoutSample {
  readonly seq: number;
  readonly motion: number;
  readonly generation: number;
  /** When it arrived, on the caller's clock (ms). */
  readonly arrival: number;
  /** The de-jittered time the playout places it at (ms, same clock). */
  readonly stamp: number;
  readonly bytes: Uint8Array;
}

export interface PlayoutSettings {
  /** Off: every frame shows the newest sample, as it lands. */
  readonly interpolate: boolean;
  /** The delay D in ms; 0 is automatic ({@link AUTO_DELAY_PERIODS} periods). */
  readonly delayMs: number;
  /**
   * T1996b: the speed-adaptive filter each sample passes through before it is played out
   * (`body-smoothing.ts`). Absent, the samples pass as they came: a session built without
   * settings. A Body Mesh In's Smoothing is on unless it is switched off ({@link playoutFromParameters}).
   */
  readonly smoothing?: SmoothingSettings;
  /**
   * T2034b: how long (ms) the chosen person may be missing from a stream that keeps sending
   * before the `present` channel reads 0 (Body Mesh In's Absent After). Absent: {@link DEFAULT_ABSENT_AFTER_MS}.
   */
  readonly absentAfterMs?: number;
}

/** T2034b: Body Mesh In's Absent After by default, in ms: longer than a tracker's dropout, short for a body nobody is in. */
export const DEFAULT_ABSENT_AFTER_MS = 750;

export const DEFAULT_PLAYOUT: PlayoutSettings = { interpolate: true, delayMs: 0 };

/** A Body Mesh In's Interpolate and Delay (seconds), and its Smoothing (T1996b), as the playout reads them. */
export function playoutFromParameters(parameters: Readonly<Record<string, unknown>>): PlayoutSettings {
  const delay = parameters["delay"];
  const absentAfter = parameters["absentAfter"];
  return {
    interpolate: parameters["interpolate"] !== false,
    delayMs: typeof delay === "number" && Number.isFinite(delay) ? Math.max(0, delay) * 1000 : 0,
    smoothing: smoothingFromParameters(parameters),
    absentAfterMs: typeof absentAfter === "number" && Number.isFinite(absentAfter) ? Math.max(0, absentAfter) * 1000 : DEFAULT_ABSENT_AFTER_MS,
  };
}

/** T2073b: the parameters {@link playoutFromParameters} reads. */
export const PLAYOUT_PARAMETERS: readonly string[] = ["interpolate", "delay", "smoothing", "minCutoff", "beta", "dCutoff", "absentAfter"];

/**
 * T2073b — A PLAYOUT SETTING SOMETHING DRIVES, AT A FRAME. A Body Mesh In whose Absent After
 * (or Delay, Interpolate, a Smoothing setting) is an expression has its playout read through
 * the one parameter read path (`domain/parameters/resolve.ts`) with `read`, the frame's read as
 * the host builds it; the host hands the answer to `configure` before it presents the frame.
 * A slot that does not resolve keeps its static value, as any parameter does (the compile
 * reports it). Undefined when every one of them is a plain value: the stored playout stands,
 * and nothing is resolved.
 */
export function drivenPlayout(node: GraphNode, definition: NodeDefinition | undefined, read: () => ParameterRead): PlayoutSettings | undefined {
  return playoutIsDriven(node.parameters) ? playoutFromParameters(resolveParameters(node, definition, read()).values) : undefined;
}

/** T2073b: one of the playout's parameters is not a plain value, so the stored playout is not the one to configure. */
export function playoutIsDriven(parameters: Readonly<Record<string, unknown>>): boolean {
  return PLAYOUT_PARAMETERS.some((key) => {
    const stored = parameters[key];
    return isParameterSlot(stored) && stored.mode !== "static";
  });
}

/** What a host asks {@link DrivenPlayouts} with: the node as the frame's graph holds it, and the frame's read. */
export interface DrivenPlayoutAsk {
  readonly node: GraphNode;
  /** The graph the node was read from (the flattening, the document): another one is another answer. */
  readonly graph: object;
  readonly frame: object;
  /** The channels the frame's read resolves with, as they stand now. */
  readonly channels: ChannelResolver | undefined;
  readonly definition: () => NodeDefinition | undefined;
  /** The frame's read (`parameterReadOptions`) over `channels`, which is the host's with its reads noted. Built only when the playout is resolved. */
  readonly read: (channels: ChannelResolver | undefined) => ParameterRead;
}

/**
 * T2073b — {@link drivenPlayout}, RESOLVED ONCE. A frame asks for a body many times: six fed
 * buffers, and every parameter that reads one of its channels (a show's fifty Geometries on
 * `present`). The playout is resolved the first time a frame asks, and again in that frame only
 * when a channel the resolve read answers differently: the value graph asks first, with the
 * channels of the frame before, and the frame's own channels exist after it. So at most twice
 * a frame for a node, whoever asks and however often; every other ask costs the channels the
 * resolve read (one, for a slider) and nothing is built. A node whose playout is plain values
 * costs a lookup. Undefined for one, and for a node asked while it is being resolved (its
 * expression reads its own channels: they answer as they stand).
 */
export interface DrivenPlayouts {
  at(ask: DrivenPlayoutAsk): PlayoutSettings | undefined;
}

export function createDrivenPlayouts(): DrivenPlayouts {
  interface Entry {
    readonly parameters: object;
    readonly driven: boolean;
    graph: object | undefined;
    frame: object | undefined;
    playout: PlayoutSettings | undefined;
    reads: ReadonlyArray<{ readonly channel: string; readonly context: ParameterDriverContext; readonly value: unknown }>;
    busy: boolean;
  }
  const entries = new Map<string, Entry>();
  return {
    at(ask) {
      let entry = entries.get(ask.node.id);
      if (entry === undefined || entry.parameters !== ask.node.parameters) {
        entry = { parameters: ask.node.parameters, driven: playoutIsDriven(ask.node.parameters), graph: undefined, frame: undefined, playout: undefined, reads: [], busy: false };
        entries.set(ask.node.id, entry);
      }
      if (!entry.driven || entry.busy) return undefined;
      entry.busy = true;
      try {
        const channels = ask.channels;
        if (entry.playout !== undefined && entry.frame === ask.frame && entry.graph === ask.graph && entry.reads.every((read) => Object.is(channels?.(read.channel, read.context), read.value))) {
          return entry.playout;
        }
        const reads: Array<{ channel: string; context: ParameterDriverContext; value: unknown }> = [];
        const noted: ChannelResolver | undefined =
          channels === undefined
            ? undefined
            : (channel, context) => {
                const value = channels(channel, context);
                reads.push({ channel, context, value });
                return value;
              };
        entry.playout = playoutFromParameters(resolveParameters(ask.node, ask.definition(), ask.read(noted)).values);
        entry.frame = ask.frame;
        entry.graph = ask.graph;
        entry.reads = reads;
        return entry.playout;
      } finally {
        entry.busy = false;
      }
    },
  };
}

/** 0 nothing yet; 1 between two samples; 2 extrapolating past the newest; 3 holding one sample. */
export type PlayoutMode = 0 | 1 | 2 | 3;
export const PLAYOUT_NONE: PlayoutMode = 0;
export const PLAYOUT_INTERPOLATE: PlayoutMode = 1;
export const PLAYOUT_EXTRAPOLATE: PlayoutMode = 2;
export const PLAYOUT_HOLD: PlayoutMode = 3;

export interface BodyPlayout {
  readonly from: PlayoutSample;
  readonly to: PlayoutSample;
  /** 0 is `from`, 1 is `to`; above 1 while extrapolating. */
  readonly weight: number;
  readonly mode: PlayoutMode;
  /** The delay in use (ms). */
  readonly delayMs: number;
  /** The newest sample's stamp less the time shown: how much later a sample may still come. Negative in underflow. */
  readonly marginMs: number;
  /**
   * T1996b: the body moves on screen, so its velocity is shown: between two samples, extrapolating,
   * or (Interpolate off) a newest sample whose successor is not yet overdue. False while a pose is
   * held: the stream stopped, the person left, or a discontinuity waits to be due.
   */
  readonly moving: boolean;
}

/**
 * What the source says about a sample, when it says it: HMR Studio's frame number and its own
 * clock's time for the frame (ms; its clock is not the page's, so only differences are used).
 */
export interface SourceTiming {
  readonly frameId?: number;
  readonly sourceMs?: number;
}

/** What the session knows about a sample that the cadence cannot (T1995b). */
export interface StampOptions {
  /**
   * The earliest stamp the sample may take: the lock's phase moves there, so the samples after
   * it follow on from it. The session sets it when the sample arrived while the playout held
   * (`hmr-studio.ts`): the display time at the arrival plus the glide to the sample.
   */
  readonly notBefore?: number;
  /**
   * The session carries the motion across the frames before this sample (a person back after a
   * loss longer than {@link GAP_PERIODS}): they are counted, not a reason to start again.
   */
  readonly across?: boolean;
}

/**
 * The de-jitter of one stream: a sample's stamp from its arrival. `restart` begins a new run
 * (a discontinuity); a gap restarts it on its own.
 */
export interface Cadence {
  /**
   * The stamp of a sample that arrived at `arrival`. With the source's frame number, frames a
   * slow pull skipped are counted exactly; with its clock, the period is fitted to that clock
   * rather than to the arrivals.
   */
  stamp(arrival: number, source?: SourceTiming, options?: StampOptions): number;
  restart(): void;
  /** The fitted period (ms), or undefined before two arrivals of one run. */
  period(): number | undefined;
}

export function createCadence(): Cadence {
  let frames: number[] = [];
  let arrivals: number[] = [];
  /** What the period is fitted to: the source's clock when every sample of the run carried it, else the arrivals. */
  let times: number[] = [];
  let sourceClock = false;
  let lastFrameId: number | undefined;
  /** The run's newest stamp, or undefined at the start of a run. */
  let runStamp: number | undefined;
  /** The newest stamp of any run: stamps never go backwards across runs either. */
  let lastStamp: number | undefined;
  let slope: number | undefined;
  /** The last period any run measured: a new run counts its first frames in it. */
  let knownPeriod: number | undefined;

  /** The least-squares slope of arrival against frame number over the window. */
  const fitSlope = (): number | undefined => {
    const count = frames.length;
    if (count < FIT_MIN) return undefined;
    let sumN = 0;
    let sumA = 0;
    for (let index = 0; index < count; index += 1) {
      sumN += frames[index] as number;
      sumA += times[index] as number;
    }
    const meanN = sumN / count;
    const meanA = sumA / count;
    let covariance = 0;
    let variance = 0;
    for (let index = 0; index < count; index += 1) {
      const dn = (frames[index] as number) - meanN;
      covariance += dn * ((times[index] as number) - meanA);
      variance += dn * dn;
    }
    if (variance === 0) return undefined;
    const fitted = covariance / variance;
    return fitted > 0 ? fitted : undefined;
  };

  const runPeriod = (): number | undefined => {
    if (slope !== undefined) return slope;
    const count = arrivals.length;
    if (count >= 2) return ((times[count - 1] as number) - (times[0] as number)) / ((frames[count - 1] as number) - (frames[0] as number));
    return knownPeriod;
  };

  const restart = (): void => {
    frames = [];
    arrivals = [];
    times = [];
    slope = undefined;
    runStamp = undefined;
  };

  return {
    stamp(arrival, source, options) {
      let period = runPeriod();
      const count = arrivals.length;
      const interval = count === 0 ? 0 : arrival - (arrivals[count - 1] as number);
      const frameId = source?.frameId;
      const counted = frameId !== undefined && lastFrameId !== undefined ? frameId - lastFrameId : undefined;
      lastFrameId = frameId;
      // A frame number that went back or leapt starts again from this arrival. Without frame
      // numbers, so does a stall; with them, a late arrival of the next frame is only late (a
      // page that was busy), and its stamp stays on the cadence. T1995b: a gap the session
      // carries the motion across is counted instead.
      const across = options?.across === true;
      const leapt = counted !== undefined && (counted < 1 || (!across && counted > GAP_PERIODS));
      const stalled = !across && counted === undefined && period !== undefined && interval > GAP_PERIODS * period;
      if (count > 0 && (leapt || stalled)) restart();
      period = runPeriod();
      const time = source?.sourceMs;
      let stamp = arrival;
      if (arrivals.length === 0 || runStamp === undefined) {
        frames = [0];
        arrivals = [arrival];
        times = [time ?? arrival];
        sourceClock = time !== undefined;
      } else {
        // The source's frame number counts a skipped frame exactly. Without it, a skip is
        // counted only when the interval is clearly two: a long interval of a jittery pair
        // (50 ms, then 17) is one frame late, not one frame lost.
        const steps = counted ?? (period !== undefined && interval > SKIP_PERIODS * period ? Math.round(interval / period) : 1);
        frames.push((frames[frames.length - 1] as number) + steps);
        arrivals.push(arrival);
        // The source's clock only while every sample of the run carried it.
        if (sourceClock && time !== undefined) {
          times.push(time);
        } else {
          sourceClock = false;
          times = [...arrivals];
        }
        if (arrivals.length > FIT_WINDOW) {
          frames.shift();
          arrivals.shift();
          times.shift();
        }
        if (period !== undefined) {
          const predicted = runStamp + (frames[frames.length - 1]! - frames[frames.length - 2]!) * period;
          // The first arrivals of a run average their phase (gain 1/n), then the lock holds at
          // PHASE_GAIN. A residual beyond a period (a page stall) moves it by a period at most.
          const residual = Math.min(Math.max(arrival - predicted, -period), period);
          stamp = predicted + Math.max(PHASE_GAIN, 1 / arrivals.length) * residual;
        }
      }
      slope = fitSlope();
      const measured = runPeriod();
      if (measured !== undefined && arrivals.length >= 2) knownPeriod = measured;
      // T1995b: the session's floor moves the phase itself (the run's stamp below), so the next
      // samples are predicted from it and the lock does not pull them back into the display's past.
      if (options?.notBefore !== undefined) stamp = Math.max(stamp, options.notBefore);
      // Never before the stamp ahead of it: the playout walks the samples in stamp order.
      if (lastStamp !== undefined) stamp = Math.max(stamp, lastStamp + 0.25 * (measured ?? 0));
      runStamp = stamp;
      lastStamp = stamp;
      return stamp;
    },
    restart,
    period: () => (arrivals.length >= 2 ? runPeriod() : knownPeriod),
  };
}

/** The delay a frame shows the body at, for these settings and this period. */
export function playoutDelay(settings: PlayoutSettings, periodMs: number | undefined): number {
  if (!settings.interpolate) return 0;
  if (settings.delayMs > 0) return settings.delayMs;
  return periodMs === undefined ? 0 : AUTO_DELAY_PERIODS * periodMs;
}

/**
 * What a frame presented at `now` shows, from `samples` in arrival order (oldest first).
 * Undefined while there are none.
 */
export function choosePlayout(
  samples: readonly PlayoutSample[],
  now: number,
  settings: PlayoutSettings,
  periodMs: number | undefined,
): BodyPlayout | undefined {
  const newest = samples[samples.length - 1];
  if (newest === undefined) return undefined;
  const delayMs = playoutDelay(settings, periodMs);
  const at = now - delayMs;
  const hold = (sample: PlayoutSample, mode: PlayoutMode, moving = false): BodyPlayout => ({ from: sample, to: sample, weight: 0, mode, delayMs, marginMs: newest.stamp - at, moving });
  // Interpolate off shows the newest as it lands: the body moves while the next is not overdue.
  if (!settings.interpolate) return hold(newest, PLAYOUT_HOLD, periodMs !== undefined && now - newest.stamp <= (1 + EXTRAPOLATE_PERIODS) * periodMs);
  let index = -1;
  for (let candidate = samples.length - 1; candidate >= 0; candidate -= 1) {
    if ((samples[candidate] as PlayoutSample).stamp <= at) {
      index = candidate;
      break;
    }
  }
  // Earlier than anything kept: the oldest, held (the first moments of a stream).
  if (index < 0) return hold(samples[0] as PlayoutSample, PLAYOUT_HOLD);
  const current = samples[index] as PlayoutSample;
  const next = samples[index + 1];
  if (next === undefined) {
    // Underflow: nothing after the time shown yet.
    const previous = samples[index - 1];
    if (previous === undefined || previous.motion !== current.motion || periodMs === undefined) return hold(current, PLAYOUT_HOLD);
    const span = current.stamp - previous.stamp;
    const limit = current.stamp + EXTRAPOLATE_PERIODS * periodMs;
    const weight = (Math.min(at, limit) - previous.stamp) / span;
    return { from: previous, to: current, weight, mode: at <= limit ? PLAYOUT_EXTRAPOLATE : PLAYOUT_HOLD, delayMs, marginMs: newest.stamp - at, moving: at <= limit };
  }
  // A discontinuity is never crossed: this pose holds until the next one is due.
  if (next.motion !== current.motion) return hold(current, PLAYOUT_INTERPOLATE);
  return {
    from: current,
    to: next,
    weight: (at - current.stamp) / (next.stamp - current.stamp),
    mode: PLAYOUT_INTERPOLATE,
    delayMs,
    marginMs: newest.stamp - at,
    moving: true,
  };
}

/** One fed buffer's newest bytes; `frameId` advances when they change (§V1025). */
export interface PlayoutFeed {
  readonly frameId: number;
  readonly bytes: Uint8Array;
}

/**
 * The two GPU slots a pose pass mixes, and the selector that says which is which and how far
 * between. A sample is uploaded once, into the slot the pair does not need, when the pair first
 * needs it; the selector ({@link BODY_SELECTOR_BYTES}) changes every frame. T1996b: its fifth
 * word is the playout's `moving`: a held pose's velocity is zero. T2028b: its sixth is `gone`: the
 * pose shown is the last of a person who has left (what Body Mesh In's Lost: Hide draws nothing for).
 */
export interface GpuSlots {
  assign(playout: BodyPlayout, gone?: boolean): void;
  slot(index: 0 | 1): PlayoutFeed | undefined;
  selector(): PlayoutFeed | undefined;
  /** These bytes are about to be overwritten: a slot that holds them is emptied. */
  release(bytes: Uint8Array): void;
}

export function createGpuSlots(): GpuSlots {
  const held: Array<PlayoutSample | undefined> = [undefined, undefined];
  const versions = [0, 0];
  const selector = new Uint8Array(BODY_SELECTOR_BYTES);
  const view = new DataView(selector.buffer);
  let selectorVersion = 0;
  let assigned = false;

  const place = (sample: PlayoutSample, keep: PlayoutSample): number => {
    const found = held.findIndex((entry) => entry === sample);
    if (found >= 0) return found;
    const free = held[0] === keep ? 1 : 0;
    held[free] = sample;
    versions[free] = (versions[free] as number) + 1;
    return free;
  };

  return {
    assign(playout, gone = false) {
      const from = place(playout.from, playout.to);
      const to = place(playout.to, playout.from);
      const words = [from, to];
      const weight = Math.fround(playout.weight);
      const moving = playout.moving ? 1 : 0;
      const left = gone ? 1 : 0;
      if (assigned && view.getUint32(0, true) === words[0] && view.getUint32(4, true) === words[1] && view.getFloat32(8, true) === weight && view.getFloat32(16, true) === moving && view.getUint32(20, true) === left) return;
      view.setUint32(0, from, true);
      view.setUint32(4, to, true);
      view.setFloat32(8, weight, true);
      view.setUint32(12, 1, true);
      view.setFloat32(16, moving, true);
      view.setUint32(20, left, true);
      selectorVersion += 1;
      assigned = true;
    },
    slot(index) {
      const sample = held[index];
      return sample === undefined ? undefined : { frameId: versions[index] as number, bytes: sample.bytes };
    },
    selector: () => (assigned ? { frameId: selectorVersion, bytes: selector } : undefined),
    release(bytes) {
      for (let index = 0; index < 2; index += 1) if (held[index]?.bytes === bytes) held[index] = undefined;
    },
  };
}
