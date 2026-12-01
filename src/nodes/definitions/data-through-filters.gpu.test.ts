import { describe, expect, it } from "vitest";

import type { GraphDocument, ProjectSettings } from "../../domain/types/graph.ts";
import { cubePrimitive, encodeFixtureGlb } from "../../domain/mesh/glb.fixture.ts";
import { prepareMesh } from "../../points/mesh.ts";
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { decodeComponents } from "../../tests/headless/pixel-compare.ts";
import { renderHeadless } from "../../tests/headless/render-harness.ts";

/**
 * T1905b, THE LITERAL BUG on a real device, exact (§V147): Render's SHADOW output wired into
 * the stock Blur. It was refused at compile (`compiler/port-incompatible`, data into a
 * colour input), so a soft floor shadow had to blur its matte in a Custom WGSL.
 *
 * The scene is shadow-matte.gpu.test.ts's: a white 6 m floor, a unit box over it, a
 * directional key with HARD shadows, the lens straight down. So the matte is 0 or 1 in every
 * channel of every texel, and a box blur of size 2 (five taps an axis, one texel apart,
 * edge held) has a closed form in the project's 8-bit format: the horizontal pass writes
 * m/5 for m shadowed taps, which is the byte 51·m exactly; the vertical pass averages five
 * of those, Σm/25, and 10.2·Σm is never half way between two bytes. Every texel of the
 * blurred matte is asserted equal to that, derived from the matte the same graph renders.
 */

const SIZE = 64;
const RADIUS = 2;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const GLB = encodeFixtureGlb({
  materials: [{ name: "grey", baseColor: [1, 1, 1, 1] }, { name: "red", baseColor: [1, 0, 0, 1] }],
  nodes: [
    { name: "floor", mesh: [{ positions: [-3, 0, -3, 3, 0, -3, 3, 0, 3, -3, 0, 3], normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], indices: [0, 2, 1, 0, 3, 2], material: 0 }] },
    { name: "box", translation: [0, 1, 0], mesh: [cubePrimitive(1)] },
  ],
});

const node = (id: string, type: string, parameters: Record<string, unknown>, label: string) =>
  ({ id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters, label });

function meshNode(id: string, select: string) {
  const facts = prepareMesh(GLB, select)?.facts;
  if (facts === undefined) throw new Error(`fixture selection "${select}" is empty`);
  return node(id, "meshFileIn", { select, vertices: facts.vertices, triangles: facts.triangles, parts: facts.parts }, `${id}1`);
}

/** Render.shadow → Blur → Mask.mask over a red Solid → Output. */
function graph(): GraphDocument {
  const nodes = [
    meshNode("floorMesh", "floor"),
    meshNode("boxMesh", "box"),
    node("floorGeo", "geometry", { mode: "surface" }, "floorgeo1"),
    node("boxGeo", "geometry", { mode: "surface" }, "boxgeo1"),
    node("cam", "camera", { eye: [0, 7, 0.01], lookAt: [0, 0, 0] }, "cam1"),
    node("sun", "light", { kind: "directional", direction: [1, -1, 0], intensity: 1, shadows: true, shadowExtent: 4, shadowSoftness: 0 }, "sun1"),
    node("shot", "render", { scenes: "floorgeo1 boxgeo1", camera: "cam1", lights: "sun1", ambientColor: [1, 1, 1, 1], ambientIntensity: 0.12, shadowOutput: true }, "shot1"),
    node("soft", "blur", { size: RADIUS, filter: "box", extend: "hold" }, "blur_shadow"),
    node("ink", "solid", { color: [1, 0, 0, 1] }, "solid_ink"),
    node("cut", "mask", { channel: "red", apply: "colour" }, "mask_shadow"),
    node("out", "output", {}, "out1"),
  ];
  const wire = (id: string, from: string, port: string, to: string, into: string) =>
    ({ id, source: { nodeId: from, portId: port }, target: { nodeId: to, portId: into } });
  return {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])),
    edges: {
      e1: wire("e1", "floorMesh", "out", "floorGeo", "points"),
      e2: wire("e2", "boxMesh", "out", "boxGeo", "points"),
      e3: wire("e3", "shot", "shadow", "soft", "input"),
      e4: wire("e4", "soft", "out", "cut", "mask"),
      e5: wire("e5", "ink", "out", "cut", "input"),
      e6: wire("e6", "cut", "out", "out", "input"),
    },
    groups: {},
  } as never;
}

/** One output of the graph as bytes: every plan row here is 8-bit, four channels. */
async function read(nodeId: string, portId: string): Promise<Uint8Array> {
  const result = await renderHeadless({
    host: nodeGpuHost(),
    graph: graph(),
    settings: SETTINGS,
    frames: 2,
    outputNodeId: nodeId,
    outputPortId: portId,
    meshes: { floorMesh: GLB, boxMesh: GLB },
  });
  expect(result.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.code}: ${d.message}`)).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  expect([frame.width, frame.height, frame.format]).toEqual([SIZE, SIZE, "rgba8unorm"]);
  return Uint8Array.from(decodeComponents(frame.bytes, frame.format), (value) => Math.round(value * 255));
}

/** The box blur of a 0/1 matte in 8 bits: `51·m` along x, then `round(10.2·Σm)` along y, edges held. */
function boxBlurOfBinary(matte: Uint8Array): Uint8Array {
  const clamp = (v: number) => Math.min(SIZE - 1, Math.max(0, v));
  const counts = new Uint8Array(matte.length);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      for (let c = 0; c < 4; c += 1) {
        let m = 0;
        for (let i = -RADIUS; i <= RADIUS; i += 1) m += matte[(y * SIZE + clamp(x + i)) * 4 + c] === 255 ? 1 : 0;
        counts[(y * SIZE + x) * 4 + c] = m;
      }
    }
  }
  const blurred = new Uint8Array(matte.length);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      for (let c = 0; c < 4; c += 1) {
        let sum = 0;
        for (let i = -RADIUS; i <= RADIUS; i += 1) sum += counts[(clamp(y + i) * SIZE + x) * 4 + c]!;
        blurred[(y * SIZE + x) * 4 + c] = Math.round(10.2 * sum);
      }
    }
  }
  return blurred;
}

describe("Render's shadow matte through the stock Blur on Dawn (T1905b, §V147)", () => {
  it("blurs the matte to the box blur of the matte, texel for texel, and a data input reads it", async () => {
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const matte = await read("shot", "shadow");
    // The premise of the closed form: a hard shadow matte holds 0 and 1 only, and both.
    expect([...new Set(matte)].sort((a, b) => a - b)).toEqual([0, 255]);

    const soft = await read("soft", "out");
    const expected = boxBlurOfBinary(matte);
    const wrong: string[] = [];
    for (let i = 0; i < soft.length && wrong.length < 8; i += 1) {
      if (soft[i] !== expected[i]) wrong.push(`texel ${Math.floor(i / 4) % SIZE},${Math.floor(i / 4 / SIZE)} channel ${i % 4}: ${soft[i]} for ${expected[i]}`);
    }
    expect(wrong).toEqual([]);

    // Not vacuous: the blur moved something, the edge holds every step of the ramp along
    // one axis (51·m), and the shadow's core is still fully shadowed.
    const red = (bytes: Uint8Array) => Array.from({ length: SIZE * SIZE }, (_unused, texel) => bytes[texel * 4]!);
    expect(red(soft).filter((value, texel) => value !== red(matte)[texel]).length).toBeGreaterThan(0);
    for (const step of [51, 102, 153, 204, 255]) expect(red(soft)).toContain(step);

    // The consumer: Mask reads the blurred matte's red as coverage over a red Solid, colour
    // and alpha. Its red and its alpha are the blurred matte's red, exactly.
    const cut = await read("cut", "out");
    for (let texel = 0; texel < SIZE * SIZE; texel += 1) {
      const coverage = soft[texel * 4]!;
      if (cut[texel * 4] !== coverage || cut[texel * 4 + 3] !== coverage || cut[texel * 4 + 1] !== 0) {
        throw new Error(`mask texel ${texel}: ${Array.from(cut.subarray(texel * 4, texel * 4 + 4)).join(",")} for coverage ${coverage}`);
      }
    }
  }, 120_000);
});
