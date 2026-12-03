# Mixamo FBX clips -> the pom-pom mirror fixture body: one GLB per set, the fixture's own mesh and skin
# byte for byte, only the animations new.
#
#   Blender --background --factory-startup --python tools/blender/pom-pom-mirror/retarget.py -- \
#     --mixamo /path/to/animations --set stress \
#     --fixture public/media/pom-pom-mirror/fixture.glb \
#     --out public/media/pom-pom-mirror/dances/stress.glb [--sheet renders/pom-pom-mirror/dance/sheets]
#
# Mixamo animations may be used in finished work but not redistributed as raw data, and this repo is
# public: the GLBs go to public/media/pom-pom-mirror/dances/, which git ignores. This script holds no
# Mixamo data, only the clip names it reads.
#
# Deterministic: no random, no simulation. Blender only imports the FBX and samples its bones; the
# retarget, the reel and the GLB are numpy. Everything is in glTF space: metres, +Y up, the figure
# faces +Z, its left is +X, the floor at y = 0.
#
# The retarget, per frame:
#   * every mapped bone takes its source bone's WORLD rotation away from the source's rest
#     (D = R_src(t) R_src_rest^-1), applied to the target bone's rest placed in the source's rest pose:
#     R(t) = D A R_rest. A is identity for pelvis, spine, neck, head, clavicles, feet and toes (both rests
#     stand upright with flat feet) and a swing down each limb chain for the arms (the fixture rests in
#     an A-pose with bent elbows, Mixamo in a T-pose) and legs; hands and fingers keep their forearm's A,
#     so the wrist sits on the forearm as it does at rest. Mixamo's two-finger rigs (thumb and index)
#     bend middle, ring and pinky as their index; a rig without fingers would leave them at rest.
#   * the torso's lean (hip joints to shoulder joints) is turned onto the source's, spread over the three
#     spine bones: the fixture's long chest bone otherwise folds further than Mixamo's three short ones.
#   * the hip joints' midpoint and the ankles go where the source's are, scaled by s = the target's leg
#     length over the source's, about the floor origin (so a planted source foot stays planted), plus the
#     rest difference between the rigs turned with the pelvis' or that foot's heading. Each source rest is
#     first stood on the floor its clip dances on (some Mixamo files keep it centred on the hips).
#   * each leg is solved by two-bone IK to that ankle, its knee in the plane the transferred rotations bend
#     it in; the foot keeps its transferred rotation. Near the floor each sole is put at the source sole's
#     scaled height (within 1.5 cm of its floor: on it).
#   * the body is kept above the floor by a smooth lift of the pelvis (the fixture is thicker than
#     Mixamo's body), and each hand by raising its wrist and bending the arm (its arms are longer).
#   * the clip's pelvis path is centred: the middle of its floor-plane box goes to the origin.
# The reel plays the clips in a row, each starting where the last ended (no slide), over 0.3 s blends of
# every joint's world rotation (slerp) and the pelvis, ankle and sole aims (lerp), centred as one and then
# solved like a clip, so a blend keeps its feet on the floor too.
#
# --choreo EDIT.json bakes ONE clip (--clip, default `mv`) on a song's timeline instead of a set: its keys
# are in song seconds (from the edit list's `start`, the pose before it held), each move's source time is
# warped by its anchors (a dance beat or a landing pinned to a song moment, linear between), the source is
# resampled at the warped times and retargeted as above, the moves chain and blend like the reel, and the
# body is re-centred on the edit list's performance area (`centre`, overridable with --centre x,z) only
# inside the edit list's re-centre windows (jump flights, where no foot slides). The edit list format is
# described at choreograph(); the clip's .json beside the GLB repeats it with what each move became.
# --sheet-at t1,t2,... draws a contact sheet at those clip times.
import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402
from motion import Body, quat_to_mat, rotvec  # noqa: E402

FPS = 30
BLEND = 9  # frames: 0.3 s
SNAP = 0.015  # metres: a source sole this close to its floor stands on it
SETS = {
    "dances": [
        ("thriller2", "dances/Thriller Part 2.fbx"),
        ("thriller3", "dances/Thriller Part 3.fbx"),
        ("thriller4", "dances/Thriller Part 4.fbx"),
        ("hiphop", "dances/Hip Hop Dancing.fbx"),
        ("twist", "dances/Twist Dance.fbx"),
        ("wave", "dances/Wave Hip Hop Dance.fbx"),
    ],
    # in reel order: the knockdown ends on the floor, so it goes last; the roll dives 3 m toward the camera
    # and the knockdown flies 1.5 m back, so they close the reel together; of the orders that start
    # standing this one keeps the pelvis within 1 m of the mark front to back for the most time (79 %)
    "stress": [
        ("roundhouse", "kicks/Roundhouse Kick.fbx"),  # leg speed
        ("backflip", "Back Flip To Uppercut.fbx"),  # a flip about a horizontal axis
        ("crescent", "kicks/Inside Crescent Kick.fbx"),  # a 360 jump kick
        ("crossjumps", "jump/Cross Jumps Rotation.fbx"),  # jumping spins
        ("jump", "pro-magic-pack/Standing Jump.fbx"),  # a full jump: crouch, take off, land
        ("uppercut", "hits/Receiving A Big Uppercut.fbx"),  # hit react: the acceleration spike
        ("roll", "action-adventure-pack/falling to roll.fbx"),  # a dive to the floor, a roll, up again
        ("knockdown", "knockout/Flying Back Death.fbx"),  # launched backwards, lands and lies
    ],
}

SIDES = (("l", "Left"), ("r", "Right"))
MAP = {"pelvis": "Hips", "spine_01": "Spine", "spine_02": "Spine1", "spine_03": "Spine2", "neck_01": "Neck", "head": "Head"}
for _s, _S in SIDES:
    MAP.update({f"clavicle_{_s}": f"{_S}Shoulder", f"upperarm_{_s}": f"{_S}Arm", f"lowerarm_{_s}": f"{_S}ForeArm",
                f"hand_{_s}": f"{_S}Hand", f"thigh_{_s}": f"{_S}UpLeg", f"calf_{_s}": f"{_S}Leg",
                f"foot_{_s}": f"{_S}Foot", f"ball_{_s}": f"{_S}ToeBase"})
    for _f, _F in (("thumb", "Thumb"), ("index", "Index"), ("middle", "Middle"), ("ring", "Ring"), ("pinky", "Pinky")):
        for _i in (1, 2, 3):
            MAP[f"{_f}_0{_i}_{_s}"] = f"{_S}Hand{_F}{_i}"
# limb bones aligned by a swing of their direction (target joint -> the child joint that ends it)
CHAIN = {}
for _s, _S in SIDES:
    CHAIN.update({f"upperarm_{_s}": (f"lowerarm_{_s}", f"{_S}ForeArm"), f"lowerarm_{_s}": (f"hand_{_s}", f"{_S}Hand"),
                  f"thigh_{_s}": (f"calf_{_s}", f"{_S}Leg"), f"calf_{_s}": (f"foot_{_s}", f"{_S}Foot")})


# --------------------------------------------------------------------------------------------
# Small vectorised rotation helpers
# --------------------------------------------------------------------------------------------

def unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def ortho(M):
    """Nearest rotation to each 3x3 (drops the FBX's 0.01 scale and float drift)."""
    U, _, Vt = np.linalg.svd(M)
    d = np.sign(np.linalg.det(U @ Vt))
    U = U.copy()
    U[..., :, 2] *= d[..., None]
    return U @ Vt


def rodrigues(axis, ang):
    axis = unit(axis)
    x, y, z = axis[..., 0], axis[..., 1], axis[..., 2]
    c, s = np.cos(ang), np.sin(ang)
    C = 1 - c
    R = np.empty(axis.shape[:-1] + (3, 3))
    R[..., 0, 0] = c + x * x * C
    R[..., 0, 1] = x * y * C - z * s
    R[..., 0, 2] = x * z * C + y * s
    R[..., 1, 0] = y * x * C + z * s
    R[..., 1, 1] = c + y * y * C
    R[..., 1, 2] = y * z * C - x * s
    R[..., 2, 0] = z * x * C - y * s
    R[..., 2, 1] = z * y * C + x * s
    R[..., 2, 2] = c + z * z * C
    return R


def swing(a, b):
    """The smallest rotation taking direction a onto direction b (broadcasts)."""
    a, b = unit(a), unit(b)
    c = np.cross(a, b)
    s = np.linalg.norm(c, axis=-1)
    d = np.sum(a * b, axis=-1)
    ang = np.arctan2(s, d)
    perp = np.cross(a, np.where(np.abs(a[..., :1]) < 0.9, [1.0, 0, 0], [0, 1.0, 0]))
    axis = np.where((s > 1e-9)[..., None], c, perp)
    return rodrigues(axis, ang)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def yaw_rot(psi):
    c, s = np.cos(psi), np.sin(psi)
    R = np.zeros(np.shape(psi) + (3, 3))
    R[..., 0, 0], R[..., 0, 2], R[..., 1, 1], R[..., 2, 0], R[..., 2, 2] = c, s, 1, -s, c
    return R


def heading(D):
    """Yaw (about +Y) of a world rotation, from where it sends +Z and +X (robust when tilted)."""
    v, u = D[..., :, 2], D[..., :, 0]
    return np.arctan2(v[..., 0] - u[..., 2], v[..., 2] + u[..., 0])


def mat_to_quat(R):
    """(..., 3, 3) -> (..., 4) xyzw, w >= 0 before continuity is applied."""
    m = R
    t = np.trace(m, axis1=-2, axis2=-1)
    q = np.empty(R.shape[:-2] + (4,))
    c0 = t > 0
    c1 = (~c0) & (m[..., 0, 0] >= m[..., 1, 1]) & (m[..., 0, 0] >= m[..., 2, 2])
    c2 = (~c0) & (~c1) & (m[..., 1, 1] >= m[..., 2, 2])
    c3 = ~(c0 | c1 | c2)
    with np.errstate(invalid="ignore", divide="ignore"):
        s = np.sqrt(np.maximum(t + 1, 1e-12)) * 2
        q0 = np.stack([(m[..., 2, 1] - m[..., 1, 2]) / s, (m[..., 0, 2] - m[..., 2, 0]) / s, (m[..., 1, 0] - m[..., 0, 1]) / s, s / 4], -1)
        s = np.sqrt(np.maximum(1 + m[..., 0, 0] - m[..., 1, 1] - m[..., 2, 2], 1e-12)) * 2
        q1 = np.stack([s / 4, (m[..., 0, 1] + m[..., 1, 0]) / s, (m[..., 0, 2] + m[..., 2, 0]) / s, (m[..., 2, 1] - m[..., 1, 2]) / s], -1)
        s = np.sqrt(np.maximum(1 + m[..., 1, 1] - m[..., 0, 0] - m[..., 2, 2], 1e-12)) * 2
        q2 = np.stack([(m[..., 0, 1] + m[..., 1, 0]) / s, s / 4, (m[..., 1, 2] + m[..., 2, 1]) / s, (m[..., 0, 2] - m[..., 2, 0]) / s], -1)
        s = np.sqrt(np.maximum(1 + m[..., 2, 2] - m[..., 0, 0] - m[..., 1, 1], 1e-12)) * 2
        q3 = np.stack([(m[..., 0, 2] + m[..., 2, 0]) / s, (m[..., 1, 2] + m[..., 2, 1]) / s, s / 4, (m[..., 1, 0] - m[..., 0, 1]) / s], -1)
    q = np.where(c0[..., None], q0, np.where(c1[..., None], q1, np.where(c2[..., None], q2, q3)))
    q = unit(q)
    return np.where(q[..., 3:4] < 0, -q, q)


def continuous(q):
    """Flip signs along axis 0 so neighbouring keys sit in one hemisphere (LINEAR slerp the short way)."""
    q = q.copy()
    for f in range(1, len(q)):
        flip = np.sum(q[f] * q[f - 1], axis=-1) < 0
        q[f][flip] *= -1
    return q


def slerp(a, b, w):
    d = np.sum(a * b, axis=-1, keepdims=True)
    b = np.where(d < 0, -b, b)
    d = np.abs(d)
    th = np.arccos(np.clip(d, -1, 1))
    s = np.sin(th)
    wa = np.where(s > 1e-6, np.sin((1 - w) * th) / np.maximum(s, 1e-12), 1 - w)
    wb = np.where(s > 1e-6, np.sin(w * th) / np.maximum(s, 1e-12), w)
    return unit(wa * a + wb * b)


# --------------------------------------------------------------------------------------------
# The target: the fixture's skeleton at rest, from its GLB
# --------------------------------------------------------------------------------------------

class Target:
    def __init__(self, path):
        self.glb = Glb(path)
        self.body = Body(self.glb)
        b = self.body
        world = b.worlds(b.T[None], b.Q[None], b.S[None])[0]
        self.R0 = ortho(world[:, :3, :3])
        self.P0 = world[:, :3, 3]
        self.joints = b.joints
        self.name = {n: b.nodes[n]["name"] for n in b.joints}
        self.idx = {v: k for k, v in self.name.items()}
        self.parent = b.parent
        self.order = [n for n in b.order if n in set(b.joints)]
        # each joint's offset from its parent in the parent's rest frame
        self.off = {n: self.R0[b.parent[n]].T @ (self.P0[n] - self.P0[b.parent[n]]) for n in self.order}
        self.root = self.idx["Root"]
        # vertices by their strongest joint: the hands (hand and fingers, per side), the feet (foot and toes),
        # and the body (the rest), which is what the pelvis lifts off the floor
        strongest = np.array(b.joints)[b.jn[np.arange(len(b.jn)), b.wt.argmax(1)]]
        part = lambda pred: np.where(np.isin(strongest, [n for n in b.joints if pred(self.name[n])]))[0]  # noqa: E731
        fingers = ("hand_", "thumb_", "index_", "middle_", "ring_", "pinky_")
        self.hand_verts = {s: part(lambda nm, s=s: nm.startswith(fingers) and nm.endswith("_" + s)) for s, _ in SIDES}
        self.body_verts = part(lambda nm: not nm.startswith(fingers + ("foot_", "ball_")))


# --------------------------------------------------------------------------------------------
# The source: a Mixamo FBX sampled in Blender
# --------------------------------------------------------------------------------------------

C = np.array([[1.0, 0, 0], [0, 0, 1], [0, -1, 0]])  # Blender (Z up, faces -Y) -> glTF (Y up, faces +Z)


def sample_fbx(path):
    import bpy
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=path, use_anim=True)
    scene = bpy.context.scene
    arms = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    if len(arms) != 1:
        raise RuntimeError(f"{path}: {len(arms)} armatures")
    arm = arms[0]
    fps = scene.render.fps / scene.render.fps_base
    if abs(fps - FPS) > 1e-6:
        raise RuntimeError(f"{path}: the scene runs at {fps} fps, not {FPS}")
    f0, f1 = (int(round(x)) for x in arm.animation_data.action.frame_range)
    bones = {b.name.split(":")[-1]: b.name for b in arm.data.bones}

    def world(m):
        m = np.array(m)
        return C @ m[:3, :3] @ C.T, C @ m[:3, 3]

    W = arm.matrix_world.copy()
    R0, P0 = {}, {}
    for short, full in bones.items():
        R0[short], P0[short] = world(W @ arm.data.bones[full].matrix_local)
    F = f1 - f0 + 1
    R = {k: np.zeros((F, 3, 3)) for k in bones}
    P = {k: np.zeros((F, 3)) for k in bones}
    pbs = {k: arm.pose.bones[v] for k, v in bones.items()}
    for i, f in enumerate(range(f0, f1 + 1)):
        scene.frame_set(f)
        Wf = arm.matrix_world.copy()
        for k, pb in pbs.items():
            R[k][i], P[k][i] = world(Wf @ pb.matrix)
    for k in bones:
        R0[k] = ortho(R0[k])
        R[k] = ortho(R[k])
    # Some Mixamo files keep the rest skeleton centred on the hips, its feet below the floor the clip
    # dances on. Stand the rest on that floor: its toe bases as low as the clip ever puts them.
    toes = ("LeftToeBase", "RightToeBase")
    lift = min(P[t][:, 1].min() for t in toes) - min(P0[t][1] for t in toes)
    for k in bones:
        P0[k] = P0[k] + np.array([0.0, lift, 0.0])
    return {"R0": R0, "P0": P0, "R": R, "P": P, "frames": F, "first": f0, "restLift": float(lift)}


# --------------------------------------------------------------------------------------------
# Transfer: one clip as the target's forward rotations and where its pelvis, ankles and soles aim
# --------------------------------------------------------------------------------------------

def transfer(tg, src, label):
    F = src["frames"]
    have = set(src["R0"])
    missing = [s for s in set(MAP.values()) if s not in have and "Hand" not in s]
    if missing:
        raise RuntimeError(f"{label}: the source has no {missing}")
    J = tg.joints
    name = tg.name

    # the rest alignment A per joint
    A = {n: np.eye(3) for n in J}
    for n in tg.order:
        nm = name[n]
        if nm in CHAIN:
            child_t, child_s = CHAIN[nm]
            Ap = A[tg.parent[n]]
            dT = Ap @ (tg.P0[tg.idx[child_t]] - tg.P0[n])
            dS = src["P0"][child_s] - src["P0"][MAP[nm]]
            A[n] = swing(dT, dS) @ Ap
        elif nm.startswith(("hand_", "thumb_", "index_", "middle_", "ring_", "pinky_")):
            A[n] = A[tg.idx["lowerarm_" + nm[-1]]]
    align = {name[n]: round(float(np.degrees(np.arccos(np.clip((np.trace(A[n]) - 1) / 2, -1, 1)))), 1)
             for n in J if name[n] in CHAIN or name[n].startswith("hand_")}

    # world rotations
    R, D = {}, {}

    def rest_local(n):
        return tg.R0[tg.parent[n]].T @ tg.R0[n]

    for n in tg.order:
        nm = name[n]
        s = MAP.get(nm)
        p = tg.parent[n]
        Rp = R[p] if p in R else np.broadcast_to(tg.R0[p], (F, 3, 3))
        if s is not None and s in have:
            D[nm] = src["R"][s] @ src["R0"][s].T
            R[n] = D[nm] @ (A[n] @ tg.R0[n])
        elif nm.startswith(("middle_", "ring_", "pinky_")) and f"{nm[-1] == 'l' and 'Left' or 'Right'}HandIndex1" in have:
            # Mixamo's two-finger rigs (thumb and index) let the index stand for the hand: the finger the
            # source lacks bends as the index does, in its own local frame (left at rest it stays straight
            # while the index curls into a fist, and pokes through the floor when a hand reaches down)
            idx = tg.idx["index_" + nm.split("_", 1)[1]]
            bend = rest_local(idx).T @ (np.swapaxes(R[tg.parent[idx]], -1, -2) @ R[idx])
            R[n] = Rp @ rest_local(n) @ bend
        else:  # Root, and fingers of a source without fingers: rest local on the parent
            R[n] = Rp @ rest_local(n)

    # the torso's lean. The fixture's chest is one long bone (spine_03 to the neck, 34 cm) where Mixamo
    # bends over three, so the copied rotations fold it further forward than the source (15 degrees in a
    # deep bend, the shoulders 20 cm too low). Turn the line from the hip joints' midpoint to the shoulder
    # joints' midpoint onto the source's (less their rest difference), spread over the three spine bones;
    # the clavicles ride with the chest, the neck, head and arms keep their own world rotations.
    pelvis = tg.idx["pelvis"]
    spine = [tg.idx[f"spine_0{i}"] for i in (1, 2, 3)]
    mids = lambda P, a, b: (P[a] + P[b]) / 2  # noqa: E731
    uS = mids(src["P"], "LeftArm", "RightArm") - mids(src["P"], "LeftUpLeg", "RightUpLeg")
    uS0 = mids(src["P0"], "LeftArm", "RightArm") - mids(src["P0"], "LeftUpLeg", "RightUpLeg")
    sh_t = (tg.idx["upperarm_l"], tg.idx["upperarm_r"])
    hp_t = (tg.idx["thigh_l"], tg.idx["thigh_r"])
    uT0 = mids(tg.P0, *sh_t) - mids(tg.P0, *hp_t)
    want_lean = uS @ swing(uS0, uT0).T
    lean = np.zeros(F)
    for _ in range(3):
        rel = {pelvis: np.zeros((F, 3))}
        for n in tg.order:
            if tg.parent[n] in rel:
                rel[n] = rel[tg.parent[n]] + R[tg.parent[n]] @ tg.off[n]
        rv = rotvec(swing(mids(rel, *sh_t) - mids(rel, *hp_t), want_lean))
        lean = np.maximum(lean, np.degrees(np.linalg.norm(rv, axis=1)))
        for k, n in enumerate(spine):
            R[n] = rodrigues(rv, np.linalg.norm(rv, axis=1) * (k + 1) / 3) @ R[n]
        for s, _ in SIDES:
            R[tg.idx["clavicle_" + s]] = rodrigues(rv, np.linalg.norm(rv, axis=1)) @ R[tg.idx["clavicle_" + s]]

    # the scale: leg length (hip joint, knee, ankle), target over source; the target's straight leg then
    # reaches exactly as far as the scaled source's
    def leg(P0, a, b, c):
        return np.linalg.norm(P0[b] - P0[a]) + np.linalg.norm(P0[c] - P0[b])

    LT = np.mean([leg(tg.P0, tg.idx[f"thigh_{s}"], tg.idx[f"calf_{s}"], tg.idx[f"foot_{s}"]) for s, _ in SIDES])
    LS = np.mean([leg(src["P0"], f"{S}UpLeg", f"{S}Leg", f"{S}Foot") for _, S in SIDES])
    scale = LT / LS

    def placed(point_s, rest_s, rest_t, Dn):
        """Where a target point goes: the source's scaled, plus the rest difference turned with the heading."""
        c = rest_t - scale * rest_s
        ch = np.array([c[0], 0.0, c[2]])
        return scale * point_s + yaw_rot(heading(Dn)) @ ch + np.array([0.0, c[1], 0.0])

    # the pelvis by the midpoint of the hip joints (Mixamo's Hips joint sits higher above them than the
    # fixture's pelvis head, and that offset would swing with every tilt of the pelvis)
    hips_t = (tg.P0[tg.idx["thigh_l"]] + tg.P0[tg.idx["thigh_r"]]) / 2
    mid = placed((src["P"]["LeftUpLeg"] + src["P"]["RightUpLeg"]) / 2,
                 (src["P0"]["LeftUpLeg"] + src["P0"]["RightUpLeg"]) / 2, hips_t, D["pelvis"])
    m_off = tg.R0[pelvis].T @ (hips_t - tg.P0[pelvis])
    ankles = {s: placed(src["P"][f"{S}Foot"], src["P0"][f"{S}Foot"], tg.P0[tg.idx[f"foot_{s}"]], D[f"foot_{s}"])
              for s, S in SIDES}

    # the source's sole: the lowest of its toe base, toe end and a heel point under the ankle (as far
    # below it as the toes are at rest); its floor is the height that sole stands at most of the clip
    # (the 10th percentile of both feet), and the target's sole is aimed at the scaled height above it
    proxy = {}
    for s, S in SIDES:
        toes = [f"{S}ToeBase"] + ([f"{S}Toe_End"] if f"{S}Toe_End" in have else [])
        below = min(src["P0"][t][1] for t in toes) - src["P0"][f"{S}Foot"][1]
        heel = src["P"][f"{S}Foot"] + D[f"foot_{s}"] @ np.array([0.0, below, 0.0])
        proxy[s] = np.min([heel[:, 1]] + [src["P"][t][:, 1] for t in toes], axis=0)
    # (an excerpt of a clip uses its whole clip's floor, which the choreography passes in as soleFloor)
    floor = src["soleFloor"] if "soleFloor" in src else np.percentile(np.concatenate(list(proxy.values())), 10)
    # within SNAP of that floor the sole stands on it (mocap toes wobble a centimetre or so while a foot is
    # down); from 3 x SNAP up it follows the source exactly, smoothly in between
    soles = {}
    for s in proxy:
        h = np.maximum(scale * (proxy[s] - floor), 0.0)
        soles[s] = h * smoothstep(SNAP, 3 * SNAP, h)
    return {"label": label, "frames": F, "R": R, "pelvis": mid - R[pelvis] @ m_off, "ankles": ankles,
            "soles": soles, "scale": float(scale), "align": align, "lean": round(float(lean.max()), 1),
            "soleFloor": float(floor)}


def shifted(state, offset):
    out = dict(state)
    out["pelvis"] = state["pelvis"] + offset
    out["ankles"] = {s: a + offset for s, a in state["ankles"].items()}
    return out


def centred(state):
    """The clip with its pelvis floor-path box centred on the origin, and the shift."""
    p = state["pelvis"]
    mid = np.array([(p[:, 0].min() + p[:, 0].max()) / 2, 0.0, (p[:, 2].min() + p[:, 2].max()) / 2])
    out = shifted(state, -mid)
    out["shift"] = mid
    return out


def chained(states):
    """The clips in a row, each starting where the last ended (no slide), over 0.3 s blends: every
    joint's world rotation slerped, the pelvis and ankle aims and the sole heights lerped."""
    w = np.array([(i + 1) / (BLEND + 1) for i in range(BLEND)])
    w = w * w * (3 - 2 * w)
    out = states[0]
    segments = [(out["label"], 0, out["frames"] - 1)]
    for st in states[1:]:
        offset = out["pelvis"][-1] - st["pelvis"][0]
        offset[1] = 0.0
        st = shifted(st, offset)
        a, b = out["frames"] - BLEND, BLEND

        def join(x, y, blended):
            return np.concatenate([x[:a], blended, y[b:]])

        R = {}
        for n in out["R"]:
            qa, qb = mat_to_quat(out["R"][n][a:]), mat_to_quat(st["R"][n][:b])
            R[n] = join(out["R"][n], st["R"][n], quat_to_mat(slerp(qa, qb, w[:, None])))
        lerp = lambda x, y: join(x, y, x[a:] * (1 - w[:, None]) + y[:b] * w[:, None])  # noqa: E731
        segments.append((st["label"], a, a + st["frames"] - 1))
        out = {"label": "reel", "frames": a + st["frames"], "R": R, "pelvis": lerp(out["pelvis"], st["pelvis"]),
               "ankles": {s: lerp(out["ankles"][s], st["ankles"][s]) for s in st["ankles"]},
               "soles": {s: join(out["soles"][s], st["soles"][s], out["soles"][s][a:] * (1 - w) + st["soles"][s][:b] * w)
                         for s in st["soles"]}}
    out["segments"] = [(lab, f0 / FPS, f1 / FPS) for lab, f0, f1 in segments]
    return out


# --------------------------------------------------------------------------------------------
# Solve: legs by IK, the body kept above the floor, the soles at their aimed height
# --------------------------------------------------------------------------------------------

def solve(tg, state):
    F = state["frames"]
    J = tg.joints
    R = {n: r for n, r in state["R"].items()}
    pelvis = tg.idx["pelvis"]
    P = {tg.root: np.broadcast_to(tg.P0[tg.root], (F, 3)).copy(), pelvis: state["pelvis"].copy()}
    targets = {s: a.copy() for s, a in state["ankles"].items()}
    legs = {s: (tg.idx[f"thigh_{s}"], tg.idx[f"calf_{s}"], tg.idx[f"foot_{s}"]) for s, _ in SIDES}
    fk_rot = {n: R[n].copy() for th, cf, _ in legs.values() for n in (th, cf)}
    short = {}

    def fk():
        for n in tg.order:
            if n not in (tg.root, pelvis):
                p = tg.parent[n]
                P[n] = P[p] + R[p] @ tg.off[n]

    def ik():
        """Two-bone IK to each ankle aim, the knee in the plane the transferred rotations bend it in."""
        for n, r in fk_rot.items():
            R[n] = r.copy()
        fk()
        for s, (th, cf, ft) in legs.items():
            fwd = R[th] @ (tg.R0[th].T @ np.array([0.0, 0, 1]))  # the knee's way when the leg is straight
            gap = two_bone(R, P, th, cf, ft, targets[s], np.linalg.norm(tg.off[cf]), np.linalg.norm(tg.off[ft]), fwd)
            short[s] = (round(float(gap.max()), 4), round(float(gap.argmax() / FPS), 2), int((gap > 0.01).sum()))
        fk()

    def lowest(verts):
        """Per frame, the lowest of these vertices under the current pose (numpy skinning, as Loom does)."""
        M = np.zeros((F, len(J), 4, 4))
        for k, n in enumerate(J):
            M[:, k, :3, :3] = R[n]
            M[:, k, :3, 3] = P[n]
        M[..., 3, 3] = 1
        M = (M @ tg.body.ibm)[:, :, :3, :]
        return np.concatenate([tg.body.skin(M[a:a + 32], verts)[:, :, 1].min(1) for a in range(0, F, 32)])

    up = np.array([0.0, 1, 0])
    base = P[pelvis].copy()
    lifted = np.zeros(F)
    kernel = np.hanning(11)[1:-1] / np.hanning(11)[1:-1].sum()
    ik()
    for _ in range(2):
        # the body rests on the floor, not in it (the fixture is thicker than Mixamo's body): the pelvis
        # rises by a smooth envelope that keeps every vertex above y = 0; the feet keep their aims
        under = np.maximum(-lowest(tg.body_verts), 0.0)
        env = np.array([under[max(0, f - 4):f + 5].max() for f in range(F)])
        lifted += np.convolve(np.pad(env, 4, mode="edge"), kernel, "valid")
        P[pelvis] = base + lifted[:, None] * up
        ik()
        # near the floor each sole at the source's scaled sole height (the foot keeps its rotation, so the
        # ankle moves by exactly the difference); in the air the ankle aim alone
        for s in targets:
            near = 1 - smoothstep(0.15, 0.35, state["soles"][s])
            targets[s] = targets[s] + (near * (state["soles"][s] - lowest(tg.body.soles[s])))[:, None] * up
        ik()

    # the hands stay above the floor: the fixture's arms are longer for its legs than Mixamo's (14 %), so a
    # hand reaching down goes further. Where one would go under, its wrist rises by a smooth envelope and
    # the arm bends to it, the elbow in its own plane; the hand keeps its rotation.
    raised = {}
    for s, _ in SIDES:
        ua, la, hd = tg.idx[f"upperarm_{s}"], tg.idx[f"lowerarm_{s}"], tg.idx[f"hand_{s}"]
        total = np.zeros(F)
        for _ in range(3):
            under = np.maximum(-lowest(tg.hand_verts[s]), 0.0)
            if under.max() < 1e-4:
                break
            env = np.array([under[max(0, f - 4):f + 5].max() for f in range(F)])
            env = np.convolve(np.pad(env, 4, mode="edge"), kernel, "valid")
            total += env
            on = env > 1e-6
            back = R[ua] @ (tg.R0[ua].T @ np.array([0.0, 0, -1]))  # the elbow's way when the arm is straight
            Rua, Rla = R[ua].copy(), R[la].copy()
            two_bone(R, P, ua, la, hd, P[hd] + env[:, None] * up, np.linalg.norm(tg.off[la]), np.linalg.norm(tg.off[hd]), back)
            R[ua] = np.where(on[:, None, None], R[ua], Rua)
            R[la] = np.where(on[:, None, None], R[la], Rla)
            fk()
        raised[s] = (round(float(total.max()), 4), round(float(total.argmax() / FPS), 2))

    # local TRS: rotations for every joint, the pelvis' translation in Root's frame
    Q = np.zeros((F, len(tg.body.nodes), 4))
    Q[:] = tg.body.Q
    for n in tg.order:
        p = tg.parent[n]
        Rp = R[p] if p in R else np.broadcast_to(tg.R0[p], (F, 3, 3))
        Q[:, n] = mat_to_quat(np.swapaxes(Rp, -1, -2) @ R[n])
    return {"label": state["label"], "frames": F, "Q": continuous(Q), "pelvis": P[pelvis], "ik_short": dict(short),
            "lift": (round(float(lifted.max()), 4), round(float(lifted.argmax() / FPS), 2)), "hands": raised}


def two_bone(R, P, a, b, c, target, l1, l2, straight):
    """Turn joints a and b (world rotations in R, positions in P) so that c's head reaches target, b in
    the plane a-b-c already bends in (or toward `straight` where it does not bend); the two swings keep
    each bone's twist. Returns by how far the target is out of reach, per frame."""
    root, mid0, end0 = P[a], P[b], P[c]
    dvec = target - root
    dist = np.linalg.norm(dvec, axis=1)
    clamped = np.clip(dist, abs(l1 - l2) + 1e-3, (l1 + l2) * 0.99999)
    d = unit(dvec)
    pole = (mid0 - root) + 0.05 * l1 * straight
    pole = unit(pole - d * np.sum(pole * d, axis=1, keepdims=True))
    along = (l1 * l1 - l2 * l2 + clamped ** 2) / (2 * clamped)
    h = np.sqrt(np.maximum(l1 * l1 - along * along, 0))
    mid = root + d * along[:, None] + pole * h[:, None]
    end = root + d * clamped[:, None]
    R[a] = swing(mid0 - root, mid - root) @ R[a]
    R[b] = swing(end0 - mid0, end - mid) @ R[b]
    return dist - clamped

# --------------------------------------------------------------------------------------------
# Choreography: one clip on a song's timeline, from an edit list (--choreo)
# --------------------------------------------------------------------------------------------
#
# The edit list (JSON) holds the timeline in song seconds (`start`, `end`), the performance area (`centre` x, z
# and `half` x, z, metres), the windows the body may be re-centred in (`recentre`: [[a, b], ...], song seconds;
# put them on jump flights, where a shift slides no foot), and the moves in time order. A move is
#   {"label", "clip": FBX path under --mixamo, "start": song seconds, "blend": seconds,
#    "anchors": [[source seconds, song seconds], ...], "loop": false, "yaw": degrees (optional), ...}
# and plays from its start until the next move's start, blended over `blend` seconds centred on its start.
# `yaw` turns the whole move about the vertical (positive turns its facing from +Z towards +X), e.g. to square
# a clip that stands three-quarter to the camera.
# Its anchors warp time: source time is linear in song time between two anchors (and beyond the first and
# last at the speed of the span next to them), so each anchored source moment (a dance beat, a landing)
# lands on its song moment. The source is resampled at the warped times (rotations slerped between its
# 30 fps keys, positions lerped) and retargeted frame by frame as a clip is; a `loop` clip wraps. Moves
# chain like the reel (each starts where the last is, no slide); then, between re-centre windows, each
# stretch of the path is moved as a whole so the middle of its floor box sits on the area's centre, the
# move happening inside the window; and the whole timeline is solved like a clip.

def resample(src, times, loop):
    """The source sampled at fractional times (seconds): rotations slerped, positions lerped."""
    n = src["frames"]
    if loop:
        times = np.mod(times, (n - 1) / FPS)
    f = np.clip(np.asarray(times) * FPS, 0, n - 1)
    i0 = np.minimum(np.floor(f).astype(int), n - 2)
    w = (f - i0)[:, None]
    out = {k: src[k] for k in ("R0", "P0", "restLift")}
    out["frames"] = len(f)
    out["R"], out["P"] = {}, {}
    for b in src["R"]:
        q = continuous(mat_to_quat(src["R"][b]))
        out["R"][b] = quat_to_mat(slerp(q[i0], q[i0 + 1], w))
        out["P"][b] = src["P"][b][i0] * (1 - w) + src["P"][b][i0 + 1] * w
    return out


def warp(anchors, t):
    """Source seconds for song seconds t: linear between anchors, the end spans' speeds beyond them."""
    a = np.array(sorted(anchors, key=lambda p: p[1]), dtype=float)
    if len(a) == 1:
        a = np.vstack([a, a[0] + 1.0])
    s = np.interp(t, a[:, 1], a[:, 0])
    lo, hi = t < a[0, 1], t > a[-1, 1]
    s[lo] = a[0, 0] + (t[lo] - a[0, 1]) * (a[1, 0] - a[0, 0]) / (a[1, 1] - a[0, 1])
    s[hi] = a[-1, 0] + (t[hi] - a[-1, 1]) * (a[-1, 0] - a[-2, 0]) / (a[-1, 1] - a[-2, 1])
    return s


def choreograph(tg, edit, mixamo):
    """The timeline state for an edit list (see above), and what happened to each move."""
    t0, t1 = edit["start"], edit["end"]
    F = int(round((t1 - t0) * FPS)) + 1
    t = t0 + np.arange(F) / FPS
    moves = edit["moves"]
    sources, floors, report = {}, {}, []
    parts = []
    for m, mv in enumerate(moves):
        if mv["clip"] not in sources:
            sources[mv["clip"]] = sample_fbx(os.path.join(mixamo, mv["clip"]))
            floors[mv["clip"]] = transfer(tg, sources[mv["clip"]], mv["clip"])["soleFloor"]
        src = sources[mv["clip"]]
        a = mv["start"] - (mv.get("blend", 0.3) / 2 if m else 0.0)
        b = moves[m + 1]["start"] + moves[m + 1].get("blend", 0.3) / 2 if m + 1 < len(moves) else t1
        fr = np.where((t >= a - 1e-6) & (t <= b + 1e-6))[0]
        s = warp(mv["anchors"], t[fr])
        dur = (src["frames"] - 1) / FPS
        clamped = int(((s < 0) | (s > dur)).sum()) if not mv.get("loop") else 0
        rs = resample(src, s, mv.get("loop", False))
        rs["soleFloor"] = floors[mv["clip"]]
        st = transfer(tg, rs, mv["label"])
        if mv.get("yaw"):  # the whole move turned about the vertical; the chain below places it where the last move is
            Ry = yaw_rot(np.radians(mv["yaw"]))
            st = dict(st, R={n: Ry @ r for n, r in st["R"].items()}, pelvis=st["pelvis"] @ Ry.T,
                      ankles={s: a @ Ry.T for s, a in st["ankles"].items()})
        speed = np.diff(s) * FPS
        own = (t[fr] >= mv["start"]) & (t[fr] < (moves[m + 1]["start"] if m + 1 < len(moves) else t1))
        report.append({"label": mv["label"], "source": [round(float(s[own][0]), 3), round(float(s[own][-1]), 3)],
                       "speed": [round(float(speed[own[1:]].min()), 2), round(float(speed[own[1:]].max()), 2)],
                       "frozenFrames": clamped})
        parts.append((fr, st))

    # chain: each move starts where the last is, blended over its blend window
    R = {n: np.zeros((F, 3, 3)) for n in parts[0][1]["R"]}
    pelvis, soles = np.zeros((F, 3)), {s: np.zeros(F) for s, _ in SIDES}
    ankles = {s: np.zeros((F, 3)) for s, _ in SIDES}
    offset = np.zeros(3)
    for m, (fr, st) in enumerate(parts):
        here = {"pelvis": st["pelvis"], "ankles": st["ankles"]}
        if m:
            c = int(np.argmin(np.abs(t[fr] - moves[m]["start"])))
            g = fr[c]
            offset = pelvis[g] - here["pelvis"][c]
            offset[1] = 0.0
            blend = moves[m].get("blend", 0.3)
            w = np.clip((t[fr] - (moves[m]["start"] - blend / 2)) / max(blend, 1e-6), 0, 1)
            w = w * w * (3 - 2 * w)
        else:
            w = np.ones(len(fr))
        for n in R:
            qa, qb = mat_to_quat(R[n][fr]), mat_to_quat(st["R"][n])
            R[n][fr] = quat_to_mat(slerp(qa, qb, w[:, None]))
        pelvis[fr] = pelvis[fr] * (1 - w[:, None]) + (here["pelvis"] + offset) * w[:, None]
        for s, _ in SIDES:
            ankles[s][fr] = ankles[s][fr] * (1 - w[:, None]) + (here["ankles"][s] + offset) * w[:, None]
            soles[s][fr] = soles[s][fr] * (1 - w) + st["soles"][s] * w

    # re-centre: each stretch between windows moved as a whole onto the area's centre, inside the windows
    centre = np.array([edit["centre"][0], 0.0, edit["centre"][1]])
    windows = sorted(edit.get("recentre", []))
    cuts = [t0] + [x for w_ in windows for x in w_] + [t1]
    shift = []
    for i in range(0, len(cuts), 2):
        sel = (t >= cuts[i]) & (t <= cuts[i + 1])
        p = pelvis[sel]
        mid = np.array([(p[:, 0].min() + p[:, 0].max()) / 2, 0.0, (p[:, 2].min() + p[:, 2].max()) / 2])
        shift.append(centre - mid)
    drift = np.zeros((F, 3))
    for i in range(len(shift)):
        a, b = cuts[2 * i], cuts[2 * i + 1]
        drift[(t >= a) & (t <= b)] = shift[i]
        if i + 1 < len(shift):
            wa, wb = cuts[2 * i + 1], cuts[2 * i + 2]
            sel = (t > wa) & (t < wb)
            u = (t[sel] - wa) / (wb - wa)
            drift[sel] = shift[i] + (shift[i + 1] - shift[i]) * (u * u * (3 - 2 * u))[:, None]
    pelvis = pelvis + drift
    ankles = {s: a + drift for s, a in ankles.items()}
    state = {"label": "mv", "frames": F, "R": R, "pelvis": pelvis, "ankles": ankles, "soles": soles}
    return state, report, [[round(float(x), 3) for x in v[[0, 2]]] for v in shift]


# --------------------------------------------------------------------------------------------
# The GLB: the fixture's JSON and binary up to the end of its skin, then the new animations
# --------------------------------------------------------------------------------------------

def write_glb(tg, clips, path, extras):
    import struct
    src = tg.glb
    j = json.loads(json.dumps(src.json))
    prim = j["meshes"][0]["primitives"][0]
    keep = sorted(set(prim["attributes"].values()) | {prim["indices"], j["skins"][0]["inverseBindMatrices"]})
    if keep != list(range(len(keep))):
        raise RuntimeError(f"the fixture's body accessors are not 0..{len(keep) - 1}: {keep}")
    views = sorted({j["accessors"][a]["bufferView"] for a in keep})
    if views != list(range(len(views))):
        raise RuntimeError("the fixture's body buffer views are not the first ones")
    end = max(j["bufferViews"][v].get("byteOffset", 0) + j["bufferViews"][v]["byteLength"] for v in views)
    blob = bytearray(src.bin[:end])
    j["accessors"] = j["accessors"][:len(keep)]
    j["bufferViews"] = j["bufferViews"][:len(views)]
    j["animations"] = []
    pelvis = tg.idx["pelvis"]
    Rroot = tg.R0[tg.root]
    Proot = tg.P0[tg.root]

    def add(arr, kind, minmax=False):
        nonlocal blob
        while len(blob) % 4:
            blob.append(0)
        data = np.ascontiguousarray(arr, dtype=np.float32)
        j["bufferViews"].append({"buffer": 0, "byteOffset": len(blob), "byteLength": data.nbytes})
        blob += data.tobytes()
        acc = {"bufferView": len(j["bufferViews"]) - 1, "componentType": 5126, "count": int(len(data)), "type": kind}
        if minmax:
            acc["min"], acc["max"] = [float(data.min())], [float(data.max())]
        j["accessors"].append(acc)
        return len(j["accessors"]) - 1

    for c in clips:
        F = c["frames"]
        times = add(c.get("t0", 0.0) + np.arange(F, dtype=np.float64)[:, None] / FPS, "SCALAR", minmax=True)
        anim = {"name": c["label"], "channels": [], "samplers": []}
        for n in tg.order:
            anim["samplers"].append({"input": times, "output": add(c["Q"][:, n], "VEC4"), "interpolation": "LINEAR"})
            anim["channels"].append({"sampler": len(anim["samplers"]) - 1, "target": {"node": n, "path": "rotation"}})
        local = (c["pelvis"] - Proot) @ Rroot  # Root's rest frame (Root never moves)
        anim["samplers"].append({"input": times, "output": add(local, "VEC3"), "interpolation": "LINEAR"})
        anim["channels"].append({"sampler": len(anim["samplers"]) - 1, "target": {"node": pelvis, "path": "translation"}})
        j["animations"].append(anim)
    while len(blob) % 4:
        blob.append(0)
    j["buffers"] = [{"byteLength": len(blob)}]
    j["asset"] = {"version": "2.0", "generator": "tools/blender/pom-pom-mirror/retarget.py (body and skin: fixture.glb)",
                  "extras": extras}
    text = json.dumps(j, separators=(",", ":")).encode()
    text += b" " * ((4 - len(text) % 4) % 4)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(text) + 8 + len(blob)))
        f.write(struct.pack("<I4s", len(text), b"JSON") + text)
        f.write(struct.pack("<I4s", len(blob), b"BIN\x00") + bytes(blob))


# --------------------------------------------------------------------------------------------
# Contact sheet: plain grey body, a 3/4 row and a side row per clip (Blender workbench)
# --------------------------------------------------------------------------------------------

TILE = (300, 420)


def sheet(path, out_dir, tiles=12, at=None):
    import bpy
    body = Body(Glb(path))
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    tris = body.tris
    me = bpy.data.meshes.new("body")
    me.from_pydata([(0, 0, 0)] * len(body.pos), [], tris.tolist())
    for p in me.polygons:
        p.use_smooth = True
    obj = bpy.data.objects.new("body", me)
    scene.collection.objects.link(obj)
    obj.color = (0.62, 0.62, 0.62, 1)
    bpy.ops.mesh.primitive_plane_add(size=1)
    floor = bpy.context.active_object
    floor.scale = (40, 40, 1)
    floor.color = (0.30, 0.32, 0.36, 1)
    scene.render.engine = "BLENDER_WORKBENCH"
    sh = scene.display.shading
    sh.light, sh.color_type, sh.show_cavity, sh.show_shadows = "STUDIO", "OBJECT", True, True
    scene.display.light_direction = (0.2, 0.3, 1.0)  # light from above: the shadow falls where the body touches
    world = bpy.data.worlds.new("sheet")
    world.color = (0.02, 0.02, 0.025)
    scene.world = world
    scene.render.resolution_x, scene.render.resolution_y = TILE
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "Standard"
    cam_data = bpy.data.cameras.new("sheet")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = 2.6
    cam = bpy.data.objects.new("sheet", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam
    txt = bpy.data.objects.new("label", bpy.data.curves.new("label", "FONT"))
    scene.collection.objects.link(txt)
    txt.parent = cam
    txt.color = (1, 1, 1, 1)
    txt.location = (-0.34 * 2.6, 0.44 * 2.6, -1)
    txt.data.size = 0.04 * 2.6
    os.makedirs(os.path.join(out_dir, "tiles"), exist_ok=True)

    def save(name, arr):
        h, w = arr.shape[:2]
        img = bpy.data.images.new(name, w, h, alpha=False)
        img.pixels.foreach_set(arr.astype(np.float32).ravel())
        img.filepath_raw = os.path.join(out_dir, name + ".png")
        img.file_format = "PNG"
        img.save()
        bpy.data.images.remove(img)

    for anim in body.glb.json["animations"]:
        clip = anim["name"]
        times, T, Q, S = body.clip(clip)
        F = len(times)
        world_m = body.worlds(T, Q, S)
        pel = world_m[:, body.index["pelvis"], :3, 3]
        hands = np.concatenate([world_m[:, body.index[n], :3, 3] for n in ("middle_01_l", "middle_01_r")], 1)
        feet = np.concatenate([world_m[:, body.index[n], :3, 3] for n in ("ball_l", "ball_r")], 1)
        sp = lambda p: np.r_[0, np.linalg.norm(p[2:] - p[:-2], axis=1), 0]  # noqa: E731
        picks = set(np.linspace(0, F - 1, tiles - 4).round().astype(int).tolist())
        picks |= {int(sp(hands[:, :3]).argmax()), int(sp(feet[:, :3]).argmax()), int(pel[:, 1].argmin()),
                  int(np.abs(np.diff(np.unwrap(np.arctan2(world_m[:, body.index['pelvis'], 0, 2],
                                                         world_m[:, body.index['pelvis'], 2, 2])))).argmax())}
        picks = sorted(picks)
        if at:  # explicit times, in the clip's own seconds (a --choreo clip's are song seconds)
            picks = [int(round((x - times[0]) * FPS)) for x in at if times[0] <= x <= times[-1]]
        mats = body.skin_mats(world_m[picks])
        posed = body.skin(mats)
        rows = []
        # arms close up: between both hands and the neck
        arms = (world_m[:, body.index["hand_l"], :3, 3] + world_m[:, body.index["hand_r"], :3, 3]
                + world_m[:, body.index["neck_01"], :3, 3]) / 3
        for kind, ang, span in (("34", 35.0, 2.6), ("side", 90.0, 2.6), ("arms", 35.0, 1.3)):
            row = []
            cam_data.ortho_scale = span
            txt.location = (-0.34 * span, 0.44 * span, -1)
            txt.data.size = 0.04 * span
            for k, f in enumerate(picks):
                v = posed[k]
                me.vertices.foreach_set("co", np.stack([v[:, 0], -v[:, 2], v[:, 1]], 1).astype(np.float32).ravel())
                me.update()
                # the tile follows the pelvis on the floor (the arms row: the arms, in height too)
                cx, cy, cz = (arms[f] if kind == "arms" else (pel[f, 0], 0.95, pel[f, 2]))
                a, e = math.radians(ang), math.radians(10)  # 10 degrees from above, so the floor shows
                cam.location = (cx + 8 * math.sin(a) * math.cos(e), -cz - 8 * math.cos(a) * math.cos(e), cy + 8 * math.sin(e))
                cam.rotation_euler = (math.radians(80), 0, a)
                txt.data.body = f"{clip} {times[0] + f / FPS:.2f}s {kind}"
                tile = os.path.join(out_dir, "tiles", f"{clip}-{kind}-{f:04d}.png")
                scene.render.filepath = tile
                bpy.ops.render.render(write_still=True)
                img = bpy.data.images.load(tile)
                px = np.empty(TILE[0] * TILE[1] * 4, dtype=np.float32)
                img.pixels.foreach_get(px)
                bpy.data.images.remove(img)
                row.append(px.reshape(TILE[1], TILE[0], 4))
            rows.append(np.concatenate(row, axis=1))
        save(f"sheet-{clip}", np.concatenate(rows[::-1], axis=0))
        print("SHEET", clip, "frames", picks, flush=True)


# --------------------------------------------------------------------------------------------

def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--mixamo", help="the folder of Mixamo FBX clips (with dances/, kicks/, ... below it)")
    ap.add_argument("--set", choices=sorted(SETS))
    ap.add_argument("--fixture", default="public/media/pom-pom-mirror/fixture.glb")
    ap.add_argument("--out", help="the GLB to write (a new name: existing files are never overwritten)")
    ap.add_argument("--sheet", help="folder for the contact sheets of --out (or of --sheet-only)")
    ap.add_argument("--sheet-only", help="make the sheets of this existing GLB, retarget nothing")
    ap.add_argument("--sheet-at", help="t1,t2,...: the sheet's frames at these clip times instead of its own picks")
    ap.add_argument("--choreo", help="an edit list (JSON): bake ONE clip on its song timeline instead of a set")
    ap.add_argument("--clip", default="mv", help="the --choreo clip's name")
    ap.add_argument("--centre", help="x,z: the performance area's centre in metres (overrides the edit list's)")
    args = ap.parse_args(argv)
    if args.sheet_only:
        sheet(os.path.abspath(args.sheet_only), os.path.abspath(args.sheet),
              at=[float(x) for x in args.sheet_at.split(",")] if args.sheet_at else None)
        return
    out = os.path.abspath(args.out)
    if os.path.exists(out):
        raise SystemExit(f"{out} exists; write to a new name")
    tg = Target(os.path.abspath(args.fixture))
    if args.choreo:
        with open(args.choreo) as f:  # (a clip's own .json works too: what a bake added is dropped)
            edit = {k: v for k, v in json.load(f).items()
                    if k not in ("clip", "report", "shifts", "ikShortfall", "bodyLift", "handRaise")}
        if args.centre:
            edit["centre"] = [float(x) for x in args.centre.split(",")]
        state, report, shifts = choreograph(tg, edit, args.mixamo)
        c = solve(tg, state)
        c["label"], c["t0"] = args.clip, float(edit["start"])
        for r in report:
            print(f"MOVE {r['label'][:34]:34s} source {r['source'][0]:7.3f}-{r['source'][1]:7.3f} s  speed "
                  f"{r['speed'][0]:4.2f}-{r['speed'][1]:4.2f}  frozen {r['frozenFrames']}", flush=True)
        p = c["pelvis"]
        print(f"CLIP {args.clip} {c['frames']} frames from {edit['start']} s, shifts {shifts}, IK short {c['ik_short']}, "
              f"lift {c['lift']}, hands {c['hands']}, pelvis x {p[:, 0].min():+.2f}..{p[:, 0].max():+.2f} "
              f"z {p[:, 2].min():+.2f}..{p[:, 2].max():+.2f}", flush=True)
        extras = {"choreo": {k: v for k, v in edit.items() if k != "moves"}, "fps": FPS, "clip": args.clip}
        write_glb(tg, [c], out, extras)
        with open(os.path.splitext(out)[0] + ".json", "w") as f:
            json.dump(dict(edit, clip=args.clip, report=report, shifts=shifts, ikShortfall=c["ik_short"],
                           bodyLift=c["lift"], handRaise=c["hands"]), f, indent=1)
            f.write("\n")
        print("WROTE", out, os.path.getsize(out), "bytes", flush=True)
        if args.sheet:
            sheet(out, os.path.abspath(args.sheet))
        return
    states, clips, info = [], [], []
    for label, rel in SETS[args.set]:
        src = sample_fbx(os.path.join(args.mixamo, rel))
        st = transfer(tg, src, label)
        states.append(st)
        st = centred(st)
        c = solve(tg, st)
        clips.append(c)
        p = c["pelvis"]
        info.append({"clip": label, "source": rel, "frames": c["frames"], "seconds": round((c["frames"] - 1) / FPS, 4),
                     "scale": round(st["scale"], 5), "shift": [round(float(x), 4) for x in st["shift"]],
                     "restLift": round(src["restLift"] * st["scale"], 4),  # metres, at the target's scale
                     "roam": round(float(np.hypot(p[:, 0], p[:, 2]).max()), 3),
                     "ikShortfall": c["ik_short"],  # per leg: metres, at seconds, frames over 1 cm
                     "bodyLift": c["lift"],  # metres the pelvis rose to keep the body above the floor, at seconds
                     "handRaise": c["hands"],  # metres a wrist rose to keep its hand above the floor, at seconds
                     "torsoLeanFixDeg": st["lean"],  # the largest turn of the torso onto the source's lean
                     "restAlignDeg": st["align"]})
        print(f"CLIP {label:12s} {c['frames']:5d} frames {(c['frames'] - 1) / FPS:6.2f} s  scale {st['scale']:.4f}  "
              f"roam {info[-1]['roam']:.2f} m  IK short {c['ik_short']}  lift {c['lift']}  hands {c['hands']}  lean {st['lean']}", flush=True)
    chain = centred(chained(states))
    r = solve(tg, chain)
    r["label"] = "reel"
    p = r["pelvis"]
    print(f"REEL {r['frames']} frames {(r['frames'] - 1) / FPS:.2f} s, roam {np.hypot(p[:, 0], p[:, 2]).max():.2f} m, "
          f"x {p[:, 0].min():+.2f}..{p[:, 0].max():+.2f} z {p[:, 2].min():+.2f}..{p[:, 2].max():+.2f}  IK short {r['ik_short']}  "
          f"lift {r['lift']}  hands {r['hands']}", flush=True)
    r["segments"] = chain["segments"]
    extras = {"set": args.set, "fps": FPS, "blend": BLEND / FPS, "clips": info,
              "reel": [{"clip": lab, "start": round(a, 4), "end": round(b, 4)} for lab, a, b in r["segments"]]}
    write_glb(tg, clips + [r], out, extras)
    with open(os.path.splitext(out)[0] + ".json", "w") as f:
        json.dump(extras, f, indent=1)
        f.write("\n")
    print("WROTE", out, os.path.getsize(out), "bytes", flush=True)
    if args.sheet:
        sheet(out, os.path.abspath(args.sheet))


main()
