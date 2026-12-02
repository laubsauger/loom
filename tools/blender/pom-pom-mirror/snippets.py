"""Paper snippet cards for the Paper Snippets look of the pom-pom mirror (NEXT-LOOKS.md, third sprint).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/snippets.py -- \
       --out public/media/pom-pom-mirror

Writes snippets.glb: snippet_straight (a rectangle with its corners just trimmed) and snippet_cut (the
same card with a jagged, slanted free end, as scissors leave it). Deterministic: no random numbers,
the same bytes every run. Each card is a thin sheet of paper with a slight bend along its length,
stuck along its top edge and free to swing about it; the kernel (kernel_snippets) holds the same
numbers (Half Width, Thick, Arc; Cup 0).

The frame every shape is authored in, as the GLB holds it (+Y up) and as a Geometry in Instances mode
with Shape: Mesh and a Mesh File In with Frame: Object draws it:

    origin  the hinge, on the back face, TOP below the top edge
    +Z      the length, down from the top edge to the free end; every card is 1 long from the hinge to
            the middle of its free end, so Size is that length in metres (Size's x scales the width)
    +X      the width
    +Y      the face, away from the body; -Y is the back, which lies on the row below

The bend: the middle line falls ARC / 2 * z^2 toward -Y (the body) along its length, as the kernel's
contact assumes. The face and the back do not share vertices with the rim, so each stays a smooth sheet.
"""
import os
import sys

import bpy

HALF = 0.25     # half the width, as a share of the length (a 2 : 1 card)
TOP = 0.04      # how far the card reaches above its hinge
THICK = 0.008   # thickness, as a share of the length (a quarter of a millimetre on a 3 cm card)
ARC = 0.2       # bend along the length, radians from the top to the free end


def card(stations, ends, segments):
    """A sheet over `stations` across the width (x as a share of HALF), each column running from the top
    edge to its own end (`ends`, z of the free end at that station), in `segments` steps."""
    cols = len(stations)
    grid = [[(stations[c] * HALF, -TOP + (ends[c] + TOP) * r / segments) for c in range(cols)] for r in range(segments + 1)]
    bend = lambda z: -0.5 * ARC * max(z, 0.0) ** 2
    verts, faces = [], []

    def sheet(lift, outward):
        start = len(verts)
        for row in grid:
            for (x, z) in row:
                verts.append((x, bend(z) + lift, z))
        for r in range(segments):
            for c in range(cols - 1):
                a = start + r * cols + c
                b, d, e = a + 1, a + cols, a + cols + 1
                # Wound so the face looks along +Y and the back along -Y.
                if outward:
                    faces.append((a, d, e))
                    faces.append((a, e, b))
                else:
                    faces.append((a, e, d))
                    faces.append((a, b, e))
        return start

    sheet(THICK, True)
    sheet(0.0, False)
    # The rim: round the outline, top edge, one side, the free end, the other side.
    ring = [grid[0][c] for c in range(cols)]
    ring += [grid[r][cols - 1] for r in range(1, segments + 1)]
    ring += [grid[segments][c] for c in range(cols - 2, -1, -1)]
    ring += [grid[r][0] for r in range(segments - 1, 0, -1)]
    top = len(verts)
    for (x, z) in ring:
        verts.append((x, bend(z) + THICK, z))
    bottom = len(verts)
    for (x, z) in ring:
        verts.append((x, bend(z), z))
    n = len(ring)
    for k in range(n):
        j = (k + 1) % n
        faces.append((top + k, bottom + k, bottom + j))
        faces.append((top + k, bottom + j, top + j))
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
    shapes = [
        # A straight end: one column across, the corners trimmed by a station just inside each edge.
        add("snippet_straight", card([-1.0, -0.82, 0.82, 1.0], [0.95, 1.0, 1.0, 0.96], 3)),
        # A jagged, slanted end: two teeth, the cut falling from one side to the other.
        add("snippet_cut", card([-1.0, -0.5, 0.0, 0.5, 1.0], [1.04, 0.9, 1.0, 0.86, 0.93], 3)),
    ]
    export(os.path.join(out, "snippets.glb"), shapes)


main()
