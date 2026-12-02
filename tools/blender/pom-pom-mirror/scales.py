"""Paillette meshes for the Scales look of the pom-pom mirror (T1893b, second pass).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/scales.py -- \
       --out public/media/pom-pom-mirror

Writes scale-paillettes.glb: paillette_torso (torso, neck and head) and paillette_limb (arms,
legs, hands, feet: bowed a little across its width for the round of a limb). Deterministic:
no random numbers, the same bytes every run. Leaves and the first scales are attachments.py's;
this file does not touch them.

The owner's brief (2026-12-01): paillettes, not armour. Each piece is a thin, flat, rounded
plate HUNG FROM ONE POINT near its top edge, free to swing and flip about it; its face is a
mirror-bright lacquer or metal, so as the pieces swing they catch the lights one by one, and
its back is a different finish, so a flipped piece reads. The face is flat with a faint dome
(a flat mirror flashes all at once; the dome lets the flash last a few frames instead of one),
and the face and the back do not share normals with the rim, so they stay flat mirrors to the
edge.

The frame every shape is authored in, as the GLB holds it (+Y up) and as a Geometry in
Instances mode with Shape: Mesh and a Mesh File In with Frame: Object draws it:

    origin  the hanging point, on the back face, 0.08 of the length below the top edge
    +Z      the length, down from the top edge to the free end; every shape is 1 long from the
            hanging point to the free end, so Size is that length in metres
    +X      the width
    +Y      the face, away from the body; -Y is the back, which lies on the row below

The kernel holds the same numbers (Half Width, Thick, Cup / Cup Limb; Arc 0).
"""
import math
import os
import sys

import bpy

HALF = 0.36     # half the widest width, as a share of the length (an oval, 1.35 : 1 overall)
TOP = 0.08      # how far the plate reaches above its hanging point
THICK = 0.014   # thickness, as a share of the length (0.8 mm on a 6 cm paillette)
DOME = 0.012    # how far the middle of the face rises above its edge
N = 24          # points round the outline


def outline(cup):
    """The rim as (x, z) round the oval, from the top clockwise; and the drop of the plate
    across its width for a limb."""
    centre = (1.0 - TOP) / 2.0          # the oval's middle, measured from the hanging point
    half_len = (1.0 + TOP) / 2.0
    pts = []
    for k in range(N):
        a = 2.0 * math.pi * k / N
        pts.append((HALF * math.sin(a), centre - half_len * math.cos(a)))
    return pts, centre, half_len


def plate(cup):
    pts, centre, half_len = outline(cup)
    drop = lambda x: -cup * x * x / HALF
    verts, faces = [], []

    def ring(y_of):
        start = len(verts)
        for (x, z) in pts:
            verts.append((x, y_of(x, z), z))
        return start

    def dome(x, z):
        r = min(1.0, (x / HALF) ** 2 + ((z - centre) / half_len) ** 2)
        return DOME * (1.0 - r)

    # The face (its own vertices: flat to the edge), the back, and the rim between them.
    face = ring(lambda x, z: drop(x) + THICK + dome(x, z))
    face_c = len(verts)
    verts.append((0.0, THICK + DOME, centre))
    back = ring(lambda x, z: drop(x))
    back_c = len(verts)
    verts.append((0.0, 0.0, centre))
    rim_top = ring(lambda x, z: drop(x) + THICK)
    rim_bot = ring(lambda x, z: drop(x))
    for k in range(N):
        j = (k + 1) % N
        faces.append((face_c, face + j, face + k))
        faces.append((back_c, back + k, back + j))
        faces.append((rim_top + k, rim_top + j, rim_bot + j))
        faces.append((rim_top + k, rim_bot + j, rim_bot + k))
    return verts, faces


def add(name, shape):
    verts, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    # The faces are wound outward as written (the face toward +Y, the back toward -Y, the rim
    # out): the face, back and rim are separate sheets, which a recalculation cannot orient.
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
    # A limb's paillette bows across its width a little (the round of an arm under a 4 cm
    # plate drops about 2 mm at its edges); the torso's is flat.
    shapes = [
        add("paillette_torso", plate(0.0)),
        add("paillette_limb", plate(0.06)),
    ]
    export(os.path.join(out, "scale-paillettes.glb"), shapes)


main()
