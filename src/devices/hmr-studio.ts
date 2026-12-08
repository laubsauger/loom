import {
  BODY_HEADER,
  BODY_HEADER_BYTES,
  bodyAdjacency,
  bodySampleWords,
  writeBodyHeader,
} from "../points/body-stream.ts";
import {
  DEFAULT_ABSENT_AFTER_MS,
  DEFAULT_PLAYOUT,
  GAP_PERIODS,
  PLAYOUT_EXTRAPOLATE,
  PLAYOUT_HOLD,
  PLAYOUT_NONE,
  choosePlayout,
  createCadence,
  createGpuSlots,
  playoutDelay,
  type BodyPlayout,
  type PlayoutFeed,
  type PlayoutSample,
  type PlayoutSettings,
} from "./body-playout.ts";
import { PROBATION_FRAMES, RETURN_REACH_M, RETURN_SPEED_MPS, createBodySlotTable, returnReach, type BodySlotTable } from "./body-slots.ts";
import { createBodySmoother, sameSmoothing } from "./body-smoothing.ts";
import { createRateMeter, createStreamTiming, type StreamTimingRead } from "./stream-timing.ts";
import {
  HMR_STUDIO_COORDINATES,
  HmrProtocolError,
  formatHmrJointTable,
  hmrJointNames,
  parseHmrMeshFrame,
  parseHmrText,
  readHmrReady,
  readHmrMeshOptions,
  hmrMaxPersons,
  type HmrMeshFrame,
  type HmrPerson,
  type HmrReady,
} from "./hmr-studio-protocol.ts";

/**
 * T1891b — THE HMR STUDIO CLIENT: the socket, its pull loop and its clock, OUTSIDE the
 * graph. A Body Mesh In node reads six buffers this fills (`points/body-stream.ts`) and the
 * channels it reports; the node never sees a socket or a wall clock (§V44, §V182).
 *
 * Two halves. The SESSION is pure: it is told what arrived and when (an injected clock), and
 * it decides who is tracked, when the motion is discontinuous, when the reference is taken,
 * and — T1922b — what a frame presented at a given time shows (the playout buffer,
 * `body-playout.ts`). The CLIENT owns the WebSocket: it asks for the model, pulls one frame at
 * a time (the bridge answers each `depth-step` with one frame or `depth-empty`), and dials
 * again a second after the socket closes. Both run in a browser tab, in the desktop app and in
 * Node (which has a global WebSocket).
 *
 * What the session counts, and why:
 *
 *  - `motion` rises when what is shown cannot be reached by moving: the first sample, a new
 *    track id, a person found again after a `depth-empty` or a closed socket, a frame number
 *    that went back or leapt, a change of the person asked for, a change of topology. The
 *    playout never mixes across it, so a simulation never sees a fake swing.
 *  - T1942b: a person found again after a SHORT DROPOUT is not a discontinuity: the same track
 *    id, back within {@link GAP_PERIODS} frame numbers of its last sample (at most three frames
 *    lost; without frame numbers, within that many fitted periods), with no stall, close or
 *    change of choice between, and no joint or vertex more than {@link RETURN_REACH_M} from where
 *    the last sample had it. The playout glides across the gap and nothing rises. Measured on
 *    two takes of HMR Studio's replay (110 s, 22 such returns): the largest move at a return was
 *    18.8 cm; the person's own largest move over four frame numbers is 40.7 cm at the 99th
 *    percentile; a take's loop cut moves 97.6 cm. While the person is missing the pose holds and
 *    `tracked` reads 0, as for any loss.
 *  - T1995b: the same track id may come back later, within {@link RETURN_GAP_PERIODS} frame
 *    numbers, and as far from the held pose as {@link RETURN_SPEED_MPS} carries a person in the
 *    time between ({@link returnReach}): still one motion. Any sample that arrives while the
 *    playout holds is reached by a glide from the pose on screen (a bridge sample), not a jump.
 *  - T2028b: WHO Person By Index shows is no longer the session's to decide: it reads a slot of
 *    its stream's table (`body-slots.ts`), which applies the rules below once for every node on
 *    the stream, so two nodes never show one person. A session built alone owns a table of its
 *    own. What stays here is how the pose it is handed is shown: discontinuity, return and
 *    glide, cadence, smoothing, reference, playout.
 *  - T1949b: Person By Index FOLLOWS the track it shows. HMR Studio orders a frame's persons by
 *    the detector's score, and a fragment of the person (a box over their upper or lower half)
 *    can score above the whole person for one to three frames; ByteTrack also flips one body
 *    between two ids every frame or two. So the index picks a track only while nobody is
 *    followed; then that track is shown wherever it stands in the frame, until it has been gone
 *    longer than the dropout bound above. While it is missing, another id within
 *    {@link RETURN_REACH_M} of the held pose at every joint and vertex is the same body under a
 *    new id: followed on as one motion. A free pick takes only a track seen in
 *    {@link PROBATION_FRAMES} frames of its run, except in the session's first frame. Measured
 *    on two takes of HMR Studio's replay: `docs/body-playout-and-takes-2026-12-01.md` §2.
 *  - `generation` rises with `motion` and on every reference capture: what a network resets a
 *    simulation or a binding on. At most once per sample. The channel reads the generation of
 *    the sample SHOWN, so it changes on the frame the picture does.
 *  - every sample is stamped on arrival against the source's cadence, and kept in a ring of
 *    {@link RING_SAMPLES}; a frame shows the pair that brackets its presentation time less the
 *    delay.
 */

/**
 * Samples kept for the playout: the pair a frame mixes is two or three back at the default
 * delay. T1995b: a return's bridge is needed until the glide reaches the return, at most
 * {@link RETURN_GAP_PERIODS} periods after it arrived, and the lock gives that lag back one
 * sample at a time: the delay's two, the window's ten, the bridge and the pair.
 */
export const RING_SAMPLES = 16;

/** How long after a closed socket the client dials again. */
export const HMR_RETRY_MS = 1000;
/** T2028b: how long a request for more people waits for its answer before the stream says so (a rig replay answers nothing). */
export const HMR_PEOPLE_ANSWER_MS = 2000;

// T2028b: the same-body bounds live with the slot table that applies them across slots.
export { PROBATION_FRAMES, RETURN_REACH_M, RETURN_SPEED_MPS, returnReach };

/**
 * T1995b — the most frame numbers (or, without them, fitted periods) after the person's last
 * sample that the same track id may come back in and be glided to. The longest loss recorded on
 * HMR Studio's replay is seven frames with nobody detected, eight frame numbers (the 20 s take at
 * 13.2 s; T1949b's 95 s take lost seven at 47.97 s); at 10 the reach allowed is a metre, the
 * largest move between two moments of one take (its loop cut, 97.6 cm), past which it no longer
 * tells a body from a place.
 */
export const RETURN_GAP_PERIODS = 10;

export type BodySelection =
  | { readonly by: "index"; readonly index: number }
  | { readonly by: "track"; readonly trackId: number };

/** A Body Mesh In's Person, Person Index and Track Id as the session reads them. */
export function selectionFromParameters(parameters: Readonly<Record<string, unknown>>): BodySelection {
  const index = parameters["personIndex"];
  const trackId = parameters["trackId"];
  return parameters["person"] === "track"
    ? { by: "track", trackId: typeof trackId === "number" ? Math.round(trackId) : 1 }
    : { by: "index", index: typeof index === "number" ? Math.max(0, Math.round(index)) : 0 };
}

/** One fed buffer's newest bytes; `frameId` advances when they change (§V1025). */
export type BodyFeed = PlayoutFeed;

/** What the stream measured: the node's compile-time facts. */
export interface BodyTopology {
  readonly vertices: number;
  readonly triangles: number;
  /** `index:name`, space-separated: the node's Joints fact. */
  readonly joints: string;
  readonly jointCount: number;
}

/** The numbers a network reads as `op('body_x').chan.<name>`. */
export interface BodyChannels {
  readonly connected: number;
  readonly persons: number;
  readonly tracked: number;
  /** T2034b: 1 while the node has a person to draw; 0 before anyone and once they have been missing longer than Absent After. */
  readonly present: number;
  readonly trackId: number;
  readonly score: number;
  readonly ageMs: number;
  readonly frames: number;
  readonly generation: number;
  readonly intervalMs: number;
  readonly delayMs: number;
  readonly playout: number;
  /** T2030b: the hips' midpoint of the pose shown, in HMR Studio's floor frame (metres), before any placement. */
  readonly roomX: number;
  readonly roomY: number;
  readonly roomZ: number;
  /** T2030b: the same point where the node draws it: after Recenter, Turn and Stage Point. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** T2032b: the stream's arrivals as measured (`stream-timing.ts`), and this node's own lateness. Zero where nothing measures. */
  readonly arrivalMs: number;
  readonly arrivalJitterMs: number;
  readonly arrivalMaxMs: number;
  readonly pullMs: number;
  readonly decodeMs: number;
  readonly skipped: number;
  readonly skippedPerSec: number;
  readonly repeated: number;
  readonly senderClock: number;
  readonly transitMs: number;
  readonly transportMs: number;
  readonly hmrQueueMs: number;
  readonly heldFrames: number;
  readonly heldPerSec: number;
  readonly playedMs: number;
  readonly bodyAgeMs: number;
}

export const BODY_CHANNEL_NAMES: readonly (keyof BodyChannels)[] = [
  "connected", "persons", "tracked", "present", "trackId", "score", "ageMs", "frames", "generation", "intervalMs", "delayMs", "playout",
  "roomX", "roomY", "roomZ", "x", "y", "z",
  "arrivalMs", "arrivalJitterMs", "arrivalMaxMs", "pullMs", "decodeMs", "skipped", "skippedPerSec", "repeated", "senderClock", "transitMs", "transportMs", "hmrQueueMs",
  "heldFrames", "heldPerSec", "playedMs", "bodyAgeMs",
];

/** T2032b: how many of the newest arrivals the timing CHANNELS are over: four seconds of a 30 Hz stream. */
export const CHANNEL_TIMING_ARRIVALS = 120;

/** T2032b: the stream's timing as its channels carry it (every node on the address reads the same). */
export type BodyStreamChannels = Pick<
  BodyChannels,
  "arrivalMs" | "arrivalJitterMs" | "arrivalMaxMs" | "pullMs" | "decodeMs" | "skipped" | "skippedPerSec" | "repeated" | "senderClock" | "transitMs" | "transportMs" | "hmrQueueMs"
>;

const NO_STREAM_CHANNELS: BodyStreamChannels = {
  arrivalMs: 0, arrivalJitterMs: 0, arrivalMaxMs: 0, pullMs: 0, decodeMs: 0, skipped: 0, skippedPerSec: 0, repeated: 0, senderClock: 0, transitMs: 0, transportMs: 0, hmrQueueMs: 0,
};

/** T2032b: a stream's measured timing as channel numbers. Jitter is the 95th percentile of the arrival interval less its median. */
export function bodyStreamChannels(read: StreamTimingRead): BodyStreamChannels {
  return {
    arrivalMs: read.arrivalMs?.p50 ?? 0,
    arrivalJitterMs: read.arrivalMs === null ? 0 : read.arrivalMs.p95 - read.arrivalMs.p50,
    arrivalMaxMs: read.arrivalMs?.max ?? 0,
    pullMs: read.pullMs?.p50 ?? 0,
    decodeMs: read.decodeMs?.p50 ?? 0,
    skipped: read.skipped,
    skippedPerSec: read.skippedPerSec,
    repeated: read.repeated,
    senderClock: read.senderClock === "wall" ? 1 : 0,
    transitMs: read.transitMs?.p50 ?? 0,
    transportMs: read.transportMs?.p50 ?? 0,
    hmrQueueMs: read.queueMs?.p50 ?? 0,
  };
}

/** T2030b: the channels that depend on the node's placement (the others are the stream's alone). */
export const BODY_PLACED_CHANNELS: readonly (keyof BodyChannels)[] = ["x", "y", "z"];

/** T2030b — Body Mesh In's Recenter, Stage Point and Turn, as its pose pass reads them. */
export interface BodyPlacement {
  readonly recenter: "off" | "reference" | "follow";
  /** Stage Point, metres. */
  readonly point: readonly [number, number, number];
  readonly turnDegrees: number;
}

/** The node's defaults. */
export const DEFAULT_PLACEMENT: BodyPlacement = { recenter: "reference", point: [0, 0, 0], turnDegrees: 0 };

/** A Body Mesh In's placement from its RESOLVED parameters (the values its compile reads). */
export function placementFromParameters(parameters: Readonly<Record<string, unknown>>): BodyPlacement {
  const recenter = parameters["recenter"];
  const point = parameters["stagePoint"];
  const turn = parameters["turn"];
  const axis = (index: number): number => {
    const value = Array.isArray(point) ? (point[index] as unknown) : undefined;
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  return {
    recenter: recenter === "off" || recenter === "follow" ? recenter : "reference",
    point: [axis(0), axis(1), axis(2)],
    turnDegrees: typeof turn === "number" && Number.isFinite(turn) ? turn : 0,
  };
}

/**
 * T2030b — where the pose pass draws a point of the body (`place` in
 * `nodes/shaders/body-mesh.wgsl.ts`, the same steps in the same order): Recenter takes the
 * anchor's x and z away, keeping height; then Turn about the vertical; then Stage Point.
 * `anchor` is undefined with Recenter Off.
 */
export function placeBodyPoint(
  p: readonly [number, number, number],
  anchor: readonly [number, number, number] | undefined,
  placement: BodyPlacement,
): [number, number, number] {
  const qx = p[0] - (anchor?.[0] ?? 0);
  const qz = p[2] - (anchor?.[2] ?? 0);
  const turn = (placement.turnDegrees * Math.PI) / 180;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  return [cos * qx + sin * qz + placement.point[0], p[1] + placement.point[1], cos * qz - sin * qx + placement.point[2]];
}

/** The feeds of one presented frame: the two slots, the selector. */
export interface BodyFrameFeeds {
  slot(index: 0 | 1): BodyFeed | undefined;
  selector(): BodyFeed | undefined;
}

export interface HmrBodySession {
  /** The model's `ready`: its triangles. Same triangles again (a reconnect) changes nothing. */
  ready(ready: HmrReady): void;
  /**
   * One mesh frame arrived, at `at` on the session's clock (default: now). T2032b: `transitMs`
   * is how old the frame was when it arrived, by the sender's timestamp, when its stream could
   * compare the two clocks (`stream-timing.ts`); it is what `bodyAgeMs` adds to Loom's own delay.
   */
  frame(frame: HmrMeshFrame, at?: number, transitMs?: number): void;
  /** `depth-empty`: nothing new within the bridge's half second. The person is held, stale. */
  empty(): void;
  /** The socket opened or closed. A close holds the person, stale. */
  connected(open: boolean): void;
  select(selection: BodySelection): void;
  /** T2028b: the person asked for, as last selected (its stream sizes the slot table by it). */
  selection(): BodySelection;
  /** T2028b: the source's fitted period (ms), undefined at the start of a run: what the slot table bounds a dropout by on a stream without frame numbers. */
  period(): number | undefined;
  /** Interpolate and Delay, as the node asks. */
  configure(settings: PlayoutSettings): void;
  /** Takes the next sample of the chosen person as the reference. */
  capture(): void;
  /** Something the stream sent that could not be used, as a sentence; cleared by the next good frame. */
  report(problem: string): void;
  topology(): BodyTopology | undefined;
  /**
   * What a frame presented at `now` (the session's clock) shows: the playout's choice, with
   * the GPU slots and selector set for it. The same `now` twice answers the same choice.
   * Undefined before the first sample.
   */
  present(now: number): BodyPlayout | undefined;
  /** The feeds as the last `present` left them. */
  readonly feeds: BodyFrameFeeds;
  /** The newest sample, in a slot's layout. */
  newest(): BodyFeed | undefined;
  reference(): BodyFeed | undefined;
  indices(): BodyFeed | undefined;
  adjacency(): BodyFeed | undefined;
  /**
   * The channels of the pose last presented. T2030b: `placement` is the node's Recenter, Stage
   * Point and Turn, which `x`, `y` and `z` are placed with (the node's defaults when absent).
   */
  channels(placement?: BodyPlacement): BodyChannels;
  /** T2060b: how the presentations so far moved the pose against their own clock ({@link BodyPlayoutCounts}). */
  playoutCounts(): BodyPlayoutCounts;
  problem(): string | undefined;
}

/**
 * T2060b — WHAT THE PLAYOUT SHOWED, COUNTED PER PRESENTATION (a rendered frame), since the
 * session opened, while the person was in the stream's newest frame. The pose a frame shows
 * has a place in the stream's own time (between two samples' stamps, by the weight); from one
 * frame to the next that place should move by exactly the time between the two frames. A
 * frame where it moved less by more than half a source period showed a pose that stood still
 * or fell behind (`stalled`: the stream was later than the delay covers); one where it moved
 * more by as much leapt ahead (`jumped`). `extrapolated` are frames drawn past the newest
 * sample. A change of person or a restart is a new motion and is counted in none.
 */
export interface BodyPlayoutCounts {
  readonly extrapolated: number;
  readonly stalled: number;
  readonly jumped: number;
}

const sameSelection = (a: BodySelection, b: BodySelection): boolean =>
  a.by === b.by && (a.by === "index" ? a.index === (b as { index: number }).index : a.trackId === (b as { trackId: number }).trackId);

const sameIndices = (a: Uint32Array | undefined, b: Uint32Array): boolean => {
  if (a === undefined || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
};

export function createHmrBodySession(options: {
  readonly now: () => number;
  readonly selection?: BodySelection;
  readonly playout?: PlayoutSettings;
  /**
   * T2028b: the slot table of the stream this session reads, which that stream tells of every
   * frame BEFORE its sessions. Absent, the session is alone and owns a table sized for its index.
   */
  readonly slots?: BodySlotTable;
  /** T2032b: the timing channels of the stream this session reads. Absent (a session alone, a take), they read 0. */
  readonly streamChannels?: () => BodyStreamChannels;
}): HmrBodySession {
  const now = options.now;
  let selection: BodySelection = options.selection ?? { by: "index", index: 0 };
  const ownsSlots = options.slots === undefined;
  const table = options.slots ?? createBodySlotTable(selection.by === "index" ? selection.index + 1 : 1);
  let settings: PlayoutSettings = options.playout ?? DEFAULT_PLAYOUT;
  let faces: Uint32Array | undefined;
  let family = "";
  let vertices = 0;
  let joints = 0;
  let jointNames: readonly string[] | null = null;
  let adjacency: Uint32Array | undefined;
  let topologyVersion = 0;
  /** The ring's byte buffers, one per kept sample, reused round-robin. */
  let pool: Uint8Array[] = [];
  let ring: PlayoutSample[] = [];
  let referenceBytes: Uint8Array | undefined;
  let seq = 0;
  let captures = 0;
  let motion = 0;
  let generation = 0;
  let tracked = false;
  let mustSnap = true;
  /**
   * T1942b: the person is missing only from frames since their last sample (no stall, no
   * close): a return may glide across. Set at the loss, cleared by a stall, a close or a sample.
   */
  let mayGlide = false;
  /**
   * T2028b: the person has LEFT. The newest sample's `seq` at the first frame that found them
   * missing longer than the dropout bound (the slot table's rule 4: their slot is free). A pose
   * held from a sample no newer than this is the last of someone gone, which the selector says
   * (`gone`) and Lost: Hide draws nothing for. A sample that comes later is newer, so the body is
   * back on the frame the playout shows it, not while the old pose still waits for it.
   */
  let goneSeq: number | undefined;
  /**
   * T2034b: the newest run of frames WITHOUT the chosen person: the newest sample's `seq` when
   * it began, when their last sample arrived (`since`) and when the newest frame without them
   * did (`until`), on the arrival clock. Facts only: how long counts as absent is the setting's
   * at the moment it is asked (`absent`), so a take's frame stays a function of its time under
   * any Absent After. Kept after they return, because the pose on screen is still the old one
   * until the playout reaches their new sample; a later sample has a later `seq`.
   */
  let missed: { readonly seq: number; readonly since: number; readonly until: number } | undefined;
  let captureWanted = true;
  let lastTrackId: number | undefined;
  let score = 0;
  let persons = 0;
  let frames = 0;
  let open = false;
  let lastSampleAt: number | undefined;
  /** HMR Studio's frame number of the last frame that carried the chosen person. */
  let lastFrameId: number | undefined;
  let problem: string | undefined;
  const cadence = createCadence();
  const slots = createGpuSlots();
  /** T1996b: the speed-adaptive filter every sample passes through, on its stamp, before the playout mixes it. */
  const smoother = createBodySmoother();
  /** The last presentation and what it was asked for, so one frame's sources agree. */
  let shown: BodyPlayout | undefined;
  let shownKey: string | undefined;
  /** Bumped by every sample and every setting: part of the presentation's key. */
  let version = 0;
  /** T2032b: the time the last presentation was asked for. */
  let presentedAt: number | undefined;
  /** T2032b: frames of the stream that came without this node's person while it had a pose to hold. */
  let heldFrames = 0;
  /** T2060b: {@link BodyPlayoutCounts}, and the presentation before this one: its time, its place in the stream's time, its motion. */
  let extrapolated = 0;
  let stalled = 0;
  let jumped = 0;
  let before: { readonly at: number; readonly place: number; readonly motion: number } | undefined;
  const count = (playout: BodyPlayout, at: number): void => {
    const place = playout.from.stamp + playout.weight * (playout.to.stamp - playout.from.stamp);
    const period = cadence.period();
    if (tracked && period !== undefined) {
      if (playout.mode === PLAYOUT_EXTRAPOLATE) extrapolated += 1;
      // A pause (no frame for a second) or another motion is not a step of this one.
      if (before !== undefined && before.motion === playout.to.motion && at > before.at && at - before.at < 1000) {
        const slip = place - before.place - (at - before.at);
        if (slip < -period / 2) stalled += 1;
        else if (slip > period / 2) jumped += 1;
      }
    }
    before = { at, place, motion: playout.to.motion };
  };
  const heldRate = createRateMeter();
  /** T2032b: each kept sample's age at its arrival (ms, NaN when its stream could not tell), beside the ring's buffers. */
  const transit = new Float64Array(RING_SAMPLES).fill(Number.NaN);
  const transitOf = (sample: PlayoutSample): number => transit[sample.seq % RING_SAMPLES] as number;
  /**
   * T2032b — how old the pose a presentation shows is, at `at`: `played` since its bytes
   * arrived (Loom's own part: the playout delay as applied, and any hold), `transit` its age
   * at arrival. Both are mixed between the two samples as the pose is; an extrapolated pose is
   * as old as the newest sample it is drawn from.
   */
  const ageOf = (playout: BodyPlayout, at: number): { readonly played: number; readonly transit: number } => {
    const weight = Math.min(1, Math.max(0, playout.weight));
    return {
      played: at - (playout.from.arrival * (1 - weight) + playout.to.arrival * weight),
      transit: transitOf(playout.from) * (1 - weight) + transitOf(playout.to) * weight,
    };
  };

  /** `glidable`: lost by a frame without them (T1942b); a stall or a close is not. */
  const lose = (glidable: boolean): void => {
    if (!glidable) mayGlide = false;
    else if (tracked) mayGlide = true;
    tracked = false;
  };

  /**
   * T1942b — the largest distance (m) any joint or vertex of `person` lies from the last sample
   * kept, the pose held while they were missing.
   */
  const reachFromHeld = (frame: HmrMeshFrame, person: HmrPerson): number => {
    const held = ring[ring.length - 1];
    if (held === undefined) return Number.POSITIVE_INFINITY;
    const count = (joints + vertices) * 3;
    const before = new Float32Array(held.bytes.buffer, held.bytes.byteOffset + BODY_HEADER_BYTES, count);
    const after = new Float32Array(frame.buffer, person.posedOffset, count);
    let most = 0;
    for (let at = 0; at < count; at += 3) {
      const dx = (after[at] as number) - (before[at] as number);
      const dy = (after[at + 1] as number) - (before[at + 1] as number);
      const dz = (after[at + 2] as number) - (before[at + 2] as number);
      most = Math.max(most, dx * dx + dy * dy + dz * dz);
    }
    return Math.sqrt(most);
  };

  /**
   * T1995b — the pose `shown` puts on screen (the held sample, or half a period extrapolated past
   * it), kept as a sample stamped `shownAt`: where the glide to the arriving `person` starts. It
   * is mixed as the pose pass mixes (`mix(from, to, weight)`), so the screen does not move when
   * the pair changes. Returns the farthest any joint or vertex of `person` lies from it (m).
   */
  const bridge = (shown: BodyPlayout, shownAt: number, frame: HmrMeshFrame, person: HmrPerson): number => {
    const count = (joints + vertices) * 3;
    seq += 1;
    const bytes = pool[seq % RING_SAMPLES] as Uint8Array;
    slots.release(bytes);
    // T2032b: the bridged pose is as old, where it stands, as the pose on screen was.
    const age = ageOf(shown, shownAt);
    transit[seq % RING_SAMPLES] = age.played + age.transit;
    const from = new Float32Array(shown.from.bytes.buffer, shown.from.bytes.byteOffset + BODY_HEADER_BYTES, count);
    const to = new Float32Array(shown.to.bytes.buffer, shown.to.bytes.byteOffset + BODY_HEADER_BYTES, count);
    const pose = new Float32Array(bytes.buffer, bytes.byteOffset + BODY_HEADER_BYTES, count);
    const next = new Float32Array(frame.buffer, person.posedOffset, count);
    const weight = Math.fround(shown.weight);
    let most = 0;
    for (let at = 0; at < count; at += 3) {
      let squared = 0;
      for (let axis = at; axis < at + 3; axis += 1) {
        pose[axis] = (from[axis] as number) * (1 - weight) + (to[axis] as number) * weight;
        const d = (next[axis] as number) - (pose[axis] as number);
        squared += d * d;
      }
      most = Math.max(most, squared);
    }
    // T1996b: a held pose stands still, and the filter goes on from it.
    new Float32Array(bytes.buffer, bytes.byteOffset + BODY_HEADER_BYTES + count * 4, count).fill(0);
    smoother.hold(pose, shownAt);
    const { motion: heldMotion, generation: heldGeneration } = shown.to;
    writeBodyHeader(bytes, { seq, motion: heldMotion, generation: heldGeneration, interval: (cadence.period() ?? 0) / 1000, anchor: anchorOf(pose), anchorVelocity: [0, 0, 0], vertices, joints });
    ring = [...ring.filter((sample) => sample.bytes !== bytes), { seq, motion: heldMotion, generation: heldGeneration, arrival: shownAt, stamp: shownAt, bytes }].slice(-RING_SAMPLES);
    return Math.sqrt(most);
  };

  /** A new vertex or joint count, or new triangles under a known count: everything per topology is rebuilt. */
  const retopologize = (nextVertices: number, nextJoints: number): boolean => {
    if (faces === undefined) return false;
    let table: Uint32Array;
    try {
      table = bodyAdjacency(faces, nextVertices);
    } catch (error) {
      problem = `The stream's triangles do not fit its ${nextVertices} vertices: ${error instanceof Error ? error.message : String(error)}.`;
      return false;
    }
    vertices = nextVertices;
    joints = nextJoints;
    jointNames = hmrJointNames(family, joints);
    adjacency = table;
    topologyVersion += 1;
    for (const sample of ring) slots.release(sample.bytes);
    pool = Array.from({ length: RING_SAMPLES }, () => new Uint8Array(bodySampleWords(vertices, joints) * 4));
    ring = [];
    shown = undefined;
    shownKey = undefined;
    // `seq` and `captures` keep counting: they are the feeds' frame ids, and a count that
    // started again could meet the id a buffer last took and not be written.
    referenceBytes = undefined;
    captureWanted = true;
    mustSnap = true;
    smoother.reset();
    return true;
  };

  /** The hips' midpoint when the joints are named, else the vertices' centroid. */
  const anchorOf = (posed: Float32Array): [number, number, number] => {
    const left = jointNames?.indexOf("left_hip") ?? -1;
    const right = jointNames?.indexOf("right_hip") ?? -1;
    if (left >= 0 && right >= 0) {
      return [0, 1, 2].map((axis) => ((posed[left * 3 + axis] as number) + (posed[right * 3 + axis] as number)) / 2) as [number, number, number];
    }
    const sum = [0, 0, 0];
    for (let vertex = 0; vertex < vertices; vertex += 1) {
      for (let axis = 0; axis < 3; axis += 1) sum[axis] = (sum[axis] as number) + (posed[(joints + vertex) * 3 + axis] as number);
    }
    return sum.map((value) => (vertices === 0 ? 0 : value / vertices)) as [number, number, number];
  };

  /**
   * T2034b — whether the pose on screen is of someone ABSENT: missing from every frame the
   * stream sent for longer than Absent After, and the playout still standing on a sample from
   * before they went. Nobody yet is absent too. A sample that came later is newer than `missed`,
   * so the body is present on the frame the playout shows it, as Lost: Hide's `gone` is.
   */
  const absent = (): boolean => {
    if (shown === undefined) return true;
    if (missed === undefined || shown.to.seq > missed.seq || shown.moving) return false;
    return missed.until - missed.since > (settings.absentAfterMs ?? DEFAULT_ABSENT_AFTER_MS);
  };

  const shownGeneration = (): number => (shown === undefined ? generation : shown.to.generation);

  /** A sample's anchor, as its header carries it (f32, what the pose pass reads). */
  const anchorIn = (bytes: Uint8Array): [number, number, number] => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, BODY_HEADER_BYTES);
    return [0, 1, 2].map((axis) => view.getFloat32((BODY_HEADER.anchor + axis) * 4, true)) as [number, number, number];
  };

  /**
   * T2030b — the anchor of the pose SHOWN: the two samples' anchors mixed by the playout's
   * weight, as the pose pass mixes them. A held pose holds it; undefined before the first pose.
   */
  const shownAnchor = (): [number, number, number] | undefined => {
    if (shown === undefined) return undefined;
    const from = anchorIn(shown.from.bytes);
    const to = anchorIn(shown.to.bytes);
    const weight = Math.fround(shown.weight);
    return [0, 1, 2].map((axis) => (from[axis] as number) * (1 - weight) + (to[axis] as number) * weight) as [number, number, number];
  };

  /**
   * T2030b — where the pose pass puts that anchor. Its own rule for what Recenter takes away:
   * the reference's anchor under Reference once one is captured, else the pose's own.
   */
  const drawnAnchor = (room: [number, number, number] | undefined, placement: BodyPlacement): [number, number, number] => {
    if (room === undefined) return [0, 0, 0];
    const anchor = placement.recenter === "off" ? undefined : placement.recenter === "reference" && referenceBytes !== undefined ? anchorIn(referenceBytes) : room;
    return placeBodyPoint(room, anchor, placement);
  };

  return {
    ready(ready) {
      if (sameIndices(faces, ready.faces) && ready.family === family) return;
      faces = ready.faces;
      family = ready.family;
      if (ownsSlots) table.model(family);
      if (vertices > 0) retopologize(vertices, joints);
    },
    frame(frame, at = now(), transitMs) {
      frames += 1;
      persons = frame.persons.length;
      if (frame.coordinates !== "" && frame.coordinates !== HMR_STUDIO_COORDINATES) {
        problem = `The stream sends ${frame.coordinates} coordinates; Loom asked for ${HMR_STUDIO_COORDINATES}.`;
        return;
      }
      /** Frame numbers since the chosen person's last sample, when the stream numbers its frames. */
      const lost = frame.frameId !== undefined && lastFrameId !== undefined ? frame.frameId - lastFrameId : undefined;
      // A frame number that went back (HMR Studio's replay looped, or it restarted) or leapt past
      // the return window (T1995b) is a cut.
      const leapt = lost !== undefined && (lost < 1 || lost > RETURN_GAP_PERIODS);
      const period = cadence.period();
      const since = lastSampleAt === undefined ? undefined : at - lastSampleAt;
      const wanted = selection;
      let person: HmrPerson | undefined;
      /** T1949b: another id at the held pose while the followed one is missing: the same body. */
      let renamed = false;
      if (wanted.by === "track") {
        person = frame.persons.find((candidate) => candidate.trackId === wanted.trackId);
      } else {
        // T2028b: Person By Index reads its slot. The table follows the track a slot shows
        // (T1949b), takes another id at the held pose as the same body, and frees the slot for
        // the next established person when its own has been gone longer than the dropout bound
        // (T1942b) — once, across every slot of the stream. Alone, this session tells its own.
        // A stream tells its table first; a frame handed straight to the session is told here.
        if (!table.told(frame)) {
          if (table.people() <= wanted.index) table.resize(wanted.index + 1);
          table.frame(frame, at, () => period);
        }
        const pick = table.pick(wanted.index);
        person = pick.person;
        // A choice just made (mustSnap) is a cut whatever the slot's own history.
        renamed = pick.renamed && !mustSnap;
      }
      if (person === undefined) {
        // T2032b: a frame of the stream this node shows a held pose through.
        if (lastSampleAt !== undefined) {
          heldFrames += 1;
          heldRate.note(at);
        }
        lose(true);
        // T2028b: gone longer than a dropout, by the bound and the count the slot table frees a
        // slot on (`body-slots.ts`, `kept`): frame numbers while they advance, else the arrival
        // clock against the fitted period. A stall or a closed socket sends no frame: it holds.
        const within = lost !== undefined && lost >= 1 ? lost <= GAP_PERIODS : period !== undefined && since !== undefined && since <= GAP_PERIODS * period;
        if (lastSampleAt !== undefined && !within && goneSeq !== seq) {
          goneSeq = seq;
          version += 1;
        }
        // T2034b: a stall or a closed socket sends no frame, so it lengthens no absence either.
        if (lastSampleAt !== undefined) missed = { seq, since: lastSampleAt, until: at };
        return;
      }
      if (faces === undefined) {
        problem = "A mesh frame arrived before the model's triangles (ready).";
        return;
      }
      if (person.vertices !== vertices || person.joints !== joints || adjacency === undefined) {
        if (!retopologize(person.vertices, person.joints)) return;
      }
      // T1942b, T1995b: the same track id back within the return window — lost by frames without
      // them, or every frame since carried them but the stream skipped more than the dropout
      // bound — and no farther from the held pose than a person moves at RETURN_SPEED_MPS in the
      // time between, is one motion.
      const skipped = tracked && lost !== undefined && lost > GAP_PERIODS;
      const inWindow = lost !== undefined ? !leapt : period !== undefined && since !== undefined && since <= RETURN_GAP_PERIODS * period;
      const elapsed = lost !== undefined && period !== undefined ? lost * period : since;
      const returned = (skipped || (!tracked && mayGlide)) && !mustSnap && person.trackId !== undefined && person.trackId === lastTrackId && inWindow &&
        elapsed !== undefined && reachFromHeld(frame, person) <= returnReach(elapsed);
      lastFrameId = frame.frameId;
      const discontinuous = mustSnap || leapt || ((!tracked || skipped) && !returned && !renamed) || (person.trackId !== lastTrackId && !renamed);
      mustSnap = false;
      mayGlide = false;
      if (discontinuous) cadence.restart();
      // T1995b: a sample that arrives while the playout HOLDS (the person was missing, or the
      // stream fell behind the delay) is never reached by a jump. The pose on screen becomes a
      // bridge sample at the display time of the arrival, and the sample is due no sooner than a
      // delay after it arrived, nor sooner than RETURN_SPEED_MPS covers the distance: the lock's
      // phase moves there (a lasting rise in latency is re-locked on its first late sample).
      const delay = playoutDelay(settings, period);
      const newest = ring[ring.length - 1];
      const onScreen = discontinuous || newest === undefined || !settings.interpolate || delay <= 0 || at - delay <= newest.stamp
        ? undefined
        : choosePlayout(ring, at, settings, period);
      let notBefore: number | undefined;
      if (onScreen?.mode === PLAYOUT_HOLD) {
        const shownAt = at - delay;
        const distance = bridge(onScreen, shownAt, frame, person);
        notBefore = shownAt + Math.max(delay, (distance / RETURN_SPEED_MPS) * 1000);
      }
      const stamp = cadence.stamp(
        at,
        {
          ...(frame.frameId === undefined ? {} : { frameId: frame.frameId }),
          ...(frame.sourceTs === undefined ? {} : { sourceMs: frame.sourceTs * 1000 }),
        },
        { ...(notBefore === undefined ? {} : { notBefore }), ...(returned ? { across: true } : {}) },
      );
      lastSampleAt = at;
      tracked = true;
      lastTrackId = person.trackId;
      score = person.score;
      problem = undefined;
      if (discontinuous) {
        motion += 1;
        generation += 1;
      }
      const capturing = captureWanted;
      if (capturing && !discontinuous) generation += 1;
      seq += 1;
      const bytes = pool[seq % RING_SAMPLES] as Uint8Array;
      slots.release(bytes);
      transit[seq % RING_SAMPLES] = transitMs ?? Number.NaN;
      const posedBytes = (joints * 3 + vertices * 3) * 4;
      bytes.set(new Uint8Array(frame.buffer, person.posedOffset, posedBytes), BODY_HEADER_BYTES);
      const posed = new Float32Array(bytes.buffer, bytes.byteOffset + BODY_HEADER_BYTES, joints * 3 + vertices * 3);
      // T1996b: smoothed on its stamp (the cadence's time, not the arrival's), its velocity beside it.
      // A discontinuity starts the filter again: the new motion passes through, at rest.
      const velocity = new Float32Array(bytes.buffer, bytes.byteOffset + BODY_HEADER_BYTES + posedBytes, joints * 3 + vertices * 3);
      if (discontinuous) smoother.reset();
      smoother.next(posed, velocity, stamp, settings.smoothing);
      writeBodyHeader(bytes, {
        seq, motion, generation, interval: (cadence.period() ?? 0) / 1000, anchor: anchorOf(posed), anchorVelocity: anchorOf(velocity), vertices, joints,
      });
      ring = [...ring.filter((sample) => sample.bytes !== bytes), { seq, motion, generation, arrival: at, stamp, bytes }].slice(-RING_SAMPLES);
      version += 1;
      if (capturing) {
        captureWanted = false;
        captures += 1;
        referenceBytes = bytes.slice();
        new DataView(referenceBytes.buffer).setUint32(0, captures, true);
      }
    },
    empty() {
      if (ownsSlots) table.stall();
      lose(false);
    },
    connected(state) {
      open = state;
      if (!state) {
        if (ownsSlots) table.stall();
        lose(false);
      }
    },
    select(next) {
      if (sameSelection(selection, next)) return;
      selection = next;
      mustSnap = true;
      if (ownsSlots && next.by === "index") table.resize(next.index + 1);
    },
    selection: () => selection,
    period: () => cadence.period(),
    configure(next) {
      if (next.interpolate === settings.interpolate && next.delayMs === settings.delayMs && sameSmoothing(next.smoothing, settings.smoothing) && next.absentAfterMs === settings.absentAfterMs) return;
      settings = next;
      version += 1;
    },
    capture() {
      captureWanted = true;
    },
    report(next) {
      problem = next;
    },
    topology() {
      if (faces === undefined || vertices === 0) return undefined;
      return { vertices, triangles: faces.length / 3, joints: formatHmrJointTable(jointNames, joints), jointCount: joints };
    },
    present(at) {
      const key = `${at}|${version}`;
      if (key === shownKey) return shown;
      shownKey = key;
      presentedAt = at;
      shown = choosePlayout(ring, at, settings, cadence.period());
      // T2028b: a pose that stands still on a sample from before the person left.
      if (shown !== undefined) {
        slots.assign(shown, goneSeq !== undefined && shown.to.seq <= goneSeq && !shown.moving);
        count(shown, at);
      }
      return shown;
    },
    feeds: {
      slot: (index) => slots.slot(index),
      selector: () => slots.selector(),
    },
    newest() {
      const sample = ring[ring.length - 1];
      return sample === undefined ? undefined : { frameId: sample.seq, bytes: sample.bytes };
    },
    reference: () => (referenceBytes !== undefined ? { frameId: captures, bytes: referenceBytes } : undefined),
    indices: () =>
      faces !== undefined && adjacency !== undefined
        ? { frameId: topologyVersion, bytes: new Uint8Array(faces.buffer, faces.byteOffset, faces.byteLength) }
        : undefined,
    adjacency: () =>
      adjacency !== undefined ? { frameId: topologyVersion, bytes: new Uint8Array(adjacency.buffer, adjacency.byteOffset, adjacency.byteLength) } : undefined,
    channels: (placement = DEFAULT_PLACEMENT) => {
      const room = shownAnchor();
      const drawn = drawnAnchor(room, placement);
      const age = shown === undefined || presentedAt === undefined ? undefined : ageOf(shown, presentedAt);
      const stream = options.streamChannels?.() ?? NO_STREAM_CHANNELS;
      return {
        connected: open ? 1 : 0,
        persons,
        tracked: tracked ? 1 : 0,
        present: absent() ? 0 : 1,
        trackId: lastTrackId ?? -1,
        score,
        ageMs: lastSampleAt === undefined ? 0 : now() - lastSampleAt,
        frames,
        generation: shownGeneration(),
        intervalMs: cadence.period() ?? 0,
        delayMs: playoutDelay(settings, cadence.period()),
        playout: shown?.mode ?? PLAYOUT_NONE,
        roomX: room?.[0] ?? 0,
        roomY: room?.[1] ?? 0,
        roomZ: room?.[2] ?? 0,
        x: drawn[0],
        y: drawn[1],
        z: drawn[2],
        ...stream,
        heldFrames,
        heldPerSec: heldRate.perSecond(now()),
        playedMs: age?.played ?? 0,
        // Only while the stream could compare the sender's clock with this machine's.
        bodyAgeMs: age === undefined || !Number.isFinite(age.transit) ? 0 : age.played + age.transit,
      };
    },
    playoutCounts: () => ({ extrapolated, stalled, jumped }),
    problem: () => problem,
  };
}

/** The six fed buffers of one Body Mesh In (`bodySourceIdsFor`'s keys). */
export type BodySourceKey = "slot0" | "slot1" | "selector" | "reference" | "indices" | "adjacency";

/**
 * The time a rendered frame is presented at, on the session's clock (ms). The backend hands
 * every source of one render the same frame object, so a clock that reads once per object
 * gives one frame one time.
 */
export type BodyFrameClock = (frame: object | undefined) => number;

/**
 * A live clock: `now()` read the first time a frame is asked about, and that frame's time from
 * then on (a call with no frame reads it every time). T1943b: the value graph asks first, for
 * the channels, before the backend asks for the buffers of the same frame object; another frame
 * asked about in between does not move it.
 */
export function liveFrameClock(now: () => number): BodyFrameClock {
  const times = new WeakMap<object, number>();
  return (frame) => {
    if (frame === undefined) return now();
    let at = times.get(frame);
    if (at === undefined) {
      at = now();
      times.set(frame, at);
    }
    return at;
  };
}

/**
 * T1943b — a live node's channels for a frame, on the clock its buffers are answered on: the
 * frame is presented first (once, at its one time), so `generation`, `tracked` and `playout`
 * describe the pose that frame draws. The value graph asks before the backend renders; without
 * this it read what the previous frame's render had chosen. Asked with no frame (a compile
 * between frames), the channels are as the last presentation left them.
 */
export function bodyFrameChannels(session: HmrBodySession, clock: BodyFrameClock): (frame?: object, placement?: BodyPlacement) => BodyChannels {
  return (frame, placement) => {
    if (frame !== undefined) session.present(clock(frame));
    return session.channels(placement);
  };
}

/**
 * What each of a node's six buffers answers when the backend asks during a render: the slots
 * and the selector for the frame's presentation time (`present`), the reference and the
 * topology as they stand.
 */
export function bodySourceFeeds(session: HmrBodySession, clock: BodyFrameClock): Record<BodySourceKey, (frame?: object) => BodyFeed | undefined> {
  const presented = (frame: object | undefined): HmrBodySession["feeds"] => {
    session.present(clock(frame));
    return session.feeds;
  };
  return {
    slot0: (frame) => presented(frame).slot(0),
    slot1: (frame) => presented(frame).slot(1),
    selector: (frame) => presented(frame).selector(),
    reference: () => session.reference(),
    indices: () => session.indices(),
    adjacency: () => session.adjacency(),
  };
}


/**
 * T1922b — what the stream did, in the order it did it, with the time each arrived on the
 * client's clock: what a recording (`body-take.ts`) keeps. `frame` is HMR Studio's frame as it
 * came, every person in it, the picture with it when one was asked for.
 */
export type BodyStreamEvent =
  | { readonly kind: "open"; readonly at: number }
  | { readonly kind: "closed"; readonly at: number }
  | { readonly kind: "empty"; readonly at: number }
  | { readonly kind: "ready"; readonly at: number; readonly ready: HmrReady }
  | { readonly kind: "frame"; readonly at: number; readonly frame: HmrMeshFrame };

export type HmrClientState = "connecting" | "open" | "closed";

/** What a node asks of the stream it reads: its person, its playout, and to hear a change of state. */
export interface HmrStreamReader {
  readonly selection?: BodySelection;
  readonly playout?: PlayoutSettings;
  readonly onChange?: () => void;
}

/**
 * T2028b — ONE ADDRESS, ONE STREAM: the socket, its pull loop, the model's triangles and what a
 * recorder hears, whatever number of Body Mesh In nodes read it. Each node ATTACHES a session
 * (its own person, ring, cadence, smoothing, reference and playout); every session is handed the
 * same parsed frame, so N nodes on one address cost one socket, one pull and one encode a frame
 * on the sender, not N.
 *
 * The stream owns the SLOT TABLE (`body-slots.ts`): Person By Index k reads slot k, the table
 * has as many slots as the highest index any attached session asks for plus one, and it is told
 * of each frame before the sessions are, so two nodes on one address never show one person.
 */
export interface HmrStudioStream {
  readonly url: string;
  state(): HmrClientState;
  /** Why the socket is not open, when it is not: the last failure, as a sentence. */
  error(): string | undefined;
  /** The model's `ready` as it last came (its triangles), for a recording that starts mid-stream. */
  model(): HmrReady | undefined;
  /** Hears every event of the stream until the returned function is called. */
  listen(listener: (event: BodyStreamEvent) => void): () => void;
  /** T1922b: ask for the camera picture with every frame (it costs HMR Studio a JPEG encode a frame). */
  setPreview(on: boolean): void;
  /** A node's session on this stream: told what the model and the socket are now, then every frame. */
  attach(reader?: HmrStreamReader): HmrBodySession;
  /** The session hears nothing more (its last pose stays readable). */
  detach(session: HmrBodySession): void;
  /** Sessions attached. */
  readers(): number;
  /** T2028b: the slot table every By Index session on this stream reads. */
  readonly slots: BodySlotTable;
  /** T2028b: why the sender is not sending as many people as the slots read here, as a sentence; undefined when it is. */
  peopleProblem(): string | undefined;
  /**
   * T2032b: what the socket's arrivals measured (`stream-timing.ts`), read now. `last`: over how
   * many of the newest arrivals the spreads are taken (all it keeps when absent).
   */
  timing(last?: number): StreamTimingRead;
  close(): void;
}

/** One node's hold on a stream: its session, and the stream's own state. `close()` lets go of it. */
export interface HmrStudioClient {
  readonly url: string;
  readonly session: HmrBodySession;
  /** T2028b: the stream the session reads; every node on one address holds the same one. */
  readonly stream: HmrStudioStream;
  state(): HmrClientState;
  /** Why the socket is not open, when it is not: the last failure, as a sentence. */
  error(): string | undefined;
  /** The model's `ready` as it last came (its triangles), for a recording that starts mid-stream. */
  model(): HmrReady | undefined;
  /** Hears every event of the stream until the returned function is called. */
  listen(listener: (event: BodyStreamEvent) => void): () => void;
  /** T1922b: ask for the camera picture with every frame (it costs HMR Studio a JPEG encode a frame). */
  setPreview(on: boolean): void;
  close(): void;
}

/** The WebSocket the client constructs: the platform's, or a test's. */
export type WebSocketConstructor = new (url: string) => WebSocket;

/**
 * Opens a stream against `url` and keeps it open: dials again {@link HMR_RETRY_MS} after any
 * close until `close()`. `onChange` (the stream's, and each reader's) hears a change of state
 * (not each frame): opened, closed, the model's triangles, a new topology, a problem.
 */
export function createHmrStudioStream(options: {
  readonly url: string;
  readonly now: () => number;
  /**
   * T2032b: this machine's WALL clock (epoch ms), which a frame's sender timestamp is compared
   * with. Absent, nothing is compared and the stream's `senderClock` reads `none`.
   */
  readonly wall?: () => number;
  /** T1922b: ask for the camera picture with every frame from the start. */
  readonly preview?: boolean;
  readonly onChange?: () => void;
  readonly WebSocket?: WebSocketConstructor;
}): HmrStudioStream {
  /** The sessions attached, in the order they came, each with what hears its changes. */
  const sessions = new Map<HmrBodySession, (() => void) | undefined>();
  const Socket = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  let socket: WebSocket | undefined;
  let state: HmrClientState = "connecting";
  let error: string | undefined;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let preview = options.preview === true;
  let model: HmrReady | undefined;
  const listeners = new Set<(event: BodyStreamEvent) => void>();
  /** T2028b: who each slot holds, decided once a frame for every session here. */
  const slots = createBodySlotTable(0);
  /** T2032b: what the arrivals measure; its channels are worked out once per arrival and second, whoever reads them. */
  const timing = createStreamTiming();
  let channelsKey = "";
  let channelsNow: BodyStreamChannels | undefined;
  const streamChannels = (): BodyStreamChannels => {
    const at = options.now();
    const key = `${timing.version()}|${Math.floor(at / 1000)}`;
    if (channelsNow === undefined || key !== channelsKey) {
      channelsKey = key;
      channelsNow = bodyStreamChannels(timing.read(at, CHANNEL_TIMING_ARRIVALS));
    }
    return channelsNow;
  };
  /** The highest slot any session reads, plus one: slots 0 to k exist when a node reads slot k. */
  const sizeSlots = (): void => {
    let people = 0;
    for (const session of sessions.keys()) {
      const asked = session.selection();
      if (asked.by === "index") people = Math.max(people, asked.index + 1);
    }
    slots.resize(people);
  };

  /**
   * T2028b — THE COUNT ASKED OF THE SENDER: the slots read here, when that is more than the
   * sender sends. Raised only, never lowered and never restored: every `mesh-options` builds
   * the sender a new tracker (every id starts again), so it is sent only when Loom needs it.
   */
  let senderOptions: Readonly<Record<string, unknown>> | undefined;
  /** The count of the request in flight, and the timer that gives up on its answer. */
  let asking: number | undefined;
  let answerBy: ReturnType<typeof setTimeout> | undefined;
  /** The highest count the sender refused or did not answer: not asked again on this socket. */
  let declined = 0;
  let peopleProblem: string | undefined;
  const sayPeople = (next: string | undefined): void => {
    if (next === peopleProblem) return;
    peopleProblem = next;
    changed();
  };
  const forgetAsk = (): void => {
    if (answerBy !== undefined) clearTimeout(answerBy);
    answerBy = undefined;
    asking = undefined;
  };
  const unanswered = (people: number): string => `HMR Studio at ${options.url} did not answer a request for ${people} people. Start it with \`--max-persons ${people}\`.`;
  const askPeople = (ws: WebSocket): void => {
    if (socket !== ws || ws.readyState !== ws.OPEN || model === undefined || asking !== undefined) return;
    sizeSlots();
    const people = slots.people();
    if (people <= 1 && senderOptions === undefined) return;
    if (people <= declined) return;
    if (senderOptions === undefined) {
      // No set to send back: a bare `maxPersons` would reset every other option of the sender.
      declined = people;
      sayPeople(unanswered(people));
      return;
    }
    if (people <= (hmrMaxPersons(senderOptions) ?? Number.POSITIVE_INFINITY)) return;
    asking = people;
    ws.send(JSON.stringify({ type: "mesh-options", options: { ...senderOptions, maxPersons: people } }));
    answerBy = setTimeout(() => {
      answerBy = undefined;
      if (socket !== ws || asking !== people) return;
      asking = undefined;
      declined = people;
      sayPeople(unanswered(people));
    }, HMR_PEOPLE_ANSWER_MS);
  };
  /** The fitted period as the slot's own reader knows it; with no reader (or none fitted yet), as any session does. */
  const periodOf = (slot: number): number | undefined => {
    let any: number | undefined;
    for (const session of sessions.keys()) {
      const period = session.period();
      if (period === undefined) continue;
      const asked = session.selection();
      if (asked.by === "index" && asked.index === slot) return period;
      any ??= period;
    }
    return any;
  };
  function changed(): void {
    options.onChange?.();
    for (const hear of sessions.values()) hear?.();
  }
  const emit = (event: BodyStreamEvent): void => {
    for (const listener of listeners) listener(event);
  };
  /** What a change is told of: each session's measured facts and its problem. */
  const facts = (): Array<readonly [BodyTopology | undefined, string | undefined]> =>
    Array.from(sessions.keys(), (session) => [session.topology(), session.problem()] as const);
  const sameFacts = (a: ReturnType<typeof facts>, b: ReturnType<typeof facts>): boolean =>
    a.length === b.length &&
    a.every(([before, problem], index) => {
      const [after, now] = b[index] as (typeof b)[number];
      return after?.vertices === before?.vertices && after?.triangles === before?.triangles && after?.joints === before?.joints && now === problem;
    });

  const schedule = (): void => {
    if (closed || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      dial();
    }, HMR_RETRY_MS);
  };

  const dial = (): void => {
    if (closed) return;
    if (Socket === undefined) {
      state = "closed";
      error = "This runtime has no WebSocket.";
      changed();
      return;
    }
    state = "connecting";
    let ws: WebSocket;
    try {
      ws = new Socket(options.url);
    } catch (thrown) {
      state = "closed";
      error = `Cannot dial ${options.url}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      changed();
      schedule();
      return;
    }
    socket = ws;
    ws.binaryType = "arraybuffer";
    const pull = (at = options.now()): void => {
      if (socket === ws && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "depth-step", coordinates: HMR_STUDIO_COORDINATES, ...(preview ? { preview: true } : {}) }));
        timing.pulled(at);
      }
    };
    ws.onopen = () => {
      if (socket !== ws) return;
      state = "open";
      error = undefined;
      timing.reset();
      for (const session of sessions.keys()) session.connected(true);
      emit({ kind: "open", at: options.now() });
      ws.send(JSON.stringify({ type: "model" }));
      changed();
    };
    ws.onmessage = (event: MessageEvent) => {
      if (socket !== ws) return;
      const at = options.now();
      const before = facts();
      try {
        if (typeof event.data === "string") {
          const { type, message } = parseHmrText(event.data);
          if (type === "ready") {
            const ready = readHmrReady(message);
            model = ready;
            slots.model(ready.family);
            senderOptions = ready.meshOptions;
            for (const session of sessions.keys()) session.ready(ready);
            emit({ kind: "ready", at, ready });
            askPeople(ws);
            pull();
          } else if (type === "mesh-configured") {
            // The options in force, as the sender now has them: what the next request sends back.
            const asked = asking;
            forgetAsk();
            senderOptions = readHmrMeshOptions(message["options"]) ?? (asked === undefined ? senderOptions : { ...senderOptions, maxPersons: asked });
            if (slots.people() <= (hmrMaxPersons(senderOptions) ?? 0)) sayPeople(undefined);
            askPeople(ws);
          } else if (type === "error" && message["request"] === "mesh-options") {
            // Not a failed pull: the pull in flight is still owed its answer, so none is sent here.
            const asked = asking ?? slots.people();
            forgetAsk();
            declined = Math.max(declined, asked);
            const sends = hmrMaxPersons(senderOptions);
            sayPeople(`HMR Studio at ${options.url} refused ${asked} people: ${String(message["message"] ?? "(no message)")}.${sends === undefined ? "" : ` It is sending up to ${sends}.`}`);
          } else if (type === "depth-empty") {
            slots.stall();
            timing.empty();
            for (const session of sessions.keys()) session.empty();
            emit({ kind: "empty", at });
            pull();
          } else if (type === "error") {
            for (const session of sessions.keys()) session.report(`HMR Studio answered with an error: ${String(message["message"] ?? "(no message)")}`);
            // Asked again after a pause, not at once: an error that repeats must not spin.
            setTimeout(pull, HMR_RETRY_MS);
          }
        } else if (event.data instanceof ArrayBuffer) {
          // Parsed once, whoever reads it: each session copies only its own person out of it.
          const frame = parseHmrMeshFrame(event.data);
          const transitMs = timing.arrived(at, options.wall?.(), frame);
          // The table first: it decides who each slot holds, then every session reads its own.
          askPeople(ws);
          sizeSlots();
          slots.frame(frame, at, periodOf);
          for (const session of sessions.keys()) session.frame(frame, at, transitMs);
          emit({ kind: "frame", at, frame });
          // T2032b: one read of the clock ends the handling and starts the next pull.
          const done = options.now();
          timing.handled(done - at);
          pull(done);
        }
      } catch (thrown) {
        if (!(thrown instanceof HmrProtocolError)) throw thrown;
        for (const session of sessions.keys()) session.report(`HMR Studio sent something Loom cannot read: ${thrown.message}.`);
        // A frame that could not be read is skipped; the stream goes on.
        if (Array.from(sessions.keys()).some((session) => session.topology() !== undefined)) pull();
      }
      if (!sameFacts(before, facts())) changed();
    };
    ws.onerror = () => {
      if (socket === ws) error = `HMR Studio is not answering at ${options.url}.`;
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = undefined;
      state = "closed";
      error ??= `HMR Studio closed the connection at ${options.url}.`;
      // A new socket is a new sender, for all Loom knows: what it sends and refuses is asked again.
      forgetAsk();
      declined = 0;
      senderOptions = undefined;
      peopleProblem = undefined;
      timing.reset();
      slots.stall();
      for (const session of sessions.keys()) session.connected(false);
      emit({ kind: "closed", at: options.now() });
      changed();
      schedule();
    };
  };

  dial();

  return {
    url: options.url,
    state: () => state,
    error: () => error,
    model: () => model,
    listen(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPreview(on) {
      preview = on;
    },
    attach(reader = {}) {
      const session = createHmrBodySession({
        now: options.now,
        slots,
        streamChannels,
        ...(reader.selection === undefined ? {} : { selection: reader.selection }),
        ...(reader.playout === undefined ? {} : { playout: reader.playout }),
      });
      // A node that joins a stream already running is told what the first one heard.
      if (model !== undefined) session.ready(model);
      if (state === "open") session.connected(true);
      sessions.set(session, reader.onChange);
      if (socket !== undefined) askPeople(socket);
      return session;
    },
    detach(session) {
      sessions.delete(session);
    },
    readers: () => sessions.size,
    slots,
    peopleProblem: () => peopleProblem,
    timing: (last) => timing.read(options.now(), last),
    close() {
      closed = true;
      forgetAsk();
      if (retry !== undefined) clearTimeout(retry);
      retry = undefined;
      const ws = socket;
      socket = undefined;
      ws?.close();
      slots.stall();
      for (const session of sessions.keys()) session.connected(false);
    },
  };
}

/** A node's hold on `stream`: its session there, and what `close()` does once it is detached. */
function clientOn(stream: HmrStudioStream, reader: HmrStreamReader, released: () => void): HmrStudioClient {
  const session = stream.attach(reader);
  return {
    url: stream.url,
    session,
    stream,
    state: () => stream.state(),
    error: () => stream.error(),
    model: () => stream.model(),
    listen: (listener) => stream.listen(listener),
    setPreview: (on) => stream.setPreview(on),
    close() {
      stream.detach(session);
      session.connected(false);
      released();
    },
  };
}

/**
 * A stream with ONE reader: a recorder (`tooling/body-record.ts`), a test. `close()` closes the
 * socket. A host with several nodes opens its clients through {@link createHmrStreamPool}.
 */
export function createHmrStudioClient(options: {
  readonly url: string;
  readonly now: () => number;
  /** T2032b: this machine's wall clock (epoch ms); see {@link createHmrStudioStream}. */
  readonly wall?: () => number;
  readonly selection?: BodySelection;
  readonly playout?: PlayoutSettings;
  /** T1922b: ask for the camera picture with every frame from the start. */
  readonly preview?: boolean;
  readonly onChange?: () => void;
  readonly WebSocket?: WebSocketConstructor;
}): HmrStudioClient {
  const stream = createHmrStudioStream({
    url: options.url,
    now: options.now,
    ...(options.wall === undefined ? {} : { wall: options.wall }),
    ...(options.preview === undefined ? {} : { preview: options.preview }),
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
    ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }),
  });
  return clientOn(
    stream,
    { ...(options.selection === undefined ? {} : { selection: options.selection }), ...(options.playout === undefined ? {} : { playout: options.playout }) },
    () => stream.close(),
  );
}

/** T2028b — a host's streams, one per address: every node that names an address reads the one socket there. */
export interface HmrStreamPool {
  /**
   * A node's client on the stream at `url`, which is dialled when its first node asks and closed
   * when its last node's client is closed.
   */
  open(options: { readonly url: string } & HmrStreamReader): HmrStudioClient;
  /** Streams open now. */
  streams(): number;
  /** T2032b: the streams open now, in the order they were opened: what a timing report walks. */
  list(): readonly HmrStudioStream[];
}

export function createHmrStreamPool(options: {
  readonly now: () => number;
  /** T2032b: this machine's wall clock (epoch ms); see {@link createHmrStudioStream}. */
  readonly wall?: () => number;
  readonly WebSocket?: WebSocketConstructor;
}): HmrStreamPool {
  const streams = new Map<string, HmrStudioStream>();
  return {
    open({ url, ...reader }) {
      let stream = streams.get(url);
      if (stream === undefined) {
        stream = createHmrStudioStream({ url, now: options.now, ...(options.wall === undefined ? {} : { wall: options.wall }), ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }) });
        streams.set(url, stream);
      }
      const held = stream;
      return clientOn(held, reader, () => {
        if (held.readers() > 0) return;
        held.close();
        if (streams.get(url) === held) streams.delete(url);
      });
    },
    streams: () => streams.size,
    list: () => [...streams.values()],
  };
}
