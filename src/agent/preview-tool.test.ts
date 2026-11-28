import { beforeEach, describe, expect, it } from "vitest";

import { createDomainBus } from "@domain/commands/index.ts";
import { createGraphStore, type GraphStore } from "@domain/graph/store.ts";
import { createSequentialIdFactory } from "@domain/graph/ids.ts";
import type { Actor } from "@domain/types/commands.ts";
import type { NodeDefinition } from "@domain/types/node-definition.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { blurNode, solidNode } from "@nodes/registry/test-nodes.ts";

import { createAgentToolSurface, type AgentToolSurface } from "./surface.ts";
import { LIVE_SOURCE_MAX_SIZE, LIVE_SOURCES_GRANT_FLAG } from "./capabilities.ts";
import { encodeBase64, type PreviewImageData } from "./tools/preview.ts";
import type { PreviewExport, PreviewImageRequest } from "./types.ts";

/**
 * `render_preview`: §V48 §V59 §V38 §V60.
 *
 * The two properties that matter are that an output is named BY PORT and that a ref the
 * document does not have is refused before anything reads a pixel.
 */

const agent: Actor = { kind: "agent", id: "claude" };

/** Two texture outputs on one node — the shape `outputId === nodeId` cannot express. */
const twoOutputNode: NodeDefinition = {
  ...solidNode,
  type: "test.two",
  title: "Two outputs",
  outputs: [
    { id: "out", label: "Out", type: { kind: "texture2d", sample: "float", channels: 4 } },
    { id: "mask", label: "Mask", type: { kind: "texture2d", sample: "float", channels: 1 } },
  ],
};

/** A node whose only output is not an image at all. */
const scalarNode: NodeDefinition = {
  ...solidNode,
  type: "test.scalar",
  title: "Scalar",
  outputs: [{ id: "out", label: "Out", type: { kind: "scalar", scalar: "f32" } }],
};

interface Fixture {
  store: GraphStore;
  surface: AgentToolSurface;
  requests: PreviewImageRequest[];
  grants: ReturnType<typeof createDomainBus>["bus"]["grants"];
}

let fixture: Fixture;

function createFixture(exporter?: PreviewExport): Fixture {
  const store = createGraphStore({
    ids: createSequentialIdFactory("n"),
    now: () => "2026-08-29T00:00:00.000Z",
  });
  const registry = createNodeRegistry([solidNode, blurNode, twoOutputNode, scalarNode]).view();
  const { bus } = createDomainBus({ store, registry });
  const requests: PreviewImageRequest[] = [];
  const port: PreviewExport = exporter ?? {
    renderPreview: (request) => {
      requests.push(request);
      return Promise.resolve({
        ref: request.ref,
        mimeType: "image/png" as const,
        width: Math.min(request.maxSize, 64),
        height: Math.min(request.maxSize, 32),
        bytes: new Uint8Array([137, 80, 78, 71, 13, 10]),
      });
    },
  };
  const surface = createAgentToolSurface({
    bus,
    actor: agent,
    projectId: "project-1",
    ports: { preview: port },
    now: () => 1_000,
  });
  // Both, the way the one composition root that issues either issues both (T1220): these
  // tests are about port-scoped identity and refusal ORDER, not about the gate, so the
  // actor here is the full-fidelity one and `render_preview` behaves as it always has.
  // The gate itself is asserted in `surface.test.ts` and over a real socket in
  // `mcp/bridge.test.ts`.
  bus.grants.grant(agent, "export");
  bus.grants.grant(agent, "previewSnapshot");
  return { store, surface, requests, grants: bus.grants };
}

beforeEach(() => {
  fixture = createFixture();
});

async function addNode(type: string): Promise<string> {
  const outcome = await fixture.surface.callTool("add_node", { type });
  const data = outcome.data as { createdIds: Record<string, string> };
  return data.createdIds["$node"] ?? "";
}

describe("output identity is port-scoped (§V59)", () => {
  it("defaults to the port \"out\" and passes a full ref to the export interface", async () => {
    const nodeId = await addNode("test.solid");

    const outcome = await fixture.surface.callTool("render_preview", { nodeId });

    expect(outcome.status).toBe("ok");
    const request = fixture.requests[0];
    expect(request?.ref).toEqual({ nodeId, portId: "out" });
    const data = outcome.data as PreviewImageData;
    expect(data.ref).toEqual({ nodeId, portId: "out" });
  });

  it("renders a named second output on the same node", async () => {
    const nodeId = await addNode("test.two");

    const outcome = await fixture.surface.callTool("render_preview", { nodeId, portId: "mask" });

    expect(outcome.status).toBe("ok");
    expect(fixture.requests[0]?.ref).toEqual({ nodeId, portId: "mask" });
  });

  it("bounds the image and returns a decodable descriptor (§V60)", async () => {
    const nodeId = await addNode("test.solid");

    const outcome = await fixture.surface.callTool("render_preview", { nodeId, maxSize: 32 });

    expect(fixture.requests[0]?.maxSize).toBe(32);
    const data = outcome.data as PreviewImageData;
    expect(data.mimeType).toBe("image/png");
    expect(data.width).toBeLessThanOrEqual(32);
    expect(data.byteLength).toBe(6);
    expect(data.base64).toBe(encodeBase64(new Uint8Array([137, 80, 78, 71, 13, 10])));
  });
});

describe("it refuses an unknown output before any readback (§V48)", () => {
  it("refuses a node that is not in the document", async () => {
    const outcome = await fixture.surface.callTool("render_preview", { nodeId: "nope" });

    expect(outcome.status).toBe("error");
    expect(outcome.diagnostics[0]?.code).toBe("output.unknownNode");
    expect(fixture.requests).toHaveLength(0);
  });

  it("refuses a port the node's definition does not declare", async () => {
    const nodeId = await addNode("test.solid");

    const outcome = await fixture.surface.callTool("render_preview", { nodeId, portId: "mask" });

    expect(outcome.status).toBe("error");
    expect(outcome.diagnostics[0]?.code).toBe("output.unknownPort");
    expect(fixture.requests).toHaveLength(0);
  });

  it("refuses an output port that carries no image", async () => {
    const nodeId = await addNode("test.scalar");

    const outcome = await fixture.surface.callTool("render_preview", { nodeId });

    expect(outcome.status).toBe("error");
    expect(outcome.diagnostics[0]?.code).toBe("output.notTexture");
    expect(fixture.requests).toHaveLength(0);
  });

  it("reports an export failure as a diagnostic and quotes nothing it threw", async () => {
    const failing = createFixture({
      renderPreview: () => Promise.reject(new Error("secret internal detail")),
    });
    const added = await failing.surface.callTool("add_node", { type: "test.solid" });
    const nodeId = (added.data as { createdIds: Record<string, string> }).createdIds["$node"] ?? "";

    const outcome = await failing.surface.callTool("render_preview", { nodeId });

    expect(outcome.status).toBe("error");
    expect(outcome.diagnostics[0]?.code).toBe("export.failed");
    expect(JSON.stringify(outcome)).not.toContain("secret internal detail");
  });
});

/**
 * T1871b — WHAT `render_preview` ASKS ITS PROVIDER FOR. The picture itself is the export
 * module's (`measure-output.gpu.test.ts`, on Dawn); what the tool owns is the request:
 * which outputs, how large, which read, and what it refuses before anything is read.
 */
describe("render_preview is cheap by default and sharp on request (T1871b)", () => {
  it("asks for a 128-px tile by default, 512 for view, and the whole read only for full", async () => {
    const nodeId = await addNode("test.solid");
    await fixture.surface.callTool("render_preview", { nodeId });
    await fixture.surface.callTool("render_preview", { nodeId, quality: "view" });
    await fixture.surface.callTool("render_preview", { nodeId, quality: "full" });
    expect(fixture.requests.map((request) => [request.maxSize, request.full ?? false])).toEqual([
      [128, false],
      [512, false],
      [2048, true],
    ]);
  });

  it("passes a region through, and reports what the picture is", async () => {
    const nodeId = await addNode("test.solid");
    await fixture.surface.callTool("rename_node", { nodeId, label: "solid_sky", exact: true });
    const region = { x: 0.25, y: 0.5, w: 0.25, h: 0.25 };
    const outcome = await fixture.surface.callTool("render_preview", { nodeId, region });
    expect(fixture.requests[0]?.region).toEqual(region);
    const data = outcome.data as PreviewImageData;
    expect(data.quality).toBe("thumb");
    expect(data.cell).toEqual({ width: 64, height: 32 });
    // The provider reported no frame loop: the node's name still says which output this is.
    expect(data.cells).toEqual([{ ref: { nodeId, portId: "out" }, frame: null, time: null, name: "solid_sky" }]);
    expect([data.playing, data.frame, data.time]).toEqual([false, null, null]);
  });

  it("a sheet of frames or of nodes is asked for at a bounded cell size, each node checked first", async () => {
    const a = await addNode("test.solid");
    const b = await addNode("test.two");
    await fixture.surface.callTool("render_preview", { nodeId: a, frames: 6, every: 2, quality: "view" });
    expect(fixture.requests[0]).toMatchObject({ ref: { nodeId: a, portId: "out" }, frames: 6, every: 2, maxSize: 256 });
    await fixture.surface.callTool("render_preview", { nodeId: a, nodes: [b] });
    expect(fixture.requests[1]).toMatchObject({ ref: { nodeId: a, portId: "out" }, also: [{ nodeId: b, portId: "out" }], maxSize: 128 });

    const before = fixture.requests.length;
    const stranger = await fixture.surface.callTool("render_preview", { nodeId: a, nodes: ["nope"] });
    expect(stranger.diagnostics[0]?.code).toBe("output.unknownNode");
    const mixed = await fixture.surface.callTool("render_preview", { nodeId: a, nodes: [b], frames: 2 });
    expect(mixed.diagnostics[0]?.code).toBe("preview.sheet");
    const fullSheet = await fixture.surface.callTool("render_preview", { nodeId: a, frames: 2, quality: "full" });
    expect(fullSheet.diagnostics[0]?.code).toBe("preview.sheet");
    const tooMany = await fixture.surface.callTool("render_preview", { nodeId: a, frames: 13 });
    expect(tooMany.status).toBe("error");
    expect(fixture.requests).toHaveLength(before);
  });

  it("difference needs exactly two pictures", async () => {
    const a = await addNode("test.solid");
    const b = await addNode("test.solid");
    const one = await fixture.surface.callTool("render_preview", { nodeId: a, difference: true });
    expect(one.diagnostics[0]?.code).toBe("preview.difference");
    const three = await fixture.surface.callTool("render_preview", { nodeId: a, frames: 3, difference: true });
    expect(three.diagnostics[0]?.code).toBe("preview.difference");
    expect(fixture.requests).toHaveLength(0);
    await fixture.surface.callTool("render_preview", { nodeId: a, nodes: [b], difference: true });
    await fixture.surface.callTool("render_preview", { nodeId: a, frames: 2, difference: true });
    expect(fixture.requests.map((request) => request.difference)).toEqual([true, true]);
  });
});

describe("base64 transport encoding", () => {
  it("matches the reference encoding, including padding", () => {
    expect(encodeBase64(new Uint8Array([]))).toBe("");
    expect(encodeBase64(new Uint8Array([77]))).toBe("TQ==");
    expect(encodeBase64(new Uint8Array([77, 97]))).toBe("TWE=");
    expect(encodeBase64(new Uint8Array([77, 97, 110]))).toBe("TWFu");
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
});

/**
 * §T1871b part c — A PICTURE THAT DEPENDS ON A LIVE CAPTURE IS A THUMB WITHOUT ITS OWN GRANT.
 *
 * The provider says which outputs depend on a camera, a screen or another program's video
 * (derived from the catalogue, `domain/render/live-capture.test.ts`). What the tool owns
 * is the bound: which size it asks for, that `export` does not lift it, that the grant
 * does, and that an answer over the bound is thrown away rather than returned.
 */
describe("render_preview bounds a live-capture picture to a thumb unless the actor holds liveSources (T1871b)", () => {
  function cameraFixture(options: { honoursMaxSize?: boolean } = {}) {
    const requests: PreviewImageRequest[] = [];
    let cameraId = "";
    const made = createFixture({
      renderPreview: (request) => {
        requests.push(request);
        const edge = options.honoursMaxSize === false ? 2048 : request.maxSize;
        return Promise.resolve({ ref: request.ref, mimeType: "image/png" as const, width: edge, height: edge, bytes: new Uint8Array([1]) });
      },
      // Only the node the test calls the camera: the other output is an ordinary picture.
      liveSource: (ref) => ref.nodeId === cameraId,
    });
    return { fixture: made, requests, set: (id: string) => void (cameraId = id) };
  }

  async function withCamera(options: { honoursMaxSize?: boolean } = {}) {
    const made = cameraFixture(options);
    fixture = made.fixture;
    const camera = await addNode("test.solid");
    const other = await addNode("test.solid");
    made.set(camera);
    return { ...made, camera, other };
  }

  it("asks for 128 px whatever was asked, even with export held, and says which flag lifts it", async () => {
    const { requests, camera } = await withCamera();
    const view = await fixture.surface.callTool("render_preview", { nodeId: camera, quality: "view" });
    const full = await fixture.surface.callTool("render_preview", { nodeId: camera, quality: "full" });
    const large = await fixture.surface.callTool("render_preview", { nodeId: camera, maxSize: 1024 });
    // `full` would be the whole frame read: that is not asked for either.
    expect(requests.map((request) => [request.maxSize, request.full ?? false])).toEqual([
      [LIVE_SOURCE_MAX_SIZE, false],
      [LIVE_SOURCE_MAX_SIZE, false],
      [LIVE_SOURCE_MAX_SIZE, false],
    ]);
    for (const outcome of [view, full, large]) {
      expect(outcome.status).toBe("ok");
      expect((outcome.data as PreviewImageData).liveSourceBounded).toBe(true);
      const warning = outcome.diagnostics.find((entry) => entry.code === "capability.liveSources");
      expect(warning?.severity).toBe("warning");
      expect(warning?.suggestion).toContain(LIVE_SOURCES_GRANT_FLAG);
    }
    expect([view, full, large].map((outcome) => (outcome.data as PreviewImageData).quality)).toEqual(["thumb", "thumb", "thumb"]);
  });

  it("leaves a thumb of the camera as it was: no bound applied, nothing to say", async () => {
    const { requests, camera } = await withCamera();
    const thumb = await fixture.surface.callTool("render_preview", { nodeId: camera });
    expect(requests[0]?.maxSize).toBe(128);
    expect((thumb.data as PreviewImageData).liveSourceBounded).toBeUndefined();
    expect(thumb.diagnostics).toEqual([]);
  });

  it("does not bound an output the camera does not feed", async () => {
    const { requests, other } = await withCamera();
    const outcome = await fixture.surface.callTool("render_preview", { nodeId: other, quality: "full" });
    expect(requests[0]).toMatchObject({ maxSize: 2048, full: true });
    expect((outcome.data as PreviewImageData).liveSourceBounded).toBeUndefined();
  });

  it("bounds a sheet when ONE of its outputs is the camera", async () => {
    const { requests, camera, other } = await withCamera();
    await fixture.surface.callTool("render_preview", { nodeId: other, nodes: [camera], quality: "view" });
    expect(requests[0]?.maxSize).toBe(LIVE_SOURCE_MAX_SIZE);
  });

  it("with liveSources granted, the camera is a picture like any other", async () => {
    const { requests, camera } = await withCamera();
    fixture.grants.grant(agent, "liveSources");
    const full = await fixture.surface.callTool("render_preview", { nodeId: camera, quality: "full" });
    expect(requests[0]).toMatchObject({ maxSize: 2048, full: true });
    expect((full.data as PreviewImageData).liveSourceBounded).toBeUndefined();
    expect(full.diagnostics).toEqual([]);
  });

  it("refuses an answer over the bound instead of returning it: a provider that ignores maxSize is not a way through", async () => {
    const { camera } = await withCamera({ honoursMaxSize: false });
    const outcome = await fixture.surface.callTool("render_preview", { nodeId: camera, quality: "view" });
    expect(outcome.status).toBe("error");
    expect(outcome.data).toBeNull();
    expect(outcome.diagnostics[0]?.code).toBe("export.liveSourceOversize");
  });
});

/**
 * §T1871b part b — `previewFull` IS A LARGER PICTURE AND NOTHING ELSE. It is what a linked
 * tab holds where the helper holds `export`; the gate on everything else `export` guards
 * is asserted over a real socket in `mcp/bridge.test.ts`.
 */
describe("render_preview at full size for an actor that holds previewFull and not export (T1871b)", () => {
  it("asks for the whole read at 2048, where previewSnapshot alone is bounded to the tile", async () => {
    const nodeId = await addNode("test.solid");
    fixture.grants.revoke(agent, "export");
    const bounded = await fixture.surface.callTool("render_preview", { nodeId, quality: "full" });
    expect(fixture.requests[0]).toMatchObject({ maxSize: 384 });
    expect(fixture.requests[0]?.full).toBeUndefined();
    expect((bounded.data as PreviewImageData).snapshotBounded).toBe(true);

    fixture.grants.grant(agent, "previewFull");
    const full = await fixture.surface.callTool("render_preview", { nodeId, quality: "full" });
    expect(fixture.requests[1]).toMatchObject({ maxSize: 2048, full: true });
    expect((full.data as PreviewImageData).snapshotBounded).toBeUndefined();
  });
});
