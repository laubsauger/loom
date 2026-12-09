import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTakeRecorder } from "../devices/body-take.ts";
import { encodeFakeMeshFrame, startFakeHmrStudio, type FakePerson } from "../devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "../devices/hmr-studio-protocol.ts";
import { cameraPayloadMatrix, transformPoint } from "../domain/geometry/camera.ts";
import { probeDawn } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { outputNodeOf, prepareProject, renderFrames, type OutputFrame } from "../tooling/offline-render.ts";
import { createHeadlessMcpServer } from "./headless-server.ts";

/**
 * T1922b — BODY MESH IN IN THE HEADLESS HELPER, on Dawn, through the tool calls an agent makes.
 *
 *  - Source Take: the helper reads the take, writes its facts on the node, and a seek shows the
 *    body where the take has it: the frame `pnpm render` makes of the same project text.
 *  - Source Live: the helper dials HMR Studio itself (here the fake bridge), measures the
 *    stream, and a step shows the streamed body.
 */

const SIZE = 64;
const FPS = 32;
type Vec3 = readonly [number, number, number];
const EYE: Vec3 = [0, 0, 6];
const FACES = [0, 1, 2, 0, 2, 3];
const square = (cx: number, cy: number): Vec3[] => [[cx - 0.5, cy - 0.5, 0], [cx + 0.5, cy - 0.5, 0], [cx + 0.5, cy + 0.5, 0], [cx - 0.5, cy + 0.5, 0]];

function texelOf(world: Vec3): number {
  const matrix = cameraPayloadMatrix({ eye: EYE, lookAt: [0, 0, 0], fovDeg: 60, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  return (y * SIZE + x) * 4;
}
const LEFT = texelOf([-1.5, 0.5, 0]);
const RIGHT = texelOf([1.5, 0.75, 0]);
const litAt = (rgba: Uint8Array, at: number): boolean => rgba[at]! > 0;

/** An 8-bit RGBA PNG's pixels (every row filter). */
function readPng8(bytes: Buffer): Uint8Array {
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
  return rgba;
}

let dir = "";
let takePath = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "loom-helper-body-"));
  takePath = join(dir, "body.loomtake");
  const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: { faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" } });
  // Track 1 on the left, then track 2 on the right in its stead from sample 4, taken at sample 8
  // when track 1 has been gone longer than four periods (T1949b): drawn from frame 20.
  for (let index = 0; index < 16; index += 1) {
    const left = index < 4;
    const person: FakePerson = { trackId: left ? 1 : 2, joints: [[0, 0, 0]], vertices: square(left ? -1.5 : 1.5, index / 16) };
    const bytes = encodeFakeMeshFrame([person]);
    recorder.add({ kind: "frame", at: index * 62.5, frame: parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) });
  }
  writeFileSync(takePath, recorder.finish());
});
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

interface Reply {
  status?: string;
  data?: Record<string, unknown>;
  diagnostics?: Array<{ code?: string; message?: string }>;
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
    return readPng8(Buffer.from(image.data, "base64"));
  };
  const build = async (body: Record<string, unknown>, more: Array<Record<string, unknown>> = []): Promise<Record<string, string>> => {
    const settings = await call("set_project_settings", { settings: { outputResolution: { width: SIZE, height: SIZE }, workingFormat: "rgba8unorm", fps: FPS } });
    expect(settings.status, JSON.stringify(settings.diagnostics)).toBe("ok");
    const revision = Number((await call("get_project_summary")).data?.["revision"] ?? 0);
    const built = await call("apply_graph_patch", {
      baseRevision: revision,
      operations: [
        { op: "addNode", ref: "$body", type: "bodyMeshIn", position: { x: 0, y: 0 }, label: "body_actor", parameters: { recenter: "off", ...body } },
        { op: "addNode", ref: "$geo", type: "geometry", position: { x: 300, y: 0 }, label: "geometry_body", parameters: { mode: "surface" } },
        { op: "addNode", ref: "$cam", type: "camera", position: { x: 300, y: 200 }, label: "camera_front", parameters: { eye: [...EYE], lookAt: [0, 0, 0] } },
        { op: "addNode", ref: "$sun", type: "light", position: { x: 300, y: 400 }, label: "light_sun", parameters: { kind: "directional", direction: [0, 0, -1], intensity: 1 } },
        { op: "addNode", ref: "$shot", type: "render", position: { x: 600, y: 0 }, label: "render_shot", parameters: { scenes: "geometry_body", camera: "camera_front", lights: "light_sun", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12 } },
        { op: "addNode", ref: "$out", type: "output", position: { x: 900, y: 0 }, label: "output_main" },
        ...more,
        { op: "connect", source: { nodeId: "$body", portId: "out" }, target: { nodeId: "$geo", portId: "points" } },
        { op: "connect", source: { nodeId: "$shot", portId: "out" }, target: { nodeId: "$out", portId: "input" } },
      ],
    });
    expect(built.status, JSON.stringify(built.diagnostics)).toBe("ok");
    return built.data?.["createdIds"] as Record<string, string>;
  };
  return { server, call, preview, build };
}

async function offlineFrame(text: string, frame: number): Promise<Uint8Array> {
  const project = prepareProject(text, { path: join(dir, "helper-body.loom.json") });
  const frames: OutputFrame[] = [];
  await renderFrames({ project, outputNodeId: outputNodeOf(project.document, "render_shot"), fps: FPS, spp: 1, first: frame, count: 1, onFrame: (made) => void frames.push(made) });
  return Uint8Array.from(frames[0]!.rgba, (value) => Math.round(value / 257));
}

describe("Body Mesh In in the headless helper (T1922b)", () => {
  it("plays a take: its facts land on the node, and a seek is the frame pnpm render makes", async () => {
    const { server, call, preview, build } = await openHelper();
    try {
      const ids = await build({ source: "take", take: takePath, takeLoop: false });
      const node = (await call("get_node", { nodeId: ids["$body"] })).data as { node?: { parameters?: Record<string, unknown> } } | undefined;
      expect([node?.node?.parameters?.["vertices"], node?.node?.parameters?.["triangles"]]).toEqual([4, 2]);
      expect((await call("get_diagnostics")).data?.["diagnostics"]).toEqual([]);
      const text = String((await call("serialize_project")).data?.["text"]);
      for (const [frame, left, right] of [[12, true, false], [22, false, true]] as const) {
        const seek = await call("seek", { frame });
        expect(seek.status).toBe("ok");
        const shown = await preview(ids["$shot"]!);
        expect([litAt(shown, LEFT), litAt(shown, RIGHT)]).toEqual([left, right]);
        expect(Buffer.from(shown).equals(Buffer.from(await offlineFrame(text, frame)))).toBe(true);
      }
    } finally {
      server.dispose();
    }
  }, 180_000);

  // T2073b: the bug was a playout read from the stored value, so an expression on Delay (or Absent
  // After, Interpolate, Smoothing's) was ignored. The right square is taken at sample 8 (500 ms):
  // due at frame 20 with the default delay the slot stores (0), and at 750 ms, frame 24, with the
  // 0.25 s the expression reads off a Constant's parameter (this process has no channels).
  it("plays a take with the Delay an expression gives it, not the stored one: the frame pnpm render makes", async () => {
    const { server, call, preview, build } = await openHelper();
    try {
      const delay = { mode: "expression", bindings: { expression: { kind: "expression", source: "op('constant_delay').par.value" }, static: { kind: "static", value: 0 } } };
      const ids = await build({ source: "take", take: takePath, takeLoop: false, delay }, [
        { op: "addNode", ref: "$delay", type: "constant", position: { x: 0, y: 300 }, label: "constant_delay", parameters: { value: 0.25 } },
      ]);
      expect((await call("get_diagnostics")).data?.["diagnostics"]).toEqual([]);
      const text = String((await call("serialize_project")).data?.["text"]);
      for (const [frame, left, right] of [[22, true, false], [25, false, true]] as const) {
        expect((await call("seek", { frame })).status).toBe("ok");
        const shown = await preview(ids["$shot"]!);
        expect([frame, litAt(shown, LEFT), litAt(shown, RIGHT)]).toEqual([frame, left, right]);
        expect(Buffer.from(shown).equals(Buffer.from(await offlineFrame(text, frame)))).toBe(true);
      }
      // The Constant moved to 0, the default delay: frame 22 shows the right square, with no take read again.
      const revision = Number((await call("get_project_summary")).data?.["revision"] ?? 0);
      const moved = await call("apply_graph_patch", { baseRevision: revision, operations: [{ op: "setParameters", nodeId: ids["$delay"], parameters: { value: 0 } }] });
      expect(moved.status, JSON.stringify(moved.diagnostics)).toBe("ok");
      expect((await call("seek", { frame: 22 })).status).toBe("ok");
      const shown = await preview(ids["$shot"]!);
      expect([litAt(shown, LEFT), litAt(shown, RIGHT)]).toEqual([false, true]);
    } finally {
      server.dispose();
    }
  }, 180_000);

  it("dials HMR Studio itself when Live: the stream is measured onto the node and a step shows the body", async () => {
    const fake = await startFakeHmrStudio({ faces: FACES });
    let streaming = true;
    void (async () => {
      while (streaming) await fake.send([{ trackId: 1, joints: [[0, 0, 0]], vertices: square(-1.5, 0.5) }]);
    })();
    const { server, call, preview, build } = await openHelper();
    try {
      const ids = await build({ source: "live", url: fake.url, interpolate: false });
      let vertices: unknown;
      for (let attempt = 0; attempt < 50 && vertices !== 4; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await call("step", { frames: 1 });
        vertices = ((await call("get_node", { nodeId: ids["$body"] })).data as { node?: { parameters?: Record<string, unknown> } } | undefined)?.node?.parameters?.["vertices"];
      }
      expect(vertices).toBe(4);
      await call("step", { frames: 1 });
      const shown = await preview(ids["$shot"]!);
      expect([litAt(shown, LEFT), litAt(shown, RIGHT)]).toEqual([true, false]);
    } finally {
      streaming = false;
      server.dispose();
      await fake.close();
    }
  }, 180_000);
});
