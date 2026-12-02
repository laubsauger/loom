"""Balloon lobe meshes for the Balloon Cluster look of the pom-pom mirror (NEXT-LOOKS.md section 8).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/balloons.py -- \
       --out public/media/pom-pom-mirror

Writes balloons.glb with two objects, both a latex balloon lobe in its own frame: the knot at the
origin, the lobe along +Z to its round end at z = 1, its widest section 1 across (radius 0.5).
So a Geometry whose Size map names a vec3f (width, width, length) in metres draws the lobe at
that size, and a kernel squashes it per axis by multiplying those three (T1929b). One outline
makes all of the look's shapes, sized per axis: an egg-shaped balloon, a round one, a long
twist-balloon lobe.

    balloon         512 triangles, 258 vertices, smooth normals from the profile: the knot (a
                    small bulb under the origin, z -0.11 to 0), the pinched neck, then the egg
                    body: z = (1 - cos t) / 2, r proportional to sin t * z^0.28, so it flares from
                    the neck like a balloon's cone and is round at the far end. 16 segments round:
                    at the look's largest lobe (about 60 px across at 1080p) the silhouette is off
                    the true outline by under half a pixel.
    balloon_shadow  80 triangles, 42 vertices: the lighter mesh that casts in its place (a
                    Geometry's Shadow Mesh, T1689b). Its vertices are those of `balloon` (every
                    other segment, five of the body's rings) drawn in by INSET toward the axis and
                    by 0.94 toward the middle, so it lies inside the lobe with a margin, as a
                    shadow mesh must. The knot does not cast.

Deterministic: no random numbers, the same bytes every run.
"""
import math
import os
import sys

import bpy

AROUND = 16
BODY_RINGS = 11          # rings of the body between the neck and the round end's pole
SHADOW_AROUND = 8
SHADOW_BODY = (1, 3, 5, 8, 10)   # body rings the shadow mesh keeps
INSET = 0.86             # the shadow mesh's radius as a share of the lobe's; its length about the middle 0.94
EXPONENT = 0.28          # the taper toward the neck: 0.5 is a cone, 0 a sphere


def body_profile():
    """(z, r, nz, nr) along the body, neck to the round end, with r normalised to 0.5 at its widest."""
    raw = []
    t0 = 0.22   # where the body leaves the neck
    for k in range(BODY_RINGS + 1):
        t = t0 + (math.pi - t0) * k / BODY_RINGS
        z = 0.5 - 0.5 * math.cos(t)
        r = math.sin(t) * z ** EXPONENT
        # Tangent d/dt: dz = 0.5 sin t, dr = cos t z^e + sin t e z^(e-1) dz
        dz = 0.5 * math.sin(t)
        dr = math.cos(t) * z ** EXPONENT + math.sin(t) * EXPONENT * z ** (EXPONENT - 1.0) * dz
        raw.append((z, r, dz, dr))
    widest = max(r for _, r, _, _ in raw)
    # The widest section is 1 across: r scaled by 0.5 / widest; z left as it is (0 at the neck's
    # top to 1 at the round end, minus the neck's start).
    scale = 0.5 / widest
    out = []
    for z, r, dz, dr in raw:
        r2, dr2 = r * scale, dr * scale
        n = math.hypot(dz, dr2)
        # Outward normal of the profile (z up the axis, r out): (nr, nz) = (dz, -dr) / |.|
        out.append((z, r2, -dr2 / n, dz / n))
    # The round end's pole: on the axis, normal along +Z.
    out[-1] = (1.0, 0.0, 1.0, 0.0)
    return out


def knot_profile(neck_r):
    """(z, r, nz, nr) of the knot under the origin: a bulb of radius 0.055 at z -0.055, then the neck."""
    out = [(-0.11, 0.0, -1.0, 0.0)]   # the knot's pole
    c, b = -0.055, 0.055
    for a in (math.radians(-55), math.radians(0), math.radians(50)):
        out.append((c + b * math.sin(a), b * math.cos(a), math.sin(a), math.cos(a)))
    # The pinch where the rubber is tied, then the neck flaring into the body.
    out.append((-0.004, 0.024, -0.3, 0.954))
    out.append((0.005, neck_r * 0.85, -0.55, 0.835))
    return out


def lobe(around, profile):
    verts, normals, faces = [], [], []
    rings = []
    for (z, r, nz, nr) in profile:
        if r < 1e-9:
            rings.append([len(verts)])
            verts.append((0.0, 0.0, z))
            normals.append((0.0, 0.0, 1.0 if nz > 0 else -1.0))
            continue
        ring = []
        for k in range(around):
            a = 2.0 * math.pi * k / around
            ring.append(len(verts))
            verts.append((r * math.cos(a), r * math.sin(a), z))
            n = math.hypot(nr, nz)
            normals.append((nr / n * math.cos(a), nr / n * math.sin(a), nz / n))
        rings.append(ring)
    for lo, hi in zip(rings, rings[1:]):
        if len(lo) == 1:
            for k in range(around):
                faces.append((lo[0], hi[(k + 1) % around], hi[k]))
        elif len(hi) == 1:
            for k in range(around):
                faces.append((lo[k], lo[(k + 1) % around], hi[0]))
        else:
            for k in range(around):
                a, b, c, d = lo[k], lo[(k + 1) % around], hi[(k + 1) % around], hi[k]
                faces.append((a, b, c))
                faces.append((a, c, d))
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
    body = body_profile()
    full = knot_profile(body[0][1]) + body
    shadow = [(body[0][0], 0.0, -1.0, 0.0)] + [body[k] for k in SHADOW_BODY] + [body[-1]]
    # Drawn in toward the axis and the middle (the lower pole sits on the axis at the neck's top).
    shadow = [(0.5 + (z - 0.5) * 0.94, r * INSET, nz, nr) for (z, r, nz, nr) in shadow]
    shapes = [add("balloon", lobe(AROUND, full)), add("balloon_shadow", lobe(SHADOW_AROUND, shadow))]
    export(os.path.join(out, "balloons.glb"), shapes)


main()
