import { wgsl } from "../../runtime/backend/wgsl.ts";

/**
 * T1930b — a Geometry's NORMALS: FROM TRIANGLES. One thread a vertex: the sum of the cross
 * products of the triangles round it (each weighted by its area, as the cross product is),
 * normalised, from the positions this frame drew — so a mesh a kernel moved is lit for the
 * shape it now has. The triangles round a vertex come from the mesh's one-ring table
 * (`points/mesh-ring.ts`: `first[v]` at word v, the triangle numbers from word V + 1), their
 * corners from the mesh's own triangle list, so the winding is the file's: counter-clockwise
 * seen from outside gives the outward normal. No atomics: each thread writes only its own
 * vertex. A vertex with no area keeps +Y, as Body Mesh In's normals pass does.
 *
 * Body Mesh In's own pass (`body-mesh.wgsl.ts`) is the same sum over the same table; it reads
 * a packed buffer by uniform offsets where this reads bound regions.
 */
export const MESH_NORMALS_WGSL = wgsl`struct NormalParams {
  vertices: u32,
};

@group(0) @binding(0) var<uniform> params: NormalParams;
@group(0) @binding(2) var<storage, read> indices: array<u32>;
@group(0) @binding(3) var<storage, read> ring: array<u32>;
@group(0) @binding(4) var<storage, read> positions: array<vec3f>;
@group(0) @binding(5) var<storage, read_write> normals: array<vec3f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let vertex = gid.x;
  if (vertex >= params.vertices) {
    return;
  }
  let first = ring[vertex];
  let last = ring[vertex + 1u];
  let base = params.vertices + 1u;
  var sum = vec3f(0.0);
  for (var k = first; k < last; k = k + 1u) {
    let triangle = ring[base + k];
    let a = positions[indices[triangle * 3u]];
    let b = positions[indices[triangle * 3u + 1u]];
    let c = positions[indices[triangle * 3u + 2u]];
    sum = sum + cross(b - a, c - a);
  }
  let length2 = dot(sum, sum);
  if (length2 > 0.0) {
    normals[vertex] = sum * inverseSqrt(length2);
  } else {
    normals[vertex] = vec3f(0.0, 1.0, 0.0);
  }
}`;
