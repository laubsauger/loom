"""The glass spheres of the Spheres look's Glass paint (pom-pom mirror, NEXT-LOOKS.md section 6).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/spheres_glass.py -- \
       --out public/media/pom-pom-mirror

Writes spheres-glass.glb: ONE object, `glass`, holding COUNT unit spheres at the origin, one after
another in vertex order (sphere k is vertices k * 642 to k * 642 + 641), each an icosahedron split
three times (1,280 triangles, 642 vertices) with smooth normals equal to its positions. A Point Kernel
(kernel_spheres_glass) moves sphere k onto the k-th glass sphere of kernel_spheres (position = centre +
normal x radius) and a Geometry draws them as one Surface under Material · Glass: glass refracts a
Surface, not mesh instances (scene.ts says the mesh-instance glass "is not built yet"). Three splits:
the refraction follows the smooth normals, so a coarser sphere showed its facets in what it bends.

Deterministic: no random numbers, the same bytes every run.
"""
import math
import os
import sys

import bpy

COUNT = 12
SPLITS = 3


def icosphere(splits):
    t = (1.0 + math.sqrt(5.0)) / 2.0
    verts = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0), (0, -1, t), (0, 1, t),
             (0, -1, -t), (0, 1, -t), (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
    faces = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4),
             (11, 10, 2), (10, 7, 6), (7, 1, 8), (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8),
             (3, 8, 9), (4, 9, 5), (2, 4, 11), (6, 2, 10), (8, 6, 7), (9, 8, 1)]

    def unit(v):
        n = math.sqrt(sum(c * c for c in v))
        return tuple(c / n for c in v)

    verts = [unit(v) for v in verts]
    for _ in range(splits):
        middle = {}

        def mid(a, b):
            key = (min(a, b), max(a, b))
            if key not in middle:
                va, vb = verts[a], verts[b]
                verts.append(unit(((va[0] + vb[0]) / 2, (va[1] + vb[1]) / 2, (va[2] + vb[2]) / 2)))
                middle[key] = len(verts) - 1
            return middle[key]

        split = []
        for (a, b, c) in faces:
            ab, bc, ca = mid(a, b), mid(b, c), mid(c, a)
            split += [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]
        faces = split
    return verts, faces


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out = argv[argv.index("--out") + 1] if "--out" in argv else "public/media/pom-pom-mirror"
    os.makedirs(out, exist_ok=True)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)
    one_verts, one_faces = icosphere(SPLITS)
    verts, faces = [], []
    for k in range(COUNT):
        base = len(verts)
        verts += one_verts
        faces += [(a + base, b + base, c + base) for (a, b, c) in one_faces]
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new("glass")
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    mesh.normals_split_custom_set_from_vertices([v.co.normalized() for v in mesh.vertices])
    obj = bpy.data.objects.new("glass", mesh)
    bpy.context.scene.collection.objects.link(obj)
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    path = os.path.join(out, "spheres-glass.glb")
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_yup=True,
        export_apply=False, export_texcoords=False, export_normals=True, export_tangents=False,
        export_materials="NONE", export_morph=False, export_cameras=False, export_lights=False,
        export_extras=False, export_animations=False, export_skins=False,
    )
    print(f"wrote {path}: glass {len(mesh.polygons)} triangles {len(mesh.vertices)} vertices")


main()
