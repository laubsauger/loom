"""MHR canon table for the pom-pom mirror's live body (T1891b follow-up, 2026-12-01).

Every look in projects/pom-pom-mirror/pom-pom-mirror-show.loom.json writes its masks, palettes and
lattices in the GROOM FRAME: the fixture's rest pose, in metres. The live body (HMR Studio's MHR
mesh: fixed topology, 18,439 vertices, 36,874 triangles, one vertex order) needs each vertex's
place in that frame (`canon`). Computed from whatever pose the performer stood in when the stream's
reference was captured, it changed with that pose (an arm against the side, a step, a turned
head). MHR's vertex order never changes, so canon is computed here ONCE, from MHR's own rest mesh,
and shipped as a static mesh the network reads by vertex index.

What it does:
  1. MHR at zero pose and zero shape, from HMR Studio's cached body model (read only): the same
     forward kinematics and skinning as hmr_studio/backend_mlx.py MLXBody with all parameters 0.
     That is an A-pose, arms about 42 degrees from the sides, like the fixture's rest.
  2. Each of 14 body parts laid onto the fixture's matching bone (kernel_body_live's rule until
     now: a turn that lays the bone on the fixture's, a stretch along it, blended over 5 cm),
     the head from the shoulders to the crown.
  3. The torso and limbs pulled onto the fixture's rest skin along their normals, the pull
     smoothed over the mesh so neighbours move together (no folds). Head, hands and feet are
     laid only: their shapes do not correspond closely enough to pull.
  4. The 14 landmark slots kernel_body_fixture hands on (shoulder L R, hip L R, neck, crown,
     elbow L R, wrist L R, knee L R, ankle L R) as MHR vertex pairs: for each fixture pair
     (fixture-joints.json, `vertex` and `across`), the MHR vertices whose canon is nearest.
     The live landmark is then the midpoint of the same two places of skin as the fixture's.
Writes a static GLB (one mesh `canon`: POSITION = canon, NORMAL = its normals, the MHR triangles
in HMR Studio's order) with the landmark pairs in the mesh's `extras`, and prints the pairs as the
WGSL table kernel_body_live carries, plus the Mesh File In facts.

Run (numpy + scipy; HMR Studio's venv has both):
  /Users/flo/work/code/hmr-studio/.venv/bin/python -I tools/pom-pom-mirror/mhr-canon.py \
     --npz ~/.hmr-studio/cache/mlx/mhr-body_23cf9f49be7f_mhrbody_v2.npz \
     --out public/media/pom-pom-mirror/mhr-canon.glb
Deterministic: the same inputs give the same bytes.
"""
import argparse
import json
import os
import struct

import numpy as np
from scipy.spatial import cKDTree

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
MEDIA = os.path.join(REPO, "public", "media", "pom-pom-mirror")


# --------------------------------------------------------------------------------------------
# MHR at rest (hmr_studio/backend_mlx.py MLXBody._forward_impl with every parameter 0)
# --------------------------------------------------------------------------------------------

def qmul(a, b):
    x1, y1, z1, w1 = a[..., 0], a[..., 1], a[..., 2], a[..., 3]
    x2, y2, z2, w2 = b[..., 0], b[..., 1], b[..., 2], b[..., 3]
    return np.stack([w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2, w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
                     w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2, w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2], -1)


def qrot(q, v):
    axis, w = q[..., :3], q[..., 3:4]
    av = np.cross(axis, v)
    return v + 2.0 * (av * w + np.cross(axis, av))


def qnorm(q):
    return q / np.sqrt(np.maximum((q * q).sum(-1, keepdims=True), 1e-24))


def compose(a, b):
    ta, qa, sa = a[..., :3], qnorm(a[..., 3:7]), a[..., 7:8]
    tb, qb, sb = b[..., :3], qnorm(b[..., 3:7]), b[..., 7:8]
    return np.concatenate([ta + sa * qrot(qa, tb), qmul(qa, qb), sa * sb], -1)


def mhr_rest(npz_path):
    z = np.load(npz_path)
    n = z["joint_offsets"].shape[0]
    state = np.concatenate([z["joint_offsets"].astype(np.float64), z["joint_prerotations"].astype(np.float64), np.ones((n, 1))], -1)
    for partner, active in zip(z["fk_partner"], z["fk_active"]):
        state = np.where(active[:, None], compose(state[partner], state), state)
    rest = z["base_shape"].astype(np.float64)
    bone = compose(state, z["inverse_bind_pose"].astype(np.float64))
    g = bone[z["skin_joint"].reshape(-1)].reshape(rest.shape[0], 4, 8)
    verts = ((g[..., :3] + qrot(qnorm(g[..., 3:7]), g[..., 7:8] * rest[:, None, :])) * z["skin_weight"]).sum(1)
    keypoints = z["W_joint"].astype(np.float64) @ state[:, :3] + z["W_vert"].astype(np.float64) @ verts[z["landmark_vertices"]]
    # Centimetres, y up, facing +Z, left +X: the fixture's axes. Metres from here on.
    return verts * 0.01, keypoints * 0.01, z["mesh_faces"].astype(np.int64)


# --------------------------------------------------------------------------------------------
# The fixture at rest
# --------------------------------------------------------------------------------------------

def read_glb(path):
    data = open(path, "rb").read()
    n = struct.unpack_from("<I", data, 12)[0]
    js = json.loads(data[20:20 + n])
    m = struct.unpack_from("<I", data, 20 + n)[0]
    binc = data[28 + n:28 + n + m]
    types = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}
    comps = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def accessor(i):
        a = js["accessors"][i]
        view = js["bufferViews"][a["bufferView"]]
        dt, nc = np.dtype(types[a["componentType"]]), comps[a["type"]]
        start = view.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = view.get("byteStride", 0)
        if stride and stride != nc * dt.itemsize:
            raw = np.frombuffer(binc, np.uint8, a["count"] * stride, start).reshape(a["count"], stride)
            return raw[:, :nc * dt.itemsize].copy().view(dt).reshape(a["count"], nc)
        return np.frombuffer(binc, dt, a["count"] * nc, start).reshape(a["count"], nc)
    prim = js["meshes"][0]["primitives"][0]
    return accessor(prim["attributes"]["POSITION"]).astype(np.float64), accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)


# --------------------------------------------------------------------------------------------
# 2. Parts laid onto the fixture's bones
# --------------------------------------------------------------------------------------------

# The fixture's skeleton heads (fixture-joints.json) and two places measured on its mesh: the
# groom frame's bone ends. Keys are MHR70 keypoint indices, or 100 the hips' midpoint, 101 the
# shoulders', 103 and 104 the left and right toe tips', 105 the crown (the fixture's head_top
# vertex; on MHR its highest vertex). The head runs to the crown, not to the ears as it did in
# kernel_body_live: MHR's ear keypoints sit on the ears, the fixture's point was the head's widest
# place 4 cm higher, and laying one on the other stretched the head by a third.
GROOM = {5: (0.18654, 1.401, 0.01917), 6: (-0.18654, 1.401, 0.01917), 7: (0.35541, 1.20742, 0.018),
         8: (-0.35541, 1.20742, 0.018), 62: (0.48959, 1.07923, 0.20889), 41: (-0.48959, 1.07923, 0.20889),
         53: (0.5379, 1.02549, 0.29582), 32: (-0.5379, 1.02549, 0.29582), 9: (0.10887, 0.93567, -0.00574),
         10: (-0.10887, 0.93567, -0.00574), 11: (0.15157, 0.50598, 0.02847), 12: (-0.15157, 0.50598, 0.02847),
         13: (0.1972, 0.07233, 0.01505), 14: (-0.1972, 0.07233, 0.01505), 100: (0.0, 0.93567, -0.00574),
         101: (0.0, 1.401, 0.01917), 103: (0.17245, 0.0135, 0.21395), 104: (-0.17245, 0.0135, 0.21395),
         105: (0.0, 1.75, 0.06154)}
GROOM = {k: np.array(v) for k, v in GROOM.items()}
# Torso, head, upper arm L R, forearm L R, hand L R, thigh L R, shin L R, foot L R.
PART_A = [100, 101, 5, 6, 7, 8, 62, 41, 9, 10, 11, 12, 13, 14]
PART_B = [101, 105, 7, 8, 62, 41, 53, 32, 11, 12, 13, 14, 103, 104]
PART_R = [0.15, 0.1, 0.055, 0.055, 0.045, 0.045, 0.04, 0.04, 0.085, 0.085, 0.055, 0.055, 0.045, 0.045]
BLEND = 0.05


def unit(x):
    return x / np.linalg.norm(x)


def to_segment(p, a, b):
    ab = b - a
    t = np.clip(((p - a) @ ab) / max(ab @ ab, 1e-8), 0, 1)
    return np.linalg.norm(p - (a + t[:, None] * ab), axis=1)


def basis(u, reference):
    w = unit(reference - u * (reference @ u))
    return np.stack([u, w, np.cross(u, w)], 1)


def lay_parts(rest, kp):
    crown = rest[np.argmax(rest[:, 1])]

    def body(code):
        pairs = {100: (9, 10), 101: (5, 6), 103: (15, 16), 104: (18, 19)}
        if code == 105:
            return crown
        return (kp[pairs[code][0]] + kp[pairs[code][1]]) / 2 if code in pairs else kp[code]
    body_up = unit(body(101) - body(100))
    body_fwd = unit(np.cross((body(5) - body(6)) + (body(9) - body(10)), body_up))
    groom_up = unit(GROOM[101] - GROOM[100])
    groom_fwd = unit(np.cross((GROOM[5] - GROOM[6]) + (GROOM[9] - GROOM[10]), groom_up))
    gap = np.stack([to_segment(rest, body(a), body(b)) - r for a, b, r in zip(PART_A, PART_B, PART_R)], 1)
    weight = (1 - np.clip((gap - gap.min(1, keepdims=True)) / BLEND, 0, 1)) ** 2
    out = np.zeros_like(rest)
    for i, (a, b) in enumerate(zip(PART_A, PART_B)):
        foot = i >= 12
        mb = basis(unit(body(b) - body(a)), body_up if foot else body_fwd)
        mf = basis(unit(GROOM[b] - GROOM[a]), groom_up if foot else groom_fwd)
        local = (rest - body(a)) @ mb
        local[:, 0] *= np.linalg.norm(GROOM[b] - GROOM[a]) / np.linalg.norm(body(b) - body(a))
        out += (GROOM[a] + local @ mf.T) * weight[:, i:i + 1]
    return out / weight.sum(1, keepdims=True), gap.argmin(1)


# --------------------------------------------------------------------------------------------
# 3. Onto the fixture's skin
# --------------------------------------------------------------------------------------------

def closest_on_triangles(p, a, b, c):
    """Closest point on triangle (a, b, c) to p, row by row (Ericson, Real-Time Collision Detection 5.1.5)."""
    ab, ac, ap = b - a, c - a, p - a
    d1, d2 = (ab * ap).sum(1), (ac * ap).sum(1)
    bp = p - b
    d3, d4 = (ab * bp).sum(1), (ac * bp).sum(1)
    cp = p - c
    d5, d6 = (ab * cp).sum(1), (ac * cp).sum(1)
    va, vb, vc = d3 * d6 - d5 * d4, d5 * d2 - d1 * d6, d1 * d4 - d3 * d2
    denom = np.maximum(va + vb + vc, 1e-30)
    v, w = vb / denom, vc / denom
    out = a + ab * v[:, None] + ac * w[:, None]
    cases = [
        ((d1 <= 0) & (d2 <= 0), a),
        ((d3 >= 0) & (d4 <= d3), b),
        ((d6 >= 0) & (d5 <= d6), c),
    ]
    vab = (vc <= 0) & (d1 >= 0) & (d3 <= 0)
    out = np.where(vab[:, None], a + ab * (d1 / np.where(d1 - d3 == 0, 1, d1 - d3))[:, None], out)
    vac = (vb <= 0) & (d2 >= 0) & (d6 <= 0)
    out = np.where(vac[:, None], a + ac * (d2 / np.where(d2 - d6 == 0, 1, d2 - d6))[:, None], out)
    vbc = (va <= 0) & ((d4 - d3) >= 0) & ((d5 - d6) >= 0)
    t = (d4 - d3) / np.where((d4 - d3) + (d5 - d6) == 0, 1, (d4 - d3) + (d5 - d6))
    out = np.where(vbc[:, None], b + (c - b) * t[:, None], out)
    for mask, point in reversed(cases):
        out = np.where(mask[:, None], point, out)
    return out


def vertex_normals(v, f):
    n = np.zeros_like(v)
    fn = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    for k in range(3):
        np.add.at(n, f[:, k], fn)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def onto_skin(canon, faces, fixture, fixture_faces, part, rounds=3, smooth=40, candidates=24):
    """Pulls canon onto the fixture's surface: each round, every vertex's closest point on the
    fixture (among the triangles round its nearest centroids, facing the same way), taken along
    the vertex's normal and averaged over its ring `smooth` times so neighbours move together.
    Only the torso, the limbs and the neck: the two bodies' heads, hands and feet differ in shape
    (fingers spread one way and curled the other, ears, nose, toes), and a pull there folds the
    skin over; laid by parts alone they already sit within 2 cm of the fixture's (p90)."""
    centroids = fixture[fixture_faces].mean(1)
    tree = cKDTree(centroids)
    fnormals = np.cross(fixture[fixture_faces[:, 1]] - fixture[fixture_faces[:, 0]], fixture[fixture_faces[:, 2]] - fixture[fixture_faces[:, 0]])
    fnormals /= np.maximum(np.linalg.norm(fnormals, axis=1, keepdims=True), 1e-15)
    rows = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    rows = np.unique(np.sort(np.concatenate([rows, rows[:, ::-1]]), 1), axis=0)
    i, j = rows[:, 0], rows[:, 1]
    degree = np.bincount(np.concatenate([i, j]), minlength=len(canon)).astype(np.float64)

    def ring_mean(x):
        s = np.zeros_like(x)
        np.add.at(s, i, x[j])
        np.add.at(s, j, x[i])
        return s / degree.reshape((-1,) + (1,) * (x.ndim - 1))
    # Parts pulled: torso, upper arms, forearms, thighs, shins (not 1 head, 6 7 hands, 12 13 feet),
    # the edge of the mask softened over the mesh.
    share = np.isin(part, [0, 2, 3, 4, 5, 8, 9, 10, 11]).astype(np.float64)
    for _ in range(smooth):
        share = 0.5 * share + 0.5 * ring_mean(share)
    c = canon.copy()
    for _ in range(rounds):
        n = vertex_normals(c, faces)
        _, near = tree.query(c, candidates)
        best = np.full(len(c), np.inf)
        target = c.copy()
        for k in range(candidates):
            tri = near[:, k]
            facing = (fnormals[tri] * n).sum(1) > 0.2
            q = closest_on_triangles(c, fixture[fixture_faces[tri, 0]], fixture[fixture_faces[tri, 1]], fixture[fixture_faces[tri, 2]])
            d = np.linalg.norm(q - c, axis=1)
            take = facing & (d < best)
            best = np.where(take, d, best)
            target = np.where(take[:, None], q, target)
        # Along the normal only: the girth is matched, nothing slides along the skin, so no
        # triangle is turned over or squashed where the two bodies' shapes do not correspond.
        pull = n * ((target - c) * n).sum(1, keepdims=True) * share[:, None]
        for _ in range(smooth):
            pull = 0.5 * pull + 0.5 * ring_mean(pull)
        c = c + pull
    return c


# --------------------------------------------------------------------------------------------
# 4. Landmark pairs: the fixture's places of skin, found on MHR
# --------------------------------------------------------------------------------------------

# kernel_body_fixture's slots, by fixture-joints.json landmark name.
SLOTS = ["shoulder_l", "shoulder_r", "hip_l", "hip_r", "neck", "head_top", "elbow_l", "elbow_r",
         "wrist_l", "wrist_r", "knee_l", "knee_r", "ankle_l", "ankle_r"]


def landmark_pairs(canon, fixture, joints_json):
    landmarks = json.load(open(joints_json))["landmarks"]
    tree = cKDTree(canon)
    pairs, errors = [], []
    for name in SLOTS:
        entry = landmarks[name]
        a = entry["vertex"]
        b = entry.get("across", a)
        _, ma = tree.query(fixture[a])
        _, mb = tree.query(fixture[b])
        pairs.append((int(ma), int(mb)))
        errors.append(float(np.linalg.norm((canon[ma] + canon[mb]) / 2 - (fixture[a] + fixture[b]) / 2)))
    return pairs, errors


# --------------------------------------------------------------------------------------------
# GLB
# --------------------------------------------------------------------------------------------

def write_glb(path, positions, normals, faces, extras):
    binary = bytearray()
    views, accessors = [], []

    def add(array, target, kind, component, minmax=False):
        while len(binary) % 4:
            binary.append(0)
        raw = array.tobytes()
        views.append({"buffer": 0, "byteOffset": len(binary), "byteLength": len(raw), "target": target})
        binary.extend(raw)
        entry = {"bufferView": len(views) - 1, "componentType": component, "count": int(array.shape[0]), "type": kind}
        if minmax:
            entry["min"] = [float(x) for x in array.min(0)]
            entry["max"] = [float(x) for x in array.max(0)]
        accessors.append(entry)
        return len(accessors) - 1

    primitive = {"attributes": {"POSITION": add(positions.astype(np.float32), 34962, "VEC3", 5126, True),
                                "NORMAL": add(normals.astype(np.float32), 34962, "VEC3", 5126)},
                 "indices": add(faces.astype(np.uint32).reshape(-1, 1), 34963, "SCALAR", 5125), "mode": 4}
    while len(binary) % 4:
        binary.append(0)
    gltf = {"asset": {"version": "2.0", "generator": "tools/pom-pom-mirror/mhr-canon.py"},
            "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"name": "canon", "mesh": 0}],
            "meshes": [{"name": "canon", "primitives": [primitive], "extras": extras}],
            "buffers": [{"byteLength": len(binary)}], "bufferViews": views, "accessors": accessors}
    text = json.dumps(gltf, separators=(",", ":"), sort_keys=True).encode()
    while len(text) % 4:
        text += b" "
    total = 12 + 8 + len(text) + 8 + len(binary)
    with open(path, "wb") as out:
        out.write(struct.pack("<III", 0x46546C67, 2, total))
        out.write(struct.pack("<II", len(text), 0x4E4F534A))
        out.write(text)
        out.write(struct.pack("<II", len(binary), 0x004E4942))
        out.write(bytes(binary))
    return total


def mesh_bounds(positions):
    """Mesh File In's `bounds` fact (src/points/mesh.ts formatMeshBounds), from the f32 positions."""
    p = positions.astype(np.float32).astype(np.float64)
    center = np.array([float(f"{x:.4f}") for x in (p.min(0) + p.max(0)) / 2])
    radius = np.ceil(np.linalg.norm(p - center, axis=1).max() * 1e4 + 1e-6) / 1e4
    return ",".join(f"{float(f'{x:.4f}'):g}" for x in [*center, radius])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--npz", required=True, help="HMR Studio's cached MHR body model (read only)")
    parser.add_argument("--fixture", default=os.path.join(MEDIA, "fixture.glb"))
    parser.add_argument("--joints", default=os.path.join(MEDIA, "fixture-joints.json"))
    parser.add_argument("--out", default=os.path.join(MEDIA, "mhr-canon.glb"))
    args = parser.parse_args()

    verts, kp, faces = mhr_rest(os.path.expanduser(args.npz))
    fixture, fixture_faces = read_glb(args.fixture)
    laid, part = lay_parts(verts, kp)
    canon = onto_skin(laid, faces, fixture, fixture_faces, part)
    normals = vertex_normals(canon, faces)

    # How well it sits: distance to the fixture's skin, triangles turned over against the laid
    # parts, triangles squashed to under a tenth of their laid area.
    centroids = fixture[fixture_faces].mean(1)
    _, near = cKDTree(centroids).query(canon, 24)
    skin = np.full(len(canon), np.inf)
    for k in range(24):
        tri = near[:, k]
        q = closest_on_triangles(canon, fixture[fixture_faces[tri, 0]], fixture[fixture_faces[tri, 1]], fixture[fixture_faces[tri, 2]])
        skin = np.minimum(skin, np.linalg.norm(q - canon, axis=1))

    def tri(v):
        return np.cross(v[faces[:, 1]] - v[faces[:, 0]], v[faces[:, 2]] - v[faces[:, 0]])
    tl, tc = tri(laid), tri(canon)
    folds = int(((tl * tc).sum(1) < 0).sum())
    squashed = int((np.linalg.norm(tc, axis=1) < 0.1 * np.linalg.norm(tl, axis=1)).sum())
    volume = float(np.einsum("ij,ij->i", canon[faces[:, 0]], np.cross(canon[faces[:, 1]], canon[faces[:, 2]])).sum() / 6)
    pairs, errors = landmark_pairs(canon, fixture, args.joints)

    extras = {"what": "MHR (HMR Studio, instanthmr) vertex order; POSITION is each vertex's place in the pom-pom fixture's rest frame (canon)",
              "source": os.path.basename(args.npz), "vertices": int(len(canon)), "triangles": int(len(faces)),
              "landmarkSlots": SLOTS, "landmarkPairs": pairs}
    size = write_glb(args.out, canon, normals, faces, extras)
    print(f"wrote {args.out}: {size} bytes, {len(canon)} vertices, {len(faces)} triangles")
    print(f"MHR rest: height {verts[:, 1].max():.3f} m, arms {np.degrees(np.arccos(unit(kp[7] - kp[5]) @ np.array([0, -1, 0]))):.0f} deg from the sides")
    print(f"canon to the fixture's skin: p50 {100*np.median(skin):.2f} p90 {100*np.percentile(skin, 90):.2f} p99 {100*np.percentile(skin, 99):.2f} max {100*skin.max():.2f} cm"
          f" (head, hands, feet laid only); triangles turned over against the laid parts {folds}, squashed {squashed}; signed volume {volume:.4f} m3")
    print("landmark pairs (slot: MHR a, b; midpoint off the fixture's, cm):")
    for name, pair, error in zip(SLOTS, pairs, errors):
        print(f"  {name:>10}: {pair[0]:5d} {pair[1]:5d}  {100*error:.2f}")
    print("WGSL: const PAIRS = array<vec2u, 14>(" + ", ".join(f"vec2u({a}u, {b}u)" for a, b in pairs) + ");")
    print(f"Mesh File In facts: vertices {len(canon)}, triangles {len(faces)}, bounds {mesh_bounds(canon)}")


if __name__ == "__main__":
    main()
