import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cameraPayloadMatrix, transformPoint } from "../domain/geometry/camera.ts";
import { cubePrimitive, encodeFixtureGlb, type FixturePrimitive } from "../domain/mesh/glb.fixture.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { linearToSrgb } from "../runtime/export/pixel-format.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "../tooling/offline-render.ts";
import { createHeadlessMcpServer } from "./headless-server.ts";

/**
 * T1899b + T1900b — THE HEADLESS HELPER SEES A MESH, AND AT A TIME, on Dawn, through the real
 * server object graph and the tool calls an agent makes (§V147: lit and empty are derived).
 *
 * Before these rows an agent with no tab attached added a Mesh File In, read Vertices 0 from
 * `get_node` and a black `render_preview`; `seek` and `step` answered "missing
 * transport.seek". The file is `mesh-skin.gpu.test.ts`'s: an anchor cube at x = −2 and an arm
 * cube at x = 2 that the clip `wave` turns 0 → 90° about (0.5, 0, 0) over one second, so
 * WHERE the arm is says what time the helper rendered.
 *
 *  - the loader's facts land on the node (48 vertices, 24 triangles, two joints, the clip);
 *  - the preview shows the body;
 *  - `seek` to 0.5 s and to 0 s gives two pictures, and each is the frame `pnpm render --at`
 *    makes of the same project text (`serialize_project`) at that time;
 *  - `step` renders the next frame; `play` refuses and names what to use;
 *  - a file that is not there is a diagnostic on the node, and the session carries on.
 */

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

function texelOf(world: Vec3): number {
  const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 60, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}

const PROBES = [texelOf([-2, 0, 0.5]), texelOf([2, 0, 0.5]), texelOf([0.5 + 1.5 * Math.SQRT1_2, 1.5 * Math.SQRT1_2, 0.5]), texelOf([0.5, 1.5, 0.5])];
/** What an 8-bit linear target holds of 0.8 × 1.12, as the 8-bit sRGB value a preview PNG carries. */
const LIT = Math.round(linearToSrgb(Math.round(0.8 * 1.12 * 255) / 255) * 255);
const lit = [LIT, LIT, LIT];
const empty = [0, 0, 0];
/** Anchor, arm at rest, arm at the half turn, arm at the full turn. */
const probes = (rgba: Uint8Array): number[][] => PROBES.map((at) => [...rgba.subarray(at, at + 3)]);

/** An 8-bit RGBA PNG's pixels (every row filter). */
function readPng8(bytes: Buffer): { width: number; height: number; rgba: Uint8Array } {
  let offset = 8;
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      expect([body[8], body[9]]).toEqual([8, 6]); // 8 bits, RGBA
    }
    if (type === "IDAT") data.push(body);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= 4 ? rgba[y * stride + x - 4]! : 0;
      const b = y > 0 ? rgba[(y - 1) * stride + x]! : 0;
      const c = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4]! : 0;
      const p = a + b - c;
      const paeth = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter]!;
      rgba[y * stride + x] = (raw[y * (stride + 1) + 1 + x]! + predicted) & 0xff;
    }
  }
  return { width, height, rgba };
}

let dir = "";
let glbPath = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "loom-helper-mesh-"));
  glbPath = join(dir, "body.glb");
  writeFileSync(glbPath, GLB);
});
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

interface Reply {
  status?: string;
  data?: Record<string, unknown>;
  diagnostics?: Array<{ code?: string; message?: string; suggestion?: string; nodeId?: string }>;
}

async function openHelper() {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const sent: Array<Record<string, unknown>> = [];
  const server = createHeadlessMcpServer({ send: (message) => sent.push(message), grantExport: true });
  await server.ready;
  let nextId = 1;
  const raw = async (name: string, args: Record<string, unknown>) => {
    const id = nextId++;
    await server.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const reply = sent.findLast((message) => message["id"] === id) as { result?: { content?: Array<{ type?: string; text?: string; data?: string }> } };
    return reply.result?.content ?? [];
  };
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> =>
    JSON.parse((await raw(name, args)).find((entry) => entry.type === "text")?.text ?? "{}") as Reply;
  const preview = async (nodeId: string): Promise<Uint8Array> => {
    const image = (await raw("render_preview", { nodeId, maxSize: SIZE })).find((entry) => entry.type === "image");
    if (image?.data === undefined) throw new Error("render_preview returned no image");
    const png = readPng8(Buffer.from(image.data, "base64"));
    expect([png.width, png.height]).toEqual([SIZE, SIZE]);
    return png.rgba;
  };
  /** The scene: the mesh alone, lit head-on, as `offline-render-mesh.gpu.test.ts` saves it. */
  const build = async (file: string): Promise<Record<string, string>> => {
    const settings = await call("set_project_settings", { settings: { outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm", fps: FPS } });
    expect(settings.status, JSON.stringify(settings.diagnostics)).toBe("ok");
    const revision = Number((await call("get_project_summary")).data?.["revision"] ?? 0);
    const built = await call("apply_graph_patch", {
      baseRevision: revision,
      operations: [
        { op: "addNode", ref: "$mesh", type: "meshFileIn", position: { x: 0, y: 0 }, label: "mesh_body", parameters: { file, clip: "wave" } },
        { op: "addNode", ref: "$geo", type: "geometry", position: { x: 300, y: 0 }, label: "geometry_body", parameters: { mode: "surface" } },
        { op: "addNode", ref: "$cam", type: "camera", position: { x: 300, y: 200 }, label: "camera_front", parameters: { eye: [...EYE], lookAt: [0, 0, 0] } },
        { op: "addNode", ref: "$sun", type: "light", position: { x: 300, y: 400 }, label: "light_sun", parameters: { kind: "directional", direction: [0, 0, -1], intensity: 1 } },
        { op: "addNode", ref: "$shot", type: "render", position: { x: 600, y: 0 }, label: "render_shot", parameters: { shading: "loom", scenes: "geometry_body", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 } },
        { op: "addNode", ref: "$out", type: "output", position: { x: 900, y: 0 }, label: "output_main" },
        { op: "connect", source: { nodeId: "$mesh", portId: "out" }, target: { nodeId: "$geo", portId: "points" } },
        { op: "connect", source: { nodeId: "$shot", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
      ],
    });
    expect(built.status, JSON.stringify(built.diagnostics)).toBe("ok");
    return built.data?.["createdIds"] as Record<string, string>;
  };
  return { server, call, preview, build };
}

/** The frame `pnpm render --at` makes of `text` at `frame`, as the 8-bit values a preview carries. */
async function offlineFrame(text: string, frame: number): Promise<Uint8Array> {
  const project = prepareProject(text, { path: join(dir, "helper-scene.loom.json") });
  const frames: OutputFrame[] = [];
  await renderFrames({
    project,
    outputNodeId: outputNodeOf(project.document, "render_shot"),
    fps: FPS,
    spp: 1,
    first: frame,
    count: 1,
    onFrame: (made) => {
      frames.push(made);
    },
  });
  return Uint8Array.from(frames[0]!.rgba, (value) => Math.round(value / 257));
}

describe("the headless helper loads a Mesh File In and seeks it (T1899b, T1900b)", () => {
  it("get_node reports the file's facts, the preview shows the body, and a seek is the offline render's frame", async () => {
    const { server, call, preview, build } = await openHelper();
    try {
      const ids = await build(glbPath);
      const mesh = (await call("get_node", { nodeId: ids["$mesh"] })).data as { node?: { parameters?: Record<string, unknown> } } | undefined;
      const parameters = mesh?.node?.parameters ?? {};
      expect([parameters["vertices"], parameters["triangles"], parameters["clips"], parameters["clipFrames"]]).toEqual([48, 24, "wave", 31]);
      expect(String(parameters["joints"])).toContain("arm");
      expect((await call("get_diagnostics")).data?.["diagnostics"]).toEqual([]);

      const text = String((await call("serialize_project")).data?.["text"]);

      const half = await call("seek", { time: 0.5 });
      expect([half.status, half.data?.["frameIndex"]]).toEqual(["ok", 15]);
      const atHalf = await preview(ids["$shot"]!);
      expect(probes(atHalf)).toEqual([lit, empty, lit, empty]);
      expect(Buffer.from(atHalf).equals(Buffer.from(await offlineFrame(text, 15)))).toBe(true);

      const start = await call("seek", { frame: 0 });
      expect([start.status, start.data?.["frameIndex"]]).toEqual(["ok", 0]);
      const atStart = await preview(ids["$shot"]!);
      expect(probes(atStart)).toEqual([lit, lit, empty, empty]);
      expect(Buffer.from(atStart).equals(Buffer.from(await offlineFrame(text, 0)))).toBe(true);

      // Stepping runs the frames after it: fifteen more is the half turn again.
      const stepped = await call("step", { frames: 15 });
      expect([stepped.status, stepped.data?.["frameIndex"]]).toEqual(["ok", 15]);
      expect((await call("get_runtime_metrics")).data?.["lastFrameIndex"]).toBe(15);
      expect(Buffer.from(await preview(ids["$shot"]!)).equals(Buffer.from(atHalf))).toBe(true);

      // No frame loop here: play refuses, and says what renders a frame.
      const played = await call("play");
      expect(played.status).toBe("rejected");
      expect(played.diagnostics?.map((d) => d.code)).toEqual(["transport.noPlayback"]);
      expect(played.diagnostics?.[0]?.suggestion).toContain("Call seek");
    } finally {
      server.dispose();
    }
  }, 180_000);

  it("a file that is not there is a diagnostic on the node, and the session carries on", async () => {
    const { server, call, preview, build } = await openHelper();
    try {
      const gone = join(dir, "gone.glb");
      const ids = await build(gone);
      const problems = (await call("get_diagnostics")).data?.["diagnostics"] as Array<{ code: string; nodeId?: string; message: string }>;
      expect(problems.map((d) => [d.code, d.nodeId])).toEqual([["mesh.read", ids["$mesh"]]]);
      expect(problems[0]!.message).toContain(gone);
      expect(probes(await preview(ids["$shot"]!))).toEqual([empty, empty, empty, empty]);
      // Relinked, the same session reads it: the body appears and the problem goes.
      const relinked = await call("set_parameters", { nodeId: ids["$mesh"], parameters: { file: glbPath } });
      expect(relinked.status, JSON.stringify(relinked.diagnostics)).toBe("ok");
      expect(probes(await preview(ids["$shot"]!))[0]).toEqual(lit);
      expect((await call("get_diagnostics")).data?.["diagnostics"]).toEqual([]);
    } finally {
      server.dispose();
    }
  }, 180_000);
});
