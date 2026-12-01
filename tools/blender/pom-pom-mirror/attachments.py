"""Leaf and scale meshes for the attached-object looks of the pom-pom mirror (T1893b).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/attachments.py -- \
       --out public/media/pom-pom-mirror

Writes leaf.glb (objects leaf_a, leaf_b, leaf_c, 180 triangles each) and scale.glb (scale_a for the
torso and head, scale_b hollowed deeper for a limb, 160 each). Deterministic:
no random numbers, the same bytes every run.

The frame every shape is authored in, as the GLB holds it (+Y up) and as a Geometry in
Instances mode with Shape: Mesh and a Mesh File In with Frame: Object draws it:

    origin  the hinge: the stem end of a leaf, the root edge of a scale
    +Z      the length, base to tip; every shape is 1 long, so Size is its length in metres
    +X      the width
    +Y      the upper face

Every piece is a closed solid with thickness: an upper face, an under face and a rounded rim,
smooth-shaded. Real edges: the silhouette is the mesh's own outline, there is no alpha cut-out.
"""
import math
import os
import sys

import bmesh
import bpy


def lerp(a, b, t):
    return a + (b - a) * t


def smooth(a, b, t):
    t = min(max((t - a) / (b - a), 0.0), 1.0)
    return t * t * (3.0 - 2.0 * t)


RING = 10  # points round one cross-section of a solid piece


def solid(rings, tip):
    """Skin a row of closed cross-sections (RING points each, the same order in every ring)
    into one closed solid: quads between rings, a fan at the root and a fan to the tip."""
    verts, faces = [], []
    for ring in rings:
        verts.extend(ring)
    for r in range(len(rings) - 1):
        for k in range(RING):
            a, b = r * RING + k, r * RING + (k + 1) % RING
            faces.append((a, a + RING, b + RING))
            faces.append((a, b + RING, b))
    root = len(verts)
    verts.append(tuple(sum(p[i] for p in rings[0]) / RING for i in range(3)))
    end = len(verts)
    verts.append(tip)
    last = (len(rings) - 1) * RING
    for k in range(RING):
        faces.append((root, k, (k + 1) % RING))
        faces.append((end, last + (k + 1) % RING, last + k))
    return verts, faces


def section(left, right, crease, thick, rim, groove):
    """One cross-section of a thin solid, in (x, y): the upper face from the left edge over
    the midrib to the right edge, a rounded rim at each edge, and the under face back, thickest
    under the midrib (the ridge of the vein). The edge is a rim point set outward and half way
    down, so the smooth normals turn right round it and it catches light like a rolled edge."""
    def top(x):
        return crease * abs(x)
    under = lambda x, share: top(x) - thick * share
    return [
        (-left - rim, top(-left) - rim),            # rim, left
        (-left, top(-left)),                        # upper face
        (-left * 0.5, top(-left * 0.5)),
        (0.0, -groove),                             # the midrib: a groove above
        (right * 0.5, top(right * 0.5)),
        (right, top(right)),
        (right + rim, top(right) - rim),            # rim, right
        (right * 0.5, under(right * 0.5, 0.55)),    # under face
        (0.0, -groove - thick),                     # ... and a ridge below
        (-left * 0.5, under(-left * 0.5, 0.55)),
    ]


def leaf(left, right, peak, crease, curl, sweep, twist, wave, phase):
    """A leaf as a thin solid: a short round stem at the hinge, then a blade about 0.025 of
    its length thick at the midrib (2.5 to 3 mm on a 10 to 12 cm leaf) thinning to a rounded
    rim. left and right are the half-widths of the two sides (they differ, so no leaf is
    symmetric), peak is where along the blade it is widest, crease is how far the halves rise
    from the midrib, curl bends the tip down, sweep bends it sideways, twist turns the blade
    about its length, wave is the unevenness of the edge. Kept nearly flat along its length,
    so leaves laid like shingles nest instead of crossing."""
    stem = 0.08
    rings = []
    for t in (0.0, stem, 0.16, 0.3, 0.46, 0.62, 0.78, 0.9, 0.975):
        s = max(0.0, (t - stem) / (1.0 - stem))
        if s <= peak:
            shape = math.sin(0.5 * math.pi * (s / peak)) ** 0.8
        else:
            shape = math.cos(0.5 * math.pi * ((s - peak) / (1.0 - peak))) ** 1.25
        half = []
        for side, width in enumerate((left, right)):
            uneven = 1.0 + wave * math.sin(s * 17.0 + phase + side * 2.1) * smooth(0.05, 0.3, s) * smooth(1.0, 0.8, s)
            half.append(max(0.009, width * shape * uneven))
        blade = smooth(0.0, 0.12, s)
        thick = lerp(0.018, 0.025, blade) * lerp(1.0, 0.45, smooth(0.5, 1.0, s))
        rim = lerp(0.004, 0.007, blade) * lerp(1.0, 0.6, smooth(0.6, 1.0, s))
        angle = twist * s
        ring = []
        for (x, y) in section(half[0], half[1], crease * blade, thick, rim, 0.004 * blade):
            y = y - curl * s * s + (thick * 0.5 if s == 0.0 else 0.0)
            xr = x * math.cos(angle) - y * math.sin(angle)
            yr = x * math.sin(angle) + y * math.cos(angle)
            ring.append((xr + sweep * s * s, yr, t))
        rings.append(ring)
    return solid(rings, (sweep, -curl - 0.004, 1.0))


def scale(width, cup, lip, point):
    """A scale or petal: a long rounded tongue, nearly flat, 0.02 of its length thick (2 mm on
    a 10 cm scale) with a soft rounded edge and a faint ridge down its middle. Its under face
    is hollow across the width by `cup` (the drop of the edges below the middle line, for a
    half-width of 1), so it sits on the round of the body under it: a shallow cup for the
    torso and head, a deeper one for a limb. Straight along its length, so one lies flat on
    the next; `lip` dips the free end a little onto the row below. point > 0 draws the free
    end to a tip. Rings crowd toward the free end so the outline there is round."""
    rings = []
    for t in (0.0, 0.1, 0.28, 0.5, 0.7, 0.84, 0.93, 0.985):
        root = lerp(0.62, 1.0, smooth(0.0, 0.35, t))
        end = math.sqrt(max(0.0, 1.0 - max(0.0, (t - 0.62) / 0.38) ** (2.0 - point)))
        half = max(0.02, width * root * end)
        thin = lerp(1.0, 0.6, smooth(0.7, 1.0, t))
        thick, rim = 0.02 * thin, 0.007 * thin
        ring = []
        for (x, y) in section(half, half, 0.0, thick, rim, -0.004 * thin):
            ring.append((x, y - cup * x * x / width - lip * t * t, t))
        rings.append(ring)
    return solid(rings, (0.0, -lip - 0.008, 1.0))


def add(name, shape):
    verts, faces = shape
    # The GLB is +Y up; Blender is +Z up and the exporter maps (x, y, z) to (x, z, -y).
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([(x, -z, y) for (x, y, z) in verts], [], faces)
    mesh.update()
    # Outward normals whatever the order the faces were written in.
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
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
        add("leaf_a", leaf(0.2, 0.17, 0.38, 0.12, 0.05, 0.03, 0.1, 0.07, 0.4)),
        add("leaf_b", leaf(0.12, 0.14, 0.45, 0.14, 0.06, -0.04, -0.12, 0.05, 2.0)),
        add("leaf_c", leaf(0.18, 0.22, 0.32, 0.1, 0.04, 0.05, 0.08, 0.11, 4.1)),
    ]
    export(os.path.join(out, "leaf.glb"), leaves)
    scales = [
        # the same tongue hollowed for the torso and head, and for a limb
        add("scale_a", scale(0.25, 0.1, 0.015, 0.0)),
        add("scale_b", scale(0.25, 0.3, 0.015, 0.0)),
    ]
    export(os.path.join(out, "scale.glb"), scales)


main()
