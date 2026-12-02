import { describe, expect, it } from "vitest";

import { cameraPayloadMatrix, transformPoint } from "../../../domain/geometry/camera.ts";
import type { ProjectSettings } from "../../../domain/types/graph.ts";
import { BALL, BALL_TRIANGLES, BOX, ELL, FLOOR_HALF, SHADOW_TERMINATOR_MESHES, shadowTerminatorScene, type BallDraw, type Block, type ShadowTerminatorScene } from "../../../nodes/definitions/shadow-terminator.fixture.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1961b on a REAL device (§V147): A SHADOW IS READ ON THE SURFACE THE NORMALS DESCRIBE.
 *
 * The scenes are `shadow-terminator.fixture.ts`'s. Every comparison is between two pictures of
 * one scene on Dawn, or against arithmetic stated here, never a band fitted to a render.
 *
 * THE BALL. A convex body casts no shadow on its own lit side: a point of a sphere that faces
 * a light sees it. So where the 512-triangle ball's smooth surface faces a light, the right
 * shadow term is 1, and the picture with the light's shadow on is the picture with it off:
 * the ball's smooth shading, the same program less the shadow term. Before T1961b the flat
 * triangles read the shadow, and under a soft light that picture took per-triangle steps out
 * of the lit side; now it is the unshadowed bytes. The pixels asked are inside 0.95 of the
 * radius (the rim's last pixels mix the ball's back faces in) where the smooth sphere's own
 * lambert, at the pixel, is at least the stated floor (the last pixels before the terminator
 * are a soft light's own penumbra, which no lookup place removes). `BEFORE` is what the
 * pre-T1961b engine drew there, the same scenes and the same count.
 *
 * THE FLAT SCENE. A floor, a box and an L, every face flat: the fix must change nothing
 * there and let no light into a shadow. Each pixel whose view ray meets one face at its centre
 * and at its four corners is classed by casting rays toward the light from a square of places
 * across the light, a texel apart, out to a PCF reach and a texel either side (every tap the
 * kernel can read, T1967b): all clear is LIT; all blocked, with the surface the light's map
 * holds (where the ray leaves the last block toward the light) further away than the light's
 * bias and that reach, is SHADOWED; anything else is the penumbra and is not asked (nor is a
 * lit face grazed at a lambert under 0.5). A shadowed pixel is black (ambient 0), and a lit
 * one is the unshadowed picture's bytes, under a Spot too since B313. The L's notch is the
 * concave case: the arm along x throws its shadow across the notch floor and up the corner of
 * the other arm's inner wall. Measured besides when T1961b landed (not a gate here): these
 * pictures, and a point light's, were the pre-T1961b engine's bytes; T1967b's kernel and
 * B313's bias have moved them since.
 */

const SIZE = 256;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};
type Vec3 = readonly [number, number, number];
type Light = Record<string, unknown>;

/** The output's half floats, rgba, one frame. */
async function frame(scene: ShadowTerminatorScene): Promise<Uint16Array> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({ host: nodeGpuHost(), graph: shadowTerminatorScene(scene), settings: SETTINGS, frames: 2, outputNodeId: "render_shot", outputPortId: "out", meshes: SHADOW_TERMINATOR_MESHES });
  expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  const last = result.frames[result.frames.length - 1];
  if (last === undefined) throw new Error("no frame captured");
  expect([last.width, last.height, last.format]).toEqual([SIZE, SIZE, "rgba16float"]);
  return new Uint16Array(last.bytes.buffer, last.bytes.byteOffset, last.bytes.byteLength / 2);
}
function half(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  return exponent === 0 ? fraction * 2 ** -24 : (fraction + 1024) * 2 ** (exponent - 25);
}
/** A pixel's red, linear (the Output encodes for the display; the material is white). */
const red = (words: Uint16Array, x: number, y: number): number => {
  const value = half(words[(y * SIZE + x) * 4] as number);
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};
const sameBytes = (a: Uint16Array, b: Uint16Array, x: number, y: number, steps = 0): boolean => [0, 1, 2, 3].every((c) => Math.abs((a[(y * SIZE + x) * 4 + c] as number) - (b[(y * SIZE + x) * 4 + c] as number)) <= steps);

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3): Vec3 => scale(a, 1 / Math.hypot(a[0], a[1], a[2]));

// ---------------------------------------------------------------------------------------------
// The ball.

const BALL_HEIGHT = 2.4;
const BALL_CAMERA = { eye: [0, 0, 10], lookAt: [0, 0, 0], orthoHeight: BALL_HEIGHT };
/** A Spot four metres off along the diagonal of x and z, aimed at the ball: a 256-texel map, a texel about 2 cm at the ball. */
const SPOT: Light = { kind: "spot", position: [4, 0, 4], direction: [-1, 0, -1], cone: 60, coneSoftness: 0, falloff: "soft", intensity: 33, range: 20, shadows: true, shadowExtent: 12 };
/** A sun travelling along the same diagonal, its volume tight round the ball. */
const SUN: Light = { kind: "directional", direction: [-1, 0, -1], intensity: 1, shadows: true, shadowExtent: 1.2 };
const POINT: Light = { kind: "point", position: [4, 0, 4], falloff: "soft", intensity: 33, range: 20, shadows: true, shadowExtent: 12 };

/** The light's direction from a place on the smooth sphere: toward a lamp's position, against a sun's travel. */
const towardLight = (light: Light, place: Vec3): Vec3 =>
  light["kind"] === "directional" ? unit(scale(light["direction"] as Vec3, -1)) : unit(sub(light["position"] as Vec3, place));

/**
 * The pixels of the ball asked: inside 0.95 of the radius, on the given rows (all of them when
 * absent), where the smooth sphere's lambert at the pixel's centre is at least `floor`. Those
 * whose bytes differ between the two pictures are listed.
 */
function litSide(on: Uint16Array, off: Uint16Array, light: Light, floor: number, rows?: ReadonlyArray<number>): { readonly asked: number; readonly moved: ReadonlyArray<string> } {
  let asked = 0;
  const moved: string[] = [];
  for (const y of rows ?? Array.from({ length: SIZE }, (_, row) => row)) {
    for (let x = 0; x < SIZE; x += 1) {
      const u = ((x + 0.5) / SIZE) * BALL_HEIGHT - BALL_HEIGHT / 2;
      const v = BALL_HEIGHT / 2 - ((y + 0.5) / SIZE) * BALL_HEIGHT;
      if (u * u + v * v >= (0.95 * BALL.radius) ** 2) continue;
      const normal: Vec3 = [u, v, Math.sqrt(BALL.radius ** 2 - u * u - v * v)];
      if (dot(unit(normal), towardLight(light, normal)) < floor) continue;
      asked += 1;
      if (!sameBytes(on, off, x, y)) moved.push(`(${u.toFixed(3)}, ${v.toFixed(3)}): ${red(off, x, y).toFixed(4)} unshadowed, ${red(on, x, y).toFixed(4)} shadowed`);
    }
  }
  return { asked, moved };
}
/** The great circle in the lights' plane (they sit at y = 0): the ball's equator, the pixel rows either side of it. */
const EQUATOR = [SIZE / 2 - 1, SIZE / 2];

/**
 * What the pre-T1961b engine drew, the same scenes and the same pixels: how many moved with the
 * shadow on, and the most light one of them lost, as a share of its own.
 */
const BEFORE = {
  spot: "32 of 306 equator pixels, up to 38% of a pixel's light",
  sun: "49 of 28,238 pixels, up to 8%",
  point: "3 of 21,524 pixels, up to 20%",
} as const;

async function pair(light: Light, ball: BallDraw): Promise<readonly [Uint16Array, Uint16Array]> {
  return [await frame({ lights: [light], ball, camera: BALL_CAMERA }), await frame({ lights: [{ ...light, shadows: false }], ball, camera: BALL_CAMERA })];
}

describe("T1961b: a 512-triangle ball under a soft light is lit as the sphere it is shaded as, on Dawn (§V147)", () => {
  it("the fixture is the balloons' lobe: 512 triangles", () => {
    expect(BALL_TRIANGLES).toBe(512);
  });

  const draws: ReadonlyArray<BallDraw> = ["surface", "instance", "grid"];
  it.each(draws)(
    `a Spot at Shadow Softness 3, the ball drawn as %s: along the great circle in its plane, wherever the sphere's lambert is 0.1 or more, the shadowed ball is the unshadowed ball to the byte (before: ${BEFORE.spot})`,
    async (draw) => {
      const light = { ...SPOT, shadowSoftness: 3 };
      const [on, off] = await pair(light, draw);
      const side = litSide(on, off, light, 0.1, EQUATOR);
      expect(side.asked).toBe(306);
      expect(side.moved).toEqual([]);
    },
    240_000,
  );

  it.each(draws)(
    `a sun at Shadow Softness 4, its volume tight round the ball, drawn as %s: the whole side it lights, lambert 0.02 or more, is the unshadowed ball to the byte (before: ${BEFORE.sun})`,
    async (draw) => {
      const light = { ...SUN, shadowSoftness: 4 };
      const [on, off] = await pair(light, draw);
      const side = litSide(on, off, light, 0.02);
      expect(side.asked).toBe(28_238);
      expect(side.moved.slice(0, 12)).toEqual([]);
    },
    240_000,
  );

  it(`a point light's six faces at Shadow Softness 1: lambert 0.2 or more is the unshadowed ball to the byte (before: ${BEFORE.point})`, async () => {
    const light = { ...POINT, shadowSoftness: 1 };
    const [on, off] = await pair(light, "surface");
    const side = litSide(on, off, light, 0.2);
    expect(side.asked).toBe(21_524);
    expect(side.moved.slice(0, 12)).toEqual([]);
  }, 240_000);

  /*
   * THE OTHER SIDE: the ball's inside, a lamp at its centre and the lens inside too, looking at
   * the far wall. The light is on the side the normals point away from, where the patch does not
   * bulge (it bulges outward, away from the lamp), so the lookup must not move: moved outward by
   * the patch's height the wall would stand behind itself in the lamp's map and shade itself in
   * a pattern of its triangles. Nothing stands between the lamp and the wall, so the picture is
   * the unshadowed one, every pixel, to one step of a half float: the two are different programs
   * and four of these pixels round one product differently (the same four, by the same step,
   * with the lookup unmoved, as before T1961b). What this guards is the side the move is taken on.
   */
  it("inside the ball, a point light at its centre: the concave side reads its shadow unmoved, and nothing is shadowed", async () => {
    const light = { kind: "point", position: [0, 0, 0], falloff: "soft", intensity: 1, range: 3, shadows: true, shadowExtent: 3, shadowSoftness: 1 };
    const inside = { eye: [0, 0, 0.5], lookAt: [0, 0, -1], orthoHeight: 1.2, near: 0.001, far: 5 };
    const on = await frame({ lights: [light], ball: "surface", camera: inside });
    const off = await frame({ lights: [{ ...light, shadows: false }], ball: "surface", camera: inside });
    const moved: string[] = [];
    for (let pixel = 0; pixel < SIZE * SIZE; pixel += 1) {
      if ([0, 1, 2].some((c) => Math.abs((on[pixel * 4 + c] as number) - (off[pixel * 4 + c] as number)) > 1)) moved.push(`(${pixel % SIZE}, ${Math.floor(pixel / SIZE)}): ${red(off, pixel % SIZE, Math.floor(pixel / SIZE)).toFixed(4)} unshadowed, ${red(on, pixel % SIZE, Math.floor(pixel / SIZE)).toFixed(4)} shadowed`);
    }
    expect(red(off, SIZE / 2, SIZE / 2)).toBeGreaterThan(0.1);
    expect(moved.slice(0, 12)).toEqual([]);
  }, 240_000);
});

// ---------------------------------------------------------------------------------------------
// The flat scene.

const FLAT_HEIGHT = 5.5;
const FLAT_EYE: Vec3 = [5, 5, 6];
const FLAT_AIM: Vec3 = [0.6, 0.2, 0.4];
const FLAT_CAMERA = { eye: [...FLAT_EYE], lookAt: [...FLAT_AIM], orthoHeight: FLAT_HEIGHT };
/** The sun travels down, toward −x and toward +z: the L's arm along x shades the notch's floor and the corner of the other arm's inner wall (x = −0.5), which faces it at lambert 0.54, as the floor does. */
const TRAVEL: Vec3 = [-1, -1, 1.2];
const SUN_EXTENT = 4;
/** The spot stands off the same way, aimed at the notch. */
const LAMP: Vec3 = [2.8, 3, -3.4];
/**
 * A second spot, standing off the box's other side and higher, aimed at it: the box throws a
 * shadow a metre and more long across floor it meets at lambert 0.55 to 0.65, so the box's
 * contact shadow is asked (the first spot meets that floor under 0.5).
 */
const OVER: Vec3 = [-1.25, 4.5, -2.25];
/** A lit face is asked where its lambert is 0.5 or more: a grazing face is the slope bias's matter, not the lookup's. */
const ASKED_LAMBERT = 0.5;

/** A face hit by a ray: its place, its outward normal, which face of what. */
interface Hit {
  readonly t: number;
  readonly place: Vec3;
  readonly normal: Vec3;
  readonly face: string;
}
const BLOCKS: ReadonlyArray<readonly [string, Block]> = [["box", BOX], ["ell0", ELL[0]], ["ell1", ELL[1]], ["ell2", ELL[2]]];
/** The nearest block a ray meets beyond `from` (slab test), or none. */
function hitBlocks(origin: Vec3, direction: Vec3, from = 0): Hit | undefined {
  let best: Hit | undefined;
  for (const [name, [min, max]] of BLOCKS) {
    let near = -Infinity;
    let far = Infinity;
    let axis = 0;
    let sign = 0;
    for (let a = 0; a < 3; a += 1) {
      const [o, d, low, high] = [origin[a] as number, direction[a] as number, min[a] as number, max[a] as number];
      if (Math.abs(d) < 1e-12) {
        if (o < low || o > high) near = Infinity;
        continue;
      }
      const t0 = (low - o) / d;
      const t1 = (high - o) / d;
      const enter = Math.min(t0, t1);
      if (enter > near) {
        near = enter;
        axis = a;
        sign = t0 < t1 ? -1 : 1;
      }
      far = Math.min(far, Math.max(t0, t1));
    }
    if (near <= far && near > from && (best === undefined || near < best.t)) {
      const normal: [number, number, number] = [0, 0, 0];
      normal[axis] = sign;
      best = { t: near, place: add(origin, scale(direction, near)), normal, face: `${name}${"xyz"[axis]}${sign}` };
    }
  }
  return best;
}
/** What a view ray meets first: a block, or the floor. */
function hitScene(origin: Vec3, direction: Vec3): Hit | undefined {
  const block = hitBlocks(origin, direction);
  const t = direction[1] < 0 ? -origin[1] / direction[1] : Infinity;
  const floor = add(origin, scale(direction, t));
  const onFloor = Number.isFinite(t) && Math.abs(floor[0]) < FLOOR_HALF && Math.abs(floor[2]) < FLOOR_HALF;
  if (onFloor && (block === undefined || t < block.t)) return { t, place: floor, normal: [0, 1, 0], face: "floor" };
  return block;
}

/** The view ray of a pixel at (u, v) in pixels, from the lens's own basis (checked against its matrix below). */
const forward = unit(sub(FLAT_AIM, FLAT_EYE));
const right = unit(cross(forward, [0, 1, 0]));
const up = cross(right, forward);
function viewRay(u: number, v: number): readonly [Vec3, Vec3] {
  const x = (u / SIZE) * 2 - 1;
  const y = 1 - (v / SIZE) * 2;
  return [add(FLAT_EYE, add(scale(right, (x * FLAT_HEIGHT) / 2), scale(up, (y * FLAT_HEIGHT) / 2))), forward];
}

interface Caster {
  /** Unit vector from a place toward the light, and how far the light is (Infinity for a sun). */
  readonly toward: (place: Vec3) => readonly [Vec3, number];
  /** One shadow-map texel across the light at a place, in metres. */
  readonly texel: (place: Vec3) => number;
  /** The light's bias at a place, in metres along the light (the shader's, for lambert `l`). */
  readonly bias: (place: Vec3, l: number) => number;
  readonly softness: number;
}
/** The sun: an orthographic map 2 × SIZE texels over 2 × extent, depth over 3 × extent; T624's bias, its slope term times the reach. */
const sunCaster = (softness: number): Caster => ({
  toward: () => [unit(scale(TRAVEL, -1)), Infinity],
  texel: () => (2 * SUN_EXTENT) / (2 * SIZE),
  bias: (_place, l) => (0.0015 + 0.012 * (1 - l) * (softness === 0 ? 1 : softness + 1)) * (3 * SUN_EXTENT - 0.01),
  softness,
});
/**
 * The spot: a perspective map SIZE texels high over its cone. The bias that classes a pixel
 * SHADOWED is T1915b's, from before B313 (one texel and 2 (1 − λ)(r + 1) more at the place, and
 * a millimetre): B313 raised the slope term to cover the kernel's reach, and a pixel the old,
 * smaller bias kept dark (the box's contact shadow on the floor, the L's in its notch) must still
 * be black, so no light came in under an occluder with the larger one.
 */
const SPOT_CONE = 100;
const spotCaster = (softness: number, lamp: Vec3 = LAMP): Caster => {
  /* `spotShadowMatrix`: the cone fits the map with the kernel's reach (softness + 1 texels) to spare either side. */
  const tangent = Math.tan(((SPOT_CONE / 2) * Math.PI) / 180) * (SIZE / (SIZE - 2 * (softness + 1)));
  const texel = (place: Vec3): number => (2 * Math.hypot(...sub(lamp, place)) * tangent) / SIZE;
  return {
    toward: (place) => [unit(sub(lamp, place)), Math.hypot(...sub(lamp, place))],
    texel,
    bias: (place, l) => texel(place) * (1 + 2 * (1 - l) * (softness + 1)) + 1e-3,
    softness,
  };
};

type Class = "lit" | "shadowed" | "penumbra";
/**
 * How far along a ray toward the light the surface a light's map holds stands: where the ray
 * leaves the last block it crosses before the light (the first surface the light sees), a ray
 * that starts inside a block included. None when no block stands between the place and the light.
 */
function mapSurface(from: Vec3, direction: Vec3, distance: number): number | undefined {
  let front: number | undefined;
  for (const [, [min, max]] of BLOCKS) {
    let near = -Infinity;
    let far = Infinity;
    for (let a = 0; a < 3; a += 1) {
      const [o, d, low, high] = [from[a] as number, direction[a] as number, min[a] as number, max[a] as number];
      if (Math.abs(d) < 1e-12) {
        if (o <= low || o >= high) near = Infinity;
        continue;
      }
      near = Math.max(near, Math.min((low - o) / d, (high - o) / d));
      far = Math.min(far, Math.max((low - o) / d, (high - o) / d));
    }
    if (near <= far && far > 0 && near < distance) front = Math.max(front ?? 0, Math.min(far, distance));
  }
  return front;
}
/**
 * Rays toward the light from the places on the face's own plane that a square across the light
 * projects to, a texel apart, out to (softness + 2) texels either side: every tap the kernel
 * reads, the outer ring of the weighted box at softness + 1 (T1967b) and a texel more. A place
 * inside a block is blocked where its ray leaves the block (a ray cannot start in a solid and be
 * clear: beside the foot of a lit wall the kernel reads the wall, and under a box the map holds
 * the box's top). A face turned from the light is not asked (it is black with or without a
 * shadow), nor is one met at a lambert under `ASKED_LAMBERT`.
 */
function classify(hit: Hit, caster: Caster): Class {
  const [toward] = caster.toward(hit.place);
  const lambert = Math.max(dot(hit.normal, toward), 0);
  if (lambert < ASKED_LAMBERT) return "penumbra";
  const across = unit(cross(toward, Math.abs(toward[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const along = cross(toward, across);
  const steps = caster.softness + 2;
  const texel = caster.texel(hit.place);
  const reach = steps * texel;
  const bias = caster.bias(hit.place, lambert);
  let clear = 0;
  let deep = 0;
  for (let a = -steps; a <= steps; a += 1) {
    for (let b = -steps; b <= steps; b += 1) {
      const aside = add(scale(across, a * texel), scale(along, b * texel));
      const from = add(add(hit.place, scale(hit.normal, 1e-5)), add(aside, scale(toward, lambert > 0 ? -dot(hit.normal, aside) / lambert : 0)));
      const [direction, distance] = caster.toward(from);
      const front = mapSurface(from, direction, distance);
      if (front === undefined) clear += 1;
      else if (front > bias + reach) deep += 1;
    }
  }
  const all = (2 * steps + 1) ** 2;
  return clear === all ? "lit" : deep === all ? "shadowed" : "penumbra";
}

describe("T1961b: flat faces read their shadows where they always did, on Dawn (§V147)", () => {
  it("the view rays are the lens's: a ray's origin and a point along it project to the pixel they are for", () => {
    const matrix = cameraPayloadMatrix({ eye: FLAT_EYE, lookAt: FLAT_AIM, fovDeg: 50, near: 0.1, far: 40, ortho: true, orthoHeight: FLAT_HEIGHT }, 1);
    for (const [u, v] of [[0.5, 0.5], [100.5, 30.5], [255.5, 200.5]] as const) {
      const [origin, direction] = viewRay(u, v);
      for (const place of [origin, add(origin, scale(direction, 7))]) {
        const clip = transformPoint(matrix, place);
        expect([(clip[0] / clip[3] + 1) * 0.5 * SIZE, (1 - clip[1] / clip[3]) * 0.5 * SIZE].map((value) => value.toFixed(3))).toEqual([u.toFixed(3), v.toFixed(3)]);
      }
    }
  });

  /**
   * What a picture is asked: lit and shadowed in the notch, at least `floor` shadowed floor pixels
   * round the box, and the lit bytes to `steps` steps of a half float. A Spot's lit floor is asked
   * against the same Spot as a row of the light table (it does not cast): the two are different
   * programs and round a product differently, by one step, at a few pixels of 40,000.
   */
  const SUN_ASKS = { notch: true, floor: 2_000, steps: 0 };
  /*
   * B313: the Spot's lit faces are the unshadowed bytes. Before, its slope term (T1915b, one
   * texel and 2 (1 − λ)(r + 1) more) fell short of a plane's own depth over the kernel's reach,
   * and its lit faces acned here by up to a quarter at lambert 0.56 to 0.75 (before and after
   * T1961b alike: a flat face's patch height is zero). A shadowed pixel is still asked to stay
   * black, by the old bias's margin (see `spotCaster`): no light leaks in.
   */
  it.each([
    ["a hard sun", { kind: "directional", direction: [...TRAVEL], intensity: 1, shadows: true, shadowExtent: SUN_EXTENT, shadowSoftness: 0 }, sunCaster(0), SUN_ASKS],
    ["a soft sun (Shadow Softness 2)", { kind: "directional", direction: [...TRAVEL], intensity: 1, shadows: true, shadowExtent: SUN_EXTENT, shadowSoftness: 2 }, sunCaster(2), SUN_ASKS],
    [
      "a soft spot (Shadow Softness 2)",
      { kind: "spot", position: [...LAMP], direction: sub([-0.2, 0, 0.2], LAMP), cone: SPOT_CONE, coneSoftness: 0, falloff: "soft", intensity: 20, range: 20, shadows: true, shadowExtent: 12, shadowSoftness: 2 },
      spotCaster(2),
      { notch: true, floor: 0, steps: 1 },
    ],
    [
      "a soft spot off the box's other side (Shadow Softness 2)",
      { kind: "spot", position: [...OVER], direction: sub([2.5, 0, 1.5], OVER), cone: SPOT_CONE, coneSoftness: 0, falloff: "soft", intensity: 20, range: 20, shadows: true, shadowExtent: 12, shadowSoftness: 2 },
      spotCaster(2, OVER),
      { notch: false, floor: 500, steps: 1 },
    ],
  ] as const)("%s: the box's shadow on the floor and the L's in its own notch; shadowed pixels are black and lit ones the unshadowed bytes", async (_name, light, caster, asks) => {
    const on = await frame({ lights: [light], flat: true, camera: FLAT_CAMERA });
    const off = await frame({ lights: [{ ...light, shadows: false }], flat: true, camera: FLAT_CAMERA });
    const counts = { lit: 0, shadowed: 0, penumbra: 0 };
    const where = new Map<string, { lit: number; shadowed: number }>();
    const wrong: string[] = [];
    for (let y = 0; y < SIZE; y += 1) {
      for (let x = 0; x < SIZE; x += 1) {
        const hits = [[x + 0.5, y + 0.5], [x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]].map(([u, v]) => hitScene(...viewRay(u as number, v as number)));
        const hit = hits[0];
        if (hit === undefined || hits.some((each) => each?.face !== hit.face)) continue;
        const kind = classify(hit, caster);
        counts[kind] += 1;
        if (kind === "penumbra") continue;
        /* The notch: the floor inside the L's embrace, and the arm along z's inner wall (x = −0.5, facing +x). */
        const inNotch = hit.face === "floor" && hit.place[0] > -0.5 && hit.place[0] < 1 && hit.place[2] > -0.5 && hit.place[2] < 1;
        const region = inNotch ? "notch floor" : hit.face === "ell2x1" ? "notch wall" : hit.face;
        const tally = where.get(region) ?? { lit: 0, shadowed: 0 };
        tally[kind] += 1;
        where.set(region, tally);
        if (kind === "lit" ? !sameBytes(on, off, x, y, asks.steps) : red(on, x, y) !== 0) wrong.push(`${kind} ${hit.face} (${x}, ${y}): ${red(off, x, y).toFixed(4)} unshadowed, ${red(on, x, y).toFixed(4)} shadowed`);
      }
    }
    expect(wrong.slice(0, 12)).toEqual([]);
    // What was asked, so that a scene that framed nothing cannot pass: the concave corner's floor and wall each hold lit and
    // shadowed pixels (the suns': eight hundred to twelve hundred and four hundred and fifty to thirteen hundred; the first
    // spot's: three hundred and forty to nine hundred and seventy), under the suns the floor round the box holds three and a
    // half thousand shadowed ones, and under the second spot nine hundred and fifty, the box's contact shadow among them.
    const asked = (region: string): readonly [boolean, boolean] => [(where.get(region)?.lit ?? 0) > 50, (where.get(region)?.shadowed ?? 0) > 50];
    if (asks.notch) expect([asked("notch floor"), asked("notch wall")]).toEqual([[true, true], [true, true]]);
    expect(counts.lit).toBeGreaterThan(20_000);
    expect(where.get("floor")?.shadowed ?? 0).toBeGreaterThanOrEqual(asks.floor);
  }, 240_000);
});
