import { wgsl } from "../../runtime/backend/wgsl.ts";
import { WGSL_CHANNEL } from "./common.wgsl.ts";

/**
 * The Distance node's three shaders (T1997b): seed, flood, resolve.
 *
 * Every read is a `textureLoad` on whole pixels. The flood carries pixel offsets, and a
 * filtering sampler would average two neighbours' offsets into a point that is on no
 * contour; it also means an r32float input (a depth map) needs no float32-filterable
 * device (§V57). `position.xy` is this pass's pixel centre, top-down, so
 * `vec2i(position.xy)` is the pixel.
 *
 * THE FIELD between the passes (rgba16float): rg = the offset from this pixel's centre to
 * its nearest contour point, in pixels; b = 1 when rg is set; a = 1 inside the shape. An
 * OFFSET, not a position: a half float holds whole numbers exactly only to 2048, so a
 * position would lose sub-pixel precision on the right half of a 4K picture, while an
 * offset keeps the same relative precision at any distance (about 1 part in 2048).
 */

/**
 * Seed: where the contour crosses, to sub-pixel precision.
 *
 * `level` is the chosen channel minus the threshold, negated under Invert, so the shape is
 * `level > 0`. A pixel whose 4-neighbour is on the other side holds a crossing between the
 * two centres, at the fraction where a straight line between the two levels reaches zero.
 * For a hard matte that is the midpoint; for an anti-aliased one it follows the coverage,
 * which is why a soft edge gives a smooth field instead of a stair-stepped one. Both
 * pixels of the pair seed the same point, so the field is continuous across the contour.
 *
 * The node's own size may differ from the input's (its Common override), so a pixel reads
 * the input texel under its own centre.
 */
export const DISTANCE_SEED_WGSL = wgsl`${WGSL_CHANNEL}

struct Params {
  size: vec2f,
  channel: f32,
  threshold: f32,
  invert: f32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;

fn levelAt(p: vec2i) -> f32 {
  let own = vec2i(params.size);
  let q = clamp(p, vec2i(0), own - vec2i(1));
  let dims = vec2i(textureDimensions(inputTexture));
  let texel = vec2i(floor(((vec2f(q) + vec2f(0.5)) / params.size) * vec2f(dims)));
  let value = channelValue(textureLoad(inputTexture, clamp(texel, vec2i(0), dims - vec2i(1)), 0), params.channel);
  return select(value - params.threshold, params.threshold - value, params.invert > 0.5);
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let here = levelAt(p);
  let inside = here > 0.0;
  let steps = array<vec2i, 4>(vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1));
  var best = vec2f(0.0);
  var bestT = 2.0;
  for (var k = 0; k < 4; k = k + 1) {
    let there = levelAt(p + steps[k]);
    if ((there > 0.0) != inside) {
      // The levels straddle zero, so the difference is never zero.
      let t = clamp(here / (here - there), 0.0, 1.0);
      if (t < bestT) {
        bestT = t;
        best = vec2f(steps[k]) * t;
      }
    }
  }
  return vec4f(best, select(0.0, 1.0, bestT < 1.5), select(0.0, 1.0, inside));
}`;

/**
 * Flood: one jump-flooding step (Rong and Tan 2006). A pixel takes the nearest of its own
 * contour point and the ones its eight neighbours `step` pixels away hold, each moved by
 * the jump. Steps halve from pass to pass; a last pass at step 1 repairs most of what the
 * halving misses.
 */
export const DISTANCE_FLOOD_WGSL = wgsl`struct Params {
  step: f32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var fieldTexture: texture_2d<f32>;

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(position.xy);
  let size = vec2i(textureDimensions(fieldTexture));
  let step = i32(params.step + 0.5);
  let own = textureLoad(fieldTexture, p, 0);
  var best = own.rg;
  var has = own.b > 0.5;
  var bestD = dot(best, best);
  for (var j = -1; j <= 1; j = j + 1) {
    for (var i = -1; i <= 1; i = i + 1) {
      let jump = vec2i(i, j) * step;
      let q = p + jump;
      if ((i == 0 && j == 0) || any(q < vec2i(0)) || any(q >= size)) {
        continue;
      }
      let there = textureLoad(fieldTexture, q, 0);
      if (there.b > 0.5) {
        let candidate = there.rg + vec2f(jump);
        let d = dot(candidate, candidate);
        if (!has || d < bestD) {
          best = candidate;
          bestD = d;
          has = true;
        }
      }
    }
  }
  return vec4f(best, select(0.0, 1.0, has), own.a);
}`;

/**
 * Resolve: the flooded field as one of the node's outputs. `output` 0 is the signed
 * distance (negative inside, the Circle and Rectangle convention), 1 the unit normal (the
 * direction in which the signed distance grows, so it points away from the shape on both
 * sides of the contour), 2 the offset to the nearest contour point in uv.
 *
 * Past Reach, and where the picture holds no contour at all, the distance is Reach and the
 * vectors are zero: a consumer gets a flat, known value, never a jump-flood artefact.
 */
export const DISTANCE_RESOLVE_WGSL = wgsl`struct Params {
  size: vec2f,
  reach: f32,
  unit: f32,
  output: f32,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var fieldTexture: texture_2d<f32>;

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let field = textureLoad(fieldTexture, vec2i(position.xy), 0);
  let inside = field.a > 0.5;
  let length = length(field.rg);
  let found = field.b > 0.5 && length <= params.reach;
  let output = u32(params.output + 0.5);
  if (output == 1u) {
    if (!found || length <= 0.0) {
      return vec4f(0.0, 0.0, 0.0, 1.0);
    }
    return vec4f((field.rg / length) * select(-1.0, 1.0, inside), 0.0, 1.0);
  }
  if (output == 2u) {
    return vec4f(select(vec2f(0.0), field.rg / params.size, found), 0.0, 1.0);
  }
  let distance = select(params.reach, length, found) * select(1.0, -1.0, inside);
  let unit = u32(params.unit + 0.5);
  var value = distance / params.size.y;
  if (unit == 1u) {
    value = distance;
  } else if (unit == 2u) {
    value = distance / params.reach;
  }
  return vec4f(value, value, value, 1.0);
}`;
