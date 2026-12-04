import { afterEach, describe, expect, it } from "vitest";

import { scratchResourceId } from "../../compiler/resources.ts";
import { bodySourceFeeds, createHmrStreamPool, type BodySelection, type BodySourceKey, type HmrStudioClient } from "../../devices/hmr-studio.ts";
import { startFakeHmrStudio, type FakeHmrStudio, type FakePerson } from "../../devices/hmr-studio.fixture.ts";
import { frameFromClock } from "../../domain/types/frame.ts";
import { BODY_POINT_ATTRIBUTES, bodySourceIdsFor } from "../../points/body-stream.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { BODY_MESH_KEYS } from "./body-mesh-in.ts";
import { compileCurveGraph, curveEdge, curveGraph, curveNode } from "./curve-test-support.ts";
import { pointRegionSlice } from "./test-support.ts";

/**
 * T2028b — SEVERAL PEOPLE FROM ONE STREAM, the literal bugs through the real stack: a fake HMR
 * Studio on a loopback socket (`devices/hmr-studio.fixture.ts`), the real stream and its
 * sessions, TWO Body Mesh In nodes compiled into one plan, rendered on Dawn, the vertices each
 * node publishes read back exactly (§V147: every coordinate is a short binary fraction).
 *
 * Two nodes, Person Index 0 and 1, on one address. Before the slot table each decided alone and
 * both could land on one person (`docs/live-body-several-people-design-2026-12-04.md` §1.5):
 *
 *  - B enters scoring above A: from B's fourth frame the second node showed A, and B was never drawn;
 *  - A steps out for five frames: both nodes showed B;
 *  - the sender swaps the two ids: each node followed its id 2 m to the other body, with no
 *    generation rise, so the playout mixed across the jump.
 */

type Vec3 = readonly [number, number, number];

const FACES = [0, 1, 2, 0, 2, 3];
/** A unit square standing `dx` metres along x, and three joints with it. */
const quad = (dx: number): Vec3[] => [[dx, 0, 0], [1 + dx, 0, 0], [1 + dx, 1, 0], [dx, 1, 0]];
const joints = (dx: number): Vec3[] => [[0.5 + dx, 0.5, 0.25], [dx, 2, 0], [1 + dx, 2, 0]];
const body = (trackId: number, dx: number, score = 0.5): FakePerson => ({ trackId, score, joints: joints(dx), vertices: quad(dx) });
/** Where the two people stand: A a metre left of the origin, B a metre right. */
const A_X = -1;
const B_X = 1;
const NOBODY = Array<number[]>(4).fill([0, 0, 0]);
const flat = (list: ReadonlyArray<Vec3>): number[][] => list.map((entry) => [...entry]);
/** The stream's period: 1/32 s. */
const PERIOD = 31.25;

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

interface Stage {
  readonly fake: FakeHmrStudio;
  readonly clients: Readonly<Record<string, HmrStudioClient>>;
  /** One frame of these people, HMR Studio's frame numbers counting on, a period after the last. */
  deliver(persons: FakePerson[]): Promise<void>;
  /** Renders a frame presented now and reads back each node's posed vertices. */
  shown(): Promise<Record<string, number[][]>>;
}

/** Body Mesh In nodes by name, each with its Person selection, all on ONE address. */
async function onStage(nodes: Readonly<Record<string, BodySelection>>): Promise<Stage> {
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
  const clock = { t: 0 };
  // The hosts' wiring: one pool, a client per node, the node's six sources fed from its session.
  const pool = createHmrStreamPool({ now: () => clock.t });
  const names = Object.keys(nodes);
  const clients: Record<string, HmrStudioClient> = {};
  for (const name of names) {
    // Interpolate off: a frame shows the newest sample as it landed, so what is read is who was picked.
    const client = pool.open({ url: fake.url, selection: nodes[name] as BodySelection, playout: { interpolate: false, delayMs: 0 } });
    cleanup.push(() => client.close());
    clients[name] = client;
    const ids = bodySourceIdsFor(name);
    const feeds = bodySourceFeeds(client.session, () => clock.t);
    for (const key of Object.keys(feeds) as BodySourceKey[]) backend.registerMediaSource(ids[key], { currentFrame: (frame) => feeds[key](frame) });
  }
  await fake.waitForPulls(1);

  const [first, ...rest] = names as [string, ...string[]];
  const plan = compileCurveGraph(
    curveGraph(
      [
        ...names.map((name) => curveNode(name, "bodyMeshIn", { vertices: 4, triangles: 2, joints: "0:a 1:b 2:c", recenter: "off", interpolate: false })),
        ...names.map((name) => curveNode(`points_${name}`, "renderPoints", { count: 4, sizePixels: 1 })),
        curveNode("output_probe", "output"),
      ],
      [...names.map((name) => curveEdge([name, "out"], [`points_${name}`, "points"])), curveEdge([`points_${first}`, "out"], ["output_probe", "input"])],
    ),
    16,
    // The other bodies' draws are kept by a preview, as a second Geometry's would be by its Render.
    rest.map((name) => ({ nodeId: `points_${name}`, portId: "out" })),
  );
  const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
  if (refused.length > 0) throw new Error(`the graph did not compile: ${refused.join(" | ")}`);
  const compiled = await backend.compile(plan);

  let frameId = 100;
  let frameIndex = 0;
  return {
    fake,
    clients,
    async deliver(persons) {
      clock.t += PERIOD;
      const before = fake.pulls();
      await fake.send(persons, undefined, { frameId: (frameId += 1) });
      await fake.waitForPulls(before + 1);
    },
    async shown() {
      backend.render(compiled, {
        frame: frameFromClock({ timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "realtime", randomSeed: 7, fps: 60, absTimeSeconds: frameIndex / 60, absFrameIndex: frameIndex }),
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [16, 16],
      });
      frameIndex += 1;
      if (errors.length > 0) throw new Error(`the device refused the frame: ${errors.join(" | ")}`);
      const read: Record<string, number[][]> = {};
      for (const name of names) {
        const raw = await backend.readBuffer(scratchResourceId(name, BODY_MESH_KEYS.points));
        const floats = pointRegionSlice(raw, BODY_POINT_ATTRIBUTES, 4, "position").floats;
        read[name] = Array.from({ length: 4 }, (_, index) => Array.from(floats.subarray(index * 4, index * 4 + 3)));
      }
      return read;
    },
  };
}

const TWO = { body_one: { by: "index", index: 0 }, body_two: { by: "index", index: 1 } } as const;

describe("two Body Mesh In nodes on one stream show two people (T2028b)", () => {
  it("one socket and one pull a frame feed both nodes", async () => {
    const stage = await onStage(TWO);
    for (let frame = 0; frame < 3; frame += 1) await stage.deliver([body(1, A_X), body(2, B_X)]);
    expect([stage.fake.connections(), stage.fake.modelRequests(), stage.fake.pulls()]).toEqual([1, 1, 4]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(B_X)) });
  });

  it("B enters scoring above A: the first node keeps A and the second takes B on B's fourth frame, not A", async () => {
    const stage = await onStage(TWO);
    for (let frame = 0; frame < 10; frame += 1) await stage.deliver([body(1, A_X, 0.6)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: NOBODY });
    // B walks in and outscores A: HMR Studio lists B first from now on. Three frames of probation.
    for (let frame = 0; frame < 3; frame += 1) await stage.deliver([body(2, B_X, 0.9), body(1, A_X, 0.6)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: NOBODY });
    // B's fourth frame: established. The second established person in the frame's order is A,
    // whom the first node shows: the second node must take B.
    await stage.deliver([body(2, B_X, 0.9), body(1, A_X, 0.6)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(B_X)) });
    expect(stage.clients["body_one"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 1, generation: 1 });
    expect(stage.clients["body_two"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 2, generation: 1 });
  });

  it("A steps out for five frames: the first node holds A's last pose and does not take B", async () => {
    const stage = await onStage(TWO);
    for (let frame = 0; frame < 6; frame += 1) await stage.deliver([body(1, A_X), body(2, B_X)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(B_X)) });
    // Past the dropout bound (four frame numbers) the first node used to pick again and take B.
    for (let frame = 0; frame < 5; frame += 1) await stage.deliver([body(2, B_X)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(B_X)) });
    expect(stage.clients["body_one"]!.session.channels()).toMatchObject({ tracked: 0, trackId: 1, generation: 1 });
    expect(stage.clients["body_two"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 2, generation: 1 });
    // A walks back in half a metre from where they left: their slot is free and takes them (a
    // new person to the node: one rise), and B's node never moved.
    for (let frame = 0; frame < 4; frame += 1) await stage.deliver([body(2, B_X), body(3, A_X - 0.5)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X - 0.5)), body_two: flat(quad(B_X)) });
    expect(stage.clients["body_one"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 3, generation: 2 });
    expect(stage.clients["body_two"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 2, generation: 1 });
  });

  it("the sender swaps the two ids: each node stays on its body, and generation does not rise", async () => {
    const stage = await onStage(TWO);
    for (let frame = 0; frame < 6; frame += 1) await stage.deliver([body(1, A_X), body(2, B_X)]);
    // The tracker hands A's id to B and B's to A (a crossing with one hidden, design §1.2): the
    // bodies stand where they stood. Following the id carried each node 2 m to the other body.
    for (let frame = 0; frame < 3; frame += 1) await stage.deliver([body(2, A_X), body(1, B_X)]);
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(B_X)) });
    expect(stage.clients["body_one"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 2, generation: 1 });
    expect(stage.clients["body_two"]!.session.channels()).toMatchObject({ tracked: 1, trackId: 1, generation: 1 });
  });

  it("By Track Id still shows its id whoever the slots hold (the legitimate case the table must not swallow)", async () => {
    const stage = await onStage({ body_one: { by: "index", index: 0 }, body_two: { by: "track", trackId: 1 } });
    for (let frame = 0; frame < 4; frame += 1) await stage.deliver([body(1, A_X), body(2, B_X)]);
    // Slot 0 holds track 1, and the node that names track 1 shows them too: an operator's explicit choice.
    expect(await stage.shown()).toEqual({ body_one: flat(quad(A_X)), body_two: flat(quad(A_X)) });
  });
});
