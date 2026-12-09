import { afterEach, describe, expect, it } from "vitest";

import {
  TAKE_CLOSED,
  TAKE_EMPTY,
  TAKE_FRAME,
  TAKE_OPEN,
  TAKE_STEP,
  TakeFormatError,
  bodyTakeRequests,
  createTakeDeck,
  createTakePlayer,
  createTakeRecorder,
  readTake,
  takeFacts,
  takeTimeAt,
  type BodyTake,
} from "./body-take.ts";
import { graphOf, node } from "../domain/components/test-support.ts";
import { NO_FLATTENING, parameterReadOptions } from "../domain/parameters/index.ts";
import { STORED_READ, resolveParameters } from "../domain/parameters/resolve.ts";
import { authoredGraph } from "../domain/types/graph.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { BODY_HEADER_BYTES } from "../points/body-stream.ts";
import { PLAYOUT_HOLD, createCadence, createDrivenPlayouts, drivenPlayout } from "./body-playout.ts";
import { DEFAULT_SMOOTHING } from "./body-smoothing.ts";
import { RETURN_SPEED_MPS, createHmrBodySession, createHmrStudioClient, type HmrStudioClient } from "./hmr-studio.ts";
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
      a: { id: "a", type: "bodyMeshIn", label: "body_a", parameters: { source: "take", take: "media/x.loomtake", takeSpeed: 2, takeLoop: false, person: "track", trackId: 4, delay: 0.05, beta: 4, absentAfter: 0.4 } },
      b: { id: "b", type: "bodyMeshIn", parameters: { source: "live" } },
    });
    expect(requests).toEqual([
      {
        nodeId: "a",
        label: "body_a",
        file: "media/x.loomtake",
        selection: { by: "track", trackId: 4 },
        // T1996b: Smoothing on by default, with the node's own Beta.
        // T2034b: and its own Absent After, or a take's `present` falls at the default while the live node's falls at the node's.
        playout: { interpolate: true, delayMs: 50, smoothing: { on: true, minCutoff: 1, beta: 4, dCutoff: 2 }, absentAfterMs: 400 },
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

  it("with Smoothing, a frame is the same however it was reached, and a change of Smoothing replays the take from its start (T1996b)", () => {
    const { take } = recorded();
    const smooth = { interpolate: true, delayMs: 62.5, smoothing: DEFAULT_SMOOTHING };
    /** The two samples a frame at `seconds` mixes, whole (pose and velocity), and the weight. */
    const shown = (feeds: ReturnType<ReturnType<typeof createTakePlayer>["feeds"]>, seconds: number) => {
      const frame = { absTimeSeconds: seconds };
      const view = new DataView(feeds.selector(frame)!.bytes.buffer);
      const slots = [feeds.slot0(frame), feeds.slot1(frame)];
      const whole = (bytes: Uint8Array): number[] => Array.from(bytes.slice(4));
      return { from: whole(slots[view.getUint32(0, true)]!.bytes), to: whole(slots[view.getUint32(4, true)]!.bytes), weight: view.getFloat32(8, true) };
    };
    const timing = () => ({ speed: 1, offsetSeconds: 0, loop: true });
    // The filter's state is every sample before: forward, after a step back and on the next lap alike.
    const player = createTakePlayer(take, { playout: smooth });
    const feeds = player.feeds(timing);
    const forward = shown(feeds, 0.203125);
    shown(feeds, 0.3);
    expect(shown(feeds, 0.203125)).toEqual(forward);
    expect(shown(feeds, take.header.durationMs / 1000 + 0.203125)).toEqual(forward);
    // A player that started without Smoothing and is switched to it shows what one that always had it shows.
    const switched = createTakePlayer(take, { playout: { interpolate: true, delayMs: 62.5 } });
    const switchedFeeds = switched.feeds(timing);
    const unsmoothed = shown(switchedFeeds, 0.203125);
    expect(unsmoothed.to).not.toEqual(forward.to);
    switched.configure(smooth);
    expect(shown(switchedFeeds, 0.203125)).toEqual(forward);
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
    // Across the first gap the playout glides from the pose the screen held at the return's
    // arrival (T1995b: a bridge at 187.5, the time shown then) to the return (250, due a delay
    // after it came): shown at 203.125 (presented at 265.625), a quarter of the way.
    player.channelsFor({ absTimeSeconds: 0.265625 }, timing);
    const shown = player.session().present(265.625)!;
    expect([shown.from.stamp, shown.to.stamp, shown.weight]).toEqual([8 * period - 62.5, 8 * period, 0.25]);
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

/**
 * T1995b — what a take shows across a long loss and across a lasting rise in latency, rendered
 * at the show's 30 frames a second through the take player (the session the socket feeds live):
 * the generation every look of the pom-pom show reseats on, the playout's mode, and the pose the
 * pose pass draws, `mix(from, to, weight)`.
 */
describe("a person back after a long loss, and a lasting rise in latency (T1995b)", () => {
  const period = 31.25;
  /** Track `trackId` walking along x at 1 m/s (a 32nd of a metre a period), `dx` further on. */
  const walking = (index: number, dx = 0, trackId = 21): FakePerson => {
    const x = index / 32 + dx;
    return { trackId, joints: JOINTS.map(([jx, jy, jz]) => [jx + x, jy, jz] as const), vertices: quad(x, 0) };
  };
  /** A take at 32 frames a second with HMR Studio's frame numbers and clock; `late(index)` ms on an arrival. */
  const takeOf = (count: number, persons: (index: number) => FakePerson[], late: (index: number) => number = () => 0): BodyTake => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (let index = 0; index < count; index += 1) {
      const frameId = 3400 + index;
      recorder.add({ kind: "frame", at: index * period + late(index), frame: frameOf(persons(index), undefined, { frameId, ts: (frameId * period) / 1000 }) });
    }
    return readTake(recorder.finish());
  };
  interface Drawn {
    readonly t: number;
    readonly generation: number;
    readonly tracked: number;
    readonly mode: number;
    readonly pose: Float32Array;
    /** The stamp of each sample the frame mixes, by its number. */
    readonly stamps: ReadonlyArray<readonly [number, number]>;
  }
  /** Every frame at 30 a second from 0 to `seconds`, as Body Mesh In's Source: Take draws it. */
  const rendered = (take: BodyTake, seconds: number): Drawn[] => {
    const player = createTakePlayer(take);
    const timing = { speed: 1, offsetSeconds: 0, loop: false };
    const count = (JOINTS.length + 4) * 3;
    const frames: Drawn[] = [];
    for (let k = 0; k <= Math.floor(seconds * 30); k += 1) {
      const t = k / 30;
      const { generation, tracked, playout } = player.channelsFor({ absTimeSeconds: t }, timing);
      const shown = player.session().present(t * 1000)!;
      const from = new Float32Array(shown.from.bytes.buffer, shown.from.bytes.byteOffset + BODY_HEADER_BYTES, count);
      const to = new Float32Array(shown.to.bytes.buffer, shown.to.bytes.byteOffset + BODY_HEADER_BYTES, count);
      const weight = Math.fround(shown.weight);
      frames.push({
        t,
        generation,
        tracked,
        mode: playout,
        pose: from.map((value, at) => value * (1 - weight) + (to[at] as number) * weight),
        stamps: [[shown.from.seq, shown.from.stamp], [shown.to.seq, shown.to.stamp]],
      });
    }
    return frames;
  };
  /** How far the farthest-moving joint or vertex went from each frame to the next (m). */
  const steps = (frames: readonly Drawn[]): number[] =>
    frames.slice(1).map((frame, k) => {
      const before = frames[k]!.pose;
      let most = 0;
      for (let at = 0; at < before.length; at += 3) {
        most = Math.max(most, Math.hypot(frame.pose[at]! - before[at]!, frame.pose[at + 1]! - before[at + 1]!, frame.pose[at + 2]! - before[at + 2]!));
      }
      return most;
    });
  /** Arrivals up to 16 ms late: the spread measured against HMR Studio's replay with a busy page. */
  const JITTER = [0, 12, 3, 0, 15, 1, 16, 0, 4, 13, 0, 2, 16, 0, 9, 1, 0, 14, 2, 0];
  /** Frames holding a pose once the first sample is due (before it, the playout holds that sample). */
  const holding = (frames: readonly Drawn[]): Drawn[] => frames.filter((frame) => frame.mode === PLAYOUT_HOLD && frame.t * 1000 >= 2 * period);

  it("glides the same person back after seven lost frames 42 cm away: generation holds, and no frame moves faster than 3 m/s", () => {
    // The 20 s replay take at 13.2 s: the person walking, nobody detected for seven frames (12 to
    // 18), back at 19 a further 19 cm on: 42 cm from the held pose, past T1942b's 40 cm and four
    // frame numbers. It raised generation (every look reseated) and snapped the body there.
    const take = takeOf(40, (index) => (index >= 12 && index <= 18 ? [] : [walking(index, index > 18 ? 0.1875 : 0)]));
    const frames = rendered(take, (39 * period) / 1000);
    expect(new Set(frames.map((frame) => frame.generation))).toEqual(new Set([1]));
    // Continuous: the held pose stays while nobody is seen, then the body glides to the return no
    // faster than RETURN_SPEED_MPS, and walks on: no frame jumps.
    const moved = steps(frames);
    expect(Math.max(...moved)).toBeLessThanOrEqual(RETURN_SPEED_MPS / 30 + 1e-6);
    // And the glide is motion, not a freeze and a snap: from the return's arrival (593.75 ms) every
    // frame moves, none holds. The glide covers 42 cm from the pose held on screen at 3 m/s, so it
    // takes 140.625 ms and its whole frames move 10 cm each.
    const arrival = 19 * period;
    const after = frames.filter((frame) => frame.t * 1000 >= arrival);
    expect(after.every((frame) => frame.mode !== PLAYOUT_HOLD && frame.tracked === 1)).toBe(true);
    const gliding = moved.filter((_, k) => frames[k]!.t * 1000 >= arrival && frames[k + 1]!.t * 1000 <= arrival + 140.625);
    expect(gliding.length).toBe(4);
    for (const step of gliding) expect(step).toBeCloseTo(RETURN_SPEED_MPS / 30, 6);
  });

  it("still raises generation for the same id back farther than 3 m/s could carry it, and for a new person after a loss", () => {
    // Back after seven lost frames a metre from the held pose (75 cm allowed in eight frame numbers).
    const far = takeOf(30, (index) => (index >= 12 && index <= 18 ? [] : [walking(index, index > 18 ? 0.75 : 0)]));
    const farFrames = rendered(far, (29 * period) / 1000);
    expect(new Set(farFrames.map((frame) => frame.generation))).toEqual(new Set([1, 2]));
    // Never mixed across: the frame the generation changes on shows the return's run, past its
    // first sample (frame 19) and short of its second, nothing of the held pose.
    const firstX = (frames: Drawn[]): number => frames[frames.findIndex((frame) => frame.generation === 2)]!.pose[9]!;
    expect(firstX(farFrames)).toBeGreaterThanOrEqual(19 / 32 + 0.75);
    expect(firstX(farFrames)).toBeLessThan(20 / 32 + 0.75);
    // Track 21 leaves at frame 12 for good; track 22, 2 m on, from frame 14: taken once it has been
    // seen in four frames (T1949b, frame 17), with one rise, and shown whole.
    const other = takeOf(30, (index) => (index < 12 ? [walking(index)] : index >= 14 ? [walking(index, 2, 22)] : []));
    const otherFrames = rendered(other, (29 * period) / 1000);
    expect(new Set(otherFrames.map((frame) => frame.generation))).toEqual(new Set([1, 2]));
    expect(firstX(otherFrames)).toBeGreaterThanOrEqual(17 / 32 + 2);
    expect(firstX(otherFrames)).toBeLessThan(18 / 32 + 2);
  });

  it("re-locks on the first sample of a lasting 150 ms rise in latency: the body holds at most 3 frames, then moves on every frame", () => {
    // From frame 40 on every arrival 150 ms later, frame numbers still consecutive: the lock used
    // to move a stamp only 4 ms a sample toward it, and the body froze for 20 frames.
    const take = takeOf(90, (index) => [walking(index)], (index) => JITTER[index % JITTER.length]! + (index >= 40 ? 150 : 0));
    const frames = rendered(take, 2.9);
    const held = holding(frames);
    expect(held.length).toBeLessThanOrEqual(3);
    // Only before the first late sample came (at 1400 ms): nothing was there to show.
    for (const frame of held) expect(frame.t * 1000).toBeLessThan(40 * period + 150);
    expect(new Set(frames.map((frame) => frame.generation))).toEqual(new Set([1]));
    // Re-locked: from the next sample on, no frame moves more than the walk does, give or take
    // the lock's own slew (an eighth of a period a sample).
    const moved = steps(frames).filter((_, k) => frames[k]!.t * 1000 >= 41 * period + 150);
    for (const step of moved) expect(step).toBeLessThan((1 / 30) * (1 + 1 / 8) + 1e-6);
  });

  it("leaves a stream whose lateness the delay rides out exactly as the lock stamps it: no bridge, the same stamps", () => {
    // The same lateness with no rise, as the measured takes carry it (arrival minus stamp at most
    // 17.4 ms; the playout holds, and a bridge is kept, only past about 50 ms).
    const take = takeOf(90, (index) => [walking(index)], (index) => JITTER[index % JITTER.length]!);
    const frames = rendered(take, 2.75);
    // The lock alone, fed the same arrivals, stamps them as the playout did before T1995b.
    const cadence = createCadence();
    const alone = take.events.map((event) => cadence.stamp(event.at, { frameId: event.frameId!, sourceMs: event.sourceTs! * 1000 }));
    const shown = new Map(frames.flatMap((frame) => frame.stamps));
    // Sample n is the stream's frame n: no bridge was numbered in between.
    expect(Math.max(...shown.keys())).toBeLessThanOrEqual(90);
    expect(shown.size).toBeGreaterThan(70);
    for (const [seq, stamp] of shown) expect(stamp, `sample ${seq}`).toBe(alone[seq - 1]);
    expect(holding(frames)).toEqual([]);
  });
});

describe("where the person stands and where the body is drawn (T2030b)", () => {
  const period = 31.25;
  /**
   * A person walking LEFT a quarter of a metre a period for eight samples, then gone from four
   * frames. No joint is named here, so the anchor is the quad's middle: (0.5 − index / 4, 0.5, 0).
   */
  const arrivals = (): Array<{ at: number; persons: FakePerson[] }> => [
    ...Array.from({ length: 8 }, (_, index) => ({ at: index * period, persons: [{ trackId: 1, joints: JOINTS, vertices: quad(-index / 4, 0) }] })),
    ...Array.from({ length: 4 }, (_, offset) => ({ at: (offset + 8) * period, persons: [] })),
  ];
  const playout = { interpolate: true, delayMs: 62.5 };
  const timing = { speed: 1, offsetSeconds: 0, loop: false };
  const taken = (): BodyTake => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (const { at, persons } of arrivals()) recorder.add({ kind: "frame", at, frame: frameOf(persons) });
    return readTake(recorder.finish());
  };
  /** Halfway between samples k and k + 1, the delay behind: the pose shown is their even mix. */
  const between = (k: number): number => 62.5 + (k + 0.5) * period;

  it("a take's person walks left and roomX moves left by the same metres, on the frame the pose does, as the live session's did", () => {
    const player = createTakePlayer(taken(), { playout });
    const clock = { t: 0 };
    const live = createHmrBodySession({ now: () => clock.t, playout });
    live.ready(READY);
    const pending = arrivals();
    const room: number[][] = [];
    for (const k of [1, 2, 4, 6]) {
      const at = between(k);
      while (pending.length > 0 && pending[0]!.at <= at) {
        const { at: arrived, persons } = pending.shift()!;
        clock.t = arrived;
        live.frame(frameOf(persons), arrived);
      }
      clock.t = at;
      live.present(at);
      const fromLive = live.channels();
      const fromTake = player.channelsFor({ absTimeSeconds: at / 1000 }, timing);
      expect([fromTake.roomX, fromTake.roomY, fromTake.roomZ, fromTake.x, fromTake.y, fromTake.z]).toEqual([fromLive.roomX, fromLive.roomY, fromLive.roomZ, fromLive.x, fromLive.y, fromLive.z]);
      room.push([fromTake.roomX, fromTake.roomY, fromTake.roomZ]);
    }
    // The middle of the even mix of samples k and k + 1: 0.5 − (k + 0.5) / 4, at hip height 0.5.
    expect(room).toEqual([[0.125, 0.5, 0], [-0.125, 0.5, 0], [-0.625, 0.5, 0], [-1.125, 0.5, 0]]);
  });

  it("draws x, y, z where Recenter, Turn and Stage Point put the hips", () => {
    const player = createTakePlayer(taken(), { playout });
    const at = { absTimeSeconds: between(2) / 1000 };
    const drawn = (placement: Parameters<typeof player.channelsFor>[2]): number[] => {
      const { x, y, z } = player.channelsFor(at, timing, placement);
      return [x, y, z];
    };
    // In the room the hips are at (−0.125, 0.5, 0); the reference (the first sample) at (0.5, 0.5, 0).
    // Off: Stage Point is an offset. Reference: the walk since the reference, from Stage Point.
    // Follow: on the mark. Height is kept by all three.
    expect(drawn({ recenter: "off", point: [2, 0.25, -1], turnDegrees: 0 })).toEqual([1.875, 0.75, -1]);
    expect(drawn({ recenter: "reference", point: [2, 0.25, -1], turnDegrees: 0 })).toEqual([1.375, 0.75, -1]);
    expect(drawn({ recenter: "follow", point: [2, 0.25, -1], turnDegrees: 0 })).toEqual([2, 0.75, -1]);
    // Turn 90 turns +X toward −Z about Stage Point: 0.625 m left of the reference is 0.625 m toward +Z.
    const turned = drawn({ recenter: "reference", point: [2, 0, -1], turnDegrees: 90 });
    expect(turned[0]).toBeCloseTo(2, 12);
    expect(turned[2]).toBeCloseTo(-1 + 0.625, 12);
    // With no placement named, the node's defaults: Reference at the origin.
    expect(player.channelsFor(at, timing).x).toBe(-0.625);
  });

  it("holds the place while the pose is held, with tracked at 0, and reads 0 before anyone", () => {
    const player = createTakePlayer(taken(), { playout });
    // Before any sample nothing is drawn: every place reads 0, whatever Stage Point says.
    const nobody = createHmrBodySession({ now: () => 0, playout });
    nobody.ready(READY);
    nobody.present(10);
    const first = nobody.channels({ recenter: "off", point: [2, 0, -1], turnDegrees: 0 });
    expect([first.roomX, first.roomY, first.roomZ, first.x, first.y, first.z, first.playout]).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // The last sample (index 7) stands at 0.5 − 7 / 4 = −1.25; the person is gone from 250 ms on.
    // The pose held is the one the playout stopped on, half a period of the walk past it (the
    // extrapolation's end, which is the pose drawn): −1.25 − 0.125.
    for (const ms of [400, 430, 1000]) {
      const held = player.channelsFor({ absTimeSeconds: ms / 1000 }, timing, { recenter: "off", point: [0, 0, 0], turnDegrees: 0 });
      expect([ms, held.tracked, held.playout, held.roomX, held.roomY, held.x]).toEqual([ms, 0, PLAYOUT_HOLD, -1.375, 0.5, -1.375]);
    }
  });
});

/**
 * T2028b — one take, one replay per timing. Two Body Mesh In nodes on one file used to be two
 * players, each decoding every frame of every person. What a host counts is the decodes
 * (`take.frame`), and what a consumer reads is that a shared player shows what a lone one shows.
 */
describe("nodes that play one take share its replay (T2028b)", () => {
  const period = 31.25;
  const timing = { speed: 1, offsetSeconds: 0, loop: false };
  const playout = { interpolate: true, delayMs: 62.5 };
  const left = (index: number): FakePerson => ({ trackId: 1, joints: JOINTS, vertices: quad(-index / 4, 0) });
  const right = (index: number): FakePerson => ({ trackId: 2, joints: JOINTS.map(([x, y, z]) => [x + 3, y, z] as const), vertices: quad(3 + index / 4, 0) });
  /** Eight frames of two people walking apart, and a count of the frames decoded from it. */
  const counted = (): { take: BodyTake; decodes: () => number } => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (let index = 0; index < 8; index += 1) recorder.add({ kind: "frame", at: index * period, frame: frameOf([left(index), right(index)]) });
    const read = readTake(recorder.finish());
    let decodes = 0;
    return { take: { ...read, frame: (index) => ((decodes += 1), read.frame(index)) }, decodes: () => decodes };
  };
  /** The x of the newest sample's first vertex (three joints come before it). */
  const newestX = (player: ReturnType<typeof createTakePlayer>): number => new Float32Array(player.session().newest()!.bytes.slice(BODY_HEADER_BYTES).buffer)[9]!;

  it("two players at one timing decode each frame once, and each shows its own person as a lone player would", () => {
    const { take, decodes } = counted();
    const deck = createTakeDeck(take);
    const first = deck.attach({ playout });
    const other = deck.attach({ playout, selection: { by: "track", trackId: 2 } });
    // Both asked for the take's first instant: the second joins the first one's replay (which
    // starts again for it, so that frame is decoded twice).
    first.channelsFor({ absTimeSeconds: 0 }, timing);
    other.channelsFor({ absTimeSeconds: 0 }, timing);
    expect([deck.replays(), decodes()]).toEqual([1, 2]);
    const frame = { absTimeSeconds: (7 * period) / 1000 };
    const shownFirst = first.channelsFor(frame, timing);
    const shownOther = other.channelsFor(frame, timing);
    // From there on each frame is decoded ONCE for the two of them: seven more, not fourteen.
    expect([deck.replays(), decodes()]).toEqual([1, 9]);
    expect([newestX(first), newestX(other)]).toEqual([-7 / 4, 3 + 7 / 4]);
    // What each shows is what a player alone on the take shows at that frame.
    const { take: again } = counted();
    const alone = createTakePlayer(again, { playout }).channelsFor(frame, timing);
    const aloneOther = createTakePlayer(again, { playout, selection: { by: "track", trackId: 2 } }).channelsFor(frame, timing);
    expect(shownFirst).toEqual(alone);
    expect(shownOther).toEqual(aloneOther);
  });

  it("Person Index 0 and 1 on one take are two people: when the first leaves, their player holds and does not take the second", () => {
    // Both for six frames, then the left one gone for ten (past the dropout bound of four).
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (let index = 0; index < 16; index += 1) {
      recorder.add({ kind: "frame", at: index * period, frame: frameOf(index < 6 ? [left(0), right(0)] : [right(0)], undefined, { frameId: 100 + index }) });
    }
    const deck = createTakeDeck(readTake(recorder.finish()));
    // As a host attaches them: with the node's timing, so both are on one replay before any
    // frame is asked for and the FIRST frame rendered (here the take's last) is already right.
    const first = deck.attach({ playout, timing });
    const other = deck.attach({ playout, timing, selection: { by: "index", index: 1 } });
    expect(deck.replays()).toBe(1);
    const frame = { absTimeSeconds: (15 * period) / 1000 };
    const shownFirst = first.channelsFor(frame, timing);
    const shownOther = other.channelsFor(frame, timing);
    // Each decided alone, the first player picked again after four frames and both showed track 2.
    expect([newestX(first), newestX(other)]).toEqual([0, 3]);
    expect(shownFirst).toMatchObject({ tracked: 0, trackId: 1, generation: 1 });
    expect(shownOther).toMatchObject({ tracked: 1, trackId: 2, generation: 1 });
    // A player at another timing is another replay with its own table: alone there at index 1,
    // it reads slot 1 of that replay (slot 0 exists, unread, and holds the first person).
    const apart = deck.attach({ playout, selection: { by: "index", index: 1 } });
    expect(apart.channelsFor({ absTimeSeconds: (3 * period) / 1000 }, { ...timing, offsetSeconds: 0.001 })).toMatchObject({ tracked: 1, trackId: 2 });
    expect(deck.replays()).toBe(2);
  });

  it("a player asked for another timing is another replay; one that lets go leaves the others playing", () => {
    const { take } = counted();
    const deck = createTakeDeck(take);
    const first = deck.attach({ playout });
    const other = deck.attach({ playout });
    const frame = { absTimeSeconds: (4 * period) / 1000 };
    first.channelsFor(frame, timing);
    other.channelsFor(frame, { ...timing, offsetSeconds: (2 * period) / 1000 });
    // Take Offset two periods on: the other node is two samples ahead of the first, on its own replay.
    expect(deck.replays()).toBe(2);
    expect([newestX(first), newestX(other)]).toEqual([-4 / 4, -6 / 4]);
    // Brought to the first one's timing it joins that replay and shows what the first shows.
    other.channelsFor(frame, timing);
    expect(deck.replays()).toBe(1);
    expect(newestX(other)).toBe(newestX(first));
    first.release();
    expect(deck.replays()).toBe(1);
    expect(other.channelsFor({ absTimeSeconds: (6 * period) / 1000 }, timing).tracked).toBe(1);
    expect(newestX(other)).toBe(-6 / 4);
    other.release();
    expect(deck.replays()).toBe(0);
  });
});

/**
 * T2073b — A PLAYOUT SETTING SOMETHING DRIVES. The bug: Body Mesh In's Absent After (and Delay,
 * Interpolate, Smoothing's settings) were read from the stored value, so an expression on one
 * (`op('slider_absent').chan.absent`, a slider on the desk) was ignored and it stayed on its
 * default, in silence. `drivenPlayout` reads them through the one parameter read path at a
 * frame, and the host hands the answer to the take's player before it presents the frame.
 *
 * The take: track 1 in all 21 samples (31.25 ms apart), track 2 (the one the node follows) in
 * the first four, then missing: at 650 ms they have been gone 531.25 ms.
 */
describe("a take whose playout something drives (T2073b)", () => {
  const period = 31.25;
  const registry = createNodeRegistry(allNodeDefinitions).view();
  const timing = { speed: 1, offsetSeconds: 0, loop: false };
  const gone = (): BodyTake => {
    const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: READY });
    for (let index = 0; index <= 20; index += 1) {
      const persons: FakePerson[] = [{ trackId: 1, joints: JOINTS, vertices: quad(0, 0) }];
      if (index <= 3) persons.push({ trackId: 2, joints: JOINTS, vertices: quad(3, 0) });
      recorder.add({ kind: "frame", at: index * period, frame: frameOf(persons, undefined, { frameId: 100 + index }) });
    }
    return readTake(recorder.finish());
  };
  const reads = (source: string, value: number): never => ({ mode: "expression", bindings: { expression: { kind: "expression", source }, static: { kind: "static", value } } }) as never;
  /** A document with the body and a slider, and the frame's read of it with the slider's channel at `slider` (undefined: nothing publishes it). */
  const stage = (parameters: Record<string, unknown>) => {
    const graph = authoredGraph(
      graphOf([
        node("body", "bodyMeshIn", { source: "take", take: "media/x.loomtake", takeLoop: false, person: "track", trackId: 2, ...parameters }, { label: "body_take" }),
        node("absent", "slider", { channel: "absent", min: 0, max: 5 }, { label: "slider_absent" }),
      ]),
    );
    const body = graph.nodes["body" as keyof typeof graph.nodes]!;
    const read = (slider: number | undefined) => () =>
      parameterReadOptions({ graph, registry, frame: undefined, channels: (name) => (name === "slider_absent:absent" ? slider : undefined), flattening: NO_FLATTENING });
    return { graph, body, read };
  };
  const frame = { absTimeSeconds: 0.65 };

  it("Absent After on a slider: the take's person, gone half a second, is absent with the slider under it and present with it over it, and moving it changes the answer on the same replay", () => {
    const { graph, body, read } = stage({ absentAfter: reads("op('slider_absent').chan.absent", 0.75) });
    const asked = bodyTakeRequests(graph.nodes)[0]!;
    // What the host starts the player with: the slot's static value, under which they are still here.
    expect(asked.playout.absentAfterMs).toBe(750);
    const player = createTakePlayer(gone(), { selection: asked.selection, playout: asked.playout });
    const session = player.session();
    const presentAt = (slider: number): number => {
      player.configure(drivenPlayout(body, registry.get(body.type), read(slider))!);
      return player.channelsFor(frame, timing).present;
    };
    expect(player.channelsFor(frame, timing).present).toBe(1);
    expect(presentAt(0.2)).toBe(0);
    expect(presentAt(2)).toBe(1);
    expect(presentAt(0.5)).toBe(0);
    // Absent After is not the filter's: the take was not played again from its start for any of it.
    expect(player.session()).toBe(session);
  });

  it("Delay on a channel is the delay the playout uses, not the stored one", () => {
    const { graph, body, read } = stage({ person: "track", trackId: 1, delay: reads("op('slider_absent').chan.absent", 0) });
    const asked = bodyTakeRequests(graph.nodes)[0]!;
    const player = createTakePlayer(gone(), { selection: asked.selection, playout: asked.playout });
    // Stored 0: two periods of the fitted cadence.
    expect(player.channelsFor(frame, timing).delayMs).toBeCloseTo(2 * period, 6);
    player.configure(drivenPlayout(body, registry.get(body.type), read(0.25))!);
    expect(player.channelsFor(frame, timing).delayMs).toBe(250);
  });

  it("a setting that does not resolve keeps its static value, and the read says why, as for any parameter", () => {
    const { body, read } = stage({ absentAfter: reads("op('slider_absent').chan.absent", 0.3) });
    // Nothing publishes the channel (the slider is not evaluated here): 0.3 s, not the node's default of 0.75 s.
    expect(drivenPlayout(body, registry.get(body.type), read(undefined))!.absentAfterMs).toBe(300);
    const diagnostics = resolveParameters(body, registry.get(body.type), read(undefined)()).diagnostics;
    expect(diagnostics.map((entry) => [entry.nodeId, entry.code])).toEqual([["body", "parameter.reference.channel"]]);
    expect(diagnostics[0]!.message).toContain("absentAfter");
  });

  it("plain values are not resolved at all: the stored playout stands, as before", () => {
    const { graph, body } = stage({ absentAfter: 0.4, delay: 0.05 });
    let asked = 0;
    expect(drivenPlayout(body, registry.get(body.type), () => ((asked += 1), STORED_READ))).toBeUndefined();
    expect(asked).toBe(0);
    expect(bodyTakeRequests(graph.nodes)[0]!.playout).toMatchObject({ absentAfterMs: 400, delayMs: 50 });
  });

  /**
   * The cost that came with the first fix: every one of a body's six buffers and every parameter
   * that reads one of its channels (fifty Geometries on `present`) resolved the playout again and
   * built the frame's read again, 30 ms a frame on the show. A frame resolves a node once, and
   * once more only when a channel it read has moved (the value graph ran in between).
   */
  it("a frame resolves a driven playout once however many ask, and once more when the slider it read has moved within the frame", () => {
    const { graph, body } = stage({ absentAfter: reads("op('slider_absent').chan.absent", 0.75) });
    const playouts = createDrivenPlayouts();
    let slider = 2;
    let built = 0;
    const ask = (frame: object, from: typeof graph = graph) =>
      playouts.at({
        node: body,
        graph: from,
        frame,
        channels: (name) => (name === "slider_absent:absent" ? slider : undefined),
        definition: () => registry.get(body.type),
        read: (channels) => ((built += 1), parameterReadOptions({ graph: from, registry, frame: undefined, channels, flattening: NO_FLATTENING })),
      });
    const many = (frame: object): number[] => [...new Set(Array.from({ length: 300 }, () => ask(frame)!.absentAfterMs!))];
    const first = {};
    expect([many(first), built]).toEqual([[2000], 1]);
    // The value graph ran: the same frame, the slider elsewhere. One more resolve, then none.
    slider = 0.2;
    expect([many(first), built]).toEqual([[200], 2]);
    // The next frame: one.
    expect([many({}), built]).toEqual([[200], 3]);
    // Another graph (an edit elsewhere in the document) is another answer, even in a frame already asked.
    const edited = authoredGraph({ ...graph });
    expect([ask(first, edited)!.absentAfterMs, built]).toEqual([200, 4]);
  });

  it("a node whose playout is plain values is never resolved, however often it is asked", () => {
    const { graph, body } = stage({ absentAfter: 0.4 });
    const playouts = createDrivenPlayouts();
    let built = 0;
    for (let index = 0; index < 300; index += 1) {
      expect(playouts.at({ node: body, graph, frame: {}, channels: () => ((built += 1), 1), definition: () => ((built += 1), registry.get(body.type)), read: () => ((built += 1), STORED_READ) })).toBeUndefined();
    }
    expect(built).toBe(0);
  });
});
