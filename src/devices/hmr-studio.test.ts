import { afterEach, describe, expect, it } from "vitest";

import { BODY_HEADER_WORDS, bodyAdjacency } from "../points/body-stream.ts";
import { createHmrBodySession, createHmrStudioClient, type HmrStudioClient } from "./hmr-studio.ts";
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
  const before = on.fake.pulls();
  await on.fake.send(persons);
  // The client pulls again only after it has handled the frame: one request outstanding.
  await until(() => on.fake.pulls() === before + 1, "the pull after a frame");
}

const header = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (index: number) => view.getUint32(index * 4, true);
  const float = (index: number) => view.getFloat32(index * 4, true);
  return { seq: word(0), motion: word(1), generation: word(2), interval: float(3), anchor: [float(4), float(5), float(6)], vertices: word(7), joints: word(8) };
};

const payload = (bytes: Uint8Array): number[] =>
  Array.from(new Float32Array(bytes.buffer.slice(bytes.byteOffset + BODY_HEADER_WORDS * 4, bytes.byteOffset + bytes.byteLength)));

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

  it("raises motion and generation on a new track and on a person found again, generation alone on a capture", async () => {
    const clock = { t: 0 };
    const on = await connected(clock);
    const person = (trackId: number, lift = 0): FakePerson => ({ trackId, joints: JOINTS, vertices: quad(lift) });
    await deliver(on, [person(1)]);
    await deliver(on, [person(1, 0.5)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 2, motion: 1, generation: 1 });

    await deliver(on, [person(2)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 3, motion: 2, generation: 2 });

    // Nobody: the sample is HELD (same bytes, same id) and the channel says stale.
    await deliver(on, []);
    expect(on.client.session.newest()?.frameId).toBe(3);
    expect(on.client.session.channels()).toMatchObject({ tracked: 0, persons: 0, trackId: 2 });
    await deliver(on, [person(2)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 4, motion: 3, generation: 3 });

    // A depth-empty is a stall: held, and found again is a discontinuity.
    await on.fake.sendEmpty();
    await until(() => on.client.session.channels().tracked === 0, "the stall");
    await deliver(on, [person(2)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 5, motion: 4, generation: 4 });

    on.client.session.capture();
    await deliver(on, [person(2, 0.25)]);
    expect(header(on.client.session.newest()!.bytes)).toMatchObject({ seq: 6, motion: 4, generation: 5 });
    expect(on.client.session.reference()?.frameId).toBe(2);
    expect(payload(on.client.session.reference()!.bytes)).toEqual([...JOINTS.flat(), ...quad(0.25).flat()]);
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
