"""Where the Inflated Suit's rods stand ON THE SKIN (projects/pom-pom-mirror: kernel_suit_reach roots each
rod on the skin and aims it out to the inflated outer shell).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_roots.py -- \
       --spacing 0.0095 --along 0.0078 --out public/media/pom-pom-mirror/suit-rod-roots.glb

The roots are laid out on the fixture's REST skin (the groom frame) in rows along the streamlines of the
rods' whorl flow (suit_pins.py's flow and evenly spaced streamlines), denser where the shell stands far
out: a rod's tip is about Spacing from its neighbours' on the shell when its root is
Spacing x sqrt(r / (r + L)) from theirs on the skin, r the limb's radius there (the skin's distance from
its bone) and L the suit's inflation there (the rods kernels' profile, PROFILE below). So the tips land
evenly over the shell, the rows do not thin at a bulge's fullest part, and the skin round the knees,
groin, waist and shoulders has its roots like anywhere else. None on the head, hands and feet, nor where
the inflation is under --least.

Each root is then written as the rods' kernels read a seat: a triangle of the suit's pieces shell
(suit-pieces.glb) and two barycentric weights, chosen so that the triangle's REST ANCHORS (where the
binding, kernel_suit_bind, ties each shell vertex to the skin: its 17 nearest skin vertices of its own
piece's bone, weighed over Spread as the binding weighs them) meet at the root. At run time the binding
poses those anchors on whatever body is wired (the fixture or the live one), so the roots ride it.

The file holds one object `pin_rows` in suit_pins.py's layout: one point per rod, POSITION not a place
but (shell triangle, w1, w2), NORMAL the rod's way out at rest (the skin's normal smoothed over --smooth,
so the rods pass over the skin's relief without bunching or parting); pad points x = -1. Deterministic.

--rest-roots writes each root as its PLACE on the rest skin instead (POSITION the root in the groom
frame, NORMAL its way out; pad points carry no way out, NORMAL 0), for a binding that ties every root to the skin round it
(kernel_suit_root_bind). Seats on the pieces shell cannot stand where two pieces meet: each piece's
anchors average only its own bone's skin, so neither reaches the line between thigh and calf (or upper
arm and forearm), and the roots there were pushed off it, leaving a ring a centimetre or two wide
without rods round each knee. --even-on SHELL spaces the roots by how far their tips MEASURABLY spread on
that outer shell (each skin vertex's way cast to it at rest) instead of the cylinder model, which missed
by up to twice over the hollows and tapers (the tips crowded behind the knee and parted below it).
suit-rod-roots-skin.glb, 2026-12-03:

    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_roots.py -- \
       --spacing 0.0108 --along 0.0089 --rest-roots --even-on public/media/pom-pom-mirror/suit-inflated-knees.glb \
       --out public/media/pom-pom-mirror/suit-rod-roots-skin.glb
"""
import argparse
import json
import math
import os
import sys

import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402
from suit_pins import Grid, Surface, flow, hash01  # noqa: E402

# The bones in the groom frame as the binding and the rods' kernels have them (BONE_A, BONE_B, BONE_R).
BONE_A = np.array([(0.0, 0.9468, -0.0183), (-0.0030, 1.4978, 0.0298), (0.1959, 1.3833, 0.0198), (-0.1959, 1.3833, 0.0198),
                   (0.3475, 1.2040, 0.0259), (-0.3475, 1.2040, 0.0259), (0.4898, 1.0777, 0.2075), (-0.4898, 1.0777, 0.2075),
                   (0.1428, 0.9468, -0.0183), (-0.1428, 0.9468, -0.0183), (0.1624, 0.5064, 0.0299), (-0.1624, 0.5064, 0.0299),
                   (0.2016, 0.0751, 0.0169), (-0.2016, 0.0751, 0.0169)])
BONE_B = np.array([(-0.0030, 1.4978, 0.0298), (0.0000, 1.7500, 0.0615), (0.3475, 1.2040, 0.0259), (-0.3475, 1.2040, 0.0259),
                   (0.4898, 1.0777, 0.2075), (-0.4898, 1.0777, 0.2075), (0.5539, 1.0209, 0.2902), (-0.5539, 1.0209, 0.2902),
                   (0.1624, 0.5064, 0.0299), (-0.1624, 0.5064, 0.0299), (0.2016, 0.0751, 0.0169), (-0.2016, 0.0751, 0.0169),
                   (0.2016, 0.0251, 0.1469), (-0.2016, 0.0251, 0.1469)])
BONE_R = np.array([0.15, 0.09, 0.06, 0.06, 0.05, 0.05, 0.045, 0.045, 0.085, 0.085, 0.06, 0.06, 0.045, 0.045])
# The piece a bone's skin belongs to, by the shell file's u (suit.py PIECES); -1 none (head, hands, feet).
PIECE_U = [3, -1, 8, 16, 32, 64, -1, -1, 128, 256, 512, 1024, -1, -1]
# The rods' inflation profile (kernel_suit_reach KNOT_S, KNOT_T, BLEND; bone -> profile).
KNOT_S = [(0.0, 0.45, 0.8, 1.0), (0.0, 0.12, 0.24, 1.0), (0.0, 0.5, 0.85, 1.0), (0.0, 0.2, 0.45, 0.7, 0.9, 1.0), (0.0, 1.0),
          (0.0, 0.35, 0.85, 1.0), (0.0, 0.15, 0.4, 0.72, 0.9, 1.0), (0.0, 1.0)]
KNOT_T = [(0.145, 0.13, 0.115, 0.045), (0.035, 0.015, 0.0, -0.01), (0.115, 0.14, 0.1, 0.085), (0.085, 0.085, 0.085, 0.045, 0.008, -0.004),
          (-0.006, -0.006), (0.165, 0.2, 0.11, 0.085), (0.085, 0.09, 0.13, 0.055, 0.01, -0.004), (-0.006, -0.006)]
PROFILE_OF = [0, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7]
BLEND = 1.5


def bones_at(c):
    """Each bone's distance from c over its girth, and where along it c lies (0..1)."""
    ab = BONE_B - BONE_A
    t = np.clip(((c - BONE_A) * ab).sum(1) / np.maximum((ab * ab).sum(1), 1e-10), 0.0, 1.0)
    d = np.linalg.norm(c - (BONE_A + ab * t[:, None]), axis=1)
    return d / BONE_R, t, d


def profile(c):
    """The suit's inflation at c (metres), and the radius of the limb there (the skin's distance from its bone)."""
    near, along, dist = bones_at(c)
    w = np.exp(-BLEND * (near - near.min()))
    values = np.array([np.interp(along[b], KNOT_S[PROFILE_OF[b]], KNOT_T[PROFILE_OF[b]]) for b in range(14)])
    return float((w * values).sum() / w.sum()), float(dist[int(np.argmin(near))]), int(np.argmin(near))


def magnification(body, body_n, body_t, shell_path, smooth, blur=0.03):
    """How far the rods' tips spread over the outer shell against their roots on the skin, at rest, per
    skin vertex: each vertex's way out (its normal smoothed over Smooth, as the rods' are) cast to the
    shell, and the area of each skin triangle's three tips over its own, averaged round each vertex and
    smoothed over Blur; NaN where no ray meets the shell. The cylinder model ((r + L) / r) is this on a
    straight round limb; over a hollow (the back of the knee, the groin) the ways converge and the tips
    crowd, under a joint's taper they part, and the model misses both by up to twice."""
    glb = Glb(shell_path)
    prim = glb.json["meshes"][0]["primitives"][0]
    shell = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    shell_t = glb.accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
    bvh = BVHTree.FromPolygons([tuple(p) for p in shell], [tuple(int(i) for i in t) for t in shell_t])
    near = KDTree(len(body))
    for i, q in enumerate(body):
        near.insert(q, i)
    near.balance()
    tips = np.full_like(body, np.nan)
    for v, x in enumerate(body):
        found = near.find_range(x, 2.5 * smooth)
        idx = np.array([f[1] for f in found])
        w = np.exp(-0.5 * (np.array([f[2] for f in found]) / smooth) ** 2)
        n = (body_n[idx] * w[:, None]).sum(0)
        loc, _n, _i, _d = bvh.ray_cast(Vector(x), Vector(n / max(np.linalg.norm(n), 1e-9)), 0.6)
        if loc is not None:
            tips[v] = np.array(loc)

    def area(p):
        return 0.5 * np.linalg.norm(np.cross(p[body_t[:, 1]] - p[body_t[:, 0]], p[body_t[:, 2]] - p[body_t[:, 0]]), axis=1)

    skin_area = area(body)
    ratio = area(tips) / np.maximum(skin_area, 1e-12)
    good = np.isfinite(ratio)
    total, weight = np.zeros(len(body)), np.zeros(len(body))
    for k in range(3):
        np.add.at(total, body_t[good, k], ratio[good] * skin_area[good])
        np.add.at(weight, body_t[good, k], skin_area[good])
    per_vertex = np.where(weight > 0, total / np.maximum(weight, 1e-12), np.nan)
    out = np.full(len(body), np.nan)
    for v, x in enumerate(body):
        if not np.isfinite(per_vertex[v]):
            continue
        found = near.find_range(x, 2.5 * blur)
        idx = np.array([f[1] for f in found])
        w = np.exp(-0.5 * (np.array([f[2] for f in found]) / blur) ** 2)
        ok = np.isfinite(per_vertex[idx])
        out[v] = (per_vertex[idx][ok] * w[ok]).sum() / w[ok].sum()
    return out


def rest_anchors(shell, uv, body, spread):
    """kernel_suit_bind's anchor for every shell vertex at rest: its 17 nearest body vertices of its piece's
    bone (each body vertex's bone: the nearest over girth), weighed by how much further than the nearest
    each is, over Spread, less the seventeenth's."""
    bone_of_body = np.array([int(np.argmin(bones_at(p)[0])) for p in body])
    trees = {}
    for b in range(14):
        idx = np.flatnonzero(bone_of_body == b)
        if len(idx):
            tree = KDTree(len(idx))
            for k, i in enumerate(idx):
                tree.insert(body[i], k)
            tree.balance()
            trees[b] = (tree, idx)
    every = KDTree(len(body))
    for i, p in enumerate(body):
        every.insert(p, i)
    every.balance()
    anchors = np.zeros_like(shell)
    for v, (p, u) in enumerate(zip(shell, uv[:, 0])):
        u = int(round(u))
        bone = PIECE_U.index(u) if u in PIECE_U else -1
        tree, idx = trees[bone] if bone >= 0 else (every, np.arange(len(body)))
        found = tree.find_n(p, 17)
        d = np.array([f[2] for f in found])
        pts = np.array([body[idx[f[1]]] for f in found])
        u_ = (d - d[0]) / spread
        w = np.maximum(np.exp(-u_[:16] ** 2) - math.exp(-u_[16] ** 2), 0.0)
        if w.sum() <= 0:
            w = np.eye(16)[0]
        anchors[v] = (pts[:16] * w[:, None]).sum(0) / w.sum()
    return anchors


def write_glb(path, name, pos, nor):
    """suit_pins.py's layout with each point's NORMAL: its rod's way out at rest (unit)."""
    import struct
    pos = pos.astype("<f4")
    nor = nor.astype("<f4")
    idx = np.arange(len(pos), dtype="<u4")
    blobs = [pos.tobytes(), nor.tobytes(), idx.tobytes()]
    views, offset = [], 0
    for k, blob in enumerate(blobs):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob), "target": 34963 if k == 2 else 34962})
        offset += (len(blob) + 3) // 4 * 4
    binary = b"".join(blob + b"\0" * ((4 - len(blob) % 4) % 4) for blob in blobs)
    gltf = {
        "asset": {"version": "2.0", "generator": "tools/blender/pom-pom-mirror/suit_roots.py"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"name": name, "mesh": 0}],
        "meshes": [{"name": name, "primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1}, "indices": 2, "mode": 4}]}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3",
             "min": [float(x) for x in pos.min(0)], "max": [float(x) for x in pos.max(0)]},
            {"bufferView": 1, "componentType": 5126, "count": len(pos), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5125, "count": int(idx.size), "type": "SCALAR"},
        ],
        "bufferViews": views, "buffers": [{"byteLength": len(binary)}],
    }
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * ((4 - len(text) % 4) % 4)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(text) + 8 + len(binary)))
        f.write(struct.pack("<I4s", len(text), b"JSON") + text)
        f.write(struct.pack("<I4s", len(binary), b"BIN\0") + binary)


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", default="public/media/pom-pom-mirror/fixture.glb")
    ap.add_argument("--shell", default="public/media/pom-pom-mirror/suit-pieces.glb")
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-rod-roots.glb")
    ap.add_argument("--spacing", type=float, default=0.011, help="rows apart on the shell, metres")
    ap.add_argument("--along", type=float, default=0.009, help="tips apart along a row on the shell, metres")
    ap.add_argument("--step", type=float, default=0.002)
    ap.add_argument("--least", type=float, default=0.004, help="no root where the inflation is under this, metres")
    ap.add_argument("--spread", type=float, default=0.025, help="the binding's Spread")
    ap.add_argument("--smooth", type=float, default=0.04, help="the skin's normal is smoothed over this (metres) for the rods' way out")
    ap.add_argument("--rest-roots", action="store_true", help="write each root's rest place on the skin, not a seat on the pieces shell")
    ap.add_argument("--even-on", default="", help="space the roots by how far their tips MEASURABLY spread on this outer shell (rays at rest), not the cylinder model")
    args = ap.parse_args(argv)

    fixture = Glb(args.fixture)
    prim = fixture.json["meshes"][0]["primitives"][0]
    body = fixture.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    body_n = fixture.accessor(prim["attributes"]["NORMAL"]).astype(np.float64)
    body_t = fixture.accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
    shell_glb = Glb(args.shell)
    sprim = shell_glb.json["meshes"][0]["primitives"][0]
    shell = shell_glb.accessor(sprim["attributes"]["POSITION"]).astype(np.float64)
    uv = shell_glb.accessor(sprim["attributes"]["TEXCOORD_0"]).astype(np.float64)
    shell_t = shell_glb.accessor(sprim["indices"]).reshape(-1, 3).astype(np.int64)

    # 1. The roots: evenly spaced streamlines of the flow on the skin, spaced by the room each rod's tip
    # needs on the shell.
    skin = Surface(body, body_n, body_t)
    spread_of = magnification(body, body_n, body_t, args.even_on, args.smooth) if args.even_on else None
    if spread_of is not None:
        vertex_at = KDTree(len(body))
        for i, q in enumerate(body):
            vertex_at.insert(q, i)
        vertex_at.balance()

    def scale(x):
        L, r, bone = profile(x)
        if PIECE_U[bone] < 0 or L < args.least:
            return 0.0
        if spread_of is not None:
            m = spread_of[vertex_at.find(x)[1]]
            if np.isfinite(m):
                return float(np.clip(1.0 / math.sqrt(max(m, 1e-3)), 0.25, 1.5))
        return math.sqrt(r / (r + L))

    roots = []
    lines = Grid(args.spacing)
    pins = Grid(args.spacing)
    queue = []
    count = 0

    def place(seed):
        nonlocal count
        k = scale(seed[0])
        if k <= 0.0:
            return
        sep = args.spacing * k
        if lines.near(seed[0], 0.9 * sep):
            return
        line = [seed]
        own = Grid(args.spacing)
        recent = int(3 * args.spacing / args.step)
        for which, sign in enumerate((1.0, -1.0)):
            x = seed
            half = []
            for _ in range(int(1.5 / args.step)):
                f = flow(x[0], x[4])
                if np.linalg.norm(f) < 0.06:
                    break
                nxt = skin.project(x[0] + args.step * sign * f / np.linalg.norm(f))
                kn = scale(nxt[0])
                if kn <= 0.0 or np.linalg.norm(nxt[0] - x[0]) < 0.25 * args.step:
                    break
                here = len(half)
                if lines.near(nxt[0], 0.5 * args.spacing * kn) or own.near(
                        nxt[0], 0.5 * args.spacing * kn, skip=lambda tag: tag[1] > here - recent if tag[0] == which else tag[1] < recent):
                    break
                own.add(nxt[0], (which, here))
                half.append(nxt)
                x = nxt
            line = (half[::-1] + line) if sign < 0 else (line + half)
        for p in line:
            lines.add(p[0], count)
        walked, due = 0.0, 0.5 * args.along * scale(line[0][0]) * (hash01(count) + 0.5)
        for i, p in enumerate(line):
            if i:
                walked += np.linalg.norm(line[i][0] - line[i - 1][0])
            kp = scale(p[0])
            if walked >= due and kp > 0.0:
                if not pins.near(p[0], 0.7 * args.along * kp):
                    pins.add(p[0], 0)
                    roots.append(p[0])
                due = walked + args.along * kp
            if i % 3 == 0 and kp > 0.0:
                f = flow(p[0], p[4])
                across = np.cross(p[4], f / max(np.linalg.norm(f), 1e-9))
                for s in (1.0, -1.0):
                    queue.append(skin.project(p[0] + s * args.spacing * kp * across))
        count += 1

    order = np.argsort(-body[:, 1], kind="stable")
    for v in order:
        if scale(body[v]) > 0.0:
            place(skin.project(body[v]))
            break
    while True:
        while queue:
            place(queue.pop(0))
        before = count
        for v in order:
            k = scale(body[v])
            if k > 0.0 and not lines.near(body[v], 0.9 * args.spacing * k):
                place(skin.project(body[v]))
                if count != before:
                    break
        if count == before:
            break
    # What no line reached: single roots.
    tries = np.concatenate([body, body[body_t].mean(1)])
    for v in np.argsort(-tries[:, 1], kind="stable"):
        x = skin.project(tries[v])
        k = scale(x[0])
        if k > 0.0 and not pins.near(x[0], 0.75 * args.spacing * k):
            pins.add(x[0], 0)
            roots.append(x[0])
    roots = np.array(roots)

    # Each rod's way out at rest: the skin's normal smoothed over --smooth (a Gaussian over the skin), so
    # the rods pass over the skin's relief (the sternum, the spine, the groin's and the knee's folds)
    # without bunching or parting along it.
    near = KDTree(len(body))
    for i, q in enumerate(body):
        near.insert(q, i)
    near.balance()
    ways = []
    for x in roots:
        found = near.find_range(x, 2.5 * args.smooth)
        idx = np.array([f[1] for f in found])
        d = np.array([f[2] for f in found])
        w = np.exp(-0.5 * (d / args.smooth) ** 2)
        n = (body_n[idx] * w[:, None]).sum(0)
        ways.append(n / max(np.linalg.norm(n), 1e-9))
    if args.rest_roots:
        places, kept_ways = [tuple(x) for x in roots], list(ways)
        while len(places) % 3:
            places.append(places[0])
            kept_ways.append(np.zeros(3))
        write_glb(args.out, "pin_rows", np.array(places), np.array(kept_ways))
        print("ROOTS " + json.dumps({"file": args.out, "roots": len(roots), "points": len(places), "rest": True}))
        return

    # 2. Each root as a seat on the pieces shell: the triangle of rest anchors nearest it, of its own
    # piece.
    anchors = rest_anchors(shell, uv, body, args.spread)
    piece_of_vertex = uv[:, 0].round().astype(int)
    seats, far, kept_ways = [], 0, []
    trees = {}
    for u in sorted(set(piece_of_vertex)):
        mine = np.flatnonzero(piece_of_vertex[shell_t[:, 0]] == u)
        trees[u] = (BVHTree.FromPolygons([tuple(p) for p in anchors], [tuple(int(i) for i in t) for t in shell_t[mine]], epsilon=0.0), mine)
    for x, way in zip(roots, ways):
        bone = profile(x)[2]
        tree, mine = trees[PIECE_U[bone]]
        loc, _n, index, dist = tree.find_nearest(Vector(x))
        if loc is None:
            continue
        far += dist > 0.01
        t = mine[index]
        a, b, c = (anchors[k] for k in shell_t[t])
        v0, v1, v2 = b - a, c - a, np.array(loc) - a
        d00, d01, d11, d20, d21 = v0 @ v0, v0 @ v1, v1 @ v1, v2 @ v0, v2 @ v1
        den = d00 * d11 - d01 * d01
        w1 = (d11 * d20 - d01 * d21) / den if den > 1e-18 else 0.0
        w2 = (d00 * d21 - d01 * d20) / den if den > 1e-18 else 0.0
        w1, w2 = min(max(w1, 0.0), 1.0), min(max(w2, 0.0), 1.0)
        if w1 + w2 > 1.0:
            w1, w2 = w1 / (w1 + w2), w2 / (w1 + w2)
        seats.append((float(t), w1, w2))
        kept_ways.append(way)
    while len(seats) % 3:
        seats.append((-1.0, 0.0, 0.0))
        kept_ways.append(np.array([0.0, 1.0, 0.0]))
    write_glb(args.out, "pin_rows", np.array(seats), np.array(kept_ways))
    print("ROOTS " + json.dumps({"file": args.out, "roots": len(roots), "seats": len(seats), "further_than_1cm": int(far)}))


if __name__ == "__main__":
    main()
