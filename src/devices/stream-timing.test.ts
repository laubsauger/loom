import { afterEach, describe, expect, it } from "vitest";

import { createHmrBodySession, createHmrStudioClient, type HmrStudioClient } from "./hmr-studio.ts";
import { encodeFakeMeshFrame, startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "./hmr-studio.fixture.ts";
import { HMR_FRAME_TIMING_FIELDS, HMR_FRAME_TIMING_KEY, parseHmrMeshFrame } from "./hmr-studio-protocol.ts";
import { CLOCK_AGREE_MS, createRateMeter, createStreamTiming, timingSeries } from "./stream-timing.ts";

/**
 * T2032b — a show stuttered and nobody could say which link lost the frames. These tests
 * script a stream whose intervals, skips, repeats and ages are KNOWN and read back what an
 * operator reads: the channels of a Body Mesh In and the stream's timing. A figure that is
 * off by a frame here sends someone to tune the wrong machine in the middle of a show.
 */

const QUAD_FACES = [0, 1, 2, 0, 2, 3];
const QUAD: FakePerson["vertices"] = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]];
const JOINTS: FakePerson["joints"] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];
const PERSON: FakePerson = { trackId: 1, joints: JOINTS, vertices: QUAD };
/** A wall clock far from the stream's: epoch milliseconds. */
const EPOCH = 1_800_000_000_000;

describe("a timing series and a rate (T2032b)", () => {
  it("gives the median, the 95th percentile and the largest of the newest samples only", () => {
    const series = timingSeries(4);
    expect(series.spread()).toBeNull();
    for (const value of [900, 33, 50, 34, 33]) series.push(value);
    // Four are kept: the 900 has left the window, so a stall long ago does not stay the maximum for ever.
    expect(series.spread()).toEqual({ n: 4, p50: 33, p95: 50, max: 50 });
    // The newest two: what a report over the frames since its last line reads.
    expect(series.spread(2)).toEqual({ n: 2, p50: 33, p95: 34, max: 34 });
    expect(series.count()).toBe(5);
  });

  it("counts events a second over the last five whole seconds, and forgets older ones", () => {
    const rate = createRateMeter();
    rate.note(1200);
    rate.note(1900, 4);
    // Still inside second 1: nothing whole has passed, so nothing is claimed yet.
    expect(rate.perSecond(1950)).toBe(0);
    expect(rate.perSecond(2500)).toBe(1);
    expect(rate.perSecond(6999)).toBe(1);
    expect(rate.perSecond(7000)).toBe(0);
  });
});

describe("what a stream's arrivals measure (T2032b)", () => {
  it("reads intervals, the pull's round trip, handling time, skips, repeats and a restart from a scripted run", () => {
    const timing = createStreamTiming();
    // [pull sent, bytes arrived, frame number, ms spent handling]
    const run: Array<[number, number, number, number]> = [
      [990, 1000, 10, 2],
      [1002, 1033, 11, 2],
      [1035, 1066, 12, 3],
      [1069, 1133, 14, 2], // frame 13 never came
      [1135, 1166, 14, 2], // the same frame again
      [1168, 1300, 17, 9], // 15 and 16 never came
      [1309, 1333, 3, 2], // the sender started again: a restart, not thousands of skips
    ];
    for (const [pulled, arrived, frameId, handled] of run) {
      timing.pulled(pulled);
      timing.arrived(arrived, undefined, { frameId });
      timing.handled(handled);
    }
    timing.empty();
    const read = timing.read(2500);
    expect(read).toMatchObject({ frames: 7, empties: 1, skipped: 3, repeated: 1, restarts: 1, senderClock: "none" });
    // Intervals 33, 33, 67, 33, 134, 33.
    expect(read.arrivalMs).toEqual({ n: 6, p50: 33, p95: 134, max: 134 });
    // Round trips 10, 31, 31, 64, 31, 132, 24.
    expect(read.pullMs).toEqual({ n: 7, p50: 31, p95: 132, max: 132 });
    expect(read.decodeMs).toEqual({ n: 7, p50: 2, p95: 9, max: 9 });
    // Three skips fell in second 1 of the clock; five whole seconds are averaged.
    expect(read.skippedPerSec).toBe(3 / 5);
    expect(read.transitMs).toBeNull();
  });

  it("measures nothing across a closed socket: the reconnect's gap is not an arrival interval, its numbering not a skip", () => {
    const timing = createStreamTiming();
    timing.arrived(1000, undefined, { frameId: 5 });
    timing.arrived(1033, undefined, { frameId: 6 });
    timing.reset();
    timing.arrived(9000, undefined, { frameId: 400 });
    timing.arrived(9033, undefined, { frameId: 401 });
    const read = timing.read(10_000);
    expect(read.arrivalMs).toEqual({ n: 2, p50: 33, p95: 33, max: 33 });
    expect(read.skipped).toBe(0);
  });

  it("compares the sender's clock only when it reads as this machine's wall clock, and says which it was", () => {
    const wall = createStreamTiming();
    // `ts` is seconds: 40 ms and then 60 ms before the arrival.
    expect(wall.arrived(0, EPOCH, { sourceTs: (EPOCH - 40) / 1000 })).toBeCloseTo(40, 3);
    expect(wall.arrived(33, EPOCH + 33, { sourceTs: (EPOCH + 33 - 60) / 1000 })).toBeCloseTo(60, 3);
    const read = wall.read(100);
    expect(read.senderClock).toBe("wall");
    expect(read.transitMs?.n).toBe(2);
    expect(read.transitMs?.max).toBeCloseTo(60, 3);

    // A sender that counts seconds since it started: nothing may be derived from it.
    const own = createStreamTiming();
    expect(own.arrived(0, EPOCH, { sourceTs: 12.5 })).toBeUndefined();
    expect(own.read(100)).toMatchObject({ senderClock: "unrelated", transitMs: null, transportMs: null });
    // The boundary is the stated one.
    const edge = createStreamTiming();
    expect(edge.arrived(0, EPOCH, { sourceTs: (EPOCH - CLOCK_AGREE_MS) / 1000 })).toBeDefined();
    expect(edge.arrived(1, EPOCH, { sourceTs: (EPOCH - CLOCK_AGREE_MS - 1000) / 1000 })).toBeUndefined();
    // No wall clock here, or no timestamp there: none.
    const none = createStreamTiming();
    none.arrived(0, undefined, { sourceTs: EPOCH / 1000 });
    expect(none.read(1).senderClock).toBe("none");
  });

  it("reads the sender's timing object by the one table: age at arrival, transport and HMR queue; and works without it", () => {
    const { captureMs, pickupMs, doneMs, computeMs, sentMs } = HMR_FRAME_TIMING_FIELDS;
    const encode = (extra: Record<string, unknown>) => {
      const bytes = encodeFakeMeshFrame([PERSON], extra);
      return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    };
    // Captured 50 ms, finished 20 ms and sent 4 ms before it arrived; picked up 6 ms after capture, 25 ms computing.
    const sent = {
      [captureMs.key]: (EPOCH - 50) / captureMs.toMs, [pickupMs.key]: 6 / pickupMs.toMs, [doneMs.key]: (EPOCH - 20) / doneMs.toMs,
      [computeMs.key]: 25 / computeMs.toMs, [sentMs.key]: (EPOCH - 4) / sentMs.toMs,
    };
    const frame = encode({ frameId: 1, [HMR_FRAME_TIMING_KEY]: sent });
    expect(frame.timing?.computeMs).toBe(25);
    const timing = createStreamTiming();
    expect(timing.arrived(0, EPOCH, frame)).toBeCloseTo(50, 3);
    const read = timing.read(1);
    expect(read.transitMs?.p50).toBeCloseTo(50, 3);
    expect(read.transportMs?.p50).toBeCloseTo(4, 3);
    expect(read.queueMs?.p50).toBeCloseTo(16, 3);
    expect(read.senderMs?.p50).toBeCloseTo(30, 3);
    expect(read.cameraMs).toEqual({ n: 1, p50: 6, p95: 6, max: 6 });
    expect(read.computeMs).toEqual({ n: 1, p50: 25, p95: 25, max: 25 });
    // A replay has no capture time: the frame's age is counted from its send time, and says less.
    const replay = createStreamTiming();
    const { [captureMs.key]: _capture, ...withoutCapture } = sent;
    expect(replay.arrived(0, EPOCH, encode({ frameId: 1, [HMR_FRAME_TIMING_KEY]: withoutCapture }))).toBeCloseTo(4, 3);
    // The HMR queue needs no clock of ours: it is read even where the wall clock is not known.
    const blind = createStreamTiming();
    blind.arrived(0, undefined, frame);
    expect(blind.read(1)).toMatchObject({ senderClock: "none", transitMs: null, transportMs: null });
    expect(blind.read(1).queueMs?.p50).toBeCloseTo(16, 3);
    // An older HMR Studio sends no timing object, and the same names at the top level are not it.
    expect(encode({ frameId: 2 }).timing).toBeUndefined();
    expect(encode({ frameId: 2, ...sent }).timing).toBeUndefined();
  });
});

describe("a Body Mesh In's timing channels, through a real socket (T2032b)", () => {
  let fake: FakeHmrStudio | undefined;
  let client: HmrStudioClient | undefined;
  afterEach(async () => {
    client?.close();
    client = undefined;
    await fake?.close();
    fake = undefined;
  });
  const until = async (predicate: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };

  it("a network reads the stream's intervals, jitter, skips, repeats and transit, and the node's held frames", async () => {
    const clock = { t: 0 };
    const bridge = (fake = await startFakeHmrStudio({ faces: QUAD_FACES }));
    const reader = (client = createHmrStudioClient({ url: bridge.url, now: () => clock.t, wall: () => EPOCH + clock.t }));
    await until(() => bridge.pulls() === 1, "the first pull");
    // [arrival on the stream's clock, frame number, age at arrival (ms), the person is in it]
    const run: Array<[number, number, number, boolean]> = [
      [1000, 10, 40, true],
      [1033, 11, 40, true],
      [1066, 12, 40, true],
      [1133, 14, 60, true], // 13 never came
      [1166, 14, 60, true], // the same frame again
      [1200, 15, 60, false], // the person is missing: the node holds
      [1300, 18, 60, true], // 16 and 17 never came
    ];
    for (const [at, frameId, age, present] of run) {
      clock.t = at;
      const before = bridge.pulls();
      // Finished 9 ms and sent 2 ms before it arrived.
      const timing = { captureTs: (EPOCH + at - age) / 1000, doneTs: (EPOCH + at - 9) / 1000, sentTs: (EPOCH + at - 2) / 1000 };
      await bridge.send(present ? [PERSON] : [], undefined, { frameId, timing });
      await until(() => bridge.pulls() === before + 1, "the pull after a frame");
    }
    clock.t = 2500;
    const channels = reader.session.channels();
    // Intervals 33, 33, 67, 33, 34, 100: the median is 33, the 95th percentile and the worst 100.
    expect(channels).toMatchObject({ arrivalMs: 33, arrivalJitterMs: 67, arrivalMaxMs: 100, skipped: 3, repeated: 1, senderClock: 1, heldFrames: 1 });
    // The test's clock stands still inside a handler, so a pull's round trip is the interval
    // before its frame; the first pull waited from 0 to 1000. Seven round trips, median 34.
    expect(channels.pullMs).toBe(34);
    expect(channels.transitMs).toBeCloseTo(60, 3);
    expect(channels.transportMs).toBeCloseTo(2, 3);
    expect(channels.hmrQueueMs).toBeCloseTo(7, 3);
    // One frame held and three skipped in second 1 of the clock, averaged over five seconds.
    expect(channels.heldPerSec).toBe(1 / 5);
    expect(channels.skippedPerSec).toBe(3 / 5);
    expect(reader.stream.timing().senderClock).toBe("wall");
    expect(reader.stream.timing(2).arrivalMs).toEqual({ n: 2, p50: 34, p95: 100, max: 100 });
  });
});

describe("how old the body on screen is (T2032b)", () => {
  const frameOf = (frameId: number) => {
    const bytes = encodeFakeMeshFrame([PERSON], { frameId });
    return parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  };
  const sessionAt = (clock: { t: number }, interpolate: boolean, delayMs = 0) => {
    const session = createHmrBodySession({ now: () => clock.t, playout: { interpolate, delayMs } });
    session.ready({ faces: new Uint32Array(QUAD_FACES), family: "test", coordinates: "studio-y-up" });
    return session;
  };

  it("is the time since the pose arrived plus its age at arrival, and keeps growing while the pose is held", () => {
    const clock = { t: 0 };
    const session = sessionAt(clock, false);
    session.frame(frameOf(1), 1000, 40);
    session.present(1010);
    expect(session.channels()).toMatchObject({ playedMs: 10, bodyAgeMs: 50 });
    // Nothing more arrives: the same pose, half a second later, is half a second older.
    session.present(1500);
    expect(session.channels()).toMatchObject({ playedMs: 500, bodyAgeMs: 540 });
  });

  it("claims no age when the stream could not compare the sender's clock: Loom's own part is still read", () => {
    const clock = { t: 0 };
    const session = sessionAt(clock, false);
    session.frame(frameOf(1), 1000);
    session.present(1010);
    expect(session.channels()).toMatchObject({ playedMs: 10, bodyAgeMs: 0 });
  });

  it("is mixed between the two samples a frame shows, as the pose is", () => {
    const clock = { t: 0 };
    const session = sessionAt(clock, true, 100);
    // A steady 40 ms stream; the samples were 30, 50, 30, 50, 30 ms old when they arrived.
    [30, 50, 30, 50, 30].forEach((age, index) => session.frame(frameOf(index + 1), 1000 + index * 40, age));
    const shown = session.present(1200);
    expect(shown).toBeDefined();
    const { from, to, weight } = shown!;
    // The case worth having: strictly between two different samples.
    expect(to.seq).toBe(from.seq + 1);
    expect(weight).toBeGreaterThan(0);
    expect(weight).toBeLessThan(1);
    const played = 1200 - (from.arrival * (1 - weight) + to.arrival * weight);
    const ages = [30, 50, 30, 50, 30];
    const transit = (ages[from.seq - 1] as number) * (1 - weight) + (ages[to.seq - 1] as number) * weight;
    const channels = session.channels();
    expect(channels.playedMs).toBeCloseTo(played, 9);
    expect(channels.bodyAgeMs).toBeCloseTo(played + transit, 9);
    // The delay asked for is what was applied, to within the stream's own jitter (none here).
    expect(channels.playedMs).toBeCloseTo(100, 6);
  });
});
