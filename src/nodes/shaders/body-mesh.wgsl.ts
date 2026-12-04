import { wgsl } from "../../runtime/backend/wgsl.ts";
import { BODY_HEADER_WORDS } from "../../points/body-stream.ts";

/**
 * T1891b — BODY MESH IN's two passes. The bytes are `points/body-stream.ts`'s: two slots and a
 * reference, each a 16-word header then J joints and V vertices as f32 triples, read here as
 * `array<u32>` and bitcast, so a word arrives exactly as the client wrote it; and a selector.
 *
 * Thread `i` of the pose pass is slot `i` of the wire: joints first (0..J−1), then the
 * vertices. A joint writes the `joints` pointset, a vertex the `out` pointset.
 *
 * ## The playout (T1922b, `devices/body-playout.ts`)
 *
 * Which two samples a frame shows, and how far between them, is decided outside the graph
 * for the frame's presentation time, and arrives in the selector: the slot shown as `from`,
 * the slot shown as `to`, the weight. The pose is `mix(from, to, weight)`, placed. Nothing
 * carries from one frame to the next: a frame is a function of its selector and its slots.
 *
 * T1996b: each slot also carries every point's velocity (m/s, `devices/body-smoothing.ts`),
 * after the positions. The velocity shown is the two samples' mixed (the weight held to 0..1:
 * an extrapolated pose moves at the newest sample's velocity), turned as the pose is turned,
 * less the anchor's where the anchor is taken from every sample (Follow, or Reference before a
 * reference is captured), and zero while the selector says the pose is held.
 *
 * T2028b, Lost: Hide. While the selector's sixth word says the person shown has left, every joint
 * and vertex is written AT Stage Point: each triangle has no area, so a Surface rasterizes nothing
 * (the velocity is already zero: a person who has left is a held pose). `rest` keeps the
 * reference. Hold (`params.lost` 0) ignores the word.
 */

/** The block the pose pass reads; fields by name (the backend fills by name). */
const POSE_PARAMS = `struct PoseParams {
  vertices: u32,
  joints: u32,
  recenter: u32,
  pointX: f32,
  pointY: f32,
  pointZ: f32,
  turnCos: f32,
  turnSin: f32,
  positionAt: u32,
  restAt: u32,
  jointRestAt: u32,
  velocityAt: u32,
  jointVelocityAt: u32,
  lost: u32,
};`;

export const BODY_POSE_WGSL = wgsl`${POSE_PARAMS}

@group(0) @binding(0) var<uniform> params: PoseParams;
@group(0) @binding(2) var<storage, read> slot0: array<u32>;
@group(0) @binding(3) var<storage, read> slot1: array<u32>;
@group(0) @binding(4) var<storage, read> selector: array<u32>;
@group(0) @binding(5) var<storage, read> reference: array<u32>;
@group(0) @binding(6) var<storage, read_write> points: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> joints: array<vec4f>;

// Header words (BODY_HEADER in points/body-stream.ts): 4..6 anchor.
const HEADER = ${BODY_HEADER_WORDS}u;

fn slotWord(which: u32, at: u32) -> f32 {
  if (which == 0u) {
    return bitcast<f32>(slot0[at]);
  }
  return bitcast<f32>(slot1[at]);
}

fn slotVec(which: u32, slot: u32) -> vec3f {
  let at = HEADER + slot * 3u;
  return vec3f(slotWord(which, at), slotWord(which, at + 1u), slotWord(which, at + 2u));
}

fn slotAnchor(which: u32) -> vec3f {
  return vec3f(slotWord(which, 4u), slotWord(which, 5u), slotWord(which, 6u));
}

// T1996b: the velocities follow the J + V positions; header words 9..11 the anchor's.
fn slotVelocity(which: u32, slot: u32) -> vec3f {
  let at = HEADER + (params.joints + params.vertices + slot) * 3u;
  return vec3f(slotWord(which, at), slotWord(which, at + 1u), slotWord(which, at + 2u));
}

fn slotAnchorVelocity(which: u32) -> vec3f {
  return vec3f(slotWord(which, 9u), slotWord(which, 10u), slotWord(which, 11u));
}

fn referenceVec(slot: u32) -> vec3f {
  let at = HEADER + slot * 3u;
  return vec3f(bitcast<f32>(reference[at]), bitcast<f32>(reference[at + 1u]), bitcast<f32>(reference[at + 2u]));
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
  // Nothing chosen yet: the outputs keep what they hold (zero until the first sample).
  if (selector[3] == 0u) {
    return;
  }
  let fromSlot = selector[0];
  let toSlot = selector[1];
  let weight = bitcast<f32>(selector[2]);
  let referenced = reference[0] != 0u;
  var anchor = mix(slotAnchor(fromSlot), slotAnchor(toSlot), weight);
  if (params.recenter == 1u && referenced) {
    anchor = referenceAnchor();
  }
  // Lost (0 Hold, 1 Hide): a person who has left is drawn as one point, which is nothing.
  let hidden = params.lost == 1u && selector[5] != 0u;
  var posed = place(mix(slotVec(fromSlot, slot), slotVec(toSlot, slot), weight), anchor);
  if (hidden) {
    posed = vec3f(params.pointX, params.pointY, params.pointZ);
  }
  var rest = posed;
  if (referenced) {
    rest = place(referenceVec(slot), referenceAnchor());
  }
  let moving = bitcast<f32>(selector[4]);
  let along = clamp(weight, 0.0, 1.0);
  var v = mix(slotVelocity(fromSlot, slot), slotVelocity(toSlot, slot), along);
  if (params.recenter == 2u || (params.recenter == 1u && !referenced)) {
    let drift = mix(slotAnchorVelocity(fromSlot), slotAnchorVelocity(toSlot), along);
    v = vec3f(v.x - drift.x, v.y, v.z - drift.z);
  }
  let velocity = vec3f(params.turnCos * v.x + params.turnSin * v.z, v.y, params.turnCos * v.z - params.turnSin * v.x) * moving;

  if (slot < params.joints) {
    joints[slot] = vec4f(posed, 0.0);
    joints[params.jointRestAt + slot] = vec4f(rest, 0.0);
    joints[params.jointVelocityAt + slot] = vec4f(velocity, 0.0);
  } else {
    points[params.positionAt + slot - params.joints] = vec4f(posed, 0.0);
    points[params.restAt + slot - params.joints] = vec4f(rest, 0.0);
    points[params.velocityAt + slot - params.joints] = vec4f(velocity, 0.0);
  }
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
