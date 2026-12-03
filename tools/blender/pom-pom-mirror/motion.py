# Motion numbers for clip GLBs built on the fixture body (numpy only; Blender lends its Python):
#
#   Blender --background --factory-startup --python tools/blender/pom-pom-mirror/motion.py -- \
#     --fixture public/media/pom-pom-mirror/fixture.glb --out renders/pom-pom-mirror/dance/numbers.txt \
#     public/media/pom-pom-mirror/fixture.glb public/media/pom-pom-mirror/dances/stress.glb ...
#
# (any Python with numpy runs it the same way, without the `--`.)
#
# For every file: the mesh identity with the fixture (byte for byte: POSITION, NORMAL, JOINTS_0,
# WEIGHTS_0, the indices and the skin's inverse bind matrices; the node table's rest TRS and the
# skin's joint list). For every clip in it, posed by numpy linear blend skinning exactly as Loom's
# Mesh File In poses it: duration, roam, floor penetration and float, foot slide while planted,
# airborne time, peak and p95 speed and acceleration of hands, feet, head and pelvis, and the
# pelvis' peak angular speed about each world axis. Metres, +Y up, the figure faces +Z.
import argparse
import hashlib
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

FPS = 30
CONTACT = 0.02  # a foot is down when its lowest sole vertex is below 2 cm
ANCHOR = 0.01  # the vertex a planted foot stands on is within 1 cm of the floor
PLANTED_SPEED = 0.30  # m/s: a foot down and slower than this is planted (not a swing that grazes the floor)
AIR = 0.02  # airborne: no vertex below 2 cm
POINTS = {"pelvis": ["pelvis"], "head": ["head"], "hands": ["middle_01_l", "middle_01_r"], "feet": ["ball_l", "ball_r"]}


def quat_to_mat(q):
    """(..., 4) xyzw -> (..., 3, 3)."""
    x, y, z, w = (q[..., i] for i in range(4))
    out = np.empty(q.shape[:-1] + (3, 3))
    out[..., 0, 0] = 1 - 2 * (y * y + z * z)
    out[..., 0, 1] = 2 * (x * y - z * w)
    out[..., 0, 2] = 2 * (x * z + y * w)
    out[..., 1, 0] = 2 * (x * y + z * w)
    out[..., 1, 1] = 1 - 2 * (x * x + z * z)
    out[..., 1, 2] = 2 * (y * z - x * w)
    out[..., 2, 0] = 2 * (x * z - y * w)
    out[..., 2, 1] = 2 * (y * z + x * w)
    out[..., 2, 2] = 1 - 2 * (x * x + y * y)
    return out


class Body:
    """The fixture's node table, skin and mesh, from a GLB (any of the clip files: they share them)."""

    def __init__(self, glb):
        self.glb = glb
        j = glb.json
        self.nodes = j["nodes"]
        self.parent = {c: i for i, n in enumerate(self.nodes) for c in n.get("children", [])}
        order, stack = [], list(reversed(j["scenes"][j.get("scene", 0)]["nodes"]))
        while stack:  # parents before children
            n = stack.pop()
            order.append(n)
            stack.extend(reversed(self.nodes[n].get("children", [])))
        self.order = order
        self.index = {n["name"]: i for i, n in enumerate(self.nodes)}
        N = len(self.nodes)
        self.T = np.array([n.get("translation", [0, 0, 0]) for n in self.nodes], float)
        self.Q = np.array([n.get("rotation", [0, 0, 0, 1]) for n in self.nodes], float)
        self.S = np.array([n.get("scale", [1, 1, 1]) for n in self.nodes], float)
        assert len(self.T) == N
        skin = j["skins"][0]
        self.joints = skin["joints"]
        self.ibm = glb.accessor(skin["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
        prim = j["meshes"][0]["primitives"][0]
        self.prim = prim
        self.pos = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
        self.jn = glb.accessor(prim["attributes"]["JOINTS_0"]).astype(np.int64)
        self.wt = glb.accessor(prim["attributes"]["WEIGHTS_0"]).astype(np.float64)
        self.tris = glb.accessor(prim["indices"]).astype(np.int64).reshape(-1, 3)
        names = [self.nodes[n]["name"] for n in self.joints]
        self.joint_names = names
        self.soles = {}
        for side in ("l", "r"):
            ids = [names.index("foot_" + side), names.index("ball_" + side)]
            w = sum(np.where(self.jn == i, self.wt, 0).sum(1) for i in ids)
            self.soles[side] = np.where((w > 0.95) & (self.pos[:, 1] < 0.012))[0]

    def clip(self, name):
        """(times, T, Q, S): per key, every node's local TRS (rest where the clip has no channel)."""
        j = self.glb.json
        anim = next(a for a in j["animations"] if a["name"] == name)
        times = self.glb.accessor(anim["samplers"][anim["channels"][0]["sampler"]]["input"]).ravel().astype(np.float64)
        F = len(times)
        T = np.tile(self.T, (F, 1, 1))
        Q = np.tile(self.Q, (F, 1, 1))
        S = np.tile(self.S, (F, 1, 1))
        for c in anim["channels"]:
            s = anim["samplers"][c["sampler"]]
            if len(self.glb.accessor(s["input"])) != F or s.get("interpolation", "LINEAR") != "LINEAR":
                raise ValueError(f"{name}: every channel must share the key times and be LINEAR")
            data = self.glb.accessor(s["output"]).astype(np.float64)
            {"translation": T, "rotation": Q, "scale": S}[c["target"]["path"]][:, c["target"]["node"]] = data
        return times, T, Q, S

    def worlds(self, T, Q, S):
        """(F, N, 4, 4) world matrices of every node."""
        F, N = T.shape[:2]
        local = np.zeros((F, N, 4, 4))
        local[..., :3, :3] = quat_to_mat(Q / np.linalg.norm(Q, axis=-1, keepdims=True)) * S[..., None, :]
        local[..., :3, 3] = T
        local[..., 3, 3] = 1
        world = np.zeros_like(local)
        for n in self.order:
            p = self.parent.get(n)
            world[:, n] = local[:, n] if p is None else world[:, p] @ local[:, n]
        return world

    def skin_mats(self, world):
        """(F, J, 3, 4): joint world @ inverse bind, the matrices skinning blends."""
        return (world[:, self.joints] @ self.ibm)[:, :, :3, :]

    def skin(self, mats, verts=None):
        """Posed positions (F, V, 3) of `verts` (all when None) under linear blend skinning."""
        ids = np.arange(len(self.pos)) if verts is None else verts
        jn, wt = self.jn[ids], self.wt[ids]
        hom = np.concatenate([self.pos[ids], np.ones((len(ids), 1))], axis=1)
        out = np.zeros((len(mats), len(ids), 3))
        for k in range(4):
            out += wt[None, :, k, None] * np.einsum("fvij,vj->fvi", mats[:, jn[:, k]], hom)
        return out


# --------------------------------------------------------------------------------------------
# Identity with the fixture
# --------------------------------------------------------------------------------------------

def _accessor_bytes(glb, index):
    a = glb.json["accessors"][index]
    v = glb.json["bufferViews"][a["bufferView"]]
    start = v.get("byteOffset", 0) + a.get("byteOffset", 0)
    return bytes(glb.bin[start:start + v["byteLength"] - a.get("byteOffset", 0)]), {k: a[k] for k in ("componentType", "count", "type")}


def identity(path, fixture_path):
    """Lines proving the file's body is the fixture's, and whether all of them pass."""
    a, b = Glb(path), Glb(fixture_path)
    lines, ok = [], True
    pa, pb = a.json["meshes"][0]["primitives"][0], b.json["meshes"][0]["primitives"][0]
    items = [(k, pa["attributes"][k], pb["attributes"][k]) for k in ("POSITION", "NORMAL", "JOINTS_0", "WEIGHTS_0")]
    items += [("indices", pa["indices"], pb["indices"]),
              ("inverseBindMatrices", a.json["skins"][0]["inverseBindMatrices"], b.json["skins"][0]["inverseBindMatrices"])]
    for name, ia, ib in items:
        (ba, ma), (bb, mb) = _accessor_bytes(a, ia), _accessor_bytes(b, ib)
        same = ba == bb and ma == mb
        ok &= same
        lines.append(f"{'SAME' if same else 'DIFF'}  {name:20s} {ma['count']:6d} x {ma['type']:6s} "
                     f"sha256 {hashlib.sha256(ba).hexdigest()[:16]} vs {hashlib.sha256(bb).hexdigest()[:16]}")
    nodes = lambda g: [{k: v for k, v in n.items()} for n in g.json["nodes"]]  # noqa: E731
    same = nodes(a) == nodes(b)
    ok &= same
    lines.append(f"{'SAME' if same else 'DIFF'}  nodes (names, children, rest TRS): {len(a.json['nodes'])} vs {len(b.json['nodes'])}")
    same = a.json["skins"] == b.json["skins"] and a.json["meshes"] == b.json["meshes"]
    ok &= same
    lines.append(f"{'SAME' if same else 'DIFF'}  skin joint list ({len(a.json['skins'][0]['joints'])}) and mesh/primitive JSON")
    return lines, ok


# --------------------------------------------------------------------------------------------
# Numbers for one clip
# --------------------------------------------------------------------------------------------

def _spans(mask):
    out, start = [], None
    for i, m in enumerate(mask):
        if m and start is None:
            start = i
        if not m and start is not None:
            out.append((start, i - 1))
            start = None
    if start is not None:
        out.append((start, len(mask) - 1))
    return out


def rotvec(R):
    """(..., 3, 3) -> rotation vectors (..., 3)."""
    c = np.clip((np.trace(R, axis1=-2, axis2=-1) - 1) / 2, -1, 1)
    ang = np.arccos(c)
    v = np.stack([R[..., 2, 1] - R[..., 1, 2], R[..., 0, 2] - R[..., 2, 0], R[..., 1, 0] - R[..., 0, 1]], -1)
    s = np.sin(ang)
    scale = np.where(s > 1e-6, ang / np.maximum(2 * s, 1e-12), 0.5)
    return v * scale[..., None]


def clip_numbers(body, name, chunk=96, area=None):
    times, T, Q, S = body.clip(name)
    F = len(times)
    dt = 1.0 / FPS
    if not np.allclose(np.diff(times), dt, atol=1e-4):
        raise ValueError(f"{name}: keys are not at {FPS} fps")
    world = body.worlds(T, Q, S)
    mats = body.skin_mats(world)
    ymin = np.zeros(F)
    yarg = np.zeros(F, int)
    lo, hi = np.zeros((F, 3)), np.zeros((F, 3))  # every vertex's box per frame
    pel = world[:, body.index["pelvis"], :3, 3]
    reach = np.zeros(F)  # farthest vertex left or right of the pelvis
    sole = {s: body.skin(mats, body.soles[s]) for s in ("l", "r")}
    for a in range(0, F, chunk):
        posed = body.skin(mats[a:a + chunk])
        ymin[a:a + chunk] = posed[:, :, 1].min(1)
        yarg[a:a + chunk] = posed[:, :, 1].argmin(1)
        lo[a:a + chunk], hi[a:a + chunk] = posed.min(1), posed.max(1)
        reach[a:a + chunk] = np.abs(posed[:, :, 0] - pel[a:a + chunk, None, 0]).max(1)
    out = {"clip": name, "frames": F, "seconds": (F - 1) * dt}

    # extents against a frame: the whole body over the clip (a fixed camera), and about the pelvis (a camera
    # that follows the pelvis left and right)
    out["box_x"] = (float(lo[:, 0].min()), float(hi[:, 0].max()))
    out["box_z"] = (float(lo[:, 2].min()), float(hi[:, 2].max()))
    out["top"] = float(hi[:, 1].max())
    out["top_t"] = float(times[0] + hi[:, 1].argmax() * dt)
    out["reach"] = float(reach.max())
    out["reach_t"] = float(times[0] + reach.argmax() * dt)
    out["width_max"] = float((hi[:, 0] - lo[:, 0]).max())

    # roam: the pelvis' floor point
    r = np.hypot(pel[:, 0], pel[:, 2])
    out["roam"] = float(r.max())
    out["roam_x"] = (float(pel[:, 0].min()), float(pel[:, 0].max()))
    out["roam_z"] = (float(pel[:, 2].min()), float(pel[:, 2].max()))
    out["out_of_2m"] = float((np.abs(pel[:, 0]) > 1.0).mean())
    sel = None if area is None else (times >= area[4]) & (times <= area[5])
    if sel is not None and sel.any():  # (centre x, centre z, half x, half z, from, to): the pelvis against an area
        cx, cz, hx, hz, a0, a1 = area
        ex = np.maximum(np.abs(pel[sel, 0] - cx) - hx, 0)
        ez = np.maximum(np.abs(pel[sel, 2] - cz) - hz, 0)
        worst = int(np.argmax(np.hypot(ex, ez)))
        out["area"] = {"outside": float(((ex > 0) | (ez > 0)).mean()), "worst": [float(ex.max()), float(ez.max())],
                       "worst_t": float(times[sel][worst]), "x": [float(pel[sel, 0].min()), float(pel[sel, 0].max())],
                       "z": [float(pel[sel, 2].min()), float(pel[sel, 2].max())]}

    # floor
    out["penetration"] = float(min(0.0, ymin.min()))
    out["penetration_t"] = float(times[0] + ymin.argmin() * dt)
    out["below_5mm_frames"] = int((ymin < -0.005).sum())
    air = ymin > AIR
    spans = _spans(air)
    out["airborne"] = float(air.sum() * dt)
    out["airborne_longest"] = float(max([(b - a + 1) * dt for a, b in spans], default=0.0))
    out["airborne_peak"] = float(ymin.max())

    # feet: float while planted, slide of the vertex a planted foot stands on
    floats, slides, slide_speeds = [], [0.0], []
    for side in ("l", "r"):
        sp = sole[side]  # (F, n, 3)
        low = sp[:, :, 1].min(1)
        ball = world[:, body.index["ball_" + side], :3, 3]
        v = np.zeros(F)
        v[1:-1] = np.linalg.norm(ball[2:, [0, 2]] - ball[:-2, [0, 2]], axis=1) / (2 * dt)
        planted = (low < CONTACT) & (v < PLANTED_SPEED)
        floats.extend(low[planted].tolist())
        anchor, origin = None, None
        for f in range(F):
            if not planted[f]:
                anchor = None
                continue
            if anchor is None or sp[f, anchor, 1] > ANCHOR:
                anchor = int(sp[f, :, 1].argmin())
                origin = sp[f, anchor, [0, 2]].copy()
                continue
            slides.append(float(np.linalg.norm(sp[f, anchor, [0, 2]] - origin)))
            slide_speeds.append(float(np.linalg.norm(sp[f, anchor, [0, 2]] - sp[f - 1, anchor, [0, 2]]) / dt))
    floats = np.array(floats) if floats else np.zeros(1)
    out["planted_float_p95"] = float(np.percentile(floats, 95))
    out["planted_float_max"] = float(floats.max())
    out["planted_frames"] = int(len(floats))
    out["slide_max"] = float(max(slides))
    out["slide_speed_p95"] = float(np.percentile(slide_speeds, 95)) if slide_speeds else 0.0

    # speed and acceleration of points
    for key, names in POINTS.items():
        vs, accs = [], []
        for n in names:
            p = world[:, body.index[n], :3, 3]
            vs.append(np.linalg.norm(p[2:] - p[:-2], axis=1) / (2 * dt))
            accs.append(np.linalg.norm(p[2:] - 2 * p[1:-1] + p[:-2], axis=1) / dt ** 2)
        vs, accs = np.concatenate(vs), np.concatenate(accs)
        out[key] = (float(vs.max()), float(np.percentile(vs, 95)), float(accs.max()), float(np.percentile(accs, 95)))

    # pelvis angular speed about the world axes
    R = world[:, body.index["pelvis"], :3, :3]
    R = R / np.linalg.norm(R, axis=-2, keepdims=True)
    w = rotvec(R[1:] @ np.swapaxes(R[:-1], -1, -2)) / dt
    out["pelvis_w"] = tuple(float(np.degrees(np.abs(w[:, k]).max())) for k in range(3))
    out["pelvis_w_t"] = tuple(float(times[0] + (np.abs(w[:, k]).argmax() + 0.5) * dt) for k in range(3))
    heading = np.unwrap(np.arctan2(R[:, 0, 2], R[:, 2, 2]))
    out["yaw_total"] = float(np.degrees(heading.max() - heading.min()))
    return out


HEADER = ("clip                 secs   roam  outside | floor: pen  @s    float p95/max | slide max  p95 | air  longest | "
          "speed m/s peak/p95: pelvis   head    hands    feet  | accel m/s2 peak/p95: pelvis  head  hands  feet | "
          "pelvis deg/s about X(pitch)  Y(yaw)  Z(roll)")


def row(n, label=None):
    f2 = lambda t: f"{t[0]:5.1f}/{t[1]:4.1f}"  # noqa: E731
    a2 = lambda t: f"{t[2]:4.0f}/{t[3]:3.0f}"  # noqa: E731
    return (f"{(label or n['clip']):18s} {n['seconds']:6.2f} {n['roam']:5.2f}m {n['out_of_2m'] * 100:4.0f}% | "
            f"{n['penetration'] * 100:6.1f}cm {n['penetration_t']:5.2f} {n['planted_float_p95'] * 100:4.1f}/{n['planted_float_max'] * 100:4.1f}cm | "
            f"{n['slide_max'] * 100:5.1f}cm {n['slide_speed_p95'] * 100:4.0f}cm/s | {n['airborne']:4.2f}s {n['airborne_longest']:4.2f}s | "
            f"{f2(n['pelvis'])} {f2(n['head'])} {f2(n['hands'])} {f2(n['feet'])} | "
            f"{a2(n['pelvis'])} {a2(n['head'])} {a2(n['hands'])} {a2(n['feet'])} | "
            f"{n['pelvis_w'][0]:5.0f} {n['pelvis_w'][1]:6.0f} {n['pelvis_w'][2]:6.0f}")


FRAME_HEADER = ("clip                 pelvis x range    pelvis z range  | body x range (fixed cam)  width | top   @s  | "
                "reach from pelvis @s | portrait 9:16 fixed: frame height for body x / for top+10% | follow: height for reach")


def frame_row(n, label=None):
    """What a portrait 9:16 frame must hold. A fixed camera at the origin must span the body's whole x range across
    its width (width = height x 9/16) and floor to top in its height; a camera that follows the pelvis left and right
    only needs twice the reach. Heights are in metres at the figure's depth, before margins."""
    x0, x1 = n["box_x"]
    fixed_w = 2 * max(-x0, x1)
    need_fixed = max(fixed_w * 16 / 9, n["top"] * 1.1)
    need_follow = max(2 * n["reach"] * 16 / 9, n["top"] * 1.1)
    return (f"{(label or n['clip']):18s} {n['roam_x'][0]:+5.2f}..{n['roam_x'][1]:+5.2f}m  {n['roam_z'][0]:+5.2f}..{n['roam_z'][1]:+5.2f}m | "
            f"{x0:+5.2f}..{x1:+5.2f}m {n['width_max']:5.2f}m | {n['top']:4.2f}m {n['top_t']:5.2f} | {n['reach']:4.2f}m {n['reach_t']:5.2f} | "
            f"{fixed_w * 16 / 9:5.2f}m / {n['top'] * 1.1:4.2f}m -> {need_fixed:4.2f}m | {need_follow:4.2f}m")


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", required=True)
    ap.add_argument("--out", help="numbers.txt")
    ap.add_argument("--json", help="the numbers as JSON too")
    ap.add_argument("--area", help="cx,cz,hx,hz,from,to: report the pelvis against this area (metres, seconds)")
    ap.add_argument("files", nargs="+")
    args = ap.parse_args(argv)
    text, every = [], {}
    fixture_body = None
    for path in args.files:
        glb = Glb(path)
        body = Body(glb)
        fixture_body = fixture_body or body
        text.append(f"== {path}  ({glb.size} bytes, clips {', '.join(a['name'] for a in glb.json['animations'])})")
        if os.path.abspath(path) != os.path.abspath(args.fixture):
            lines, ok = identity(path, args.fixture)
            text.extend("   " + x for x in lines)
            text.append(f"   identity with {os.path.basename(args.fixture)}: {'PASS' if ok else 'FAIL'}")
        text.append("   " + HEADER)
        numbers = []
        for anim in glb.json["animations"]:
            n = clip_numbers(body, anim["name"], area=[float(x) for x in args.area.split(",")] if args.area else None)
            every[f"{os.path.basename(path)}:{anim['name']}"] = n
            numbers.append(n)
            text.append("   " + row(n))
        text.append("   " + FRAME_HEADER)
        text.extend("   " + frame_row(n) for n in numbers)
        for n in numbers:
            if "area" in n:
                a = n["area"]
                text.append(f"   {n['clip']}: pelvis outside the area {a['outside'] * 100:.1f} % of the time, farthest out "
                            f"x {a['worst'][0]:.2f} z {a['worst'][1]:.2f} m at {a['worst_t']:.2f} s; pelvis x {a['x'][0]:+.2f}..{a['x'][1]:+.2f} "
                            f"z {a['z'][0]:+.2f}..{a['z'][1]:+.2f} m")
        print("\n".join(text[-(3 + 2 * len(numbers)):]), flush=True)
    text.append("")
    text.append("Columns: roam = farthest the pelvis' floor point gets from the origin; outside = share of frames the pelvis is more")
    text.append("than 1 m left or right of the origin (the camera frames about 2 m). pen = deepest vertex below y = 0 and when.")
    text.append(f"float = height of a planted foot's lowest sole vertex (planted: below {CONTACT * 100:.0f} cm and its ball slower than "
                f"{PLANTED_SPEED} m/s). slide = how far the vertex a planted foot stands on moves along the floor while it stays")
    text.append(f"within {ANCHOR * 100:.0f} cm of it, and that vertex's p95 speed. air = time with no vertex below {AIR * 100:.0f} cm, and the "
                "longest such span. Points: pelvis and head joints, the middle-finger knuckles, the balls of the feet (worse side).")
    text.append("Speeds by central difference, accelerations by second difference, at 30 fps. Pelvis angular speed about the world")
    text.append("axes X (left-right: pitch, flips), Y (vertical: spins), Z (front-back: cartwheels).")
    text.append("Frame table: pelvis x/z range = where the pelvis goes (x across the picture, z toward the camera); body x range =")
    text.append("every vertex over the clip (what a FIXED camera must hold across); width = widest single frame; top = highest")
    text.append("vertex (jumps, raised arms, flips); reach = farthest vertex left or right of the pelvis in any frame (what a camera")
    text.append("FOLLOWING the pelvis must hold either side). Portrait 9:16: the frame height in metres at the figure's depth that")
    text.append("holds the body's x range across (x 16/9) and the top with 10 % headroom; the larger is what a fixed camera needs.")
    out = "\n".join(text) + "\n"
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w") as f:
            f.write(out)
    if args.json:
        with open(args.json, "w") as f:
            json.dump(every, f, indent=1)
    print("WROTE", args.out or "(stdout only)")


if __name__ == "__main__":
    main()
