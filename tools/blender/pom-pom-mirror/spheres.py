"""Sphere meshes for the Spheres look of the pom-pom mirror (NEXT-LOOKS.md section 6).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/spheres.py -- \
       --out public/media/pom-pom-mirror

Writes spheres.glb with two objects, both unit spheres about their own origin (radius 1, so a
Geometry's Size is the radius in metres):

    sphere        320 triangles, 162 vertices, smooth normals: the shape the camera sees. An
                  icosahedron split three times. The largest sphere of the look spans about
                  50 px at 1080p, where the silhouette of this mesh is off the true circle by
                  under half a pixel.
    sphere_shadow 80 triangles, 42 vertices: the lighter mesh that casts in its place (a
                  Geometry's Shadow Mesh, T1689b). Its vertices are vertices of `sphere`, so it
                  lies wholly inside it, as a shadow mesh must.

Deterministic: no random numbers, the same bytes every run.
"""
import math
import os
import sys

import bpy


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


def add(name, shape):
    verts, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    # Smooth normals of a unit sphere are its positions: set them exactly.
    mesh.normals_split_custom_set_from_vertices([v.co.normalized() for v in mesh.vertices])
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
    print(f"wrote {path}: " + ", ".join(f"{o.name} {len(o.data.polygons)} triangles {len(o.data.vertices)} vertices" for o in objects))


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out = argv[argv.index("--out") + 1] if "--out" in argv else "public/media/pom-pom-mirror"
    os.makedirs(out, exist_ok=True)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)
    shapes = [add("sphere", icosphere(2)), add("sphere_shadow", icosphere(1))]
    export(os.path.join(out, "spheres.glb"), shapes)


main()
