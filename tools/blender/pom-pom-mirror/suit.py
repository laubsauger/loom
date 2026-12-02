"""The soft shell of the Inflated Suit (and the Marshmallow) for the pom-pom mirror
(projects/pom-pom-mirror/NEXT-LOOKS.md sections 9 and 10).

    B=/Applications/Blender.app/Contents/MacOS/Blender
    $B --background --factory-startup --python tools/blender/pom-pom-mirror/suit.py -- \
       --fixture public/media/pom-pom-mirror/fixture.glb --out public/media/pom-pom-mirror/suit-shell.glb

    --profile suit | marshmallow   offsets by body part (OFFSETS below); default suit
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
    "suit": {"torso": 0.07, "neck": 0.05, "head": 0.032, "upperarm": 0.045, "lowerarm": 0.04,
             "hand": 0.028, "thigh": 0.06, "calf": 0.048, "foot": 0.03},
    "marshmallow": {"torso": 0.13, "neck": 0.1, "head": 0.07, "upperarm": 0.1, "lowerarm": 0.09,
                    "hand": 0.06, "thigh": 0.12, "calf": 0.1, "foot": 0.06},
}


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


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", default="public/media/pom-pom-mirror/fixture.glb")
    ap.add_argument("--out", default="public/media/pom-pom-mirror/suit-shell.glb")
    ap.add_argument("--profile", default="suit", choices=sorted(OFFSETS))
    ap.add_argument("--voxel", type=float, default=0.021)
    ap.add_argument("--cell", type=float, default=0.008)
    ap.add_argument("--smooth", type=int, default=90)
    ap.add_argument("--smooth-extremities", type=int, default=150)
    ap.add_argument("--smooth-final", type=int, default=20)
    ap.add_argument("--fair", type=int, default=6)
    ap.add_argument("--fair-radius", type=float, default=0.09)
    args = ap.parse_args(argv)
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)

    positions, normals, triangles, joints, weights, names = read_fixture(args.fixture)
    count = len(positions)
    offsets = OFFSETS[args.profile]
    # 1. Thickness per body vertex from its skin weights, smoothed over the skin.
    thickness = np.zeros(count)
    for k in range(4):
        thickness += weights[:, k] * np.array([offsets[part_of(n)[0]] for n in names])[joints[:, k]]
    thickness /= np.maximum(weights.sum(1), 1e-9)
    src, dst, valence = neighbours(count, triangles)
    for _ in range(60):
        thickness = 0.5 * thickness + 0.5 * average(thickness, src, dst, valence)

    # 2. The offset field and its outside, 3. its surface, smoothed, 4. remeshed to the solver's density.
    points, values = skin_samples(positions, triangles, thickness)
    field, lo = offset_field(points, values, args.cell, max(offsets.values()) + 3 * args.cell)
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


main()
