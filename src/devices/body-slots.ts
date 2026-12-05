import { GAP_PERIODS } from "./body-playout.ts";
import { HMR_STUDIO_COORDINATES, hmrJointNames, type HmrMeshFrame, type HmrPerson } from "./hmr-studio-protocol.ts";

/**
 * T2028b — THE SLOT TABLE: who each place for a body holds, decided ONCE for a stream.
 *
 * A Body Mesh In's Person By Index used to be decided by each node's session alone, so two nodes
 * at index 0 and 1 could both land on one person: B enters scoring above A and the idle node
 * takes A (the first still follows A); A steps out for five frames and both show B. Nothing knew
 * another node existed. Now a stream (a socket's, a take's replay) owns one table, and Person By
 * Index k means "this node reads slot k". The rules are the node's own (T1942b, T1949b), moved
 * here, said once for every slot, so one person is never in two slots.
 *
 * Each frame, in this order:
 *
 *  1. RUNS. Every BODY in view is counted: a person continues the run of the same tracking id,
 *     or, under an id not seen before, of the body that stood where they stand (within
 *     {@link RETURN_REACH_M}, nearest first). A body is established when it has been seen in
 *     {@link PROBATION_FRAMES} frames of its run, or was in the table's first frame. Counting ids
 *     alone (T1949b) failed on a two-person stream: HMR Studio's tracker gave one of two dancers
 *     a fresh id almost every frame (123 ids in 90 s, most living one to three frames), so that
 *     person was never established and their slot stayed empty.
 *  2. A SLOT KEEPS ITS ID while that id has not been gone longer than {@link GAP_PERIODS} frame
 *     numbers (without frame numbers: that many of its reader's fitted periods). The id is given
 *     up only on evidence that the sender handed it to ANOTHER slot's body: it now lies farther
 *     from the slot's last pose than a person moves ({@link returnReach}) AND stands where another
 *     slot's body stood, whose own id is not there. A lone person whose id jumps is still
 *     followed, as before: the node's session decides whether that is one motion. Two slots that
 *     come to name one id: the nearer keeps it.
 *  3. THE SAME BODY UNDER A NEW ID. A slot whose person is missing, across frames without a
 *     stall, takes the person nearest its last pose when they stand within {@link RETURN_REACH_M}
 *     of it (see "where a body is" below), among the people no slot has taken. Claims are made nearest first
 *     over all slots.
 *  3b. BY ELIMINATION (owner 2026-12-05, live with two people on two slots: *"as long as one
 *     keeps the ID we can assume that the other one is ID two ... in case we do lose tracking and
 *     we get a new ID, but we still know the old one, we assume the leftover one is the old
 *     one"*). While at least one slot shows its person in this frame, count the slots that have
 *     held somebody and show nobody (waiting inside the window of rule 2, or freed by rule 4),
 *     and the people left over: in no slot, and not a second detection of a body a slot shows
 *     (the duplicate test of rule 5). When the two counts are EQUAL each of those slots takes
 *     one of those people AT ONCE: no probation and no reach, because nobody else can be that
 *     person. One of each is immediate; several are paired nearest first. A slot still inside
 *     its window, across frames without a stall, whose person lies within the reach a person
 *     moves in the time missing ({@link returnReach}) takes them as the same body renamed (one
 *     motion); any other is a cut, which the slot's reader shows as one. MORE people left over
 *     than such slots (three people, two slots), or fewer, or no slot showing anyone (one slot;
 *     both ids gone in one frame): elimination says nothing and rules 3 to 5 stand as they are.
 *     A slot that has NEVER held anybody is not waiting for anyone and still takes only an
 *     established newcomer: a fragment of the one person in view must not become a second body.
 *     Measured on a 50 s stretch with two people in view (1,500 frames, 2026-12-05; the take is
 *     not in the repository): frames a slot showed nobody while a person no slot showed was in
 *     view, 54 before and 6 after.
 *  4. Missing longer than the window FREES the slot.
 *  5. A FREE SLOT TAKES A NEWCOMER, lowest slot first: the first person in the frame's order who
 *     is established, is in no slot and is not a duplicate (not within {@link RETURN_REACH_M} of
 *     a body a slot holds in this frame: HMR Studio has sent one body under two ids for 23 and
 *     for 40 frames).
 *  6. A person in no slot is ignored.
 *
 * Pure: it is told each frame and the time it arrived. Reach is measured on the poses AS SENT
 * (the session's own test of a return, `hmr-studio.ts`, measures from the pose it holds).
 *
 * WHERE A BODY IS ({@link TORSO_JOINTS}). Whether two poses are one body is asked of the torso
 * when the model names its joints (MHR70: both shoulders, both hips, the neck), and of every
 * joint and vertex otherwise. Measured on a 90 s take of two people dancing (2,673 frames,
 * 2026-12-04; the take is not in the repository): between consecutive frames a body whose id
 * CHANGED lay within 40 cm at every vertex in 233 of 274 cases and at the torso in 267 (a hand
 * swings farther than 40 cm in a frame, and a fresh id starts the sender's own smoothing
 * again); the OTHER person's torso was never nearer than 86 cm (1st percentile), so the torso
 * tells two people apart where every-vertex loses one body in six.
 */

/** The joints that say where a body is, by MHR70 name: a hand's swing does not move them. */
export const TORSO_JOINTS: readonly string[] = ["left_shoulder", "right_shoulder", "left_hip", "right_hip", "neck"];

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

/** Who a slot holds in the frame last decided. */
export interface SlotPick {
  /** Nobody: the slot's person is missing (its reader holds), or the slot is free and nobody came. */
  readonly person: HmrPerson | undefined;
  /** T1949b: the person is the slot's own body under another tracking id: one motion. */
  readonly renamed: boolean;
}

const NOBODY: SlotPick = { person: undefined, renamed: false };

export interface BodySlotTable {
  /** Slots in the table: the highest slot any reader asks for, plus one. */
  people(): number;
  /** Grows or shrinks the table. A slot cut off forgets its person; one added starts free. */
  resize(people: number): void;
  /**
   * One frame of the stream, arrived at `at` (ms): decides every slot. `period(slot)` is the
   * fitted period of the stream as that slot's reader knows it (ms), for a stream that numbers
   * no frames.
   */
  frame(frame: HmrMeshFrame, at: number, period: (slot: number) => number | undefined): void;
  /** The model family of the stream (`ready`): names its joints, and so where a body is measured. */
  model(family: string): void;
  /** Whether `frame` is the frame last decided: a reader handed a frame its stream did not tell the table of tells it itself. */
  told(frame: HmrMeshFrame): boolean;
  /** A stall (`depth-empty`) or a closed socket: no person found after it is the same motion. */
  stall(): void;
  /** Who `slot` holds in the frame last decided. */
  pick(slot: number): SlotPick;
  /** The tracking id `slot` holds or last held; undefined before anyone, and for a person sent without one. */
  held(slot: number): number | undefined;
}

interface Slot {
  /** The id last shown, kept while the person is missing. */
  trackId: number | undefined;
  /** Ever held a pose. */
  has: boolean;
  /** HMR Studio's frame number of the last frame that carried the person, and when it arrived. */
  frameId: number | undefined;
  at: number | undefined;
  /** In the frame before this one; and, lost only by frames without them since (T1942b). */
  tracked: boolean;
  mayGlide: boolean;
  /** The last pose as sent: joints then vertices, three floats each. */
  pose: Float32Array | undefined;
  joints: number;
  vertices: number;
  pick: SlotPick;
}

const freeSlot = (): Slot => ({
  trackId: undefined, has: false, frameId: undefined, at: undefined, tracked: false, mayGlide: false, pose: undefined, joints: 0, vertices: 0, pick: NOBODY,
});

/** A person's pose in its frame: joints then vertices. */
const poseOf = (frame: HmrMeshFrame, person: HmrPerson): Float32Array =>
  new Float32Array(frame.buffer, person.posedOffset, (person.joints + person.vertices) * 3);

/** The farthest (m) any point of `b` lies from the same point of `a`: every point, or the `only` ones. */
function farthest(a: Float32Array, b: Float32Array, only: readonly number[] | undefined): number {
  let most = 0;
  const measure = (at: number): void => {
    const dx = (b[at] as number) - (a[at] as number);
    const dy = (b[at + 1] as number) - (a[at + 1] as number);
    const dz = (b[at + 2] as number) - (a[at + 2] as number);
    most = Math.max(most, dx * dx + dy * dy + dz * dz);
  };
  if (only === undefined) for (let at = 0; at < a.length; at += 3) measure(at);
  else for (const point of only) measure(point * 3);
  return Math.sqrt(most);
}

/** A body in view, counted across the ids it is sent under. */
interface Run {
  trackId: number | undefined;
  /** The frame it was last seen in, and how many frames of the run saw it. */
  last: number;
  seen: number;
  pose: Float32Array;
  joints: number;
  vertices: number;
}

export function createBodySlotTable(people = 1): BodySlotTable {
  let slots: Slot[] = Array.from({ length: Math.max(0, people) }, freeSlot);
  /** Frames the table has been told of (a replay's loop does not send this back). */
  let frames = 0;
  /**
   * T1949b, T2028b — every body in view and its run. A body missing from more frames than the
   * dropout bound leaves the book; back, it starts a new run. A track a slot last showed stays:
   * it proved itself by being shown.
   */
  let runs: Run[] = [];
  /** The run each person of the frame being decided continues. */
  let runOf = new Map<HmrPerson, Run>();
  let decided: HmrMeshFrame | undefined;
  let family = "";

  /** The points two poses of `joints` joints are compared at: the torso when the model names it, else all. */
  const placeOf = (joints: number): readonly number[] | undefined => {
    const names = hmrJointNames(family, joints);
    if (names === null) return undefined;
    const points = TORSO_JOINTS.map((name) => names.indexOf(name));
    return points.every((point) => point >= 0) ? points : undefined;
  };

  /** How far apart (m) two poses of one topology are, as bodies. */
  const apart = (a: Float32Array, b: Float32Array, joints: number): number => farthest(a, b, placeOf(joints));

  const countRuns = (frame: HmrMeshFrame): void => {
    const shown = new Set(slots.map((slot) => slot.trackId));
    runs = runs.filter((run) => (run.trackId !== undefined && shown.has(run.trackId)) || frames - run.last <= GAP_PERIODS);
    runOf = new Map();
    const continued = new Set<Run>();
    const carry = (person: HmrPerson, run: Run): void => {
      runOf.set(person, run);
      continued.add(run);
      run.seen += 1;
      run.last = frames;
      run.trackId = person.trackId;
      const pose = poseOf(frame, person);
      if (run.pose.length !== pose.length) run.pose = new Float32Array(pose.length);
      run.pose.set(pose);
      run.joints = person.joints;
      run.vertices = person.vertices;
    };
    const counted = frame.persons.filter((person) => person.trackId !== undefined);
    // The same id: the same run, wherever it stands.
    for (const person of counted) {
      const run = runs.find((entry) => entry.trackId === person.trackId && !continued.has(entry));
      if (run !== undefined) carry(person, run);
    }
    // An id not seen before, where a body stood: that body's run, nearest first.
    const offers: Array<{ readonly person: HmrPerson; readonly run: Run; readonly distance: number }> = [];
    for (const person of counted) {
      if (runOf.has(person)) continue;
      for (const run of runs) {
        // A run kept past the dropout bound only because a slot last showed its id is that id's alone.
        if (continued.has(run) || frames - run.last > GAP_PERIODS || run.joints !== person.joints || run.vertices !== person.vertices) continue;
        const distance = apart(run.pose, poseOf(frame, person), person.joints);
        if (distance <= RETURN_REACH_M) offers.push({ person, run, distance });
      }
    }
    offers.sort((a, b) => a.distance - b.distance);
    for (const offer of offers) if (!runOf.has(offer.person) && !continued.has(offer.run)) carry(offer.person, offer.run);
    for (const person of counted) {
      if (runOf.has(person)) continue;
      const run: Run = { trackId: person.trackId, last: frames, seen: frames === 1 ? PROBATION_FRAMES : 1, pose: poseOf(frame, person).slice(), joints: person.joints, vertices: person.vertices };
      runs.push(run);
      runOf.set(person, run);
      continued.add(run);
    }
  };

  /** A person a free slot may take: seen in enough frames, or carrying no track id to count. */
  const established = (person: HmrPerson): boolean => person.trackId === undefined || (runOf.get(person)?.seen ?? 0) >= PROBATION_FRAMES;

  /** How far (m) `person` is from the slot's last pose, as a body; infinite across a change of topology. */
  const reach = (slot: Slot, frame: HmrMeshFrame, person: HmrPerson): number =>
    slot.pose === undefined || person.joints !== slot.joints || person.vertices !== slot.vertices ? Number.POSITIVE_INFINITY : apart(slot.pose, poseOf(frame, person), person.joints);

  return {
    people: () => slots.length,
    resize(next) {
      const count = Math.max(0, Math.round(next));
      if (count === slots.length) return;
      slots = Array.from({ length: count }, (_, index) => slots[index] ?? freeSlot());
    },
    told: (frame) => decided === frame,
    frame(frame, at, period) {
      decided = frame;
      frames += 1;
      for (const slot of slots) slot.pick = NOBODY;
      if (frame.coordinates !== "" && frame.coordinates !== HMR_STUDIO_COORDINATES) return;
      countRuns(frame);
      const claimed = new Map<HmrPerson, number>();
      const taken: Array<SlotPick | undefined> = slots.map(() => undefined);
      const claim = (index: number, person: HmrPerson, renamed: boolean): void => {
        claimed.set(person, index);
        taken[index] = { person, renamed };
      };

      // What each slot knows of the time since its person's last sample.
      const state = slots.map((slot, index) => {
        const fitted = period(index);
        const lost = frame.frameId !== undefined && slot.frameId !== undefined ? frame.frameId - slot.frameId : undefined;
        const since = slot.at === undefined ? undefined : at - slot.at;
        const recent = fitted !== undefined && since !== undefined && since <= GAP_PERIODS * fitted;
        // Short: within GAP_PERIODS frame numbers, or, from a stream that sends none, within that
        // many fitted periods of the last sample's arrival.
        const soon = lost !== undefined ? lost >= 1 && lost <= GAP_PERIODS : recent;
        // Counted in frame numbers while they advance (a replay's loop sends them back: then by
        // the arrival clock).
        const kept = slot.has && slot.trackId !== undefined &&
          (frame.frameId !== undefined && slot.frameId !== undefined && frame.frameId > slot.frameId ? frame.frameId - slot.frameId <= GAP_PERIODS : recent);
        const elapsed = lost !== undefined && fitted !== undefined ? lost * fitted : since;
        // Only across frames without them: a stall or a close in between is a cut.
        const bridged = (slot.tracked || slot.mayGlide) && soon;
        const own = kept ? frame.persons.find((candidate) => candidate.trackId === slot.trackId) : undefined;
        const distance = own === undefined ? Number.POSITIVE_INFINITY : reach(slot, frame, own);
        const far = own !== undefined && bridged && distance > returnReach(elapsed ?? 0);
        return { index, kept, bridged, own, far, distance, elapsed };
      });

      // Rule 2: a slot keeps its id, where that body can be. Two slots can come to hold one id (a
      // slot that took a body as renamed, under the id another slot last showed): the nearer keeps it.
      const nearestFirst = state.filter((entry) => entry.own !== undefined).sort((a, b) => a.distance - b.distance || a.index - b.index);
      for (const { index, own, far } of nearestFirst) {
        if (own !== undefined && !far && !claimed.has(own)) claim(index, own, false);
      }
      // An id that is NOT where its body can be is given up only on evidence of a swap: it stands
      // on the body of ANOTHER slot, whose own id is not where that body is.
      const givenUp = new Set<number>();
      for (const { index, own, far } of nearestFirst) {
        if (own === undefined || !far) continue;
        if (slots.some((other, at) => at !== index && state[at]?.kept === true && taken[at] === undefined && reach(other, frame, own) <= RETURN_REACH_M)) givenUp.add(index);
      }
      for (const { index, own, far } of nearestFirst) {
        if (own !== undefined && far && !givenUp.has(index) && !claimed.has(own)) claim(index, own, false);
      }

      // Rule 3: the same body under a new id, nearest first over every slot whose person is missing.
      const offers: Array<{ readonly index: number; readonly person: HmrPerson; readonly distance: number }> = [];
      state.forEach(({ kept, bridged }, index) => {
        if (!kept || !bridged || taken[index] !== undefined) return;
        for (const person of frame.persons) {
          if (claimed.has(person)) continue;
          const distance = reach(slots[index] as Slot, frame, person);
          if (distance <= RETURN_REACH_M) offers.push({ index, person, distance });
        }
      });
      offers.sort((a, b) => a.distance - b.distance || a.index - b.index);
      for (const offer of offers) {
        if (taken[offer.index] === undefined && !claimed.has(offer.person)) claim(offer.index, offer.person, true);
      }

      /** A second detection of a body a slot shows in this frame: not another person. */
      const duplicate = (person: HmrPerson): boolean => {
        const pose = poseOf(frame, person);
        for (const other of claimed.keys()) {
          if (other.joints === person.joints && other.vertices === person.vertices && apart(poseOf(frame, other), pose, person.joints) <= RETURN_REACH_M) return true;
        }
        return false;
      };

      // Rule 3b: by elimination. Somebody is still shown, and the people left over are exactly
      // as many as the slots that have lost theirs: each can only be one of those.
      const waiting = state.filter(({ index }) => (slots[index] as Slot).has && taken[index] === undefined);
      if (waiting.length > 0 && claimed.size > 0) {
        const left = frame.persons.filter((person) => !claimed.has(person) && !duplicate(person));
        if (left.length === waiting.length) {
          const pairs = waiting.flatMap(({ index, kept, bridged, elapsed }) =>
            left.map((person) => {
              const distance = reach(slots[index] as Slot, frame, person);
              // One motion only where rule 3 could have said so of a slower stream: inside the window, unbroken.
              return { index, person, distance, renamed: kept && bridged && distance <= returnReach(elapsed ?? 0) };
            }),
          );
          pairs.sort((a, b) => a.distance - b.distance || a.index - b.index);
          for (const pair of pairs) {
            if (taken[pair.index] === undefined && !claimed.has(pair.person)) claim(pair.index, pair.person, pair.renamed);
          }
        }
      }

      // Rule 5: a free slot takes a newcomer, lowest slot first, in the frame's order.
      state.forEach(({ kept }, index) => {
        if (kept) return;
        const person = frame.persons.find((candidate) => established(candidate) && !claimed.has(candidate) && !duplicate(candidate));
        if (person !== undefined) claim(index, person, false);
      });

      slots.forEach((slot, index) => {
        const pick = taken[index];
        if (pick?.person === undefined) {
          // Lost by a frame without them (T1942b): a return may glide across.
          if (slot.tracked) slot.mayGlide = true;
          slot.tracked = false;
          return;
        }
        const person = pick.person;
        slot.pick = pick;
        slot.tracked = true;
        slot.mayGlide = false;
        slot.has = true;
        slot.trackId = person.trackId;
        slot.frameId = frame.frameId;
        slot.at = at;
        const pose = poseOf(frame, person);
        if (slot.pose === undefined || slot.pose.length !== pose.length) slot.pose = new Float32Array(pose.length);
        slot.pose.set(pose);
        slot.joints = person.joints;
        slot.vertices = person.vertices;
        // T1949b: a body shown (by a free pick or as the same body renamed) is established.
        const run = runOf.get(person);
        if (run !== undefined) run.seen = Math.max(run.seen, PROBATION_FRAMES);
      });
    },
    model(next) {
      family = next;
    },
    stall() {
      for (const slot of slots) {
        slot.mayGlide = false;
        slot.tracked = false;
      }
    },
    pick: (slot) => slots[slot]?.pick ?? NOBODY,
    held: (slot) => slots[slot]?.trackId,
  };
}
