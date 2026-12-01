import { afterEach, describe, expect, it } from "vitest";

import { scratchResourceId } from "../../compiler/resources.ts";
import { createHmrStudioClient, type HmrStudioClient } from "../../devices/hmr-studio.ts";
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
 * T1891b — Body Mesh In on a real device, fed by the REAL client over a REAL socket from a
 * fake HMR Studio (`devices/hmr-studio.fixture.ts`): the literal path a live body takes, from
 * the bridge's bytes to the pointset a Sprinkle and a renderer read. Read back exactly (§V147):
 * every coordinate and every clock reading below is a short binary fraction, so the placement,
 * the glide's `mix` and the normals' cross products are exact in f32.
 */

type Vec3 = readonly [number, number, number];

/** A unit square in z = 0, wound counter-clockwise seen from +Z, as two triangles. */
const FACES = [0, 1, 2, 0, 2, 3];
const quad = (dx = 0, dy = 0): Vec3[] => [[dx, dy, 0], [1 + dx, dy, 0], [1 + dx, 1 + dy, 0], [dx, 1 + dy, 0]];
const JOINTS: Vec3[] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];
const BODY = "body_test";
const SPRINKLE_COUNT = 64;

interface Read {
  readonly position: number[][];
  readonly normal: number[][];
  readonly rest: number[][];
  readonly restNormal: number[][];
  readonly jointPosition: number[][];
  readonly jointRest: number[][];
  /** Sprinkle's binding: triangle number and its three vertex slots, per point. */
  readonly prim: number[][];
  readonly sprinkled: number[][];
}

interface Stage {
  readonly fake: FakeHmrStudio;
  readonly client: HmrStudioClient;
  /** The client's arrival clock, in milliseconds. */
  readonly clock: { t: number };
  build(parameters?: Record<string, unknown>): Promise<void>;
  /** Sends one frame and waits until the client has taken it. */
  deliver(persons: FakePerson[]): Promise<void>;
  /** Renders one frame at this absolute time (seconds). */
  frame(absTimeSeconds: number): void;
  read(): Promise<Read>;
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
  const clock = { t: 0 };
  const client = createHmrStudioClient({ url: fake.url, now: () => clock.t });
  cleanup.push(() => client.close());
  // The first pull follows the model's triangles (ready).
  await fake.waitForPulls(1);
  // The app's wiring, minus its size gate: this graph is built at the stream's size.
  const ids = bodySourceIdsFor(BODY);
  backend.registerMediaSource(ids.sample, { currentFrame: () => client.session.sample() });
  backend.registerMediaSource(ids.reference, { currentFrame: () => client.session.reference() });
  backend.registerMediaSource(ids.indices, { currentFrame: () => client.session.indices() });
  backend.registerMediaSource(ids.adjacency, { currentFrame: () => client.session.adjacency() });

  let compiled: Awaited<ReturnType<typeof backend.compile>> | undefined;
  let frameIndex = 0;
  return {
    fake,
    client,
    clock,
    async build(parameters = {}) {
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
    },
    async deliver(persons) {
      const before = fake.pulls();
      await fake.send(persons);
      await fake.waitForPulls(before + 1);
    },
    frame(absTimeSeconds) {
      if (compiled === undefined) throw new Error("build first");
      backend.render(compiled, {
        frame: frameFromClock({
          timeSeconds: frameIndex / 60, deltaSeconds: 1 / 60, frameIndex, mode: "realtime", randomSeed: 7, fps: 60,
          absTimeSeconds, absFrameIndex: frameIndex,
        }),
        pointer: { x: 0, y: 0, buttons: 0 },
        resolution: [16, 16],
      });
      frameIndex += 1;
      if (errors.length > 0) throw new Error(`the device refused the frame: ${errors.join(" | ")}`);
    },
    async read() {
      const points = await backend.readBuffer(scratchResourceId(BODY, BODY_MESH_KEYS.points));
      const joints = await backend.readBuffer(scratchResourceId(BODY, BODY_MESH_KEYS.joints));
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
        prim: rows(pointRegionSlice(sprinkle, schema, SPRINKLE_COUNT, "prim").words as unknown as Float32Array, SPRINKLE_COUNT, 4),
        sprinkled: rows(pointRegionSlice(sprinkle, schema, SPRINKLE_COUNT, "position").floats, SPRINKLE_COUNT, 3),
      };
    },
  };
}

const person = (vertices: Vec3[], trackId = 1, joints: Vec3[] = JOINTS): FakePerson => ({ trackId, joints, vertices });
const flat = (list: ReadonlyArray<Vec3>): number[][] => list.map((entry) => [...entry]);
const shifted = (list: ReadonlyArray<Vec3>, by: Vec3): number[][] => list.map((entry) => entry.map((value, axis) => value + by[axis]!));

describe("Body Mesh In on Dawn, fed over a socket (T1891b)", () => {
  it("publishes the posed vertices, their normals, the reference and the joints exactly as sent, and the triangles reach a Sprinkle", async () => {
    const stage = await onStage();
    await stage.build();
    await stage.deliver([person(quad())]);
    stage.frame(1);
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

  it("glides from the pose shown when a sample lands to that sample, over the measured interval", async () => {
    const stage = await onStage();
    await stage.build();
    stage.clock.t = 0;
    await stage.deliver([person(quad())]);
    stage.frame(1);
    // The next sample lands 31.25 ms later: the glide time is that interval, 0.03125 s.
    stage.clock.t = 31.25;
    await stage.deliver([person(quad(0, 0.5), 1, shifted(JOINTS, [0, 0.5, 0]) as unknown as Vec3[])]);
    // The frame that sees it starts the glide where the body was: nothing moves yet.
    stage.frame(2);
    expect((await stage.read()).position).toEqual(flat(quad()));
    // Half the interval later, half way: 0.25 up, exactly.
    stage.frame(2 + 0.015625);
    const half = await stage.read();
    expect(half.position).toEqual(shifted(quad(), [0, 0.25, 0]));
    expect(half.jointPosition).toEqual(shifted(JOINTS, [0, 0.25, 0]));
    // A full interval later, there; and it stays there while nothing new comes.
    stage.frame(2 + 0.03125);
    expect((await stage.read()).position).toEqual(flat(quad(0, 0.5)));
    stage.frame(3);
    expect((await stage.read()).position).toEqual(flat(quad(0, 0.5)));
  });

  it("snaps on a discontinuity (a new track) and with Interpolate off", async () => {
    const stage = await onStage();
    await stage.build();
    await stage.deliver([person(quad())]);
    stage.frame(1);
    stage.clock.t = 31.25;
    await stage.deliver([person(quad(0, 0.5))]);
    stage.frame(2);
    stage.clock.t = 62.5;
    // Another person: no glide across them, the frame that sees it shows it.
    await stage.deliver([person(quad(3, 0), 2)]);
    stage.frame(2 + 0.015625);
    expect((await stage.read()).position).toEqual(flat(quad(3, 0)));

    await stage.build({ interpolate: false });
    stage.clock.t = 93.75;
    await stage.deliver([person(quad(3, 0.5), 2)]);
    stage.frame(4);
    expect((await stage.read()).position).toEqual(flat(quad(3, 0.5)));
  });

  it("holds the last pose, never zeros, when the person leaves, and says so", async () => {
    const stage = await onStage();
    await stage.build();
    await stage.deliver([person(quad(0, 0.5))]);
    stage.frame(1);
    await stage.deliver([]);
    const before = stage.fake.pulls();
    await stage.fake.sendEmpty();
    await stage.fake.waitForPulls(before + 1);
    stage.frame(2);
    stage.frame(3);
    expect((await stage.read()).position).toEqual(flat(quad(0, 0.5)));
    expect(stage.client.session.channels()).toMatchObject({ tracked: 0, generation: 1 });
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

  it("with nothing fed, publishes nothing: the outputs stay zero", async () => {
    const stage = await onStage();
    await stage.build();
    stage.frame(1);
    const read = await stage.read();
    expect(read.position).toEqual(Array(4).fill([0, 0, 0]));
    expect(read.jointPosition).toEqual(Array(3).fill([0, 0, 0]));
  });
});
