import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTakeRecorder } from "../devices/body-take.ts";
import { encodeFakeMeshFrame, type FakePerson } from "../devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "../devices/hmr-studio-protocol.ts";
import { graphOf, node } from "../domain/components/test-support.ts";
import { cameraPayloadMatrix, transformPoint } from "../domain/geometry/camera.ts";
import { buildProjectFile } from "../domain/project/project-file.ts";
import { testDocument, testSettings } from "../domain/project/test-support.ts";
import type { GraphDocument, GraphEdge } from "../domain/types/graph.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "./offline-render.ts";

/**
 * T2028b slice 4 — LOST: HOLD OR HIDE, the literal bug through `pnpm render`'s path on Dawn: a
 * take of two people, two Body Mesh In nodes on it (Slot 0 and Slot 1), each with its own
 * Geometry, one Render.
 *
 * The bug: the second of two people walks out of the picture, and the second node goes on
 * drawing them where they last stood, a frozen figure, for as long as nobody takes the slot.
 * That is Hold, and it stays the default: a document saved before Lost existed renders as it did.
 * With Lost: Hide the picture is, to the byte, the picture of a network WITHOUT the second chain.
 *
 * The take (16 samples a second, HMR Studio's frame numbers counting on; rendered at 32 fps with
 * the default delay of two periods, 125 ms):
 *
 *  - A, track 1, a square on the left, in every sample.
 *  - B, track 2, a square on the right, in samples 0 to 7; MISSING from 8, 9 and 10 (a dropout
 *    inside the window: back four frame numbers after their last sample); in 11 to 15; then GONE.
 *    Sample 20 is the fifth in a row without them: more than the dropout bound, the frame their
 *    slot is free. It arrives at 1250 ms, frame 40.
 *  - A newcomer, track 3, where B stood, from sample 28 (1750 ms). The second slot has lost its
 *    person and they are the one person left over, so it takes them at once (the slot table's
 *    rule 3b, T2028b slice 5), and the playout shows them a delay later: 1875 ms, frame 60.
 */

const SIZE = 64;
const FPS = 32;
const PERIOD = 62.5;
const SAMPLES = 40;
type Vec3 = readonly [number, number, number];
const EYE: Vec3 = [0, 0, 6];
const FACES = [0, 1, 2, 0, 2, 3];
const square = (cx: number): Vec3[] => [[cx - 0.5, 0, 0], [cx + 0.5, 0, 0], [cx + 0.5, 1, 0], [cx - 0.5, 1, 0]];
const JOINTS: Vec3[] = [[0, 0, 0]];

/** The frame the fifth sample without B arrives in, and the frame the newcomer is due in (see above). */
const GONE_FRAME = (20 * PERIOD * FPS) / 1000;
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

/** `second`: the second chain and what its node's Lost is; `"default"` stores no Lost at all, `undefined` builds no second chain. */
function projectText(file: string, second: "hide" | "default" | undefined): string {
  const body = (slot: number, extra: Record<string, string> = {}): Record<string, string | number | boolean> => ({ source: "take", take: file, takeLoop: false, recenter: "off", personIndex: slot, ...extra });
  const edge = (id: string, from: string, to: string): GraphEdge => ({ id, source: { nodeId: from, portId: "out" }, target: { nodeId: to, portId: "points" } }) as GraphEdge;
  const chains = second !== undefined;
  const graph: GraphDocument = graphOf(
    [
      node("body1", "bodyMeshIn", body(0), { label: "body_one" }),
      node("geo1", "geometry", { mode: "surface" }, { label: "geometry_one" }),
      ...(chains ? [node("body2", "bodyMeshIn", body(1, second === "hide" ? { lost: "hide" } : {}), { label: "body_two" }), node("geo2", "geometry", { mode: "surface" }, { label: "geometry_two" })] : []),
      node("cam", "camera", { eye: [...EYE], lookAt: [0, 0, 0] }, { label: "camera_front" }),
      node("sun", "light", { kind: "directional", direction: [0, 0, -1], intensity: 1 }, { label: "light_sun" }),
      node("shot", "render", { scenes: chains ? "geometry_one geometry_two" : "geometry_one", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 }, { label: "render_shot" }),
      node("out", "output", {}, { label: "output_main" }),
    ],
    {
      e1: edge("e1", "body1", "geo1"),
      ...(chains ? { e2: edge("e2", "body2", "geo2") } : {}),
      e3: { id: "e3", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
  );
  const settings = testSettings({ outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm" });
  return buildProjectFile({ document: testDocument({ name: "lost-render", graph, settings }), components: [], now: () => "2026-12-04T00:00:00.000Z" }).text;
}

function texelOf(world: Vec3): number {
  const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 60, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}

/** The middle of each square. */
const LEFT = texelOf([-1.5, 0.5, 0]);
const RIGHT = texelOf([1.5, 0.5, 0]);
const litAt = (frame: OutputFrame, at: number): boolean => frame.rgba[at]! > 0;
const same = (a: OutputFrame, b: OutputFrame): boolean => Buffer.from(a.rgba.buffer).equals(Buffer.from(b.rgba.buffer));

type Which = "hide" | "hold" | "alone";
let dawnError: string | undefined;
let dir = "";
const rendered: Partial<Record<Which, OutputFrame[]>> = {};
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  if (dawnError !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "loom-render-lost-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "two.loomtake"), takeBytes());
  for (const [which, second] of [["hide", "hide"], ["hold", "default"], ["alone", undefined]] as const) {
    const path = join(dir, `lost-${which}.loom.json`);
    writeFileSync(path, projectText("media/two.loomtake", second));
    const prepared = prepareProject(readFileSync(path, "utf8"), { path });
    const frames: OutputFrame[] = [];
    await renderFrames({ project: prepared, outputNodeId: outputNodeOf(prepared.document, "render_shot"), fps: FPS, spp: 1, first: 0, count: FRAMES, onFrame: (frame) => void frames.push(frame) });
    rendered[which] = frames;
  }
}, 120_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

function frames(which: Which): OutputFrame[] {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  return rendered[which]!;
}

describe("Body Mesh In, Lost: a person who has left is held or hidden (T2028b)", () => {
  it("Hide: from the frame the slot is free the picture is the picture of a network without that chain, to the byte; Hold still draws the frozen body", () => {
    const [hide, hold, alone] = [frames("hide"), frames("hold"), frames("alone")];
    // The network without the second chain draws A alone, in every frame.
    for (const index of [8, GONE_FRAME, BACK_FRAME + 5]) expect([index, litAt(alone[index]!, LEFT), litAt(alone[index]!, RIGHT)]).toEqual([index, true, false]);
    for (let index = GONE_FRAME; index < BACK_FRAME; index += 1) {
      expect([index, same(hide[index]!, alone[index]!)]).toEqual([index, true]);
      // Hold (no Lost stored: a document from before the parameter) keeps B where they last stood.
      expect([index, litAt(hold[index]!, LEFT), litAt(hold[index]!, RIGHT)]).toEqual([index, true, true]);
    }
  });

  it("Hide changes nothing while the person is there, nor across a dropout of three frames: until the fifth frame without them it is Hold's picture", () => {
    const [hide, hold] = [frames("hide"), frames("hold")];
    for (let index = 0; index < GONE_FRAME; index += 1) expect([index, same(hide[index]!, hold[index]!)]).toEqual([index, true]);
    // B is drawn from their first sample's due frame (125 ms, frame 4), through the dropout
    // (samples 8 to 10 are due in frames 20 to 25) and for the four frames without them that
    // could still be one (up to frame 39).
    for (let index = 4; index < GONE_FRAME; index += 1) expect([index, litAt(hide[index]!, LEFT), litAt(hide[index]!, RIGHT)]).toEqual([index, true, true]);
  });

  it("Hide: the body is back on the frame the playout shows the person who took the slot, not before", () => {
    const [hide, hold] = [frames("hide"), frames("hold")];
    expect([litAt(hide[BACK_FRAME - 1]!, LEFT), litAt(hide[BACK_FRAME - 1]!, RIGHT)]).toEqual([true, false]);
    for (let index = BACK_FRAME; index < FRAMES; index += 1) {
      expect([index, litAt(hide[index]!, LEFT), litAt(hide[index]!, RIGHT)]).toEqual([index, true, true]);
      expect([index, same(hide[index]!, hold[index]!)]).toEqual([index, true]);
    }
  });
});
