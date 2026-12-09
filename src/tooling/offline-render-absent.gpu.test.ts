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
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame, type RenderOutcome } from "./offline-render.ts";

/**
 * T2034b — A LOOK ON A BODY NOBODY IS IN DRAWS NOTHING, the literal bug through `pnpm render`'s
 * path on Dawn (compiler, the values-only frame compile, backend, a take's channels).
 *
 * The bug (pom-pom mirror, a live show): three Body Mesh In nodes on one stream, two people in
 * the room. The third performer's look is INSTANCES and STRANDS seated on the body, and with
 * nobody in the slot it draws them anyway, a clump at the origin; a performer who walks out
 * stays where they stood, frozen, in front of the others. Lost: Hide empties a Surface only.
 *
 * The answer under test: Body Mesh In's `present` channel (debounced by Absent After) driving
 * each Geometry's Visible. Why it matters is the stage picture, so every claim is a picture:
 * with a body absent, the frame is THE FRAME OF A NETWORK WITHOUT THAT BODY'S LOOK, to the byte
 * (its colour, its shadow on the wall behind); with the person there, and across a dropout
 * shorter than Absent After, it is the frame of the network that always draws it.
 *
 * The take (16 samples a second, HMR Studio's frame numbers counting on; rendered at 32 fps with
 * the default delay of two periods, 125 ms). Absent After is 0.5 s on every node.
 *
 *  - A, track 1, a square on the left, in every sample: slot 0.
 *  - B, track 2, a square on the right: slot 1. In samples 0 to 7; MISSING from 8, 9 and 10 (a
 *    dropout); in 11 to 15 (the last arrives at 937.5 ms); then GONE. Sample 23 arrives 500 ms
 *    after their last, which is not yet longer than Absent After; sample 24 (1500 ms, frame 48)
 *    is the first that is.
 *  - A newcomer, track 3, where B stood, from sample 28 (1750 ms). Slot 1 has lost its person
 *    and they are the one person left over, so it takes them at once (the slot table's rule 3b),
 *    and the playout shows them a delay later: 1875 ms, frame 60.
 *  - Slot 2: nobody, ever.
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
/** The frame the first sample more than Absent After past B's last arrives in, and the frame the newcomer is due in (see above). */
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

/**
 * What each network holds beside A's Surface and the wall:
 *  - `alone`: nothing. The picture of the stage with A on it.
 *  - `always`: B's look (slot 1), always drawn. No Visible stored: a document from before it.
 *  - `follows`: B's look and a third performer's (slot 2), every Geometry's Visible following its body's `present`.
 *  - `unwired`: the same two looks with no Visible: the bug.
 *
 * T2073b, each body's playout driven instead of stored:
 *  - `driven`: `follows`, with every body's Absent After on `slider_absent` (the slot's static
 *    value is the 0.5 s the others store). The slider stands at 5 s until MOVED_FRAME, then at 0.5 s.
 *  - `unresolved`: `follows`, with Absent After reading a channel the slider does not publish.
 *  - `delayed`: `follows`, with slot 1's Delay stored as 0.25 s, so the newcomer (arriving at
 *    1750 ms) is shown at 2000 ms, DELAYED_BACK_FRAME, and not at BACK_FRAME; `delaydriven`: the
 *    same Delay read off `constant_delay` (the slot's static value is 0, the default delay).
 */
type Which = "alone" | "always" | "follows" | "unwired" | "driven" | "unresolved" | "delayed" | "delaydriven";

/** The frame `driven`'s slider is moved from 5 s to 0.5 s in: after Absent After 0.5 s has passed, before anyone is back. */
const MOVED_FRAME = ABSENT_FRAME + 4;
const DELAYED_BACK_FRAME = ((28 * PERIOD + 250) * FPS) / 1000;
const reads = (source: string, value: number): Record<string, unknown> => ({ mode: "expression", bindings: { static: { kind: "static", value }, expression: { kind: "expression", source } } });

function projectText(file: string, which: Which): string {
  const absentAfter = which === "driven" ? reads("op('slider_absent').chan.absent", 0.5) : which === "unresolved" ? reads("op('slider_absent').chan.nothing", 0.5) : 0.5;
  const delay = (slot: number): Record<string, unknown> =>
    slot !== 1 ? {} : which === "delayed" ? { delay: 0.25 } : which === "delaydriven" ? { delay: reads("op('constant_delay').chan.value", 0) } : {};
  const body = (slot: number): Record<string, unknown> => ({ source: "take", take: file, takeLoop: false, recenter: "off", personIndex: slot, absentAfter, ...delay(slot) });
  const wired = which !== "alone" && which !== "always" && which !== "unwired";
  const visibleBy = (bodyName: string): Record<string, unknown> =>
    wired
      ? { visible: { mode: "expression", bindings: { static: { kind: "static", value: true }, expression: { kind: "expression", source: `op('${bodyName}').chan.present` } } } }
      : {};
  /** A look seated on a body: a box at every vertex, and the vertices strung as two strands. */
  const look = (suffix: string, slot: number): { nodes: GraphNode[]; edges: ReturnType<typeof curveEdge>[]; scenes: string[] } => ({
    nodes: [
      curveNode(`body_${suffix}`, "bodyMeshIn", body(slot)),
      curveNode(`geometry_boxes_${suffix}`, "geometry", { mode: "instances", scale: 0.3, material: "material_matte", ...visibleBy(`body_${suffix}`) }),
      curveNode(`topology_strands_${suffix}`, "pointTopology", { connectivity: "strips", cols: 2, rows: 2 }),
      curveNode(`geometry_strands_${suffix}`, "geometry", { mode: "lines", scale: 0.125, tipWidth: 1, minPixelWidth: 0, material: "material_matte", ...visibleBy(`body_${suffix}`) }),
    ],
    edges: [
      curveEdge([`body_${suffix}`, "out"], [`geometry_boxes_${suffix}`, "points"]),
      curveEdge([`body_${suffix}`, "out"], [`topology_strands_${suffix}`, "points"]),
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
      // T2073b: what drives a playout. The slider is moved at MOVED_FRAME (its Value follows the clock here; a hand moves it live).
      curveNode("slider_absent", "slider", { channel: "absent", min: 0, max: 5, value: reads(`5 - 4.5 * (time >= ${MOVED_FRAME / FPS})`, 5) }),
      curveNode("constant_delay", "constant", { value: 0.25 }),
      curveNode("camera_front", "camera", { eye: [0, 0.5, 6], lookAt: [0, 0.5, 0] }),
      // From the camera's right, so a body's shadow falls on the wall to its left, in view.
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
  return buildProjectFile({ document: testDocument({ name: "absent-render", graph, settings }), components: [], now: () => "2026-12-08T00:00:00.000Z" }).text;
}

const same = (a: OutputFrame, b: OutputFrame): boolean => Buffer.from(a.rgba.buffer).equals(Buffer.from(b.rgba.buffer));

let dawnError: string | undefined;
let dir = "";
const rendered: Partial<Record<Which, OutputFrame[]>> = {};
const findings: Partial<Record<Which, RenderOutcome["findings"]>> = {};
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  if (dawnError !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "loom-render-absent-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "two.loomtake"), takeBytes());
  for (const which of ["alone", "always", "follows", "unwired", "driven", "unresolved", "delayed", "delaydriven"] as const) {
    const path = join(dir, `absent-${which}.loom.json`);
    writeFileSync(path, projectText("media/two.loomtake", which));
    const prepared = prepareProject(readFileSync(path, "utf8"), { path });
    const frames: OutputFrame[] = [];
    const outcome = await renderFrames({ project: prepared, outputNodeId: outputNodeOf(prepared.document, "render_shot"), fps: FPS, spp: 1, first: 0, count: FRAMES, onFrame: (frame) => void frames.push(frame) });
    rendered[which] = frames;
    findings[which] = outcome.findings;
  }
}, 240_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

function frames(which: Which): OutputFrame[] {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  return rendered[which]!;
}

describe("a look whose Geometry follows its body's `present` draws nothing for a body nobody is in (T2034b)", () => {
  it("the fixture shows the bug: without Visible, the empty slot's instances and strands are in the picture, and so is the frozen body of someone who left", () => {
    const [alone, always, unwired] = [frames("alone"), frames("always"), frames("unwired")];
    // Slot 2's look, seated on a body that was never there, changes the picture B's look alone gives.
    expect(same(unwired[SHOWN_FRAME + 2]!, always[SHOWN_FRAME + 2]!)).toBe(false);
    // And B, gone for more than Absent After, is still drawn where they stood.
    expect(same(always[ABSENT_FRAME + 2]!, alone[ABSENT_FRAME + 2]!)).toBe(false);
  });

  it("an empty slot and a person gone longer than Absent After: the frame of the network without their looks, to the byte", () => {
    const [alone, follows] = [frames("alone"), frames("follows")];
    for (let index = ABSENT_FRAME; index < BACK_FRAME; index += 1) expect([index, same(follows[index]!, alone[index]!)]).toEqual([index, true]);
  });

  it("a person there, and a dropout shorter than Absent After, draw the look whole: the frame of the network that always draws it (the third performer's slot stays empty)", () => {
    const [alone, always, follows] = [frames("alone"), frames("always"), frames("follows")];
    // From B's first pose, through the three missing samples (due in frames 20 to 25), to the
    // last frame before Absent After has passed.
    for (let index = SHOWN_FRAME; index < ABSENT_FRAME; index += 1) {
      expect([index, same(follows[index]!, always[index]!)]).toEqual([index, true]);
      expect([index, same(follows[index]!, alone[index]!)]).toEqual([index, false]);
    }
  });

  it("the look is back, whole, on the frame the playout shows whoever takes the slot, and not before", () => {
    const [alone, always, follows] = [frames("alone"), frames("always"), frames("follows")];
    expect(same(follows[BACK_FRAME - 1]!, alone[BACK_FRAME - 1]!)).toBe(true);
    for (let index = BACK_FRAME; index < FRAMES; index += 1) {
      expect([index, same(follows[index]!, always[index]!)]).toEqual([index, true]);
      expect([index, same(follows[index]!, alone[index]!)]).toEqual([index, false]);
    }
  });
});

/**
 * T2073b — A SLIDER WIRED TO ABSENT AFTER DRIVES IT, the literal bug through `pnpm render`'s path.
 * The bug: the node's playout was read from the stored value, so an expression on Absent After
 * (or on Delay, Interpolate, a Smoothing setting) was ignored, in silence: `driven` rendered as
 * `follows` does, whatever the slider said.
 */
describe("a Body Mesh In's playout an expression drives is the playout the take is played with (T2073b)", () => {
  it("Absent After on a slider at 5 s keeps the look of someone gone 0.5 s; moved to 0.5 s mid-render, the look is gone on that frame; and it is back with whoever takes the slot", () => {
    const [alone, always, follows, driven] = [frames("alone"), frames("always"), frames("follows"), frames("driven")];
    // Past the 0.5 s the slot stores (where `follows` has already cleared the look), under the slider's 5 s.
    for (let index = SHOWN_FRAME; index < MOVED_FRAME; index += 1) expect([index, same(driven[index]!, always[index]!)]).toEqual([index, true]);
    expect(same(follows[ABSENT_FRAME]!, alone[ABSENT_FRAME]!)).toBe(true);
    // The slider moved: no reload, no other document, and the frame it is moved in already draws nothing for them.
    for (let index = MOVED_FRAME; index < BACK_FRAME; index += 1) expect([index, same(driven[index]!, alone[index]!)]).toEqual([index, true]);
    for (let index = BACK_FRAME; index < FRAMES; index += 1) expect([index, same(driven[index]!, always[index]!)]).toEqual([index, true]);
  });

  it("a Delay read off a channel is the delay of the same number stored: every frame the same bytes, and not the default delay's", () => {
    const [alone, follows, delayed, driven] = [frames("alone"), frames("follows"), frames("delayed"), frames("delaydriven")];
    for (let index = 0; index < FRAMES; index += 1) expect([index, same(driven[index]!, delayed[index]!)]).toEqual([index, true]);
    // The newcomer is due two periods after they arrive by default, and 0.25 s after here: four frames later.
    expect(DELAYED_BACK_FRAME).toBe(BACK_FRAME + 4);
    expect([same(follows[BACK_FRAME]!, alone[BACK_FRAME]!), same(driven[BACK_FRAME]!, alone[BACK_FRAME]!)]).toEqual([false, true]);
    expect([same(driven[DELAYED_BACK_FRAME - 1]!, alone[DELAYED_BACK_FRAME - 1]!), same(driven[DELAYED_BACK_FRAME]!, alone[DELAYED_BACK_FRAME]!)]).toEqual([true, false]);
  });

  it("an Absent After that does not resolve keeps the slot's static value, and the render says so by the node's name", () => {
    const [follows, unresolved] = [frames("follows"), frames("unresolved")];
    for (let index = 0; index < FRAMES; index += 1) expect([index, same(unresolved[index]!, follows[index]!)]).toEqual([index, true]);
    // The compile's own warning for a parameter whose channel is not published, as any parameter gets it.
    const warned = (which: Which): string[] =>
      findings[which]!.map((finding) => finding.diagnostic).filter((diagnostic) => diagnostic.severity === "warning" && diagnostic.message.includes('"absentAfter"')).map((diagnostic) => `${diagnostic.nodeId}: ${diagnostic.code}`).sort();
    expect(warned("unresolved")).toEqual(["body_one: parameter.reference.channel", "body_three: parameter.reference.channel", "body_two: parameter.reference.channel"]);
    expect(warned("driven")).toEqual([]);
  });
});
