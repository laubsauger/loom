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
import { SHARED_UNIFORMS_WGSL } from "../runtime/backend/shared-uniforms.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "./offline-render.ts";

/**
 * T1922b — `pnpm render` PLAYS a Body Mesh In take, on Dawn. The project names a `.loomtake`
 * beside it (Source: Take) and its facts are the node's defaults, as a document saved before
 * the take was measured; the render reads the take, measures it and plays it at every frame's
 * absolute clock through the live body's playout.
 *
 * The take: a square body (track 1) on the left, x = −1.5, rising a 16th of a metre a sample at
 * 16 samples a second; from sample 4 another person (track 2) on the right, x = +1.5, in its
 * stead, taken at sample 8, when track 1 has been gone longer than four periods (T1949b).
 * Rendered at 32 fps with the default delay (two periods: 125 ms), so the right square is due
 * at 500 + 125 ms, frame 20.
 *
 *  - the left square is lit while track 1 is shown, the right one from frame 20, never both
 *    (a discontinuity is not mixed across);
 *  - two renders of a frame are the same bytes; a render that starts at frame 20 makes frame 20
 *    of a render from 0 (nothing carries from frame to frame);
 *  - with Take Loop the take plays again: frame 30 + n is frame n;
 *  - T1927b: the node's channels resolve in the render's value graph, read directly
 *    (`op('body_take').chan.generation`) and through its Info port and an Expression node (the
 *    looks' reset patch reads them that way), and change on the frame the body does.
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
    const left = index < 4;
    const person: FakePerson = { trackId: left ? 1 : 2, joints: JOINTS, vertices: square(left ? -1.5 : 1.5, index / 16) };
    const bytes = encodeFakeMeshFrame([person]);
    recorder.add({ kind: "frame", at: index * PERIOD, frame: parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) });
  }
  return recorder.finish();
}

/**
 * T1927b: red where the generation read directly is 2, green where the one read through the
 * Info port and an Expression node is 2, blue where the direct one is 1. Channels the render
 * did not resolve leave the parameters at their static 0 (and the Expression's default -1).
 */
const CHANNELS = `${SHARED_UNIFORMS_WGSL}
struct Params {
  direct: f32, // @default 0  op('body_take').chan.generation
  wired: f32, // @default 0  op('expression_generation').chan.generation
};
@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frameU: SharedFrame;
@group(0) @binding(3) var<uniform> params: Params;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return vec4f(select(0.0, 1.0, params.direct == 2.0), select(0.0, 1.0, params.wired == 2.0), select(0.0, 1.0, params.direct == 1.0), 1.0);
}`;

/**
 * T2030b: red where the person stands 1.5 m left in the room, green where the body is drawn
 * half a metre right of the origin (the same place, Stage Point 2 m on), blue where it is drawn
 * at 3.5 (the second person, 1.5 m right in the room).
 */
const PLACE = `${SHARED_UNIFORMS_WGSL}
struct Params {
  room: f32, // @default 9  op('body_take').chan.roomX
  drawn: f32, // @default 9  op('body_take').chan.x
};
@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> frameU: SharedFrame;
@group(0) @binding(3) var<uniform> params: Params;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return vec4f(select(0.0, 1.0, params.room == -1.5), select(0.0, 1.0, params.drawn == 0.5), select(0.0, 1.0, params.drawn == 3.5), 1.0);
}`;

const reads = (source: string): never =>
  ({ mode: "expression", bindings: { expression: { kind: "expression", source }, static: { kind: "static", value: 0 } } }) as never;

function projectText(file: string, loop: boolean, shown: "shot" | "fx" | "place" = "shot"): string {
  const graph: GraphDocument = graphOf(
    [
      // T2030b ("place"): Stage Point's x driven by a Constant, as the show's XY Pad drives it.
      node("body", "bodyMeshIn", { source: "take", take: file, takeLoop: loop, recenter: "off", ...(shown === "place" ? { stagePoint: [0, 0, 0], "stagePoint.x": reads("op('constant_spot').chan.value") } : {}) }, { label: "body_take" }),
      node("spot", "constant", { value: 2 }, { label: "constant_spot" }),
      node("place", "customWgsl", { source: PLACE, room: reads("op('body_take').chan.roomX"), drawn: reads("op('body_take').chan.x") }, { label: "fx_place" }),
      node("geo", "geometry", { mode: "surface" }, { label: "geometry_body" }),
      node("cam", "camera", { eye: [...EYE], lookAt: [0, 0, 0] }, { label: "camera_front" }),
      node("sun", "light", { kind: "directional", direction: [0, 0, -1], intensity: 1 }, { label: "light_sun" }),
      node("shot", "render", { scenes: "geometry_body", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 }, { label: "render_shot" }),
      node("out", "output", {}, { label: "output_main" }),
      // T1927b: the channels, read the two ways a network reads them.
      node("expr", "valueExpression", { defaults: "generation = -1", expressions: "generation = generation" }, { label: "expression_generation" }),
      node("seed", "solid", { color: [0, 0, 0, 1] }, { label: "solid_seed" }),
      node("fx", "customWgsl", { source: CHANNELS, direct: reads("op('body_take').chan.generation"), wired: reads("op('expression_generation').chan.generation") }, { label: "fx_channels" }),
    ],
    {
      e1: { id: "e1", source: { nodeId: "body", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
      e2: { id: "e2", source: { nodeId: shown, portId: "out" }, target: { nodeId: "out", portId: "input" } },
      e3: { id: "e3", source: { nodeId: "body", portId: "info" }, target: { nodeId: "expr", portId: "in" } },
      e4: { id: "e4", source: { nodeId: "seed", portId: "out" }, target: { nodeId: "fx", portId: "input" } },
      e5: { id: "e5", source: { nodeId: "seed", portId: "out" }, target: { nodeId: "place", portId: "input" } },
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

/** The middle of each square at the height it has from sample 3 on (well inside it). */
const LEFT = texelOf([-1.5, 0.5, 0]);
const RIGHT = texelOf([1.5, 0.75, 0]);
const litAt = (frame: OutputFrame, at: number): boolean => frame.rgba[at]! > 0;

let dawnError: string | undefined;
let dir = "";
const projects: Record<"loop" | "once" | "channels" | "place", string> = { loop: "", once: "", channels: "", place: "" };
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  dir = mkdtempSync(join(tmpdir(), "loom-render-take-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "body.loomtake"), takeBytes());
  for (const which of ["loop", "once", "channels", "place"] as const) {
    const path = join(dir, `take-render-${which}.loom.json`);
    writeFileSync(path, projectText("media/body.loomtake", which === "loop", which === "channels" ? "fx" : which === "place" ? "place" : "shot"));
    projects[which] = path;
  }
}, 60_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

async function render(which: "loop" | "once" | "channels" | "place", first: number, count: number): Promise<OutputFrame[]> {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
  const path = projects[which];
  const prepared = prepareProject(readFileSync(path, "utf8"), { path });
  const frames: OutputFrame[] = [];
  await renderFrames({ project: prepared, outputNodeId: outputNodeOf(prepared.document, which === "channels" ? "fx_channels" : which === "place" ? "fx_place" : "render_shot"), fps: FPS, spp: 1, first, count, onFrame: (frame) => void frames.push(frame) });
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
    // Frame 9 is a body between two samples, not a held one: it differs from frame 8.
    expect(Buffer.from(first[9]!.rgba.buffer).equals(Buffer.from(first[8]!.rgba.buffer))).toBe(false);
  });

  it("resolves the node's channels in the render's value graph, directly and through Info, changing on the frame the body does (T1927b)", async () => {
    const channels = await render("channels", 0, 24);
    const bodies = await render("once", 0, 24);
    // [direct is 2, wired is 2, direct is 1], each lit or dark, exactly.
    const read = (frame: OutputFrame): number[] => [...frame.rgba.subarray(0, 3)].map((value) => (value === 0 ? 0 : value > 65_000 ? 1 : value));
    for (let index = 0; index < 24; index += 1) {
      const second = index >= 20;
      expect([index, ...read(channels[index]!)]).toEqual([index, second ? 1 : 0, second ? 1 : 0, second ? 0 : 1]);
      // The generation changes on the frame the new person is drawn, not a frame after.
      expect([index, litAt(bodies[index]!, RIGHT)]).toEqual([index, second]);
    }
  });

  it("says where the take's person stands (roomX) and where the body is drawn (x, with a driven Stage Point), moving on the frame the body does (T2030b)", async () => {
    const place = await render("place", 0, 24);
    // [stands 1.5 m left, drawn at 0.5, drawn at 3.5], each lit or dark, exactly.
    const read = (frame: OutputFrame): number[] => [...frame.rgba.subarray(0, 3)].map((value) => (value === 0 ? 0 : value > 65_000 ? 1 : value));
    for (let index = 0; index < 24; index += 1) {
      const second = index >= 20;
      expect([index, ...read(place[index]!)]).toEqual([index, second ? 0 : 1, second ? 0 : 1, second ? 1 : 0]);
    }
  });

  it("loops: frame 30 + n of a looped take is frame n, and without Loop the last pose holds", async () => {
    const looped = await render("loop", 0, 44);
    for (const n of [6, 12, 13]) expect(Buffer.from(looped[30 + n]!.rgba.buffer).equals(Buffer.from(looped[n]!.rgba.buffer))).toBe(true);
    const once = await render("once", 40, 1);
    expect([litAt(once[0]!, LEFT), litAt(once[0]!, RIGHT)]).toEqual([false, true]);
  });
});
