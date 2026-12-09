import { describe, expect, it } from "vitest";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { WhipSectionView } from "@editor/inspector/whip-section.tsx";
import { createWhipProblems } from "./use-whip-outputs.ts";
import { createWhipPublisher, WHIP_RETRY_MS } from "./whip-publisher.ts";
import type { WhipPublisher, WhipPublisherDeps } from "./whip-publisher.ts";

/**
 * T2080b — A SHOW WHOSE WHIP SERVER IS DOWN MUST NOT RENDER THE APPLICATION EVERY RETRY.
 *
 * The warnings a WHIP Out raises are state of `App`, so a list that changes renders every
 * pane. A session that cannot reach its server is `retrying`, then `connecting` for the
 * length of the next attempt, then `retrying` again, every two seconds; the warning was
 * raised for `retrying` only, so it left and came back each time: 8 commits of 311 to 361
 * fibers in 10 s on the show document.
 *
 * A REAL publisher runs here against a server that is not there, and the list is asked for
 * at each of its state changes, as the pump does. What React compares is the array, so the
 * claim is its identity.
 */
const codec: RTCRtpCodec = { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" };

function world(reachable: () => boolean) {
  const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  const peers: Array<{ connect(): void }> = [];
  const deps: WhipPublisherDeps = {
    createPeer: () => {
      const listeners: Array<() => void> = [];
      const peer = {
        connectionState: "new",
        iceGatheringState: "complete",
        localDescription: { sdp: "v=0 offer" },
        addTransceiver: () => ({ sender: { getParameters: () => ({}), setParameters: () => Promise.resolve() }, setCodecPreferences: () => {} }),
        addEventListener: (type: string, listener: () => void) => { if (type === "connectionstatechange") listeners.push(listener); },
        createOffer: () => Promise.resolve({ type: "offer", sdp: "v=0 offer" }),
        setLocalDescription: () => Promise.resolve(),
        setRemoteDescription: () => Promise.resolve(),
        close: () => {},
      };
      peers.push({ connect: () => { peer.connectionState = "connected"; for (const listener of listeners) listener(); } });
      return peer as unknown as RTCPeerConnection;
    },
    capabilities: () => [codec],
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 200 }));
      return reachable()
        ? Promise.resolve(new Response("v=0 answer", { status: 201, headers: { location: "/loom/whip/session-1" } }))
        : Promise.reject(new TypeError("Failed to fetch"));
    }) as typeof fetch,
    setTimeout: (run, ms) => { const timer = { run, ms, cancelled: false }; timers.push(timer); return timer; },
    clearTimeout: (handle) => { (handle as { cancelled: boolean }).cancelled = true; },
    now: () => 0,
  };
  const stream = { getVideoTracks: () => [{ contentHint: "" }], getAudioTracks: () => [] } as unknown as MediaStream;
  const settle = async (): Promise<void> => { for (let index = 0; index < 20; index += 1) await Promise.resolve(); };
  const retry = (): void => { for (const timer of timers.splice(0)) if (!timer.cancelled && timer.ms === WHIP_RETRY_MS) timer.run(); else if (!timer.cancelled) timers.push(timer); };
  return { deps, stream, settle, retry, peers };
}

/** The view the pump writes for a session in this state (`use-whip-outputs.ts`, `publish`). */
const viewOf = (publisher: WhipPublisher): WhipSectionView => {
  const rest = { measured: null, hasToken: false, tokenInClear: false };
  if (publisher.state === "retrying") return { state: "retrying", message: `${publisher.error} Trying again every 2 s.`, ...rest };
  if (publisher.state === "live") return { state: "live", message: "Live", ...rest };
  return { state: "connecting", message: "Connecting", ...rest };
};

/** One WHIP Out, its session, and every list the pump would have handed React. */
function session(reachable: () => boolean) {
  const { deps, stream, settle, retry, peers } = world(reachable);
  const problemsOf = createWhipProblems();
  const lists: Array<readonly RuntimeDiagnostic[]> = [];
  const states: string[] = [];
  let publisher: WhipPublisher | null = null;
  const publish = (): void => {
    if (publisher === null) return;
    states.push(publisher.state);
    lists.push(problemsOf([{ id: "whip1", view: viewOf(publisher), session: publisher }]));
  };
  publisher = createWhipPublisher({ url: "http://127.0.0.1:8889/loom/whip", stream, kbps: 6000, profile: "42e0", keyFrameSeconds: 0, onChange: publish }, deps);
  publish();
  return { lists, states, settle, retry, peers, problemsOf, publisher, stop: () => publisher?.stop() };
}

describe("a WHIP Out's warning while its server is down (T2080b)", () => {
  it("is one array for as long as the retries fail, through every attempt", async () => {
    const t = session(() => false);
    await t.settle();
    const first = t.lists.at(-1)!;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ nodeId: "whip1", severity: "warning", code: "whip.output" });
    expect(first[0]?.message).toContain("Could not reach http://127.0.0.1:8889");
    const from = t.lists.length;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      t.retry();
      await t.settle();
    }
    // The session did alternate: each attempt is a `connecting` between two `retrying`.
    expect(t.states.slice(from)).toEqual(Array.from({ length: 5 }, () => ["connecting", "retrying"]).flat());
    // And every list handed over in that time is the first one: nothing for React to render.
    expect(t.lists.slice(from).every((list) => list === first)).toBe(true);
    t.stop();
  });

  it("a first attempt, which has failed at nothing yet, raises no warning", () => {
    const t = session(() => false);
    expect(t.states).toEqual(["connecting"]);
    expect(t.lists[0]).toEqual([]);
    t.stop();
  });

  it("is held through the attempt that succeeds, and leaves when the session goes live", async () => {
    let up = false;
    const t = session(() => up);
    await t.settle();
    expect(t.lists.at(-1)).toHaveLength(1);
    up = true;
    t.retry();
    await t.settle();
    // Held while the attempt runs: the server has not answered for a picture yet.
    expect(t.publisher.state).toBe("connecting");
    expect(t.lists.at(-1)).toHaveLength(1);
    t.peers.at(-1)?.connect();
    expect(t.publisher.state).toBe("live");
    expect(t.lists.at(-1)).toEqual([]);
    t.stop();
  });

  it("is replaced when the reason changes, and is not carried over to another session of the node", () => {
    const problemsOf = createWhipProblems();
    const rest = { measured: null, hasToken: false, tokenInClear: false };
    const one = {};
    const refused = problemsOf([{ id: "whip1", session: one, view: { state: "retrying", message: "The server answered 401.", ...rest } }]);
    const unreachable = problemsOf([{ id: "whip1", session: one, view: { state: "retrying", message: "Could not reach the server.", ...rest } }]);
    expect(unreachable).not.toBe(refused);
    expect(unreachable[0]?.message).toBe("Could not reach the server.");
    // The Server was edited: a new session, connecting for the first time, has failed at nothing.
    expect(problemsOf([{ id: "whip1", session: {}, view: { state: "connecting", message: "Connecting", ...rest } }])).toEqual([]);
  });

  it("still raises what it raised for a refusal, a take and a hidden tab", () => {
    const problemsOf = createWhipProblems();
    const rest = { measured: null, hasToken: false, tokenInClear: false };
    for (const state of ["refused", "paused", "frozen"] as const) {
      expect(problemsOf([{ id: "whip1", session: null, view: { state, message: `why ${state}`, ...rest } }])).toEqual([
        { nodeId: "whip1", severity: "warning", code: "whip.output", message: `why ${state}` },
      ]);
    }
    expect(problemsOf([{ id: "whip1", session: null, view: { state: "off", message: "Off.", ...rest } }])).toEqual([]);
  });
});
