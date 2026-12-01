import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTakeRecorder, readTake } from "../devices/body-take.ts";
import { encodeFakeMeshFrame, type FakePerson } from "../devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "../devices/hmr-studio-protocol.ts";
import { graphOf, node } from "../domain/components/test-support.ts";
import { cameraPayloadMatrix, transformPoint } from "../domain/geometry/camera.ts";
import { buildProjectFile } from "../domain/project/project-file.ts";
import { testDocument, testSettings } from "../domain/project/test-support.ts";
import type { GraphDocument } from "../domain/types/graph.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "./offline-render.ts";

/**
 * T1922b — `pnpm render` PLAYS a Body Mesh In take, on Dawn. The project names a `.loomtake`
 * beside it (Source: Take) and its facts are the node's defaults, as a document saved before
 * the take was measured; the render reads the take, measures it and plays it at every frame's
 * absolute clock through the live body's playout.
 *
 * The take: a square body (track 1) on the left, x = −1.5, rising a 16th of a metre a sample at
 * 16 samples a second; at sample 8 another person (track 2) on the right, x = +1.5. Rendered at
 * 32 fps with the default delay (two periods: 125 ms), so the right square is due at
 * 500 + 125 ms, frame 20.
 *
 *  - the left square is lit while track 1 is shown, the right one from frame 20, never both
 *    (a discontinuity is not mixed across);
 *  - two renders of a frame are the same bytes; a render that starts at frame 20 makes frame 20
 *    of a render from 0 (nothing carries from frame to frame);
 *  - with Take Loop the take plays again: frame 30 + n is frame n.
 */

const SIZE = 64;
const FPS = 32;
const PERIOD = 62.5;
type Vec3 = readonly [number, number, number];
const EYE: Vec3 = [0, 0, 6];
const FACES = [0, 1, 2, 0, 2, 3];
const square = (cx: number, cy: number): Vec3[] => [[cx - 0.5, cy - 0.5, 0], [cx + 0.5, cy - 0.5, 0], [cx + 0.5, cy + 0.5, 0], [cx - 0.5, cy + 0.5, 0]];
const JOINTS: Vec3[] = [[0, 0, 0]];

function takeBytes(): Uint8Array {
  const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: { faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" } });
  for (let index = 0; index < 16; index += 1) {
    const left = index < 8;
    const person: FakePerson = { trackId: left ? 1 : 2, joints: JOINTS, vertices: square(left ? -1.5 : 1.5, index / 16) };
    const bytes = encodeFakeMeshFrame([person]);
    recorder.add({ kind: "frame", at: index * PERIOD, frame: parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) });
  }
  return recorder.finish();
}

function projectText(file: string, loop: boolean): string {
  const graph: GraphDocument = graphOf(
    [
      node("body", "bodyMeshIn", { source: "take", take: file, takeLoop: loop, recenter: "off" }, { label: "body_take" }),
      node("geo", "geometry", { mode: "surface" }, { label: "geometry_body" }),
      node("cam", "camera", { eye: [...EYE], lookAt: [0, 0, 0] }, { label: "camera_front" }),
      node("sun", "light", { kind: "directional", direction: [0, 0, -1], intensity: 1 }, { label: "light_sun" }),
      node("shot", "render", { scenes: "geometry_body", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 }, { label: "render_shot" }),
      node("out", "output", {}, { label: "output_main" }),
    ],
    {
      e1: { id: "e1", source: { nodeId: "body", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
      e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
  );
  const settings = testSettings({ outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm" });
  return buildProjectFile({ document: testDocument({ name: "take-render", graph, settings }), components: [], now: () => "2026-12-01T00:00:00.000Z" }).text;
}

function texelOf(world: Vec3): number {
  const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 60, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}

/** The middle of each square at the height it has from sample 4 on (well inside it). */
const LEFT = texelOf([-1.5, 0.5, 0]);
const RIGHT = texelOf([1.5, 0.75, 0]);
const litAt = (frame: OutputFrame, at: number): boolean => frame.rgba[at]! > 0;

let dawnError: string | undefined;
let dir = "";
const projects: Record<"loop" | "once", string> = { loop: "", once: "" };
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  dir = mkdtempSync(join(tmpdir(), "loom-render-take-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "body.loomtake"), takeBytes());
  for (const loop of [true, false]) {
    const path = join(dir, `take-render-${loop ? "loop" : "once"}.loom.json`);
    writeFileSync(path, projectText("media/body.loomtake", loop));
    projects[loop ? "loop" : "once"] = path;
  }
}, 60_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

async function render(which: "loop" | "once", first: number, count: number): Promise<OutputFrame[]> {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  const path = projects[which];
  const prepared = prepareProject(readFileSync(path, "utf8"), { path });
  const frames: OutputFrame[] = [];
  await renderFrames({ project: prepared, outputNodeId: outputNodeOf(prepared.document, "render_shot"), fps: FPS, spp: 1, first, count, onFrame: (frame) => void frames.push(frame) });
  return frames;
}

describe("pnpm render plays a Body Mesh In take (T1922b)", () => {
  it("draws the take's body where it was, and the new person only from when it is due, never both", async () => {
    expect(readTake(takeBytes()).header.durationMs).toBe(15 * PERIOD);
    const frames = await render("once", 0, 24);
    for (const index of [6, 12, 19]) expect([litAt(frames[index]!, LEFT), litAt(frames[index]!, RIGHT)]).toEqual([true, false]);
    for (const index of [20, 23]) expect([litAt(frames[index]!, LEFT), litAt(frames[index]!, RIGHT)]).toEqual([false, true]);
  });

  it("makes a frame the same bytes every time, and frame 20 the same whether the render starts at 0 or at 20", async () => {
    const [first, again, alone] = [await render("once", 0, 21), await render("once", 0, 21), await render("once", 20, 1)];
    expect(Buffer.from(again[20]!.rgba.buffer).equals(Buffer.from(first[20]!.rgba.buffer))).toBe(true);
    expect(Buffer.from(alone[0]!.rgba.buffer).equals(Buffer.from(first[20]!.rgba.buffer))).toBe(true);
    // Frame 12 is a body between two samples, not a held one: it differs from frame 11.
    expect(Buffer.from(first[12]!.rgba.buffer).equals(Buffer.from(first[11]!.rgba.buffer))).toBe(false);
  });

  it("loops: frame 30 + n of a looped take is frame n, and without Loop the last pose holds", async () => {
    const looped = await render("loop", 0, 44);
    for (const n of [6, 12, 13]) expect(Buffer.from(looped[30 + n]!.rgba.buffer).equals(Buffer.from(looped[n]!.rgba.buffer))).toBe(true);
    const once = await render("once", 40, 1);
    expect([litAt(once[0]!, LEFT), litAt(once[0]!, RIGHT)]).toEqual([false, true]);
  });
});
