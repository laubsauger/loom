"""Assembles projects/pom-pom-mirror/pom-pom-mirror-show.loom.json from the four look files.
The stage and the fixture come once (from the fur file); each look's own nodes are added as a
branch whose geometries a bank switches. usage: python3 -I build.py [out]
"""
import copy, json, sys

# The look files are read from a snapshot folder (argv 1), so one build and its comparisons see the same bytes.
ROOT = sys.argv[1].rstrip("/") + "/"
OUT = sys.argv[2]
SRC = {"fur": "pom-pom-mirror.loom.json", "dust": "looks/dust.loom.json", "leaves": "looks/leaves.loom.json", "scales": "looks/scales.loom.json"}
DOC = {k: json.load(open(ROOT + v, encoding="utf-8")) for k, v in SRC.items()}


def by_label(doc):
    return {n["label"]: n for n in doc["graph"]["nodes"].values()}


fur = by_label(DOC["fur"])
# What every file holds, byte for byte except where a look writes its own value (below).
SHARED = set(fur) - {"sprinkle_roots", "kernel_roots", "kernel_guides", "kernel_hairs", "topology_strands", "geometry_coat", "material_fur"}
for look in ("dust", "leaves", "scales"):
    theirs = by_label(DOC[look])
    for label in SHARED - {"geometry_body", "material_skin", "render_stage"}:
        if label in theirs:
            a = {k: v for k, v in theirs[label].items() if k != "position"}
            b = {k: v for k, v in fur[label].items() if k != "position"}
            assert a == b, f"{look}: shared node {label} differs from the fur file's"

# A label two looks use for different nodes takes its look in the role.
RENAME = {
    "dust": {"geometry_body": "geometry_dust_body"},
    "leaves": {"sprinkle_anchors": "sprinkle_leaves_anchors", "kernel_anchors": "kernel_leaves_anchors"},
    "scales": {"sprinkle_anchors": "sprinkle_scales_anchors", "kernel_anchors": "kernel_scales_anchors"},
}
SHIFT = {"dust": (0, 2500), "leaves": (0, 4800), "scales": (0, 5600)}
DROP = {"dust": {"panel_dust"}}

doc = copy.deepcopy(DOC["fur"])
doc["name"] = "pom-pom-mirror show"
doc["projectId"] = "pom-pom-mirror-show"
nodes, edges = doc["graph"]["nodes"], doc["graph"]["edges"]
doc["graph"]["revision"] = 0
labels = {n["label"] for n in nodes.values()}
# Fur's own edges take the look prefix too, so every look's edges read alike.
FUR_OWN = {"nd_sprinkle", "nd_roots", "nd_guides", "nd_hairs", "nd_strips", "nd_gguides"}
for eid in list(edges):
    e = edges[eid]
    if e["source"]["nodeId"] in FUR_OWN or e["target"]["nodeId"] in FUR_OWN:
        del edges[eid]
        e["id"] = "ed_fur_" + eid[3:]
        edges[e["id"]] = e

for look in ("dust", "leaves", "scales"):
    theirs = DOC[look]["graph"]
    idmap = {}
    for node in theirs["nodes"].values():
        label = node["label"]
        if label in DROP.get(look, ()):
            continue
        new_label = RENAME[look].get(label, label)
        if label in SHARED and label not in RENAME[look]:
            idmap[node["id"]] = fur[label]["id"]
            continue
        assert new_label not in labels, f"label collision {new_label}"
        labels.add(new_label)
        new = copy.deepcopy(node)
        new["label"] = new_label
        new["id"] = node["id"] if node["id"] not in nodes else "nd_" + new_label
        assert new["id"] not in nodes
        new["position"] = {"x": node["position"]["x"] + SHIFT[look][0], "y": node["position"]["y"] + SHIFT[look][1]}
        idmap[node["id"]] = new["id"]
        nodes[new["id"]] = new
    for edge in theirs["edges"].values():
        s, t = edge["source"]["nodeId"], edge["target"]["nodeId"]
        if s not in idmap or t not in idmap:
            continue  # the dropped panel's wires
        s2, t2 = idmap[s], idmap[t]
        shared_edge = any(
            e["source"] == {"nodeId": s2, "portId": edge["source"]["portId"]} and e["target"] == {"nodeId": t2, "portId": edge["target"]["portId"]}
            for e in edges.values()
        )
        if shared_edge:
            continue
        eid = f"ed_{look}_" + edge["id"][3:]
        assert eid not in edges
        edges[eid] = {"id": eid, "source": {"nodeId": s2, "portId": edge["source"]["portId"]}, "target": {"nodeId": t2, "portId": edge["target"]["portId"]}}

L = {n["label"]: n for n in nodes.values()}

# The dust look's body is its own geometry (the shell kernel feeds it); the shared one keeps the mesh.
assert not any(e["target"]["nodeId"] == L["geometry_body"]["id"] and e["source"]["nodeId"] != L["mesh_body"]["id"] for e in edges.values())

LOOK_GEOMETRY = {
    "fur": ["geometry_body", "geometry_coat"],
    "dust": ["geometry_dust_body", "geometry_inner", "geometry_grains", "geometry_dust"],
    "leaves": ["geometry_body", "geometry_leafa", "geometry_leafb", "geometry_leafc"],
    "scales": ["geometry_body", "geometry_scalea", "geometry_scaleb"],
}
SWITCHED = []
for look in ("fur", "dust", "leaves", "scales"):
    for g in LOOK_GEOMETRY[look]:
        if g not in SWITCHED:
            SWITCHED.append(g)
STAGE_SCENES = "geometry_floor geometry_cyc geometry_row geometry_strip geometry_bladeback geometry_blade"
L["render_stage"]["parameters"]["scenes"] = STAGE_SCENES + " " + " ".join(SWITCHED)


def expression(source, static):
    return {"mode": "expression", "bindings": {"expression": {"kind": "expression", "source": source}, "static": {"kind": "static", "value": static}}}


def add(node_type, label, x, y, parameters, version=1):
    assert label not in L
    node = {"definitionVersion": version, "id": "nd_" + label, "label": label, "parameters": parameters, "position": {"x": x, "y": y}, "type": node_type}
    nodes[node["id"]] = node
    L[label] = node
    return node


def slider(label, channel, caption, value, lo, hi, x, y):
    return add("slider", label, x, y, {"caption": caption, "channel": channel, "defaultValue": value, "max": hi, "min": lo, "step": 0, "value": value}, version=2)


# ---- fur: the operator's four handles on the guide solver
slider("slider_fur_length", "length", "Fur length (m)", 0.28, 0.02, 0.4, -640, -200)
slider("slider_fur_stiffness", "stiffness", "Fur stiffness (x)", 1, 0.25, 4, -640, -60)
slider("slider_fur_damping", "damping", "Fur damping (/s)", 4.8, 0, 12, -640, 80)
slider("slider_fur_gravity", "gravity", "Fur gravity (m/s2)", 9.81, 0, 20, -640, 220)
G = L["kernel_guides"]["parameters"]
G["length"] = expression("op('slider_fur_length').chan.length", G["length"])
G["damping"] = expression("op('slider_fur_damping').chan.damping", G["damping"])
G["gravity"] = expression("op('slider_fur_gravity').chan.gravity", 9.81)


def stiff(base):
    return expression(f"{base} * op('slider_fur_stiffness').chan.stiffness", base)


def width(value):
    return {"mode": "map", "bindings": {"map": {"attribute": "width", "kind": "map"}, "static": {"kind": "static", "value": value}}}


H = L["kernel_hairs"]["parameters"]
BASE_WIDTH = L["geometry_coat"]["parameters"]["scale"]["bindings"]["static"]["value"]
LONG = {
    "slider_fur_length": {"value": 0.28},
    "slider_fur_stiffness": {"value": 1},
    "slider_fur_damping": {"value": 4.8},
    "slider_fur_gravity": {"value": 9.81},
    "kernel_guides": {"lift": G["lift"], "openLift": G["openLift"], "droop": G["droop"], "hold": stiff(G["hold"]), "holdReach": G["holdReach"], "bend": stiff(G["bend"])},
    "kernel_hairs": {
        "colorful": H["colorful"], "tipColor": H["tipColor"], "rootColor": H["rootColor"], "clump": H["clump"], "frizz": H["frizz"],
        "under": H["under"], "underDark": H["underDark"], "radius": H["radius"], "strays": H["strays"], "lengthVary": 0.3,
    },
    "material_skin": {"color": [0.25, 0.06, 0.2, 1]},
    "geometry_coat": {"scale": copy.deepcopy(L["geometry_coat"]["parameters"]["scale"])},
}
G["hold"], G["bend"] = LONG["kernel_guides"]["hold"], LONG["kernel_guides"]["bend"]
H["lengthVary"] = 0.3


def over(base, changes):
    out = copy.deepcopy(base)
    for node, keys in changes.items():
        out.setdefault(node, {}).update(keys)
    return out


# LOOKS.md, "Fur parameter sets" (the wall's colours left out: the stage has no wall now).
COMBED = over(LONG, {
    "slider_fur_length": {"value": 0.11},
    "kernel_guides": {"lift": 0.3, "openLift": 0.5, "droop": 0.7, "hold": stiff(140), "bend": stiff(40)},
    "kernel_hairs": {"colorful": 0, "tipColor": [0.5, 0.51, 0.55], "rootColor": [0.2, 0.2, 0.22], "clump": 0.45, "frizz": 0.004, "under": 0.4, "underDark": 0.85},
    "material_skin": {"color": [0.3, 0.3, 0.33, 1]},
})
VELVET = over(LONG, {
    "slider_fur_length": {"value": 0.045},
    "kernel_guides": {"lift": 0.6, "openLift": 0.8, "droop": 0.3, "hold": stiff(300), "holdReach": 1, "bend": stiff(120)},
    "kernel_hairs": {"colorful": 0, "tipColor": [0.22, 0.19, 0.78], "rootColor": [0.1, 0.08, 0.45], "clump": 0, "frizz": 0.004, "under": 0, "radius": 2.6, "strays": 1, "lengthVary": 0.25},
    "material_skin": {"color": [0.13, 0.11, 0.5, 1]},
    # LOOKS.md gives 0.0018 against a coat of 0.0016; the coat is wider now, so the pile keeps that ratio.
    "geometry_coat": {"scale": width(round(BASE_WIDTH * 1.125, 5))},
})
LEAVES = {"material_skin": {"color": by_label(DOC["leaves"])["material_skin"]["parameters"]["color"]}}
SCALES = {"material_skin": {"color": by_label(DOC["scales"])["material_skin"]["parameters"]["color"]}}
# The figure opens intact: no crumble, no timeline take, no scrub.
DUST = {"toggle_crumble": {"on": False}, "toggle_take": {"on": False}, "slider_progress": {"value": 0}}


def on(look):
    return {g: g in LOOK_GEOMETRY[look] for g in SWITCHED}


COLOUR_OF = {
    "Long_PomPom": "Dusk", "Combed_Fur": "Ember", "Velvet_Pile": "Brass", "Leaves": "Chalk", "Scales": "Brass", "Dust": "Chalk",
}
LOOKS = [("Long_PomPom", "fur", LONG), ("Combed_Fur", "fur", COMBED), ("Velvet_Pile", "fur", VELVET), ("Leaves", "leaves", LEAVES), ("Scales", "scales", SCALES), ("Dust", "dust", DUST)]
look_bank = {"version": 1, "presets": [
    {"name": name, "values": values, "on": on(look), "recalls": [{"bank": "presets_colour", "preset": COLOUR_OF[name]}], "morph": {"seconds": 0, "curve": "linear"}}
    for name, look, values in LOOKS
]}
look_targets = []
for node, keys in LONG.items():
    look_targets += [f"{node}.{k}" for k in keys]
look_targets += ["toggle_crumble.on", "toggle_take.on", "slider_progress.value"] + [g + ".@on" for g in SWITCHED]


def bank_text(bank):
    return json.dumps(bank, indent=2) + "\n"


EMPTY_MORPHS = '{\n  "version": 1,\n  "records": []\n}\n'
add("presets", "presets_looks", -960, -400, {"current": "Long_PomPom", "curve": "smooth", "morph": 0, "morphs": EMPTY_MORPHS, "presets": bank_text(look_bank), "select": "", "targets": " ".join(look_targets)})

# ---- colour scripts (STAGE.md, "Colour scripts (design A)")
def script(left, right, key, rim, edge, fill, key_intensity=34, cyc_intensity=14, cyc=(0.22, 0.22, 0.24), floor=(0.17, 0.17, 0.185)):
    return {
        "kernel_cyclamps": {"left": list(left), "right": list(right)},
        "light_key": {"color": [*key, 1], "intensity": key_intensity},
        "light_rim": {"color": [*rim, 1]},
        "light_edge": {"color": [*edge, 1]},
        "light_fill": {"color": [*fill, 1]},
        "light_cyc": {"intensity": cyc_intensity},
        "material_cyc": {"color": [*cyc, 1]},
        "material_floor": {"color": [*floor, 1]},
    }


SCRIPTS = {
    "Dusk": script((0.1, 0.25, 1), (1, 0.25, 0.4), (1, 0.93, 0.82), (1, 0.72, 0.5), (0.55, 0.75, 1), (0.45, 0.6, 1)),
    "Ember": script((1, 0.32, 0.06), (0.9, 0.06, 0.1), (0.88, 0.94, 1), (1, 0.5, 0.18), (0.2, 0.75, 0.9), (1, 0.45, 0.35)),
    "Orchid": script((0.5, 0.14, 1), (1, 0.18, 0.55), (1, 0.9, 0.76), (1, 0.55, 0.75), (0.7, 0.6, 1), (0.6, 0.4, 1), key_intensity=40),
    "Brass": script((1, 0.45, 0.08), (1, 0.72, 0.25), (0.94, 0.97, 1), (1, 0.78, 0.42), (1, 0.88, 0.74), (1, 0.6, 0.3)),
    "Chalk": script((0.7, 0.82, 1), (1, 0.86, 0.76), (1, 0.92, 0.8), (1, 0.85, 0.7), (0.7, 0.85, 1), (0.6, 0.7, 1), cyc_intensity=10, cyc=(0.34, 0.34, 0.36), floor=(0.26, 0.26, 0.28)),
}
# The saved stage is Dusk: the bank's first preset must be what the look files hold.
for node, keys in SCRIPTS["Dusk"].items():
    for key, value in keys.items():
        assert L[node]["parameters"][key] == value, (node, key, L[node]["parameters"][key], value)
colour_bank = {"version": 1, "presets": [{"name": name, "values": values, "morph": {"seconds": 0, "curve": "linear"}} for name, values in SCRIPTS.items()]}
colour_targets = [f"{node}.{k}" for node, keys in SCRIPTS["Dusk"].items() for k in keys]
add("presets", "presets_colour", -960, -200, {"current": "Dusk", "curve": "smooth", "morph": 0, "morphs": EMPTY_MORPHS, "presets": bank_text(colour_bank), "select": "", "targets": " ".join(colour_targets)})

# ---- quality: the coat's hair count (density). Structural, so a bank and not a fader.
quality_bank = {"version": 1, "presets": [
    {"name": "Full", "values": {"kernel_hairs": {"capacity": 1000000}, "topology_strands": {"rows": 125000}}, "morph": {"seconds": 0, "curve": "linear"}},
    {"name": "Lite", "values": {"kernel_hairs": {"capacity": 500000}, "topology_strands": {"rows": 62500}}, "morph": {"seconds": 0, "curve": "linear"}},
]}
assert L["kernel_hairs"]["parameters"]["capacity"] == 1000000 and L["topology_strands"]["parameters"]["rows"] == 125000
add("presets", "presets_density", -960, 0, {"current": "Full", "curve": "smooth", "morph": 0, "morphs": EMPTY_MORPHS, "presets": bank_text(quality_bank), "select": "", "targets": "kernel_hairs.capacity topology_strands.rows"})

# ---- next / previous look
cues = {"version": 1, "cues": [{"name": f"{i + 1} {name.replace('_', ' ')}", "bank": "presets_looks", "preset": name} for i, (name, _, _) in enumerate(LOOKS)]}
add("cueList", "cuelist_looks", -960, 200, {"cues": bank_text(cues), "current": "1 Long PomPom", "standby": "", "keys": True, "wrap": True, "follow": "live"})

# ---- the one panel
board_items = []


def group(title, x, y, w, h):
    board_items.append({"group": title, "rect": {"x": x, "y": y, "w": w, "h": h}})


def member(name, x, y, w, h):
    assert name in L, name
    board_items.append({"member": name, "rect": {"x": x, "y": y, "w": w, "h": h}})


group("Look", 0, 0, 12, 5)
member("cuelist_looks", 0, 1, 4, 4)
member("presets_looks", 4, 1, 8, 4)
group("Colour", 12, 0, 12, 3)
member("presets_colour", 12, 1, 12, 2)
group("Fur", 0, 5, 12, 5)
member("slider_fur_length", 0, 6, 6, 1)
member("slider_fur_stiffness", 6, 6, 6, 1)
member("slider_fur_damping", 0, 7, 6, 1)
member("slider_fur_gravity", 6, 7, 6, 1)
member("presets_density", 0, 8, 6, 2)
group("Dust", 12, 3, 12, 7)
member("toggle_crumble", 12, 4, 5, 2)
member("button_clear", 17, 4, 3, 2)
member("slider_progress", 20, 4, 4, 2)
member("slider_collapse", 12, 6, 6, 1)
member("slider_reform", 18, 6, 6, 1)
member("slider_width", 12, 7, 6, 1)
member("slider_band", 18, 7, 6, 1)
member("slider_fling", 12, 8, 6, 1)
member("slider_wind", 18, 8, 6, 1)
member("slider_thickness", 12, 9, 6, 1)
board = '{\n  "columns": 24,\n  "items": [\n' + ",\n".join("    " + json.dumps(item) for item in board_items) + "\n  ]\n}"
panel = add("panel", "panel_operator", -960, -640, {"board": board, "layout": "", "remote": True, "title": "Pom-pom mirror"})
WIDGETS = ["slider_fur_length", "slider_fur_stiffness", "slider_fur_damping", "slider_fur_gravity", "toggle_crumble", "button_clear", "slider_progress",
           "slider_collapse", "slider_reform", "slider_width", "slider_band", "slider_fling", "slider_wind", "slider_thickness"]
for i, name in enumerate(WIDGETS):
    eid = f"ed_p{i:02d}_{name}"
    edges[eid] = {"id": eid, "source": {"nodeId": L[name]["id"], "portId": "out"}, "target": {"nodeId": panel["id"], "portId": "controls"}}

# ---- the file opens as Long Pom-Pom: every other look's geometry is off
for g in SWITCHED:
    node = L[g]
    if on("fur")[g]:
        node.get("ui", {}).pop("bypassed", None)
    else:
        node.setdefault("ui", {})["bypassed"] = True
L["toggle_take"]["parameters"]["on"] = False
L["toggle_take"]["parameters"]["defaultOn"] = False

assert doc["settings"]["limits"]["memoryBudgetBytes"] == 4294967296
assert len({n["label"] for n in nodes.values()}) == len(nodes)
assert all(e["id"] == k for k, e in edges.items()) and all(n["id"] == k for k, n in nodes.items())
ids = set(nodes)
assert all(e["source"]["nodeId"] in ids and e["target"]["nodeId"] in ids for e in edges.values())
json.dump(doc, open(OUT, "w", encoding="utf-8"), indent=2, sort_keys=True)
open(OUT, "a").write("\n")
print("wrote", OUT, len(nodes), "nodes", len(edges), "edges")
