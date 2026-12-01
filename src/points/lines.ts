/**
 * T1889b — LINES, the CPU reference (docs/strands-hair-design-2026-12-01.md, D3, D4, D17,
 * D20). What `src/nodes/shaders/scene-lines.wgsl.ts` does on the GPU, a function for each of
 * its texts, in the same order and with the same constants: the REPRESENTATION (where a
 * station of a line is, which way the line runs there, how thick it is) and the VISIBILITY
 * (the station pushed out to its two sides toward whoever looks, held to a floor in pixels).
 *
 * It is the tests' oracle, as `curve.ts` is the curve family's: a rendered line is compared
 * with the ribbon this builds, pixel for pixel. Nothing in the app calls it per frame.
 */

export type Vec3 = readonly [number, number, number];

export interface LineShape {
  /** The line's radius, world units. */
  readonly radius: number;
  /** The share of the radius kept at the last point. */
  readonly tipWidth: number;
  /** Where along the line (0 to 1) the taper begins. */
  readonly taperFrom: number;
  /** The narrowest a ribbon is drawn, in pixels. 0 is no floor. */
  readonly minPixelWidth: number;
  /** The share of the lines drawn. */
  readonly density: number;
}

export interface LineView {
  /** The pass's clip matrix, column-major. */
  readonly matrix: ArrayLike<number>;
  /** The height in pixels of the target the pass draws into. */
  readonly height: number;
  /** Who looks: xyz, and w = 1 a point, 0 a direction toward the viewer. */
  readonly viewer: readonly [number, number, number, number];
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a: Vec3): number => Math.sqrt(dot(a, a));
const normalize = (a: Vec3): Vec3 => scale(a, 1 / Math.max(length(a), 1e-30));
const smoothstep = (low: number, high: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - low) / (high - low)));
  return t * t * (3 - 2 * t);
};

/**
 * A line's own number in [0, 1): a PCG step on its row, 24 bits as a float. The same
 * integer arithmetic the shader does, so a line is kept here exactly when it is drawn.
 */
export function lineHash(line: number): number {
  let x = (Math.imul(line >>> 0, 747796405) + 2891336453) >>> 0;
  x = Math.imul(((x >>> ((x >>> 28) + 4)) ^ x) >>> 0, 277803737) >>> 0;
  x = ((x >>> 22) ^ x) >>> 0;
  return (x >>> 8) / 16777216;
}

/** Is this line drawn at this Density? */
export const lineKept = (line: number, density: number): boolean => lineHash(line) < density;

export interface LineStation {
  readonly position: Vec3;
  readonly tangent: Vec3;
  readonly radius: number;
  readonly along: number;
}

/** The stations a line of `cols` points is drawn with at this subdivision. */
export const lineStations = (cols: number, subdivisions = 1): number => (Math.max(cols, 1) - 1) * subdivisions + 1;

/**
 * A subdivided line's station: a place on the uniform Catmull-Rom spline through the
 * points, the line's ends mirrored, and the spline's own derivative there. At a point it is
 * the point, and the tangent the unsubdivided line has.
 */
function splineStation(points: ReadonlyArray<Vec3>, station: number, shape: LineShape, line: number, widths: ReadonlyArray<number> | undefined, subdivisions: number): LineStation {
  const last = Math.max(points.length, 1) - 1;
  const k = Math.min(Math.floor(station / subdivisions), last);
  const f = Math.floor(station / subdivisions) >= last ? 0 : (station % subdivisions) / subdivisions;
  const p1 = points[k] as Vec3;
  const p2 = points[Math.min(k + 1, last)] as Vec3;
  const p0 = k === 0 ? sub(scale(p1, 2), p2) : (points[k - 1] as Vec3);
  const p3 = k + 2 > last ? sub(scale(p2, 2), p1) : (points[k + 2] as Vec3);
  const a = add(add(sub(scale(p0, 2), scale(p1, 5)), scale(p2, 4)), scale(p3, -1));
  const b = add(add(add(scale(p0, -1), scale(p1, 3)), scale(p2, -3)), p3);
  const position = scale(add(add(add(scale(p1, 2), scale(sub(p2, p0), f)), scale(a, f * f)), scale(b, f * f * f)), 0.5);
  let along = scale(add(add(sub(p2, p0), scale(a, 2 * f)), scale(b, 3 * f * f)), 0.5);
  let back = Math.max(k, 1) - 1;
  for (let steps = 0; steps < points.length && dot(along, along) < 1e-20 && back > 0; steps += 1) {
    back -= 1;
    along = sub(p2, points[back] as Vec3);
  }
  const length2 = dot(along, along);
  const u = (k + f) / Math.max(last, 1);
  const taper = 1 + (shape.tipWidth - 1) * smoothstep(shape.taperFrom, 1, u);
  const width = (widths?.[k] ?? 1) + ((widths?.[Math.min(k + 1, last)] ?? 1) - (widths?.[k] ?? 1)) * f;
  return {
    position,
    tangent: length2 >= 1e-20 ? scale(along, 1 / Math.sqrt(length2)) : [0, 0, 1],
    along: u,
    radius: lineKept(line, shape.density) ? Math.max(shape.radius * width * taper, 0) : 0,
  };
}

/**
 * THE REPRESENTATION: station `k` of one line. `points` are the line's points in world
 * space, `widths` the mapped width per point (absent: 1), `line` its row in the claim.
 * `subdivisions` above 1: `k` counts the stations of the subdivided line (`lineStations`).
 */
export function lineStation(points: ReadonlyArray<Vec3>, k: number, shape: LineShape, line = 0, widths?: ReadonlyArray<number>, subdivisions = 1): LineStation {
  if (subdivisions > 1) return splineStation(points, k, shape, line, widths, subdivisions);
  const cols = Math.max(points.length, 1);
  const at = Math.min(k, cols - 1);
  const ahead = points[Math.min(at + 1, cols - 1)] as Vec3;
  let back = Math.max(at, 1) - 1;
  let along = sub(ahead, points[back] as Vec3);
  for (let steps = 0; steps < cols && dot(along, along) < 1e-20 && back > 0; steps += 1) {
    back -= 1;
    along = sub(ahead, points[back] as Vec3);
  }
  const length2 = dot(along, along);
  const u = at / Math.max(cols - 1, 1);
  const taper = 1 + (shape.tipWidth - 1) * smoothstep(shape.taperFrom, 1, u);
  return {
    position: points[at] as Vec3,
    tangent: length2 >= 1e-20 ? scale(along, 1 / Math.sqrt(length2)) : [0, 0, 1],
    along: u,
    radius: lineKept(line, shape.density) ? Math.max(shape.radius * (widths?.[at] ?? 1) * taper, 0) : 0,
  };
}

/** The one direction across the line the viewer can see; a view-perpendicular fallback when the line points at them. */
export function lineSide(tangent: Vec3, position: Vec3, viewer: LineView["viewer"]): Vec3 {
  const toViewer: Vec3 = viewer[3] > 0.5 ? sub([viewer[0], viewer[1], viewer[2]], position) : [viewer[0], viewer[1], viewer[2]];
  const view = scale(toViewer, 1 / Math.max(length(toViewer), 1e-6));
  const seen = cross(tangent, view);
  const sine = length(seen);
  const helper: Vec3 = Math.abs(view[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  let fallback = normalize(cross(view, helper));
  if (dot(fallback, seen) < 0) fallback = scale(fallback, -1);
  const t = smoothstep(0, 0.12, sine);
  const unit = scale(seen, 1 / Math.max(sine, 1e-6));
  return normalize(add(scale(fallback, 1 - t), scale(unit, t)));
}

export interface LineEdge {
  /** The two sides of the ribbon at this station, world space: across −1 and across +1. */
  readonly left: Vec3;
  readonly right: Vec3;
  /** True width over drawn width: 1 where the floor did not raise it. */
  readonly thin: number;
  /** The drawn half-width in pixels. */
  readonly drawnPixels: number;
  readonly station: LineStation;
}

/**
 * Does a station of this line cast into a light's shadow map? `thin` is its true width over
 * the map's floor of one texel. A line a texel wide or more always does at Shadow Density 1;
 * a thinner one does when its own number (another than Density's) is under its share.
 */
export const lineCasts = (line: number, thin: number, shadowDensity: number): boolean => lineHash((line + 2654435769) >>> 0) < Math.fround(thin * shadowDensity);

/**
 * THE VISIBILITY: every station of one line pushed out to its two sides, in order.
 * `shadowDensity` present: the view is a light's sweep, and a station that does not cast
 * (`lineCasts`) has no width.
 */
export function lineRibbon(points: ReadonlyArray<Vec3>, shape: LineShape, view: LineView, line = 0, widths?: ReadonlyArray<number>, shadowDensity?: number, subdivisions = 1): LineEdge[] {
  const m = view.matrix;
  const rowY = Math.hypot(m[1] ?? 0, m[5] ?? 0, m[9] ?? 0);
  return Array.from({ length: lineStations(points.length, subdivisions) }, (_, k) => {
    const station = lineStation(points, k, shape, line, widths, subdivisions);
    const p = station.position;
    const side = lineSide(station.tangent, p, view.viewer);
    const depth = Math.max(Math.abs((m[3] ?? 0) * p[0] + (m[7] ?? 0) * p[1] + (m[11] ?? 0) * p[2] + (m[15] ?? 0)), 1e-6);
    const pixelsPerUnit = Math.max(rowY * (view.height / 2), 1e-6) / depth;
    const floorRadius = (0.5 * shape.minPixelWidth) / pixelsPerUnit;
    const floored = station.radius > 0 ? Math.max(station.radius, floorRadius) : 0;
    const drawn = shadowDensity === undefined || (floored > 0 && lineCasts(line, station.radius / floored, shadowDensity)) ? floored : 0;
    return {
      left: add(p, scale(side, -drawn)),
      right: add(p, scale(side, drawn)),
      thin: floored > 0 ? station.radius / floored : 0,
      drawnPixels: drawn * pixelsPerUnit,
      station,
    };
  });
}

/**
 * THE COVERAGE MASK of a line's fragment at one pixel (`linesMaskWgsl`): which of the
 * target's `samples` samples (4 or 1) a line of this number keeps there when it covers
 * `alpha` of the ribbon it is drawn as. The count kept is `floor(alpha × samples + d)`, d a
 * number in [0, 1) of the line's and the pixel's; which ones, a run turned by the line's own.
 * Nothing in it is the frame's.
 */
export function lineMask(id: number, pixelX: number, pixelY: number, alpha: number, samples: number): number {
  const count = samples > 1 ? 4 : 1;
  const where = ((Math.imul(pixelX, 1973) + Math.imul(pixelY, 9277) + 26699) >>> 0) ^ (id >>> 0);
  const dither = lineHash(where >>> 0);
  const kept = Math.min(Math.floor(Math.fround(Math.fround(Math.fround(alpha) * count) + dither)), count);
  const turn = Math.min(Math.floor(Math.fround(lineHash((id + 15485863) >>> 0) * count)), count - 1);
  const run = ((1 << kept) - 1) >>> 0;
  return (((run << turn) | (run >>> (count - turn))) & ((1 << count) - 1)) >>> 0;
}

/** How much of its drawn ribbon a line covers: its share of the floor, fading out over its last twentieth. */
export const lineAlpha = (thin: number, along: number): number => Math.min(1, Math.max(0, thin)) * (1 - smoothstep(0.95, 1, along));

/** A world point in the pixels of a `width` × `height` target, y down, as the rasteriser places it. */
export function linePixel(point: Vec3, matrix: ArrayLike<number>, width: number, height: number): readonly [number, number] {
  const clip = (row: number): number => (matrix[row] ?? 0) * point[0] + (matrix[4 + row] ?? 0) * point[1] + (matrix[8 + row] ?? 0) * point[2] + (matrix[12 + row] ?? 0);
  const w = clip(3);
  return [(clip(0) / w * 0.5 + 0.5) * width, (0.5 - clip(1) / w * 0.5) * height];
}

/**
 * The pixels of a `width` × `height` target whose CENTRE a ribbon covers, as a mask: what a
 * one-sample rasteriser lights. A centre exactly on an edge is not decided here (the
 * rasteriser's rule for it is the device's), so a test lays its lines off the centres.
 */
export function lineCoverage(ribbon: ReadonlyArray<LineEdge>, matrix: ArrayLike<number>, width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  const inside = (p: readonly [number, number], a: readonly [number, number], b: readonly [number, number], c: readonly [number, number]): boolean => {
    const edge = (u: readonly [number, number], v: readonly [number, number]): number => (v[0] - u[0]) * (p[1] - u[1]) - (v[1] - u[1]) * (p[0] - u[0]);
    const e0 = edge(a, b), e1 = edge(b, c), e2 = edge(c, a);
    return (e0 > 0 && e1 > 0 && e2 > 0) || (e0 < 0 && e1 < 0 && e2 < 0);
  };
  for (let k = 0; k + 1 < ribbon.length; k += 1) {
    const a = linePixel((ribbon[k] as LineEdge).left, matrix, width, height);
    const b = linePixel((ribbon[k] as LineEdge).right, matrix, width, height);
    const c = linePixel((ribbon[k + 1] as LineEdge).left, matrix, width, height);
    const d = linePixel((ribbon[k + 1] as LineEdge).right, matrix, width, height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const p = [x + 0.5, y + 0.5] as const;
        if (inside(p, a, b, c) || inside(p, b, d, c)) mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

/**
 * THE HAIR MODEL, one light's worth: what `HAIR_LIGHT_WGSL` (`scene-render.wgsl.ts`) adds to
 * a fragment for a light of unit radiance, before the line's occlusion and root shade. The
 * same terms in the same order.
 *
 *  - PRIMARY: light off the fiber's surface. A Gaussian in `sin θ_light + sin θ_view` (the
 *    angles from the plane across the fiber), shifted by twice the cuticle's tilt and as
 *    wide as roughness squared; the cosine of half the angle round the fiber between light
 *    and view, over four; a dielectric's Fresnel term at index 1.55.
 *  - DIFFUSE: the coat's colour under the body-form lambert (wrapped), a third of it Kajiya's
 *    (a fiber across the light is bright, one along it dark).
 *
 * All four directions are unit; `tangent` runs first point to last, `toLight` and `toView`
 * leave the fragment, `normal` is the one the model shades by (the Geometry's Shade Normal).
 */
export interface HairLobe {
  /** After the line's own variation. */
  readonly roughness: number;
  /** Radians, after the line's own variation. */
  readonly shift: number;
  /** The line's true width over the width it is drawn at: under 1 its lobe is that much wider, up to twice. Absent: 1. */
  readonly thin?: number;
  /**
   * The lobes beyond the primary (slice 6), and their strengths. `lit` is the share of the
   * light that reached the fiber (a shadow, the Geometry's Occlusion): what Shade Color reads.
   */
  readonly lobes?: "secondary" | "full";
  readonly secondary?: number;
  readonly backlit?: number;
  readonly shadeColor?: number;
  readonly lit?: number;
  readonly specular: number;
  readonly scatter: number;
  readonly wrap: number;
}

export function hairLight(tangent: Vec3, toLight: Vec3, toView: Vec3, normal: Vec3, albedo: Vec3, lobe: HairLobe): Vec3 {
  const lambert = Math.min(1, Math.max(0, (dot(normal, toLight) + lobe.wrap) / ((1 + lobe.wrap) * (1 + lobe.wrap))));
  const sinL = dot(tangent, toLight);
  const sinV = dot(tangent, toView);
  const width = lobe.roughness * lobe.roughness * (2 - Math.min(1, Math.max(0, lobe.thin ?? 1)));
  const x = sinL + sinV - 2 * lobe.shift;
  const longitudinal = Math.exp((-0.5 * x * x) / (width * width)) / (2.50662827 * width);
  const lp = sub(toLight, scale(tangent, sinL));
  const vp = sub(toView, scale(tangent, sinV));
  const cosPhi = dot(lp, vp) / Math.sqrt(dot(lp, lp) * dot(vp, vp) + 1e-4);
  const cosHalfPhi = Math.sqrt(Math.min(1, Math.max(0, 0.5 + 0.5 * cosPhi)));
  const fresnel = 0.0465 + 0.9535 * (1 - Math.sqrt(Math.min(1, Math.max(0, 0.5 + 0.5 * dot(toView, toLight))))) ** 5;
  const primary = longitudinal * 0.25 * cosHalfPhi * fresnel * (2 * lobe.specular);
  const diffuse = lobe.scatter * (lambert + (1 - Math.abs(sinL) - lambert) * 0.33);
  if (lobe.lobes === undefined) return [primary + albedo[0] * diffuse, primary + albedo[1] * diffuse, primary + albedo[2] * diffuse];
  const clamp1 = (value: number): number => Math.min(1, Math.max(-1, value));
  const fresnelOf = (cosine: number): number => 0.0465 + 0.9535 * (1 - cosine) ** 5;
  const cosD = Math.cos(0.5 * Math.abs(Math.asin(clamp1(sinV)) - Math.asin(clamp1(sinL))));
  const flux = sinL + sinV;
  const glint: [number, number, number] = [primary, primary, primary];
  {
    /* Secondary (TRT): twice as wide, shifted the other way by four times the tilt, the fiber's colour. */
    const xs = flux + 4 * lobe.shift;
    const m = Math.exp((-0.5 * xs * xs) / (4 * width * width)) / (2.50662827 * 2 * width);
    const f = fresnelOf(0.5 * cosD);
    const scale3 = m * Math.exp(17 * cosPhi - 16.78) * (1 - f) * (1 - f) * f * (lobe.secondary ?? 1);
    for (let c = 0; c < 3; c += 1) glint[c] = (glint[c] as number) + scale3 * Math.max(albedo[c] as number, 1e-4) ** (0.8 / Math.max(cosD, 1e-3));
  }
  if (lobe.lobes === "full") {
    /* Transmission (TT): half as wide, strongest with the light behind the fiber, held to where the body is not in the way. */
    const xt = flux + lobe.shift;
    const m = Math.exp((-0.5 * xt * xt) / (0.25 * width * width)) / (2.50662827 * 0.5 * width);
    const a = 1 / (1.19 / Math.max(cosD, 1e-3) + 0.36 * cosD);
    const h = cosHalfPhi * (1 + a * (0.6 - 0.8 * cosPhi));
    const f = fresnelOf(cosD * Math.sqrt(Math.min(1, Math.max(0, 1 - h * h))));
    const through = smoothstep(-0.7, 0.1, dot(normal, toLight));
    const scale3 = m * Math.exp(-3.65 * cosPhi - 3.98) * (1 - f) * (1 - f) * (lobe.backlit ?? 1) * through;
    const power = (0.5 * Math.sqrt(Math.min(1, Math.max(0, 1 - h * h * a * a)))) / Math.max(cosD, 1e-3);
    for (let c = 0; c < 3; c += 1) glint[c] = (glint[c] as number) + scale3 * Math.max(albedo[c] as number, 1e-4) ** power;
  }
  /* Shade Color: in shade the diffuse term takes the fibers' own chroma, raised by how much light did not arrive. */
  const luma = Math.max(0.2126 * albedo[0] + 0.7152 * albedo[1] + 0.0722 * albedo[2], 1e-4);
  const exponent = (1 - Math.min(1, Math.max(0, lobe.lit ?? 1))) * (lobe.shadeColor ?? 1);
  return [0, 1, 2].map((c) => (glint[c] as number) + (albedo[c] as number) * Math.max((albedo[c] as number) / luma, 1e-4) ** exponent * diffuse) as unknown as Vec3;
}

/** A line's three numbers under the Hair model: its colour's, its roughness's and its shift's, each in [0, 1). */
export const hairNumbers = (id: number): readonly [number, number, number] => [lineHash(id >>> 0), lineHash((id + 7919) >>> 0), lineHash((id + 104729) >>> 0)];
