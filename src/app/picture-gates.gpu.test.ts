import { expect, it } from "vitest";
import { createUniformAnimator } from "./animate-parameters.ts";
import { compileGraph } from "../compiler/compile.ts";
import { scratchResourceId } from "../compiler/resources.ts";
import type { CompiledGraph } from "../compiler/types.ts";
import type { BackendCapabilities, FrameInputs } from "../domain/types/backend.ts";
import { DEFAULT_PROJECT_SETTINGS, type GraphDocument, type GraphNode } from "../domain/types/graph.ts";
import { allNodeDefinitions, DEPTH_INPUT_KEY } from "../nodes/definitions/index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { createInferenceSources } from "../runtime/execution/inference-sources.ts";
import { decodeHalf } from "../runtime/export/pixel-format.ts";
import { nodeGpuHost } from "../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../runtime/backend/vgpu/vgpu-backend.ts";
import { inferencePictureDecisions, picturePassesOf, registerPictureGates } from "./picture-gates.ts";

/**
 * T1831b — DEPTH'S PICTURE OUTPUT IS THE FRAME ITS DEPTH CAME FROM, on the real stack:
 * the compiler's plan, Dawn, the inference seam, and the gate decisions the app registers.
 *
 * The source is a picture whose red channel is the render's own number (k/8), so every
 * readback names the frame it came from. The model is a stand-in that holds its result
 * until the test releases it, so "the depth is late" is a fact of the test, not of timing.
 */

const SIDE = 8;
const settings = { ...DEFAULT_PROJECT_SETTINGS, workingFormat: "rgba16float" as const,
  outputResolution: { width: SIDE, height: SIDE } };
const capabilities: BackendCapabilities = {
  tier: "B", features: [], formats: ["rgba16float", "rgba8unorm", "r32float"],
  timestampQuery: false, limits: { maxTextureDimension2D: 8192 },
};
const registry = createNodeRegistry(allNodeDefinitions).view();

function graphFor(phase: number): GraphDocument {
  const node = (id: string, type: string, parameters: GraphNode["parameters"] = {}): GraphNode => ({
    id, type, parameters, definitionVersion: 1, position: { x: 0, y: 0 }, label: `${id}1`,
  });
  const edge = (id: string, from: string, to: string, fromPort = "out") => ({
    id, source: { nodeId: from, portId: fromPort }, target: { nodeId: to, portId: "input" },
  });
  return { revision: 1, groups: {}, nodes: {
    seed: node("seed", "solid", { color: [1, 1, 1, 1] }),
    source: node("source", "customWgsl", {
      source: `struct Params { phase: f32 };
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var inputSampler: sampler;
@group(0) @binding(2) var inputTexture: texture_2d<f32>;
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSampleLevel(inputTexture, inputSampler, uv, 0.0) * vec4f(params.phase, 0.25, 0.5, 1.0);
}`, phase,
    }),
    depth: node("depth", "depth"),
    // Only the Picture is wired: the node still runs its model, because the Picture
    // changes when a result lands. A plain copy, read back.
    shown: node("shown", "customWgsl", {
      source: `@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return textureSampleLevel(inputTexture, inputSampler, uv, 0.0);
}`,
    }),
  }, edges: {
    a: edge("a", "seed", "source"), b: edge("b", "source", "depth"), c: edge("c", "depth", "shown", "picture"),
  } };
}

async function harness(gated: boolean) {
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  const errors: string[] = [];
  backend.onDiagnostic(diagnostic => { if (diagnostic.severity === "error") errors.push(diagnostic.message); });
  const releases: Array<() => void> = [];
  /** The red of each input the model received: the preprocess writes source texels raw. */
  const received: number[] = [];
  const sources = createInferenceSources({
    readBuffer: id => backend.readBuffer(id),
    nextRenderIndex: () => backend.status.framesSubmitted + 1,
    run: (_nodeId, input) => new Promise<Uint8Array>(resolve => {
      received.push(new Float32Array(input)[0]!);
      releases.push(() => resolve(new Uint8Array(new Float32Array(SIDE * SIDE).fill(0.25).buffer)));
    }),
  });
  await backend.initialize({});
  sources.track([{ nodeId: "depth", inputResourceId: scratchResourceId("depth", DEPTH_INPUT_KEY),
    sourceId: "infer:depth", channel: "depth1", fallback: new Uint8Array(new Float32Array(SIDE * SIDE).fill(0.5).buffer) }]);
  const compileAt = (phase: number, frame: FrameInputs["frame"]): CompiledGraph => compileGraph({
    graph: graphFor(phase), settings, registry, capabilities,
    sinks: [{ nodeId: "shown", kind: "readback" }], resolution: { frame, channels: sources.resolver },
  });
  const inputFor = (ordinal: number): FrameInputs => ({
    frame: { frameIndex: ordinal, timeSeconds: ordinal / 60, absTimeSeconds: ordinal / 60,
      deltaSeconds: 1 / 60, mode: "realtime", randomSeed: 1 },
    pointer: { x: 0, y: 0, buttons: 0 }, resolution: [SIDE, SIDE],
  });
  const base = compileAt(1 / 8, inputFor(1).frame);
  expect(base.ok, JSON.stringify(base.diagnostics)).toBe(true);
  const compiled = await backend.compile(base);
  backend.registerMediaSource("infer:depth", { currentFrame: () => sources.currentFrame("depth") });
  const preprocess = base.passes.find(pass => pass.kind === "dispatch" && pass.nodeId === "depth");
  if (preprocess === undefined) throw new Error("Compiled depth has no preprocess dispatch");
  const armed = new Map<string, number>();
  if (gated) {
    // The app's preprocess gate, as `use-model-inference` registers it for a ready model.
    backend.registerPassGate(preprocess.id, (frame, timing) => {
      const captured = timing.source !== undefined && sources.prepare("depth", frame, false, timing.source);
      if (captured) armed.set("depth", timing.renderIndex); else armed.delete("depth");
      return captured;
    });
    const passes = picturePassesOf(base.passes).get("depth");
    if (passes === undefined) throw new Error("Compiled depth has no Picture passes");
    registerPictureGates(backend, passes, inferencePictureDecisions(sources, "depth", armed, new Map()));
  }
  const animator = createUniformAnimator();
  let ordinal = 0;
  /** Renders the next frame (source red = ordinal/8) and returns the Picture's red. */
  const step = async (): Promise<number> => {
    ordinal += 1;
    const input = inputFor(ordinal);
    expect(animator.push(backend, base, compileAt(ordinal / 8, input.frame))).not.toBeNull();
    backend.render(compiled, input);
    queueMicrotask(() => sources.samplePrepared(input.frame));
    await backend.whenSettled();
    const image = await backend.readOutput("target:shown:out");
    const view = new DataView(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
    const pixel = Array.from({ length: 4 }, (_, channel) => decodeHalf(view.getUint16(channel * 2, true)));
    expect(pixel.slice(1)).toEqual([0.25, 0.5, 1]);
    return pixel[0]!;
  };
  /** Lets the oldest held run finish, then waits until its result is the current one. */
  const land = async () => { releases.shift()?.(); await sources.drain(); };
  return { backend, base, errors, step, land, releases, received };
}

it("shows the live input until a result, then exactly the frame each result was computed from", async () => {
  const { backend, base, errors, step, land, releases, received } = await harness(true);
  try {
    // Publish runs before follow, and capture after the model's input (see DEPTH_PICTURE_KEY).
    const order = base.passes.filter(pass => "nodeId" in pass && pass.nodeId === "depth").map(pass => pass.id.split(":").at(-1));
    expect(order).toEqual(["picture-publish", "picture-follow", "preprocess", "picture-capture"]);

    // Render 1 hands its frame to the model. No result yet: the Picture is the live input,
    // and stays live while that run is out and the source moves on.
    expect(await step()).toBe(1 / 8);
    expect(received).toEqual([1 / 8]);
    expect(await step()).toBe(2 / 8);
    expect(await step()).toBe(3 / 8);
    expect(received).toHaveLength(1);
    await land();
    // Render 4 shows the first result, so the Picture is the frame the model received —
    // not render 4's, which is what a straight wire from the source shows here. The same
    // render hands its own frame to the model for the next result, AFTER the publish.
    expect(await step()).toBe(received[0]);
    expect(received).toEqual([1 / 8, 4 / 8]);
    // Held while the next run is out, however far the source moves.
    expect(await step()).toBe(1 / 8);
    expect(await step()).toBe(1 / 8);
    await land();
    // The second result: the frame the model received for it.
    expect(await step()).toBe(received[1]);
    expect(releases).toHaveLength(1);
    expect(errors).toEqual([]);
  } finally {
    for (const release of releases) release();
    backend.dispose();
  }
}, 30_000);

it("with no gates registered (no model host: an offline render, a test) the Picture is the live input", async () => {
  const { backend, errors, step, releases } = await harness(false);
  try {
    for (let render = 1; render <= 4; render += 1) expect(await step()).toBe(render / 8);
    expect(errors).toEqual([]);
  } finally {
    for (const release of releases) release();
    backend.dispose();
  }
}, 30_000);
