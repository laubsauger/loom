#!/usr/bin/env python3
"""People in the room -> one gaze per screen, over OSC, for the hyperreal eye.

Reads the studio-manager hub (anonymous floor positions and the screen geometry) and
sends, for every surface (wall, mirror, gold, book, couch, frames), where the nearest person stands as seen from that screen:

  /eye/<surface>/x        0..1, 0.5 = straight ahead (the hero eye's trackingX)
  /eye/<surface>/y        0..1, 0.5 = level with the screen centre (trackingY)
  /eye/<surface>/present  0 or 1
  /eye/<surface>/near     0..1, 1 = at the screen, 0 = far (6 m and beyond)

and, for the watch mode (an eye that is shut until somebody stands in front of it), the same
for the nearest person INSIDE the screen's view cone (--cone, --reach):

  /eye/<surface>/sx, /sy  where that person stands, as x and y above
  /eye/<surface>/seen     0 or 1

Python standard library only. Loom's OSC In listens on 127.0.0.1, so run this on the
Mac that runs Loom.

  python3 -I people_osc.py                       # every screen, hub people
  python3 -I people_osc.py --fake                # a person walking a circle, no cameras needed
  python3 -I people_osc.py --screens mirror --flip mirror
"""
import argparse, json, math, socket, struct, time, urllib.request

def osc(address, value):
    pad = lambda b: b + b"\0" * (4 - len(b) % 4)
    return pad(address.encode()) + pad(b",f") + struct.pack(">f", float(value))

def get(url):
    with urllib.request.urlopen(url, timeout=3) as r:
        return json.load(r)

ap = argparse.ArgumentParser()
ap.add_argument("--hub", default="http://192.168.1.66:4310")
ap.add_argument("--to", default="127.0.0.1:9100")
ap.add_argument("--hz", type=float, default=15)
ap.add_argument("--screens", default="", help="comma list of surfaces; default: all")
ap.add_argument("--flip", default="", help="comma list of surfaces whose left and right are swapped")
ap.add_argument("--span", type=float, default=70, help="degrees off the screen axis that reach the edge of the gaze range")
ap.add_argument("--smooth", type=float, default=0.35, help="seconds of smoothing on each gaze (0 = raw)")
ap.add_argument("--hold", type=float, default=1.5, help="seconds a gaze is held after its person drops out of the data")
ap.add_argument("--cone", type=float, default=38, help="watch mode: degrees off the screen axis inside which a person is seen")
ap.add_argument("--reach", type=float, default=5.0, help="watch mode: metres from the screen up to which a person is seen")
ap.add_argument("--fake", action="store_true", help="one invented person walking a circle in the room")
ap.add_argument("--print", action="store_true")
a = ap.parse_args()

host, port = a.to.split(":")
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
plan = get(a.hub + "/api/floorplan")
wanted = set(filter(None, a.screens.split(",")))
flip = set(filter(None, a.flip.split(",")))

# One eye per surface. A surface is a point in the room, its height and the way it faces.
def from_screen(name, sid):
    s = next(x for x in plan["screens"] if x["id"] == sid)
    return {"id": name, "name": s["name"], "pos": s["pos"], "normal": s["normal"]}

def from_projector(name, pid):
    p = next(x for x in plan["projectors"] if x["id"] == pid)
    q = p["landing"]["quad3"]
    cx, cz = p["landing"]["center"]
    cy = sum(v[1] for v in q) / len(q)
    tx, tz = q[1][0] - q[0][0], q[1][2] - q[0][2]      # along the picture's bottom edge
    n = math.hypot(tx, tz) or 1
    nx, nz = -tz / n, tx / n
    if (p["lens"][0] - cx) * nx + (p["lens"][1] - cz) * nz < 0:   # front projection: the lens is on the viewers' side
        nx, nz = -nx, -nz
    return {"id": name, "name": p["name"], "pos": [cx, cy, cz], "normal": [nx, 0, nz]}

def gallery(name):
    g = [x for x in plan["screens"] if x["name"].startswith("Gallery")]
    pos = [sum(x["pos"][i] for x in g) / len(g) for i in range(3)]
    # the frames share one eye: it looks out from the middle of the gallery, across the room
    return {"id": name, "name": "Gallery frames (shared)", "pos": [pos[0], pos[1], 0.35], "normal": [0, 0, 1]}

screens = [from_projector("wall", "proj-16"), from_screen("mirror", "frame-2"), from_projector("gold", "proj-14"),
           from_projector("book", "proj-13"), from_projector("couch", "proj-1"), gallery("frames")]
screens = [s for s in screens if not wanted or s["id"] in wanted]
for s in screens:
    print(f'{s["id"]:7} {s["name"]:26} at {[round(v, 2) for v in s["pos"]]} facing {[round(v, 2) for v in s["normal"]]}')
print(f"sending to {host}:{port} at {a.hz} Hz" + (" (fake person)" if a.fake else ""))

t0 = time.time()
state = {}   # per surface: smoothed x, y, near and when a person was last seen
while True:
    started = time.time()
    try:
        if a.fake:
            t = started - t0
            b = plan["bounds"]
            cx, cz = (b["x0"] + b["x1"]) / 2, (b["z0"] + b["z1"]) / 2
            people = [{"at": [cx + 0.42 * (b["x1"] - b["x0"]) * math.cos(t * 0.25), cz + 0.40 * (b["z1"] - b["z0"]) * math.sin(t * 0.25)], "heightM": 1.75}]
        else:
            people = get(a.hub + "/api/floorplan/people")["people"]
    except Exception as e:  # the hub was away for a moment: say so and keep the loop alive
        print("hub:", e)
        people = []
    line = []
    for s in screens:
        sx, sy, sz = s["pos"]            # plan x, height, plan z
        nx, nz = s["normal"][0], s["normal"][2]
        best = seen = None
        for p in people:
            dx, dz = p["at"][0] - sx, p["at"][1] - sz
            forward = dx * nx + dz * nz
            if forward <= 0.05:          # behind the screen
                continue
            right = dx * nz - dz * nx    # to the viewer's right when facing the screen
            dist = math.hypot(dx, dz)
            found = (dist, forward, right, p.get("heightM", 1.7))
            if best is None or dist < best[0]:
                best = found
            # A person at the edge of the cone must not open and shut the eye over and over:
            # once seen, they stay seen until 6 degrees and half a metre further out.
            slack = 1 if started - state.get(s["id"] + "seen", {}).get("seen", 0) <= a.hold else 0
            inside = dist <= a.reach + 0.5 * slack and abs(math.degrees(math.atan2(right, forward))) <= a.cone + 6 * slack
            if inside and (seen is None or dist < seen[0]):
                seen = found
        base = "/eye/" + s["id"]
        # Two gazes per surface: the nearest person, and the nearest person inside the view cone.
        for kind, who, out in (("", best, ("x", "y", "present", "near")), ("seen", seen, ("sx", "sy", "seen", None))):
            st = state.setdefault(s["id"] + kind, {"x": 0.5, "y": 0.5, "near": 0.0, "seen": 0.0, "at": started})
            dt, st["at"] = started - st["at"], started
            if who is None:
                # Tracking data comes in bursts: keep looking where the person was for a moment.
                if started - st["seen"] > a.hold:
                    sock.sendto(osc(f"{base}/{out[2]}", 0), (host, int(port)))
                    continue
            else:
                dist, forward, right, height = who
                if s["id"] in flip:
                    right = -right
                yaw = math.degrees(math.atan2(right, forward))
                pitch = math.degrees(math.atan2(0.93 * height - sy, dist))
                x = min(1, max(0, 0.5 + 0.5 * yaw / a.span))
                y = min(1, max(0, 0.5 - 0.5 * pitch / 35))
                near = min(1, max(0, 1 - dist / 6))
                # A new person starts where they are; after that every value eases toward the newest reading.
                k = 1.0 if started - st["seen"] > a.hold or a.smooth <= 0 else 1 - math.exp(-dt / a.smooth)
                st["x"] += (x - st["x"]) * k; st["y"] += (y - st["y"]) * k; st["near"] += (near - st["near"]) * k
                st["seen"] = started
            for name, value in zip(out, (st["x"], st["y"], 1, st["near"])):
                if name:
                    sock.sendto(osc(f"{base}/{name}", value), (host, int(port)))
            line.append(f'{s["id"]}{"*" if kind else ""} x{st["x"]:.2f} y{st["y"]:.2f}')
    if a.print:
        print(" | ".join(line) or "nobody")
    time.sleep(max(0, 1 / a.hz - (time.time() - started)))
