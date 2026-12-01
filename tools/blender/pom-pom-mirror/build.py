# Pom-pom mirror fixture (T1887b): the bare MPFB body, one skin, one authored 16 s loop, as a GLB.
#
#   Blender --background --factory-startup --python tools/blender/pom-pom-mirror/build.py -- \
#     --human renders/on-nothing/assets/mpfb-male-casual.blend \
#     --out public/media/pom-pom-mirror/fixture.glb [--sheet renders/pom-pom-mirror/fixture]
#
# Deterministic: no simulation, no random. The motion is computed FK/IK in this file (pose()),
# baked to one quaternion key per bone per frame, and exported sampled at 30 fps.
# Blender space while building: metres, Z up, the figure faces -Y, its left is +X.
# The GLB is Y up and the figure faces +Z.
import argparse
import json
import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

FPS = 30
FRAMES = 480  # frame 480 repeats frame 0
HEIGHT = 1.75
TARGET_VERTS = 18400
CLIP = "loop"


# --------------------------------------------------------------------------------------------
# The body
# --------------------------------------------------------------------------------------------

def prep_body(blend, target_verts):
    bpy.ops.wm.open_mainfile(filepath=blend)
    rig = bpy.data.objects["Human"]
    body = bpy.data.objects["Human.body"]
    for o in list(bpy.data.objects):
        if o not in (rig, body):
            bpy.data.objects.remove(o, do_unlink=True)
    bpy.context.view_layer.objects.active = body
    body.select_set(True)
    if body.data.shape_keys is not None:
        bpy.ops.object.shape_key_remove(all=True, apply_mix=True)
    for mod in list(body.modifiers):
        if mod.type != "ARMATURE":
            body.modifiers.remove(mod)  # the masks: helpers go below, the skin under the clothes stays

    bones = {b.name for b in rig.data.bones}
    body_group = body.vertex_groups["body"].index
    me = body.data
    bm = bmesh.new()
    bm.from_mesh(me)
    dl = bm.verts.layers.deform.verify()
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if body_group not in v[dl]], context="VERTS")
    base_verts = len(bm.verts)

    # close the openings the dropped eyes and teeth leave
    boundary = [e for e in bm.edges if e.is_boundary]
    if boundary:
        bmesh.ops.holes_fill(bm, edges=boundary, sides=0)
    left_open = sum(1 for e in bm.edges if e.is_boundary)

    # density: split the LARGEST faces (torso, limbs) until the count lands; the loops stay
    def split(src, count):
        work = src.copy()
        work.faces.ensure_lookup_table()
        areas = sorted((f.calc_area() for f in work.faces), reverse=True)
        if count > 0:
            floor = areas[min(count, len(areas)) - 1] * (1 - 1e-4)  # mirrored faces go together
            edges = {e for f in work.faces if f.calc_area() >= floor for e in f.edges}
            bmesh.ops.subdivide_edges(work, edges=list(edges), cuts=1, use_grid_fill=True)
        return work

    lo, hi = 0, len(bm.faces)
    while hi - lo > 1:
        mid = (lo + hi) // 2
        work = split(bm, mid)
        if len(work.verts) <= target_verts:
            lo = mid
        else:
            hi = mid
        work.free()
    dense = split(bm, lo)
    bm.free()
    bm = dense
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])

    # height and floor
    zs = [v.co.z for v in bm.verts]
    scale = HEIGHT / (max(zs) - min(zs))
    drop = min(zs) * scale
    for v in bm.verts:
        v.co = v.co * scale
        v.co.z -= drop

    # weights: bones only, four at most, sum 1
    dl = bm.verts.layers.deform.verify()
    names = {g.index: g.name for g in body.vertex_groups}
    orphans = 0
    for v in bm.verts:
        dv = v[dl]
        kept = sorted(((w, g) for g, w in dv.items() if names[g] in bones and w > 0), reverse=True)[:4]
        dv.clear()
        total = sum(w for w, _ in kept)
        if total <= 0:
            orphans += 1
            continue
        for w, g in kept:
            dv[g] = w / total
    if orphans:
        raise RuntimeError(f"{orphans} vertices carry no bone weight")
    for f in bm.faces:
        f.smooth = True
    bm.to_mesh(me)
    bm.free()
    for g in [g for g in body.vertex_groups if g.name not in bones]:
        body.vertex_groups.remove(g)
    while me.uv_layers:
        me.uv_layers.remove(me.uv_layers[0])
    while me.color_attributes:
        me.color_attributes.remove(me.color_attributes[0])
    me.materials.clear()
    for name in ("sharp_edge", "sharp_face"):
        if name in me.attributes:
            me.attributes.remove(me.attributes[name])
    me.update()

    # the armature, by the same scale and drop (Root stays at the origin)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    for eb in rig.data.edit_bones:
        eb.use_connect = False
    for eb in rig.data.edit_bones:
        roll = eb.roll
        eb.head = eb.head * scale
        eb.tail = eb.tail * scale
        if eb.name != "Root":
            eb.head.z -= drop
            eb.tail.z -= drop
        eb.roll = roll
    bpy.ops.object.mode_set(mode="OBJECT")
    rig.name, rig.data.name = "fixture.rig", "fixture.rig"
    body.name, me.name = "fixture.body", "fixture.body"
    print(f"BODY base {base_verts} verts -> {len(me.vertices)} verts, {len(me.polygons)} tris, "
          f"scale {scale:.4f}, open edges left {left_open}")
    return rig, body


# --------------------------------------------------------------------------------------------
# The loop: channels, keys, interpolation
# --------------------------------------------------------------------------------------------
# Arms: wrist target from the shoulder in the CHEST frame, (out, forward, up) in arm lengths, and
# an elbow pole in the same axes. Feet: a stance yaw about the vertical through the origin, an
# (out, forward, up) offset in metres in that stance frame, a toe-down pitch, and a knee pole.
# Pelvis: (side to its left, forward, up) in metres in the body's yaw frame.

RELAX = dict(
    yaw=0.0, pside=0.0, pfwd=0.0, pz=-0.012, ppitch=0.0, proll=0.0,
    spitch=0.0, sroll=0.0, stwist=0.0, hpitch=0.0, hroll=0.0, hyaw=0.0,
    wl=(0.22, 0.12, -0.90), wr=(0.22, 0.12, -0.90), el=(0.3, -1.0, -0.2), er=(0.3, -1.0, -0.2),
    cl=0.0, cr=0.0,
    fyl=0.0, fyr=0.0, fl=(0.0, 0.0, 0.0), fr=(0.0, 0.0, 0.0), fpl=0.0, fpr=0.0,
    kl=(0.1, 1.0, 0.0), kr=(0.1, 1.0, 0.0),
)


def P(base, **over):
    out = dict(base)
    out.update(over)
    return out


WINDUP = P(RELAX, pz=-0.05, stwist=-14.0, hyaw=-5.0, spitch=3.0,
           wl=(0.24, 0.32, -0.80), wr=(0.26, -0.12, -0.86))
HOLD = P(RELAX, yaw=180.0, fyl=180.0, fyr=180.0, pz=-0.03)
CROSS = P(RELAX, spitch=3.0, hpitch=5.0, cl=3.0, cr=3.0,
          wl=(-0.42, 0.47, 0.0), el=(0.4, 0.7, -1.0),
          wr=(-0.40, 0.35, -0.12), er=(0.4, 0.7, -1.0))
CROUCH = P(RELAX, pside=0.11, pfwd=-0.14, pz=-0.36, ppitch=18.0, spitch=24.0, hpitch=-22.0, proll=-3.0,
           wl=(0.60, 0.62, -0.10), wr=(0.60, 0.62, -0.10), el=(0.6, -0.2, -1.0), er=(0.6, -0.2, -1.0),
           fr=(0.06, 0.12, 0.26), fpr=25.0, kr=(0.3, 1.0, 0.3), kl=(0.15, 1.0, 0.0))

TURN = (180, 190)  # the quick half-turn: 10 frames, peak speed on its last step, then nothing
TURN_POWER = 1.7
TURN_BUMP = dict(stwist=8.0, wl=(0.0, 0.10, 0.22), wr=(0.0, 0.10, 0.22),
                 fl=(0.0, 0.0, 0.045), fr=(0.0, 0.0, 0.045), fpl=12.0, fpr=12.0)

STEP_UP = (0.0, 0.0, 0.06)
KEYS = [
    # a. still
    (0, RELAX), (60, RELAX),
    # b. overhead sweep, left arm
    (87, dict(wl=(0.93, 0.05, 0.05), el=(0.0, -0.6, -1.0), sroll=3.0, cl=4.0, pside=0.01)),
    (105, dict(wl=(0.30, 0.05, 0.90), el=(1.0, -0.3, 0.2), sroll=-4.0, cl=16.0, pside=0.02,
               wr=(0.38, 0.08, -0.82), hroll=-2.0, hpitch=-6.0)),
    (120, dict(wl=(-0.45, 0.12, 0.82), el=(0.6, 0.0, 1.0), sroll=-14.0, stwist=-4.0, cl=16.0, pside=0.035,
               wr=(0.46, 0.05, -0.78), hroll=-6.0, hyaw=-6.0, hpitch=-4.0)),
    (135, dict(wl=(-0.70, 0.60, 0.15), el=(0.5, 0.8, -0.5), sroll=-8.0, stwist=-12.0, cl=6.0, pside=0.02,
               wr=(0.36, 0.0, -0.84), hroll=-3.0, hyaw=-15.0, hpitch=4.0)),
    (150, dict(wl=(-0.25, 0.50, -0.65), el=(1.0, 0.0, -0.2), sroll=-2.0, stwist=-6.0, cl=0.0, pside=0.0,
               wr=(0.28, 0.12, -0.88), hroll=0.0, hyaw=-6.0, hpitch=2.0)),
    (168, RELAX),
    # c. wind-up, quick half-turn, hard stop, hold
    (TURN[0], WINDUP), (TURN[1], HOLD), (235, HOLD),
    # d. turn back in four steps: right, left, right, left
    (240, dict(fr=STEP_UP, fpr=10.0)),
    (245, dict(yaw=140.0, pz=-0.05, stwist=-8.0, hyaw=-12.0,
               fyr=90.0, fr=(0, 0, 0), fpr=0.0, fyl=180.0, fl=(0, 0, 0), fpl=0.0)),
    (250, dict(fl=STEP_UP, fpl=10.0)),
    (255, dict(yaw=90.0, pz=-0.05, stwist=-8.0, hyaw=-12.0,
               fyl=90.0, fl=(0, 0, 0), fpl=0.0, fyr=90.0, fr=(0, 0, 0), fpr=0.0)),
    (260, dict(fr=STEP_UP, fpr=10.0)),
    (265, dict(yaw=40.0, pz=-0.05, stwist=-8.0, hyaw=-10.0,
               fyr=0.0, fr=(0, 0, 0), fpr=0.0, fyl=90.0, fl=(0, 0, 0), fpl=0.0)),
    (270, dict(fl=STEP_UP, fpl=10.0)),
    (275, dict(yaw=0.0, pz=-0.035, stwist=-3.0, hyaw=-3.0, fyl=0.0, fl=(0, 0, 0), fpl=0.0)),
    (285, RELAX),
    # e. cross-arm pose
    (297, dict(wl=(0.12, 0.58, -0.42), wr=(0.14, 0.50, -0.50), el=(0.8, -0.3, -0.5), er=(0.8, -0.3, -0.5))),
    (309, CROSS), (339, CROSS),
    # f. crouch on the left leg, right foot lifted
    (351, dict(pside=0.08, pfwd=-0.03, pz=-0.08, fr=(0, 0, 0), fpr=0.0,
               wl=(0.20, 0.62, -0.30), wr=(0.20, 0.60, -0.34), el=(0.8, -0.2, -0.6), er=(0.8, -0.2, -0.6))),
    (369, CROUCH), (399, CROUCH),
    (413, dict(fr=(0.04, 0.05, 0.12), fpr=14.0)),
    (424, dict(pside=0.05, pfwd=-0.02, pz=-0.06, fr=(0, 0, 0), fpr=0.0)),
    (438, RELAX), (FRAMES, RELAX),
]

BEATS = [  # name, first frame, last frame
    ("a still", 0, 60),
    ("b overhead sweep (left arm)", 60, 168),
    ("c wind-up", 168, 180),
    ("c quick half-turn", 180, 190),
    ("c hard stop + hold (back to camera)", 190, 235),
    ("d turn back to front", 235, 285),
    ("e arms move to cross", 285, 309),
    ("e cross-arm hold", 309, 339),
    ("f down into the crouch", 339, 369),
    ("f crouch hold (right foot lifted)", 369, 399),
    ("f back up", 399, 438),
    ("still (runs into a)", 438, 480),
]


def _pchip_slopes(ts, ys):
    n = len(ts)
    m = np.zeros_like(ys)
    if n < 3:
        return m
    h = np.diff(ts)
    d = np.diff(ys, axis=0) / h[:, None]
    for i in range(1, n - 1):
        w1 = 2 * h[i] + h[i - 1]
        w2 = h[i] + 2 * h[i - 1]
        ok = d[i - 1] * d[i] > 0
        with np.errstate(divide="ignore", invalid="ignore"):
            m[i] = np.where(ok, (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]), 0.0)
    return m  # the ends stay flat: the loop starts and ends at rest


def sample_channels():
    """channel -> array [FRAMES + 1, k]: monotone cubic between keys, flat across a hold."""
    out = {}
    for ch in RELAX:
        keyed = [(f, np.atleast_1d(np.array(k[ch], dtype=float))) for f, k in KEYS if ch in k]
        ts = np.array([f for f, _ in keyed], dtype=float)
        ys = np.stack([y for _, y in keyed])
        ms = _pchip_slopes(ts, ys)
        vals = np.zeros((FRAMES + 1, ys.shape[1]))
        for f in range(FRAMES + 1):
            i = int(np.clip(np.searchsorted(ts, f, side="right") - 1, 0, len(ts) - 2))
            h = ts[i + 1] - ts[i]
            u = (f - ts[i]) / h
            h00, h10 = 2 * u**3 - 3 * u**2 + 1, u**3 - 2 * u**2 + u
            h01, h11 = -2 * u**3 + 3 * u**2, u**3 - u**2
            vals[f] = h00 * ys[i] + h10 * h * ms[i] + h01 * ys[i + 1] + h11 * h * ms[i + 1]
        # the quick turn: every channel accelerates into the stop and arrives at full speed
        a, b = vals[TURN[0]].copy(), vals[TURN[1]].copy()
        bump = np.atleast_1d(np.array(TURN_BUMP.get(ch, 0.0), dtype=float))
        for f in range(TURN[0] + 1, TURN[1]):
            u = (f - TURN[0]) / (TURN[1] - TURN[0])
            vals[f] = a + (b - a) * u**TURN_POWER + bump * math.sin(math.pi * u)
        vals[FRAMES] = vals[0]
        out[ch] = vals
    return out


def planted_spans(ch):
    """Per foot: [first, last] frame spans where the foot is down and does not move."""
    spans = {}
    for side, (fy, fo, fp) in (("l", ("fyl", "fl", "fpl")), ("r", ("fyr", "fr", "fpr"))):
        state = np.concatenate([ch[fy], ch[fo], ch[fp]], axis=1)
        down = (np.abs(ch[fo][:, 2]) < 1e-9) & (np.abs(ch[fp][:, 0]) < 1e-9)
        out, start = [], None
        for f in range(FRAMES + 1):
            same = start is not None and down[f] and np.allclose(state[f], state[start], atol=1e-9)
            if not same:
                if start is not None and f - 1 > start:
                    out.append([start, f - 1])
                start = f if down[f] else None
        if start is not None and FRAMES > start:
            out.append([start, FRAMES])
        spans[side] = out
    return spans


# --------------------------------------------------------------------------------------------
# Pose: channels -> one armature-space matrix per bone
# --------------------------------------------------------------------------------------------

def R(axis, deg):
    return Matrix.Rotation(math.radians(deg), 3, axis)


def basis(a, n):
    c = a.cross(n)
    return Matrix(((a.x, n.x, c.x), (a.y, n.y, c.y), (a.z, n.z, c.z)))


def ik2(root, target, pole, u_rest, f_rest, strict, label):
    """Two-bone IK. Returns the world delta rotations of both bones (world = delta @ rest)."""
    l1, l2 = u_rest.length, f_rest.length
    dvec = target - root
    dist = dvec.length
    reach = (l1 + l2) * (0.9995 if strict else 0.985)
    if dist > reach:
        if strict:
            raise RuntimeError(f"{label}: target {dist:.4f} m is past the leg's reach {reach:.4f} m")
        dist = reach
    dist = max(dist, abs(l1 - l2) + 0.02)
    d = dvec.normalized()
    a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist)
    h = math.sqrt(max(l1 * l1 - a * a, 0.0))
    p = pole - d * pole.dot(d)
    p.normalize()
    joint = root + d * a + p * h
    u = (joint - root).normalized()
    f = (root + d * dist - joint).normalized()
    n = p.cross(d).normalized()
    dr = (u_rest + f_rest).normalized()
    pr = u_rest - dr * u_rest.dot(dr)
    pr.normalize()
    nr = pr.cross(dr).normalized()
    wu = basis(u, n) @ basis(u_rest.normalized(), nr).transposed()
    wf = basis(f, n) @ basis(f_rest.normalized(), nr).transposed()
    return wu, wf


class Rig:
    def __init__(self, rig):
        self.order = [b.name for b in rig.data.bones]
        self.parent = {b.name: (b.parent.name if b.parent else None) for b in rig.data.bones}
        self.rest = {b.name: b.matrix_local.copy() for b in rig.data.bones}
        self.head = {b.name: b.head_local.copy() for b in rig.data.bones}
        self.tail = {b.name: b.tail_local.copy() for b in rig.data.bones}
        for name in self.order:
            p = self.parent[name]
            assert p is None or self.order.index(p) < self.order.index(name)

    def pose(self, c, frame):
        """c: channel -> np vector. Returns bone -> 4x4 armature-space pose matrix."""
        A, pos = {}, {}
        yaw = R("Z", c["yaw"][0])
        chest = None

        def vec(v, s):  # (out, forward, up) -> Blender axes for side s
            return Vector((s * v[0], -v[1], v[2]))

        for name in self.order:
            p = self.parent[name]
            if p is None:
                A[name], pos[name] = yaw.copy(), self.head[name].copy()
                continue
            pos[name] = pos[p] + A[p] @ (self.head[name] - self.head[p])
            side = 1.0 if name.endswith("_l") else -1.0
            sfx = name[-1]
            if name == "pelvis":
                A[name] = yaw @ R("X", c["ppitch"][0]) @ R("Y", c["proll"][0])
                off = Vector((c["pside"][0], -c["pfwd"][0], 0.0))
                pos[name] = yaw @ (self.head[name] + off) + Vector((0, 0, c["pz"][0]))
            elif name.startswith("spine_"):
                A[name] = A[p] @ R("Z", c["stwist"][0] / 3) @ R("X", c["spitch"][0] / 3) @ R("Y", c["sroll"][0] / 3)
                chest = A[name]
            elif name in ("neck_01", "head"):
                A[name] = A[p] @ R("Z", c["hyaw"][0] / 2) @ R("X", c["hpitch"][0] / 2) @ R("Y", c["hroll"][0] / 2)
            elif name.startswith("clavicle_"):
                A[name] = A[p] @ R("Y", -side * c["c" + sfx][0])
            elif name.startswith("upperarm_"):
                lower, hand = "lowerarm_" + sfx, "hand_" + sfx
                u_rest = self.head[lower] - self.head[name]
                f_rest = self.head[hand] - self.head[lower]
                length = u_rest.length + f_rest.length
                target = pos[name] + chest @ (vec(c["w" + sfx], side) * length)
                wu, wf = ik2(pos[name], target, chest @ vec(c["e" + sfx], side), u_rest, f_rest, False, name)
                A[name], A[lower] = wu, wf
            elif name.startswith("thigh_"):
                calf, foot = "calf_" + sfx, "foot_" + sfx
                fy = c["fy" + sfx][0]
                stance = R("Z", fy)
                off = c["f" + sfx]
                target = stance @ (self.head[foot] + Vector((side * off[0], -off[1], 0.0))) + Vector((0, 0, off[2]))
                pole = R("Z", (c["yaw"][0] + fy) / 2) @ vec(c["k" + sfx], side)
                wu, wf = ik2(pos[name], target, pole, self.head[calf] - self.head[name],
                             self.head[foot] - self.head[calf], True, f"{name} frame {frame}")
                A[name], A[calf] = wu, wf
                A[foot] = stance @ R("X", c["fp" + sfx][0])
            elif name not in A:
                A[name] = A[p].copy()
        out = {}
        for name in self.order:
            m = (A[name] @ self.rest[name].to_3x3()).to_4x4()
            m.translation = pos[name]
            out[name] = m
        return out

    def basis_of(self, mats, name):
        p = self.parent[name]
        if p is None:
            return self.rest[name].inverted() @ mats[name]
        return (mats[p] @ self.rest[p].inverted() @ self.rest[name]).inverted() @ mats[name]


def bake(rig_obj):
    rig = Rig(rig_obj)
    ch = sample_channels()
    scene = bpy.context.scene
    scene.render.fps, scene.render.fps_base = FPS, 1.0
    scene.frame_start, scene.frame_end = 0, FRAMES
    action = bpy.data.actions.new(CLIP)
    rig_obj.animation_data_create()
    rig_obj.animation_data.action = action
    last = {}
    first = {}
    for f in range(FRAMES + 1):
        mats = rig.pose({k: v[f] for k, v in ch.items()}, f)
        for name in rig.order:
            pb = rig_obj.pose.bones[name]
            if f == FRAMES:
                loc, quat = first[name]
            else:
                loc, quat, _ = rig.basis_of(mats, name).decompose()
                if name in last and last[name].dot(quat) < 0:
                    quat.negate()
                if f == 0:
                    first[name] = (loc.copy(), quat.copy())
            last[name] = quat.copy()
            pb.rotation_mode = "QUATERNION"
            pb.rotation_quaternion = quat
            pb.keyframe_insert("rotation_quaternion", frame=f)
            if name in ("Root", "pelvis"):
                pb.location = loc
                pb.keyframe_insert("location", frame=f)
            elif loc.length > 1e-4:
                raise RuntimeError(f"{name} frame {f}: a bone without root motion moved {loc.length:.5f} m")
    if any(last[n].dot(first[n][1]) < 0 for n in rig.order):
        raise RuntimeError("a quaternion flips sign across the loop seam")
    action.name = CLIP
    return ch


# --------------------------------------------------------------------------------------------
# Export, and what a consumer needs to place capsules
# --------------------------------------------------------------------------------------------

def export(rig, body, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.object.select_all(action="DESELECT")
    rig.select_set(True)
    body.select_set(True)
    bpy.context.view_layer.objects.active = rig
    bpy.context.scene.frame_set(0)
    bpy.ops.export_scene.gltf(
        filepath=path, export_format="GLB", use_selection=True, export_yup=True,
        export_apply=False, export_skins=True, export_influence_nb=4, export_all_influences=False,
        export_def_bones=False, export_texcoords=False, export_normals=True, export_tangents=False,
        export_materials="NONE", export_morph=False, export_cameras=False, export_lights=False,
        export_extras=False, export_animations=True, export_animation_mode="ACTIONS",
        export_force_sampling=True, export_frame_range=True, export_frame_step=1,
        export_optimize_animation_size=False, export_current_frame=False,
    )


LANDMARKS = [  # name, bone, "head" | "tail" | "mid"
    ("pelvis", "pelvis", "head"), ("chest", "spine_03", "mid"), ("neck", "neck_01", "head"),
    ("shoulder_l", "upperarm_l", "head"), ("shoulder_r", "upperarm_r", "head"),
    ("elbow_l", "lowerarm_l", "head"), ("elbow_r", "lowerarm_r", "head"),
    ("wrist_l", "hand_l", "head"), ("wrist_r", "hand_r", "head"),
    ("hip_l", "thigh_l", "head"), ("hip_r", "thigh_r", "head"),
    ("knee_l", "calf_l", "head"), ("knee_r", "calf_r", "head"),
    ("ankle_l", "foot_l", "head"), ("ankle_r", "foot_r", "head"),
    ("toe_l", "ball_l", "tail"), ("toe_r", "ball_r", "tail"),
]


def write_joints(rig, glb_path, json_path, ch):
    glb = Glb(glb_path)
    j = glb.json
    prim = j["meshes"][0]["primitives"][0]
    pos = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
    skin = j["skins"][0]
    ibm = glb.accessor(skin["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
    parent_node = {c: i for i, n in enumerate(j["nodes"]) for c in n.get("children", [])}
    joints = []
    for k, node in enumerate(skin["joints"]):
        head = np.linalg.inv(ibm[k])[:3, 3]
        par = parent_node.get(node)
        joints.append({"index": k, "name": j["nodes"][node]["name"],
                       "parent": skin["joints"].index(par) if par in skin["joints"] else -1,
                       "head": [round(float(x), 5) for x in head]})

    def gltf(v):
        return np.array([v.x, v.z, -v.y])

    def nearest(point):
        d = np.linalg.norm(pos - point, axis=1)
        i = int(np.argmin(d))
        return i, float(d[i])

    def entry(point, bone):
        i, dist = nearest(point)
        # a second vertex across the limb: the midpoint of the two is the joint centre
        k = int(np.argmin(np.linalg.norm((pos + pos[i]) / 2 - point, axis=1)))
        return {"bone": bone, "rest": [round(float(x), 5) for x in point], "vertex": i,
                "vertexRest": [round(float(x), 5) for x in pos[i]], "distance": round(dist, 5),
                "across": k, "acrossMidError": round(float(np.linalg.norm((pos[i] + pos[k]) / 2 - point)), 5),
                "radius": round(float(np.linalg.norm(pos[i] - pos[k]) / 2), 5)}

    bones = rig.data.bones
    marks = {}
    for name, bone, where in LANDMARKS:
        b = bones[bone]
        v = {"head": b.head_local, "tail": b.tail_local, "mid": (b.head_local + b.tail_local) / 2}[where]
        marks[name] = entry(gltf(v), bone)
    top = int(np.argmax(pos[:, 1]))
    marks["head_top"] = {"bone": "head", "rest": [round(float(x), 5) for x in pos[top]], "vertex": top,
                         "vertexRest": [round(float(x), 5) for x in pos[top]], "distance": 0.0}
    doc = {
        "file": os.path.basename(glb_path),
        "space": "metres, +Y up, the figure faces +Z, its left is +X, floor y = 0",
        "vertices": int(len(pos)),
        "triangles": int(j["accessors"][prim["indices"]]["count"] // 3),
        "clip": {"name": CLIP, "fps": FPS, "frames": FRAMES + 1, "seconds": FRAMES / FPS},
        "beats": [{"beat": n, "start": round(a / FPS, 4), "end": round(b / FPS, 4), "frames": [a, b]}
                  for n, a, b in BEATS],
        "hardStopFrame": TURN[1],
        "planted": planted_spans(ch),
        "joints": joints,
        "landmarks": marks,
    }
    with open(json_path, "w") as f:
        json.dump(doc, f, indent=1)
        f.write("\n")
    return doc


# --------------------------------------------------------------------------------------------
# Contact sheet (workbench): geometry and motion check, not a look
# --------------------------------------------------------------------------------------------

SHEET_FRAMES = [0, 87, 105, 120, 135, 176, 185, 190, 225, 245, 262, 285, 324, 354, 384, 418]
TILE = (400, 560)


def sheet(rig, body, out_dir):
    os.makedirs(os.path.join(out_dir, "tiles"), exist_ok=True)
    scene = bpy.context.scene
    me = body.data
    col = me.color_attributes.new("side", "FLOAT_COLOR", "POINT")
    for v in me.vertices:  # front warm, back cool, the figure's left a little green
        front = v.normal.y < 0
        c = [0.92, 0.72, 0.55] if front else [0.30, 0.42, 0.72]
        if v.co.x > 0:
            c[1] += 0.16
        col.data[v.index].color = (*c, 1.0)
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, -0.01), scale=(4, 4, 0.02))
    floor = bpy.context.active_object
    floor.color = (0.12, 0.12, 0.13, 1)
    scene.render.engine = "BLENDER_WORKBENCH"
    sh = scene.display.shading
    sh.light, sh.color_type, sh.show_cavity, sh.show_shadows = "STUDIO", "VERTEX", True, False
    world = bpy.data.worlds.new("sheet")
    world.color = (0.02, 0.02, 0.025)
    scene.world = world
    scene.render.resolution_x, scene.render.resolution_y = TILE
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "Standard"
    cam_data = bpy.data.cameras.new("sheet")
    cam_data.type = "ORTHO"
    cam = bpy.data.objects.new("sheet", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    txt_data = bpy.data.curves.new("label", "FONT")
    txt = bpy.data.objects.new("label", txt_data)
    scene.collection.objects.link(txt)
    txt.parent = cam
    txt.color = (1, 1, 1, 1)

    def view(kind, span, centre_z):
        cam_data.ortho_scale = span
        if kind == "top":
            cam.location, cam.rotation_euler = (0, 0, 8), (0, 0, 0)
        else:
            a = {"front": 0.0, "34": math.radians(55), "side": math.radians(90)}[kind]
            cam.location = (8 * math.sin(a), -8 * math.cos(a), centre_z)
            cam.rotation_euler = (math.radians(90), 0, a)
        txt.location = (-0.34 * span, 0.44 * span, -1)
        txt_data.size = 0.04 * span

    def shot(name, frame, kind, span=2.5, centre_z=1.13):
        view(kind, span, centre_z)
        txt_data.body = f"{frame / FPS:.2f}s f{frame} {kind}"
        scene.frame_set(frame)
        path = os.path.join(out_dir, "tiles", name + ".png")
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        img = bpy.data.images.load(path)
        px = np.empty(TILE[0] * TILE[1] * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        bpy.data.images.remove(img)
        return px.reshape(TILE[1], TILE[0], 4)

    rows = []
    for kind in ("front", "34"):
        tiles = [shot(f"{kind}-{f:03d}", f, kind) for f in SHEET_FRAMES]
        rows.append(np.concatenate(tiles[:8], axis=1))
        rows.append(np.concatenate(tiles[8:], axis=1))
    stop = TURN[1]
    close = [shot(f"stop-front-{f:03d}", f, "front", 1.5, 1.25) for f in (stop - 1, stop, stop + 1)]
    close += [shot(f"stop-top-{f:03d}", f, "top", 1.5) for f in (stop - 1, stop, stop + 1)]
    close += [shot("cross-34-close", 324, "34", 1.3, 1.3), shot("crouch-side", 384, "side")]
    rows.append(np.concatenate(close, axis=1))

    def save(name, arr):
        h, w = arr.shape[:2]
        img = bpy.data.images.new(name, w, h, alpha=False)
        img.pixels.foreach_set(arr.astype(np.float32).ravel())
        img.filepath_raw = os.path.join(out_dir, name + ".png")
        img.file_format = "PNG"
        img.save()
        bpy.data.images.remove(img)

    for i, row in enumerate(rows):
        save(f"row{i + 1}", row)
    save("sheet", np.concatenate(rows[::-1], axis=0))  # image rows run bottom-up
    scene.frame_set(0)


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--human", required=True, help="the MPFB human .blend (tools/blender/on-nothing/mpfb_human.py)")
    ap.add_argument("--out", required=True, help="fixture.glb; fixture-joints.json is written beside it")
    ap.add_argument("--sheet", help="folder for the contact sheet")
    ap.add_argument("--verts", type=int, default=TARGET_VERTS)
    args = ap.parse_args(argv)
    out = os.path.abspath(args.out)
    rig, body = prep_body(os.path.abspath(args.human), args.verts)
    ch = bake(rig)
    export(rig, body, out)
    doc = write_joints(rig, out, os.path.splitext(out)[0] + "-joints.json", ch)
    print(f"EXPORTED {out}: {doc['vertices']} vertices, {doc['triangles']} triangles, {len(doc['joints'])} joints")
    if args.sheet:
        sheet(rig, body, os.path.abspath(args.sheet))
        print("SHEET", os.path.abspath(args.sheet))


main()
