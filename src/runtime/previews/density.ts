import type { DrawPassDescriptor } from "../backend/plan.ts";

/**
 * T1919b — A TILE DRAWS WHAT ITS PIXELS CAN SHOW, NOT WHAT THE NODE HOLDS.
 *
 * A synthesized tile of a pointset splatted every point the node has, and a Lines tile
 * repeated the Render's whole draw: on the owner's fur network two tiles of 1,000,000
 * points and one of the whole coat were about 30 of the frame's 55 ms, for pictures a few
 * hundred pixels wide. A tile of 384 x 216 pixels has 82,944 of them; a million discs four
 * pixels across cover each one about 150 times over.
 *
 * So a draw that repeats per element states its cap, and the tile draws every `stride`-th
 * element: element `instance * stride`. The subset is the same on every frame (it is a
 * function of the index alone, so nothing boils) and it is spread over the whole set (the
 * first N of a set ordered by emission or by mesh face would be one corner of it).
 *
 * The compiler states the cap against its NOMINAL tile and `buildPreviewProgram` restates
 * it against the tile that was granted, as it does the splat's pixel size (T952): how many
 * pixels there are is a fact about where the picture lives. A tile zoomed up to 2592
 * pixels is granted more elements, up to all of them.
 */
export interface PreviewDensityCap {
  /** The draw pass this caps (one of the row's `synthesis.passes`). */
  readonly passId: string;
  /** The elements the node holds: points, or lines. */
  readonly count: number;
  /** Elements drawn for each pixel of the tile, at most. */
  readonly perPixel: number;
  /** Where the shader reads the stride: a uniform by name, and the component of it. */
  readonly stride: { readonly uniform: string; readonly component: number };
  /**
   * Lines only: a line of a strided set is drawn wider by the stride, so the area the set
   * covers stays what it was (the Geometry's own Keep Coverage rule, `lineUniforms`).
   * `base` is the value at stride 1.
   */
  readonly widen?: { readonly uniform: string; readonly component: number; readonly base: number };
}

/**
 * Points for each pixel of a tile. A disc is 4 pixels across (`POINTS_PREVIEW_DIAMETER_PX`),
 * about 12 pixels of area, so at 4 a pixel every pixel of a filled region is under some
 * fifty discs: saturated, as the full set is. The owner's figure (§T1919b).
 */
export const POINTS_PER_TILE_PIXEL = 4;

/**
 * Lines for each pixel of a tile. A line is at least a pixel wide (the Geometry's pixel
 * floor) and several long, so one line to four pixels still covers a filled region
 * several times over.
 */
export const LINES_PER_TILE_PIXEL = 0.25;

/** The stride a set of `count` elements is drawn at in a tile of `size`, and the instances that leaves. */
export function previewStride(
  count: number,
  size: readonly [number, number],
  perPixel: number,
): { readonly stride: number; readonly instances: number } {
  const total = Math.max(0, Math.floor(count));
  const budget = Math.max(1, Math.floor(Math.max(1, size[0]) * Math.max(1, size[1]) * perPixel));
  const stride = Math.max(1, Math.ceil(total / budget));
  return { stride, instances: Math.ceil(total / stride) };
}

/** `pass` as a tile of `size` draws it: the instances and the stride of `cap`. Values and a count, never structure (§V5). */
export function capDensity(pass: DrawPassDescriptor, cap: PreviewDensityCap, size: readonly [number, number]): DrawPassDescriptor {
  const { stride, instances } = previewStride(cap.count, size, cap.perPixel);
  const set = (uniforms: NonNullable<DrawPassDescriptor["uniforms"]>, name: string, component: number, value: number) => {
    const row = uniforms[name];
    if (row === undefined) throw new Error(`preview density cap: pass "${pass.id}" declares no "${name}" uniform`);
    if (typeof row === "number") return { ...uniforms, [name]: value };
    const next = [...(row as readonly number[])];
    next[component] = value;
    return { ...uniforms, [name]: next };
  };
  let uniforms = set(pass.uniforms ?? {}, cap.stride.uniform, cap.stride.component, stride);
  if (cap.widen !== undefined) uniforms = set(uniforms, cap.widen.uniform, cap.widen.component, cap.widen.base * stride);
  return { ...pass, instances: Math.max(1, instances), uniforms };
}
