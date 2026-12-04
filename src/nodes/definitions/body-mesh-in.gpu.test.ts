import { afterEach, describe, expect, it } from "vitest";

import { scratchResourceId } from "../../compiler/resources.ts";
import type { PlayoutSettings } from "../../devices/body-playout.ts";
import { DEFAULT_SMOOTHING, smoothingFromParameters } from "../../devices/body-smoothing.ts";
import { createTakePlayer, createTakeRecorder, readTake, type BodyTake } from "../../devices/body-take.ts";
import { bodySourceFeeds, createHmrStudioClient, type BodySourceKey, type HmrStudioClient } from "../../devices/hmr-studio.ts";
import { startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "../../devices/hmr-studio.fixture.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import type { GraphNode } from "../../domain/types/graph.ts";
import { BODY_JOINT_ATTRIBUTES, BODY_POINT_ATTRIBUTES, bodySourceIdsFor } from "../../points/body-stream.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { BODY_MESH_KEYS } from "./body-mesh-in.ts";
import { compileCurveGraph, curveEdge, curveGraph, curveNode, drawnTo } from "./curve-test-support.ts";
import { sprinkleAttributes } from "./point-sprinkle.ts";
import { pointStorageId } from "./point-storage.ts";
import { pointRegionSlice } from "./test-support.ts";

/**
 * T1891b, T1922b — Body Mesh In on a real device, fed by the REAL client over a REAL socket
 * from a fake HMR Studio (`devices/hmr-studio.fixture.ts`): the literal path a live body takes,
 * from the bridge's bytes to the pointset a Sprinkle and a renderer read. Read back exactly
 * (§V147): every coordinate and every clock reading below is a short binary fraction, so the
 * placement, the playout's mix and the normals' cross products are exact in f32.
 *
 * The clock: arrivals are stamped on the client's clock (`clock.arrival`, ms); a frame is
 * presented at `clock.present` (ms, the same clock). That is what the app hands the sources:
 * `performance.now()` for both.
 */

type Vec3 = readonly [number, number, number];

/** A unit square in z = 0, wound counter-clockwise seen from +Z, as two triangles. */
const FACES = [0, 1, 2, 0, 2, 3];
const quad = (dx = 0, dy = 0): Vec3[] => [[dx, dy, 0], [1 + dx, dy, 0], [1 + dx, 1 + dy, 0], [dx, 1 + dy, 0]];
const JOINTS: Vec3[] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];
const BODY = "body_test";
const SPRINKLE_COUNT = 64;
/** The fake stream's period: 1/32 s. */
const PERIOD = 31.25;

interface Read {
  readonly position: number[][];
  readonly normal: number[][];
  readonly rest: number[][];
  readonly restNormal: number[][];
  readonly jointPosition: number[][];
  readonly jointRest: number[][];
  /** T1996b: m/s. */
  readonly velocity: number[][];
  readonly jointVelocity: number[][];
  /** Sprinkle's binding: triangle number and its three vertex slots, per point. */
  readonly prim: number[][];
  readonly sprinkled: number[][];
}

interface Stage {
  readonly fake: FakeHmrStudio;
  readonly client: HmrStudioClient;
  /** The client's clock, in milliseconds: when a sample arrives, when a frame is presented. */
  readonly clock: { arrival: number; present: number };
  /** Compiles the graph around Body Mesh In `node` (default the live one). */
  build(parameters?: Record<string, unknown>, node?: string): Promise<void>;
  /** T1922b: feeds Body Mesh In `node` from a take, as the hosts do (`createTakePlayer`). */
  feedTake(node: string, take: BodyTake, playout: PlayoutSettings): void;
  /** Sends one frame and waits until the client has taken it. */
  deliver(persons: FakePerson[]): Promise<void>;
  /** Delivers one frame of each of these bodies, one period apart from `start` (ms). */
  stream(start: number, bodies: Vec3[][], trackId?: number): Promise<void>;
  /** Renders one frame presented at this time (ms on the client's clock), at this absolute clock (s). */
  frame(presentMs: number, absTimeSeconds?: number): void;
  read(node?: string): Promise<Read>;
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

const rows = (floats: Float32Array, count: number, size: number, stride = 4): number[][] =>
  Array.from({ length: count }, (_, index) => Array.from(floats.subarray(index * stride, index * stride + size)));

async function onStage(): Promise<Stage> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  cleanup.push(() => backend.dispose());
  const errors: string[] = [];
  backend.onDiagnostic((entry) => {
    if (entry.severity !== "info") errors.push(`${entry.code}: ${entry.message}`);
  });
  await backend.initialize({});
  const fake = await startFakeHmrStudio({ faces: FACES });
  cleanup.push(() => fake.close());
  const clock = { arrival: 0, present: 0 };
  const client = createHmrStudioClient({ url: fake.url, now: () => clock.arrival });
  cleanup.push(() => client.close());
  // The first pull follows the model's triangles (ready).
  await fake.waitForPulls(1);
  // The app's wiring, minus its size gate: this graph is built at the stream's size.
  const ids = bodySourceIdsFor(BODY);
  const feeds = bodySourceFeeds(client.session, () => clock.present);
  for (const key of Object.keys(feeds) as BodySourceKey[]) backend.registerMediaSource(ids[key], { currentFrame: (frame) => feeds[key](frame) });

  let compiled: Awaited<ReturnType<typeof backend.compile>> | undefined;
  let frameIndex = 0;
  const stage: Stage = {
    fake,
    client,
    clock,
    async build(parameters = {}, BODY_NODE = BODY) {
      const BODY = BODY_NODE;
      const sink = drawnTo("sprinkle_roots", SPRINKLE_COUNT);
      const nodes: GraphNode[] = [
        curveNode(BODY, "bodyMeshIn", { vertices: 4, triangles: 2, joints: "0:a 1:b 2:c", recenter: "off", ...parameters }),
        curveNode("sprinkle_roots", "pointSprinkle", { count: SPRINKLE_COUNT, seed: 3 }),
        curveNode("points_joints", "renderPoints", { count: 3, sizePixels: 1 }),
        ...sink.nodes,
      ];
      const plan = compileCurveGraph(
        curveGraph(nodes, [curveEdge([BODY, "out"], ["sprinkle_roots", "points"]), curveEdge([BODY, "joints"], ["points_joints", "points"]), ...sink.edges]),
        16,
        // The joints' draw is kept by a preview, as an inspector's would keep it.
        [{ nodeId: "points_joints", portId: "out" }],
      );
      const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
      if (refused.length > 0) throw new Error(`the graph did not compile: ${refused.join(" | ")}`);
      compiled = await backend.compile(plan);
      // The node's Interpolate and Delay reach the session as the app hands them over; its
      // Smoothing (T1996b) only where a test asks for it, so the exact cases stay exact.
      const delay = parameters["delay"];
      client.session.configure({
        interpolate: parameters["interpolate"] !== false,
        delayMs: typeof delay === "number" ? delay * 1000 : 0,
        ...(parameters["smoothing"] === undefined ? {} : { smoothing: smoothingFromParameters(parameters) }),
      });
    },
    feedTake(node, take, playout) {
      const player = createTakePlayer(take, { playout });
      const takeFeeds = player.feeds(() => ({ speed: 1, offsetSeconds: 0, loop: false }));
      const takeIds = bodySourceIdsFor(node);
      for (const key of Object.keys(takeFeeds) as BodySourceKey[]) backend.registerMediaSource(takeIds[key], { currentFrame: (frame) => takeFeeds[key](frame) });
    },
    async deliver(persons) {
      const before = fake.pulls();
      await fake.send(persons);
      await fake.waitForPulls(before + 1);
    },
    async stream(start, bodies, trackId = 1) {
      for (const [index, vertices] of bodies.entries()) {
        clock.arrival = start + index * PERIOD;
        await stage.deliver([person(vertices, trackId)]);
      }
    },
    frame(presentMs, absTimeSeconds) {
      if (compiled === undefined) throw new Error("build first");
      clock.present = presentMs;
      backend.render(compiled, {
        frame: frameFromClock({
          timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "realtime", randomSeed: 7, fps: 60,
          absTimeSeconds: absTimeSeconds ?? frameIndex / 60, absFrameIndex: frameIndex,
        }),
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [16, 16],
      });
      frameIndex += 1;
      if (errors.length > 0) throw new Error(`the device refused the frame: ${errors.join(" | ")}`);
    },
    async read(node = BODY) {
      const points = await backend.readBuffer(scratchResourceId(node, BODY_MESH_KEYS.points));
      const joints = await backend.readBuffer(scratchResourceId(node, BODY_MESH_KEYS.joints));
      const sprinkle = await backend.readBuffer(pointStorageId("sprinkle_roots"));
      const region = (raw: ArrayBuffer, schema: typeof BODY_POINT_ATTRIBUTES, count: number, name: string) =>
        rows(pointRegionSlice(raw, schema, count, name).floats, count, 3);
      const schema = sprinkleAttributes([]);
      return {
        position: region(points, BODY_POINT_ATTRIBUTES, 4, "position"),
        normal: region(points, BODY_POINT_ATTRIBUTES, 4, "normal"),
        rest: region(points, BODY_POINT_ATTRIBUTES, 4, "rest"),
        restNormal: region(points, BODY_POINT_ATTRIBUTES, 4, "restNormal"),
        jointPosition: region(joints, BODY_JOINT_ATTRIBUTES, 3, "position"),
        jointRest: region(joints, BODY_JOINT_ATTRIBUTES, 3, "rest"),
        velocity: region(points, BODY_POINT_ATTRIBUTES, 4, "velocity"),
        jointVelocity: region(joints, BODY_JOINT_ATTRIBUTES, 3, "velocity"),
        prim: rows(pointRegionSlice(sprinkle, schema, SPRINKLE_COUNT, "prim").words as unknown as Float32Array, SPRINKLE_COUNT, 4),
        sprinkled: rows(pointRegionSlice(sprinkle, schema, SPRINKLE_COUNT, "position").floats, SPRINKLE_COUNT, 3),
      };
    },
  };
  return stage;
}

const person = (vertices: Vec3[], trackId = 1, joints: Vec3[] = JOINTS): FakePerson => ({ trackId, joints, vertices });
const flat = (list: ReadonlyArray<Vec3>): number[][] => list.map((entry) => [...entry]);
const shifted = (list: ReadonlyArray<Vec3>, by: Vec3): number[][] => list.map((entry) => entry.map((value, axis) => value + by[axis]!));
/** Four samples lifted 0, 0.5, 1, 1.5: one per period. */
const RISING = [quad(0, 0), quad(0, 0.5), quad(0, 1), quad(0, 1.5)];

describe("Body Mesh In on Dawn, fed over a socket (T1891b, T1922b)", () => {
  it("publishes the posed vertices, their normals, the reference and the joints exactly as sent, and the triangles reach a Sprinkle", async () => {
    const stage = await onStage();
    await stage.build();
    await stage.deliver([person(quad())]);
    stage.frame(1000);
    const read = await stage.read();
    expect(read.position).toEqual(flat(quad()));
    // Counter-clockwise seen from +Z: every normal is +Z, the posed one and the reference's.
    expect(read.normal).toEqual(Array(4).fill([0, 0, 1]));
    expect(read.rest).toEqual(flat(quad()));
    expect(read.restNormal).toEqual(Array(4).fill([0, 0, 1]));
    expect(read.jointPosition).toEqual(flat(JOINTS));
    expect(read.jointRest).toEqual(flat(JOINTS));
    // The Sprinkle bound to the streamed triangles: each point names a real triangle's corners
    // and lies on the square; both triangles (equal areas) get points.
    for (const prim of read.prim) expect(prim.slice(0, 3)).toEqual(FACES.slice(prim[3]! * 3, prim[3]! * 3 + 3));
    expect(new Set(read.prim.map((prim) => prim[3]))).toEqual(new Set([0, 1]));
    for (const point of read.sprinkled) {
      expect(point[2]).toBe(0);
      expect(Math.min(point[0]!, point[1]!)).toBeGreaterThanOrEqual(0);
      expect(Math.max(point[0]!, point[1]!)).toBeLessThanOrEqual(1);
    }
  });

  it("plays the stream out Delay behind the presentation time, mixed between the two samples around that moment", async () => {
    const stage = await onStage();
    // Delay two periods: 62.5 ms.
    await stage.build({ delay: 0.0625 });
    await stage.stream(0, RISING);
    // Presented at 140.625: the body as at 78.125, half way from the third sample (62.5, lift 1)
    // to the fourth (93.75, lift 1.5). The frame does not care which samples arrived when.
    stage.frame(140.625);
    let read = await stage.read();
    expect(read.position).toEqual(flat(quad(0, 1.25)));
    // Every sample carried the same joints: mixed, they stay where they are.
    expect(read.jointPosition).toEqual(flat(JOINTS));
    // A quarter period later, three quarters of the way.
    stage.frame(148.4375);
    expect((await stage.read()).position).toEqual(flat(quad(0, 1.375)));
    // Earlier than the newest pair: the second and third samples, a quarter of the way.
    stage.frame(132.8125 - 31.25);
    read = await stage.read();
    expect(read.position).toEqual(flat(quad(0, 0.625)));
    expect(stage.client.session.channels()).toMatchObject({ delayMs: 62.5, playout: 1, intervalMs: PERIOD });
  });

  it("is smooth when the frames and the samples share a rate: every frame moves the same step", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    // The stream at 32 Hz, the frames at 32 Hz offset by a quarter period: the case where a
    // glide from the frame that SAW a sample stood still on every frame (T1922b's stutter).
    const lifts: number[] = [];
    await stage.stream(0, [quad(0, 0), quad(0, 0.5), quad(0, 1)]);
    for (let index = 3; index < 8; index += 1) {
      stage.clock.arrival = index * PERIOD;
      await stage.deliver([person(quad(0, index * 0.5))]);
      stage.frame(index * PERIOD + PERIOD / 4);
      lifts.push((await stage.read()).position[0]![1]!);
    }
    const steps = lifts.slice(1).map((lift, index) => lift - lifts[index]!);
    expect(steps).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it("rides out a page that takes samples late: a body moving evenly moves evenly on every frame", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    // A body rising evenly, 1/32 a period, whose samples the page took up to 16 ms late (the
    // spread measured against HMR Studio's replay with a busy main thread). The frames are even.
    const late = [0, 12, 3, 0, 15, 1, 16, 0, 4, 13, 0, 2, 16, 0, 9, 1, 0, 14, 2, 0];
    const lifts: number[] = [];
    for (let index = 0; index < 60; index += 1) {
      stage.clock.arrival = index * PERIOD + late[index % late.length]!;
      await stage.deliver([person(quad(0, index / 32))]);
      if (index >= 40) {
        stage.frame(index * PERIOD + PERIOD - 1);
        lifts.push((await stage.read()).position[0]![1]!);
      }
    }
    // Every frame a period after the last: every step a 32nd, to within a tenth of one, where the
    // arrivals alone would have put the steps anywhere from half to one and a half of it.
    const steps = lifts.slice(1).map((lift, index) => lift - lifts[index]!);
    for (const step of steps) expect(Math.abs(step - 1 / 32)).toBeLessThan(1 / 320);
    expect(stage.client.session.channels().playout).toBe(1);
  });

  it("extrapolates half a period past the newest sample when the next is late, then holds it, and says which", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    await stage.stream(0, RISING);
    // The newest (93.75, lift 1.5) is due at 156.25; a quarter period later, nothing after it.
    stage.frame(156.25 + 7.8125);
    expect((await stage.read()).position).toEqual(flat(quad(0, 1.625)));
    expect(stage.client.session.channels().playout).toBe(2);
    // A whole period late: extrapolated half a period, no further, and held there.
    stage.frame(156.25 + 31.25);
    expect((await stage.read()).position).toEqual(flat(quad(0, 1.75)));
    expect(stage.client.session.channels().playout).toBe(3);
  });

  it("never mixes across a discontinuity: the old pose holds until the new one is due, which then shows whole", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    await stage.stream(0, [quad(0, 0), quad(0, 0.5)]);
    // Another person in the first one's stead from 62.5, taken at 187.5, when the first has been
    // gone longer than four periods (T1949b).
    await stage.stream(62.5, Array.from({ length: 5 }, () => quad(3, 0)), 2);
    // At 234.375 the time shown is 171.875: between the first person's last sample and the
    // second person's first. Held, not mixed.
    stage.frame(234.375);
    expect((await stage.read()).position).toEqual(flat(quad(0, 0.5)));
    expect(stage.client.session.channels().generation).toBe(1);
    stage.frame(250);
    expect((await stage.read()).position).toEqual(flat(quad(3, 0)));
    // The generation channel changes on the frame the picture does.
    expect(stage.client.session.channels().generation).toBe(2);
  });

  it("glides across a two-frame dropout of the same person: the frames in the gap mix the held pose and the return, and generation stays (T1942b)", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    // Rising a 16th of a metre a period; missing from the frames at 125 and 156.25; back at 187.5.
    await stage.stream(0, [0, 1, 2, 3].map((index) => quad(0, index / 16)));
    for (const arrival of [125, 156.25]) {
      stage.clock.arrival = arrival;
      await stage.deliver([]);
    }
    expect(stage.client.session.channels()).toMatchObject({ tracked: 0, generation: 1 });
    // While they are missing the screen holds the last two samples extrapolated half a period:
    // lift 3.5/16.
    stage.frame(180);
    expect((await stage.read()).position).toEqual(flat(quad(0, 3.5 / 16)));
    stage.clock.arrival = 187.5;
    await stage.deliver([person(quad(0, 6 / 16))]);
    // T1995b: the glide starts from that held pose, kept as a bridge at the time shown when the
    // return arrived (125), and reaches the return (187.5, lift 6/16) a delay after it came. The
    // frame presented at the arrival shows what the frame before it showed: nothing jumps.
    stage.frame(187.5);
    expect((await stage.read()).position).toEqual(flat(quad(0, 3.5 / 16)));
    // Presented at 203.125: the body as at 140.625, a quarter of the way. Before T1942b it held
    // 3/16 here and snapped later; before T1995b it jumped from 3.5/16 to 4/16 at the arrival.
    stage.frame(203.125);
    expect((await stage.read()).position).toEqual(flat(quad(0, 4.125 / 16)));
    expect(stage.client.session.channels()).toMatchObject({ tracked: 1, generation: 1, playout: 1 });
    // Five eighths of the way, a quarter of the gap later.
    stage.frame(226.5625);
    expect((await stage.read()).position).toEqual(flat(quad(0, 5.0625 / 16)));
  });

  it("glides the same person back after seven lost frames half a metre on, at 3 m/s from the pose held on screen, and generation stays (T1995b)", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    // Rising a 32nd of a metre a period (1 m/s); nobody in the frames at 125 to 312.5 (seven, as
    // HMR Studio lost the person on its replay at 13.2 s); back at 343.75 at lift 18.5/32: 48 cm
    // from the held sample, past T1942b's 40 cm and four periods (75 cm allowed in eight).
    await stage.stream(0, [0, 1, 2, 3].map((index) => quad(0, index / 32)));
    for (let frame = 4; frame <= 10; frame += 1) {
      stage.clock.arrival = frame * PERIOD;
      await stage.deliver([]);
    }
    // Held on screen: the last two samples extrapolated half a period, lift 3.5/32.
    stage.frame(330);
    expect((await stage.read()).position).toEqual(flat(quad(0, 3.5 / 32)));
    stage.clock.arrival = 11 * PERIOD;
    await stage.deliver([person(quad(0, 18.5 / 32))]);
    expect(stage.client.session.channels()).toMatchObject({ tracked: 1, generation: 1 });
    // From the arrival the body glides the 15/32 m (47 cm) from the held pose at 3 m/s: 156.25 ms.
    // Every frame an eighth of that later moves an eighth of the way, and generation never rises.
    for (let eighth = 0; eighth <= 8; eighth += 1) {
      stage.frame(11 * PERIOD + (eighth * 156.25) / 8);
      expect((await stage.read()).position, `${eighth}/8 of the glide`).toEqual(flat(quad(0, (3.5 + (eighth * 15) / 8) / 32)));
      // Between the bridge and the return (the last eighth reaches it, the newest: extrapolating).
      expect(stage.client.session.channels()).toMatchObject({ generation: 1, playout: eighth < 8 ? 1 : 2 });
    }
  });

  it("publishes each point's velocity, mixed between the two samples as the pose is, and zero while a pose is held (T1996b)", async () => {
    const stage = await onStage();
    await stage.build({ delay: 0.0625 });
    // Lifted half a metre a period (1/32 s): 16 m/s, from the second sample on (the first is at rest).
    await stage.stream(0, RISING);
    const up = (speed: number): number[][] => Array(4).fill([0, speed, 0]);
    stage.frame(140.625);
    let read = await stage.read();
    expect(read.velocity).toEqual(up(16));
    // The joints did not move.
    expect(read.jointVelocity).toEqual(Array(3).fill([0, 0, 0]));
    // Half way from the first sample (at rest) to the second (16 m/s): 8.
    stage.frame(78.125);
    expect((await stage.read()).velocity).toEqual(up(8));
    // Extrapolating past the newest: it moves on at the newest's velocity.
    stage.frame(156.25 + 7.8125);
    expect((await stage.read()).velocity).toEqual(up(16));
    // Held (a period late, extrapolated as far as it goes): the body stands still, and says so.
    stage.frame(156.25 + 31.25);
    read = await stage.read();
    expect(read.position).toEqual(flat(quad(0, 1.75)));
    expect(read.velocity).toEqual(up(0));
    expect(stage.client.session.channels().playout).toBe(3);
  });

  it("takes the anchor's velocity away where Follow takes the anchor away, and turns the velocity with Turn (T1996b)", async () => {
    const stage = await onStage();
    // Walking along +x a metre a period: 32 m/s.
    await stage.build({ recenter: "follow", stagePoint: [0, 0, 0], delay: 0.0625 });
    await stage.stream(0, [quad(0, 0), quad(1, 0), quad(2, 0), quad(3, 0)]);
    stage.frame(140.625);
    // On the mark the body stands still: so does its velocity.
    expect((await stage.read()).velocity).toEqual(Array(4).fill([0, 0, 0]));
    await stage.build({ recenter: "reference", stagePoint: [0, 0, 0], delay: 0.0625 });
    stage.frame(140.625);
    expect((await stage.read()).velocity).toEqual(Array(4).fill([32, 0, 0]));
    // Turn 90 about the vertical: +X goes to −Z, the velocity with it.
    await stage.build({ recenter: "reference", stagePoint: [0, 0, 0], turn: 90, delay: 0.0625 });
    stage.frame(140.625);
    for (const vertex of (await stage.read()).velocity) [0, 0, -32].forEach((value, axis) => expect(vertex[axis]).toBeCloseTo(value, 4));
  });

  it("with Smoothing, a body holding still under HMR Studio's jitter barely trembles, and its velocity stays near zero (T1996b)", async () => {
    // The body stands still; each sample is off by up to 4 mm, the sign as a hash deals it.
    const jitter = (index: number): number => (((index * 2654435761) >>> 0) % 9 - 4) / 1024;
    const measure = async (smoothing: boolean): Promise<{ step: number; speed: number }> => {
      const stage = await onStage();
      await stage.build({ delay: 0.0625, smoothing });
      const steps: number[] = [];
      const speeds: number[] = [];
      let last: number | undefined;
      for (let index = 0; index < 48; index += 1) {
        stage.clock.arrival = index * PERIOD;
        await stage.deliver([person(quad(0, jitter(index)))]);
        if (index < 24) continue;
        stage.frame(index * PERIOD + PERIOD / 2);
        const read = await stage.read();
        const lift = read.position[0]![1]!;
        if (last !== undefined) steps.push(lift - last);
        last = lift;
        speeds.push(read.velocity[0]![1]!);
      }
      const rms = (values: number[]): number => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
      return { step: rms(steps), speed: rms(speeds) };
    };
    const raw = await measure(false);
    const smoothed = await measure(true);
    // Raw: millimetres from frame to frame, centimetres a second of false velocity.
    expect(raw.step).toBeGreaterThan(0.0015);
    expect(raw.speed).toBeGreaterThan(0.04);
    expect(smoothed.step).toBeLessThan(raw.step / 4);
    expect(smoothed.speed).toBeLessThan(raw.speed / 10);
  });

  it("with Interpolate off, every frame shows the newest sample as it landed", async () => {
    const stage = await onStage();
    await stage.build({ interpolate: false });
    await stage.stream(0, RISING);
    stage.frame(94);
    let read = await stage.read();
    expect(read.position).toEqual(flat(quad(0, 1.5)));
    // T1996b: a staircase, not a stall: the body moves at the newest sample's velocity (16 m/s up)
    // while the next sample is not overdue, and stands still once it is.
    expect(read.velocity).toEqual(Array(4).fill([0, 16, 0]));
    stage.frame(94 + 2 * PERIOD);
    read = await stage.read();
    expect(read.position).toEqual(flat(quad(0, 1.5)));
    expect(read.velocity).toEqual(Array(4).fill([0, 0, 0]));
  });

  it("holds the last pose, never zeros, when the person leaves, and says so", async () => {
    const stage = await onStage();
    await stage.build();
    await stage.deliver([person(quad(0, 0.5))]);
    stage.frame(1000);
    await stage.deliver([]);
    const before = stage.fake.pulls();
    await stage.fake.sendEmpty();
    await stage.fake.waitForPulls(before + 1);
    stage.frame(2000);
    stage.frame(3000);
    expect((await stage.read()).position).toEqual(flat(quad(0, 0.5)));
    expect(stage.client.session.channels()).toMatchObject({ tracked: 0, generation: 1, playout: 3 });
  });

  it("places the body: Reference puts the reference's middle on Stage Point and keeps the motion, Follow keeps it on the mark", async () => {
    const stage = await onStage();
    // The quad's middle (the anchor: no named hips, so the vertices' centroid) is (0.5, 0.5, 0).
    await stage.build({ recenter: "reference", stagePoint: [2, 0, -1], interpolate: false });
    await stage.deliver([person(quad())]);
    stage.frame(1);
    let read = await stage.read();
    // Height kept, x and z moved by (2 − 0.5, −1 − 0).
    expect(read.position).toEqual(shifted(quad(), [1.5, 0, -1]));
    expect(read.rest).toEqual(shifted(quad(), [1.5, 0, -1]));
    expect(read.jointPosition).toEqual(shifted(JOINTS, [1.5, 0, -1]));
    // The person walks a metre along +x: the body walks too, from where the reference put it.
    await stage.deliver([person(quad(1, 0))]);
    stage.frame(2);
    read = await stage.read();
    expect(read.position).toEqual(shifted(quad(1, 0), [1.5, 0, -1]));
    expect(read.rest).toEqual(shifted(quad(), [1.5, 0, -1]));

    await stage.build({ recenter: "follow", stagePoint: [2, 0, -1], interpolate: false });
    await stage.deliver([person(quad(1, 0))]);
    stage.frame(3);
    // Follow: this sample's middle (1.5, 0.5, 0) is on the mark.
    expect((await stage.read()).position).toEqual(shifted(quad(1, 0), [0.5, 0, -1]));

    // Turn 90 about the vertical: +X goes to −Z (to the rounding of cos 90° in f64 → f32).
    await stage.build({ recenter: "follow", stagePoint: [0, 0, 0], turn: 90, interpolate: false });
    await stage.deliver([person(quad())]);
    stage.frame(4);
    const turned = (await stage.read()).position;
    const expected = [[0, 0, 0.5], [0, 0, -0.5], [0, 1, -0.5], [0, 1, 0.5]];
    turned.forEach((vertex, index) => vertex.forEach((value, axis) => expect(value).toBeCloseTo(expected[index]![axis]!, 6)));
  });

  it("follows the mix of the two samples' middles with Follow while it plays out", async () => {
    const stage = await onStage();
    await stage.build({ recenter: "follow", stagePoint: [0, 0, 0], delay: 0.0625 });
    // Walking along +x a metre a period: the middle walks with it, so on the mark it stands still.
    await stage.stream(0, [quad(0, 0), quad(1, 0), quad(2, 0), quad(3, 0)]);
    stage.frame(140.625);
    expect((await stage.read()).position).toEqual(shifted(quad(), [-0.5, 0, 0]));
  });

  it("says where the body is drawn: x, y, z are the middle of the body the frame draws, roomX, roomY, roomZ its middle before placement (T2030b)", async () => {
    const stage = await onStage();
    // The anchor is the quad's middle (no named hips): the middle of the four drawn vertices is where it was put.
    const middle = (read: Read): number[] => [0, 1, 2].map((axis) => read.position.reduce((sum, vertex) => sum + vertex[axis]!, 0) / 4);
    await stage.build({ recenter: "reference", stagePoint: [2, 0.25, -1], turn: 180, delay: 0.0625 });
    // Walking left a quarter of a metre a period; the frame shows the even mix of samples 2 and 3.
    await stage.stream(0, [quad(0, 0), quad(-0.25, 0), quad(-0.5, 0), quad(-0.75, 0)]);
    stage.frame(140.625);
    let channels = stage.client.session.channels({ recenter: "reference", point: [2, 0.25, -1], turnDegrees: 180 });
    expect([channels.roomX, channels.roomY, channels.roomZ]).toEqual([-0.125, 0.5, 0]);
    // 0.625 m left of the reference (0.5), turned half round about Stage Point: 0.625 m to its right.
    // (To f32, as the device computes: sin 180° is 1.2e-16, not 0.)
    expect([channels.x, channels.y, channels.z].map(Math.fround)).toEqual([2.625, 0.75, -1]);
    expect(middle(await stage.read())).toEqual([2.625, 0.75, -1]);

    // A quarter turn, Follow and Off: the channels and the drawn middle agree to f32's rounding of cos 90°.
    for (const [recenter, turn] of [["reference", 90], ["follow", 90], ["off", 0]] as const) {
      await stage.build({ recenter, stagePoint: [2, 0.25, -1], turn, delay: 0.0625 });
      stage.frame(140.625);
      channels = stage.client.session.channels({ recenter, point: [2, 0.25, -1], turnDegrees: turn });
      const drawn = middle(await stage.read());
      [channels.x, channels.y, channels.z].forEach((value, axis) => expect(value, `${recenter} axis ${axis}`).toBeCloseTo(drawn[axis]!, 6));
    }
    // Off and no turn is exact, and is not the room's own number: Stage Point is an offset.
    expect([channels.x, channels.y, channels.z]).toEqual([1.875, 0.75, -1]);
  });

  it("a take recorded from the live stream replays, at the frame clock, exactly the positions the live body showed for the same arrivals", async () => {
    const stage = await onStage();
    // T1996b: with Smoothing on, as a node has it: the filter's state is the samples before, and
    // the take replays them from its start, so the smoothed pose and velocity are the live ones.
    await stage.build({ delay: 0.0625, smoothing: true });
    // Recorded from the client as it receives, from the take's zero at 0 ms on its clock.
    const recorder = createTakeRecorder({ startedAt: 0, source: stage.fake.url, ready: stage.client.model()! });
    stage.client.listen((event) => recorder.add(event));
    const late = [0, 12, 3, 0, 15, 1, 16, 0, 4, 13];
    const presented: number[] = [];
    const live: number[][][] = [];
    const liveJoints: number[][][] = [];
    const liveVelocity: number[][][] = [];
    for (let index = 0; index < 20; index += 1) {
      stage.clock.arrival = index * PERIOD + late[index % late.length]!;
      // Another person in track 1's stead from sample 10, taken at sample 14 when track 1 has
      // been gone longer than four periods (T1949b): a discontinuity the take must carry.
      await stage.deliver([person(quad(index < 10 ? 0 : 3, index / 32), index < 10 ? 1 : 2, shifted(JOINTS, [0, index / 32, 0]) as unknown as Vec3[])]);
      if (index < 2) continue;
      // Presented half a period after each arrival is due: (2i + 1) / 64 s, exact in ms and in s.
      const at = (2 * index + 1) * (PERIOD / 2);
      stage.frame(at);
      presented.push(at);
      const read = await stage.read();
      live.push(read.position);
      liveJoints.push(read.jointPosition);
      liveVelocity.push(read.velocity);
    }
    const take = readTake(recorder.finish());
    expect(take.header.frames).toBe(20);

    // Replayed into another node, nothing from the socket: the frame's absolute clock is the take's.
    await stage.build({ delay: 0.0625, source: "take" }, "body_replay");
    stage.feedTake("body_replay", take, { interpolate: true, delayMs: 62.5, smoothing: DEFAULT_SMOOTHING });
    for (const [index, at] of presented.entries()) {
      stage.frame(-1, at / 1000);
      const read = await stage.read("body_replay");
      expect(read.position).toEqual(live[index]);
      expect(read.jointPosition).toEqual(liveJoints[index]);
      expect(read.velocity).toEqual(liveVelocity[index]);
    }
    // And it moved: the positions were not one held pose, and they were smoothed (a sample lifts
    // a 32nd; the filter leaves the pose short of it).
    expect(new Set(live.map((pose) => pose[0]![1])).size).toBeGreaterThan(10);
    expect(live.some((pose, index) => pose[0]![1]! * 32 !== Math.round(pose[0]![1]! * 32) && index > 0)).toBe(true);
  });

  it("with nothing fed, publishes nothing: the outputs stay zero", async () => {
    const stage = await onStage();
    await stage.build();
    stage.frame(1);
    const read = await stage.read();
    expect(read.position).toEqual(Array(4).fill([0, 0, 0]));
    expect(read.jointPosition).toEqual(Array(3).fill([0, 0, 0]));
  });
});
