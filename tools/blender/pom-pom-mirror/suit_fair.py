"""The Inflated Suit's outer shell faired round the knees (projects/pom-pom-mirror, 2026-12-03).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_fair.py -- \
       --shell public/media/pom-pom-mirror/suit-inflated.glb --out public/media/pom-pom-mirror/suit-inflated-knees.glb

suit-inflated.glb is an OFFSET of the rest skin, and an offset of a hollow narrower than the offset is the
envelope of its two sides: behind each knee the thigh's and the calf's bulges met in a crease (the faces
there turned 20 degrees from one to the next), which a bent knee only deepened and the rods' tips
crowded into (the thin band behind the knees). Here the shell round each knee is faired at a wide scale
(suit.py's `fair`: Taubin steps over a Gaussian of Radius, which keeps the volume), weighted by how near
each vertex lies to the knee joint along the leg (a Gaussian over --reach), so the thigh runs into the calf as one
smooth pear-shaped volume and nothing away from the knees moves. Every vertex keeps its index, its
TEXCOORD_0 (the binding's own-limb mask) and the triangles, so the shell binds as before; NORMAL is
recomputed. Deterministic.
"""
import argparse
import json
import os
import struct
import sys

import numpy as np
from mathutils.kdtree import KDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

# The legs in the groom frame (kernel_suit_bind's CANON): hip, knee, ankle, left then right.
LEGS = [np.array([(0.1428, 0.9468, -0.0183), (0.1624, 0.5064, 0.0299), (0.2016, 0.0751, 0.0169)]),
        np.array([(-0.1428, 0.9468, -0.0183), (-0.1624, 0.5064, 0.0299), (-0.2016, 0.0751, 0.0169)])]


def knee_weight(positions, reach):
    """How much each vertex belongs to a knee: a Gaussian over Reach of its distance ALONG the leg from
    the knee joint (the shell stands 15 to 20 cm off the joint, so a distance in space would miss its
    back), for vertices round that leg only."""
    weight = np.zeros(len(positions))
    for hip, knee, ankle in LEGS:
        axis = (ankle - knee) / np.linalg.norm(ankle - knee) - (hip - knee) / np.linalg.norm(hip - knee)
        axis /= np.linalg.norm(axis)
        v = positions - knee
        s = v @ axis
        r = np.linalg.norm(v - np.outer(s, axis), axis=1)
        mine = (np.sign(positions[:, 0]) == np.sign(knee[0])) & (r < 0.4)
        weight = np.maximum(weight, np.where(mine, np.exp(-(s / reach) ** 2), 0.0))
    return weight


def fair(positions, weight, radius, iterations, lam=0.5, mu=-0.53):
    """suit.py's fair: Taubin's lambda/mu steps over a Gaussian average within Radius, per vertex weight."""
    moving = np.flatnonzero(weight > 1e-3)
    p = positions.copy()
    for _ in range(iterations):
        for step in (lam, mu):
            tree = KDTree(len(p))
            for i, q in enumerate(p):
                tree.insert(q, i)
            tree.balance()
            target = p.copy()
            for i in moving:
                found = tree.find_range(p[i], radius)
                idx = np.array([f[1] for f in found])
                d = np.array([f[2] for f in found])
                w = np.exp(-(d / (0.5 * radius)) ** 2)
                target[i] = (p[idx] * w[:, None]).sum(0) / w.sum()
            p = p + step * weight[:, None] * (target - p)
    return p


def vertex_normals(p, t):
    n = np.zeros_like(p)
    face = np.cross(p[t[:, 1]] - p[t[:, 0]], p[t[:, 2]] - p[t[:, 0]])
    for k in range(3):
        np.add.at(n, t[:, k], face)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--shell", default="public/media/pom-pom-mirror/suit-inflated.glb")
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-inflated-knees.glb")
    ap.add_argument("--radius", type=float, default=0.09, help="the fairing kernel's radius, metres")
    ap.add_argument("--iterations", type=int, default=40)
    ap.add_argument("--reach", type=float, default=0.12, help="how far along the leg from a knee joint the fairing reaches (a Gaussian), metres")
    args = ap.parse_args(argv)
    glb = Glb(args.shell)
    prim = glb.json["meshes"][0]["primitives"][0]
    positions = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    triangles = glb.accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
    weight = knee_weight(positions, args.reach)
    faired = fair(positions, weight, args.radius, args.iterations)
    normals = vertex_normals(faired, triangles)
    moved = np.linalg.norm(faired - positions, axis=1)
    # The same file with POSITION and NORMAL replaced in place (same accessors, same byte ranges).
    data = bytearray(open(args.shell, "rb").read())
    length = struct.unpack_from("<I", data, 12)[0]
    gltf = json.loads(data[20:20 + length])
    binary_start = 20 + length + 8
    for name, values in (("POSITION", faired), ("NORMAL", normals)):
        accessor = gltf["accessors"][prim["attributes"][name]]
        view = gltf["bufferViews"][accessor["bufferView"]]
        if view.get("byteStride", 12) != 12:
            raise SystemExit(f"suit_fair.py: {name} is interleaved; this writer replaces packed float3 only")
        start = binary_start + view.get("byteOffset", 0) + accessor.get("byteOffset", 0)
        packed = values.astype("<f4").tobytes()
        data[start:start + len(packed)] = packed
        if name == "POSITION":
            accessor["min"] = [float(x) for x in values.min(0)]
            accessor["max"] = [float(x) for x in values.max(0)]
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * ((4 - len(text) % 4) % 4)
    if len(text) != length:
        out = bytearray(struct.pack("<4sII", b"glTF", 2, 0))
        out += struct.pack("<I4s", len(text), b"JSON") + text + data[20 + length:]
        struct.pack_into("<I", out, 8, len(out))
        data = out
    else:
        data[20:20 + length] = text
    open(args.out, "wb").write(bytes(data))
    print("FAIR " + json.dumps({"file": args.out, "vertices": len(positions), "moved_max_mm": round(1000 * float(moved.max()), 1),
                                "moved_over_5mm": int((moved > 0.005).sum())}))


if __name__ == "__main__":
    main()
