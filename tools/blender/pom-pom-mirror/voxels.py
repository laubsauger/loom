"""The cube mesh for the Box Voxels look of the pom-pom mirror (NEXT-LOOKS.md section 7).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/voxels.py -- \
       --out public/media/pom-pom-mirror

Writes voxels.glb with one object, `voxel`: a cube of edge 1 about its own origin (so a
Geometry's Size is the edge in metres), its edges and corners rounded with a radius of
BEVEL of the edge, 92 triangles and 48 vertices, smooth normals. The shape is a rounded box
(an inner box of half-size 0.5 - BEVEL grown by a sphere of radius BEVEL), so its normals are
exact: the six faces are flat to where the round starts and every edge turns through two
facets of 45 degrees. The faces take the key as three flat values (top, side, front) and the
rounds take a thin highlight along each edge.

At the default cell of 3.5 cm a cube is 3.3 cm across and about 13 px at 1080p in the stage
camera; BEVEL 0.08 puts about one pixel of round on each edge, enough to catch the light and
too little to soften the staircase silhouette.

Deterministic: no random numbers, the same bytes every run.
"""
import math
import os
import sys

import bpy

BEVEL = 0.08    # radius of the rounds, as a share of the edge
SEGMENTS = 2    # facets across each round


def rounded_box(half, radius, m):
    inner = half - radius
    verts, normals, faces = [], [], []
    index = {}
    corners = [(sx, sy, sz) for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
    # Each corner is an octant of the sphere, split m times: direction (i, j, k) / m on the
    # octant's face of the octahedron, normalised. (m, 0, 0) is the flat face's normal.
    for corner in corners:
        sx, sy, sz = corner
        for i in range(m + 1):
            for j in range(m + 1 - i):
                k = m - i - j
                d = (i * sx, j * sy, k * sz)
                n = math.sqrt(sum(c * c for c in d))
                d = tuple(c / n for c in d)
                index[(corner, i, j, k)] = len(verts)
                verts.append(tuple(inner * s + radius * c for s, c in zip(corner, d)))
                normals.append(d)

    def tri(a, b, c):
        pa, pb, pc = verts[a], verts[b], verts[c]
        u = [pb[t] - pa[t] for t in range(3)]
        v = [pc[t] - pa[t] for t in range(3)]
        cross = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
        out = [normals[a][t] + normals[b][t] + normals[c][t] for t in range(3)]
        if sum(cross[t] * out[t] for t in range(3)) < 0.0:
            b, c = c, b
        faces.append((a, b, c))

    def quad(a, b, c, d):
        tri(a, b, c)
        tri(a, c, d)

    # The corner patches.
    for corner in corners:
        at = lambda i, j: index[(corner, i, j, m - i - j)]
        for i in range(m):
            for j in range(m - i):
                tri(at(i, j), at(i + 1, j), at(i, j + 1))
                if i + j < m - 1:
                    tri(at(i + 1, j), at(i + 1, j + 1), at(i, j + 1))
    # The edge strips: the two corners at either end of an edge share the directions with no
    # component along it.
    for axis in range(3):
        for corner in corners:
            if corner[axis] != -1:
                continue
            other = tuple(1 if t == axis else corner[t] for t in range(3))
            rest = [t for t in range(3) if t != axis]

            def strip_vertex(c, s):
                key = [0, 0, 0]
                key[rest[0]] = s
                key[rest[1]] = m - s
                return index[(c, key[0], key[1], key[2])]

            for s in range(m):
                quad(strip_vertex(corner, s), strip_vertex(corner, s + 1), strip_vertex(other, s + 1), strip_vertex(other, s))
    # The six flat faces.
    for axis in range(3):
        for sign in (-1, 1):
            ring = []
            others = [t for t in range(3) if t != axis]
            for (a, b) in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                corner = [0, 0, 0]
                corner[axis] = sign
                corner[others[0]] = a
                corner[others[1]] = b
                key = [0, 0, 0]
                key[axis] = m
                ring.append(index[(tuple(corner), key[0], key[1], key[2])])
            quad(*ring)
    return verts, normals, faces


def add(name, shape):
    verts, normals, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    for polygon in mesh.polygons:
        polygon.use_smooth = True
    mesh.normals_split_custom_set_from_vertices([(x, -z, y) for (x, y, z) in normals])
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
    shapes = [add("voxel", rounded_box(0.5, BEVEL, SEGMENTS))]
    export(os.path.join(out, "voxels.glb"), shapes)


main()
