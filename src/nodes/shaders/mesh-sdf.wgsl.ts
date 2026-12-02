import { wgsl } from "../../runtime/backend/wgsl.ts";
import type { EmittedWgsl } from "../../runtime/backend/wgsl.ts";
import { MESH_SDF_HEADER_WORDS, MESH_SDF_WORD } from "../../points/mesh-sdf.ts";

/**
 * T1955b — the four passes that build a Mesh SDF's field every frame. The layout they write
 * is `src/points/mesh-sdf.ts`; the reasoning is `docs/mesh-sdf-design-2026-12-02.md`.
 *
 *   frame   one workgroup: the mesh's bounds, then the cube round them and its cell
 *   clear   one thread a cell: distance to the bits of Band, winding count to 0
 *   splat   one thread a triangle: exact distances into the cells within Band of it
 *           (atomicMin on f32 bits), and its signed crossings of the z columns (atomicAdd)
 *   sign    one thread a column: the running winding number up z; inside is negated
 *
 * The two atomics cannot see ORDER: a minimum of exact values and a sum of ±1 come out the
 * same whatever order the threads arrive in, so the field is bit-identical from run to run
 * (the reason §V74 bars atomics from the lifecycle path does not arise).
 */

/** Threads of the frame pass's one workgroup. */
export const MESH_SDF_FRAME_WORKGROUP = 256;
/** Threads a workgroup in the clear and sign passes (cells or columns of one z slice). */
export const MESH_SDF_CELL_WORKGROUP = 256;
/** Triangles a workgroup in the splat pass. */
export const MESH_SDF_SPLAT_WORKGROUP = 64;

const W = MESH_SDF_WORD;
const HEADER = MESH_SDF_HEADER_WORDS;

/**
 * The uniform block every pass declares: the counts and the two parameters. Structural
 * numbers, but carried as uniforms so the four shaders are one text per pass for every mesh.
 */
const BUILD_STRUCT = `struct SdfBuild {
  vertices: u32,
  triangles: u32,
  n: u32,
  bandCells: u32,
};`;

/**
 * Pass 1. Min and max over the vertices (a tree in workgroup memory), then the frame: the
 * cube round the bounds, padded by Band Cells + 1 cells each side, its cell the longest
 * side over the cells left for the mesh. A mesh with no extent (one point, an unloaded
 * file) gets a 1 µm cube so nothing divides by zero; its field is then +Band everywhere
 * but the point.
 */
export function meshSdfFrameWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}

@group(0) @binding(0) var<uniform> build: SdfBuild;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
@group(0) @binding(2) var<storage, read_write> lattice: array<u32>;

var<workgroup> lows: array<vec3f, ${MESH_SDF_FRAME_WORKGROUP}>;
var<workgroup> highs: array<vec3f, ${MESH_SDF_FRAME_WORKGROUP}>;

@compute @workgroup_size(${MESH_SDF_FRAME_WORKGROUP})
fn main(@builtin(local_invocation_id) lid: vec3u) {
  var low = vec3f(3.0e38);
  var high = vec3f(-3.0e38);
  for (var v = lid.x; v < build.vertices; v += ${MESH_SDF_FRAME_WORKGROUP}u) {
    let p = positions[v];
    low = min(low, p);
    high = max(high, p);
  }
  lows[lid.x] = low;
  highs[lid.x] = high;
  workgroupBarrier();
  for (var stride = ${MESH_SDF_FRAME_WORKGROUP / 2}u; stride > 0u; stride = stride >> 1u) {
    if (lid.x < stride) {
      lows[lid.x] = min(lows[lid.x], lows[lid.x + stride]);
      highs[lid.x] = max(highs[lid.x], highs[lid.x + stride]);
    }
    workgroupBarrier();
  }
  if (lid.x == 0u) {
    let lo = lows[0];
    let hi = highs[0];
    let size = hi - lo;
    let extent = max(max(max(size.x, size.y), size.z), 1.0e-6);
    let cell = extent / f32(build.n - 2u * (build.bandCells + 1u));
    let origin = (lo + hi) * 0.5 - vec3f(cell * f32(build.n - 1u) * 0.5);
    lattice[${W.originX}u] = bitcast<u32>(origin.x);
    lattice[${W.originY}u] = bitcast<u32>(origin.y);
    lattice[${W.originZ}u] = bitcast<u32>(origin.z);
    lattice[${W.cell}u] = bitcast<u32>(cell);
    lattice[${W.band}u] = bitcast<u32>(cell * f32(build.bandCells));
    lattice[${W.built}u] = 1u;
    lattice[${W.minX}u] = bitcast<u32>(lo.x);
    lattice[${W.minY}u] = bitcast<u32>(lo.y);
    lattice[${W.minZ}u] = bitcast<u32>(lo.z);
    lattice[${W.maxX}u] = bitcast<u32>(hi.x);
    lattice[${W.maxY}u] = bitcast<u32>(hi.y);
    lattice[${W.maxZ}u] = bitcast<u32>(hi.z);
  }
}`;
}

/** Pass 2. Dispatched (ceil(N² / 256), N, 1): x runs over one z slice, y is the slice. */
export function meshSdfClearWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}

@group(0) @binding(0) var<uniform> build: SdfBuild;
@group(0) @binding(1) var<storage, read_write> lattice: array<u32>;
@group(0) @binding(2) var<storage, read_write> winding: array<i32>;

@compute @workgroup_size(${MESH_SDF_CELL_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let sheet = build.n * build.n;
  if (gid.x >= sheet) {
    return;
  }
  let cell = gid.y * sheet + gid.x;
  lattice[${HEADER}u + cell] = lattice[${W.band}u];
  winding[cell] = 0;
}`;
}

/**
 * Pass 3, one thread a triangle.
 *
 * DISTANCE: every cell whose centre lies in the ball round the triangle that holds every
 * point within Band of it gets the exact point-triangle distance (Quilez's udTriangle: the
 * face's plane inside the three edge planes, else the nearest edge) by atomicMin on its f32
 * bits (non-negative f32s order as u32s). A cell within Band of the surface is in the ball
 * of its nearest triangle, so it ends exact; one further ends at Band, where the clear left
 * it. A cell further than Band from the triangle's PLANE is skipped before the distance is
 * worked out, and one whose current value is already lower is not written. Measured on the
 * 36,784-triangle fixture body: walking the ball instead of the box grown by Band, with the
 * per-triangle terms hoisted out of the cell loop, took the pass from 0.79 to 0.33 ms
 * (Resolution 96, Band Cells 3; `docs/mesh-sdf-design-2026-12-02.md`, "Costs").
 *
 * WINDING: the triangle projected on xy; every column centre inside it (exact edge
 * functions, below) adds the sign of the projected area to the first cell of that column
 * above the crossing. Each edge is evaluated from its two vertices in INDEX order, so the
 * two triangles sharing it compute the same number and see its sign flipped exactly; a
 * centre exactly on an edge goes to the triangle for which the edge, taken counter-clockwise,
 * points up, or along -x when level (the rasterisation top-left rule), so a shared edge is
 * crossed once, and a silhouette edge twice with opposite signs, which cancel.
 */
export function meshSdfSplatWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}

@group(0) @binding(0) var<uniform> build: SdfBuild;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
@group(0) @binding(2) var<storage, read> indices: array<u32>;
@group(0) @binding(3) var<storage, read_write> lattice: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> winding: array<atomic<i32>>;

fn lengthSquared(v: vec3f) -> f32 {
  return dot(v, v);
}

/* The squared distance from p to the segment from o along e, with 1 / |e|² given. */
fn segmentSquared(p: vec3f, o: vec3f, e: vec3f, inverse: f32) -> f32 {
  let po = p - o;
  return lengthSquared(e * clamp(dot(e, po) * inverse, 0.0, 1.0) - po);
}

/* The edge function of the edge between vertex slots s and t, evaluated from the lower slot
   to the higher, at the xy point q: the same number in both triangles that share it. */
fn edgeCanonical(s: u32, t: u32, q: vec2f) -> f32 {
  let p0 = positions[min(s, t)].xy;
  let p1 = positions[max(s, t)].xy;
  return (p1.x - p0.x) * (q.y - p0.y) - (p1.y - p0.y) * (q.x - p0.x);
}

@compute @workgroup_size(${MESH_SDF_SPLAT_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let t = gid.x;
  if (t >= build.triangles) {
    return;
  }
  let n = build.n;
  let origin = vec3f(
    bitcast<f32>(atomicLoad(&lattice[${W.originX}u])),
    bitcast<f32>(atomicLoad(&lattice[${W.originY}u])),
    bitcast<f32>(atomicLoad(&lattice[${W.originZ}u])),
  );
  let h = bitcast<f32>(atomicLoad(&lattice[${W.cell}u]));
  let band = bitcast<f32>(atomicLoad(&lattice[${W.band}u]));
  let slot = vec3u(indices[t * 3u], indices[t * 3u + 1u], indices[t * 3u + 2u]);
  let a = positions[slot.x];
  let b = positions[slot.y];
  let c = positions[slot.z];
  let low = min(min(a, b), c);
  let high = max(max(a, b), c);
  let top = f32(n - 1u);

  // DISTANCE. What does not change from cell to cell is worked out once: the triangle's
  // edges, its normal, the three edge-plane normals and the reciprocals (the point-triangle
  // distance of Quilez's udTriangle, which needs no branch per Voronoi region).
  let ba = b - a;
  let cb = c - b;
  let ac = a - c;
  let normal = cross(ba, ac);
  let normal2 = lengthSquared(normal);
  let side0 = cross(ba, normal);
  let side1 = cross(cb, normal);
  let side2 = cross(ac, normal);
  let inverseBa = 1.0 / max(lengthSquared(ba), 1.0e-30);
  let inverseCb = 1.0 / max(lengthSquared(cb), 1.0e-30);
  let inverseAc = 1.0 / max(lengthSquared(ac), 1.0e-30);
  let inverseNormal = 1.0 / max(normal2, 1.0e-30);
  let unit = normal * sqrt(inverseNormal);
  let band2 = band * band;
  // The cells to visit: those in the ball round the triangle's middle that holds every
  // point within Band of it (Band plus the middle's furthest vertex, a hair wider for the
  // rounding), walked as one run of x per (y, z) so a thread visits no cell it then skips.
  let middle = (a + b + c) / 3.0;
  let reach = (band + sqrt(max(max(lengthSquared(a - middle), lengthSquared(b - middle)), lengthSquared(c - middle)))) * 1.0001;
  let first = vec3u(clamp(floor((middle - reach - origin) / h), vec3f(0.0), vec3f(top)));
  let last = vec3u(clamp(ceil((middle + reach - origin) / h), vec3f(0.0), vec3f(top)));
  for (var z = first.z; z <= last.z; z += 1u) {
    let dz = origin.z + f32(z) * h - middle.z;
    for (var y = first.y; y <= last.y; y += 1u) {
      let dy = origin.y + f32(y) * h - middle.y;
      let left = reach * reach - dy * dy - dz * dz;
      if (left < 0.0) {
        continue;
      }
      let span = sqrt(left);
      let x0 = u32(clamp(ceil((middle.x - span - origin.x) / h), 0.0, top));
      let x1 = u32(clamp(floor((middle.x + span - origin.x) / h), 0.0, top));
      for (var x = x0; x <= x1; x += 1u) {
        let centre = origin + vec3f(f32(x), f32(y), f32(z)) * h;
        let pa = centre - a;
        let across = dot(pa, unit);
        if (normal2 > 0.0 && abs(across) >= band) {
          continue;
        }
        let pb = centre - b;
        let pc = centre - c;
        var d2 = 0.0;
        if (sign(dot(side0, pa)) + sign(dot(side1, pb)) + sign(dot(side2, pc)) < 2.0) {
          d2 = min(min(segmentSquared(centre, a, ba, inverseBa), segmentSquared(centre, b, cb, inverseCb)), segmentSquared(centre, c, ac, inverseAc));
        } else {
          let height = dot(normal, pa);
          d2 = height * height * inverseNormal;
        }
        if (d2 >= band2) {
          continue;
        }
        let d = sqrt(d2);
        let bits = bitcast<u32>(d);
        let index = ${HEADER}u + (z * n + y) * n + x;
        if (bits < atomicLoad(&lattice[index])) {
          atomicMin(&lattice[index], bits);
        }
      }
    }
  }

  // WINDING along z: which column centres (x, y) does the triangle cover in projection?
  let pa = a.xy;
  let pb = b.xy;
  let pc = c.xy;
  let projected = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x);
  if (projected == 0.0) {
    return;
  }
  let facing = select(-1.0, 1.0, projected > 0.0);
  // Entering the body along +z through a face whose outward normal points down (-z) adds 1.
  let crossing = select(1, -1, projected > 0.0);
  let corners = array<u32, 3>(slot.x, slot.y, slot.z);
  let columnsFrom = vec2u(clamp(ceil((low.xy - origin.xy) / h), vec2f(0.0), vec2f(top)));
  let columnsTo = vec2u(clamp(floor((high.xy - origin.xy) / h), vec2f(0.0), vec2f(top)));
  for (var y = columnsFrom.y; y <= columnsTo.y; y += 1u) {
    for (var x = columnsFrom.x; x <= columnsTo.x; x += 1u) {
      let q = origin.xy + vec2f(f32(x), f32(y)) * h;
      var inside = true;
      for (var e = 0u; e < 3u; e += 1u) {
        let s = corners[e];
        let u = corners[(e + 1u) % 3u];
        // The edge function as THIS triangle runs the edge, made positive inside.
        var value = edgeCanonical(s, u, q);
        if (s > u) { value = -value; }
        value = value * facing;
        if (value < 0.0) { inside = false; break; }
        if (value == 0.0) {
          // On the edge: the triangle for which the edge, counter-clockwise, points up, or
          // along -x when level, takes it. Computed from the lower slot to the higher too.
          var dir = positions[max(s, u)].xy - positions[min(s, u)].xy;
          if (s > u) { dir = -dir; }
          dir = dir * facing;
          if (!(dir.y > 0.0 || (dir.y == 0.0 && dir.x < 0.0))) { inside = false; break; }
        }
      }
      if (!inside) {
        continue;
      }
      // The z of the crossing, from the plane through the triangle.
      let w1 = ((pc.x - pa.x) * (q.y - pa.y) - (pc.y - pa.y) * (q.x - pa.x)) / -projected;
      let w2 = ((pb.x - pa.x) * (q.y - pa.y) - (pb.y - pa.y) * (q.x - pa.x)) / projected;
      let zc = a.z + (b.z - a.z) * w1 + (c.z - a.z) * w2;
      // Every centre above the crossing is past it: the first is floor(...) + 1.
      let k = i32(floor((zc - origin.z) / h)) + 1;
      if (k < 0 || k >= i32(n)) {
        continue;
      }
      atomicAdd(&winding[(u32(k) * n + y) * n + x], crossing);
    }
  }
}`;
}

/** Pass 4. Dispatched (ceil(N² / 256), 1, 1): one thread a column, walking z. */
export function meshSdfSignWgsl(): EmittedWgsl {
  return wgsl`${BUILD_STRUCT}

@group(0) @binding(0) var<uniform> build: SdfBuild;
@group(0) @binding(1) var<storage, read_write> lattice: array<u32>;
@group(0) @binding(2) var<storage, read> winding: array<i32>;

@compute @workgroup_size(${MESH_SDF_CELL_WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let sheet = build.n * build.n;
  if (gid.x >= sheet) {
    return;
  }
  var turns = 0;
  for (var z = 0u; z < build.n; z += 1u) {
    let cell = z * sheet + gid.x;
    turns += winding[cell];
    if (turns != 0) {
      let d = bitcast<f32>(lattice[${HEADER}u + cell]);
      lattice[${HEADER}u + cell] = bitcast<u32>(-d);
    }
  }
}`;
}
