"""Where the Inflated Suit's pins stand (projects/pom-pom-mirror, kernel_suit_pins): in ROWS along the
streamlines of the pins' whorl flow, as the reference's pins sit, so neighbouring pins line up along a
row, rows run side by side about one Spacing apart, and they converge and fan out round each whorl. The
dots and streaks of the pin-art moiré come from those rows.

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_pins.py -- \
       --shell public/media/pom-pom-mirror/suit-pieces.glb --spacing 0.011 --along 0.009 \
       --out public/media/pom-pom-mirror/suit-pin-rows.glb

Baked once on the shell file in the groom frame (its rest place), piece by piece, so it rides the
binding like everything else. The flow is kernel_suit_pins' own (FLOW below is its WGSL `flow`, number
for number: 54 whorls on nine bulges, each a source, a sink or a vortex by a hash), evaluated at the
rest place with the rest normal. Evenly spaced streamlines (Jobard and Lefer 1997) on each piece's
surface: a line is traced both ways from a seed in steps of --step (midpoint rule, each step put back
on the surface), and stops where it comes nearer than half a Spacing to another line, where the flow
dies (a whorl's centre) or after --max-length; new seeds stand a Spacing to either side of every line;
a new line starts wherever the nearest line is --seed Spacings away or more (where two rows fan apart);
what no line reaches (a whorl's centre, a pocket) gets single pins at least --fill Spacings from the rest,
tried finer than the shell's edges. It prints each piece's widest bare place, in pin spacings.
Pins stand along each line every --along.

The file holds one object `pin_rows`, one point per pin as a POSITION that is not a place: x the shell
triangle it stands on (an index into suit-pieces.glb's triangles), y and z its barycentric weights of
that triangle's second and third corners. The pins are grouped three to a (degenerate) triangle so the
file is a mesh; a pad pin has x = -1. Deterministic.
"""
import argparse
import json
import math
import os
import struct
import sys

import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.kdtree import KDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

CANON = [(0.1959, 1.3833, 0.0198), (-0.1959, 1.3833, 0.0198), (0.1428, 0.9468, -0.0183), (-0.1428, 0.9468, -0.0183),
         (-0.0030, 1.4978, 0.0298), (0.0000, 1.7500, 0.0615), (0.3475, 1.2040, 0.0259), (-0.3475, 1.2040, 0.0259),
         (0.4898, 1.0777, 0.2075), (-0.4898, 1.0777, 0.2075), (0.1624, 0.5064, 0.0299), (-0.1624, 0.5064, 0.0299),
         (0.2016, 0.0751, 0.0169), (-0.2016, 0.0751, 0.0169)]
BULGES = [(2, 10), (3, 11), (10, 12), (11, 13), (0, 6), (1, 7), (6, 8), (7, 9), (14, 4)]
REACH = [0.27, 0.27, 0.19, 0.19, 0.21, 0.21, 0.15, 0.15, 0.27]
M32 = 0xFFFFFFFF


def hash01(n):
    """kernel_suit_pins' hash(n), in u32 arithmetic and the same float."""
    h = ((n + 1) * 2654435761) & M32
    h = ((h ^ (h >> 15)) * 2246822519) & M32
    h = ((h ^ (h >> 13)) * 3266489917) & M32
    return float(np.float32((h ^ (h >> 16)) >> 8) * np.float32(1.0 / 16777216.0))


def joint(k):
    if k == 14:
        return (np.array(CANON[2]) + np.array(CANON[3])) / 2
    return np.array(CANON[k])


def whorls():
    """The 54 whorls: centre, turn."""
    centres, turns = [], []
    for b, (first, last) in enumerate(BULGES):
        a, e = joint(first), joint(last)
        axis = (e - a) / np.linalg.norm(e - a)
        side = np.cross(axis, (0.0, 0.0, 1.0)) + (0.0, 0.0, 1e-4)
        side /= np.linalg.norm(side)
        up = np.cross(axis, side)
        for k in range(6):
            i = b * 6 + k
            along = (0.72 if k >= 3 else 0.3) + 0.12 * (hash01(i * 7 + 1) - 0.5)
            angle = 2.0 * math.pi * ((k % 3) / 3.0 + 0.3 * hash01(i * 7 + 2))
            centres.append(a + (e - a) * along + (side * math.cos(angle) + up * math.sin(angle)) * REACH[b])
            turns.append(math.pi * (hash01(i * 7 + 3) * 2.0 - 1.0))
    return np.array(centres), np.array(turns)


CENTRES, TURNS = whorls()
COS_T, SIN_T = np.cos(TURNS)[:, None], np.sin(TURNS)[:, None]


def flow(r, n):
    """kernel_suit_pins' flow at rest place r, rest normal n (unit): in the tangent plane."""
    d = r - CENTRES
    d = d - np.outer(d @ n, n)
    dist = np.linalg.norm(d, axis=1)
    keep = dist >= 1e-5
    radial = d[keep] / dist[keep, None]
    direction = radial * COS_T[keep] + np.cross(n, radial) * SIN_T[keep]
    w = 1.0 / (dist[keep] ** 2 + 0.0025)
    t = np.clip(dist[keep] / 0.05, 0.0, 1.0)
    damp = t * t * (3.0 - 2.0 * t)
    return (direction * (w * damp)[:, None]).sum(0) / max(w.sum(), 1e-6)


class Surface:
    """One piece: nearest point, its triangle, barycentrics and smooth normal."""

    def __init__(self, positions, normals, triangles):
        self.p, self.n, self.t = positions, normals, triangles
        self.bvh = BVHTree.FromPolygons([tuple(v) for v in positions], [tuple(int(i) for i in t) for t in triangles])

    def project(self, x):
        loc, _normal, index, _d = self.bvh.find_nearest(Vector(x))
        loc = np.array(loc)
        a, b, c = (self.p[k] for k in self.t[index])
        v0, v1, v2 = b - a, c - a, loc - a
        d00, d01, d11, d20, d21 = v0 @ v0, v0 @ v1, v1 @ v1, v2 @ v0, v2 @ v1
        den = d00 * d11 - d01 * d01
        w1 = (d11 * d20 - d01 * d21) / den if den > 1e-20 else 0.0
        w2 = (d00 * d21 - d01 * d20) / den if den > 1e-20 else 0.0
        w1, w2 = min(max(w1, 0.0), 1.0), min(max(w2, 0.0), 1.0)
        if w1 + w2 > 1.0:
            s = w1 + w2
            w1, w2 = w1 / s, w2 / s
        na, nb, nc = (self.n[k] for k in self.t[index])
        n = na * (1.0 - w1 - w2) + nb * w1 + nc * w2
        return loc, index, w1, w2, n / max(np.linalg.norm(n), 1e-12)


class Grid:
    """Points by cell, for 'is anything nearer than r'."""

    def __init__(self, cell):
        self.cell, self.cells = cell, {}

    def key(self, x):
        return (int(math.floor(x[0] / self.cell)), int(math.floor(x[1] / self.cell)), int(math.floor(x[2] / self.cell)))

    def add(self, x, tag):
        self.cells.setdefault(self.key(x), []).append((x, tag))

    def near(self, x, r, skip=None):
        """True when a point not passing skip(tag) lies within r of x."""
        kx, ky, kz = self.key(x)
        reach = int(math.ceil(r / self.cell))
        r2 = r * r
        for i in range(kx - reach, kx + reach + 1):
            for j in range(ky - reach, ky + reach + 1):
                for k in range(kz - reach, kz + reach + 1):
                    for y, tag in self.cells.get((i, j, k), ()):
                        if skip is not None and skip(tag):
                            continue
                        d = y - x
                        if d @ d < r2:
                            return True
        return False


def trace(surface, seed, lines, args):
    """One streamline both ways from seed: its points (place, triangle, w1, w2, normal), in order."""
    sep, test, step = args.spacing, 0.5 * args.spacing, args.step
    recent = int(3 * sep / step)
    own = Grid(sep)
    halves = []
    for half, sign in enumerate((1.0, -1.0)):
        points = []
        x = seed
        travelled = 0.0
        while travelled < args.max_length:
            f = flow(x[0], x[4])
            if np.linalg.norm(f) < args.weak:
                break
            mid = surface.project(x[0] + 0.5 * step * sign * f / np.linalg.norm(f))
            fm = flow(mid[0], mid[4])
            if np.linalg.norm(fm) < args.weak:
                break
            nxt = surface.project(x[0] + step * sign * fm / np.linalg.norm(fm))
            moved = np.linalg.norm(nxt[0] - x[0])
            if moved < 0.25 * step:
                break
            # Too near another line, or its own further back than a few Spacings (a loop closing; the
            # other half's first steps from the seed are its own near neighbours too).
            here = len(points)
            if lines.near(nxt[0], test) or own.near(nxt[0], test, skip=lambda tag: tag[1] > here - recent if tag[0] == half else tag[1] < recent):
                break
            own.add(nxt[0], (half, here))
            points.append(nxt)
            travelled += moved
            x = nxt
        halves.append(points)
    return halves[1][::-1] + [seed] + halves[0]


def piece_pins(surface, vertex_order, args):
    """The pins of one piece: (triangle, w1, w2) each, rows first, then the gaps."""
    sep = args.spacing
    lines = Grid(sep)
    pins = Grid(sep)
    out = []
    queue = []
    line_id = 0

    def start(x):
        nonlocal line_id
        if lines.near(x[0], args.seed * sep):
            return
        line = trace(surface, x, lines, args)
        length = sum(np.linalg.norm(line[i + 1][0] - line[i][0]) for i in range(len(line) - 1))
        if length < args.min_length:
            return
        for i, p in enumerate(line):
            lines.add(p[0], (line_id, i))
        # Pins every Along on the line, and seeds a Spacing to either side.
        walked, next_pin = 0.0, 0.5 * args.along * (hash01(line_id) + 0.5)
        for i in range(len(line)):
            if i > 0:
                walked += np.linalg.norm(line[i][0] - line[i - 1][0])
            if walked >= next_pin:
                p = line[i]
                if not pins.near(p[0], 0.7 * args.along):
                    pins.add(p[0], 0)
                    out.append((p[1], p[2], p[3]))
                next_pin += args.along
            if i % max(1, int(args.seed_every * sep / args.step)) == 0:
                f = flow(line[i][0], line[i][4])
                across = np.cross(line[i][4], f / max(np.linalg.norm(f), 1e-9))
                for s in (1.0, -1.0):
                    queue.append(surface.project(line[i][0] + s * sep * across))
        line_id += 1

    order = list(vertex_order)
    start(surface.project(surface.p[order[0]]))
    while True:
        while queue:
            start(queue.pop(0))
        # What no line reached: a new line from the first such vertex, else nothing left.
        found = False
        for v in order:
            x = surface.p[v]
            if not lines.near(x, args.seed * sep):
                before = line_id
                start(surface.project(x))
                if line_id != before:
                    found = True
                    break
        if not found:
            break
    # The gaps (whorl centres, where lines die or fan apart): single pins Fill x Spacing from every other,
    # tried at the shell's vertices, edge middles and triangle middles (finer than its edges), top down.
    t = surface.t
    tries = np.concatenate([surface.p, (surface.p[t[:, 0]] + surface.p[t[:, 1]]) / 2, (surface.p[t[:, 1]] + surface.p[t[:, 2]]) / 2,
                            (surface.p[t[:, 2]] + surface.p[t[:, 0]]) / 2, surface.p[t].mean(1)])
    for v in np.argsort(-tries[:, 1], kind="stable"):
        x = surface.project(tries[v])
        if not pins.near(x[0], args.fill * args.spacing):
            pins.add(x[0], 0)
            out.append((x[1], x[2], x[3]))
    return out


def write_glb(path, name, pos):
    pos = pos.astype("<f4")
    nor = np.tile(np.array([0.0, 1.0, 0.0], "<f4"), (len(pos), 1))
    idx = np.arange(len(pos), dtype="<u4")
    blobs = [pos.tobytes(), nor.tobytes(), idx.tobytes()]
    views, offset = [], 0
    for k, blob in enumerate(blobs):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob), "target": 34963 if k == 2 else 34962})
        offset += (len(blob) + 3) // 4 * 4
    binary = b"".join(blob + b"\0" * ((4 - len(blob) % 4) % 4) for blob in blobs)
    gltf = {
        "asset": {"version": "2.0", "generator": "tools/blender/pom-pom-mirror/suit_pins.py"},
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
    ap.add_argument("--shell", default="public/media/pom-pom-mirror/suit-pieces.glb")
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-pin-rows.glb")
    ap.add_argument("--spacing", type=float, default=0.012)
    ap.add_argument("--along", type=float, default=0.011)
    ap.add_argument("--step", type=float, default=0.004)
    ap.add_argument("--weak", type=float, default=0.06)
    ap.add_argument("--min-length", type=float, default=0.03)
    ap.add_argument("--max-length", type=float, default=1.5)
    ap.add_argument("--fill", type=float, default=0.75)
    ap.add_argument("--seed", type=float, default=0.9)
    ap.add_argument("--seed-every", type=float, default=0.5)
    ap.add_argument("--skip-hidden", action="store_true", help="no pin where the piece lies inside another at rest")
    ap.add_argument("--measure", default="", help="report the coverage of this rows file instead of writing one")
    args = ap.parse_args(argv)
    glb = Glb(args.shell)
    prim = glb.json["meshes"][0]["primitives"][0]
    positions = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    normals = glb.accessor(prim["attributes"]["NORMAL"]).astype(np.float64)
    uv = glb.accessor(prim["attributes"]["TEXCOORD_0"]).astype(np.float64)
    triangles = glb.accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
    starts = [0] + [i for i in range(1, len(uv)) if uv[i, 0] != uv[i - 1, 0]] + [len(uv)]
    measured = []
    if args.measure:
        rows = Glb(args.measure)
        measured = [tuple(p) for p in rows.accessor(rows.json["meshes"][0]["primitives"][0]["attributes"]["POSITION"]).astype(np.float64) if p[0] >= 0]
    seeds, report = [], []
    for a, b in zip(starts[:-1], starts[1:]):
        mine = np.flatnonzero((triangles[:, 0] >= a) & (triangles[:, 0] < b))
        surface = Surface(positions[a:b], normals[a:b], triangles[mine] - a)
        # Seed and sweep in a fixed order: the piece's vertices from its top down.
        order = np.argsort(-positions[a:b, 1], kind="stable")
        if args.measure:
            # The pins of an existing rows file on this piece, to measure its coverage.
            pins = [(int(t) - mine[0], w1, w2) for t, w1, w2 in measured if mine[0] <= t <= mine[-1]]
        else:
            pins = piece_pins(surface, order, args)
            if args.skip_hidden:
                # Not where this piece lies inside another at rest (the file's v + 0.25: a joint's
                # overlap, the thighs pressed together): a rod there would cross the other's.
                hidden = (uv[a:b, 1] - np.floor(uv[a:b, 1])) > 0.1
                pins = [(t, w1, w2) for t, w1, w2 in pins if hidden[surface.t[t]].sum() < 2]
        seeds += [(float(mine[t]), w1, w2) for t, w1, w2 in pins]
        # Coverage: the widest bare place on the piece, as the distance from a point of the shell (its
        # vertices and triangle middles) to the nearest pin, doubled, in pin spacings (Along).
        tri = surface.t
        at = np.array([surface.p[tri[t, 0]] * (1 - w1 - w2) + surface.p[tri[t, 1]] * w1 + surface.p[tri[t, 2]] * w2 for t, w1, w2 in pins])
        tree = KDTree(len(at))
        for i, q in enumerate(at):
            tree.insert(q, i)
        tree.balance()
        probes = np.concatenate([surface.p, surface.p[tri].mean(1)])
        gap = np.array([tree.find(q)[2] for q in probes]) * 2.0 / args.along
        report.append({"pins": len(pins), "gap_max": round(float(gap.max()), 2), "gap_p99": round(float(np.percentile(gap, 99)), 2)})
    if args.measure:
        print("COVERAGE " + json.dumps({"file": args.measure, "per_piece": report}))
        return
    while len(seeds) % 3:
        seeds.append((-1.0, 0.0, 0.0))
    write_glb(args.out, "pin_rows", np.array(seeds))
    print("PINS " + json.dumps({"file": args.out, "pins": len(seeds), "per_piece": report}))


if __name__ == "__main__":
    main()
