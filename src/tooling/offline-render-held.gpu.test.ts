import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTakeRecorder } from "../devices/body-take.ts";
import { encodeFakeMeshFrame, type FakePerson } from "../devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "../devices/hmr-studio-protocol.ts";
import { buildProjectFile } from "../domain/project/project-file.ts";
import { testDocument, testSettings } from "../domain/project/test-support.ts";
import type { GraphNode } from "../domain/types/graph.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode } from "../nodes/definitions/curve-test-support.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "./offline-render.ts";

/**
 * T2035b — WHAT FEEDS ONLY INVISIBLE GEOMETRY DOES NOT RUN, the literal case through `pnpm
 * render`'s path on Dawn (compiler, the values-only frame compile, the backend, a take's
 * channels).
 *
 * The bug (pom-pom mirror, four performers): a performer whose person is not in the room has
 * every Geometry invisible (§T2034b), and the frame still ran everything behind them: the
 * body's pose and normals, its distance field, the coat's simulation. An empty room cost 9 ms
 * of GPU, 4 ms of it one coat nobody could see.
 *
 * The look under test is the show's shape in small: a body in a slot; a Mesh SDF of it; a COAT,
 * a stateful kernel seated on the body by lookup, reading the field, counting its own steps
 * and climbing a little with each; boxes instanced on the coat and strands strung along it,
 * each Geometry's Visible following the body's `present`.
 *
 * Every claim is something a consumer reads: the picture, to the byte, and the number of
 * compute passes the frame encoded. The take is §T2034b's (see `offline-render-absent`): A in
 * slot 0 always; B in slot 1 from the start, gone for good after sample 15, `present` falling
 * at frame 48; a newcomer in slot 1 shown from frame 60; slot 2 never anyone.
 * Measured on this fixture: 14 compute passes a frame with B's look, 5 without; the look's
 * chain is 9 dispatches and 2 swaps, all 11 held while B is absent.
 *
 * THE RULE FOR STATE, which the test names say: a simulation that is not stepped HOLDS its
 * state and goes on from it. It is not stepped unseen, and it is not reset by having been
 * held. A kernel that has never run takes its first-run path on the first frame it runs. What
 * resets a coat for a newcomer is the network's own rule, the body's `generation`, exactly as
 * it is when nothing is ever held.
 */

const SIZE = 64;
const FPS = 32;
const PERIOD = 62.5;
const SAMPLES = 40;
type Vec3 = readonly [number, number, number];
const FACES = [0, 1, 2, 0, 2, 3];
const square = (cx: number): Vec3[] => [[cx - 0.5, 0, 0], [cx + 0.5, 0, 0], [cx + 0.5, 1, 0], [cx - 0.5, 1, 0]];
const JOINTS: Vec3[] = [[0, 0, 0]];
const WALL: ReadonlyArray<Vec3> = [[-4, -3, -1], [4, -3, -1], [-4, 3, -1], [4, 3, -1]];

/** B's first sample is due a delay after it arrives. */
const SHOWN_FRAME = (2 * PERIOD * FPS) / 1000;
/** The frame `present` falls for B in, and the frame the newcomer is shown in (`offline-render-absent`). */
const ABSENT_FRAME = (24 * PERIOD * FPS) / 1000;
const BACK_FRAME = ((28 * PERIOD + 2 * PERIOD) * FPS) / 1000;
const FRAMES = BACK_FRAME + 6;

function takeBytes(): Uint8Array {
  const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: { faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" } });
  for (let index = 0; index < SAMPLES; index += 1) {
    const persons: FakePerson[] = [{ trackId: 1, joints: JOINTS, vertices: square(-1.5) }];
    if (index <= 7 || (index >= 11 && index <= 15)) persons.push({ trackId: 2, joints: JOINTS, vertices: square(1.5) });
    if (index >= 28) persons.push({ trackId: 3, joints: JOINTS, vertices: square(1.5) });
    const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
    recorder.add({ kind: "frame", at: index * PERIOD, frame: parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) });
  }
  return recorder.finish();
}

const expression = (source: string, fallback: number | boolean): Record<string, unknown> => ({
  mode: "expression",
  bindings: { static: { kind: "static", value: fallback }, expression: { kind: "expression", source } },
});

/**
 * The coat. `steps` is its state: how many times it has run since it last started. The
 * `renews` form starts again when the body's generation changes (the show's looks do);
 * the other only ever starts on its first run, so its picture says how often it ran.
 */
const coatKernel = (renews: boolean): string => `struct Params {
  generation: f32,
};
struct Lookup {
  position: vec3f,
};

fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  let cold = ctx.firstRun == 1u${renews ? " || p.gen != ctx.params.generation" : ""};
  q.gen = ctx.params.generation;
  q.steps = select(p.steps + 1.0, 0.0, cold);
  let seat = lookupAt(ctx.index).position;
  q.position = seat + vec3f(0.0, 0.02 * q.steps, clamp(sdfAt(seat), 0.0, 0.25));
  return q;
}`;

const COAT_ATTRIBUTES = JSON.stringify([
  { name: "position", type: "vec3f", semantic: "position", default: [0, 0, 0] },
  { name: "steps", type: "f32", default: [0] },
  { name: "gen", type: "f32", default: [-1] },
]);

/**
 * What each network holds beside A's Surface and the wall:
 *  - `alone`: nothing.
 *  - `always`: B's look (slot 1), always drawn and so always run. A document from before Visible.
 *  - `follows`: B's look and a third performer's (slot 2, nobody ever), every Geometry's Visible on its body's `present`.
 * `renews`: whether the coats start again on a new generation.
 */
type Which = "alone" | "always" | "follows";
const NETWORKS = [["alone", true], ["always", true], ["follows", true], ["always", false], ["follows", false]] as const;
const keyOf = (which: Which, renews: boolean): string => `${which}-${renews ? "renews" : "holds"}`;

function projectText(file: string, which: Which, renews: boolean): string {
  const body = (slot: number): Record<string, unknown> => ({ source: "take", take: file, takeLoop: false, recenter: "off", personIndex: slot, absentAfter: 0.5 });
  const visibleBy = (bodyName: string): Record<string, unknown> => (which === "follows" ? { visible: expression(`op('${bodyName}').chan.present`, true) } : {});
  const look = (suffix: string, slot: number): { nodes: GraphNode[]; edges: ReturnType<typeof curveEdge>[]; scenes: string[] } => ({
    nodes: [
      curveNode(`body_${suffix}`, "bodyMeshIn", body(slot)),
      curveNode(`sdf_${suffix}`, "meshSdf", { resolution: 8, bandCells: 2 }),
      curveNode(`kernel_coat_${suffix}`, "pointKernel", {
        capacity: 4,
        seed: 7,
        attributes: COAT_ATTRIBUTES,
        kernel: coatKernel(renews),
        generation: expression(`op('body_${suffix}').chan.generation`, -1),
      }),
      curveNode(`geometry_boxes_${suffix}`, "geometry", { mode: "instances", scale: 0.3, material: "material_matte", ...visibleBy(`body_${suffix}`) }),
      curveNode(`topology_strands_${suffix}`, "pointTopology", { connectivity: "strips", cols: 2, rows: 2 }),
      curveNode(`geometry_strands_${suffix}`, "geometry", { mode: "lines", scale: 0.125, tipWidth: 1, minPixelWidth: 0, material: "material_matte", ...visibleBy(`body_${suffix}`) }),
    ],
    edges: [
      curveEdge([`body_${suffix}`, "out"], [`sdf_${suffix}`, "mesh"]),
      curveEdge([`body_${suffix}`, "out"], [`kernel_coat_${suffix}`, "lookup"]),
      curveEdge([`sdf_${suffix}`, "out"], [`kernel_coat_${suffix}`, "sdf"]),
      curveEdge([`kernel_coat_${suffix}`, "out"], [`geometry_boxes_${suffix}`, "points"]),
      curveEdge([`kernel_coat_${suffix}`, "out"], [`topology_strands_${suffix}`, "points"]),
      curveEdge([`topology_strands_${suffix}`, "out"], [`geometry_strands_${suffix}`, "points"]),
    ],
    scenes: [`geometry_boxes_${suffix}`, `geometry_strands_${suffix}`],
  });
  const looks = which === "alone" ? [] : which === "always" ? [look("two", 1)] : [look("two", 1), look("three", 2)];
  const graph = curveGraph(
    [
      curveNode("body_one", "bodyMeshIn", body(0)),
      curveNode("geometry_one", "geometry", { mode: "surface", material: "material_matte" }),
      authoredPoints("kernel_wall", WALL).node,
      curveNode("topology_wall", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
      curveNode("geometry_wall", "geometry", { mode: "surface", material: "material_matte" }),
      curveNode("material_matte", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1] }),
      ...looks.flatMap((entry) => entry.nodes),
      curveNode("camera_front", "camera", { eye: [0, 0.5, 6], lookAt: [0, 0.5, 0] }),
      curveNode("light_sun", "light", { kind: "directional", direction: [-1, 0, -1], intensity: 1, shadows: true, shadowExtent: 5, shadowSoftness: 0 }),
      curveNode("render_shot", "render", {
        scenes: ["geometry_wall", "geometry_one", ...looks.flatMap((entry) => entry.scenes)].join(" "),
        camera: "camera_front",
        lights: "light_sun",
        ambientColor: [1, 1, 1, 1],
        ambientIntensity: 0.12,
      }),
      curveNode("output_main", "output"),
    ],
    [
      curveEdge(["body_one", "out"], ["geometry_one", "points"]),
      curveEdge(["kernel_wall", "out"], ["topology_wall", "points"]),
      curveEdge(["topology_wall", "out"], ["geometry_wall", "points"]),
      ...looks.flatMap((entry) => entry.edges),
      curveEdge(["render_shot", "out"], ["output_main", "input"]),
    ],
  );
  const settings = testSettings({ outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm" });
  return buildProjectFile({ document: testDocument({ name: "held-render", graph, settings }), components: [], now: () => "2026-12-09T00:00:00.000Z" }).text;
}

const same = (a: OutputFrame, b: OutputFrame): boolean => Buffer.from(a.rgba.buffer).equals(Buffer.from(b.rgba.buffer));

interface Rendered {
  readonly frames: OutputFrame[];
  /** Compute passes each frame encoded. */
  readonly dispatches: number[];
  /** Dispatches and swaps each frame held. */
  readonly held: number[];
}

let dawnError: string | undefined;
let dir = "";
const rendered = new Map<string, Rendered>();
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  if (dawnError !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "loom-render-held-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "two.loomtake"), takeBytes());
  for (const [which, renews] of NETWORKS) {
    const path = join(dir, `held-${keyOf(which, renews)}.loom.json`);
    writeFileSync(path, projectText("media/two.loomtake", which, renews));
    const prepared = prepareProject(readFileSync(path, "utf8"), { path });
    const frames: OutputFrame[] = [];
    const dispatches: number[] = [];
    const held: number[] = [];
    let before = 0;
    await renderFrames({
      project: prepared,
      outputNodeId: outputNodeOf(prepared.document, "render_shot"),
      fps: FPS,
      spp: 1,
      first: 0,
      count: FRAMES,
      onFrame: (frame) => void frames.push(frame),
      onStepped: (_index, status) => {
        const total = status.dispatchesEncoded ?? 0;
        dispatches.push(total - before);
        held.push(status.heldPasses ?? 0);
        before = total;
      },
    });
    rendered.set(keyOf(which, renews), { frames, dispatches, held });
  }
}, 480_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

function of(which: Which, renews = true): Rendered {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  return rendered.get(keyOf(which, renews))!;
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, index) => from + index);

describe("what feeds only invisible geometry is not run, and the picture does not know (T2035b)", () => {
  it("the fixture's chain is real work: the network that always draws B's look encodes more compute passes a frame than the one without it", () => {
    const [alone, always] = [of("alone"), of("always")];
    expect(always.dispatches[ABSENT_FRAME + 2]!).toBeGreaterThan(alone.dispatches[ABSENT_FRAME + 2]!);
    expect(always.held.every((count) => count === 0)).toBe(true);
    expect(alone.held.every((count) => count === 0)).toBe(true);
  });

  it("absent: no compute pass of the look's chain is encoded (the frame encodes what the network WITHOUT the looks encodes), and the picture is that network's, to the byte", () => {
    const [alone, follows] = [of("alone"), of("follows")];
    for (const index of range(ABSENT_FRAME, BACK_FRAME)) {
      expect([index, follows.dispatches[index]]).toEqual([index, alone.dispatches[index]]);
      expect([index, same(follows.frames[index]!, alone.frames[index]!)]).toEqual([index, true]);
    }
  });

  it("present: every pass of the look runs (the count of the network that always runs it; the third performer's chain stays held), and the picture is that network's, to the byte", () => {
    const [alone, always, follows] = [of("alone"), of("always"), of("follows")];
    for (const index of range(SHOWN_FRAME + 1, ABSENT_FRAME)) {
      expect([index, follows.dispatches[index]]).toEqual([index, always.dispatches[index]]);
      expect([index, follows.held[index]! > 0]).toEqual([index, true]);
      expect([index, same(follows.frames[index]!, always.frames[index]!)]).toEqual([index, true]);
      expect([index, same(follows.frames[index]!, alone.frames[index]!)]).toEqual([index, false]);
    }
  });

  it("a newcomer after an absence gets the coat of a network that never stopped: the generation's fresh start, on the frame they are shown", () => {
    const [always, follows] = [of("always"), of("follows")];
    for (const index of range(BACK_FRAME, FRAMES)) {
      expect([index, follows.dispatches[index]]).toEqual([index, always.dispatches[index]]);
      expect([index, same(follows.frames[index]!, always.frames[index]!)]).toEqual([index, true]);
    }
  });

  it("a held simulation HOLDS: it is not stepped unseen and not reset by being held. A coat that never renews is, after the absence, exactly as many steps old as the frames it was seen in", () => {
    const [always, follows] = [of("always", false), of("follows", false)];
    // `always` runs its coat from frame 0, one step a frame, so its frame g shows a coat g steps
    // old (B's square and the newcomer's are the same square; a body that left is drawn where
    // it stood). `follows` steps its coat through ABSENT_FRAME - 1 (B's `present` is 1 from the
    // take's first sample), holds it, and steps it again from BACK_FRAME.
    for (const index of range(SHOWN_FRAME, ABSENT_FRAME)) {
      expect([index, same(follows.frames[index]!, always.frames[index]!)]).toEqual([index, true]);
    }
    const heldFor = BACK_FRAME - ABSENT_FRAME;
    for (const index of range(BACK_FRAME, FRAMES)) {
      expect([index, same(follows.frames[index]!, always.frames[index - heldFor]!)]).toEqual([index, true]);
      // Stepped unseen it would be the coat of frame `index`; reset, the coat of frame `index - BACK_FRAME`.
      expect([index, same(follows.frames[index]!, always.frames[index]!)]).toEqual([index, false]);
      expect([index, same(follows.frames[index]!, always.frames[index - BACK_FRAME]!)]).toEqual([index, false]);
    }
  });
});
