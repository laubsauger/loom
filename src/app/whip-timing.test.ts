import { describe, expect, it } from "vitest";
import { createWhipPublisher } from "./whip-publisher.ts";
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
    await publisher.sample(500);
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
    await publisher.sample(560);
    expect(publisher.timing).toMatchObject({ requestedFps: 30, sourceFps: 30, encodedFps: 22, sentFps: 21, droppedFps: 8, limitation: "cpu", keyFrames: 1 });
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
      requestedFps: null, sourceFps: null, encodedFps: 30, sentFps: 30, droppedFps: null, encodeMs: null, limitation: "", rttMs: 3, keyFrames: 0,
    });
  });
});
