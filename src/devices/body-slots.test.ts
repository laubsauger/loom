import { describe, expect, it } from "vitest";

import { GAP_PERIODS } from "./body-playout.ts";
import { PROBATION_FRAMES, RETURN_REACH_M, createBodySlotTable, type BodySlotTable } from "./body-slots.ts";
import { encodeFakeMeshFrame, type FakePerson } from "./hmr-studio.fixture.ts";
import { MHR70_JOINT_NAMES, parseHmrMeshFrame } from "./hmr-studio-protocol.ts";

/**
 * T2028b — the slot table, fed frames through the real parser (`parseHmrMeshFrame` over the
 * bridge's own layout). A slot is what a Body Mesh In draws, and each reseat of a look hangs on
 * who is in it, so what is asserted is who each slot holds frame by frame: the five scripts of
 * `docs/live-body-several-people-design-2026-12-04.md` §1.5, then each rule against the bug it
 * exists for and beside the legitimate case it could swallow.
 *
 * The literal path (socket, sessions, two nodes on Dawn) is
 * `nodes/definitions/body-mesh-in-slots.gpu.test.ts`.
 */

const PERIOD = 31.25;
/** A body standing `dx` metres along x: three joints and a unit square. */
const body = (trackId: number, dx: number, score = 0.5): FakePerson => ({
  trackId,
  score,
  joints: [[0.5 + dx, 0.5, 0.25], [dx, 2, 0], [1 + dx, 2, 0]],
  vertices: [[dx, 0, 0], [1 + dx, 0, 0], [1 + dx, 1, 0], [dx, 1, 0]],
});
const A_X = -1;
const B_X = 1;

/** A table of `people` slots, told one numbered frame per call, a period apart. */
function tableOf(people: number): { table: BodySlotTable; step(persons: FakePerson[]): Array<number | null>; renamed(): boolean[] } {
  const table = createBodySlotTable(people);
  let index = 0;
  return {
    table,
    /** Tells the table of one frame; answers the tracking id each slot holds in it (null: nobody). */
    step(persons) {
      const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
      table.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), index * PERIOD, () => PERIOD);
      index += 1;
      return Array.from({ length: table.people() }, (_, slot) => table.pick(slot).person?.trackId ?? null);
    },
    renamed: () => Array.from({ length: table.people() }, (_, slot) => table.pick(slot).renamed),
  };
}
const repeat = (times: number, run: () => void): void => {
  for (let index = 0; index < times; index += 1) run();
};

describe("the five scripts: two slots, two people (T2028b)", () => {
  it("1. B enters scoring above A: slot 1 takes B on B's fourth frame, never A", () => {
    const { step } = tableOf(2);
    repeat(10, () => expect(step([body(1, A_X, 0.6)])).toEqual([1, null]));
    // B first in the frame from now on (the higher score). Probation: three frames nobody.
    repeat(PROBATION_FRAMES - 1, () => expect(step([body(2, B_X, 0.9), body(1, A_X, 0.6)])).toEqual([1, null]));
    // Established: the second established person in the frame's order is A, whom slot 0 holds.
    repeat(5, () => expect(step([body(2, B_X, 0.9), body(1, A_X, 0.6)])).toEqual([1, 2]));
  });

  it("2. A leaves: slot 0 is empty and stays empty, slot 1 keeps B", () => {
    const { table, step } = tableOf(2);
    repeat(6, () => expect(step([body(1, A_X), body(2, B_X)])).toEqual([1, 2]));
    // Within the dropout bound slot 0 waits for A; past it the slot is free, and B is not a newcomer.
    repeat(GAP_PERIODS + 8, () => expect(step([body(2, B_X)])).toEqual([null, 2]));
    // The id slot 0 last showed is still what its reader reports while it holds the pose.
    expect([table.held(0), table.held(1)]).toEqual([1, 2]);
  });

  it("3. B gone twenty frames and back under a new id: slot 1 takes them at once, as a cut (by elimination)", () => {
    // Until 2026-12-05 the slot waited three more frames for them to be established. The owner,
    // with two people on two slots: while A keeps their id, the one left over is B.
    const { step, renamed } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    repeat(20, () => expect(step([body(1, A_X)])).toEqual([1, null]));
    expect(step([body(1, A_X), body(3, B_X)])).toEqual([1, 3]);
    // Twenty frames is no dropout: a new motion, whatever the distance.
    expect(renamed()).toEqual([false, false]);
  });

  it("4. the sender swaps the two ids: neither slot follows its id to the other body", () => {
    const { step, renamed } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    // The bodies stand where they stood; the ids crossed. Each slot keeps the BODY, as the same
    // body under another id (one motion: its reader raises nothing).
    expect(step([body(2, A_X), body(1, B_X)])).toEqual([2, 1]);
    expect(renamed()).toEqual([true, true]);
    // From then on those are the slots' ids, kept as any id is.
    expect(step([body(2, A_X + 0.05), body(1, B_X)])).toEqual([2, 1]);
    expect(renamed()).toEqual([false, false]);
  });

  it("4b. one hidden as they cross and their id handed to the other: the hidden one's slot waits, the other keeps its body", () => {
    const { step, renamed } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    // A is not detected; the tracker gives A's id 1 to B's box. Slot 0 must not jump to B.
    expect(step([body(1, B_X)])).toEqual([null, 1]);
    expect(renamed()).toEqual([false, true]);
  });

  it("5. B's score rises above A's: nothing changes", () => {
    const { step } = tableOf(2);
    repeat(6, () => step([body(1, A_X, 0.8), body(2, B_X, 0.6)]));
    repeat(6, () => expect(step([body(2, B_X, 0.9), body(1, A_X, 0.8)])).toEqual([1, 2]));
  });
});

describe("each rule beside the case it must not swallow (T2028b)", () => {
  it("reach: a lone person whose id jumps is still followed, and so is a fast mover with a second person in view", () => {
    // One slot, one person, 2 m in a frame (a synthetic stream, a tracker's glitch): the id is
    // followed as it always was; whether that is one motion is its reader's call, not the table's.
    const alone = tableOf(1);
    repeat(5, () => alone.step([body(1, 0)]));
    expect(alone.step([body(1, 2)])).toEqual([1]);
    expect(alone.renamed()).toEqual([false]);
    // Two people, and A really moves 60 cm in one frame (over the 40 cm reach): nobody stands
    // where A stood and A did not land on B, so there is no evidence of a swap. Followed.
    const two = tableOf(2);
    repeat(5, () => two.step([body(1, A_X), body(2, B_X + 3)]));
    expect(two.step([body(1, A_X + 0.6), body(2, B_X + 3)])).toEqual([1, 2]);
    expect(two.renamed()).toEqual([false, false]);
  });

  it("duplicate: one body sent under a second id never enters the other slot; a second PERSON does", () => {
    const { step } = tableOf(2);
    repeat(6, () => expect(step([body(1, 0)])).toEqual([1, null]));
    // HMR Studio has sent the whole body again under another id for 23 and for 40 frames
    // (T1949b's takes), a few centimetres off. Established after four frames, and still nobody.
    repeat(40, () => expect(step([body(1, 0), body(9, 0.05)])).toEqual([1, null]));
    // The legitimate case: someone standing half a metre away is a second person (not within
    // 40 cm at every point), and takes the slot on their fourth frame.
    repeat(PROBATION_FRAMES - 1, () => expect(step([body(1, 0), body(5, RETURN_REACH_M + 0.1)])).toEqual([1, null]));
    expect(step([body(1, 0), body(5, RETURN_REACH_M + 0.1)])).toEqual([1, 5]);
  });

  it("the same body under a new id is claimed nearest first, by one slot only", () => {
    const { step, renamed } = tableOf(2);
    // Two people half a metre apart; both ids vanish and ONE new id appears 30 cm from A's last
    // pose and 20 cm from B's: within reach of both. It is B's (nearer), and only B's.
    repeat(6, () => step([body(1, 0), body(2, 0.5)]));
    expect(step([body(7, 0.3)])).toEqual([null, 7]);
    expect(renamed()).toEqual([false, true]);
  });

  it("two slots that come to name one id never both show it: the nearer keeps it", () => {
    // On the two-person take two dancers passed within half a metre while one was undetected:
    // the other's id landed on the hidden one's place, that slot took it as its body, and for
    // three frames BOTH slots showed the one person (each still naming the id).
    const { step } = tableOf(2);
    repeat(6, () => step([body(1, 0), body(2, 0.6)]));
    expect(step([body(2, 0.15)])).toEqual([2, null]);
    // The id is now both slots' last. It stands nearer where slot 1's body stood: slot 1's alone.
    expect(step([body(2, 0.4)])).toEqual([null, 2]);
  });

  it("a stall is a cut: a new id at the held pose after one is not taken as the same body", () => {
    const { table, step, renamed } = tableOf(1);
    repeat(6, () => step([body(1, 0)]));
    // Without the stall this is the same body renamed (one motion).
    table.stall();
    expect(step([body(4, 0.05)])).toEqual([null]);
    // Past the dropout bound the slot is free and takes them as a NEW person, once established.
    repeat(GAP_PERIODS - 1, () => expect(step([body(4, 0.05)])).toEqual([null]));
    expect(step([body(4, 0.05)])).toEqual([4]);
    expect(renamed()).toEqual([false]);
  });

  it("the table shrinks with its readers: from two slots to one, slot 0 takes the person left", () => {
    const { table, step } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    repeat(GAP_PERIODS + 2, () => expect(step([body(2, B_X)])).toEqual([null, 2]));
    // The operator drops to one performer: the second chain leaves the plan, and with it slot 1.
    table.resize(1);
    expect(step([body(2, B_X)])).toEqual([2]);
    // And grows again: the new slot starts free and takes the next established newcomer.
    table.resize(2);
    repeat(PROBATION_FRAMES - 1, () => expect(step([body(2, B_X), body(6, A_X)])).toEqual([2, null]));
    expect(step([body(2, B_X), body(6, A_X)])).toEqual([2, 6]);
  });

  it("three slots fill in the order people become established, and a slot nobody reads still holds its person", () => {
    const { step } = tableOf(3);
    expect(step([body(1, 0), body(2, 2), body(3, 4)])).toEqual([1, 2, 3]);
    // The middle one leaves for good; the others do not move down.
    repeat(GAP_PERIODS + 3, () => expect(step([body(3, 4), body(1, 0)])).toEqual([1, null, 3]));
    // A newcomer takes the lowest free slot.
    repeat(PROBATION_FRAMES - 1, () => step([body(8, 6), body(3, 4), body(1, 0)]));
    expect(step([body(8, 6), body(3, 4), body(1, 0)])).toEqual([1, 8, 3]);
  });
});

/**
 * A BAD NIGHT'S STREAM, built from numbers. On 2026-12-04 a 90 s take of two people dancing in
 * front of HMR Studio (2,673 frames; the take shows real people and is not in the repository)
 * carried 123 tracking ids, most living one to three frames: one person kept an id while the
 * other came under a fresh one for a frame and back ([27,29] [27,30] [27,29] [27,31] [27] [27,32]
 * [27,33] [34,35] [33,35] [33,29]), and the ORDER of the list flipped from frame to frame (465
 * times). Each node deciding alone, both showed the same person in 1,825 of those frames. This
 * sequence follows those patterns with invented positions: P stands a metre left, Q a metre
 * right, and what is asserted every frame is the owner's bar: slot 0 is on P and slot 1 on Q.
 */
describe("a stream whose ids flicker and whose order flips (T2028b)", () => {
  /** Whom a slot holds, by where they stand: P left of the origin, Q right of it. */
  const who = (table: BodySlotTable, slot: number): string => {
    const person = table.pick(slot).person;
    return person === undefined ? "-" : (lastSent.find((sent) => sent.trackId === person.trackId)?.joints[0]?.[0] ?? 0) < 0.5 ? "P" : "Q";
  };
  let lastSent: FakePerson[] = [];
  /** Runs `frames` through a two-slot table; answers who each slot held in every frame, as "PQ", "P-", …. */
  const held = (frames: FakePerson[][]): string[] => {
    const { table, step } = tableOf(2);
    return frames.map((persons) => {
      lastSent = persons;
      step(persons);
      return who(table, 0) + who(table, 1);
    });
  };
  /** The sender's list for a frame: the two people, in an order that flips every frame. */
  const listed = (index: number, p: FakePerson | undefined, q: FakePerson | undefined): FakePerson[] => {
    const list = [p, q].filter((person): person is FakePerson => person !== undefined);
    return index % 2 === 0 ? list : list.reverse();
  };

  it("one person under a fresh id for a frame and back, the list's order flipping: each slot stays on its person", () => {
    // Q is 29, then a fresh id (30, 31, …) every other frame, 3 cm from where they stood.
    const frames = Array.from({ length: 60 }, (_, index) => listed(index, body(27, A_X, 0.9), body(index % 2 === 0 ? 29 : 30 + index, B_X + (index % 2) * 0.03, 0.6)));
    expect(new Set(held(frames))).toEqual(new Set(["PQ"]));
  });

  it("a fresh id EVERY frame, for both at once, while both walk: still two slots on two people", () => {
    // [34,35] [36,37] …: no id lives two frames. Each walks 4 cm a frame (1.3 m/s at 32 Hz).
    const frames = [
      ...Array.from({ length: 6 }, () => [body(27, A_X), body(29, B_X)]),
      ...Array.from({ length: 30 }, (_, index) => listed(index, body(34 + index * 2, A_X - index * 0.04), body(35 + index * 2, B_X + index * 0.04))),
    ];
    expect(new Set(held(frames))).toEqual(new Set(["PQ"]));
  });

  it("Q drops out for three frames and is back under a fresh id: the slot waits, then takes them as the same body", () => {
    const frames = [
      ...Array.from({ length: 6 }, (_, index) => listed(index, body(27, A_X), body(29, B_X))),
      ...Array.from({ length: 3 }, () => [body(27, A_X)]),
      ...Array.from({ length: 6 }, (_, index) => listed(index, body(27, A_X), body(40 + index, B_X + 0.1))),
    ];
    expect(held(frames)).toEqual([...Array<string>(6).fill("PQ"), "P-", "P-", "P-", ...Array<string>(6).fill("PQ")]);
  });

  it("Q is gone eight frames and comes back somewhere else under a fresh id every frame: their slot takes them on their first frame", () => {
    // Counted by id (T1949b) nobody here is ever seen in four frames, and slot 1 stayed empty
    // for as long as the ids flickered: on the take, one dancer's slot was empty for seconds.
    // Counted by the body it took them on their fourth frame; by elimination (2026-12-05: P
    // keeps their id, so the one left over is Q) on their first.
    const frames = [
      ...Array.from({ length: 6 }, (_, index) => listed(index, body(27, A_X), body(29, B_X))),
      ...Array.from({ length: 8 }, () => [body(27, A_X)]),
      ...Array.from({ length: 10 }, (_, index) => listed(index, body(27, A_X), body(50 + index, B_X + 1 + index * 0.02))),
    ];
    expect(held(frames)).toEqual([...Array<string>(6).fill("PQ"), ...Array<string>(8).fill("P-"), ...Array<string>(10).fill("PQ")]);
  });

  it("a NEWCOMER under a fresh id every frame enters a slot nobody has held on their fourth frame, counted by the body", () => {
    // The slot is waiting for nobody, so elimination does not speak: probation, by the BODY
    // (counted by id, nobody here is ever seen in four frames and the slot would stay empty).
    const frames = [
      ...Array.from({ length: 6 }, () => [body(27, A_X)]),
      ...Array.from({ length: 10 }, (_, index) => listed(index, body(27, A_X), body(50 + index, B_X + index * 0.02))),
    ];
    expect(held(frames)).toEqual([...Array<string>(6 + PROBATION_FRAMES - 1).fill("P-"), ...Array<string>(10 - (PROBATION_FRAMES - 1)).fill("PQ")]);
  });

  it("the legitimate case: detections that never stand in one place twice are still kept out", () => {
    // One to three frames each, a metre apart from one another (T1949b's fragments): no body
    // there has been seen in four frames, whatever the ids.
    const frames = [
      ...Array.from({ length: 6 }, () => [body(27, A_X)]),
      ...Array.from({ length: 12 }, (_, index) => [body(27, A_X), body(60 + index, B_X + index * 1.2)]),
    ];
    expect(new Set(held(frames))).toEqual(new Set(["P-"]));
  });
});

/**
 * BY ELIMINATION (rule 3b). The owner, live with two people on two Body Mesh In nodes
 * (2026-12-05): "as long as one keeps the ID we can assume that the other one is ID two ... in
 * case we do lose tracking and we get a new ID, but we still know the old one, we assume the
 * leftover one is the old one." What a node draws is who its slot holds, so each test reads
 * that frame by frame, beside the three things the rule must not do: hand a slot a second
 * detection of the other slot's person, move a slot to the other slot's person, or guess when
 * there are more people than slots.
 */
describe("by elimination: while one slot shows its person, the one left over is the other slot's (T2028b)", () => {
  it("B under a fresh id every few frames, anywhere, while A keeps theirs: slot 1 shows B in every frame", () => {
    const { step, renamed } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    const cuts: boolean[] = [];
    for (let index = 0; index < 60; index += 1) {
      // A new id every third frame, and with it the sender's estimate lands 70 cm off (beyond
      // the 40 cm reach rule 3 follows): until 2026-12-05 the slot held, then waited out probation.
      const turn = Math.floor(index / 3);
      const id = 30 + turn;
      expect(step([body(1, A_X), body(id, B_X + (turn % 2) * 0.7)])).toEqual([1, id]);
      if (index % 3 === 0 && index > 0) cuts.push(!(renamed()[1] as boolean));
    }
    // 70 cm in one frame is not one motion: each such take is a cut for the slot's reader.
    expect(new Set(cuts)).toEqual(new Set([true]));
  });

  it("B back within the dropout, farther than rule 3 reaches but no farther than a person moves in that time: one motion", () => {
    // A 16 Hz stream: the dropout window (four frame numbers) is 250 ms, in which a person moves 75 cm.
    const SLOW = 62.5;
    const table = createBodySlotTable(2);
    let index = 0;
    const step = (persons: FakePerson[]): Array<number | null> => {
      const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
      table.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), index * SLOW, () => SLOW);
      index += 1;
      return [0, 1].map((slot) => table.pick(slot).person?.trackId ?? null);
    };
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    repeat(3, () => expect(step([body(1, A_X)])).toEqual([1, null]));
    // Back 70 cm off after four periods: the same body, one motion (its reader glides).
    expect(step([body(1, A_X), body(8, B_X + 0.7)])).toEqual([1, 8]);
    expect(table.pick(1).renamed).toBe(true);
    // 70 cm again, in ONE period (18.75 cm at 3 m/s, so the 40 cm floor): theirs still, as a cut.
    expect(step([body(1, A_X), body(9, B_X + 1.4)])).toEqual([1, 9]);
    expect(table.pick(1).renamed).toBe(false);
  });

  it("both ids change in one frame: each slot keeps its own person, the nearer", () => {
    const { step, renamed } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    // Listed B first, each 20 cm from where they stood: slot 0 must not take the first listed.
    expect(step([body(12, B_X - 0.2), body(11, A_X + 0.2)])).toEqual([11, 12]);
    expect(renamed()).toEqual([true, true]);
  });

  it("three slots, two of them lose their ids in one frame beyond reach: paired nearest first, the third untouched", () => {
    const { step } = tableOf(3);
    repeat(6, () => step([body(1, 0), body(2, 3), body(3, 6)]));
    // B and C each land 60 cm off, listed C first. Nearest: 22 is B's (60 cm against 2.4 m).
    expect(step([body(23, 5.4), body(1, 0), body(22, 3.6)])).toEqual([1, 22, 23]);
  });

  it("a duplicate of A under a fresh id while B is missing: slot 1 does NOT take it, and takes B when B is back", () => {
    const { step } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    // HMR Studio sends A's body a second time, 5 cm off (it has for 23 and for 40 frames): it
    // is the one detection left over, and it is not another person.
    repeat(3, () => expect(step([body(1, A_X), body(9, A_X + 0.05)])).toEqual([1, null]));
    // B back beside the duplicate: two left over in the list, ONE of them a person.
    expect(step([body(9, A_X + 0.05), body(1, A_X), body(5, B_X + 0.6)])).toEqual([1, 5]);
  });

  it("a slot never moves to the other slot's person: A undetected, B under a fresh id beyond reach", () => {
    const { step } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X)]));
    // One detection, 60 cm from where B stood and 2.6 m from A: no slot shows anybody, so
    // nothing says whose it is. Both wait (rule 3 would take it within 40 cm).
    expect(step([body(7, B_X + 0.6)])).toEqual([null, null]);
  });

  it("three people, two slots: elimination does not speak, and the rules are as they were", () => {
    const { step } = tableOf(2);
    repeat(6, () => step([body(1, A_X), body(2, B_X), body(3, 4)]));
    // B is gone and TWO people are left over for one slot (C, and a stranger at 7 m): the slot
    // waits out its window, and then takes the first ESTABLISHED one in the list, which is C.
    repeat(GAP_PERIODS, () => expect(step([body(1, A_X), body(3, 4), body(4, 7)])).toEqual([1, null]));
    expect(step([body(1, A_X), body(3, 4), body(4, 7)])).toEqual([1, 3]);
    // And B, back under a new id beyond reach while C stood by, is likewise not guessed at.
    const again = tableOf(2);
    repeat(6, () => again.step([body(1, A_X), body(2, B_X), body(3, 4)]));
    expect(again.step([body(1, A_X), body(3, 4), body(6, B_X + 0.6)])).toEqual([1, null]);
  });

  it("two people from the first frame fill both slots in it; a slot nobody has held still waits out a newcomer's probation", () => {
    const { step } = tableOf(2);
    expect(step([body(1, A_X), body(2, B_X)])).toEqual([1, 2]);
    const late = tableOf(2);
    expect(late.step([body(1, A_X)])).toEqual([1, null]);
    repeat(PROBATION_FRAMES - 1, () => expect(late.step([body(1, A_X), body(2, B_X)])).toEqual([1, null]));
    expect(late.step([body(1, A_X), body(2, B_X)])).toEqual([1, 2]);
  });
});

/**
 * Where a body is. A hand swings farther than 40 cm in a frame, and a fresh id starts HMR
 * Studio's own smoothing again, so "every joint and vertex within 40 cm" lost one body in six at
 * a change of id on the two-person take (41 of 274), while the torso lost 7 and the other person's
 * torso was never nearer than 86 cm.
 */
describe("the same body is told by its torso when the model names its joints (T2028b)", () => {
  const LEFT_WRIST = MHR70_JOINT_NAMES.indexOf("left_wrist");
  /** An MHR70 body standing at `dx`, its left arm (wrist joint and one vertex) raised `arm` metres. */
  const mhr = (trackId: number, dx: number, arm = 0): FakePerson => ({
    trackId,
    joints: MHR70_JOINT_NAMES.map((_, joint) => [dx + (joint % 5) * 0.1, 1 + (joint === LEFT_WRIST ? arm : 0), 0] as const),
    vertices: [[dx, 0, 0], [dx + 0.5, 1 + arm, 0], [dx, 1.75, 0]],
  });
  const stepped = (family: string): { step(persons: FakePerson[]): Array<number | null>; renamed(): boolean[] } => {
    const made = tableOf(1);
    made.table.model(family);
    return made;
  };

  it("an arm flung 60 cm in the frame the id changes is still that body: followed, one motion", () => {
    const { step, renamed } = stepped("instanthmr");
    repeat(5, () => step([mhr(1, 0)]));
    expect(step([mhr(2, 0.05, 0.6)])).toEqual([2]);
    expect(renamed()).toEqual([true]);
    // And another body is still another body: half a metre away at the torso, held.
    expect(step([mhr(3, 0.55)])).toEqual([null]);
  });

  it("a model whose joints have no names is measured at every point, as it always was", () => {
    const { step } = stepped("test");
    repeat(5, () => step([mhr(1, 0)]));
    expect(step([mhr(2, 0.05, 0.6)])).toEqual([null]);
  });
});
