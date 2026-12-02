import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import { cameraPayloadMatrix, transformPoint } from "../../domain/geometry/camera.ts";
import type { BackendCapabilities } from "../../domain/types/backend.ts";
import type { GraphDocument, GraphNode, ProjectSettings } from "../../domain/types/graph.ts";
// The sanctioned Dawn host: `src/runtime/backend/vgpu/` is the only place a `vgpu` import
// is legal (§V3), and this is that boundary's node entry point.
import { nodeGpuHost, probeDawn } from "../../runtime/backend/vgpu/node-gpu-host.ts";
import { createVgpuBackend } from "../../runtime/backend/vgpu/vgpu-backend.ts";
import { srgbToLinear } from "../../runtime/export/pixel-format.ts";
import { createNodeRegistry } from "../registry/registry.ts";
import { allNodeDefinitions } from "./index.ts";

/**
 * T1285, RE-SPECIFIED BY T1967b — PCF GIVES A SHADOW EDGE A CONTINUOUS RAMP, AND EVERY PIXEL
 * OF IT IS THE KERNEL'S OWN ARITHMETIC.
 *
 * T1285 pinned a STAIRCASE: the kernel read whole texels round the fragment, so a soft edge
 * held one value while the fragment stayed in a texel and stepped by 1/(2r+1) between texels,
 * and the claim asserted those 2r levels. On a curved receiver the staircase is a grid of
 * bands (the pom-pom Balloons). T1967b makes the kernel the box filter 2r+1 texels wide
 * centred EXACTLY where the fragment falls in the map, so this claim is now the ramp itself.
 *
 * The arithmetic, derived and not read off a render. Texel j of a map covers [j, j+1) in
 * texel units and the sweep rasterized it at its centre j + ½. A straight edge whose image in
 * the map runs along one map axis at coordinate e (texels) therefore stores a STEP at the
 * texel boundary J = ⌈e − ½⌉: texels on one side of J hold the occluder, on the other the
 * floor. A fragment at map coordinate u (uv × size) takes the share of the box
 * [u − r − ½, u + r + ½] on the lit side of J:
 *
 *     s(u) = clamp(σ (u − J) / (2r + 1) + ½, 0, 1)        (σ = +1 when the lit side is u > J)
 *
 * a straight line in u, 2r+1 texels wide, no plateau anywhere inside it. Shadow Softness 0 is
 * the hard compare of the texel the fragment falls in: lit exactly where σ (u − J) > 0.
 *
 * THE STAGE. A floor at y = 0 and a unit box (x −3..−1, y 0..2, z −1..1) whose top front edge
 * (x = −1, y = 2, parallel to z) throws the measured edge; an orthographic camera straight
 * down frames the floor round where that edge lands, the box off-frame; no ambient, so a
 * shadowed floor is black. Three lights, one of each kind of map:
 *  - a sun travelling [1, −1, 0] (the edge lands at x = 1), its 256-texel map over 8 m;
 *  - a Spot at (−1.5, 4, 0) aimed down at where the edge lands, x = −0.5 (a ray through the
 *    edge falls 2 for each 0.5 it travels), its own 128-texel map;
 *  - a Point light at (−2, 4, 0), the edge at x = 0, read from the cube's −Y face, its tile
 *    128 texels across.
 * Each map's axes are such that the edge, parallel to z, is a line of one map coordinate: a
 * sun's map and a spot's have z for their x axis, the −Y face looks straight down.
 *
 * WHAT IS COMPARED. The shadow term a pixel shows is its picture with the light casting over
 * its picture with the light not casting, in linear light (the plan's declared transfer
 * decoded, §V618); `u` comes from the light's matrices as the plan carries them and the
 * pixel's floor point from the camera's. Where s is 0 or 1 the bytes are exact: black, or
 * the unshadowed picture to the byte (softness is not dimming, and no pixel acnes: every pixel
 * of every frame is asked). Between, the share agrees with s to within what rounding can move
 * it: half a step of a half float, twice (linear in the working target, then encoded at the
 * Output, through the sRGB curve's slope), and the rasterizer's grid of 1/256 of a pixel for
 * the place a pixel's centre interpolates.
 */

const BOX_KERNEL = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(-2.0, 1.0, 0.0);
  return q;
}`;

/** The grid lies down: xy becomes xz, the floor is the world's ground plane (E28's idiom). */
const FLOOR_KERNEL = `fn process(p: Point, ctx: PointCtx) -> Point {
  var q = p;
  q.position = vec3f(p.position.x, 0.0, p.position.y);
  return q;
}`;

const ATTRS = '[{"name":"position","type":"vec3f","semantic":"position","default":[0,0,0]}]';

type Vec3 = readonly [number, number, number];

interface Rig {
  readonly name: string;
  readonly kind: "directional" | "spot" | "point";
  readonly light: Record<string, unknown>;
  /** The output's size in pixels; the maps are sized from it. */
  readonly size: number;
  readonly orthoHeight: number;
  /** Where the box's top front edge throws its shadow's edge on the floor: x, derived above. */
  readonly edge: number;
  readonly softness: ReadonlyArray<number>;
}

const RIGS: ReadonlyArray<Rig> = [
  {
    name: "a sun",
    kind: "directional",
    light: { kind: "directional", direction: [1, -1, 0], shadowExtent: 4 },
    size: 128,
    orthoHeight: 0.5,
    edge: 1,
    softness: [0, 1, 2, 3],
  },
  {
    name: "a Spot",
    kind: "spot",
    light: { kind: "spot", position: [-1.5, 4, 0], direction: [1, -4, 0], cone: 40, coneSoftness: 0, intensity: 12, range: 20, shadowExtent: 12 },
    size: 128,
    orthoHeight: 0.5,
    edge: -0.5,
    softness: [0, 1, 2, 3],
  },
  {
    name: "a Point light",
    kind: "point",
    light: { kind: "point", position: [-2, 4, 0], intensity: 12, range: 20, shadowExtent: 12 },
    size: 256,
    orthoHeight: 1,
    edge: 0,
    softness: [0, 1, 2, 3],
  },
];

const capabilities: BackendCapabilities = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float", "depth24plus"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
};

const registry = createNodeRegistry(allNodeDefinitions).view();

function settingsFor(size: number): ProjectSettings {
  return {
    outputResolution: { width: size, height: size },
    workingFormat: "rgba16float",
    randomSeed: 1,
    previewLongEdge: 64,
    previewFps: 30,
    limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
  };
}

function node(id: string, type: string, parameters: GraphNode["parameters"] = {}, label?: string): GraphNode {
  return { id, type, definitionVersion: registry.get(type)?.version ?? 1, position: { x: 0, y: 0 }, parameters, ...(label === undefined ? {} : { label }) };
}

function graphFor(rig: Rig, light: Record<string, unknown>): GraphDocument {
  return {
    revision: 1,
    nodes: Object.fromEntries(
      [
        node("fpts", "pointGrid", { cols: 16, rows: 16, count: 256, sizeX: 16, sizeY: 16 }, "fpts1"),
        node("flay", "pointKernel", { capacity: 256, attributes: ATTRS, kernel: FLOOR_KERNEL }, "flay1"),
        node("floor", "geometry", { mode: "surface", material: "mat1" }, "floor1"),
        node("bpt", "pointGrid", { cols: 1, rows: 1, count: 1, sizeX: 1, sizeY: 1 }, "bpt1"),
        node("blay", "pointKernel", { capacity: 1, attributes: ATTRS, kernel: BOX_KERNEL }, "blay1"),
        node("box", "geometry", { mode: "instances", shape: "box", scale: 1, material: "mat1" }, "box1"),
        /* §V617: an UNLIT primitive casts no shadow, so the caster has to be lit. Specular is
           BLACK: a highlight would vary along the scan, and the share is taken pixel by pixel. */
        node("mat", "materialPhong", { color: [1, 1, 1, 1], specular: [0, 0, 0, 1], shininess: 10, roughness: 1 }, "mat1"),
        node("cam", "camera", { eye: [rig.edge, 6, 0], lookAt: [rig.edge, 0, 0], ortho: true, orthoHeight: rig.orthoHeight, near: 0.1, far: 40 }, "cam1"),
        node("key", "light", { color: [1, 1, 1, 1], intensity: 1, ...rig.light, ...light }, "key1"),
        node("shot", "render", { scenes: "floor1 box1", camera: "cam1", lights: "key1", ambientIntensity: 0, background: [0, 0, 0, 1] }, "shot1"),
        node("out", "output", {}, "out1"),
      ].map((entry) => [entry.id, entry]),
    ),
    edges: {
      e1: { id: "e1", source: { nodeId: "fpts", portId: "out" }, target: { nodeId: "flay", portId: "in" } },
      e2: { id: "e2", source: { nodeId: "flay", portId: "out" }, target: { nodeId: "floor", portId: "points" } },
      e3: { id: "e3", source: { nodeId: "bpt", portId: "out" }, target: { nodeId: "blay", portId: "in" } },
      e4: { id: "e4", source: { nodeId: "blay", portId: "out" }, target: { nodeId: "box", portId: "points" } },
      e5: { id: "e5", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
    },
    groups: {},
  };
}

function halfFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * fraction * 2 ** -24;
  if (exponent === 31) return fraction === 0 ? sign * Infinity : Number.NaN;
  return sign * (fraction + 1024) * 2 ** (exponent - 25);
}

/** What a light's map is in the plan: its matrices and the size of the texture its slot reads. */
interface MapFacts {
  readonly matrix?: ReadonlyArray<number>;
  readonly faces?: ReadonlyArray<ReadonlyArray<number>>;
  readonly light?: ReadonlyArray<number>;
  readonly dims: readonly [number, number];
}

interface Frame {
  /** The red channel's half-float bits, row-major. */
  readonly bits: Uint16Array;
  readonly map: MapFacts;
}

async function render(rig: Rig, light: Record<string, unknown>): Promise<Frame> {
  const backend = createVgpuBackend({ host: nodeGpuHost() });
  try {
    await backend.initialize({});
    const plan = compileGraph({ graph: graphFor(rig, light), settings: settingsFor(rig.size), registry, capabilities });
    expect(plan.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const output = plan.outputs.find((entry) => entry.nodeId === "out");
    expect(output?.space, "the share is taken in linear light; an unexpected space bends the ramp").toBe("encoded");
    const lit = (plan.passes as unknown as ReadonlyArray<{ readonly uniforms?: Record<string, ReadonlyArray<number>> }>).find(
      (pass) => pass.uniforms?.["shadow0Matrix"] !== undefined || pass.uniforms?.["shadow0Face0"] !== undefined,
    )?.uniforms;
    const layers = (plan.resources as unknown as ReadonlyArray<Record<string, unknown>>).find((resource) => resource["kind"] === "layers");
    const size = layers?.["size"] as readonly [number, number] | undefined;
    const map: MapFacts = {
      ...(lit?.["shadow0Matrix"] === undefined ? {} : { matrix: lit["shadow0Matrix"] }),
      ...(lit?.["shadow0Face0"] === undefined ? {} : { faces: [0, 1, 2, 3, 4, 5].map((face) => lit[`shadow0Face${face}`] as ReadonlyArray<number>) }),
      ...(lit?.["shadow0Light"] === undefined ? {} : { light: lit["shadow0Light"] }),
      dims: size ?? [0, 0],
    };
    const compiled = await backend.compile(plan);
    backend.render(compiled, {
      frame: { timeSeconds: 0, deltaSeconds: 1 / 60, frameIndex: 0, mode: "offline", randomSeed: 1 },
      pointer: { x: 0, y: 0, buttons: 0 },
      resolution: [rig.size, rig.size],
    });
    const image = await backend.readOutput(output?.resourceId ?? "");
    const view = new DataView(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
    const bits = new Uint16Array(image.width * image.height);
    for (let y = 0; y < image.height; y += 1) for (let x = 0; x < image.width; x += 1) bits[y * image.width + x] = view.getUint16(y * image.rowStride + x * 8, true);
    return { bits, map };
  } finally {
    backend.dispose();
  }
}

/** A column-major 4×4 (as a WGSL mat4x4f uniform) times a point. */
function apply(m: ReadonlyArray<number>, [x, y, z]: Vec3): [number, number, number, number] {
  const at = (index: number): number => m[index] as number;
  return [0, 1, 2, 3].map((row) => at(row) * x + at(4 + row) * y + at(8 + row) * z + at(12 + row)) as [number, number, number, number];
}

/** Where a world point falls in the light's map, in texels (uv × size), as the shader reads it. */
function mapPlace(kind: Rig["kind"], map: MapFacts, place: Vec3): readonly [number, number] {
  const [w, h] = map.dims;
  if (kind === "directional") {
    const clip = apply(map.matrix as ReadonlyArray<number>, place);
    return [(clip[0] * 0.5 + 0.5) * w, (0.5 - clip[1] * 0.5) * h];
  }
  if (kind === "spot") {
    const clip = apply(map.matrix as ReadonlyArray<number>, place);
    return [(clip[0] / clip[3] * 0.5 + 0.5) * w, (0.5 - (clip[1] / clip[3]) * 0.5) * h];
  }
  const lamp = map.light as ReadonlyArray<number>;
  const d = [place[0] - (lamp[0] as number), place[1] - (lamp[1] as number), place[2] - (lamp[2] as number)] as const;
  const a = d.map(Math.abs);
  const face = a[0]! >= a[1]! && a[0]! >= a[2]! ? (d[0] > 0 ? 0 : 1) : a[1]! >= a[2]! ? (d[1] > 0 ? 2 : 3) : d[2] > 0 ? 4 : 5;
  const clip = apply((map.faces as ReadonlyArray<ReadonlyArray<number>>)[face] as ReadonlyArray<number>, place);
  const tile = [w / 3, h / 2];
  const uv = [Math.min(1, Math.max(0, (clip[0] / clip[3]) * 0.5 + 0.5)), Math.min(1, Math.max(0, 0.5 - (clip[1] / clip[3]) * 0.5))];
  return [((face % 3) + uv[0]!) * tile[0]!, (Math.floor(face / 3) + uv[1]!) * tile[1]!];
}

/** The floor point a pixel's centre sees: the straight-down orthographic lens is affine in x and z. */
function floorOf(rig: Rig): (x: number, y: number) => Vec3 {
  const lens = cameraPayloadMatrix({ eye: [rig.edge, 6, 0], lookAt: [rig.edge, 0, 0], fovDeg: 50, near: 0.1, far: 40, ortho: true, orthoHeight: rig.orthoHeight }, 1);
  const ndc = (x: number, z: number): [number, number] => {
    const clip = transformPoint(lens, [x, 0, z]);
    return [clip[0] / clip[3], clip[1] / clip[3]];
  };
  const o = ndc(0, 0);
  const ex = ndc(1, 0);
  const ez = ndc(0, 1);
  const [a, c] = [ex[0] - o[0], ex[1] - o[1]];
  const [b, d] = [ez[0] - o[0], ez[1] - o[1]];
  const det = a * d - b * c;
  return (px, py) => {
    const nx = ((px + 0.5) / rig.size) * 2 - 1 - o[0];
    const ny = 1 - ((py + 0.5) / rig.size) * 2 - o[1];
    return [(d * nx - b * ny) / det, 0, (-c * nx + a * ny) / det];
  };
}

/** The step a half float takes at a value. */
const halfStep = (value: number): number => (value >= 2 ** -14 ? 2 ** (Math.floor(Math.log2(value)) - 10) : 2 ** -24);
/**
 * What rounding can move a pixel's linear value: the picture is rounded to a half float twice,
 * linear in the working target and encoded at the Output (through the sRGB curve's slope).
 */
function rounding(encoded: number): number {
  const slope = encoded <= 0.04045 ? 1 / 12.92 : (2.4 / 1.055) * ((encoded + 0.055) / 1.055) ** 1.4;
  return 0.5 * halfStep(encoded) * slope + 0.5 * halfStep(srgbToLinear(encoded));
}

describe("T1285 / T1967b: a soft shadow edge is a continuous ramp, every pixel the kernel's own arithmetic", () => {
  it.each(RIGS)("$name: a hard step at the texel boundary at Softness 0, and at 1 and more the box filter's straight ramp, exact at both plateaus", async (rig) => {
    // Required, never skipped: a skip on a machine without a GPU turns the only test that
    // can see a soft shadow into a green tick.
    const probe = await probeDawn();
    if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);

    const off = await render(rig, { shadows: false });
    const floor = floorOf(rig);
    for (const softness of rig.softness) {
      const where = `${rig.name}, Shadow Softness ${softness}`;
      const on = await render(rig, { shadows: true, shadowSoftness: softness });
      const { map } = on;
      expect(map.dims[0], `${where}: the plan carries a map`).toBeGreaterThan(0);

      /* The edge's image: the axis it lies along (the other one does not move along it) and
         the step's texel boundary. A boundary within a thousandth of a texel of a centre would
         leave which texel holds the occluder to rounding; the stage is chosen clear of that. */
      const [p0, p1] = [mapPlace(rig.kind, map, [rig.edge, 0, -0.2]), mapPlace(rig.kind, map, [rig.edge, 0, 0.2])];
      const axis = Math.abs((p0[0] as number) - (p1[0] as number)) < 1e-6 ? 0 : 1;
      expect(Math.abs((p0[axis] as number) - (p1[axis] as number)), `${where}: the edge is a line of one map coordinate`).toBeLessThan(1e-6);
      expect(Math.abs((p0[1 - axis] as number) - (p1[1 - axis] as number)), `${where}: and runs along the other`).toBeGreaterThan(1);
      const e = mapPlace(rig.kind, map, [rig.edge, 0, 0])[axis] as number;
      const fraction = e - 0.5 - Math.floor(e - 0.5);
      expect(Math.min(fraction, 1 - fraction), `${where}: the edge stands clear of a texel centre`).toBeGreaterThan(1e-3);
      const boundary = Math.ceil(e - 0.5);
      const sigma = Math.sign((mapPlace(rig.kind, map, [rig.edge + 0.01, 0, 0])[axis] as number) - e);
      const expected = (u: number): number =>
        softness === 0 ? (sigma * (u - boundary) > 0 ? 1 : 0) : Math.min(1, Math.max(0, (sigma * (u - boundary)) / (2 * softness + 1) + 0.5));

      const wrong: string[] = [];
      let penumbra = 0;
      const scan: Array<readonly [number, number]> = [];
      const uAt = (x: number, y: number): number => mapPlace(rig.kind, map, floor(x, y))[axis] as number;
      for (let y = 0; y < rig.size; y += 1) {
        for (let x = 0; x < rig.size; x += 1) {
          const u = uAt(x, y);
          /* The rasterizer puts a triangle's corners on a grid of 1/256 of a pixel, so the place
             a pixel's centre interpolates can stand that far off it: this much of u, either way. */
          const raster = (Math.abs(uAt(x + 1, y) - u) + Math.abs(uAt(x, y + 1) - u)) / 256;
          if (softness === 0 && Math.abs(u - boundary) < raster + 1e-4) continue;
          const s = expected(u);
          const at = y * rig.size + x;
          const [hOn, hOff] = [halfFloat(on.bits[at] as number), halfFloat(off.bits[at] as number)];
          expect(hOff, `${where}: the unshadowed floor at (${x}, ${y}) is lit`).toBeGreaterThan(0.1);
          const share = srgbToLinear(hOn) / srgbToLinear(hOff);
          if (y === rig.size / 2) scan.push([u, share]);
          if (s === 1) {
            if (on.bits[at] !== off.bits[at]) wrong.push(`(${x}, ${y}) u ${u.toFixed(3)}: lit, ${share.toFixed(5)} of the unshadowed`);
          } else if (s === 0) {
            if (on.bits[at] !== 0) wrong.push(`(${x}, ${y}) u ${u.toFixed(3)}: shadowed, ${share.toFixed(5)} of the unshadowed`);
          } else {
            penumbra += 1;
            const tolerance = (rounding(hOn) + s * rounding(hOff)) / srgbToLinear(hOff) + raster / (2 * softness + 1) + 1e-5;
            if (Math.abs(share - s) > tolerance) wrong.push(`(${x}, ${y}) u ${u.toFixed(3)}: ${share.toFixed(5)}, the kernel's ${s.toFixed(5)} ±${tolerance.toFixed(5)}`);
          }
        }
      }
      expect(wrong.slice(0, 10), `${where}: ${wrong.length} pixels off the kernel's arithmetic`).toEqual([]);

      if (softness === 0) {
        expect(penumbra, `${where}: Shadow Softness 0 is a hard edge`).toBe(0);
        continue;
      }
      /* A RAMP, NO PLATEAU INSIDE IT: along the middle row every pixel of the penumbra is a
         different share, in one direction. The staircase this replaces held one value across
         the 6 to 16 pixels of each texel. */
      const ramp = scan.filter(([u]) => expected(u) > 0 && expected(u) < 1).sort((a, b) => sigma * (a[0] - b[0]));
      expect(ramp.length, `${where}: the penumbra spans 2r+1 texels of the middle row`).toBeGreaterThan(2 * (2 * softness + 1));
      for (let i = 1; i < ramp.length; i += 1) {
        expect((ramp[i]?.[1] as number) > (ramp[i - 1]?.[1] as number), `${where}: the ramp holds or turns back at u ${(ramp[i]?.[0] as number).toFixed(3)}`).toBe(true);
      }
    }
  }, 300_000);
});
