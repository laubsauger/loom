"""The sequin plate for the Flip Sequins look of the pom-pom mirror (NEXT-LOOKS.md, third sprint).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/sequins.py -- \
       --out public/media/pom-pom-mirror

Writes sequins.glb: sequin_plate, one small square plate of two sheets, the mirror FACE and the dark
BACK, sewn along its top edge. Deterministic: no random numbers, the same bytes every run. A sequin is
5-8 mm across, two or three pixels on the stage camera, so the plate is the least that reads: two
triangles a side and no rim (its edge is a tenth of a pixel thick). Its width and length come from the
kernel (Size per axis), its tilt and its crumple from the kernel's angles, so every sequin is this one
plate.

The frame, as the GLB holds it (+Y up) and as a Geometry in Instances mode with Shape: Mesh and a Mesh
File In with Frame: Object draws it:

    origin  the hinge, on the back sheet, TOP below the top edge
    +Z      the length, from the top edge to the free end; 1 long from the hinge, so Size's z is the
            length in metres
    +X      the width, -0.5 to 0.5, so Size's x is the width in metres
    +Y      the face (the mirror), away from the body; -Y is the back
"""
import os
import sys

import bpy

TOP = 0.06     # how far the plate reaches above its hinge (the thread)
THICK = 0.03   # thickness, as a share of the length (0.2 mm on a 7 mm sequin)


def plate():
    corners = [(-0.5, -TOP), (0.5, -TOP), (0.5, 1.0), (-0.5, 1.0)]
    verts = [(x, THICK, z) for (x, z) in corners] + [(x, 0.0, z) for (x, z) in corners]
    # The face looks along +Y, the back along -Y.
    faces = [(0, 3, 2), (0, 2, 1), (4, 5, 6), (4, 6, 7)]
    return verts, faces


def add(name, shape):
    verts, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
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
    print(f"wrote {path}: {len(objects)} objects, {triangles} triangles")


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out = argv[argv.index("--out") + 1] if "--out" in argv else "public/media/pom-pom-mirror"
    os.makedirs(out, exist_ok=True)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)
    export(os.path.join(out, "sequins.glb"), [add("sequin_plate", plate())])


main()
