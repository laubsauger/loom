"""The pom-pom mirror's stage sets, as one light GLB (three designs, selected by object name).

Run: Blender --background --factory-startup --python tools/blender/pom-pom-mirror/set.py -- \
       --out public/media/pom-pom-mirror/set.glb

Metres, +Y up in the file, the figure stands at the origin facing +Z, the floor is y = 0 (the
floor itself is a grid in the network, not in this file). Objects, by name (a Mesh File In's
Select takes them):

  a_cove       design A: a seamless cove, floor to wall through a 1.6 m radius, 20 m wide
  a_row        design A: the light trough, a low chamfered riser across the foot of the cyc
  a_strip      design A: the strip of light along the riser's top (the network makes it emissive)
  a_blade      design A: a tall leaning light blade (the lit face; the network makes it emissive)
  a_bladeback  design A: the blade's housing (back and sides)
  b_wall       design B: the flat back wall behind the fins
  b_fins       design B: seven tall slabs at staggered depths and angles
  c_drape      design C: a pleated curtain on an arc (the pleats are geometry)
  c_plinth     design C: a round plinth, top at y = 0, standing in a floor 0.16 m lower
  c_ring       design C: the light ring under the plinth's lip (the network makes it emissive)

No UVs. Every object carries a white dielectric material (metallic 0) with the roughness its
material in the network asks for (MATERIALS below): a glTF primitive with no material takes the
format's default, metallic 1 and roughness 1, and Mesh File In's per-vertex roughness and
metallic win over the Geometry's material, so a set without materials rendered as rough metal
whatever the network said (B310). The base colour is white: the network's material colour
multiplies it. Deterministic: the same script gives the same bytes.
"""
import math
import sys

import bpy
import bmesh
from mathutils import Matrix, Vector


# Each object's material: its name in the file and its roughness, from the network material it
# wears (stage-a: material_cyc 0.92, material_flag 0.4, the lamp faces' Material · WGSL 0.6;
# stage-b: material_wall 0.9, material_fins 0.5; stage-c: material_drape 0.8, material_plinth
# 0.34). The names start with set_ so that no object's Select glob takes them.
MATERIALS = {
    "a_cove": ("set_cove", 0.92),
    "a_row": ("set_flag", 0.4),
    "a_bladeback": ("set_flag", 0.4),
    "a_strip": ("set_lamp", 0.6),
    "a_blade": ("set_lamp", 0.6),
    "b_wall": ("set_wall", 0.9),
    "b_fins": ("set_fins", 0.5),
    "c_drape": ("set_drape", 0.8),
    "c_plinth": ("set_plinth", 0.34),
    "c_ring": ("set_lamp", 0.6),
}


def dress(objects):
    """Gives every object its white dielectric material (one per name, shared)."""
    made = {}
    for obj in objects:
        name, roughness = MATERIALS[obj.name]
        if name not in made:
            material = bpy.data.materials.new(name)
            bsdf = material.node_tree.nodes["Principled BSDF"]
            bsdf.inputs["Base Color"].default_value = (1.0, 1.0, 1.0, 1.0)
            bsdf.inputs["Metallic"].default_value = 0.0
            bsdf.inputs["Roughness"].default_value = roughness
            made[name] = material
        obj.data.materials.append(made[name])


# Blender is Z up and the exporter turns it: stage (x, y, z) is Blender (x, -z, y).
def P(x, y, z):
    return Vector((x, -z, y))


def new_object(name, verts, faces, smooth):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([P(*v) for v in verts], [], faces)
    mesh.update()
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(mesh)
    bm.free()
    for poly in mesh.polygons:
        poly.use_smooth = smooth
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def flip(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.reverse_faces(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()


def sheet(name, profile, x0, x1, columns, smooth=True, facing=None):
    """A surface swept along x from a profile of (y, z) points. `facing` is a stage point the
    front must face."""
    verts, faces = [], []
    n = len(profile)
    for c in range(columns + 1):
        x = x0 + (x1 - x0) * c / columns
        verts += [(x, y, z) for (y, z) in profile]
    for c in range(columns):
        for i in range(n - 1):
            a = c * n + i
            faces.append((a, a + n, a + n + 1, a + 1))
    obj = new_object(name, verts, faces, smooth)
    face_toward(obj, facing)
    return obj


def face_toward(obj, point):
    """recalc_face_normals guesses for an open sheet: turn it so its first face looks at `point`."""
    if point is None:
        return
    poly = obj.data.polygons[0]
    if poly.normal.dot(P(*point) - poly.center) < 0:
        flip(obj)


def box(verts, faces, centre, size, yaw=0.0, lean=0.0):
    """A box: centre (x, y, z), size (w, h, d), turned about y by yaw and leaned about z."""
    cx, cy, cz = centre
    w, h, d = (s / 2 for s in size)
    turn = Matrix.Rotation(lean, 3, "Z") @ Matrix.Rotation(yaw, 3, "Y")
    base = len(verts)
    for sx in (-1, 1):
        for sy in (-1, 1):
            for sz in (-1, 1):
                v = turn @ Vector((sx * w, sy * h, sz * d))
                verts.append((cx + v.x, cy + v.y, cz + v.z))
    for quad in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
        faces.append(tuple(base + i for i in quad))


def build():
    objects = []

    # A: the cove. The floor grid carries on under it; the cove starts 2 cm above it at z = -2.6.
    radius, back, top = 1.6, -4.2, 7.0
    profile = [(0.0, back + radius)]
    for i in range(1, 25):
        a = (math.pi / 2) * i / 24
        profile.append((radius - radius * math.cos(a), back + radius - radius * math.sin(a)))
    profile.append((top, back))
    objects.append(sheet("a_cove", profile, -11.0, 11.0, 4, True, facing=(0, 2, 0)))

    # The light trough: a low riser across the foot of the cyc, its front a slope that
    # catches the key and the overhead, and a strip of light along its top that the cyc lamps stand at.
    riser = sheet("a_row", [(0.0, -2.3), (0.02, -2.3), (0.12, -2.52), (0.12, -3.0), (0.0, -3.0)], -5.2, 5.2, 1, False)
    if riser.data.polygons[2].normal.dot(P(0, 1, 0)) < 0:
        flip(riser)
    objects.append(riser)
    verts, faces = [], []
    box(verts, faces, (0.0, 0.132, -2.64), (10.0, 0.024, 0.03))
    objects.append(new_object("a_strip", verts, faces, False))

    # The blade: a tall slim light box, upstage right, leaning. Its lit face looks at the figure.
    verts, faces = [], []
    centre, yaw, lean = (2.95, 1.72, -1.95), math.radians(-52), math.radians(7)
    box(verts, faces, centre, (0.16, 3.5, 0.10), yaw, lean)
    housing = new_object("a_bladeback", verts, faces, False)
    objects.append(housing)
    turn = Matrix.Rotation(lean, 3, "Z") @ Matrix.Rotation(yaw, 3, "Y")
    lit = []
    for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        v = turn @ Vector((sx * 0.065, sy * 1.72, 0.052))
        lit.append((centre[0] + v.x, centre[1] + v.y, centre[2] + v.z))
    blade = new_object("a_blade", lit, [(0, 1, 2, 3)], False)
    face_toward(blade, (0, 1, 0.5))
    objects.append(blade)

    # B: a wall and seven fins. The middle fin stands furthest back, behind the figure.
    objects.append(sheet("b_wall", [(0.0, -4.6), (7.0, -4.6)], -11.0, 11.0, 2, False, facing=(0, 2, 0)))
    verts, faces = [], []
    fins = [(-4.35, -2.3, 20), (-2.95, -2.75, 14), (-1.55, -3.2, 8), (0.0, -3.55, 0), (1.55, -3.2, -8), (2.95, -2.75, -14), (4.35, -2.3, -20)]
    for x, z, yaw in fins:
        box(verts, faces, (x, 2.6, z), (0.95, 5.2, 0.16), math.radians(yaw))
    objects.append(new_object("b_fins", verts, faces, False))

    # C: the drape, on an arc of radius 6 m about (0, 0, 1.6), its pleats 0.34 m apart.
    arc_radius, centre_z, pleat, depth = 6.0, 1.6, 0.34, 0.085
    span = math.radians(150)
    steps = int(arc_radius * span / pleat) * 8
    verts, faces = [], []
    rows = [0.0, 6.5]
    for i in range(steps + 1):
        a = -span / 2 + span * i / steps
        along = arc_radius * a
        fold = math.sin(along / pleat * 2 * math.pi)
        r = arc_radius + depth * (fold + 0.25 * math.sin(along / pleat * 4 * math.pi + 0.6))
        for y in rows:
            # A hung cloth gathers at the top and opens toward the floor.
            rr = arc_radius + (r - arc_radius) * (0.75 + 0.25 * (1 - y / rows[-1]))
            verts.append((rr * math.sin(a), y - 0.16, centre_z - rr * math.cos(a)))
    for i in range(steps):
        a = i * 2
        faces.append((a, a + 2, a + 3, a + 1))
    drape = new_object("c_drape", verts, faces, True)
    face_toward(drape, (0, 2, 0))
    objects.append(drape)

    # The plinth: top at y = 0, a 3 cm lip, then a recessed drum down to the lower floor.
    R, drop, seg = 2.05, 0.16, 96
    verts, faces = [], []
    verts.append((0.0, 0.0, 0.0))
    rings = [(R, 0.0), (R, -0.035), (R - 0.07, -0.035), (R - 0.07, -drop)]
    for (r, y) in rings:
        for s in range(seg):
            a = 2 * math.pi * s / seg
            verts.append((r * math.sin(a), y, r * math.cos(a)))
    for s in range(seg):
        t = (s + 1) % seg
        faces.append((0, 1 + s, 1 + t))
        for k in range(len(rings) - 1):
            a, b = 1 + k * seg, 1 + (k + 1) * seg
            faces.append((a + s, b + s, b + t, a + t))
    plinth = new_object("c_plinth", verts, faces, False)
    if plinth.data.polygons[0].normal.dot(P(0, 1, 0)) < 0:
        flip(plinth)
    objects.append(plinth)

    # The ring of light under the lip: a band on the drum, facing out and a little down.
    verts, faces = [], []
    for (r, y) in ((R - 0.066, -0.05), (R - 0.066, -0.085)):
        for s in range(seg):
            a = 2 * math.pi * s / seg
            verts.append((r * math.sin(a), y, r * math.cos(a)))
    for s in range(seg):
        t = (s + 1) % seg
        faces.append((s, seg + s, seg + t, t))
    ring = new_object("c_ring", verts, faces, False)
    face_toward(ring, (0, -0.07, 9))
    objects.append(ring)
    return objects


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    out = argv[argv.index("--out") + 1] if "--out" in argv else "public/media/pom-pom-mirror/set.glb"
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for material in list(bpy.data.materials):
        bpy.data.materials.remove(material)
    objects = build()
    dress(objects)
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.export_scene.gltf(
        filepath=out, export_format="GLB", use_selection=True, export_yup=True,
        export_apply=False, export_texcoords=False, export_normals=True, export_tangents=False,
        export_materials="EXPORT", export_morph=False, export_cameras=False, export_lights=False,
        export_extras=False, export_animations=False, export_skins=False,
    )
    print(f"wrote {out}: " + ", ".join(f"{o.name} {len(o.data.polygons)}" for o in objects))


main()
