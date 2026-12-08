import { afterEach, describe, expect, it } from "vitest";

import { createHmrStreamPool, type HmrStudioClient } from "@devices/hmr-studio.ts";
import { startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "@devices/hmr-studio.fixture.ts";
import { createFrameTimeline } from "@runtime/telemetry/timeline.ts";
import { bodyMeshSessionsFor } from "./body-mesh-sessions.ts";
import { createTimingLine, loomTimingFor, readLoomTiming, type LoomTimingHost } from "./loom-timing.ts";
import { startDesktopTiming, type DesktopTimingHost } from "./use-desktop-timing.ts";

/**
 * T2032b — the report somebody reads after a show stuttered: `timing` in
 * `get_runtime_metrics`, and the `LOOM_TIMING` line in the log a manager keeps. A scripted
 * show (a body stream with a known skip, a held frame and known ages; a render loop with one
 * long frame; a WHIP session that drops frames) goes through the real stream, the real
 * timeline and the real line writer, and the numbers a reader acts on are asserted: which
 * link lost what. The line's keys and their order are asserted too, because a log is read
 * down a column and parsed by position in other people's tools.
 */

const QUAD_FACES = [0, 1, 2, 0, 2, 3];
const PERSON: FakePerson = { trackId: 1, joints: [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]], vertices: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] };
const EPOCH = 1_800_000_000_000;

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

/** A show: one body on a fake HMR Studio, a render loop's timeline and a WHIP session, behind one bus. */
async function show() {
  const bus = {};
  const clock = { t: 0 };
  const bridge = (fake = await startFakeHmrStudio({ faces: QUAD_FACES }));
  const sessions = bodyMeshSessionsFor(bus);
  sessions.streams = createHmrStreamPool({ now: () => clock.t, wall: () => EPOCH + clock.t });
  const reader = (client = sessions.streams.open({ url: bridge.url, playout: { interpolate: false, delayMs: 0 } }));
  sessions.clients.set("n1", reader);
  await until(() => bridge.pulls() === 1, "the first pull");
  /** One frame, `age` ms old when it arrives at `at`, finished 9 ms and sent 2 ms before that. */
  const arrive = async (at: number, frameId: number, age: number, present = true): Promise<void> => {
    clock.t = at;
    const before = bridge.pulls();
    const timing = { captureTs: (EPOCH + at - age) / 1000, ageMs: 5, doneTs: (EPOCH + at - 9) / 1000, computeMs: 21, sentTs: (EPOCH + at - 2) / 1000 };
    await bridge.send(present ? [PERSON] : [], undefined, { frameId, timing });
    await until(() => bridge.pulls() === before + 1, "the pull after a frame");
  };
  const timeline = createFrameTimeline();
  const host: LoomTimingHost = {
    bus,
    telemetry: { timeline: (spanMs) => timeline.window(clock.t, spanMs) },
    fps: () => 60,
    label: (nodeId) => ({ n1: "body_a", w1: "whip_out" })[nodeId] ?? nodeId,
  };
  return { bus, clock, bridge, reader, arrive, timeline, host };
}

describe("where a live picture loses time, in one read (T2032b)", () => {
  it("reports the render loop, the body stream with its node, and the WHIP session, each with what it lost", async () => {
    const { bus, clock, reader, arrive, timeline, host } = await show();
    await arrive(1000, 10, 40);
    await arrive(1040, 11, 40);
    await arrive(1080, 12, 40);
    await arrive(1160, 14, 60); // 13 never came
    await arrive(1200, 15, 60, false); // nobody in it: the node holds
    await arrive(1240, 16, 60);
    // The render loop: 16 ms frames with one of 48 ms, each 3 ms of main thread and 7 ms of GPU,
    // on a display the loop measured at 16 ms a refresh.
    timeline.noteRefresh(16);
    for (const at of [1100, 1116, 1132, 1180, 1196, 1212]) {
      timeline.noteFrame(at);
      timeline.noteCpu(3);
      timeline.noteGpu(at, 7, { "blur_glow:0": 4, "body_a:pose": 1 });
    }
    loomTimingFor(bus).whip = () => [{
      nodeId: "w1", state: "live", kbps: 15800,
      timing: { drawnFps: 30, requestedFps: 30, sourceFps: 30, encodedFps: 22, sentFps: 22, droppedFps: 8, encodeMs: 5.04, limitation: "cpu", rttMs: 0.42, keyFrames: 1 },
    }];
    clock.t = 1250;
    reader.session.present(1250);

    const timing = readLoomTiming(host);
    expect(timing.windowSeconds).toBe(5);
    expect(timing.render).toMatchObject({
      fps: 6 / 5, intervalMs: { n: 5, p50: 16, p95: 48, max: 48 }, jitterMs: 32, overBudget: 1,
      // B333: four frames of one refresh and the 48 ms one of three.
      refreshMs: 16, refreshes: [4, 0, 1, 0],
      cpuMs: { n: 6, p50: 3, p95: 3, max: 3 }, gpuMs: { n: 6, p50: 7, p95: 7, max: 7 }, gpuTimingLost: 0,
    });
    expect(timing.render.topPasses.map((pass) => pass.passId)).toEqual(["blur_glow:0", "body_a:pose"]);

    expect(timing.bodies).toHaveLength(1);
    const body = timing.bodies[0]!;
    // Intervals 40, 40, 80, 40, 40: the skip is the 80.
    expect(body).toMatchObject({ connected: true, frames: 6, skipped: 1, repeated: 0, restarts: 0, empties: 0, senderClock: "wall", arrivalJitterMs: 40 });
    expect(body.arrivalMs).toEqual({ n: 5, p50: 40, p95: 80, max: 80 });
    expect(body.transitMs?.max).toBeCloseTo(60, 3);
    expect(body.transportMs?.p50).toBeCloseTo(2, 3);
    expect(body.queueMs?.p50).toBeCloseTo(7, 3);
    expect(body.cameraMs?.p50).toBe(5);
    expect(body.computeMs?.p50).toBe(21);
    // The node: one frame held; the pose shown arrived 10 ms before presentation, 60 ms old then.
    expect(body.nodes).toHaveLength(1);
    expect(body.nodes[0]).toMatchObject({ nodeId: "n1", label: "body_a", tracked: true, heldFrames: 1, playedMs: 10, extrapolatedFrames: 0, stalledFrames: 0, jumpedFrames: 0 });
    expect(body.nodes[0]!.bodyAgeMs).toBeCloseTo(70, 3);

    expect(timing.whip).toEqual([{
      nodeId: "w1", label: "whip_out", state: "live", drawnFps: 30, requestedFps: 30, sourceFps: 30, encodedFps: 22, sentFps: 22, droppedFps: 8,
      encodeMs: 5.04, limitation: "cpu", rttMs: 0.42, kbps: 15800, keyFrames: 1,
    }]);
  });

  it("a show with no body, no WHIP and no frames yet reads as empty, with nothing measured and nothing zeroed", () => {
    const timing = readLoomTiming({ bus: {}, telemetry: {}, fps: () => 30, label: (nodeId) => nodeId });
    expect(timing.render).toMatchObject({ fps: 0, intervalMs: null, jitterMs: null, cpuMs: null, gpuMs: null, overBudget: 0, refreshMs: null, refreshes: null });
    expect(timing.bodies).toEqual([]);
    expect(timing.whip).toEqual([]);
  });
});

describe("the LOOM_TIMING line (T2032b)", () => {
  it("is one compact JSON object, its keys in a fixed order, with counts since the line before", async () => {
    const { bus, clock, reader, arrive, timeline, host } = await show();
    await arrive(1000, 10, 40);
    await arrive(1040, 11, 40);
    await arrive(1120, 13, 40); // 12 never came
    await arrive(1160, 14, 40, false); // held
    await arrive(1200, 15, 40);
    timeline.noteRefresh(1000 / 119.88);
    for (const at of [1100, 1116.6, 1133.2]) {
      timeline.noteFrame(at);
      timeline.noteCpu(2.26);
      timeline.noteGpu(at, 6.04, { "blur_glow:0": 2.44 });
    }
    loomTimingFor(bus).whip = () => [{
      nodeId: "w1", state: "live", kbps: 15800,
      timing: { drawnFps: 59.94, requestedFps: 30, sourceFps: 30, encodedFps: 29.96, sentFps: 29.96, droppedFps: 0.04, encodeMs: 3.21, limitation: "none", rttMs: 0.42, keyFrames: 2 },
    }];
    clock.t = 1210;
    reader.session.present(1210);
    const line = createTimingLine();
    const text = line(readLoomTiming(host), EPOCH + 5000);
    expect(text).not.toContain("\n");
    const first = JSON.parse(text) as Record<string, unknown>;
    const url = reader.url;
    expect(first).toEqual({
      v: 2, t: EPOCH + 5000, s: 5,
      // B333: the display to a hundredth of a hertz (119.88 is not 120), and both frames two refreshes long.
      render: { fps: 0.6, target: 60, int: [16.6, 16.6, 16.6], over: 0, hz: 119.88, ref: [0, 2, 0, 0], cpu: [2.3, 2.3, 2.3], gpu: [6, 6, 6], gpuLost: 0, top: [["blur_glow:0", 2.4]] },
      body: [{
        url, open: 1, fps: 1, int: [40, 80, 80], pull: [40, 1000, 1000], dec: [0, 0, 0], skip: 1, rep: 0, empty: 0, restart: 0,
        clock: "wall", age: [40, 40, 40], transport: [2, 2, 2], queue: [7, 7, 7], camera: [5, 5, 5], hmr: [31, 31, 31], compute: [21, 21, 21],
        nodes: [{ n: "body_a", trk: 1, mode: 3, held: 1, ext: 0, stall: 0, jump: 0, delay: 0, play: 10, age: 50 }],
      }],
      whip: [{ n: "whip_out", state: "live", drawn: 59.9, req: 30, src: 30, enc: 30, sent: 30, drop: 0, encMs: 3.2, lim: "none", rtt: 0.4, kbps: 15800, key: 2 }],
    });
    // THE ORDER, which `toEqual` does not see: a log is read down a column.
    expect(Object.keys(first)).toEqual(["v", "t", "s", "render", "body", "whip"]);
    expect(Object.keys(first["render"] as object)).toEqual(["fps", "target", "int", "over", "hz", "ref", "cpu", "gpu", "gpuLost", "top"]);
    const body = (first["body"] as Array<Record<string, unknown>>)[0]!;
    expect(Object.keys(body)).toEqual([
      "url", "open", "fps", "int", "pull", "dec", "skip", "rep", "empty", "restart", "clock", "age", "transport", "queue", "camera", "hmr", "compute", "nodes",
    ]);
    expect(Object.keys((body["nodes"] as object[])[0]!)).toEqual(["n", "trk", "mode", "held", "ext", "stall", "jump", "delay", "play", "age"]);
    expect(Object.keys((first["whip"] as object[])[0]!)).toEqual(["n", "state", "drawn", "req", "src", "enc", "sent", "drop", "encMs", "lim", "rtt", "kbps", "key"]);

    // Four seconds later, two more frames and one more skip: the counts are that interval's, not the show's.
    await arrive(5200, 16, 40);
    await arrive(5280, 18, 40);
    clock.t = 5290;
    const second = JSON.parse(line(readLoomTiming(host), EPOCH + 9000)) as { s: number; body: Array<{ fps: number; skip: number; nodes: Array<{ held: number }> }> };
    expect(second.s).toBe(4);
    expect(second.body[0]).toMatchObject({ fps: 0.5, skip: 1 });
    expect(second.body[0]!.nodes[0]!.held).toBe(0);
  });
});

describe("the page's half of the timing line (T2032b)", () => {
  const timers = () => {
    const set: Array<{ run: () => void; ms: number }> = [];
    let cleared = 0;
    return { set, cleared: () => cleared, api: { setInterval: (run: () => void, ms: number) => set.push({ run, ms }), clearInterval: () => { cleared += 1; } } };
  };

  it("asks once, and with the line off sets no timer and sends nothing", async () => {
    const sent: string[] = [];
    const host: DesktopTimingHost = { enabled: () => Promise.resolve(false), line: (text) => { sent.push(text); return Promise.resolve(); } };
    const clock = timers();
    startDesktopTiming(host, () => "{}", 5000, clock.api);
    await Promise.resolve();
    await Promise.resolve();
    expect(clock.set).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("with the line on sends what it reads every five seconds, until it is stopped", async () => {
    const sent: string[] = [];
    const host: DesktopTimingHost = { enabled: () => Promise.resolve(true), line: (text) => { sent.push(text); return Promise.resolve(); } };
    const clock = timers();
    let count = 0;
    const stop = startDesktopTiming(host, () => `{"n":${String((count += 1))}}`, 5000, clock.api);
    await Promise.resolve();
    await Promise.resolve();
    expect(clock.set.map((timer) => timer.ms)).toEqual([5000]);
    clock.set[0]!.run();
    clock.set[0]!.run();
    expect(sent).toEqual(['{"n":1}', '{"n":2}']);
    stop();
    expect(clock.cleared()).toBe(1);
  });
});
