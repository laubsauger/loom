import { wgsl } from "../../runtime/backend/wgsl.ts";
import { BODY_HEADER_WORDS } from "../../points/body-stream.ts";

/**
 * T1891b — BODY MESH IN's three passes. The bytes are `points/body-stream.ts`'s: a sample
 * and a reference, each a 16-word header then J joints and V vertices as f32 triples, read
 * here as `array<u32>` and bitcast, so a word arrives exactly as the client wrote it.
 *
 * Thread `i` of the pose pass is slot `i` of the wire: joints first (0..J−1), then the
 * vertices. A joint writes the `joints` pointset, a vertex the `out` pointset.
 *
 * ## The glide (design note `docs/live-body-mesh-design-2026-12-01.md`)
 *
 * The first frame that sees a new sample (its `seq` differs from the one `state` recorded)
 * LATCHES the pose that frame would have shown — last frame's output, still in the buffer —
 * into `latched`, and the advance pass records that frame's absolute clock as the start. The
 * shown pose is then `mix(latched, newest, (absTime − start) ÷ interval)`, clamped. It cannot
 * jump under jitter: an early sample starts its glide from wherever the last one had got to.
 * A change of `motion` (a new person, a reconnect, a topology change), the first sample ever
 * and Interpolate off SNAP: the latch is the newest sample itself.
 */

/** The block the pose and advance passes share; fields by name (the backend fills by name). */
const POSE_PARAMS = `struct PoseParams {
  vertices: u32,
  joints: u32,
  recenter: u32,
  interpolate: u32,
  pointX: f32,
  pointY: f32,
  pointZ: f32,
  turnCos: f32,
  turnSin: f32,
  positionAt: u32,
  restAt: u32,
  jointRestAt: u32,
  absTimeSeconds: f32,
};`;

export const BODY_POSE_WGSL = wgsl`${POSE_PARAMS}

@group(0) @binding(0) var<uniform> params: PoseParams;
@group(0) @binding(2) var<storage, read> sample: array<u32>;
@group(0) @binding(3) var<storage, read> reference: array<u32>;
@group(0) @binding(4) var<storage, read> state: array<u32>;
@group(0) @binding(5) var<storage, read_write> latched: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> points: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> joints: array<vec4f>;

// Header words (BODY_HEADER in points/body-stream.ts): 0 seq, 1 motion, 3 interval, 4..6 anchor.
const HEADER = ${BODY_HEADER_WORDS}u;

fn sampleVec(slot: u32) -> vec3f {
  let at = HEADER + slot * 3u;
  return vec3f(bitcast<f32>(sample[at]), bitcast<f32>(sample[at + 1u]), bitcast<f32>(sample[at + 2u]));
}

fn referenceVec(slot: u32) -> vec3f {
  let at = HEADER + slot * 3u;
  return vec3f(bitcast<f32>(reference[at]), bitcast<f32>(reference[at + 1u]), bitcast<f32>(reference[at + 2u]));
}

fn sampleAnchor() -> vec3f {
  return vec3f(bitcast<f32>(sample[4]), bitcast<f32>(sample[5]), bitcast<f32>(sample[6]));
}

fn referenceAnchor() -> vec3f {
  return vec3f(bitcast<f32>(reference[4]), bitcast<f32>(reference[5]), bitcast<f32>(reference[6]));
}

// Recenter (0 Off, 1 Reference, 2 Follow) takes the anchor's x and z away, keeping height;
// then Turn about the vertical, then Stage Point.
fn place(p: vec3f, anchor: vec3f) -> vec3f {
  var q = p;
  if (params.recenter != 0u) {
    q = vec3f(q.x - anchor.x, q.y, q.z - anchor.z);
  }
  let turned = vec3f(params.turnCos * q.x + params.turnSin * q.z, q.y, params.turnCos * q.z - params.turnSin * q.x);
  return turned + vec3f(params.pointX, params.pointY, params.pointZ);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let slot = gid.x;
  if (slot >= params.joints + params.vertices) {
    return;
  }
  let seq = sample[0];
  // Nothing has arrived: the outputs keep what they hold (zero until the first sample).
  if (seq == 0u) {
    return;
  }
  let referenced = reference[0] != 0u;
  var anchor = sampleAnchor();
  if (params.recenter == 1u && referenced) {
    anchor = referenceAnchor();
  }
  let goal = place(sampleVec(slot), anchor);
  var rest = goal;
  if (referenced) {
    rest = place(referenceVec(slot), referenceAnchor());
  }

  let isJoint = slot < params.joints;
  var outAt = params.positionAt + slot - params.joints;
  var restAt = params.restAt + slot - params.joints;
  if (isJoint) {
    outAt = slot;
    restAt = params.jointRestAt + slot;
  }
  var shown = vec3f(0.0);
  if (isJoint) {
    shown = joints[outAt].xyz;
  } else {
    shown = points[outAt].xyz;
  }

  let fresh = seq != state[0];
  let snap = state[0] == 0u || sample[1] != state[1] || params.interpolate == 0u;
  var start = bitcast<f32>(state[2]);
  var origin = latched[slot].xyz;
  if (fresh) {
    origin = select(shown, goal, snap);
    latched[slot] = vec4f(origin, 0.0);
    start = params.absTimeSeconds;
  }
  let interval = bitcast<f32>(sample[3]);
  var alpha = 1.0;
  if (params.interpolate != 0u && interval > 0.0 && params.absTimeSeconds >= start) {
    alpha = clamp((params.absTimeSeconds - start) / interval, 0.0, 1.0);
  }
  let posed = mix(origin, goal, alpha);

  if (isJoint) {
    joints[outAt] = vec4f(posed, 0.0);
    joints[restAt] = vec4f(rest, 0.0);
  } else {
    points[outAt] = vec4f(posed, 0.0);
    points[restAt] = vec4f(rest, 0.0);
  }
}`;

/**
 * One thread, after the pose pass: record the newest sample as seen, with this frame's
 * clock as its glide's start. Separate so no pose thread reads a state another one wrote.
 */
export const BODY_ADVANCE_WGSL = wgsl`${POSE_PARAMS}

@group(0) @binding(0) var<uniform> params: PoseParams;
@group(0) @binding(2) var<storage, read> sample: array<u32>;
@group(0) @binding(3) var<storage, read_write> state: array<u32>;

@compute @workgroup_size(1)
fn main() {
  let seq = sample[0];
  if (seq == 0u || seq == state[0]) {
    return;
  }
  state[0] = seq;
  state[1] = sample[1];
  state[2] = bitcast<u32>(params.absTimeSeconds);
}`;

/**
 * Vertex normals of the posed and the reference surface: the sum of the cross products of
 * the triangles that touch the vertex (each weighted by its area, as the cross product is),
 * normalised. The triangles wind counter-clockwise seen from outside (measured on HMR
 * Studio's MHR mesh), so the normal points out. A vertex with no area keeps +Y.
 */
export const BODY_NORMALS_WGSL = wgsl`struct NormalParams {
  vertices: u32,
  positionAt: u32,
  normalAt: u32,
  restAt: u32,
  restNormalAt: u32,
};

@group(0) @binding(0) var<uniform> params: NormalParams;
@group(0) @binding(2) var<storage, read> indices: array<u32>;
@group(0) @binding(3) var<storage, read> adjacency: array<u32>;
@group(0) @binding(4) var<storage, read_write> points: array<vec4f>;

fn unit(n: vec3f) -> vec3f {
  let length2 = dot(n, n);
  if (length2 > 0.0) {
    return n * inverseSqrt(length2);
  }
  return vec3f(0.0, 1.0, 0.0);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let vertex = gid.x;
  if (vertex >= params.vertices) {
    return;
  }
  let first = adjacency[vertex];
  let last = adjacency[vertex + 1u];
  let base = params.vertices + 1u;
  var posed = vec3f(0.0);
  var rest = vec3f(0.0);
  for (var k = first; k < last; k = k + 1u) {
    let triangle = adjacency[base + k];
    let a = indices[triangle * 3u];
    let b = indices[triangle * 3u + 1u];
    let c = indices[triangle * 3u + 2u];
    let pa = points[params.positionAt + a].xyz;
    posed = posed + cross(points[params.positionAt + b].xyz - pa, points[params.positionAt + c].xyz - pa);
    let ra = points[params.restAt + a].xyz;
    rest = rest + cross(points[params.restAt + b].xyz - ra, points[params.restAt + c].xyz - ra);
  }
  points[params.normalAt + vertex] = vec4f(unit(posed), 0.0);
  points[params.restNormalAt + vertex] = vec4f(unit(rest), 0.0);
}`;
