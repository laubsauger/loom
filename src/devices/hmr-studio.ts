import {
  BODY_HEADER,
  BODY_HEADER_BYTES,
  bodyAdjacency,
  bodySampleWords,
  writeBodyHeader,
} from "../points/body-stream.ts";
import {
  DEFAULT_PLAYOUT,
  GAP_PERIODS,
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
import { createBodySmoother, sameSmoothing } from "./body-smoothing.ts";
import {
  HMR_STUDIO_COORDINATES,
  HmrProtocolError,
  formatHmrJointTable,
  hmrJointNames,
  parseHmrMeshFrame,
  parseHmrText,
  readHmrReady,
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

/**
 * T1942b — how far (metres) any joint or vertex of a person found again after a short dropout
 * may lie from its last sample for the playout to glide across. Twice the largest move measured
 * at such a return (18.8 cm), the 99th percentile of the person's own move over four frame
 * numbers (40.7 cm), under half a loop cut (97.6 cm). At the default delay of two periods the
 * glide's one catch-up step is at most half of it (a return four frame numbers on is due two
 * periods before it arrives): 20 cm, the stream's own 99.9th-percentile step in one frame (21.3 cm).
 */
export const RETURN_REACH_M = 0.4;

/**
 * T1995b — how fast (m/s) any joint or vertex of a person may have moved while they were
 * missing, for their return to be the same motion; and how fast the glide from the held pose
 * shows it. Measured on three takes of HMR Studio's replay (20, 10 and 110 s, the person's own
 * samples a given number of frame numbers apart, the farthest any point moved): at the 99th
 * percentile 48.2 cm over 5, 68.0 over 8 and 80.2 over 10 (2.4 to 2.9 m/s), under 3 m/s at every
 * gap of five or more; at four periods of a 30 Hz stream 3 m/s is {@link RETURN_REACH_M}, the
 * bound T1942b measured. The largest moves are beyond it (106.9 cm over 8 on the 110 s take,
 * whose stream also jumps 33.1 cm in a single frame): such a return still rises, as before.
 */
export const RETURN_SPEED_MPS = 3;

/**
 * T1995b — the most frame numbers (or, without them, fitted periods) after the person's last
 * sample that the same track id may come back in and be glided to. The longest loss recorded on
 * HMR Studio's replay is seven frames with nobody detected, eight frame numbers (the 20 s take at
 * 13.2 s; T1949b's 95 s take lost seven at 47.97 s); at 10 the reach allowed is a metre, the
 * largest move between two moments of one take (its loop cut, 97.6 cm), past which it no longer
 * tells a body from a place.
 */
export const RETURN_GAP_PERIODS = 10;

/** T1995b — how far (m) a returning person may lie from the held pose after `elapsedMs` missing. */
export function returnReach(elapsedMs: number): number {
  return Math.max(RETURN_REACH_M, (RETURN_SPEED_MPS * elapsedMs) / 1000);
}

/**
 * T1949b — the frames a track must be seen in (its run: no gap longer than the dropout bound)
 * before Person By Index takes it into a free slot. On two takes of HMR Studio's replay (115 s,
 * 3,448 frames) every detection of a fragment of the person (a box over their upper or lower
 * half) lived one to three frames; four keeps all of them out, for a new person shown three frames (100 ms
 * at 30 Hz) after they are first seen.
 */
export const PROBATION_FRAMES = 4;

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
}

export const BODY_CHANNEL_NAMES: readonly (keyof BodyChannels)[] = [
  "connected", "persons", "tracked", "trackId", "score", "ageMs", "frames", "generation", "intervalMs", "delayMs", "playout",
  "roomX", "roomY", "roomZ", "x", "y", "z",
];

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
  /** One mesh frame arrived, at `at` on the session's clock (default: now). */
  frame(frame: HmrMeshFrame, at?: number): void;
  /** `depth-empty`: nothing new within the bridge's half second. The person is held, stale. */
  empty(): void;
  /** The socket opened or closed. A close holds the person, stale. */
  connected(open: boolean): void;
  select(selection: BodySelection): void;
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
  problem(): string | undefined;
}

const sameSelection = (a: BodySelection, b: BodySelection): boolean =>
  a.by === b.by && (a.by === "index" ? a.index === (b as { index: number }).index : a.trackId === (b as { trackId: number }).trackId);

const sameIndices = (a: Uint32Array | undefined, b: Uint32Array): boolean => {
  if (a === undefined || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
};

export function createHmrBodySession(options: { readonly now: () => number; readonly selection?: BodySelection; readonly playout?: PlayoutSettings }): HmrBodySession {
  const now = options.now;
  let selection: BodySelection = options.selection ?? { by: "index", index: 0 };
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
  let captureWanted = true;
  let lastTrackId: number | undefined;
  let score = 0;
  let persons = 0;
  let frames = 0;
  let open = false;
  let lastSampleAt: number | undefined;
  /** HMR Studio's frame number of the last frame that carried the chosen person. */
  let lastFrameId: number | undefined;
  /**
   * T1949b — every track in view and its run: the frame it was last seen in (the session's count
   * of frames, which a replay's loop does not send back) and how many frames of the run saw it.
   * A track missing from more frames than the dropout bound leaves the book; back, it starts a
   * new run. The track last shown stays: it proved itself by being shown.
   */
  const runs = new Map<number, { last: number; seen: number }>();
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
   * T1949b — counts the frame's tracks into their runs. In the session's first frame they count
   * as established: they were there before the session looked, for as long as nobody knows.
   */
  const countRuns = (frame: HmrMeshFrame): void => {
    for (const [trackId, run] of runs) if (trackId !== lastTrackId && frames - run.last > GAP_PERIODS) runs.delete(trackId);
    for (const person of frame.persons) {
      if (person.trackId === undefined) continue;
      const run = runs.get(person.trackId);
      if (run === undefined) runs.set(person.trackId, { last: frames, seen: frames === 1 ? PROBATION_FRAMES : 1 });
      else if (run.last !== frames) runs.set(person.trackId, { last: frames, seen: run.seen + 1 });
    }
  };

  /** A person Person By Index may take into a free slot: seen in enough frames, or carrying no track id to count. */
  const established = (person: HmrPerson): boolean =>
    person.trackId === undefined || (runs.get(person.trackId)?.seen ?? 0) >= PROBATION_FRAMES;

  /**
   * T1949b — while the followed track is missing: the person nearest the held pose, when every
   * joint and vertex of them lies within {@link RETURN_REACH_M} of it (the same body, a new id).
   */
  const sameBody = (frame: HmrMeshFrame): HmrPerson | undefined => {
    let nearest: HmrPerson | undefined;
    let reach = RETURN_REACH_M;
    for (const person of frame.persons) {
      if (person.vertices !== vertices || person.joints !== joints) continue;
      const distance = reachFromHeld(frame, person);
      if (distance <= reach) {
        nearest = person;
        reach = distance;
      }
    }
    return nearest;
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
      if (vertices > 0) retopologize(vertices, joints);
    },
    frame(frame, at = now()) {
      frames += 1;
      persons = frame.persons.length;
      if (frame.coordinates !== "" && frame.coordinates !== HMR_STUDIO_COORDINATES) {
        problem = `The stream sends ${frame.coordinates} coordinates; Loom asked for ${HMR_STUDIO_COORDINATES}.`;
        return;
      }
      countRuns(frame);
      /** Frame numbers since the chosen person's last sample, when the stream numbers its frames. */
      const lost = frame.frameId !== undefined && lastFrameId !== undefined ? frame.frameId - lastFrameId : undefined;
      // A frame number that went back (HMR Studio's replay looped, or it restarted) or leapt past
      // the return window (T1995b) is a cut.
      const leapt = lost !== undefined && (lost < 1 || lost > RETURN_GAP_PERIODS);
      // T1942b: the same person back after a short dropout, near where they were, glides across.
      // Short: within GAP_PERIODS frame numbers, or, from a stream that sends none, within that
      // many fitted periods of the last sample's arrival. (T1995b widens it for the same track id.)
      const period = cadence.period();
      const since = lastSampleAt === undefined ? undefined : at - lastSampleAt;
      const recent = period !== undefined && since !== undefined && since <= GAP_PERIODS * period;
      const soon = lost !== undefined ? lost >= 1 && lost <= GAP_PERIODS : recent;
      // T1949b: Person By Index follows the track it shows until that track has been gone
      // longer than the same bound, counted in frame numbers while they advance (a replay's
      // loop sends them back: then by the arrival clock).
      const following = selection.by === "index" && !mustSnap && ring.length > 0 && lastTrackId !== undefined &&
        (frame.frameId !== undefined && lastFrameId !== undefined && frame.frameId > lastFrameId ? frame.frameId - lastFrameId <= GAP_PERIODS : recent);
      const wanted = selection;
      let person: HmrPerson | undefined;
      /** T1949b: another id at the held pose while the followed one is missing: the same body. */
      let renamed = false;
      if (wanted.by === "track") {
        person = frame.persons.find((candidate) => candidate.trackId === wanted.trackId);
      } else if (following) {
        person = frame.persons.find((candidate) => candidate.trackId === lastTrackId);
        // Only across frames without them: a stall or a close in between is a cut.
        if (person === undefined && (tracked || mayGlide) && soon) {
          person = sameBody(frame);
          renamed = person !== undefined;
        }
      } else {
        person = frame.persons.filter(established)[wanted.index];
      }
      if (person === undefined) {
        lose(true);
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
      // T1949b: a track shown (by a free pick, by its id or as the same body renamed) is established.
      if (person.trackId !== undefined) runs.set(person.trackId, { last: frames, seen: Math.max(runs.get(person.trackId)?.seen ?? 0, PROBATION_FRAMES) });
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
      lose(false);
    },
    connected(state) {
      open = state;
      if (!state) lose(false);
    },
    select(next) {
      if (sameSelection(selection, next)) return;
      selection = next;
      mustSnap = true;
    },
    configure(next) {
      if (next.interpolate === settings.interpolate && next.delayMs === settings.delayMs && sameSmoothing(next.smoothing, settings.smoothing)) return;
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
      shown = choosePlayout(ring, at, settings, cadence.period());
      if (shown !== undefined) slots.assign(shown);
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
      return {
        connected: open ? 1 : 0,
        persons,
        tracked: tracked ? 1 : 0,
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
      };
    },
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
  const changed = (): void => {
    options.onChange?.();
    for (const hear of sessions.values()) hear?.();
  };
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
    const pull = (): void => {
      if (socket === ws && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "depth-step", coordinates: HMR_STUDIO_COORDINATES, ...(preview ? { preview: true } : {}) }));
      }
    };
    ws.onopen = () => {
      if (socket !== ws) return;
      state = "open";
      error = undefined;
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
            for (const session of sessions.keys()) session.ready(ready);
            emit({ kind: "ready", at, ready });
            pull();
          } else if (type === "depth-empty") {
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
          for (const session of sessions.keys()) session.frame(frame, at);
          emit({ kind: "frame", at, frame });
          pull();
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
        ...(reader.selection === undefined ? {} : { selection: reader.selection }),
        ...(reader.playout === undefined ? {} : { playout: reader.playout }),
      });
      // A node that joins a stream already running is told what the first one heard.
      if (model !== undefined) session.ready(model);
      if (state === "open") session.connected(true);
      sessions.set(session, reader.onChange);
      return session;
    },
    detach(session) {
      sessions.delete(session);
    },
    readers: () => sessions.size,
    close() {
      closed = true;
      if (retry !== undefined) clearTimeout(retry);
      retry = undefined;
      const ws = socket;
      socket = undefined;
      ws?.close();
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
}

export function createHmrStreamPool(options: { readonly now: () => number; readonly WebSocket?: WebSocketConstructor }): HmrStreamPool {
  const streams = new Map<string, HmrStudioStream>();
  return {
    open({ url, ...reader }) {
      let stream = streams.get(url);
      if (stream === undefined) {
        stream = createHmrStudioStream({ url, now: options.now, ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }) });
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
  };
}
