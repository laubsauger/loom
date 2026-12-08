import { afterEach, describe, expect, it } from "vitest";

import { BODY_HEADER_WORDS, bodyAdjacency } from "../points/body-stream.ts";
import { DEFAULT_SMOOTHING } from "./body-smoothing.ts";
import { HMR_PEOPLE_ANSWER_MS, HMR_RETRY_MS, createHmrBodySession, createHmrStreamPool, createHmrStudioClient, type HmrStudioClient } from "./hmr-studio.ts";
import { encodeFakeMeshFrame, startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "./hmr-studio.fixture.ts";
import { MHR70_JOINT_NAMES, formatHmrJointTable, parseHmrMeshFrame, HmrProtocolError } from "./hmr-studio-protocol.ts";
import { BODY_CHANNEL_NAMES } from "./hmr-studio.ts";
import { BODY_MESH_CHANNELS } from "../nodes/definitions/body-mesh-in.ts";

/**
 * T1891b — the HMR Studio client through a real socket: a fake bridge (`hmr-studio.fixture.ts`)
 * speaking the protocol HMR Studio speaks, the real client dialling it. What is asserted is
 * what the GPU will be handed (the fed bytes, word for word) and what a network reads (the
 * channels), because those are the two things a consumer sees.
 */

const QUAD_FACES = [0, 1, 2, 0, 2, 3];
const quad = (lift = 0): FakePerson["vertices"] => [[0, lift, 0], [1, lift, 0], [1, 1 + lift, 0], [0, 1 + lift, 0]];
const JOINTS: FakePerson["joints"] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];

let fake: FakeHmrStudio | undefined;
let client: HmrStudioClient | undefined;
afterEach(async () => {
  client?.close();
  client = undefined;
  await fake?.close();
  fake = undefined;
});

async function until(predicate: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A fake bridge and a client on it, with a clock the test sets. */
async function connected(clock: { t: number }): Promise<{ fake: FakeHmrStudio; client: HmrStudioClient }> {
  fake = await startFakeHmrStudio({ faces: QUAD_FACES });
  client = createHmrStudioClient({ url: fake.url, now: () => clock.t });
  const opened = fake;
  await until(() => opened.pulls() === 1, "the first pull (after ready)");
  return { fake: opened, client };
}

/** Sends one frame and waits until the client has packed it (or recorded the person lost). */
async function deliver(on: { fake: FakeHmrStudio; client: HmrStudioClient }, persons: FakePerson[]): Promise<void> {
  await deliverWith(on, persons, {});
}

/** `deliver`, with fields for the frame's header (HMR Studio's `frameId`, `ts`). */
async function deliverWith(on: { fake: FakeHmrStudio; client: HmrStudioClient }, persons: FakePerson[], header: Record<string, unknown>): Promise<void> {
  const before = on.fake.pulls();
  await on.fake.send(persons, undefined, header);
  // The client pulls again only after it has handled the frame: one request outstanding.
  await until(() => on.fake.pulls() === before + 1, "the pull after a frame");
}

const header = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (index: number) => view.getUint32(index * 4, true);
  const float = (index: number) => view.getFloat32(index * 4, true);
  return { seq: word(0), motion: word(1), generation: word(2), interval: float(3), anchor: [float(4), float(5), float(6)], vertices: word(7), joints: word(8) };
};

/** The positions: the first half of what follows the header (T1996b: each point's velocity is the second). */
const payload = (bytes: Uint8Array): number[] => {
  const start = bytes.byteOffset + BODY_HEADER_WORDS * 4;
  return Array.from(new Float32Array(bytes.buffer.slice(start, start + (bytes.byteLength - BODY_HEADER_WORDS * 4) / 2)));
};
/** The velocities (m/s), in the positions' order. */
const velocities = (bytes: Uint8Array): number[] => {
  const start = bytes.byteOffset + BODY_HEADER_WORDS * 4 + (bytes.byteLength - BODY_HEADER_WORDS * 4) / 2;
  return Array.from(new Float32Array(bytes.buffer.slice(start, bytes.byteOffset + bytes.byteLength)));
};

describe("HMR Studio client (T1891b)", () => {
  it("asks for the model, pulls one frame at a time, and packs the chosen person exactly as sent", async () => {
    const on = await connected({ t: 0 });
    await deliver(on, [{ trackId: 7, score: 0.5, joints: JOINTS, vertices: quad() }]);

    const session = on.client.session;
    expect(session.topology()).toEqual({ vertices: 4, triangles: 2, joints: "0:joint0 1:joint1 2:joint2", jointCount: 3 });
    const sample = session.newest();
    expect(sample?.frameId).toBe(1);
    // Joints first, then vertices: the wire's order, the GPU's slots.
    expect(payload(sample!.bytes)).toEqual([...JOINTS.flat(), ...quad().flat()]);
    // The first sample is a discontinuity and the first reference at once: generation 1, not 2.
    expect(header(sample!.bytes)).toEqual({ seq: 1, motion: 1, generation: 1, interval: 0, anchor: [0.5, 0.5, 0], vertices: 4, joints: 3 });
    // The reference is that sample, numbered by capture.
    expect(session.reference()?.frameId).toBe(1);
    expect(payload(session.reference()!.bytes)).toEqual(payload(sample!.bytes));
    expect(Array.from(new Uint32Array(session.indices()!.bytes.slice().buffer))).toEqual(QUAD_FACES);
    expect(Array.from(new Uint32Array(session.adjacency()!.bytes.slice().buffer))).toEqual(Array.from(bodyAdjacency(new Uint32Array(QUAD_FACES), 4)));
    expect(session.channels()).toMatchObject({ connected: 1, persons: 1, tracked: 1, trackId: 7, score: 0.5, frames: 1, generation: 1 });
  });

  it("raises motion and generation on a new track and on a person found again far away or after a stall, generation alone on a capture", async () => {
    const clock = { t: 0 };
    const on = await connected(clock);
    const person = (trackId: number, lift = 0): FakePerson => ({ trackId, joints: JOINTS, vertices: quad(lift) });
    let frameId = 0;
    const next = (persons: FakePerson[]) => deliverWith(on, persons, { frameId: (frameId += 1) });
    await next([person(1)]);
    await next([person(1, 0.5)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 2, motion: 1, generation: 1 });

    // Track 2 in track 1's stead, a metre away: shown once track 1 has been gone longer than four
    // frame numbers (T1949b), on frame 7.
    for (let index = 0; index < 4; index += 1) await next([person(2, 1.5)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 2, motion: 1, generation: 1 });
    await next([person(2, 1.5)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 3, motion: 2, generation: 2 });

    // Nobody: the sample is HELD (same bytes, same id) and the channel says stale.
    await next([]);
    expect(on.client.session.newest()?.frameId).toBe(3);
    expect(on.client.session.channels()).toMatchObject({ tracked: 0, persons: 0, trackId: 2 });
    // Found again a metre and a half from where they were: not one motion (T1942b).
    await next([person(2)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 4, motion: 3, generation: 3 });

    // A depth-empty is a stall: held, and found again is a discontinuity, even where they were.
    await on.fake.sendEmpty();
    await until(() => on.client.session.channels().tracked === 0, "the stall");
    await next([person(2)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 5, motion: 4, generation: 4 });

    on.client.session.capture();
    await next([person(2, 0.25)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 6, motion: 4, generation: 5 });
    expect(on.client.session.reference()?.frameId).toBe(2);
    expect(payload(on.client.session.reference()!.bytes)).toEqual([...JOINTS.flat(), ...quad(0.25).flat()]);
  });

  it("glides across a short dropout of the same track: motion and generation stay, tracked reads 0 while they are missing (T1942b)", async () => {
    const clock = { t: 0 };
    const on = await connected(clock);
    on.client.session.configure({ interpolate: true, delayMs: 62.5 });
    // Track 21 rising 1/32 m a frame, 32 frames a second, HMR Studio's frame numbers with it.
    const at = (frame: number, persons: FakePerson[]) => {
      clock.t = frame * 31.25;
      return deliverWith(on, persons, { frameId: 100 + frame });
    };
    const rising = (frame: number): FakePerson => ({ trackId: 21, joints: JOINTS, vertices: quad(frame / 32) });
    for (const frame of [0, 1, 2, 3]) await at(frame, [rising(frame)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 4, motion: 1, generation: 1 });
    // Frames 4 and 5 come without them: held, and stale.
    await at(4, []);
    await at(5, []);
    expect(on.client.session.channels()).toMatchObject({ tracked: 0, persons: 0, trackId: 21, generation: 1 });
    // Back at frame 6, three frame numbers on and 9.4 cm from the held pose: one motion. The
    // playout held at its arrival (shown 125, past frame 3's 93.75 by more than half a period),
    // so the pose held on screen is kept first as a bridge (seq 5, T1995b), then the return (6).
    await at(6, [rising(6)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 6, motion: 1, generation: 1 });
    expect(on.client.session.channels()).toMatchObject({ tracked: 1, generation: 1 });
    // The glide starts from the pose held on screen: presented at 203.125 the body is at
    // 140.625, a quarter of the way from the bridge (125) to the return (187.5), due a delay
    // after it arrived.
    const shown = on.client.session.present(203.125)!;
    expect([shown.from.seq, shown.to.seq, shown.weight, shown.mode]).toEqual([5, 6, 0.25, 1]);
    expect([shown.from.stamp, shown.to.stamp]).toEqual([125, 187.5]);
    // The bridge is what the screen held: frames 2 and 3 extrapolated half a period (lift 3.5/32).
    expect(payload(shown.from.bytes).slice(9)).toEqual(quad(3.5 / 32).flat());
    expect(on.client.session.channels().generation).toBe(1);
  });

  it("still raises at a stall, a reconnect, a change of person, a frame number that went back, more frames lost than the return window or farther than 3 m/s could move (T1942b, T1995b)", () => {
    const frameOf = (persons: FakePerson[], frameId?: number) => {
      const bytes = encodeFakeMeshFrame(persons, frameId === undefined ? {} : { frameId });
      return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    };
    const shiftedQuad = (dx: number): FakePerson["vertices"] => quad().map(([x, y, z]) => [x + dx, y, z] as const);
    const shiftedJoints = (dx: number): FakePerson["joints"] => JOINTS.map(([x, y, z]) => [x + dx, y, z] as const);
    const body = (trackId: number, dx = 0): FakePerson => ({ trackId, joints: shiftedJoints(dx), vertices: shiftedQuad(dx) });
    /** Track 21 on frames 100..103, then `lost` frames without them, then `back` (or nothing): the motion counter after. */
    const motionAfter = (back: FakePerson | undefined, options: { lost?: number; between?: (session: ReturnType<typeof createHmrBodySession>) => void; frameId?: number; numbered?: boolean } = {}) => {
      const numbered = options.numbered ?? true;
      const session = createHmrBodySession({ now: () => 0 });
      session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
      let frame = 100;
      const step = (persons: FakePerson[], frameId = frame) => {
        session.frame(frameOf(persons, numbered ? frameId : undefined), (frame - 100) * 31.25);
        frame += 1;
      };
      for (let index = 0; index < 4; index += 1) step([body(21)]);
      for (let index = 0; index < (options.lost ?? 1); index += 1) step([]);
      options.between?.(session);
      if (back !== undefined) step([back], options.frameId);
      return header(session.newest()!.bytes).motion;
    };
    // The legitimate cases the rule must not swallow: back after one and after three frames, and
    // 37.5 cm away (under 40) — one motion. Without frame numbers, the arrival clock bounds it.
    expect(motionAfter(body(21))).toBe(1);
    expect(motionAfter(body(21), { lost: 3 })).toBe(1);
    expect(motionAfter(body(21, 0.375))).toBe(1);
    expect(motionAfter(body(21), { lost: 3, numbered: false })).toBe(1);
    // T1949b: another id at the held pose is the same body under a new id, one motion too (a new
    // person is covered by the Person By Index tests below).
    expect(motionAfter(body(22))).toBe(1);
    // T1995b: the same id back after seven frames lost (eight frame numbers, 250 ms at 32 Hz:
    // 75 cm at 3 m/s), as on the 20 s replay take at 13.2 s, 44.7 cm from the held pose: one
    // motion; and after nine lost (the window's edge), by frame numbers or by the arrivals.
    expect(motionAfter(body(21, 0.447), { lost: 7 })).toBe(1);
    expect(motionAfter(body(21, 0.7), { lost: 7 })).toBe(1);
    expect(motionAfter(body(21), { lost: 9 })).toBe(1);
    expect(motionAfter(body(21), { lost: 9, numbered: false })).toBe(1);
    // And what is still a cut.
    expect(motionAfter(body(21), { lost: 10 })).toBe(2); // ten frames lost: eleven frame numbers on
    expect(motionAfter(body(21), { lost: 10, numbered: false })).toBe(2); // eleven periods on, by the arrivals
    expect(motionAfter(body(21, 0.7))).toBe(2); // 70 cm from the held pose after one frame lost (40 cm allowed)
    expect(motionAfter(body(21, 0.8), { lost: 7 })).toBe(2); // 80 cm after seven lost (75 cm allowed)
    expect(motionAfter(body(21), { lost: 0, frameId: 2 })).toBe(2); // the replay looped: the frame number went back
    expect(motionAfter(body(21), { between: (session) => session.empty() })).toBe(2); // a stall
    const reconnect = (session: ReturnType<typeof createHmrBodySession>): void => {
      session.connected(false);
      session.connected(true);
    };
    expect(motionAfter(body(21), { between: reconnect })).toBe(2); // a reconnect
    expect(motionAfter(body(21), { between: (session) => session.select({ by: "track", trackId: 21 }) })).toBe(2); // another choice of person
  });

  it("treats a frame number that goes back as a cut (T1922b): HMR Studio's replay looped", () => {
    const session = createHmrBodySession({ now: () => 0 });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    const frame = (frameId: number) => {
      const bytes = encodeFakeMeshFrame([{ trackId: 1, joints: JOINTS, vertices: quad() }], { frameId, ts: frameId / 30 });
      return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    };
    session.frame(frame(40), 0);
    session.frame(frame(41), 33);
    session.frame(frame(43), 66);
    expect(header(session.newest()!.bytes)).toMatchObject({ motion: 1, generation: 1 });
    session.frame(frame(2), 100);
    expect(header(session.newest()!.bytes)).toMatchObject({ motion: 2, generation: 2 });
  });

  it("with Smoothing, smooths each sample on its stamp and carries its velocity, and never across a cut (T1996b)", () => {
    const session = createHmrBodySession({ now: () => 0, playout: { interpolate: true, delayMs: 0, smoothing: DEFAULT_SMOOTHING } });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    const frame = (frameId: number, lift: number) => {
      const bytes = encodeFakeMeshFrame([{ trackId: 1, joints: JOINTS, vertices: quad(lift) }], { frameId, ts: frameId / 32 });
      return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    };
    const lift = (): number => payload(session.newest()!.bytes)[9 + 1]!;
    const rise = (): number => velocities(session.newest()!.bytes)[9 + 1]!;
    // Standing at lift 0, then 4 mm of jitter up and down: the newest sample is shown under half of it.
    for (let index = 0; index < 8; index += 1) session.frame(frame(40 + index, index < 4 ? 0 : (index % 2) * 0.004), index * 31.25);
    expect(Math.abs(lift())).toBeLessThan(0.002);
    expect(Math.abs(rise())).toBeLessThan(0.02);
    // The replay loops 3 m higher: a cut. The new motion shows where it is, at rest, not glided
    // or smoothed from the old one.
    session.frame(frame(2, 3), 8 * 31.25);
    expect(header(session.newest()!.bytes)).toMatchObject({ motion: 2 });
    expect(lift()).toBe(3);
    expect(rise()).toBe(0);
    // And a fast move after it is followed closely: rising 2 m/s for half a second.
    for (let index = 1; index <= 16; index += 1) session.frame(frame(2 + index, 3 + index / 16), (8 + index) * 31.25);
    expect(4 - lift()).toBeLessThan(0.02);
    expect(rise()).toBeCloseTo(2, 1);
  });

  it("chooses the person by index or by track id, and a change of choice snaps", async () => {
    const on = await connected({ t: 0 });
    const a: FakePerson = { trackId: 3, joints: JOINTS, vertices: quad(0) };
    const b: FakePerson = { trackId: 9, joints: JOINTS, vertices: quad(2) };
    await deliver(on, [a, b]);
    expect(payload(on.client.session.newest()!.bytes).slice(9)).toEqual(quad(0).flat());
    on.client.session.select({ by: "track", trackId: 9 });
    await deliver(on, [a, b]);
    expect(payload(on.client.session.newest()!.bytes).slice(9)).toEqual(quad(2).flat());
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ motion: 2 });
    // Track 9 now first in the frame: still found by its id, no discontinuity.
    await deliver(on, [b, a]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 3, motion: 2 });
  });

  it("fits the source's period to the arrivals of the run (T1922b), and counts the age of the newest", async () => {
    const clock = { t: 0 };
    const on = await connected(clock);
    const person: FakePerson = { trackId: 1, joints: JOINTS, vertices: quad() };
    for (const t of [0, 30, 70, 100]) {
      clock.t = t;
      await deliver(on, [person]);
    }
    // Frames 0..3 at 0, 30, 70, 100 ms: the least-squares line through them rises 34 ms a frame.
    expect(header(on.client.session.newest()!.bytes).interval).toBe(Math.fround(0.034));
    expect(on.client.session.channels()).toMatchObject({ intervalMs: 34, delayMs: 68 });
    clock.t = 112;
    expect(on.client.session.channels().ageMs).toBe(12);
  });

  it("with no HMR Studio, says where it looked, and dials again until closed", async () => {
    // A port that was just free: bind and release one.
    fake = await startFakeHmrStudio({ faces: QUAD_FACES });
    const url = fake.url;
    await fake.close();
    fake = undefined;
    client = createHmrStudioClient({ url, now: () => 0 });
    const opened = client;
    await until(() => opened.state() === "closed", "the refusal");
    expect(opened.error()).toContain(url);
    expect(opened.session.newest()).toBeUndefined();
    expect(opened.session.channels()).toMatchObject({ connected: 0, tracked: 0, frames: 0 });
  });

  it("refuses a frame that does not add up, by name", () => {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setUint32(0, 400, true);
    expect(() => parseHmrMeshFrame(bytes.buffer)).toThrow(HmrProtocolError);
  });

  it("reports exactly the channels the node's Info port declares", () => {
    expect([...BODY_CHANNEL_NAMES].sort()).toEqual(Object.keys(BODY_MESH_CHANNELS).sort());
  });

  it("names MHR70's joints when the stream is InstantHMR's", () => {
    expect(MHR70_JOINT_NAMES).toHaveLength(70);
    expect(MHR70_JOINT_NAMES[9]).toBe("left_hip");
    expect(MHR70_JOINT_NAMES[69]).toBe("neck");
    expect(formatHmrJointTable(MHR70_JOINT_NAMES, 70).split(" ")[41]).toBe("41:right_wrist");
  });
});

/**
 * T1949b — Person By Index follows the track it shows. Every switch of person draws another body
 * and raises generation, and every look of the pom-pom show reseats on a rise: so the shown track
 * and generation must hold while that person is in view, and change once when they are gone.
 */
describe("Person By Index follows the track it shows (T1949b)", () => {
  /** Track `trackId` standing `dx` metres along x. */
  const standing = (trackId: number, dx: number, score = 0.5): FakePerson => ({
    trackId,
    score,
    joints: JOINTS.map(([x, y, z]) => [x + dx, y, z] as const),
    vertices: quad().map(([x, y, z]) => [x + dx, y, z] as const),
  });

  /** A session fed one frame per call, HMR Studio's frame numbers from 100, 32 a second. */
  const sessionOf = () => {
    const session = createHmrBodySession({ now: () => 0 });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    let index = 0;
    const step = (persons: FakePerson[]): void => {
      const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
      session.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), index * 31.25);
      index += 1;
    };
    /** What a network sees: the shown sample's number, motion and generation, the track and whether it is fresh. */
    const shown = () => {
      const sample = header(session.newest()!.bytes);
      const { trackId, tracked } = session.channels();
      return { seq: sample.seq, motion: sample.motion, generation: sample.generation, trackId, tracked };
    };
    return { step, shown, x: () => payload(session.newest()!.bytes)[9] };
  };

  it("keeps the track it shows while it stays in the frame, whatever the order: the body and generation never change", async () => {
    const clock = { t: 0 };
    const on = await connected(clock);
    // A second detection 2 m away trades first place with the shown person every frame, the
    // higher score first as HMR Studio orders them (the 95 s replay take at 75.8 s; the 20 s
    // take at 15.49 s, where track 25 scored 0.68 over the person's 0.59).
    for (let frame = 0; frame < 12; frame += 1) {
      clock.t = frame * 33;
      const person = standing(1119, 0, frame % 2 === 0 ? 0.8 : 0.7);
      const other = standing(1124, 2, frame % 2 === 0 ? 0.7 : 0.8);
      await deliverWith(on, frame % 2 === 0 ? [person, other] : [other, person], { frameId: 500 + frame });
      const sample = on.client.session.newest()!;
      expect(header(sample.bytes)).toMatchObject({ seq: frame + 1, motion: 1, generation: 1 });
      expect(payload(sample.bytes).slice(9)).toEqual(standing(1119, 0).vertices.flat());
      expect(on.client.session.channels()).toMatchObject({ tracked: 1, trackId: 1119, generation: 1 });
    }
  });

  it("switches once the shown track has been gone longer than the dropout bound: one switch, one rise", () => {
    const { step, shown } = sessionOf();
    const a = standing(1, 0);
    const b = standing(2, 2);
    for (let index = 0; index < 4; index += 1) step([a, b]);
    expect(shown()).toEqual({ seq: 4, motion: 1, generation: 1, trackId: 1, tracked: 1 });
    // Gone three frames with b first, then back second: held, then the same person, no rise (the
    // screen held at the return, so a bridge from the held pose takes seq 5: T1995b).
    for (let index = 0; index < 3; index += 1) step([b]);
    expect(shown()).toEqual({ seq: 4, motion: 1, generation: 1, trackId: 1, tracked: 0 });
    step([b, a]);
    expect(shown()).toEqual({ seq: 6, motion: 1, generation: 1, trackId: 1, tracked: 1 });
    // Gone for good: held for four frame numbers, then b, once.
    for (let index = 0; index < 4; index += 1) {
      step([b]);
      expect(shown()).toEqual({ seq: 6, motion: 1, generation: 1, trackId: 1, tracked: 0 });
    }
    step([b]);
    expect(shown()).toEqual({ seq: 7, motion: 2, generation: 2, trackId: 2, tracked: 1 });
    // a comes back first in the frame: b is the one shown now, and stays.
    for (let index = 0; index < 6; index += 1) step([a, b]);
    expect(shown()).toEqual({ seq: 13, motion: 2, generation: 2, trackId: 2, tracked: 1 });
  });

  it("takes a detection into a free slot only when it has been seen in four frames; the session's first frame counts as seen", () => {
    const { step, shown, x } = sessionOf();
    // The first frame: shown at once (they were in view before the session looked).
    step([standing(1, 0)]);
    expect(shown()).toEqual({ seq: 1, motion: 1, generation: 1, trackId: 1, tracked: 1 });
    // They leave for good; nobody is followed after four frame numbers.
    for (let index = 0; index < 5; index += 1) step([]);
    // A one-frame detection, then one that lives three frames (as long as any fragment on the
    // recorded takes lived): neither is shown, the held pose and generation stay.
    step([standing(7, 2)]);
    for (let index = 0; index < 5; index += 1) step([]);
    for (let index = 0; index < 3; index += 1) step([standing(8, 3)]);
    step([]);
    expect(shown()).toEqual({ seq: 1, motion: 1, generation: 1, trackId: 1, tracked: 0 });
    expect(x()).toBe(0);
    // Someone who stays is shown on their fourth frame, with one rise.
    for (let index = 0; index < 3; index += 1) step([standing(9, 4)]);
    expect(shown()).toMatchObject({ seq: 1, generation: 1 });
    step([standing(9, 4)]);
    expect(shown()).toEqual({ seq: 2, motion: 2, generation: 2, trackId: 9, tracked: 1 });
    expect(x()).toBe(4);
  });

  it("follows the same body under a new id as one motion while the shown id is missing; another body there is not it", () => {
    const { step, shown, x } = sessionOf();
    for (let index = 0; index < 4; index += 1) step([standing(1119, 0)]);
    // ByteTrack hands the body a new id for a frame, then the old one back (the 95 s take at
    // 75.9 s flipped 1119 and 1124 thirty times in a second, 2 to 8 cm apart): one motion, and
    // a sample every frame.
    step([standing(1124, 0.05)]);
    expect(shown()).toEqual({ seq: 5, motion: 1, generation: 1, trackId: 1124, tracked: 1 });
    step([standing(1119, 0.1)]);
    expect(shown()).toEqual({ seq: 6, motion: 1, generation: 1, trackId: 1119, tracked: 1 });
    // A new id 70 cm from the held pose while the shown one is missing is another body: held.
    step([standing(1130, 0.8)]);
    expect(shown()).toEqual({ seq: 6, motion: 1, generation: 1, trackId: 1119, tracked: 0 });
    expect(x()).toBeCloseTo(0.1, 6);
  });
});

/**
 * T2028b — one stream per address. Two Body Mesh In nodes on one HMR Studio used to be two
 * sockets, two pull loops and two encodes of every frame on the sender (N nodes × P people ×
 * 222,668 bytes a frame). What a consumer can count is on the sender's side: the sockets it
 * accepted and the pulls it answered.
 */
describe("one stream per address, shared by every node on it (T2028b)", () => {
  const a: FakePerson = { trackId: 3, joints: JOINTS, vertices: quad(0) };
  const b: FakePerson = { trackId: 9, joints: JOINTS.map(([x, y, z]) => [x + 2, y, z] as const), vertices: quad(2) };
  const opened: HmrStudioClient[] = [];
  let second: FakeHmrStudio | undefined;
  afterEach(async () => {
    for (const held of opened.splice(0)) held.close();
    await second?.close();
    second = undefined;
  });

  it("two nodes on one address are ONE socket and one pull a frame, and each is handed the frame", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES });
    const sender = fake;
    const pool = createHmrStreamPool({ now: () => 0 });
    const first = pool.open({ url: sender.url });
    const other = pool.open({ url: sender.url, selection: { by: "track", trackId: 9 } });
    opened.push(first, other);
    await until(() => sender.pulls() === 1, "the first pull (after ready)");
    for (let frame = 1; frame <= 3; frame += 1) {
      await sender.send([a, b]);
      await until(() => sender.pulls() === frame + 1, "the pull after a frame");
    }
    // The sender's side of it: one socket, one model request, one pull outstanding per frame.
    expect([sender.connections(), sender.modelRequests(), sender.pulls()]).toEqual([1, 1, 4]);
    expect([pool.streams(), first.stream === other.stream, first.stream.readers()]).toEqual([1, true, 2]);
    // And each node has its own person out of the one frame.
    expect(payload(first.session.newest()!.bytes).slice(9)).toEqual(quad(0).flat());
    expect(payload(other.session.newest()!.bytes).slice(9)).toEqual(quad(2).flat());
    expect(first.session.channels()).toMatchObject({ connected: 1, persons: 2, tracked: 1, trackId: 3, frames: 3 });
    expect(other.session.channels()).toMatchObject({ connected: 1, persons: 2, tracked: 1, trackId: 9, frames: 3 });
  });

  it("a node that joins a running stream is sized by the triangles the first one heard; the last to leave closes the socket", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES });
    const sender = fake;
    const pool = createHmrStreamPool({ now: () => 0 });
    const first = pool.open({ url: sender.url });
    opened.push(first);
    await until(() => sender.pulls() === 1, "the first pull (after ready)");
    await sender.send([a]);
    await until(() => sender.pulls() === 2, "the pull after a frame");
    const late = pool.open({ url: sender.url });
    opened.push(late);
    expect(late.session.channels()).toMatchObject({ connected: 1, frames: 0 });
    await sender.send([a]);
    await until(() => sender.pulls() === 3, "the pull after the second frame");
    // No second socket, no second `model`: the late node has the topology and the person.
    expect([sender.connections(), sender.modelRequests()]).toEqual([1, 1]);
    expect(late.session.topology()).toEqual(first.session.topology());
    expect(payload(late.session.newest()!.bytes).slice(9)).toEqual(quad(0).flat());
    // The first node leaves: the stream goes on for the other, on the same socket.
    first.close();
    expect(first.session.channels().connected).toBe(0);
    await sender.send([a]);
    await until(() => sender.pulls() === 4, "the pull after the third frame");
    expect([sender.connections(), sender.openSockets(), pool.streams()]).toEqual([1, 1, 1]);
    expect(late.session.channels()).toMatchObject({ connected: 1, frames: 2 });
    expect(first.session.channels().frames).toBe(2);
    // The last one leaves: the socket closes and the address is free to be dialled again.
    late.close();
    await until(() => sender.openSockets() === 0, "the socket closing");
    expect(pool.streams()).toBe(0);
    const again = pool.open({ url: sender.url });
    opened.push(again);
    await until(() => sender.connections() === 2, "a fresh dial");
  });

  it("two nodes on two addresses are still two sockets (the legitimate case sharing must not swallow)", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES });
    second = await startFakeHmrStudio({ faces: QUAD_FACES });
    const [one, two] = [fake, second];
    const pool = createHmrStreamPool({ now: () => 0 });
    const first = pool.open({ url: one.url });
    const other = pool.open({ url: two.url });
    opened.push(first, other);
    await until(() => one.pulls() === 1 && two.pulls() === 1, "both first pulls");
    await one.send([a]);
    await until(() => one.pulls() === 2, "the pull after a frame");
    expect([one.connections(), two.connections(), pool.streams(), first.stream === other.stream]).toEqual([1, 1, 2, false]);
    // A frame on one address reaches only the node on it.
    expect(first.session.channels().frames).toBe(1);
    expect(other.session.channels().frames).toBe(0);
  });
});

/**
 * T2028b — the count asked of the sender. HMR Studio sends at most `maxPersons` people, and a
 * node that reads slot 1 of a sender at 1 would wait for ever. The stream asks, once, for as
 * many as its slots: with the sender's WHOLE option set, because the sender replaces the set
 * (a bare `{maxPersons}` put the detector stride back to 1 and the smoothing back to default).
 * What is asserted is the sender's side: the requests it received and the options it ends with.
 */
describe("the stream asks the sender for as many people as its slots read (T2028b)", () => {
  const OWN = { maxPersons: 1, detectorStride: 3, smoothing: "none", betaScale: 0.5, shoulderWidth: 0.25 };
  const a: FakePerson = { trackId: 3, joints: JOINTS, vertices: quad(0) };
  const opened: HmrStudioClient[] = [];
  afterEach(() => {
    for (const held of opened.splice(0)) held.close();
  });
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  /** A sender and `indices.length` By Index nodes on it, past the first pull. */
  const nodes = async (sender: FakeHmrStudio, indices: readonly number[]): Promise<{ pool: ReturnType<typeof createHmrStreamPool>; held: HmrStudioClient[] }> => {
    const pool = createHmrStreamPool({ now: () => 0 });
    const held = indices.map((index) => pool.open({ url: sender.url, selection: { by: "index", index } }));
    opened.push(...held);
    await until(() => sender.pulls() === 1, "the first pull (after ready)");
    return { pool, held };
  };

  it("two nodes on a sender at one person: ONE request, the sender's own options with maxPersons 2, the stride still 3", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: OWN });
    const sender = fake;
    const { held } = await nodes(sender, [0, 1]);
    await until(() => sender.meshOptions()?.["maxPersons"] === 2, "the sender configured for two");
    for (let frame = 1; frame <= 3; frame += 1) {
      await sender.send([a]);
      await until(() => sender.pulls() === frame + 1, "the pull after a frame");
    }
    expect(sender.optionRequests()).toEqual([{ ...OWN, maxPersons: 2 }]);
    // What the sender ends with: every option it had, and two people. A patch would leave stride 1.
    expect(sender.meshOptions()).toEqual({ ...OWN, maxPersons: 2 });
    expect(held[0]!.stream.peopleProblem()).toBeUndefined();
    expect(sender.pulls()).toBe(4);
  });

  it("a third slot read later raises it again, from the set the sender answered with; a slot let go lowers nothing", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: OWN });
    const sender = fake;
    const { pool, held } = await nodes(sender, [0, 1]);
    await until(() => sender.meshOptions()?.["maxPersons"] === 2, "the sender configured for two");
    const third = pool.open({ url: sender.url, selection: { by: "index", index: 2 } });
    opened.push(third);
    await until(() => sender.meshOptions()?.["maxPersons"] === 3, "the sender configured for three");
    third.close();
    held[1]!.close();
    await sender.send([a]);
    await until(() => sender.pulls() === 2, "the pull after a frame");
    expect(sender.optionRequests()).toEqual([{ ...OWN, maxPersons: 2 }, { ...OWN, maxPersons: 3 }]);
  });

  it("a refusal is a named warning and NOT a failed pull: the sender still gets one pull a frame", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: OWN });
    const sender = fake;
    // Slot 4 is a fifth person: HMR Studio accepts four.
    const { held } = await nodes(sender, [0, 4]);
    const stream = held[0]!.stream;
    await until(() => stream.peopleProblem() !== undefined, "the refusal");
    expect(stream.peopleProblem()).toBe(`HMR Studio at ${sender.url} refused 5 people: maxPersons must be between 1 and 4. It is sending up to 1.`);
    // An error that answers a pull is asked again a second later. This one answered no pull.
    await pause(HMR_RETRY_MS + 200);
    expect(sender.pulls()).toBe(1);
    for (let frame = 1; frame <= 3; frame += 1) {
      await sender.send([a]);
      await until(() => sender.pulls() === frame + 1, "the pull after a frame");
    }
    await pause(50);
    // One pull a frame, the refused count not asked again, the sender's options untouched, the stream running.
    expect([sender.pulls(), sender.optionRequests().length, sender.meshOptions()]).toEqual([4, 1, OWN]);
    expect(held[0]!.session.channels()).toMatchObject({ connected: 1, tracked: 1, frames: 3 });
  });

  it("a sender that answers nothing (a rig replay) is named after two seconds, and the stream goes on", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: OWN, deaf: true });
    const sender = fake;
    const { held } = await nodes(sender, [0, 1]);
    const stream = held[0]!.stream;
    await pause(HMR_PEOPLE_ANSWER_MS - 400);
    expect(stream.peopleProblem()).toBeUndefined();
    await until(() => stream.peopleProblem() !== undefined, "the unanswered request");
    expect(stream.peopleProblem()).toBe(`HMR Studio at ${sender.url} did not answer a request for 2 people. Start it with \`--max-persons 2\`.`);
    await sender.send([a]);
    await until(() => sender.pulls() === 2, "the pull after a frame");
    expect([sender.optionRequests().length, held[0]!.session.channels().tracked]).toEqual([1, 1]);
  });

  it("a sender whose ready names no options is sent none (a bare count would reset its others) and is named at once", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES });
    const sender = fake;
    const { held } = await nodes(sender, [0, 1]);
    await sender.send([a]);
    await until(() => sender.pulls() === 2, "the pull after a frame");
    expect(sender.optionRequests()).toEqual([]);
    expect(held[0]!.stream.peopleProblem()).toBe(`HMR Studio at ${sender.url} did not answer a request for 2 people. Start it with \`--max-persons 2\`.`);
  });

  it("the legitimate cases: one node asks nothing; a sender already at two is asked nothing; an error that answers a pull still retries", async () => {
    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: OWN });
    const lone = fake;
    const one = await nodes(lone, [0]);
    await lone.send([a]);
    await until(() => lone.pulls() === 2, "the pull after a frame");
    expect([lone.optionRequests(), one.held[0]!.stream.peopleProblem()]).toEqual([[], undefined]);
    for (const held of opened.splice(0)) held.close();
    await lone.close();

    fake = await startFakeHmrStudio({ faces: QUAD_FACES, meshOptions: { ...OWN, maxPersons: 2 } });
    const sender = fake;
    const two = await nodes(sender, [0, 1]);
    await sender.send([a]);
    await until(() => sender.pulls() === 2, "the pull after a frame");
    expect([sender.optionRequests(), two.held[0]!.stream.peopleProblem()]).toEqual([[], undefined]);
    // An error in answer to the pull: no pull at once (it must not spin), one a second later.
    await sender.sendError("the model is loading");
    await pause(200);
    expect(sender.pulls()).toBe(2);
    await until(() => sender.pulls() === 3, "the retried pull", HMR_RETRY_MS + 1500);
  });
});

/**
 * T2034b — `present`: whether there is a person for a look to be drawn on. A stage with three
 * performers' looks and two people must not draw the third, and must not blink a look off each
 * time the tracker loses someone for a few frames: so it is 0 for an empty slot, falls only
 * after Absent After of frames WITHOUT the person, and rises with the picture, not before it.
 */
describe("the present channel: a person to draw, debounced by Absent After (T2034b)", () => {
  const PERIOD = 31.25;
  const person = (trackId: number, dx: number): FakePerson => ({ trackId, joints: JOINTS.map(([x, y, z]) => [x + dx, y, z] as const), vertices: quad().map(([x, y, z]) => [x + dx, y, z] as const) });
  const sessionOf = (absentAfterMs: number) => {
    const session = createHmrBodySession({ now: () => 0, playout: { interpolate: true, delayMs: 0, absentAfterMs } });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    let index = 0;
    /** One frame of the stream, a period after the last; `present` as the picture a delay (two periods) later reads it. */
    const step = (persons: FakePerson[]): number => {
      const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
      session.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), index * PERIOD);
      index += 1;
      return at((index - 1) * PERIOD);
    };
    const at = (ms: number): number => {
      session.present(ms);
      return session.channels().present;
    };
    return { session, step, at, clock: () => (index - 1) * PERIOD };
  };

  it("is 0 in a slot nobody has stood in, however long the stream runs", () => {
    const { step, session } = sessionOf(500);
    expect(session.channels().present).toBe(0);
    for (let index = 0; index < 40; index += 1) expect(step([])).toBe(0);
  });

  it("holds through a dropout shorter than Absent After, where tracked falls on the first missing frame", () => {
    const { step, session } = sessionOf(500);
    for (let index = 0; index < 4; index += 1) step([person(1, 0)]);
    expect(session.channels()).toMatchObject({ present: 1, tracked: 1 });
    // Three frames without them (a tracker's dropout), then back.
    for (let index = 0; index < 3; index += 1) {
      expect(step([])).toBe(1);
      expect(session.channels().tracked).toBe(0);
    }
    expect(step([person(1, 0)])).toBe(1);
  });

  it("falls on the first frame that comes more than Absent After past the person's last sample, and not on the one that comes exactly then", () => {
    const { step } = sessionOf(500);
    for (let index = 0; index < 4; index += 1) step([person(1, 0)]);
    // 500 ms is 16 periods: sixteen frames without them are not yet longer than Absent After.
    for (let index = 1; index <= 16; index += 1) expect([index, step([])]).toEqual([index, 1]);
    expect(step([])).toBe(0);
    expect(step([])).toBe(0);
  });

  it("a stream that stops lengthens no absence: nobody left", () => {
    const { step, at, session, clock } = sessionOf(500);
    for (let index = 0; index < 4; index += 1) step([person(1, 0)]);
    step([]);
    // HMR Studio has nothing new (depth-empty) for five seconds: the pose is held, and present with it.
    session.empty();
    expect(at(clock() + 5000)).toBe(1);
  });

  it("rises on the frame the picture shows whoever takes the slot, not while the pose of the one who left still stands", () => {
    const { step, at, clock } = sessionOf(500);
    for (let index = 0; index < 4; index += 1) step([person(1, 0)]);
    for (let index = 0; index < 20; index += 1) step([]);
    // A newcomer two metres away: taken into the free slot on their fourth frame, a new motion.
    for (let index = 0; index < 3; index += 1) expect(step([person(2, 2)])).toBe(0);
    // Their first sample has arrived and is due a delay (two periods) later: until then the
    // picture is still the old pose, and a look drawn now would be drawn on it.
    expect(step([person(2, 2)])).toBe(0);
    const arrived = clock();
    expect(at(arrived + PERIOD)).toBe(0);
    expect(at(arrived + 2 * PERIOD)).toBe(1);
  });

  it("is decided by the Absent After in force when it is read, so a take's frame is the same under a setting changed before or after it played", () => {
    const { step, session, at, clock } = sessionOf(5000);
    for (let index = 0; index < 4; index += 1) step([person(1, 0)]);
    for (let index = 0; index < 20; index += 1) expect(step([])).toBe(1);
    session.configure({ interpolate: true, delayMs: 0, absentAfterMs: 500 });
    expect(at(clock())).toBe(0);
  });
});

/**
 * T2060b — TWO 30 Hz CLOCKS THAT ARE NOT ONE CLOCK. A camera sends 30 poses a second; a 30 fps
 * project on a 59.94 Hz display renders 29.97 or 30 with one short frame; neither knows the
 * other. Shown as they land, a frame sees no new pose (the body stands still for a frame) or
 * two (it skips one), in a beat as slow as the clocks are close. The playout exists so that
 * does not happen: these walk a SYNTHETIC body (a quad rising at a metre a second, by the
 * source's own clock) through a jittering stream and read, off the bytes each rendered frame
 * mixes, how far the body moved from one frame to the next.
 */
describe("the pose from frame to frame, a 30 Hz stream against a 30 fps loop (T2060b)", () => {
  const SOURCE_MS = 1000 / 30;
  /** A 30 fps frame on a 59.94 Hz display: two refreshes. */
  const FRAME_MS = 2000 / 59.94;
  const SPEED = 1;

  /** One minute. `lateAt`: the arrivals of that source second come `lateMs` late (the sender stalled). */
  const walk = (interpolate: boolean, late?: { readonly at: number; readonly ms: number }) => {
    const session = createHmrBodySession({ now: () => 0, playout: { interpolate, delayMs: 0 } });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    // Arrivals as measured on a show machine: a period apart at the median, 41 to 50 ms at the
    // 95th percentile. Seeded, so every run walks the same stream.
    let state = 12345;
    const random = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const arrivals: Array<{ at: number; index: number }> = [];
    for (let index = 0; index < 1800; index += 1) {
      const jitter = 1 + random() * 4 + (random() < 0.08 ? random() * 14 : 0);
      const stalled = late !== undefined && index >= late.at && index < late.at + 3 ? late.ms : 0;
      arrivals.push({ at: index * SOURCE_MS + jitter + stalled, index });
    }
    arrivals.sort((a, b) => a.at - b.at);
    /** Metres the body moved between consecutive frames: `steps` from the second second on (the lock has settled), `every` from the first. */
    const every: number[] = [];
    const steps: number[] = [];
    let next = 0;
    let lift: number | undefined;
    for (let frame = 0; frame * FRAME_MS < 59_000; frame += 1) {
      const at = 200 + frame * FRAME_MS;
      for (; next < arrivals.length && (arrivals[next] as { at: number }).at <= at; next += 1) {
        const { index, at: arrivedAt } = arrivals[next] as { at: number; index: number };
        const person: FakePerson = { trackId: 5, joints: JOINTS, vertices: quad((index * SOURCE_MS * SPEED) / 1000) };
        const bytes = encodeFakeMeshFrame([person], { frameId: 100 + index });
        session.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), arrivedAt);
      }
      const shown = session.present(at);
      if (shown === undefined) continue;
      // The first vertex's height, mixed as the pose pass mixes the two slots.
      const from = payload(shown.from.bytes)[10] as number;
      const to = payload(shown.to.bytes)[10] as number;
      const now = from + (to - from) * shown.weight;
      if (lift !== undefined && at > 2000) steps.push(now - lift);
      if (lift !== undefined) every.push(now - lift);
      lift = now;
    }
    return { steps, every, counts: session.playoutCounts() };
  };
  const EXPECTED = (FRAME_MS * SPEED) / 1000;

  it("interpolated across the delay: every frame moves the body by one frame's worth, none stands still and none skips", () => {
    const { steps, counts } = walk(true);
    expect(steps.length).toBeGreaterThan(1700);
    // A frame's worth is 33.4 mm. A repeated pose is 0, a skipped one 66.7: neither, and not near.
    expect(Math.min(...steps)).toBeGreaterThan(EXPECTED * 0.8);
    expect(Math.max(...steps)).toBeLessThan(EXPECTED * 1.2);
    expect(counts).toEqual({ extrapolated: 0, stalled: 0, jumped: 0 });
  });

  it("shown as it lands (Interpolate off), the two clocks beat: frames with no new pose and frames with two, and they are counted", () => {
    const { every, counts } = walk(false);
    const still = every.filter((step) => Math.abs(step) < EXPECTED * 0.1).length;
    const doubled = every.filter((step) => step > EXPECTED * 1.8).length;
    expect(still).toBeGreaterThan(0);
    expect(doubled).toBeGreaterThan(0);
    // The counts are those frames: what the body did, read off the bytes, is what is reported.
    expect(counts).toEqual({ extrapolated: 0, stalled: still, jumped: doubled });
  });

  it("a stream that comes later than the delay covers is drawn ahead, then stands still, and both are counted", () => {
    // Three poses of the twentieth second arrive 120 ms late: the delay is 66.7.
    const { steps, counts } = walk(true, { at: 600, ms: 120 });
    expect(counts.extrapolated).toBeGreaterThan(0);
    expect(counts.stalled).toBeGreaterThan(0);
    expect(steps.filter((step) => Math.abs(step) < EXPECTED * 0.1).length).toBeGreaterThan(0);
  });
});
