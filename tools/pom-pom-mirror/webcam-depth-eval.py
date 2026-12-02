#!/usr/bin/env python3
"""Does a monocular depth model help HMR Studio on a plain webcam? The measurement behind webcam-live.py's
zero depth plane (projects/pom-pom-mirror/HMR-BOUNDARY.md, "Portable live from a webcam").

`run` feeds a depthcam recording's colour through webcam-live.py's ring into a fresh HMR Studio
(--shm, --device ane, own port), in lockstep: every frame is processed, paced on the recording's clock,
and every frame's mesh frame (joints, root, torso Z, depthValid, footLocked) is pulled over the bridge, as
Loom's Body Mesh In pulls it. Only the depth plane differs between variants:

  zeros    all zero (what webcam-live.py writes)
  model    Depth Pro 2 S (Core ML, Loom's desktop model cache) in a child process, newest picture, held
  real     the recording's own aligned ToF depth: the reference
  rgbonly  zeros and fx = 0, which sends HMR Studio down its RGB-only branch with its default focal

The floor is fitted from the recording's real depth and is the same for every variant; the pictures are
identical, so HMR's pose is too, and every difference is the root placement the depth plane drives.
`compare` prints placement error against the reference run, root jitter, travel, and foot slide.

  PY=~/work/code/hmr-studio/.venv/bin/python
  tools/heavy.sh $PY tools/pom-pom-mirror/webcam-depth-eval.py run real /tmp/ev-real.npz --count 1800
  tools/heavy.sh $PY tools/pom-pom-mirror/webcam-depth-eval.py run model /tmp/ev-model.npz --units gpu
  $PY tools/pom-pom-mirror/webcam-depth-eval.py compare /tmp/ev-real.npz /tmp/ev-zeros.npz /tmp/ev-model.npz
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import struct
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
LOOM_DIR = HERE.parents[1]
HMR_DIR = Path(os.environ.get("HMR_STUDIO_DIR", "~/work/code/hmr-studio")).expanduser()
DEPTH_PRO_MODEL = LOOM_DIR / ".cache/depthpro2-coreml/depthpro2-s-coreml/compiled/depthpro2-s_w4.mlmodelc"
DEPTH_PRO_BOXES = {"640x360": (640, 360), "854x480": (854, 480), "896x512": (896, 512), "1138x640": (1138, 640)}
DEPTH_GATE = 0.08  # smoothing: a pixel whose inverse depth moved more than this fraction is an edge, not noise
LEFT_FOOT, RIGHT_FOOT = [13, 15, 16, 17], [14, 18, 19, 20]  # MHR70: ankle, big toe, small toe, heel

_TO_WORKER = struct.Struct("<QII")    # frame number, box width, box height; then the RGB box
_FROM_WORKER = struct.Struct("<QIIf")  # frame number, width, height, inference ms; then uint16 millimetres


def _load_webcam_live():
    spec = importlib.util.spec_from_file_location("webcam_live", HERE / "webcam-live.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _read_exact(stream, n: int) -> bytes:
    data = bytearray()
    while len(data) < n:
        chunk = stream.read(n - len(data))
        if not chunk:
            raise EOFError
        data += chunk
    return bytes(data)


def depth_worker(box: str, units: str, crop: str, numerator: float, smooth: float) -> None:
    """The child process: Core ML's predict holds Python's GIL for its whole run (19-22 ms measured), so the
    model lives in its own process and the picture loop never waits on it."""
    import coremltools as ct

    compute = {"gpu": ct.ComputeUnit.CPU_AND_GPU, "ane": ct.ComputeUnit.CPU_AND_NE, "all": ct.ComputeUnit.ALL}[units]
    model = ct.models.CompiledMLModel(str(DEPTH_PRO_MODEL), compute_units=compute, function_name=f"res_{box}")
    state = model.make_state()  # a streaming model: earlier frames stay in its state
    x0, y0, w, h = (int(v) for v in crop.split(","))
    prev = None
    inp, out = sys.stdin.buffer, sys.stdout.buffer
    while True:
        try:
            frame_no, bw, bh = _TO_WORKER.unpack(_read_exact(inp, _TO_WORKER.size))
            rgb = np.frombuffer(_read_exact(inp, bw * bh * 3), np.uint8).reshape(bh, bw, 3)
        except EOFError:
            return
        t = time.perf_counter()
        x = (rgb.astype(np.float16) / np.float16(255.0)).transpose(2, 0, 1)[None]
        inv = np.asarray(model.predict({"frame": x}, state=state)["inverse_depth"], np.float32)[0, y0:y0 + h, x0:x0 + w]
        inv = np.where(np.isfinite(inv) & (inv > 0), inv, 0.0).astype(np.float32)
        if smooth < 1.0:  # per pixel, in inverse depth, gated at edges
            if prev is not None:
                with np.errstate(divide="ignore", invalid="ignore"):
                    steady = np.abs(inv - prev) <= DEPTH_GATE * prev
                inv = np.where(steady, prev + smooth * (inv - prev), inv)
            prev = inv
        with np.errstate(divide="ignore", invalid="ignore"):
            mm = np.where(inv > 0, 1000.0 * numerator / inv, 0.0)
        mm = np.where(mm < 65535.0, mm, 0.0).astype("<u2")
        ms = (time.perf_counter() - t) * 1000.0
        out.write(_FROM_WORKER.pack(frame_no, w, h, ms) + mm.tobytes())
        out.flush()


class DepthPro:
    """Depth Pro 2 S in a child process. It always takes the newest picture; the caller writes its latest
    result into the ring until the next one (held)."""

    def __init__(self, box: str, units: str, fx: float, width: int, height: int, smooth: float = 1.0) -> None:
        if not DEPTH_PRO_MODEL.is_dir():
            sys.exit(f"Depth Pro 2 S is not cached at {DEPTH_PRO_MODEL} (a Depth node with Depth Pro 2 S in "
                     "Loom's desktop app downloads and compiles it)")
        self.box_w, self.box_h = DEPTH_PRO_BOXES[box]
        self.width, self.height = width, height
        # Letterbox into the box when the picture's aspect differs (a squeezed picture degrades the estimate).
        s = min(self.box_w / width, self.box_h / height)
        self.inner_w, self.inner_h = round(width * s), round(height * s)
        self.x0, self.y0 = (self.box_w - self.inner_w) // 2, (self.box_h - self.inner_h) // 2
        # Core ML's inverse_depth is normalised by the focal length: metres = f_box / (W_box * inverse_depth)
        # (Apple's README; Loom's depth.ts reads it the same way), f_box the picture's focal in box pixels.
        numerator = fx * s / self.box_w
        crop = f"{self.x0},{self.y0},{self.inner_w},{self.inner_h}"
        self._child = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--depth-worker", box, units, crop, repr(numerator), repr(smooth)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self._lock = threading.Lock()
        self._wake = threading.Condition(self._lock)
        self._pending: tuple[int, np.ndarray] | None = None
        self._result: tuple[int, np.ndarray] | None = None
        self._stop = False
        self.runs = 0
        self.infer_ms: list[float] = []
        self._thread = threading.Thread(target=self._loop, name="depth-pro", daemon=True)
        self._thread.start()

    def submit(self, frame_no: int, rgb: np.ndarray) -> None:
        with self._wake:
            self._pending = (frame_no, rgb)
            self._wake.notify()

    def latest(self) -> tuple[int, np.ndarray] | None:
        with self._lock:
            return self._result

    def stop(self) -> None:
        with self._wake:
            self._stop = True
            self._wake.notify()
        self._child.stdin.close()
        try:
            self._child.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            self._child.kill()
        self._thread.join(timeout=2.0)

    def _loop(self) -> None:
        try:
            while True:
                with self._wake:
                    while self._pending is None and not self._stop:
                        self._wake.wait()
                    if self._stop:
                        return
                    frame_no, rgb = self._pending
                    self._pending = None
                small = cv2.resize(rgb, (self.inner_w, self.inner_h), interpolation=cv2.INTER_AREA)
                box = np.zeros((self.box_h, self.box_w, 3), np.uint8)
                box[self.y0:self.y0 + self.inner_h, self.x0:self.x0 + self.inner_w] = small
                self._child.stdin.write(_TO_WORKER.pack(frame_no, self.box_w, self.box_h) + box.tobytes())
                self._child.stdin.flush()
                frame_no, w, h, ms = _FROM_WORKER.unpack(_read_exact(self._child.stdout, _FROM_WORKER.size))
                mm = np.frombuffer(_read_exact(self._child.stdout, w * h * 2), "<u2").reshape(h, w)
                depth = cv2.resize(mm, (self.width, self.height), interpolation=cv2.INTER_NEAREST)
                with self._lock:
                    self._result = (frame_no, depth)
                    self.runs += 1
                    self.infer_ms.append(ms)
        except (EOFError, BrokenPipeError, ValueError):
            if not self._stop:
                print("the depth worker stopped", file=sys.stderr, flush=True)


def _parse_mesh_frame(buf: bytes):
    """HMR Studio's pulled mesh frame (hmr_studio/model.py encode_mesh)."""
    n = struct.unpack_from("<I", buf, 0)[0]
    meta = json.loads(buf[4:4 + n])
    off = 4 + n
    persons = []
    for d in meta.get("persons", []):
        joints, vertices = d["joints"], d["vertices"]
        off += joints * 8  # 2D joints
        j3 = np.frombuffer(buf, "<f4", joints * 3, off).reshape(joints, 3).copy()
        off += joints * 12 + vertices * 12
        persons.append({**d, "j3": j3})
    return meta, persons


def run(a) -> None:
    from websockets.sync.client import connect

    wl = _load_webcam_live()
    sys.path.insert(0, str(HMR_DIR))
    from hmr_studio.sources import RecordingSource

    rec = RecordingSource(Path.home() / ".depthcam-studio/recordings" / a.recording)
    floor = (tuple(float(v) for v in rec.floor.normal), float(rec.floor.d))
    intr = {k: float(v) for k, v in rec.intr.items()}
    if a.variant == "rgbonly":
        intr = {**intr, "fx": 0.0, "fy": 0.0}
    W, H = rec.width, rec.height
    print(f"floor {rec.floor.d:.3f} m, tilt {rec.floor.tilt_deg:.1f} deg from straight down; fx {rec.intr['fx']:.1f}", flush=True)

    ring = wl.load_ring_writer()(a.shm, max_w=W, max_h=H, slots=4)
    zeros = np.zeros((H, W), np.uint16)
    depth = DepthPro("640x360", a.units, rec.intr["fx"], W, H, a.smooth) if a.variant == "model" else None
    frames = rec.iter_frames(start=a.start, count=a.count)
    first = next(frames)
    ring.write(color=first.rgb, depth=zeros, intr=intr, ts=first.ts, floor=floor)  # so HMR Studio can attach
    log = open(Path(a.out).with_suffix(".hmr.log"), "w")
    hmr = subprocess.Popen(["./hmr-studio", "--shm", a.shm, "--device", "ane", "--port", str(a.port), "--headless"],
                           cwd=HMR_DIR, stdout=log, stderr=subprocess.STDOUT)
    health = None
    out = {k: [] for k in ("frame", "ts", "track", "root", "torsoZ", "depthValid", "footL", "footR", "j3", "predict_ms", "age")}
    try:
        for _ in range(240):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{a.port}/healthz", timeout=1) as r:
                    if json.load(r).get("ready"):
                        break
            except Exception:
                pass
            if hmr.poll() is not None:
                sys.exit("HMR Studio exited; see " + log.name)
            time.sleep(0.5)
        t0, ts0 = time.perf_counter(), first.ts
        with connect(f"ws://127.0.0.1:{a.port}/bridge", max_size=None) as ws:
            for k, fr in enumerate([first, *frames]):
                wait = t0 + (fr.ts - ts0) - time.perf_counter()  # pace on the recording's own clock
                if wait > 0:
                    time.sleep(wait)
                plane, age = zeros, -1
                if a.variant == "real":
                    plane = fr.depth
                elif depth is not None:
                    if k % a.every == 0:
                        depth.submit(k, fr.rgb)
                    held = depth.latest()
                    if held is not None:
                        plane, age = held[1], k - held[0]
                seq = ring.write(color=fr.rgb, depth=plane, intr=intr, ts=fr.ts, floor=floor)
                for _ in range(40):  # lockstep: until the mesh frame of this very picture
                    ws.send(json.dumps({"type": "depth-step"}))
                    msg = ws.recv(timeout=5)
                    if isinstance(msg, str):
                        continue
                    meta, persons = _parse_mesh_frame(msg)
                    if meta.get("frameId", -1) >= seq:
                        break
                if meta.get("frameId") != seq:
                    print(f"frame {k}: got frameId {meta.get('frameId')} for {seq}", flush=True)
                    continue
                out["frame"].append(a.start + k)
                out["ts"].append(fr.ts)
                out["age"].append(age)
                out["predict_ms"].append(meta["server"].get("predict", np.nan))
                if persons:  # the largest box is the person
                    p = max(persons, key=lambda q: (q["bbox"][2] - q["bbox"][0]) * (q["bbox"][3] - q["bbox"][1]))
                    vals = (p.get("trackId", -1), p["root"], p["torsoZM"], p["depthValid"], p["footLocked"][0], p["footLocked"][1], p["j3"])
                else:
                    vals = (-1, [np.nan] * 3, np.nan, False, False, False, np.full((70, 3), np.nan, np.float32))
                for key, v in zip(("track", "root", "torsoZ", "depthValid", "footL", "footR", "j3"), vals):
                    out[key].append(v)
                if k % 300 == 0:
                    print(f"{a.variant}: frame {k}, {time.perf_counter() - t0:.0f} s, persons {len(persons)}", flush=True)
        wall = time.perf_counter() - t0
        with urllib.request.urlopen(f"http://127.0.0.1:{a.port}/healthz", timeout=2) as r:
            health = json.load(r)
    finally:
        hmr.send_signal(2)
        try:
            hmr.wait(timeout=10)
        except subprocess.TimeoutExpired:
            hmr.kill()
        if depth is not None:
            depth.stop()
        ring.close(unlink=True)
    np.savez(a.out, **{k: np.asarray(v) for k, v in out.items()}, wall=wall, health=json.dumps(health),
             depth_infer_ms=np.asarray(depth.infer_ms if depth is not None else []))
    print(f"{len(out['frame'])} frames in {wall:.1f} s; HMR health {health}", flush=True)


def compare(paths: list[str]) -> None:
    runs = {Path(p).stem: dict(np.load(p, allow_pickle=True)) for p in paths}
    ref = runs[Path(paths[0]).stem]
    n = min(len(r["frame"]) for r in runs.values())
    for r in runs.values():
        assert (r["frame"][:n] == ref["frame"][:n]).all(), "the runs cover different frames"

    def smooth(x, k=9):  # centred moving average
        h = k // 2
        return np.array([np.nanmean(x[max(0, i - h):i + h + 1], axis=0) for i in range(len(x))])

    same = np.ones(n, bool)
    for r in runs.values():
        same &= (r["track"][:n] == ref["track"][:n]) & (r["track"][:n] >= 0)
    valid = same & ref["depthValid"][:n].astype(bool)
    contact = {}  # the reference's planted feet: within 5 cm of the floor and slower than 0.3 m/s, now and next frame
    for side, idx in (("L", LEFT_FOOT), ("R", RIGHT_FOOT)):
        fp = ref["j3"][:n][:, idx].mean(axis=1)
        low = ref["j3"][:n][:, idx, 1].min(axis=1) < 0.05
        slow = np.r_[np.linalg.norm(np.diff(fp[:, [0, 2]], axis=0), axis=1) * 30.0, np.nan] < 0.3
        c = low & slow & same
        contact[side] = c & np.r_[c[1:], False]
    print(f"{n} frames, same person in every run {same.sum()}, reference depth valid {valid.sum()}, "
          f"planted foot frames {contact['L'].sum()} + {contact['R'].sum()}")
    print("run | root err vs ref, horizontal median / p95 mm | torso Z err median / p95 mm | root jitter x y z mm | "
          "travel m | foot slide mean / p95 mm per frame | foot locked | depth valid | HMR predict ms")
    for name, r in runs.items():
        root, rr = r["root"][:n].astype(np.float64), ref["root"][:n].astype(np.float64)
        horiz = np.linalg.norm((root - rr)[same][:, [0, 2]], axis=1) * 1000
        tz = np.abs(r["torsoZ"][:n] - ref["torsoZ"][:n])[valid] * 1000
        jit = np.sqrt(np.mean(((root - smooth(root))[same]) ** 2, axis=0)) * 1000
        travel = np.nansum(np.linalg.norm(np.diff(smooth(root, 15)[same][:, [0, 2]], axis=0), axis=1))
        slide = np.concatenate([
            np.linalg.norm(np.diff(r["j3"][:n].astype(np.float64)[:, idx].mean(axis=1)[:, [0, 2]], axis=0), axis=1)[contact[s][:-1]]
            for s, idx in (("L", LEFT_FOOT), ("R", RIGHT_FOOT))]) * 1000
        lock = (r["footL"][:n] | r["footR"][:n])[same].mean()
        dv = r["depthValid"][:n][same].mean()
        extra = ""
        if len(r["depth_infer_ms"]):
            ages = r["age"][r["age"] >= 0]
            extra = f" | depth {np.median(r['depth_infer_ms']):.0f} ms, {ages.mean():.1f} frames old"
        print(f"{name} | {np.median(horiz):.0f} / {np.percentile(horiz, 95):.0f} | {np.median(tz):.0f} / {np.percentile(tz, 95):.0f} | "
              f"{jit[0]:.1f} {jit[1]:.1f} {jit[2]:.1f} | {travel:.1f} | {slide.mean():.1f} / {np.percentile(slide, 95):.1f} | "
              f"{lock:.2f} | {dv:.2f} | {np.nanmedian(r['predict_ms']):.1f}{extra}")


def main() -> None:
    if len(sys.argv) == 7 and sys.argv[1] == "--depth-worker":
        box, units, crop, numerator, smooth = sys.argv[2:]
        depth_worker(box, units, crop, float(numerator), float(smooth))
        return
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("variant", choices=["zeros", "model", "real", "rgbonly"])
    r.add_argument("out")
    r.add_argument("--recording", default="grid-narrative-1122")
    r.add_argument("--start", type=int, default=0)
    r.add_argument("--count", type=int, default=1800)
    r.add_argument("--port", type=int, default=8786)
    r.add_argument("--shm", default="webcam-eval")
    r.add_argument("--units", choices=["gpu", "ane", "all"], default="gpu")
    r.add_argument("--smooth", type=float, default=1.0, help="per-run share of a new depth value (1 = none)")
    r.add_argument("--every", type=int, default=1, help="offer every Nth picture to the model")
    c = sub.add_parser("compare")
    c.add_argument("runs", nargs="+", help="the reference run first")
    a = p.parse_args()
    run(a) if a.cmd == "run" else compare(a.runs)


if __name__ == "__main__":
    main()
