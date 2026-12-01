# Checks the exported fixture from the GLB alone (numpy skinning, no Blender data).
#   Blender --background --factory-startup --python tools/blender/pom-pom-mirror/verify.py -- \
#     public/media/pom-pom-mirror/fixture.glb
# (Blender only lends its Python and numpy; any Python with numpy runs it the same way.)
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbread import Glb  # noqa: E402

path = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else sys.argv[1]
glb = Glb(path)
j = glb.json
side = json.load(open(os.path.splitext(path)[0] + "-joints.json"))
fails = []


def check(ok, text):
    print(("PASS  " if ok else "FAIL  ") + text)
    if not ok:
        fails.append(text)


prims = [p for m in j["meshes"] for p in m["primitives"]]
prim = prims[0]
pos = glb.accessor(prim["attributes"]["POSITION"]).astype(np.float64)
nrm = glb.accessor(prim["attributes"]["NORMAL"]).astype(np.float64)
idx = glb.accessor(prim["indices"]).ravel()
jn = glb.accessor(prim["attributes"]["JOINTS_0"]).astype(np.int64)
wt = glb.accessor(prim["attributes"]["WEIGHTS_0"]).astype(np.float64)
skin = j["skins"][0]
anim = j["animations"][0]
times = glb.accessor(anim["samplers"][0]["input"]).ravel().astype(np.float64)
print(f"file {path}: {glb.size} bytes; attributes {sorted(prim['attributes'])}")
check(len(j["meshes"]) == 1 and len(prims) == 1 and len(j["skins"]) == 1,
      f"one mesh, one primitive, one skin (meshes {len(j['meshes'])}, primitives {len(prims)}, skins {len(j['skins'])})")
check(15000 <= len(pos) <= 20000, f"vertices {len(pos)}, triangles {len(idx) // 3}, joints {len(skin['joints'])}")
check(len(j["animations"]) == 1 and anim["name"] == "loop", f"animations {[a['name'] for a in j['animations']]}")
step = np.diff(times)
check(abs(times[-1] - 16.0) < 1e-4 and np.allclose(step, 1 / 30, atol=1e-5),
      f"clip {times[0]:.4f}..{times[-1]:.4f} s, {len(times)} keys, key step {step.min():.5f}..{step.max():.5f} s")
check(np.allclose(wt.sum(1), 1, atol=1e-3) and wt.shape[1] == 4,
      f"weights: {wt.shape[1]} per vertex, sums {wt.sum(1).min():.4f}..{wt.sum(1).max():.4f}")
check(np.allclose(np.linalg.norm(nrm, axis=1), 1, atol=1e-2), "normals are unit length")
ext = pos.max(0) - pos.min(0)
check(abs(pos[:, 1].min()) < 1e-4 and abs(ext[1] - 1.75) < 0.01,
      f"rest: floor y {pos[:, 1].min():.5f}, height {ext[1]:.4f} m, centre x {pos[:, 0].mean():.4f} z {pos[:, 2].mean():.4f}")

# --- pose every key --------------------------------------------------------------------------
nodes = j["nodes"]
parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
F = len(times)
T = np.tile(np.array([n.get("translation", [0, 0, 0]) for n in nodes], float), (F, 1, 1))
Q = np.tile(np.array([n.get("rotation", [0, 0, 0, 1]) for n in nodes], float), (F, 1, 1))
S = np.tile(np.array([n.get("scale", [1, 1, 1]) for n in nodes], float), (F, 1, 1))
for c in anim["channels"]:
    s = anim["samplers"][c["sampler"]]
    data = glb.accessor(s["output"]).astype(np.float64)
    assert len(glb.accessor(s["input"])) == F and s.get("interpolation", "LINEAR") == "LINEAR"
    {"translation": T, "rotation": Q, "scale": S}[c["target"]["path"]][:, c["target"]["node"]] = data


def local(f, n):
    x, y, z, w = Q[f, n]
    r = np.array([[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                  [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                  [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])
    m = np.eye(4)
    m[:3, :3] = r * S[f, n]
    m[:3, 3] = T[f, n]
    return m


ibm = glb.accessor(skin["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
names = [nodes[n]["name"] for n in skin["joints"]]
hom = np.concatenate([pos, np.ones((len(pos), 1))], axis=1)
posed = np.zeros((F, len(pos), 3))
heading = np.zeros(F)
for f in range(F):
    world = {}

    def g(n):
        if n not in world:
            world[n] = local(f, n) if n not in parent else g(parent[n]) @ local(f, n)
        return world[n]

    jm = np.stack([g(n) @ ibm[k] for k, n in enumerate(skin["joints"])])
    acc = np.zeros((len(pos), 4))
    for k in range(4):
        acc += wt[:, k:k + 1] * np.einsum("vij,vj->vi", jm[jn[:, k]], hom)
    posed[f] = acc[:, :3]
    m = jm[names.index("pelvis")]  # the pelvis' delta from rest: rest forward is +Z
    heading[f] = np.arctan2(m[0, 2], m[2, 2])

ymin = posed[:, :, 1].min(1)
check(ymin.min() >= -0.005, f"lowest vertex over the clip: y {ymin.min():.5f} m at frame {int(ymin.argmin())}")
loop = np.linalg.norm(posed[-1] - posed[0], axis=1).max()
check(loop < 0.001, f"loop seam: first vs last pose, max vertex distance {loop * 1000:.4f} mm")

for foot, bones in (("l", ("foot_l", "ball_l")), ("r", ("foot_r", "ball_r"))):
    ids = [names.index(b) for b in bones]
    w = sum(np.where(jn == i, wt, 0).sum(1) for i in ids)
    sole = np.where((w > 0.95) & (pos[:, 1] < 0.012))[0]
    worst_y, worst_slide = 0.0, 0.0
    for a, b in side["planted"][foot]:
        seg = posed[a:b + 1][:, sole]
        worst_y = max(worst_y, np.abs(seg[:, :, 1] - pos[sole, 1]).max(), np.abs(seg[:, :, 1].min(1)).max())
        worst_slide = max(worst_slide, np.linalg.norm(seg - seg[0], axis=2).max())
    check(worst_y < 0.005 and worst_slide < 0.005,
          f"foot {foot}: {len(sole)} sole vertices, planted spans {side['planted'][foot]}: "
          f"height error {worst_y * 1000:.3f} mm, slide {worst_slide * 1000:.3f} mm")

d = np.diff(heading)
d = (d + np.pi) % (2 * np.pi) - np.pi
vel = np.abs(d) * 30  # rad/s between key f and f+1
stop = side["hardStopFrame"]
peak = int(vel[stop - 15:stop].argmax()) + stop - 15
after = vel[peak + 1:peak + 3]
turn = abs(np.unwrap(heading)[stop] - np.unwrap(heading)[stop - 10])
check(after.max() < 0.05 * vel[peak],
      f"hard stop: pelvis yaw peak {np.degrees(vel[peak]):.1f} deg/s over frames {peak}->{peak + 1}, "
      f"next two steps {np.degrees(after[0]):.3f} and {np.degrees(after[1]):.3f} deg/s; "
      f"turn over frames {stop - 10}..{stop}: {np.degrees(turn):.2f} deg")
whole = np.linalg.norm(posed[stop + 1:stop + 46] - posed[stop], axis=2).max()
check(whole < 0.001, f"hold after the stop (frames {stop}..{stop + 45}): max vertex motion {whole * 1000:.4f} mm")
for name, mark in side["landmarks"].items():
    if np.abs(pos[mark["vertex"]] - np.array(mark["vertexRest"])).max() > 1e-4:
        fails.append("landmark " + name)
check(not any(f.startswith("landmark") for f in fails), f"{len(side['landmarks'])} landmark vertex indices match the GLB")
print("RESULT", "FAIL: " + "; ".join(fails) if fails else "all checks pass")
