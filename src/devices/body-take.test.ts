import { afterEach, describe, expect, it } from "vitest";

import {
  TAKE_CLOSED,
  TAKE_EMPTY,
  TAKE_FRAME,
  TAKE_OPEN,
  TAKE_STEP,
  TakeFormatError,
  bodyTakeRequests,
  createTakePlayer,
  createTakeRecorder,
  readTake,
  takeFacts,
  takeTimeAt,
  type BodyTake,
} from "./body-take.ts";
import { createHmrBodySession, createHmrStudioClient, type HmrStudioClient } from "./hmr-studio.ts";
import { encodeFakeMeshFrame, startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "./hmr-studio.fixture.ts";
import { parseHmrMeshFrame, type HmrReady } from "./hmr-studio-protocol.ts";

/**
 * T1922b — a take of HMR Studio's stream, recorded from the real client over a real socket (the
 * fake bridge), read back, and played through the body session the socket feeds live. What
 * matters to a consumer: every frame and person comes back as it was sent, at the time it
 * arrived; the int16 positions are within half a step and never clamped; playback chooses what
 * live chose at the same moments.
 */

type Vec3 = readonly [number, number, number];
const FACES = [0, 1, 2, 0, 2, 3];
const READY: HmrReady = { faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" };
const quad = (dx = 0, dy = 0): Vec3[] => [[dx, dy, 0], [1 + dx, dy, 0], [1 + dx, 1 + dy, 0], [dx, 1 + dy, 0]];
const JOINTS: Vec3[] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];

let fake: FakeHmrStudio | undefined;
let client: HmrStudioClient | undefined;
afterEach(async () => {
  client?.close();
  client = undefined;
  await fake?.close();
  fake = undefined;
});

async function until(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A frame as the socket would deliver it, without a socket. */
const frameOf = (persons: FakePerson[], picture?: Uint8Array, extra: Record<string, unknown> = {}) => {
  const bytes = encodeFakeMeshFrame(persons, extra, picture);
  return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
};

const posed = (take: BodyTake, index: number, person = 0): number[] => {
  const frame = take.frame(index);
  const entry = frame.persons[person]!;
  return Array.from(new Float32Array(frame.buffer, entry.posedOffset, (entry.joints + entry.vertices) * 3));
};

describe("a take of HMR Studio's stream (T1922b)", () => {
  it("keeps every event, person and picture with the time it arrived, as the client received them", async () => {
    const clock = { t: 1000 };
    fake = await startFakeHmrStudio({ faces: FACES });
    client = createHmrStudioClient({ url: fake.url, now: () => clock.t, preview: true });
    const recorder = createTakeRecorder({ startedAt: 1000, source: fake.url });
    client.listen((event) => recorder.add(event));
    const opened = fake;
    await opened.waitForPulls(1);
    const picture = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
    const first: FakePerson = { trackId: 7, score: 0.5, joints: JOINTS, vertices: quad(), bbox: [0.25, 0.125, 0.75, 0.875], joints2d: [[0.5, 0.25], [0.375, 0.5], [0.625, 0.5]] };
    const second: FakePerson = { joints: JOINTS, vertices: quad(2, 0) };
    clock.t = 1031.25;
    await opened.send([first, second], picture);
    await until(() => opened.pulls() === 2, "the pull after the first frame");
    clock.t = 1062.5;
    await opened.sendEmpty();
    await until(() => opened.pulls() === 3, "the pull after the empty answer");
    clock.t = 1093.75;
    await opened.send([{ ...first, vertices: quad(0, 0.5) }]);
    await until(() => opened.pulls() === 4, "the pull after the second frame");
    clock.t = 1100;
    client.close();
    client = undefined;
    // The pulls asked for the picture.
    expect(opened.picturePulls()).toBeGreaterThanOrEqual(3);

    const take = readTake(recorder.finish());
    expect(take.header).toMatchObject({ format: "loomtake", source: opened.url, family: "test", vertices: 4, joints: 3, triangles: 2, encoding: "int16", step: TAKE_STEP, frames: 2, pictures: true });
    expect(Array.from(take.ready.faces)).toEqual(FACES);
    // From the take's first frame: the socket's open, before it, is at 0.
    expect(take.events.map((event) => [event.kind, event.at, event.persons])).toEqual([
      [TAKE_OPEN, 0, 0],
      [TAKE_FRAME, 0, 2],
      [TAKE_EMPTY, 31.25, 0],
      [TAKE_FRAME, 62.5, 1],
    ]);
    // Positions on the int16 grid about the hips come back exactly; joints first, then vertices.
    expect(posed(take, 1, 0)).toEqual([...JOINTS.flat(), ...quad().flat()]);
    expect(posed(take, 1, 1)).toEqual([...JOINTS.flat(), ...quad(2, 0).flat()]);
    expect(posed(take, 3, 0)).toEqual([...JOINTS.flat(), ...quad(0, 0.5).flat()]);
    const [kept, other] = take.persons(1);
    expect(kept).toMatchObject({ trackId: 7, score: 0.5, bbox: [0.25, 0.125, 0.75, 0.875] });
    expect(Array.from(kept!.joints2d)).toEqual([0.5, 0.25, 0.375, 0.5, 0.625, 0.5]);
    expect(other!.trackId).toBeUndefined();
    expect(Array.from(take.picture(1)!)).toEqual(Array.from(picture));
    expect(take.picture(3)).toBeUndefined();
    expect(takeFacts(take)).toEqual({ vertices: 4, triangles: 2, joints: "0:joint0 1:joint1 2:joint2" });
  });

  it("writes int16 within half a step of every coordinate, and a body beyond two metres coarser, never clamped", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    const odd: Vec3[] = [[0.1234567, 1.7654321, -0.3333333], [1.1, 0.05, 0.9], [0.77, 1.31, -0.42], [0.2, 0.4, 0.6]];
    const far: Vec3[] = [[0, 0, 0], [5, 0, 0], [5, 1, 0], [0, 1, 0]];
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: odd }]) });
    recorder.add({ kind: "frame", at: 20, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: far }]) });
    const take = readTake(recorder.finish());
    const sent = [...JOINTS.flat(), ...odd.flat()].map(Math.fround);
    const back = posed(take, 0);
    sent.forEach((value, index) => expect(Math.abs(back[index]! - value)).toBeLessThanOrEqual(TAKE_STEP / 2 + 1e-7));
    // Five metres wide: the step doubles until it fits, and the corners come back where they were.
    const coarse = take.persons(1)[0]!.step;
    expect(coarse).toBeGreaterThan(TAKE_STEP);
    const corners = posed(take, 1).slice(9);
    [...far.flat()].forEach((value, index) => expect(Math.abs(corners[index]! - value)).toBeLessThanOrEqual(coarse / 2));
  });

  it("keeps the stream bit for bit in f32", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY, encoding: "f32" });
    const odd: Vec3[] = [[0.1234567, 1.7654321, -0.3333333], [1.1, 0.05, 0.9], [0.77, 1.31, -0.42], [0.2, 0.4, 0.6]];
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: odd }]) });
    expect(posed(readTake(recorder.finish()), 0)).toEqual([...JOINTS.flat(), ...odd.flat()].map(Math.fround));
  });

  it("keeps HMR Studio's frame number and its own clock with each frame, and hands them back to the session", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad() }], undefined, { frameId: 2690, ts: 89.543187 }) });
    recorder.add({ kind: "frame", at: 40, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad() }]) });
    const take = readTake(recorder.finish());
    expect([take.events[0]!.frameId, take.events[0]!.sourceTs]).toEqual([2690, 89.543187]);
    expect([take.frame(0).frameId, take.frame(0).sourceTs]).toEqual([2690, 89.543187]);
    // An older HMR Studio sends neither, and the take says so by leaving them out.
    expect([take.events[1]!.frameId, take.frame(1).sourceTs]).toEqual([undefined, undefined]);
  });

  it("refuses a file that is not a take, or one cut short, by name", () => {
    expect(() => readTake(new Uint8Array(40))).toThrow(TakeFormatError);
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad() }]) });
    const whole = recorder.finish();
    expect(() => readTake(whole.slice(0, whole.byteLength - 8))).toThrow(/cut short/);
  });

  it("refuses a change of topology mid-take rather than writing frames it cannot read back", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad() }]) });
    expect(() => recorder.add({ kind: "frame", at: 20, frame: frameOf([{ trackId: 1, joints: JOINTS.slice(0, 2), vertices: quad() }]) })).toThrow(/topology/);
  });

  it("puts the frame clock on the take: speed, offset, and laps of its duration", () => {
    expect(takeTimeAt(2, { speed: 0.5, offsetSeconds: 0.25, loop: false }, 1000)).toEqual({ lap: 0, ms: 1250 });
    expect(takeTimeAt(2.5, { speed: 1, offsetSeconds: 0, loop: true }, 1000)).toEqual({ lap: 2, ms: 500 });
    expect(takeTimeAt(0, { speed: 1, offsetSeconds: -0.25, loop: true }, 1000)).toEqual({ lap: -1, ms: 750 });
  });

  it("reads a node's Source, take and timing, and only for Source Take", () => {
    const requests = bodyTakeRequests({
      a: { id: "a", type: "bodyMeshIn", label: "body_a", parameters: { source: "take", take: "media/x.loomtake", takeSpeed: 2, takeLoop: false, person: "track", trackId: 4, delay: 0.05 } },
      b: { id: "b", type: "bodyMeshIn", parameters: { source: "live" } },
    });
    expect(requests).toEqual([
      {
        nodeId: "a",
        label: "body_a",
        file: "media/x.loomtake",
        selection: { by: "track", trackId: 4 },
        playout: { interpolate: true, delayMs: 50 },
        timing: { speed: 2, offsetSeconds: 0, loop: false },
      },
    ]);
  });
});

describe("a take played back (T1922b)", () => {
  const period = 31.25;
  /**
   * Some arrivals: a run of track 1 taken up to 5 ms late, then track 2 in its stead, 3 m away:
   * shown, a discontinuity, from frame 10, when track 1 has been gone longer than four periods (T1949b).
   */
  const arrivals = (): Array<{ at: number; persons: FakePerson[] }> => [
    ...Array.from({ length: 6 }, (_, index) => ({ at: index * period + (index % 2) * 5, persons: [{ trackId: 1, joints: JOINTS, vertices: quad(0, index / 2) }] })),
    ...Array.from({ length: 8 }, (_, offset) => ({ at: (offset + 6) * period, persons: [{ trackId: 2, joints: JOINTS, vertices: quad(3, (offset + 6) / 2) }] })),
  ];
  const recorded = (): { take: BodyTake } => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (const { at, persons } of arrivals()) recorder.add({ kind: "frame", at, frame: frameOf(persons) });
    return { take: readTake(recorder.finish()) };
  };

  it("chooses what the live session chose at the same moments", () => {
    const { take } = recorded();
    // Live: the same arrivals, each handed over when it came, frames presented between them.
    const clock = { t: 0 };
    const live = createHmrBodySession({ now: () => clock.t, playout: { interpolate: true, delayMs: 62.5 } });
    live.ready(READY);
    const pending = arrivals();
    const player = createTakePlayer(take, { playout: { interpolate: true, delayMs: 62.5 } });
    for (const at of [70, 100, 140.625, 180, 230, 260, 300]) {
      while (pending.length > 0 && pending[0]!.at <= at) {
        const { at: arrived, persons } = pending.shift()!;
        clock.t = arrived;
        live.frame(frameOf(persons), arrived);
      }
      clock.t = at;
      const original = live.present(at)!;
      player.seek(0, at);
      const replayed = player.session().present(at)!;
      expect([replayed.from.seq, replayed.to.seq, replayed.weight, replayed.mode]).toEqual([original.from.seq, original.to.seq, original.weight, original.mode]);
    }
  });

  it("raises generation at the recorded new track on the frame it shows, and keeps raising it across loops", () => {
    const { take } = recorded();
    const player = createTakePlayer(take, { playout: { interpolate: true, delayMs: 62.5 } });
    const generationAt = (lap: number, at: number): number => {
      player.seek(lap, at);
      player.session().present(at);
      return player.channels().generation;
    };
    const before = generationAt(0, 10 * period + 62.5 - 1);
    const after = generationAt(0, 10 * period + 62.5);
    expect(after).toBe(before + 1);
    // The next lap: a fresh session, and a generation that is higher than any of the last lap's.
    expect(generationAt(1, 10)).toBeGreaterThan(after);
  });

  it("gives a frame the same bytes however it was reached: forward, after a step back, on another lap", () => {
    const { take } = recorded();
    const player = createTakePlayer(take, { playout: { interpolate: true, delayMs: 62.5 } });
    const feeds = player.feeds(() => ({ speed: 1, offsetSeconds: 0, loop: true }));
    const at = (seconds: number) => {
      const frame = { absTimeSeconds: seconds };
      const selector = feeds.selector(frame)!;
      const slots = [feeds.slot0(frame), feeds.slot1(frame)];
      const view = new DataView(selector.bytes.buffer);
      const from = slots[view.getUint32(0, true)]!.bytes;
      const to = slots[view.getUint32(4, true)]!.bytes;
      return { from: Array.from(from.slice(0, 40)), to: Array.from(to.slice(0, 40)), weight: view.getFloat32(8, true), id: selector.frameId };
    };
    const forward = at(0.140625);
    at(0.25);
    const back = at(0.140625);
    expect(back.weight).toBe(forward.weight);
    expect(back.from.slice(4)).toEqual(forward.from.slice(4));
    expect(back.to.slice(4)).toEqual(forward.to.slice(4));
    // Frame ids never repeat: the restart counted on.
    expect(back.id).toBeGreaterThan(forward.id);
    const duration = take.header.durationMs / 1000;
    expect(at(duration + 0.140625).weight).toBe(forward.weight);
  });

  it("shows the camera picture of the sample the playout is nearer, so picture N and body N are one instant", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (let index = 0; index < 6; index += 1) {
      recorder.add({ kind: "frame", at: index * period, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad(0, index / 2) }], new Uint8Array([0xff, 0xd8, index, 0xff, 0xd9])) });
    }
    const take = readTake(recorder.finish());
    const player = createTakePlayer(take, { playout: { interpolate: true, delayMs: 62.5 } });
    const timing = { speed: 1, offsetSeconds: 0, loop: false };
    const pictureNumber = (seconds: number): number | undefined => {
      const index = player.pictureAt(seconds, timing);
      return index === undefined ? undefined : take.picture(index)![2];
    };
    // At 0.1328125 s the body is shown at 70.3125 ms, a quarter of the way from sample 2 to 3: picture 2.
    expect(pictureNumber(0.1328125)).toBe(2);
    // Three quarters of the way: picture 3.
    expect(pictureNumber(0.1484375)).toBe(3);
    // Before anything has arrived: none.
    expect(pictureNumber(-0.01)).toBeUndefined();
  });

  it("keeps generation across a two-frame dropout of the same track; a 70 cm jump, a new track and the loop raise it (T1942b)", () => {
    // 32 samples a second with HMR Studio's frame numbers: track 21 rising, missing from frames 6
    // and 7, back at 8; missing from 13 and 14, back at 15 70 cm along x; track 22, 2 m away,
    // from 18 on: shown from 22, when 21 has been gone longer than four frame numbers (T1949b).
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    const along = (dx: number, dy: number): FakePerson => ({ trackId: 21, joints: JOINTS.map(([x, y, z]) => [x + dx, y + dy, z] as const), vertices: quad(dx, dy) });
    for (let index = 0; index < 28; index += 1) {
      const persons: FakePerson[] =
        index === 6 || index === 7 || index === 13 || index === 14 ? []
        : index >= 18 ? [{ trackId: 22, joints: JOINTS, vertices: quad(-2, 0) }]
        : [along(index >= 15 ? 0.7 : 0, index / 32)];
      recorder.add({ kind: "frame", at: index * period, frame: frameOf(persons, undefined, { frameId: 500 + index }) });
    }
    const take = readTake(recorder.finish());
    expect(take.header.durationMs).toBe(27 * period);
    const player = createTakePlayer(take);
    const timing = { speed: 1, offsetSeconds: 0, loop: true };
    // Every 64th of a second over two laps: where the generation the frame reads changes.
    const changes: Array<[number, number]> = [];
    let last: number | undefined;
    for (let step = 0; step < 106; step += 1) {
      const ms = step * (period / 2);
      const generation = player.channelsFor({ absTimeSeconds: ms / 1000 }, timing).generation;
      if (generation !== last) changes.push([ms, generation]);
      last = generation;
    }
    const lap = 27 * period;
    const perLap = take.header.events + 1;
    // The default delay is two periods (62.5 ms): a sample is shown 62.5 ms after it arrived.
    // Nothing at the first dropout (frame 8 is shown from 312.5); the jump shown from 531.25,
    // track 22 from 750; the loop at 843.75, and the same again a lap higher.
    expect(changes).toEqual([
      [0, 1],
      [15 * period + 62.5, 2],
      [22 * period + 62.5, 3],
      [lap, 1 + perLap],
      [lap + 15 * period + 62.5, 2 + perLap],
      [lap + 22 * period + 62.5, 3 + perLap],
    ]);
    // Across the first gap the playout mixed the held sample and the return: shown at 203.125
    // (presented at 265.625), half way from frame 5's sample (156.25) to frame 8's (250).
    player.channelsFor({ absTimeSeconds: 0.265625 }, timing);
    const shown = player.session().present(265.625)!;
    expect([shown.from.stamp, shown.to.stamp, shown.weight]).toEqual([5 * period, 8 * period, 0.5]);
  });

  it("keeps one body and one generation through a second detection that scores first and through ids that flip (T1949b)", () => {
    // The two patterns recorded from HMR Studio's replay: a fragment of the person (track 25,
    // 46 cm off) scoring 0.68 over the person's 0.59 for three frames (the 20 s take at 15.49 s);
    // one body flipping between two ids every frame or two, then keeping the new one (the 95 s
    // take at 75.8 s and 93.7 s). 32 frames a second with HMR Studio's frame numbers.
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    const body = (trackId: number, dy: number, score = 0.6, dx = 0): FakePerson => ({ trackId, score, joints: JOINTS.map(([x, y, z]) => [x + dx, y + dy, z] as const), vertices: quad(dx, dy) });
    for (let index = 0; index < 30; index += 1) {
      const dy = index / 64;
      const persons: FakePerson[] =
        index >= 8 && index < 11 ? [body(25, dy, 0.68, 0.46), body(21, dy, 0.59)]
        : index >= 16 && index < 24 ? [body(index % 3 === 0 ? 21 : 22, dy)]
        : index >= 24 ? [body(22, dy)]
        : [body(21, dy)];
      recorder.add({ kind: "frame", at: index * period, frame: frameOf(persons, undefined, { frameId: 900 + index }) });
    }
    const take = readTake(recorder.finish());
    const player = createTakePlayer(take);
    const timing = { speed: 1, offsetSeconds: 0, loop: false };
    // Every 64th of a second to the last sample's showing (29 periods and the 62.5 ms delay).
    for (let step = 0; step < 64; step += 1) {
      const ms = step * (period / 2);
      const channels = player.channelsFor({ absTimeSeconds: ms / 1000 }, timing);
      expect(channels.generation, `generation at ${ms} ms`).toBe(1);
      expect(channels.tracked, `tracked at ${ms} ms`).toBe(1);
      // The body drawn is the person's: both samples the frame mixes stand at x = 0, not 0.46.
      const shown = player.session().present(ms)!;
      for (const sample of [shown.from, shown.to]) {
        expect(new DataView(sample.bytes.buffer, sample.bytes.byteOffset).getFloat32(64 + 9 * 4, true), `x at ${ms} ms`).toBe(0);
      }
    }
  });

  it("reads the frames and stalls in order, closing and opening the session as recorded", () => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    recorder.add({ kind: "open", at: 0 });
    recorder.add({ kind: "frame", at: 10, frame: frameOf([{ trackId: 1, joints: JOINTS, vertices: quad() }]) });
    recorder.add({ kind: "closed", at: 20 });
    const take = readTake(recorder.finish());
    expect(take.events.map((event) => [event.kind, event.at])).toEqual([[TAKE_OPEN, 0], [TAKE_FRAME, 0], [TAKE_CLOSED, 10]]);
    const player = createTakePlayer(take);
    player.seek(0, 5);
    expect(player.channels()).toMatchObject({ connected: 1, tracked: 1 });
    player.seek(0, 15);
    expect(player.channels()).toMatchObject({ connected: 0, tracked: 0 });
  });
});
