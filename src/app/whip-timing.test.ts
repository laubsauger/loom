import { describe, expect, it } from "vitest";
import { createPacedGate } from "@runtime/backend/frame-pacing.ts";
import { createCapturePacer, createWhipPublisher } from "./whip-publisher.ts";
import type { WhipPublisherDeps } from "./whip-publisher.ts";

/**
 * T2032b — a WHIP Out that sends 30 frames a second and one that is handed 30 and encodes
 * 22 look the same in its status line until somebody reads the counters. This scripts the
 * peer's statistics report at two moments and reads the session's timing: the rates must be
 * the DIFFERENCE over the interval, and what the browser does not report must read null.
 */

type Stat = Record<string, unknown>;

/** A live session whose `getStats` answers what the test sets, on a clock the test sets. */
async function liveSession() {
  const clock = { t: 0 };
  const report = { entries: [] as Stat[] };
  let connect: () => void = () => {};
  const peer = {
    connectionState: "new",
    iceGatheringState: "complete",
    localDescription: { sdp: "v=0 offer" },
    addTransceiver: () => ({ sender: { getParameters: () => ({}), setParameters: () => Promise.resolve() }, setCodecPreferences: () => {} }),
    addEventListener: (type: string, listener: () => void) => {
      if (type === "connectionstatechange") connect = () => { peer.connectionState = "connected"; listener(); };
    },
    createOffer: () => Promise.resolve({ type: "offer", sdp: "v=0 offer" }),
    setLocalDescription: () => Promise.resolve(),
    setRemoteDescription: () => Promise.resolve(),
    close: () => {},
    getStats: () => Promise.resolve(new Map(report.entries.map((entry) => [String(entry["id"]), entry]))),
  };
  const deps: WhipPublisherDeps = {
    createPeer: () => peer as unknown as RTCPeerConnection,
    capabilities: () => [{ mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "packetization-mode=1;profile-level-id=42e01f" }],
    fetch: (() => Promise.resolve(new Response("v=0 answer", { status: 201, headers: { location: "/loom/whip/s" } }))) as typeof fetch,
    setTimeout: () => null,
    clearTimeout: () => {},
    now: () => clock.t,
  };
  const stream = { getVideoTracks: () => [{ contentHint: "" }], getAudioTracks: () => [] } as unknown as MediaStream;
  const publisher = createWhipPublisher({ url: "http://127.0.0.1:8889/loom/whip", stream, kbps: 6000, profile: "42e0", keyFrameSeconds: 0, onChange: () => {} }, deps);
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  connect();
  return { publisher, clock, report };
}

const outbound = (fields: Stat): Stat => ({ id: "out", type: "outbound-rtp", kind: "video", ...fields });

describe("a WHIP session's timing (T2032b)", () => {
  it("is what the counters moved by over the interval: requested, handed over, encoded, sent, dropped, and the encoder's time a frame", async () => {
    const { publisher, clock, report } = await liveSession();
    expect(publisher.state).toBe("live");
    report.entries = [
      outbound({ framesEncoded: 1000, framesSent: 1000, totalEncodeTime: 4, keyFramesEncoded: 3, bytesSent: 0, qualityLimitationReason: "none" }),
      { id: "src", type: "media-source", kind: "video", frames: 1200 },
    ];
    clock.t = 10_000;
    await publisher.sample(500, 700);
    // One sample is a starting point, not a rate.
    expect(publisher.timing).toBeNull();

    // Two seconds later: 60 frames asked for and handed over, 44 encoded in 0.22 s of encoder time, 42 sent.
    report.entries = [
      outbound({ framesEncoded: 1044, framesSent: 1042, totalEncodeTime: 4.22, keyFramesEncoded: 4, bytesSent: 0, qualityLimitationReason: "cpu" }),
      { id: "src", type: "media-source", kind: "video", frames: 1260 },
      { id: "rin", type: "remote-inbound-rtp", kind: "video", roundTripTime: 0.012 },
      { id: "pair", type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.003 },
    ];
    clock.t = 12_000;
    // The loop drew 120 frames into the canvas in those two seconds: 60 a second, thinned to 30.
    await publisher.sample(560, 820);
    expect(publisher.timing).toMatchObject({ drawnFps: 60, requestedFps: 30, sourceFps: 30, encodedFps: 22, sentFps: 21, droppedFps: 8, limitation: "cpu", keyFrames: 1 });
    expect(publisher.timing?.encodeMs).toBeCloseTo(5, 9);
    // The receiver's own report of the round trip is preferred to the connection's.
    expect(publisher.timing?.rttMs).toBeCloseTo(12, 9);
  });

  it("reads null, not zero, for what the report does not carry, and falls back to the connection's round trip", async () => {
    const { publisher, clock, report } = await liveSession();
    report.entries = [outbound({ framesEncoded: 10, framesSent: 10 })];
    clock.t = 1000;
    await publisher.sample();
    report.entries = [outbound({ framesEncoded: 40, framesSent: 40 }), { id: "pair", type: "candidate-pair", nominated: true, state: "succeeded", currentRoundTripTime: 0.003 }];
    clock.t = 2000;
    await publisher.sample();
    expect(publisher.timing).toEqual({
      drawnFps: null, requestedFps: null, sourceFps: null, encodedFps: 30, sentFps: 30, droppedFps: null, encodeMs: null, limitation: "", rttMs: 3, keyFrames: 0,
    });
  });
});

/**
 * T2061b — THE FRAMES A VIEWER OF THE STREAM GETS. The show machine handed its encoder 19 to
 * 25 frames a second of the 30 it asked for, for a second in every 16.7, with nothing
 * dropped anywhere: the requests ran on a clock of their own beside the loop's. Here a
 * display's refreshes drive the real loop gate (`frame-pacing.ts`) and the real capture
 * pacer, and a canvas track stands between them as a browser's does: a request is answered
 * by the next draw of the canvas, and two requests before one draw are one. What is asserted
 * is which of the frames the loop drew reached the encoder.
 */
function streamOf(options: { hz: number; seconds: number; loopFps: number; frameRate: number; pumpFirst: boolean; reports?: boolean; still?: readonly [number, number] }) {
  const { hz, seconds, loopFps, frameRate, pumpFirst } = options;
  const loop = createPacedGate();
  const pacer = createCapturePacer(frameRate);
  const period = 1000 / hz;
  let drawn = 0;
  let lastDrawAt: number | null = null;
  let requested = 0;
  let pending = false;
  /** The frames (by their number among the frames drawn) the encoder was handed. */
  const captured: number[] = [];
  for (let tick = 0; tick < Math.round(seconds * hz); tick += 1) {
    const frameTime = 1000 + tick * period;
    // The callback runs a little after its refresh, never the same little.
    const now = frameTime + 0.6 + ((tick * 7919) % 100) / 100;
    let drew = false;
    const pump = (): void => {
      const report = options.reports === false ? undefined : { frames: drawn, at: lastDrawAt };
      if (!pacer.due(report, frameTime, loopFps)) return;
      pending = true;
      requested += 1;
    };
    const render = (): void => {
      if (!loop.due(now, 1000 / loopFps)) return;
      // A still picture: the loop has nothing new to draw into the canvas.
      if (options.still !== undefined && frameTime >= options.still[0] && frameTime < options.still[1]) return;
      drawn += 1;
      lastDrawAt = now;
      drew = true;
    };
    if (pumpFirst) pump();
    render();
    if (!pumpFirst) pump();
    // The browser, at the end of the frame: a canvas that was drawn answers a request.
    if (drew && pending) {
      captured.push(drawn);
      pending = false;
    }
  }
  const gaps = new Map<number, number>();
  captured.slice(1).forEach((frame, index) => gaps.set(frame - (captured[index] as number), (gaps.get(frame - (captured[index] as number)) ?? 0) + 1));
  return { drawn, requested, captured: captured.length, gaps: Object.fromEntries([...gaps].sort((a, b) => a[0] - b[0])) };
}

describe("which of the loop's frames a WHIP stream takes (T2061b)", () => {
  it.each([[true], [false]])("a 30 fps stream of a 30 fps loop on a 59.94 Hz display, twenty minutes: every frame drawn is handed over, one for one (pump before the loop: %s)", (pumpFirst) => {
    const result = streamOf({ hz: 59.94, seconds: 1200, loopFps: 30, frameRate: 30, pumpFirst });
    expect(result.drawn).toBeGreaterThan(35_990);
    // No frame the loop drew is skipped by the stream: consecutive frames, the whole run.
    expect(result.gaps).toEqual({ 1: result.captured - 1 });
    // And none is asked for twice: a request that meets no draw of its own is a frame the
    // statistics count as asked for and never handed over.
    expect(result.drawn - result.captured).toBeLessThanOrEqual(1);
    expect(Math.abs(result.requested - result.drawn)).toBeLessThanOrEqual(1);
  });

  it("a 30 fps stream of a 60 fps loop takes exactly every second frame", () => {
    const result = streamOf({ hz: 60, seconds: 300, loopFps: 60, frameRate: 30, pumpFirst: true });
    expect(result.gaps).toEqual({ 2: result.captured - 1 });
    expect(Math.abs(result.captured - 30 * 300)).toBeLessThanOrEqual(2);
  });

  it("a 25 fps stream of a 60 fps loop takes frames two and three apart, 25 a second", () => {
    const result = streamOf({ hz: 60, seconds: 300, loopFps: 60, frameRate: 25, pumpFirst: false });
    expect(Object.keys(result.gaps)).toEqual(["2", "3"]);
    expect(Math.abs(result.captured - 25 * 300)).toBeLessThanOrEqual(2);
  });

  it("asks for nothing while the loop draws nothing: a still picture is not a frame asked for and lost", () => {
    // Ten seconds, the middle four of them still.
    const moving = streamOf({ hz: 60, seconds: 10, loopFps: 30, frameRate: 30, pumpFirst: true });
    const still = streamOf({ hz: 60, seconds: 10, loopFps: 30, frameRate: 30, pumpFirst: true, still: [4000, 8000] });
    expect(moving.requested - still.requested).toBeGreaterThanOrEqual(119);
    expect(Math.abs(still.requested - still.drawn)).toBeLessThanOrEqual(1);
    expect(still.drawn - still.captured).toBeLessThanOrEqual(1);
  });

  it("from a backend whose presentations report nothing, asks at the Frame rate on the display's ticks", () => {
    const result = streamOf({ hz: 60, seconds: 60, loopFps: 30, frameRate: 30, pumpFirst: true, reports: false });
    expect(Math.abs(result.requested - 30 * 60)).toBeLessThanOrEqual(2);
  });
});
