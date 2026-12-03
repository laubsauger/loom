"""The soft shell of the Inflated Suit (and the Marshmallow) for the pom-pom mirror
(projects/pom-pom-mirror/NEXT-LOOKS.md sections 9 and 10).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit.py -- \
       --fixture public/media/pom-pom-mirror/fixture.glb --out public/media/pom-pom-mirror/suit-shell.glb

    --profile pieces               the inflated suit as nine SEPARATE closed balloons (PIECES below; the
                                   command for suit-pieces.glb is in README.md)
    --profile suit | marshmallow   suit: the INFLATED suit (INFLATED below, a signed offset; the command
                                   for suit-inflated.glb: --profile suit --cell 0.012 --smooth 20
                                   --smooth-final 10 --voxel 0.02 --cleft 0.05 --out .../suit-inflated.glb);
                                   marshmallow: an offset by body part (OFFSETS below)
    --voxel V                      the final cell size in metres (default 0.021: about 9,700 vertices)

ONE closed, watertight, consistently wound skin over the fixture's REST body (its bind pose, which is
the groom frame every look writes in: metres, +Y up, facing +Z, its left +X, soles on y = 0), so a
kernel binds each vertex to whichever body is wired through `canon`. Made as an OFFSET SURFACE:

  1. a thickness per body part (OFFSETS), blended by the skin weights and smoothed over the skin so
     one part's runs into the next without a step;
  2. on a grid of --cell (8 mm) cells round the body, each cell's distance to the skin (to points
     spread over every triangle) less the thickness there; what a flood fill from the grid's edge
     reaches through cells further from the skin than their thickness is OUTSIDE the suit, all the
     rest is inside, so every pocket the outside cannot reach (between the fingers, the armpits,
     the crotch, under the chin) is filled, and cells below the floor are outside (flat soles on
     y = 0, as the floor will press them);
  3. the zero crossing as a mesh (surface nets), then Taubin smoothing (no shrinking): the face a
     dome, the fused fingers a rounded mitten; the trunk faired again at a wide scale (--fair-radius),
     so the chest is round and not the pectorals and sternum under 7 cm of suit;
  4. a voxel remesh at --voxel to the density the solver runs at, triangulated, smoothed a little,
     the largest piece kept (a voxel remesh can leave a crumb).

The file holds one object `suit` (or `marshmallow`) with POSITION, NORMAL (outward) and TEXCOORD_0,
which is not a texture coordinate: u is the vertex's OWN-LIMB MASK, the limb colliders (the 13
capsules of the strip solver: 0, 1 torso, 2 head, 3, 4 upper arm L, R, 5, 6 forearm and hand L, R,
7, 8 thigh L, R, 9, 10 shin L, R, 11, 12 foot L, R) whose part of the skin lies under the vertex, one
bit each, from the skin weights of the 8 nearest body vertices; v is its part (PARTS below, for paint).
The solver holds a vertex off its own limbs no further than its rest place and off every other limb
by its thickness. No vertex is split (no UV seams, no hard edges), so the file's vertex order is the
mesh's and the one-ring is whole. Deterministic: no random numbers; the same inputs give the same bytes.
"""
import argparse
import json
import os
import struct
import sys

import bmesh
import bpy
import numpy as np
from mathutils.kdtree import KDTree

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

# Parts, by the fixture's bones (MPFB game_engine rig).
PARTS = ["torso", "neck", "head", "upperarm", "lowerarm", "hand", "thigh", "calf", "foot"]
# Thickness over the body per part, metres. Suit: 4 to 8 cm, most on torso and thighs, least on the
# hands and head (NEXT-LOOKS.md 9); the upper arm and the torso together under 12 cm, so the armpit's
# fill (where the two thicknesses meet in the rest pose) ends above the elbow and does not hang from a
# raised arm like a wing. Marshmallow: 8 to 14 cm, chunky (10).
OFFSETS = {
    "marshmallow": {"torso": 0.13, "neck": 0.1, "head": 0.07, "upperarm": 0.1, "lowerarm": 0.09,
                    "hand": 0.06, "thigh": 0.12, "calf": 0.1, "foot": 0.06},
}
# THE INFLATED SUIT (the owner's reference, 2026-12-02): thighs, calves, upper arms, forearms and the
# trunk inflated far beyond the body, as pear-shaped bulges tapering to true ankles and wrists and
# pinched at the knees and elbows (a bent knee folds two bulges together, not one into the other); the
# head, hands and feet left as the TRUE BODY (no smoothing anywhere): there the shell lies a few
# millimetres INSIDE the skin, hidden, so the body drawn in gold is what shows. Thickness per part as
# (position along the part's bone from its first joint, 0..1; metres) pairs, linear between them; the
# bones run between the fixture's rest joints (CANON).
INFLATED = {
    "torso": [(0.0, 0.11), (0.45, 0.13), (0.8, 0.11), (1.0, 0.045)],
    "neck": [(0.0, 0.035), (0.12, 0.015), (0.24, 0.0), (1.0, -0.01)],
    "head": [(0.0, -0.01), (1.0, -0.01)],
    "upperarm": [(0.0, 0.11), (0.5, 0.14), (0.85, 0.09), (1.0, 0.06)],
    "lowerarm": [(0.0, 0.06), (0.2, 0.075), (0.45, 0.085), (0.7, 0.045), (0.9, 0.008), (1.0, -0.004)],
    "hand": [(0.0, -0.006), (1.0, -0.006)],
    "thigh": [(0.0, 0.16), (0.35, 0.2), (0.85, 0.1), (1.0, 0.06)],
    "calf": [(0.0, 0.06), (0.15, 0.08), (0.4, 0.13), (0.72, 0.055), (0.9, 0.01), (1.0, -0.004)],
    "foot": [(0.0, -0.006), (1.0, -0.006)],
}
# The groom frame's joints (kernel_suit_bind's CANON): shoulder L, R; hip L, R; neck; crown; elbow L,
# R; wrist L, R; knee L, R; ankle L, R.
CANON = [(0.1959, 1.3833, 0.0198), (-0.1959, 1.3833, 0.0198), (0.1428, 0.9468, -0.0183), (-0.1428, 0.9468, -0.0183),
         (-0.0030, 1.4978, 0.0298), (0.0000, 1.7500, 0.0615), (0.3475, 1.2040, 0.0259), (-0.3475, 1.2040, 0.0259),
         (0.4898, 1.0777, 0.2075), (-0.4898, 1.0777, 0.2075), (0.1624, 0.5064, 0.0299), (-0.1624, 0.5064, 0.0299),
         (0.2016, 0.0751, 0.0169), (-0.2016, 0.0751, 0.0169)]
# Each part's bone, by side (0 left, 1 right): (first joint, last joint); 14 is the hips' middle.
BONE_OF = {"torso": (14, 4), "neck": (4, 5), "head": (4, 5), "upperarm": (0, 6), "lowerarm": (6, 8), "hand": (8, 8),
           "thigh": (2, 10), "calf": (10, 12), "foot": (12, 12)}
# The sides a crease keeps apart: 0 the trunk, 1, 2 the arms, 3, 4 the legs. Only the legs: the two
# thighs are two balloons pressed together; the trunk, arms and thighs flow into one another as the
# reference's do (a belly over the thighs, shoulders over the arms).
GROUP_OF = {"torso": 0, "neck": 0, "head": 0, "upperarm": 1, "lowerarm": 1, "hand": 1, "thigh": 3, "calf": 3, "foot": 3}
CLEFTS = [(3, 4)]
# THE SUIT AS SEPARATE BALLOONS (--profile pieces; owner, 2026-12-02: one continuous shell filled the
# armpits and the crotch and stretched into webs between the limbs). Nine closed pieces, each over its
# own part of the skin: (name, the parts whose skin it covers, side, its part for v, its capsule bit for
# u). The head, hands and feet have none: the true body shows there, and each piece's thickness tapers
# to nothing into it (INFLATED). A piece reaches Overlap past the middle between its skin and its
# neighbour's, with its rim rounded over Round, so neighbours press into one another at a joint and no
# gap opens; nothing joins one limb to another or to the trunk.
PIECES = [("trunk", ("torso", "neck"), "", 0, 0), ("upperarm_l", ("upperarm",), "_l", 3, 3), ("upperarm_r", ("upperarm",), "_r", 3, 4),
          ("forearm_l", ("lowerarm",), "_l", 4, 5), ("forearm_r", ("lowerarm",), "_r", 4, 6), ("thigh_l", ("thigh",), "_l", 6, 7),
          ("thigh_r", ("thigh",), "_r", 6, 8), ("calf_l", ("calf",), "_l", 7, 9), ("calf_r", ("calf",), "_r", 7, 10)]


def part_of(bone):
    side = bone[-2:] if bone.endswith(("_l", "_r")) else ""
    base = bone[:-2] if side else bone
    if base in ("Root", "pelvis", "spine_01", "spine_02", "spine_03", "clavicle"):
        return "torso", side
    if base == "neck_01":
        return "neck", side
    if base == "head":
        return "head", side
    if base == "upperarm":
        return "upperarm", side
    if base == "lowerarm":
        return "lowerarm", side
    if base in ("thigh",):
        return "thigh", side
    if base in ("calf",):
        return "calf", side
    if base in ("foot", "ball"):
        return "foot", side
    return "hand", side  # hand_* and every finger bone


def capsules_of(bone):
    """The limb colliders (bits) a bone's skin lies against."""
    part, side = part_of(bone)
    s = 0 if side == "_l" else 1
    if bone.startswith("clavicle"):
        return [0, 1, 3 + s]
    return {"torso": [0, 1], "neck": [0, 1, 2], "head": [2], "upperarm": [3 + s], "lowerarm": [5 + s],
            "hand": [5 + s], "thigh": [7 + s], "calf": [9 + s], "foot": [11 + s, 9 + s]}[part]


def read_fixture(path):
    glb = Glb(path)
    mesh = glb.json["meshes"][0]["primitives"][0]
    attributes = mesh["attributes"]
    positions = glb.accessor(attributes["POSITION"]).astype(np.float64)
    normals = glb.accessor(attributes["NORMAL"]).astype(np.float64)
    triangles = glb.accessor(mesh["indices"]).reshape(-1, 3).astype(np.int64)
    joints = glb.accessor(attributes["JOINTS_0"]).astype(np.int64)
    weights = glb.accessor(attributes["WEIGHTS_0"]).astype(np.float64)
    skin = glb.json["skins"][0]
    names = [glb.json["nodes"][j]["name"] for j in skin["joints"]]
    return positions, normals, triangles, joints, weights, names


def neighbours(count, triangles):
    a = np.concatenate([triangles[:, 0], triangles[:, 1], triangles[:, 2]])
    b = np.concatenate([triangles[:, 1], triangles[:, 2], triangles[:, 0]])
    pairs = np.unique(np.stack([np.concatenate([a, b]), np.concatenate([b, a])], 1), axis=0)
    return pairs[:, 0], pairs[:, 1], np.bincount(pairs[:, 0], minlength=count).astype(np.float64)


def average(values, src, dst, valence):
    total = np.zeros_like(values)
    np.add.at(total, src, values[dst])
    return total / np.maximum(valence, 1.0).reshape((-1,) + (1,) * (values.ndim - 1))


def taubin(positions, triangles, iterations, lam=0.5, mu=-0.53, weight=None):
    """Taubin's lambda/mu smoothing (no shrinking); weight (0..1 per vertex) scales it locally."""
    src, dst, valence = neighbours(len(positions), triangles)
    w = np.ones((len(positions), 1)) if weight is None else weight.reshape(-1, 1)
    p = positions.copy()
    for _ in range(iterations):
        p = p + lam * w * (average(p, src, dst, valence) - p)
        p = p + mu * w * (average(p, src, dst, valence) - p)
    return p


def skin_samples(positions, triangles, thickness):
    """Points spread over every triangle (corners, edge middles, centre) with the thickness there."""
    p0, p1, p2 = (positions[triangles[:, k]] for k in range(3))
    t0, t1, t2 = (thickness[triangles[:, k]] for k in range(3))
    points = [positions, (p0 + p1) / 2, (p1 + p2) / 2, (p2 + p0) / 2, (p0 + p1 + p2) / 3]
    values = [thickness, (t0 + t1) / 2, (t1 + t2) / 2, (t2 + t0) / 2, (t0 + t1 + t2) / 3]
    return np.concatenate(points), np.concatenate(values)


def kd(points):
    tree = KDTree(len(points))
    for i, p in enumerate(points):
        tree.insert(p, i)
    tree.balance()
    return tree


def joint(k):
    if k == 14:
        return (np.array(CANON[2]) + np.array(CANON[3])) / 2
    return np.array(CANON[k])


def inflated_thickness(positions, joints, weights, names):
    """Each skin vertex's thickness from INFLATED, by the bones that move it (skin weights)."""
    count = len(positions)
    total = np.zeros(count)
    for k in range(4):
        values = np.zeros(count)
        for b, name in enumerate(names):
            pick = joints[:, k] == b
            if not pick.any():
                continue
            part, side = part_of(name)
            first, last = BONE_OF[part]
            offset = 1 if side == "_r" and first < 14 and first not in (4, 5) else 0
            a = joint(first + offset if first < 14 and part not in ("torso", "neck", "head") else first)
            e = joint(last + offset if part not in ("torso", "neck", "head") else last)
            ab = e - a
            span = float(ab @ ab)
            along = np.clip(((positions[pick] - a) @ ab) / span, 0.0, 1.0) if span > 1e-9 else np.zeros(int(pick.sum()))
            xs, ys = zip(*INFLATED[part])
            values[pick] = np.interp(along, xs, ys)
        total += weights[:, k] * values
    return total / np.maximum(weights.sum(1), 1e-9)


def inflated_field(points, values, normals, groups, cell, reach, cleft, clefts=None, arm_top=None):
    """The suit's field (positive inside): the thickness less the SIGNED distance to the skin (the sign
    from the nearest sample's normal), so a negative thickness is inside the body; and where the shells
    of two sides (CLEFTS) would both reach, a slot along the middle between their skins (|d1 - d2| under
    half the Cleft), so the thighs are two balloons pressed together, not one, and each limb's bulge
    meets the trunk's in a crease."""
    lo = points.min(0) - reach
    hi = points.max(0) + reach
    dims = np.ceil((hi - lo) / cell).astype(int) + 1
    tree = kd(points)
    sides = [np.flatnonzero(groups == g) for g in range(5)]
    trees = [kd(points[idx]) if len(idx) else None for idx in sides]
    xs, ys, zs = (lo[a] + cell * np.arange(dims[a]) for a in range(3))
    field = np.empty(dims)
    for i, x in enumerate(xs):
        for j, y in enumerate(ys):
            for k, z in enumerate(zs):
                here = np.array((x, y, z))
                co, index, distance = tree.find(here)
                sign = 1.0 if float((here - np.array(co)) @ normals[index]) >= 0.0 else -1.0
                f = values[index] - sign * distance
                if f > -cell and sign > 0.0:
                    nearest = {}
                    for g in range(5):
                        if trees[g] is not None:
                            c, n, d = trees[g].find(here)
                            nearest[g] = (sides[g][n], d)
                    mine = groups[index]
                    for g1, g2 in (CLEFTS if clefts is None else clefts):
                        if mine not in (g1, g2):
                            continue
                        # A trunk and arm slot only below Arm Top: over the shoulder the two flow into
                        # one another, and only the armpit is kept apart.
                        if arm_top is not None and 0 in (g1, g2) and y > arm_top:
                            continue
                        i1, d1 = nearest[g1]
                        i2, d2 = nearest[g2]
                        t1, t2 = values[i1], values[i2]
                        if t1 <= 0 or t2 <= 0 or d1 > t1 + cleft or d2 > t2 + cleft:
                            continue
                        # Where both shells would reach: a V crease along the middle between the two
                        # skins (two round balloons pressed together meet in a crease, not a flat cut).
                        f = min(f, 0.5 * abs(d1 - d2) - 0.1 * cleft)
                field[i, j, k] = f
    field = np.minimum(field, ys.reshape(1, -1, 1))
    return field, lo


def piece_field(points, values, normals, mine, cell, reach, overlap, round_k):
    """One piece's field (positive inside): its balloon (the thickness of ITS skin less the signed
    distance to its skin) cut where the other skin is nearer than its own by more than twice Overlap
    (inside the body that cut is the piece's closing wall, hidden in the body or in its neighbour), the
    cut's rim rounded over Round; cells below the floor outside."""
    own = np.flatnonzero(mine)
    rest = np.flatnonzero(~mine)
    tree, other = kd(points[own]), kd(points[rest])
    lo = points[own].min(0) - reach
    hi = points[own].max(0) + reach
    dims = np.ceil((hi - lo) / cell).astype(int) + 1
    xs, ys, zs = (lo[a] + cell * np.arange(dims[a]) for a in range(3))
    field = np.empty(dims)
    for i, x in enumerate(xs):
        for j, y in enumerate(ys):
            for k, z in enumerate(zs):
                here = np.array((x, y, z))
                co, n, d = tree.find(here)
                index = own[n]
                sign = 1.0 if float((here - np.array(co)) @ normals[index]) >= 0.0 else -1.0
                f = values[index] - sign * d
                if f > -2.0 * cell:
                    _c, _n, d_other = other.find(here)
                    cut = 0.5 * (d_other - d) + overlap
                    h = max(round_k - abs(f - cut), 0.0) / round_k
                    f = min(f, cut) - h * h * round_k * 0.25
                field[i, j, k] = f
    field = np.minimum(field, ys.reshape(1, -1, 1))
    return field, lo


def offset_field(points, values, cell, reach):
    """The suit's field on a grid: negative outside, positive inside (see the module's step 2)."""
    lo = points.min(0) - reach
    hi = points.max(0) + reach
    dims = np.ceil((hi - lo) / cell).astype(int) + 1
    tree = kd(points)
    xs, ys, zs = (lo[a] + cell * np.arange(dims[a]) for a in range(3))
    field = np.empty(dims)
    for i, x in enumerate(xs):
        for j, y in enumerate(ys):
            for k, z in enumerate(zs):
                _co, index, distance = tree.find((x, y, z))
                f = values[index] - distance
                field[i, j, k] = f
    # Outside: what the grid's edge reaches through cells further from the skin than their thickness.
    open_cells = field < 0
    outside = np.zeros(dims, bool)
    outside[0, :, :] = outside[-1, :, :] = outside[:, 0, :] = outside[:, -1, :] = outside[:, :, 0] = outside[:, :, -1] = True
    outside &= open_cells
    while True:
        grown = outside.copy()
        grown[1:] |= outside[:-1]
        grown[:-1] |= outside[1:]
        grown[:, 1:] |= outside[:, :-1]
        grown[:, :-1] |= outside[:, 1:]
        grown[:, :, 1:] |= outside[:, :, :-1]
        grown[:, :, :-1] |= outside[:, :, 1:]
        grown &= open_cells
        if (grown == outside).all():
            break
        outside = grown
    field = np.where(outside, field, np.maximum(field, 0.25 * cell))
    # The floor: below y = 0 is outside.
    field = np.minimum(field, ys.reshape(1, -1, 1))
    return field, lo


def surface_nets(field, lo, cell):
    """The zero crossing of the field as a quad mesh (triangulated), wound outward."""
    inside = field > 0
    nx, ny, nz = field.shape
    # A vertex in every cube whose corners differ: the mean of its edges' crossings.
    corners = [(a, b, c) for a in (0, 1) for b in (0, 1) for c in (0, 1)]
    edges = [(u, v) for u in range(8) for v in range(u + 1, 8) if sum(abs(corners[u][k] - corners[v][k]) for k in range(3)) == 1]
    cube = [field[a:nx - 1 + a, b:ny - 1 + b, c:nz - 1 + c] for (a, b, c) in corners]
    total = np.zeros(cube[0].shape + (3,))
    count = np.zeros(cube[0].shape)
    for u, v in edges:
        fu, fv = cube[u], cube[v]
        crossing = (fu > 0) != (fv > 0)
        t = np.where(crossing, fu / np.where(crossing, fu - fv, 1.0), 0.0)
        point = np.array(corners[u], float) + t[..., None] * (np.array(corners[v], float) - np.array(corners[u], float))
        total += np.where(crossing[..., None], point, 0.0)
        count += crossing
    has = count > 0
    index = -np.ones(cube[0].shape, np.int64)
    index[has] = np.arange(int(has.sum()))
    cells = np.argwhere(has)
    positions = lo + cell * (cells + total[has] / count[has][:, None])
    quads = []
    # A quad round every grid edge whose ends differ, joining the four cubes that share it.
    for axis in range(3):
        a, b = [k for k in range(3) if k != axis]
        sl0 = [slice(None)] * 3
        sl1 = [slice(None)] * 3
        sl0[axis] = slice(0, field.shape[axis] - 1)
        sl1[axis] = slice(1, field.shape[axis])
        flips = inside[tuple(sl0)] != inside[tuple(sl1)]
        for e in np.argwhere(flips):
            if e[a] == 0 or e[b] == 0 or e[a] >= field.shape[a] - 1 or e[b] >= field.shape[b] - 1:
                continue
            ring = []
            for da, db in ((-1, -1), (0, -1), (0, 0), (-1, 0)):
                c = list(e)
                c[a] += da
                c[b] += db
                ring.append(index[tuple(c)])
            if not inside[tuple(e)]:  # outside at the low end: the surface faces -axis
                ring = ring[::-1]
            if axis == 1:  # (a, b) = (x, z) is a left-handed pair seen along +y
                ring = ring[::-1]
            quads.append(ring)
    quads = np.array(quads, np.int64)
    triangles = np.concatenate([quads[:, [0, 1, 2]], quads[:, [0, 2, 3]]])
    return positions, triangles


def fair(positions, weight, radius, iterations, lam=0.5, mu=-0.53):
    """Taubin's lambda/mu steps with a WIDE kernel (a Gaussian average over Radius, not the one-ring),
    weighted per vertex: a low-pass that takes out shapes many cells across (the pectorals and the
    sternum under 7 cm of suit) and keeps the volume, where the one-ring kernel only takes out cells."""
    moving = np.flatnonzero(weight > 1e-3)
    p = positions.copy()
    for _ in range(iterations):
        for step in (lam, mu):
            tree = KDTree(len(p))
            for i, q in enumerate(p):
                tree.insert(q, i)
            tree.balance()
            target = p.copy()
            for i in moving:
                found = tree.find_range(p[i], radius)
                idx = np.array([f[1] for f in found])
                d = np.array([f[2] for f in found])
                w = np.exp(-(d / (0.5 * radius)) ** 2)
                target[i] = (p[idx] * w[:, None]).sum(0) / w.sum()
            p = p + step * weight[:, None] * (target - p)
    return p


def to_object(name, positions, triangles):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in positions], [], [tuple(int(i) for i in t) for t in triangles])
    me.update()
    obj = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def voxel_remesh(obj, size):
    mod = obj.modifiers.new("remesh", "REMESH")
    mod.mode = "VOXEL"
    mod.voxel_size = size
    mod.adaptivity = 0.0
    mod.use_smooth_shade = True
    depsgraph = bpy.context.evaluated_depsgraph_get()
    evaluated = obj.evaluated_get(depsgraph)
    bm = bmesh.new()
    bm.from_mesh(evaluated.to_mesh())
    evaluated.to_mesh_clear()
    obj.modifiers.remove(mod)
    # The largest connected piece only.
    bm.verts.ensure_lookup_table()
    seen = set()
    pieces = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack, piece = [v], []
        seen.add(v.index)
        while stack:
            u = stack.pop()
            piece.append(u)
            for e in u.link_edges:
                w = e.other_vert(u)
                if w.index not in seen:
                    seen.add(w.index)
                    stack.append(w)
        pieces.append(piece)
    pieces.sort(key=len, reverse=True)
    for piece in pieces[1:]:
        bmesh.ops.delete(bm, geom=piece, context="VERTS")
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bm.verts.ensure_lookup_table()
    bm.verts.index_update()
    positions = np.array([v.co[:] for v in bm.verts], dtype=np.float64)
    triangles = np.array([[v.index for v in f.verts] for f in bm.faces], dtype=np.int64)
    bm.free()
    return positions, triangles, len(pieces) - 1


def check(positions, triangles):
    """Closed, manifold, consistently wound, outward: every edge in exactly two triangles, once each
    way; the signed volume positive. Returns (genus, volume, area)."""
    a = np.concatenate([triangles[:, 0], triangles[:, 1], triangles[:, 2]])
    b = np.concatenate([triangles[:, 1], triangles[:, 2], triangles[:, 0]])
    directed = set(zip(a.tolist(), b.tolist()))
    if len(directed) != len(a):
        raise SystemExit("suit.py: a directed edge appears twice (inconsistent winding or non-manifold)")
    for u, v in directed:
        if (v, u) not in directed:
            raise SystemExit(f"suit.py: edge {u}-{v} has one triangle (not closed)")
    edges = len(directed) // 2
    euler = len(positions) - edges + len(triangles)
    p0, p1, p2 = (positions[triangles[:, k]] for k in range(3))
    volume = float(np.einsum("ij,ij->i", p0, np.cross(p1, p2)).sum() / 6.0)
    area = float(np.linalg.norm(np.cross(p1 - p0, p2 - p0), axis=1).sum() / 2.0)
    if volume <= 0:
        raise SystemExit("suit.py: the skin is wound inward")
    return (2 - euler) // 2, volume, area


def vertex_normals(positions, triangles):
    p0, p1, p2 = (positions[triangles[:, k]] for k in range(3))
    face = np.cross(p1 - p0, p2 - p0)
    n = np.zeros_like(positions)
    for k in range(3):
        np.add.at(n, triangles[:, k], face)
    return n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)


def write_glb(path, name, positions, normals, texcoords, triangles):
    pos = positions.astype("<f4")
    nor = normals.astype("<f4")
    tex = texcoords.astype("<f4")
    idx = triangles.astype("<u4").reshape(-1)
    blobs = [pos.tobytes(), nor.tobytes(), tex.tobytes(), idx.tobytes()]
    views, offset = [], 0
    for k, blob in enumerate(blobs):
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(blob), "target": 34963 if k == 3 else 34962})
        offset += (len(blob) + 3) // 4 * 4
    binary = b"".join(blob + b"\0" * ((4 - len(blob) % 4) % 4) for blob in blobs)
    count = len(pos)
    gltf = {
        "asset": {"version": "2.0", "generator": "tools/blender/pom-pom-mirror/suit.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": name, "mesh": 0}],
        "meshes": [{"name": name, "primitives": [{"attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2}, "indices": 3, "mode": 4}]}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": count, "type": "VEC3",
             "min": [float(x) for x in pos.min(0)], "max": [float(x) for x in pos.max(0)]},
            {"bufferView": 1, "componentType": 5126, "count": count, "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": count, "type": "VEC2"},
            {"bufferView": 3, "componentType": 5125, "count": int(idx.size), "type": "SCALAR"},
        ],
        "bufferViews": views,
        "buffers": [{"byteLength": len(binary)}],
    }
    text = json.dumps(gltf, separators=(",", ":")).encode()
    text += b" " * ((4 - len(text) % 4) % 4)
    total = 12 + 8 + len(text) + 8 + len(binary)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(text), b"JSON") + text)
        f.write(struct.pack("<I4s", len(binary), b"BIN\0") + binary)


def sample_field(field, lo, cell, points):
    """The field at points, trilinear; outside the grid, far outside (-1)."""
    g = (points - lo) / cell
    i0 = np.floor(g).astype(int)
    t = g - i0
    shape = np.array(field.shape)
    inside = np.all((i0 >= 0) & (i0 + 1 < shape), axis=1)
    out = -np.ones(len(points))
    i0, t = i0[inside], t[inside]
    total = np.zeros(len(i0))
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                w = (t[:, 0] if dx else 1 - t[:, 0]) * (t[:, 1] if dy else 1 - t[:, 1]) * (t[:, 2] if dz else 1 - t[:, 2])
                total += w * field[i0[:, 0] + dx, i0[:, 1] + dy, i0[:, 2] + dz]
    out[inside] = total
    return out


def build_pieces(args, positions, normals, triangles, joints, weights, names):
    """--profile pieces: the nine balloons of PIECES, each closed and genus 0, in PIECES order in one
    object `suit` (u: the piece's capsule bit, trunk 0; v: its part)."""
    count = len(positions)
    src, dst, valence = neighbours(count, triangles)
    thickness = inflated_thickness(positions, joints, weights, names)
    for _ in range(40):
        thickness = 0.5 * thickness + 0.5 * average(thickness, src, dst, valence)
    top = [part_of(names[int(joints[v, int(np.argmax(weights[v]))])]) for v in range(count)]
    piece_of = np.array([next((i for i, (_n, parts, side, _p, _b) in enumerate(PIECES) if part in parts and (side == "" or side == s)), -1)
                         for part, s in top])
    points, values = skin_samples(positions, triangles, thickness)
    sample_normals, _ = skin_samples(normals, triangles, np.zeros(count))
    sample_normals /= np.maximum(np.linalg.norm(sample_normals, axis=1, keepdims=True), 1e-9)
    p0 = piece_of[triangles[:, 0]]
    sample_piece = np.concatenate([piece_of, p0, p0, p0, p0])
    reach = max(v for pts in INFLATED.values() for _, v in pts) + 3 * args.cell
    all_positions, all_triangles, texcoords, report_pieces, fields = [], [], [], [], []
    base = 0
    for index, (name, _parts, _side, part, bit) in enumerate(PIECES):
        field, lo = piece_field(points, values, sample_normals, sample_piece == index, args.cell, reach, args.overlap, args.round)
        fields.append((field, lo))
        nets, nets_triangles = surface_nets(field, lo, args.cell)
        fused, fused_triangles, _ = voxel_remesh(to_object(name + "_nets", nets, nets_triangles), args.cell)
        rounded = taubin(fused, fused_triangles, args.smooth)
        shell, shell_triangles, crumbs = voxel_remesh(to_object(name, rounded, fused_triangles), args.voxel)
        shell = taubin(shell, shell_triangles, args.smooth_final)
        genus, volume, area = check(shell, shell_triangles)
        if genus != 0:
            raise SystemExit(f"suit.py: piece {name} has genus {genus}")
        all_positions.append(shell)
        all_triangles.append(shell_triangles + base)
        texcoords.append(np.tile([float(1 << bit) if bit else 3.0, float(part)], (len(shell), 1)))
        report_pieces.append({"piece": name, "first": base, "vertices": len(shell), "volume_m3": round(volume, 5),
                              "area_m2": round(area, 4), "crumbs_dropped": crumbs})
        base += len(shell)
    # Hidden at rest: a vertex more than 5 mm inside another piece in the rest pose (a joint's
    # overlap, the thighs pressed together) is marked in v (its part + 0.25), so the solver neither
    # presses it nor presses against it: that overlap is the design, not a collision.
    texcoords = np.concatenate(texcoords)
    piece_of_vertex = np.concatenate([np.full(len(p), i) for i, p in enumerate(all_positions)])
    shell = np.concatenate(all_positions)
    hidden = np.zeros(len(shell), bool)
    for index, (field, lo) in enumerate(fields):
        others = piece_of_vertex != index
        hidden[others] |= sample_field(field, lo, args.cell, shell[others]) > 0.005
    texcoords[hidden, 1] += 0.25
    shell_triangles = np.concatenate(all_triangles)
    write_glb(args.out, "suit", shell, vertex_normals(shell, shell_triangles), texcoords, shell_triangles)
    centre = (shell.min(0) + shell.max(0)) / 2
    radius = float(np.linalg.norm(shell - centre, axis=1).max())
    print("SUIT " + json.dumps({"file": args.out, "object": "suit", "vertices": len(shell), "triangles": len(shell_triangles),
                                "bounds": f"{centre[0]:.4f},{centre[1]:.4f},{centre[2]:.4f},{radius:.4f}",
                                "lowest_y": round(float(shell[:, 1].min()), 4), "hidden_at_rest": int(hidden.sum()), "pieces": report_pieces}))


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", default="public/media/pom-pom-mirror/fixture.glb")
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-shell.glb")
    ap.add_argument("--profile", default="suit", choices=sorted(OFFSETS) + ["suit", "pieces"])
    ap.add_argument("--overlap", type=float, default=0.03)
    ap.add_argument("--round", type=float, default=0.03)
    ap.add_argument("--voxel", type=float, default=0.021)
    ap.add_argument("--cell", type=float, default=0.008)
    ap.add_argument("--smooth", type=int, default=90)
    ap.add_argument("--smooth-extremities", type=int, default=150)
    ap.add_argument("--smooth-final", type=int, default=20)
    ap.add_argument("--fair", type=int, default=6)
    ap.add_argument("--fair-radius", type=float, default=0.09)
    ap.add_argument("--cleft", type=float, default=0.04)
    ap.add_argument("--arm-cleft-top", type=float, default=None, help="marshmallow: the height (groom frame) above which a trunk and arm cleft stops")
    ap.add_argument("--clefts", default="", help="marshmallow: the sides kept apart by a slot, e.g. 0-1,0-2,3-4 (trunk and each arm, the legs)")
    args = ap.parse_args(argv)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)

    positions, normals, triangles, joints, weights, names = read_fixture(args.fixture)
    count = len(positions)
    if args.profile == "pieces":
        return build_pieces(args, positions, normals, triangles, joints, weights, names)
    inflated = args.profile == "suit"
    src, dst, valence = neighbours(count, triangles)
    clefts = [tuple(int(g) for g in pair.split("-")) for pair in args.clefts.split(",") if pair.strip()]
    if not inflated and clefts:
        # MARSHMALLOW WITH CLEFTS: the offset by body part, as below, but each pair of sides in
        # --clefts kept apart by a slot along the middle between their skins (inflated_field's crease),
        # so the arms are not fused to the trunk nor the thighs to each other: each is its own round
        # bulge, joined only where the body's own skin joins (over the shoulder, at the armpit and the
        # crotch), and a raised arm or a wide stance opens a crease instead of stretching a fill.
        offsets = OFFSETS[args.profile]
        thickness = np.zeros(count)
        for k in range(4):
            thickness += weights[:, k] * np.array([offsets[part_of(n)[0]] for n in names])[joints[:, k]]
        thickness /= np.maximum(weights.sum(1), 1e-9)
        for _ in range(60):
            thickness = 0.5 * thickness + 0.5 * average(thickness, src, dst, valence)
        group = np.array([GROUP_OF[part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[0]] +
                          (1 if part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[1] == "_r" and
                           GROUP_OF[part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[0]] > 0 else 0)
                          for v in range(count)])
        points, values = skin_samples(positions, triangles, thickness)
        sample_normals, _ = skin_samples(normals, triangles, np.zeros(count))
        sample_normals /= np.maximum(np.linalg.norm(sample_normals, axis=1, keepdims=True), 1e-9)
        g0 = group[triangles[:, 0]]
        groups = np.concatenate([group, g0, g0, g0, g0])
        field, lo = inflated_field(points, values, sample_normals, groups, args.cell, max(offsets.values()) + 3 * args.cell, args.cleft, clefts, args.arm_cleft_top)
    elif inflated:
        thickness = inflated_thickness(positions, joints, weights, names)
        for _ in range(40):
            thickness = 0.5 * thickness + 0.5 * average(thickness, src, dst, valence)
        group = np.array([GROUP_OF[part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[0]] +
                          (1 if part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[1] == "_r" and
                           GROUP_OF[part_of(names[int(joints[v, int(np.argmax(weights[v]))])])[0]] > 0 else 0)
                          for v in range(count)])
        points, values = skin_samples(positions, triangles, thickness)
        sample_normals, _ = skin_samples(normals, triangles, np.zeros(count))
        sample_normals /= np.maximum(np.linalg.norm(sample_normals, axis=1, keepdims=True), 1e-9)
        g0 = group[triangles[:, 0]]
        groups = np.concatenate([group, g0, g0, g0, g0])
        field, lo = inflated_field(points, values, sample_normals, groups, args.cell, max(v for pts in INFLATED.values() for _, v in pts) + 3 * args.cell, args.cleft)
    else:
        offsets = OFFSETS[args.profile]
        # 1. Thickness per body vertex from its skin weights, smoothed over the skin.
        thickness = np.zeros(count)
        for k in range(4):
            thickness += weights[:, k] * np.array([offsets[part_of(n)[0]] for n in names])[joints[:, k]]
        thickness /= np.maximum(weights.sum(1), 1e-9)
        for _ in range(60):
            thickness = 0.5 * thickness + 0.5 * average(thickness, src, dst, valence)
        # 2. The offset field and its outside.
        points, values = skin_samples(positions, triangles, thickness)
        field, lo = offset_field(points, values, args.cell, max(offsets.values()) + 3 * args.cell)
    # 3. Its surface, smoothed, 4. remeshed to the solver's density.
    nets, nets_triangles = surface_nets(field, lo, args.cell)
    fused, fused_triangles, crumbs1 = voxel_remesh(to_object("nets", nets, nets_triangles), args.cell)
    rounded = taubin(fused, fused_triangles, args.smooth)
    # The face and the hands smoothed further (a dome, a mitten), by how much of the skin under each
    # vertex is head or hand.
    near = KDTree(count)
    for i, p in enumerate(positions):
        near.insert(p, i)
    near.balance()
    head_or_hand = np.array([PARTS.index(part_of(n)[0]) in (PARTS.index("head"), PARTS.index("hand")) for n in names], float)
    share = np.zeros(count)
    for k in range(4):
        share += weights[:, k] * head_or_hand[joints[:, k]]
    share /= np.maximum(weights.sum(1), 1e-9)
    local = np.array([share[near.find(p)[1]] for p in rounded])
    if not inflated:
        rounded = taubin(rounded, fused_triangles, args.smooth_extremities, weight=np.clip(local, 0.0, 1.0))
    shell, shell_triangles, crumbs2 = voxel_remesh(to_object("rounded", rounded, fused_triangles), args.voxel)
    # The voxel remesh leaves its vertices a little off the smooth surface (a jitter a few tenths of a
    # millimetre deep, which a gold mirror shows as ragged highlight edges): smoothed out here.
    shell = taubin(shell, shell_triangles, args.smooth_final)
    # The trunk faired at a wide scale: an inflated suit is round over the chest and belly, and the
    # pectorals and sternum carried through the offset read on a gold mirror as a scalloped edge to
    # every highlight across the shoulders.
    trunk = np.array([part_of(n)[0] in ("torso", "neck") for n in names], float)
    trunk_share = np.zeros(count)
    for k in range(4):
        trunk_share += weights[:, k] * trunk[joints[:, k]]
    trunk_share /= np.maximum(weights.sum(1), 1e-9)
    if not inflated:
        shell = fair(shell, np.array([trunk_share[near.find(p)[1]] for p in shell]) ** 2, args.fair_radius, args.fair)
    genus, volume, area = check(shell, shell_triangles)
    shell_normals = vertex_normals(shell, shell_triangles)

    # Own limbs and part per shell vertex, from the 8 nearest body vertices' skin weights.
    tree = KDTree(count)
    for i, p in enumerate(positions):
        tree.insert(p, i)
    tree.balance()
    bone_bits = [sum(1 << c for c in capsules_of(n)) for n in names]
    bone_part = [PARTS.index(part_of(n)[0]) for n in names]
    texcoords = np.zeros((len(shell), 2))
    depth = np.zeros(len(shell))
    for i, p in enumerate(shell):
        found = tree.find_n(p, 8)
        depth[i] = found[0][2]
        share = {}
        parts = np.zeros(len(PARTS))
        for _co, j, _d in found:
            for k in range(4):
                w = float(weights[j, k])
                if w <= 0.0:
                    continue
                bone = int(joints[j, k])
                share[bone_bits[bone]] = share.get(bone_bits[bone], 0.0) + w
                parts[bone_part[bone]] += w
        total = sum(share.values())
        mask = 0
        for bits, w in share.items():
            if w > 0.1 * total:
                mask |= bits
        texcoords[i] = (float(mask), float(np.argmax(parts)))

    write_glb(args.out, args.profile, shell, shell_normals, texcoords, shell_triangles)
    centre = (shell.min(0) + shell.max(0)) / 2
    radius = float(np.linalg.norm(shell - centre, axis=1).max())
    report = {
        "file": args.out, "object": args.profile, "vertices": len(shell), "triangles": len(shell_triangles),
        "bounds": f"{centre[0]:.4f},{centre[1]:.4f},{centre[2]:.4f},{radius:.4f}",
        "genus": genus, "volume_m3": round(volume, 5), "area_m2": round(area, 4),
        "crumbs_dropped": crumbs1 + crumbs2, "lowest_y": round(float(shell[:, 1].min()), 4),
        "thickness_cm": {"min": round(100 * float(depth.min()), 2), "mean": round(100 * float(depth.mean()), 2),
                         "max": round(100 * float(depth.max()), 2)},
        "edge_cm_mean": round(100 * float(np.linalg.norm(shell[shell_triangles[:, 0]] - shell[shell_triangles[:, 1]], axis=1).mean()), 2),
    }
    print("SUIT " + json.dumps(report))


if __name__ == "__main__":
    main()
