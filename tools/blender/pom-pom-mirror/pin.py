"""One pin of the Inflated Suit (projects/pom-pom-mirror, kernel_suit_pins): a short round-capped
cylinder drawn once per pin as a mesh instance (geometry_suit_pins, Shape: Mesh).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/pin.py -- \
       --out public/media/pom-pom-mirror/suit-pin.glb

In units of its DIAMETER (the instance's Size is the pin's diameter in metres): radius 0.5, its axis
+Y, its root at y = 0 where it leaves the shell, its rounded tip at y = --height (2.2: a pin about
twice as long as it is wide, the reference's). The cylinder carries on 0.6 below the root, so a pin on
a curved shell or leaning shows no gap at its foot; it has no bottom (always inside the shell). Smooth
normals. --sides round, --rings in the cap: 10 and 3 make 70 triangles.
"""
import argparse
import json
import math
import struct
import sys

import numpy as np


def build(sides, rings, height):
    positions, normals = [], []
    radius = 0.5
    centre = height - radius

    def ring(y, r, ny, nr):
        for k in range(sides):
            a = 2.0 * math.pi * k / sides
            positions.append((r * math.cos(a), y, r * math.sin(a)))
            normals.append((nr * math.cos(a), ny, nr * math.sin(a)))

    ring(-0.6, radius, 0.0, 1.0)
    ring(centre, radius, 0.0, 1.0)
    for i in range(1, rings):
        t = 0.5 * math.pi * i / rings
        ring(centre + radius * math.sin(t), radius * math.cos(t), math.sin(t), math.cos(t))
    tip = len(positions)
    positions.append((0.0, height, 0.0))
    normals.append((0.0, 1.0, 0.0))
    triangles = []
    for r in range(rings):
        for k in range(sides):
            a, b = r * sides + k, r * sides + (k + 1) % sides
            c, d = a + sides, b + sides
            # Outward, counter-clockwise seen from outside.
            triangles += [(a, c, b), (b, c, d)]
    last = rings * sides
    for k in range(sides):
        triangles.append((last + k, tip, last + (k + 1) % sides))
    return np.array(positions, "<f4"), np.array(normals, "<f4"), np.array(triangles, "<u4")


def build_rod(sides):
    """A ROD: a cylinder of diameter 1 from its root at y = 0 to a flat top at y = 1, open at the root
    (an instance scales it per axis: its diameter across, its length along), smooth sides, the top a
    fan whose own normal is the axis (the material rounds it into a dome)."""
    positions, normals = [], []
    for y in (0.0, 1.0):
        for k in range(sides):
            a = 2.0 * math.pi * k / sides
            positions.append((0.5 * math.cos(a), y, 0.5 * math.sin(a)))
            normals.append((math.cos(a), 0.0, math.sin(a)))
    top = len(positions)
    for k in range(sides):
        a = 2.0 * math.pi * k / sides
        positions.append((0.5 * math.cos(a), 1.0, 0.5 * math.sin(a)))
        normals.append((0.0, 1.0, 0.0))
    centre = len(positions)
    positions.append((0.0, 1.0, 0.0))
    normals.append((0.0, 1.0, 0.0))
    triangles = []
    for k in range(sides):
        a, b = k, (k + 1) % sides
        triangles += [(a, a + sides, b), (b, a + sides, b + sides)]
        triangles.append((top + k, centre, top + (k + 1) % sides))
    return np.array(positions, "<f4"), np.array(normals, "<f4"), np.array(triangles, "<u4")


def write_glb(path, name, pos, nor, tri):
    uv = np.zeros((len(pos), 2), "<f4")
    idx = tri.reshape(-1)
    blobs = [pos.tobytes(), nor.tobytes(), uv.tobytes(), idx.tobytes()]
    views, offset = [], 0
    for k, blob in enumerate(blobs):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob), "target": 34963 if k == 3 else 34962})
        offset += (len(blob) + 3) // 4 * 4
    binary = b"".join(blob + b"\0" * ((4 - len(blob) % 4) % 4) for blob in blobs)
    gltf = {
        "asset": {"version": "2.0", "generator": "tools/blender/pom-pom-mirror/pin.py"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"name": name, "mesh": 0}],
        "meshes": [{"name": name, "primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2}, "indices": 3, "mode": 4}]}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3",
             "min": [float(x) for x in pos.min(0)], "max": [float(x) for x in pos.max(0)]},
            {"bufferView": 1, "componentType": 5126, "count": len(pos), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": len(pos), "type": "VEC2"},
            {"bufferView": 3, "componentType": 5125, "count": int(idx.size), "type": "SCALAR"},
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
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-pin.glb")
    ap.add_argument("--sides", type=int, default=10)
    ap.add_argument("--rings", type=int, default=3)
    ap.add_argument("--height", type=float, default=2.2)
    ap.add_argument("--rod", action="store_true", help="a flat-topped unit rod (object rod) instead of the capped pin")
    args = ap.parse_args(argv)
    pos, nor, tri = build_rod(args.sides) if args.rod else build(args.sides, args.rings, args.height)
    write_glb(args.out, "rod" if args.rod else "pin", pos, nor, tri)
    print("PIN " + json.dumps({"file": args.out, "vertices": len(pos), "triangles": len(tri), "height": args.height}))


main()
