"""Leaf and scale meshes for the attached-object looks of the pom-pom mirror (T1893b).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/attachments.py -- \
       --out public/media/pom-pom-mirror

Writes leaf.glb (objects leaf_a, leaf_b, leaf_c) and scale.glb (scale_a, scale_b). Deterministic:
no random numbers, the same bytes every run.

The frame every shape is authored in, as the GLB holds it (+Y up) and as a Geometry in
Instances mode with Shape: Mesh and a Mesh File In with Frame: Object draws it:

    origin  the hinge: the stem end of a leaf, the root edge of a scale
    +Z      the length, base to tip; every shape is 1 long, so Size is its length in metres
    +X      the width
    +Y      the upper face

Real edges: the silhouette is the mesh's own outline, there is no alpha cut-out.
"""
import math
import os
import sys

import bpy


def lerp(a, b, t):
    return a + (b - a) * t


def smooth(a, b, t):
    t = min(max((t - a) / (b - a), 0.0), 1.0)
    return t * t * (3.0 - 2.0 * t)


def leaf(left, right, peak, fold, curl, sweep, twist, wave, phase):
    """A leaf: a short stem, then a blade. left and right are the half-widths of the two
    sides (they differ, so no leaf is symmetric), peak is where along the blade it is widest,
    fold is how far the two halves rise from the midrib (the vein crease), curl bends the tip
    down, sweep bends it sideways, twist turns the blade about its length, wave is the
    unevenness of the edge."""
    rows, stem = 11, 0.1
    verts, faces = [], []
    for r in range(rows):
        t = r / (rows - 1)
        s = max(0.0, (t - stem) / (1.0 - stem))
        # The outline: widest at `peak`, a drawn-out tip, a rounded shoulder at the stem.
        if s <= peak:
            shape = math.sin(0.5 * math.pi * (s / peak)) ** 0.8
        else:
            shape = math.cos(0.5 * math.pi * ((s - peak) / (1.0 - peak))) ** 1.25
        half = [0.0, 0.0]
        for side, width in enumerate((left, right)):
            uneven = 1.0 + wave * math.sin(s * 17.0 + phase + side * 2.1) * smooth(0.05, 0.3, s) * smooth(1.0, 0.8, s)
            half[side] = max(0.011 * (1.0 - 0.6 * s), width * shape * uneven) if s > 0.0 else 0.011
        if r == rows - 1:
            half = [0.004, 0.004]
        crease = fold * smooth(0.0, 0.25, s)
        angle = twist * s
        for c in range(5):
            u = (c - 2) / 2.0  # -1 .. 1 across, 0 on the midrib
            x = u * (half[0] if u < 0.0 else half[1])
            y = crease * abs(x) - curl * s * s + 0.012 * math.sin(s * 9.0 + phase) * abs(u) * s
            # Twist about the midrib, then sweep the midrib sideways.
            xr = x * math.cos(angle) - y * math.sin(angle)
            yr = x * math.sin(angle) + y * math.cos(angle)
            verts.append((xr + sweep * s * s, yr, t))
    for r in range(rows - 1):
        for c in range(4):
            a, b = r * 5 + c, r * 5 + c + 1
            d, e = a + 5, b + 5
            # Counter-clockwise seen from +Y (X to the right, Z away).
            faces.append((a, d, e))
            faces.append((a, e, b))
    return verts, faces


def scale(width, taper, dome, lip, point):
    """A scale or petal: short, rounded, a little domed, its root edge narrow so the row
    above covers it. point > 0 draws the free end to a tip (a petal)."""
    rows = 7
    verts, faces = [], []
    for r in range(rows):
        t = r / (rows - 1)
        # Half-width: a narrow root, full by the middle, then round (or pointed) to the end.
        root = lerp(taper, 1.0, smooth(0.0, 0.5, t))
        end = math.sqrt(max(0.0, 1.0 - max(0.0, (t - 0.55) / 0.45) ** (2.0 - point)))
        half = max(0.012, width * root * end)
        for c in range(5):
            u = (c - 2) / 2.0
            x = u * half
            # Domed across and along, and the free end dips so it lies on the row below.
            y = dome * (1.0 - u * u) * math.sin(math.pi * min(t * 1.15, 1.0)) - lip * t * t
            verts.append((x, y, t))
    for r in range(rows - 1):
        for c in range(4):
            a, b = r * 5 + c, r * 5 + c + 1
            d, e = a + 5, b + 5
            faces.append((a, d, e))
            faces.append((a, e, b))
    return verts, faces


def add(name, shape):
    verts, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def export(path, objects):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_yup=True,
        export_apply=False, export_texcoords=False, export_normals=True, export_tangents=False,
        export_materials="NONE", export_morph=False, export_cameras=False, export_lights=False,
        export_extras=False, export_animations=False, export_skins=False,
    )
    triangles = sum(len(o.data.polygons) for o in objects)
    print(f"wrote {path}: {len(objects)} objects, {triangles} triangles "
          f"({', '.join(f'{o.name} {len(o.data.polygons)}' for o in objects)})")


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out = argv[argv.index("--out") + 1] if "--out" in argv else "public/media/pom-pom-mirror"
    os.makedirs(out, exist_ok=True)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)
    leaves = [
        # an ovate leaf, a narrow one, a broad lopsided one
        add("leaf_a", leaf(0.21, 0.18, 0.38, 0.32, 0.16, 0.03, 0.25, 0.07, 0.4)),
        add("leaf_b", leaf(0.11, 0.13, 0.45, 0.4, 0.22, -0.05, -0.35, 0.05, 2.0)),
        add("leaf_c", leaf(0.2, 0.27, 0.32, 0.26, 0.1, 0.06, 0.15, 0.11, 4.1)),
    ]
    export(os.path.join(out, "leaf.glb"), leaves)
    scales = [
        add("scale_a", scale(0.42, 0.45, 0.1, 0.1, 0.0)),
        add("scale_b", scale(0.36, 0.35, 0.08, 0.14, 0.7)),
    ]
    export(os.path.join(out, "scale.glb"), scales)


main()
