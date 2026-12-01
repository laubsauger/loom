import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { graphOf, node } from "../domain/components/test-support.ts";
import { cameraPayloadMatrix, transformPoint } from "../domain/geometry/camera.ts";
import { cubePrimitive, encodeFixtureGlb, type FixturePrimitive } from "../domain/mesh/glb.fixture.ts";
import { buildProjectFile } from "../domain/project/project-file.ts";
import { testDocument, testSettings } from "../domain/project/test-support.ts";
import type { GraphDocument } from "../domain/types/graph.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { linearToSrgb } from "../runtime/export/pixel-format.ts";
import { encodePng16, outputNodeOf, prepareProject, renderFrames, type OutputFrame, type PrepareOptions } from "./offline-render.ts";

/**
 * T1895b — `pnpm render` DRAWS a Mesh File In, on Dawn (§V147: lit and empty are derived).
 *
 * Before this row the offline render never read a Mesh File In's file: a saved project whose
 * picture is a mesh came out as its background, with no finding and exit 0. The project here
 * is that case: a skinned GLB with one clip beside the project file, named by a relative
 * path, the node's facts never measured (the loader's job), and nothing else in the picture.
 *
 * The file is `mesh-skin.gpu.test.ts`'s: an anchor cube at x = −2 on the root joint and an arm
 * cube at x = 2 on a joint whose head is (0.5, 0, 0); the clip `wave` turns the arm 0 → 90°
 * about +Z over one second. So WHERE the arm cube is says what time the clip was read at:
 * (2, 0) at 0 s, (0.5 + 1.5 cos 45°, 1.5 sin 45°) at 0.5 s, (0.5, 1.5) held past the end.
 * Every probed texel is a front face lit head-on: 0.8 × (0.12 + 1) in an 8-bit linear target.
 *
 *  - the command itself writes the body, and the frame at 0.5 s is the half turn;
 *  - a still, a clip's frame and a warmed still at one time are one picture;
 *  - `--set` reaches the decode (Clip) as it would stored in the document;
 *  - a file that is not there is a named failure and a non-zero exit, never an empty frame.
 */

const ROOT = resolve(import.meta.dirname, "../..");
const SIZE = 64;
const FPS = 30;
type Vec3 = readonly [number, number, number];
const EYE: Vec3 = [0, 0, 6];

function boundCube(dx: number, joint: number): FixturePrimitive {
  const cube = cubePrimitive(0);
  const count = cube.positions.length / 3;
  return {
    ...cube,
    positions: cube.positions.map((value, index) => (index % 3 === 0 ? value + dx : value)),
    joints: Array.from({ length: count }, () => [joint, 0, 0, 0]).flat(),
    weights: Array.from({ length: count }, () => [1, 0, 0, 0]).flat(),
  };
}

const GLB = encodeFixtureGlb({
  materials: [{ name: "grey", baseColor: [1, 1, 1, 1] }],
  skins: [{ joints: ["root", "arm"], inverseBindMatrices: [[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.5, 0, 0, 1]] }],
  nodes: [
    { name: "root", children: [{ name: "arm", translation: [0.5, 0, 0] }] },
    { name: "body", skin: 0, mesh: [boundCube(-2, 0), boundCube(2, 1)] },
  ],
  animations: [{ name: "wave", channels: [{ node: "arm", path: "rotation", times: [0, 1], values: [0, 0, 0, 1, 0, 0, Math.SQRT1_2, Math.SQRT1_2] }] }],
});

/** The saved project: the mesh's facts are the node's defaults, as before the loader measured. */
function projectText(file: string): string {
  const graph: GraphDocument = graphOf(
    [
      node("mesh", "meshFileIn", { file, clip: "wave" }, { label: "mesh_body" }),
      node("geo", "geometry", { mode: "surface" }, { label: "geometry_body" }),
      node("cam", "camera", { eye: [...EYE], lookAt: [0, 0, 0] }, { label: "camera_front" }),
      node("sun", "light", { kind: "directional", direction: [0, 0, -1], intensity: 1 }, { label: "light_sun" }),
      node("shot", "render", { scenes: "geometry_body", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 }, { label: "render_shot" }),
      node("out", "output", {}, { label: "output_main" }),
    ],
    {
      e1: { id: "e1", source: { nodeId: "mesh", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
      e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
  );
  const settings = testSettings({ outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm" });
  return buildProjectFile({ document: testDocument({ name: "mesh-render", graph, settings }), components: [], now: () => "2026-12-01T00:00:00.000Z" }).text;
}

function texelOf(world: Vec3): number {
  const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 60, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}

const ANCHOR = texelOf([-2, 0, 0.5]);
const ARM_REST = texelOf([2, 0, 0.5]);
const ARM_HALF = texelOf([0.5 + 1.5 * Math.SQRT1_2, 1.5 * Math.SQRT1_2, 0.5]);
const ARM_TURNED = texelOf([0.5, 1.5, 0.5]);
/** What an 8-bit linear target holds of 0.8 × 1.12, as the 16-bit sRGB value the render writes. */
const LIT = Math.round(linearToSrgb(Math.round(0.8 * 1.12 * 255) / 255) * 65_535);
const lit = [LIT, LIT, LIT];
const empty = [0, 0, 0];
/** Anchor, arm at rest, arm at the half turn, arm at the full turn. */
const probes = (frame: OutputFrame): number[][] => [ANCHOR, ARM_REST, ARM_HALF, ARM_TURNED].map((at) => [...frame.rgba.subarray(at, at + 3)]);

let dawnError: string | undefined;
let dir = "";
let project = "";
beforeAll(async () => {
  dawnError = (await probeDawn()).error;
  dir = mkdtempSync(join(tmpdir(), "loom-render-mesh-"));
  mkdirSync(join(dir, "media"));
  writeFileSync(join(dir, "media", "body.glb"), GLB);
  project = join(dir, "mesh-render.loom.json");
  writeFileSync(project, projectText("media/body.glb"));
}, 60_000);
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});
const needDawn = (): void => {
  if (dawnError !== undefined) throw new Error(`Dawn did not start: ${dawnError}`);
};

async function render(run: { first: number; count: number; warmup?: number }, options: PrepareOptions = {}, path = project): Promise<OutputFrame[]> {
  const prepared = prepareProject(readFileSync(path, "utf8"), { path, ...options });
  const frames: OutputFrame[] = [];
  await renderFrames({
    project: prepared,
    outputNodeId: outputNodeOf(prepared.document, "render_shot"),
    fps: FPS,
    spp: 1,
    first: run.first,
    count: run.count,
    ...(run.warmup === undefined ? {} : { warmup: run.warmup }),
    onFrame: (frame) => {
      frames.push(frame);
    },
  });
  return frames;
}

const cli = (args: readonly string[]): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, ["--import", "./src/tooling/alias-hooks.ts", "src/tooling/render-project.ts", ...args], { cwd: ROOT, encoding: "utf8" });

describe("pnpm render draws a Mesh File In (T1895b)", () => {
  it("the command writes the body from the node's own file, and 0.5 s is the clip's half turn", async () => {
    needDawn();
    const before = readFileSync(project, "utf8");
    const out = join(dir, "stills");
    const run = cli([project, "--at", "0,0.5", "--fps", String(FPS), "--output", "render_shot", "--out", out]);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    // The same entry in this process gives the pixels; the command's PNGs are those frames.
    const [start] = await render({ first: 0, count: 1 });
    const [half] = await render({ first: 15, count: 1 });
    expect(probes(start!)).toEqual([lit, lit, empty, empty]);
    expect(probes(half!)).toEqual([lit, empty, lit, empty]);
    expect(readFileSync(join(out, "mesh-render-f00000.png")).equals(Buffer.from(encodePng16(SIZE, SIZE, start!.rgba)))).toBe(true);
    expect(readFileSync(join(out, "mesh-render-f00015.png")).equals(Buffer.from(encodePng16(SIZE, SIZE, half!.rgba)))).toBe(true);
    expect(readFileSync(project, "utf8")).toBe(before);
  }, 180_000);

  it("a clip's frame and a warmed still at 0.5 s are the still at 0.5 s", async () => {
    needDawn();
    const [still] = await render({ first: 15, count: 1 });
    const clip = await render({ first: 0, count: 16 });
    const [warmed] = await render({ first: 15, count: 1, warmup: 0.5 });
    expect(probes(clip[0]!)).toEqual([lit, lit, empty, empty]);
    expect(probes(clip[15]!)).toEqual([lit, empty, lit, empty]);
    expect(Buffer.from(clip[15]!.rgba.buffer).equals(Buffer.from(still!.rgba.buffer))).toBe(true);
    expect(Buffer.from(warmed!.rgba.buffer).equals(Buffer.from(still!.rgba.buffer))).toBe(true);
  }, 180_000);

  it("--set reaches the decode: Loop off holds the last pose, and no Clip is the rest pose", async () => {
    needDawn();
    const [held] = await render({ first: 45, count: 1 }, { set: ["mesh_body.clipLoop=false"] });
    expect(probes(held!)).toEqual([lit, empty, empty, lit]);
    const [rest] = await render({ first: 15, count: 1 }, { set: ['mesh_body.clip=""'] });
    expect(probes(rest!)).toEqual([lit, lit, empty, empty]);
  }, 180_000);

  it("a file that is not there stops the render, naming the node and where it looked", async () => {
    needDawn();
    const missing = join(dir, "missing.loom.json");
    writeFileSync(missing, projectText("media/gone.glb"));
    await expect(render({ first: 0, count: 1 }, {}, missing)).rejects.toThrow(/Mesh File In "mesh_body" names media\/gone\.glb, which is not a file here \(looked at .*media\/gone\.glb/);
    const out = join(dir, "missing-stills");
    const run = cli([missing, "--at", "0", "--output", "render_shot", "--out", out]);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(1);
    expect(run.stderr).toContain('Mesh File In "mesh_body" names media/gone.glb');
    expect(run.stderr).toContain(join(dir, "media", "gone.glb"));
  }, 180_000);
});
