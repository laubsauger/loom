"""Crease table for the pom-pom mirror's seats kernels (T1962b follow-up, 2026-12-02).

The ribbon and cable seats and the balloon knots (kernel_ribbons_seats, kernel_cables_seats,
kernel_balloons_anchors in projects/pom-pom-mirror/pom-pom-mirror-show.loom.json) drop a seat that lies in
a crease. A crease there is two things at once:
  ANATOMY  the place is a crease of the human body, whatever the pose: skin that another part of the body
           lies close to at rest, or that closes when a joint bends. Static, measured here once.
  NOW      the posed body's own field (sdf_body) reads the skin closed on the seat when the seats are
           chosen (switch-in, a new Generation): this performer, this pose.
A seat is dropped where the anatomy says crease AND the body closes on it now, or where the anatomy says
the skin is closed even at rest (the cleft, the crotch, between the fingers, the lips). So a closure that
is not anatomical (the front of the hips in a crouch, the chest under crossed arms) keeps its seats, and
a crease the switch-in pose happens to open (an arm raised) keeps none where it is closed at rest.

This script measures ANATOMY and writes it as a table the kernels carry (no asset, no pass at run time):
  1. REST. On the fixture's rest mesh (fixture.glb, its bind pose, which is the groom frame `canon` the
     kernels read) and on MHR's canon (mhr-canon.glb, the live body's canon): from each vertex, seven rays
     (its normal and six at 35 degrees round it) to the first skin they meet within 6 cm. Weight
     0.8 x (6 cm - nearest) / 6 cm. CLOSED at rest where the normal's own ray meets skin within 1.2 cm or
     the skin lies inside another part (a ray straight up crosses the mesh an odd number of times).
  2. BENDS. The fixture's own skeleton and skin weights (linear blend skinning): each joint bent the way it
     bends (elbow 105 degrees, knee 110, hip 40, shoulder down to the side and 10 on, neck 40 forward), and
     from each vertex within reach of that joint, the same rays to skin within
     3 cm (5 cm under the lowered arm) in the bent pose, nought where the bend pushed it inside another
     part. Weight 0.7 x (reach - nearest) / reach: the inside of the elbow, the back of the knee, the
     groin's fold, the torso's side under a lowered arm, under the chin.
     The hip bends 40 degrees, a knee lifted: the groin's own fold. Bent as in a crouch (70 degrees and
     more) the whole front of the hips closes, the waistband with it; that closure is the pose's, not the
     body's, and keeps its seats. The live body's canon (MHR) takes these weights from the nearest
     fixture vertex within 2 cm.
  3. TABLE. The groom frame mirrored (|x|: the body is symmetric), cells of 2 cm. Both canons' triangles
     are sampled (corners, edge middles, centre), so every cell the skin passes through holds the largest
     weight interpolated in it, in sixteenths, and is CLOSED where a sample's nearest corner is closed at
     rest. Only cells with either are kept, sorted, packed `cell << 5 | closed << 4 | weight` (cell =
     (z * NY + y) * NX + x); `creaseAnatomy(here)` finds a cell by binary search.

Run (numpy + scipy; HMR Studio's venv has both):
  /Users/flo/work/code/hmr-studio/.venv/bin/python -I tools/pom-pom-mirror/crease-table.py \
     --out <dir>   (writes crease-table.json and crease-table.wgsl, the table and its lookup, there)
Deterministic: the same inputs give the same table.
"""
import argparse
import json
import os
import struct

import numpy as np
from scipy.spatial import cKDTree

REPO = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
MEDIA = os.path.join(REPO, "public", "media", "pom-pom-mirror")

REST_REACH = 0.06      # skin of another part within this at rest is a crease (generous)
REST_CLOSED = 0.012    # the normal's ray meets skin within this at rest: closed even at rest
BEND_REACH = 0.03      # skin within this once the joint is bent closes when it bends
SIDE_REACH = 0.05      # the same for the torso's side under a lowered arm (the arm lies on it)
CONE = np.radians(35.0)
CELL = 0.02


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
    out = {k: accessor(v) for k, v in prim["attributes"].items()}
    out["faces"] = accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
    return out


def vertex_normals(v, f):
    fn = np.cross(v[f[:, 1]] - v[f[:, 0]], v[f[:, 2]] - v[f[:, 0]])
    n = np.zeros_like(v)
    for k in range(3):
        np.add.at(n, f[:, k], fn)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def cone(n):
    """The normal and six directions CONE round it, per vertex: (V, 7, 3)."""
    ref = np.where(np.abs(n[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
    t1 = np.cross(n, ref)
    t1 /= np.linalg.norm(t1, axis=1, keepdims=True)
    t2 = np.cross(n, t1)
    dirs = [n]
    for k in range(6):
        a = 2 * np.pi * k / 6
        dirs.append(n * np.cos(CONE) + (t1 * np.cos(a) + t2 * np.sin(a)) * np.sin(CONE))
    return np.stack(dirs, 1)


def nearest_hits(v, n, f, reach, which):
    """For vertices `which`: the distance along each cone ray (from 1 mm off the skin) to the first
    triangle it meets within `reach`, not one of the vertex's own; inf for none. Returns (len(which), 7)."""
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    cent = (a + b + c) / 3
    rad = np.max(np.stack([np.linalg.norm(a - cent, axis=1), np.linalg.norm(b - cent, axis=1), np.linalg.norm(c - cent, axis=1)]), 0).max()
    tree = cKDTree(cent)
    e1, e2 = b - a, c - a
    dirs = cone(n[which])
    origin = v[which] + n[which] * 0.001
    out = np.full((len(which), 7), np.inf)
    lists = tree.query_ball_point(v[which], reach + rad + 0.002)
    for start in range(0, len(which), 512):
        rows, tris = [], []
        for i in range(start, min(start + 512, len(which))):
            cand = np.asarray(lists[i], dtype=np.int64)
            own = (f[cand] == which[i]).any(1)
            cand = cand[~own]
            rows.append(np.full(len(cand), i))
            tris.append(cand)
        rows = np.concatenate(rows)
        tris = np.concatenate(tris)
        if len(rows) == 0:
            continue
        o = origin[rows]
        s = o - a[tris]
        for k in range(7):
            d = dirs[rows, k]
            p = np.cross(d, e2[tris])
            det = np.einsum("ij,ij->i", e1[tris], p)
            ok = np.abs(det) > 1e-14
            inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
            u = np.einsum("ij,ij->i", s, p) * inv
            q = np.cross(s, e1[tris])
            w = np.einsum("ij,ij->i", d, q) * inv
            t = np.einsum("ij,ij->i", e2[tris], q) * inv
            hit = ok & (u >= 0) & (w >= 0) & (u + w <= 1) & (t > 0) & (t <= reach)
            tt = np.where(hit, t, np.inf)
            np.minimum.at(out[:, k], rows[hit], tt[hit])
    return out


def inside(v, f, q):
    """Whether each point q lies inside the closed mesh (v, f): the parity of the triangles a ray straight up
    from it crosses. A vertex a bend pushed into another part (skinning lets limbs pass through each other)
    lies inside it, and its rays, starting there, would meet no skin."""
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    lo, hi = np.minimum(np.minimum(a, b), c), np.maximum(np.maximum(a, b), c)
    out = np.zeros(len(q), bool)
    for start in range(0, len(q), 64):
        p = q[start:start + 64]
        px, pz, py = p[:, None, 0], p[:, None, 2], p[:, None, 1]
        cand = (lo[None, :, 0] <= px) & (px < hi[None, :, 0]) & (lo[None, :, 2] <= pz) & (pz < hi[None, :, 2]) & (hi[None, :, 1] > py)
        rows, tris = np.nonzero(cand)
        if len(rows) == 0:
            continue
        x, z, y = p[rows, 0], p[rows, 2], p[rows, 1]
        A, B, Cc = a[tris], b[tris], c[tris]
        e0 = (B[:, 0] - A[:, 0]) * (z - A[:, 2]) - (B[:, 2] - A[:, 2]) * (x - A[:, 0])
        e1 = (Cc[:, 0] - B[:, 0]) * (z - B[:, 2]) - (Cc[:, 2] - B[:, 2]) * (x - B[:, 0])
        e2 = (A[:, 0] - Cc[:, 0]) * (z - Cc[:, 2]) - (A[:, 2] - Cc[:, 2]) * (x - Cc[:, 0])
        over = ((e0 >= 0) & (e1 >= 0) & (e2 >= 0)) | ((e0 <= 0) & (e1 <= 0) & (e2 <= 0))
        area = e0 + e1 + e2
        ok = over & (np.abs(area) > 1e-18)
        w0, w1 = e1 / np.where(ok, area, 1.0), e2 / np.where(ok, area, 1.0)
        yy = w0 * A[:, 1] + w1 * B[:, 1] + (1 - w0 - w1) * Cc[:, 1]
        cross = ok & (yy > y)
        counts = np.bincount(rows[cross], minlength=len(p))
        out[start:start + 64] = counts % 2 == 1
    return out


def rest_weights(v, f):
    n = vertex_normals(v, f)
    hits = nearest_hits(v, n, f, REST_REACH, np.arange(len(v)))
    shut = inside(v, f, v + n * 0.002)
    near = np.where(shut, 0.0, hits.min(1))
    return 0.8 * np.clip((REST_REACH - near) / REST_REACH, 0, 1), shut | (hits[:, 0] <= REST_CLOSED)


def rotation(axis, angle):
    axis = np.asarray(axis, float) / np.linalg.norm(axis)
    x, y, z = axis
    c, s, C = np.cos(angle), np.sin(angle), 1 - np.cos(angle)
    return np.array([[c + x * x * C, x * y * C - z * s, x * z * C + y * s],
                     [y * x * C + z * s, c + y * y * C, y * z * C - x * s],
                     [z * x * C - y * s, z * y * C + x * s, c + z * z * C]])


def bend_weights(fx, joints):
    v, f = fx["POSITION"].astype(np.float64), fx["faces"]
    J, W = fx["JOINTS_0"].astype(np.int64), fx["WEIGHTS_0"].astype(np.float64)
    W = W / np.maximum(W.sum(1, keepdims=True), 1e-12)
    name = {j["name"]: j["index"] for j in joints}
    head = {j["index"]: np.array(j["head"]) for j in joints}
    parent = {j["index"]: j["parent"] for j in joints}

    def subtree(root):
        inside = {root}
        changed = True
        while changed:
            changed = False
            for j in head:
                if parent[j] in inside and j not in inside:
                    inside.add(j)
                    changed = True
        return inside

    def elbow_axis(side):
        s, e, w = head[name[f"upperarm_{side}"]], head[name[f"lowerarm_{side}"]], head[name[f"hand_{side}"]]
        return np.cross(e - s, w - e)  # rotating the forearm about this folds it toward the upper arm

    def down_angle(side):
        s, e = head[name[f"upperarm_{side}"]], head[name[f"lowerarm_{side}"]]
        d = (e - s) / np.linalg.norm(e - s)
        return np.arctan2(abs(d[0]), -d[1])

    bends = []
    for side, sgn in (("l", 1.0), ("r", -1.0)):
        bends += [
            (f"lowerarm_{side}", elbow_axis(side), np.radians(105), 0.10, BEND_REACH),
            (f"calf_{side}", (1.0, 0.0, 0.0), np.radians(110), 0.12, BEND_REACH),
            (f"thigh_{side}", (-1.0, 0.0, 0.0), np.radians(40), 0.15, BEND_REACH),
            # Down to the side and 10 degrees on: an arm at rest lies on the torso, its flesh pressed.
            (f"upperarm_{side}", (0.0, 0.0, 1.0), -sgn * (down_angle(side) + np.radians(10)), 0.22, SIDE_REACH),
        ]
    bends.append(("neck_01", (1.0, 0.0, 0.0), np.radians(40), 0.12, BEND_REACH))
    out = np.zeros(len(v))
    for joint, axis, angle, near, reach in bends:
        j = name[joint]
        moved = np.array([k in subtree(j) for k in range(len(joints))])
        R = rotation(axis, angle)
        h = head[j]
        bent_v = (v - h) @ R.T + h
        share = (W * moved[J]).sum(1, keepdims=True)
        posed = v * (1 - share) + bent_v * share
        which = np.nonzero(np.linalg.norm(v - h, axis=1) <= near)[0]
        n = vertex_normals(posed, f)
        hits = nearest_hits(posed, n, f, reach, which).min(1)
        hits = np.where(inside(posed, f, posed[which] + n[which] * 0.002), 0.0, hits)
        w = 0.7 * np.clip((reach - hits) / reach, 0, 1)
        out[which] = np.maximum(out[which], w)
        print(f"  bend {joint:12s} {np.degrees(angle):6.1f} deg: {int((w > 0).sum())} of {len(which)} vertices near it close")
    return out


def table(meshes):
    """meshes: (vertices, faces, weight, closed) each. Every triangle is sampled at its corners, edge middles
    and centre; a cell holds the largest weight interpolated at a sample in it, and is CLOSED where a sample's
    nearest corner is closed at rest. Packed `cell << 5 | closed << 4 | weight in sixteenths`."""
    pts, wts, cls = [], [], []
    bary = np.array([[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0], [0, 0.5, 0.5], [0.5, 0, 0.5], [1 / 3, 1 / 3, 1 / 3]])
    for v, f, w, closed in meshes:
        corners = v[f]  # (T, 3, 3)
        pts.append(np.einsum("sk,tkc->tsc", bary, corners).reshape(-1, 3))
        wts.append(np.einsum("sk,tk->ts", bary, w[f]).reshape(-1))
        near = np.argmax(bary, 1)
        cls.append(closed[f][:, near].reshape(-1))
    points, weights, closed = np.concatenate(pts), np.concatenate(wts), np.concatenate(cls)
    m = np.abs(points) * np.array([1.0, 0.0, 0.0]) + points * np.array([0.0, 1.0, 1.0])
    lo = np.floor(m.min(0) / CELL) * CELL - CELL
    lo[0] = 0.0
    dims = (np.ceil((m.max(0) - lo) / CELL) + 2).astype(int)
    cell = np.floor((m - lo) / CELL).astype(int)
    key = (cell[:, 2] * dims[1] + cell[:, 1]) * dims[0] + cell[:, 0]
    q = np.rint(np.clip(weights, 0, 1) * 15).astype(np.int64)
    best = np.zeros(int(dims.prod()), np.int64)
    np.maximum.at(best, key, q)
    shut = np.zeros(int(dims.prod()), bool)
    np.logical_or.at(shut, key, closed)
    keep = np.nonzero((best > 0) | shut)[0]
    packed = (keep << 5) | (shut[keep].astype(np.int64) << 4) | best[keep]
    return lo, dims, packed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", default=os.path.join(MEDIA, "fixture.glb"))
    ap.add_argument("--joints", default=os.path.join(MEDIA, "fixture-joints.json"))
    ap.add_argument("--canon", default=os.path.join(MEDIA, "mhr-canon.glb"))
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    fx = read_glb(args.fixture)
    mhr = read_glb(args.canon)
    joints = json.load(open(args.joints))["joints"]
    fv, ff = fx["POSITION"].astype(np.float64), fx["faces"]
    mv, mf = mhr["POSITION"].astype(np.float64), mhr["faces"]
    print("rest: fixture")
    wf, cf = rest_weights(fv, ff)
    print("rest: MHR canon")
    wm, cm = rest_weights(mv, mf)
    print("bends (fixture skeleton)")
    wb = bend_weights(fx, joints)
    wfix = np.maximum(wf, wb)
    # The live body's canon carries the fixture's weights too (the bends need a skeleton MHR's canon
    # file does not carry): each MHR vertex the largest of its own and the nearest fixture vertex's,
    # where that lies within 2 cm (the two canons agree that closely on the torso and limbs).
    d, nearest = cKDTree(fv).query(mv)
    wmhr = np.maximum(wm, np.where(d <= 0.02, wfix[nearest], 0.0))
    lo, dims, packed = table([(fv, ff, wfix, cf), (mv, mf, wmhr, cm)])
    print(f"fixture vertices weighted: rest {int((wf > 0).sum())}, closed at rest {int(cf.sum())}, bends {int((wb > 0).sum())}; MHR rest {int((wm > 0).sum())}, closed {int(cm.sum())}")
    print(f"table: origin {lo.round(3).tolist()}, {dims.tolist()} cells of {CELL} m, {len(packed)} kept, {int(((packed >> 4) & 1).sum())} closed at rest")
    os.makedirs(args.out, exist_ok=True)
    json.dump({"cell": CELL, "origin": lo.tolist(), "dims": dims.tolist(), "packed": packed.tolist(),
               "fixtureRest": np.round(wf, 3).tolist(), "fixtureClosed": cf.astype(int).tolist(), "fixtureBend": np.round(wb, 3).tolist(),
               "mhrRest": np.round(wm, 3).tolist(), "mhrClosed": cm.astype(int).tolist()},
              open(os.path.join(args.out, "crease-table.json"), "w"))
    rows = [", ".join(f"{int(p)}u" for p in packed[i:i + 12]) for i in range(0, len(packed), 12)]
    wgsl = (f"// tools/pom-pom-mirror/crease-table.py: the body's creases in the groom frame, mirrored (|x|), cells of\n"
            f"// {CELL * 100:.0f} cm, sorted, `cell << 5 | closed at rest << 4 | weight in sixteenths`.\n"
            f"const CREASE_ORIGIN = vec3f({lo[0]:.2f}, {lo[1]:.2f}, {lo[2]:.2f});\n"
            f"const CREASE_DIMS = vec3i({dims[0]}, {dims[1]}, {dims[2]});\n"
            f"const CREASE_COUNT = {len(packed)}u;\n"
            f"const CREASE_CELLS = array<u32, {len(packed)}>(\n  " + ",\n  ".join(rows) + ");\n\n"
            "// The crease the body has at `here` (groom frame): x its weight (0 none, up to 0.8 skin of another\n"
            "// part near at rest, 0.7 skin that closes when a joint bends), y 1 where the skin is closed even at rest.\n"
            "fn creaseAnatomy(here: vec3f) -> vec2f {\n"
            f"  let c = vec3i(floor((vec3f(abs(here.x), here.y, here.z) - CREASE_ORIGIN) / {CELL}));\n"
            "  if (any(c < vec3i(0)) || any(c >= CREASE_DIMS)) { return vec2f(0.0); }\n"
            "  let key = u32((c.z * CREASE_DIMS.y + c.y) * CREASE_DIMS.x + c.x);\n"
            "  var lo = 0u;\n"
            "  var hi = CREASE_COUNT;\n"
            "  while (lo < hi) {\n"
            "    let mid = (lo + hi) / 2u;\n"
            "    if ((CREASE_CELLS[mid] >> 5u) < key) { lo = mid + 1u; } else { hi = mid; }\n"
            "  }\n"
            "  if (lo >= CREASE_COUNT || (CREASE_CELLS[lo] >> 5u) != key) { return vec2f(0.0); }\n"
            "  let e = CREASE_CELLS[lo];\n"
            "  return vec2f(f32(e & 15u) / 15.0, f32((e >> 4u) & 1u));\n"
            "}\n")
    open(os.path.join(args.out, "crease-table.wgsl"), "w").write(wgsl)


if __name__ == "__main__":
    main()
