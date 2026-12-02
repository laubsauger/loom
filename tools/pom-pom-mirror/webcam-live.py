#!/usr/bin/env python3
"""Pom-pom mirror: a plain webcam (or a looping video) into HMR Studio through shared memory.

Writes each picture into a DCSHM001 ring, the format `depthcam-studio --shm NAME` writes and HMR Studio's
`--shm NAME` reads, so no depth camera, no network and no WebRTC are involved. Start it with
`webcam-live.sh`, which also starts HMR Studio on :8785 and stops both on Ctrl-C.

Per frame the ring carries the picture (RGB, as depthcam writes it), intrinsics from --hfov, the floor plane
from --height and --tilt, and a depth plane of zeros (HMR Studio's ring reader needs one). A monocular depth
model was measured in that plane and left out: webcam-depth-eval.py, and projects/pom-pom-mirror/
HMR-BOUNDARY.md, "Portable live from a webcam".

Run it with a Python that has numpy and cv2 (HMR Studio's .venv). ShmRingWriter is imported from the
depthcam-studio checkout ($DEPTHCAM_STUDIO_DIR, default ~/work/code/depthcam-studio), never copied.
"""
from __future__ import annotations

import argparse
import importlib.util
import math
import os
import signal
import sys
import threading
import time
from pathlib import Path

import cv2
import numpy as np

DEPTHCAM_DIR = Path(os.environ.get("DEPTHCAM_STUDIO_DIR", "~/work/code/depthcam-studio")).expanduser()

# The FaceTime HD camera reports no field of view on macOS (AVFoundation's videoFieldOfView is 0 for every
# format on this Mac), so the default is an estimate: about 79 degrees diagonal, which is 72 degrees across
# a 16:9 picture. HMR's distances scale with the focal length, so a wrong value scales every distance (see
# the calibration step in webcam-live.sh).
DEFAULT_HFOV = 72.0


def load_ring_writer():
    """depthcam-studio's ShmRingWriter, loaded from its file (numpy and the standard library only)."""
    path = DEPTHCAM_DIR / "depthcam_studio" / "shm_ring.py"
    if not path.is_file():
        sys.exit(f"depthcam-studio's shm_ring.py not found at {path} (set DEPTHCAM_STUDIO_DIR)")
    spec = importlib.util.spec_from_file_location("depthcam_shm_ring", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # its dataclass looks itself up there
    spec.loader.exec_module(module)
    return module.ShmRingWriter


def intrinsics(width: int, height: int, hfov_deg: float) -> dict:
    """A pinhole with square pixels and the centre in the middle, from the horizontal field of view."""
    fx = (width / 2.0) / math.tan(math.radians(hfov_deg) / 2.0)
    return {"fx": fx, "fy": fx, "cx": width / 2.0, "cy": height / 2.0, "width": width, "height": height,
            "depth_unit_m": 0.001}


def floor_plane(height_m: float, down_deg: float) -> tuple[tuple[float, float, float], float]:
    """The floor in camera space (X right, Y down, Z forward) as depthcam writes it: `normal . p + d` is the
    height above the floor. `down_deg` is how far the camera looks down from level. HMR Studio's own
    `FloorFrame.from_pose` takes the tilt from straight down instead: that tilt is 90 - down_deg."""
    p = math.radians(down_deg)
    return (0.0, -math.cos(p), -math.sin(p)), float(height_m)


def open_source(args) -> tuple[cv2.VideoCapture, float]:
    if args.file:
        cap = cv2.VideoCapture(str(Path(args.file).expanduser()))
        if not cap.isOpened():
            sys.exit(f"cannot open {args.file}")
        return cap, cap.get(cv2.CAP_PROP_FPS) or 30.0
    cap = cv2.VideoCapture(args.camera, cv2.CAP_AVFOUNDATION)
    w, h = (int(v) for v in args.size.split("x"))
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, w)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, h)
    cap.set(cv2.CAP_PROP_FPS, args.fps)
    if not cap.isOpened():
        sys.exit("cannot open the camera. macOS asks once for camera access for the app this runs in "
                 "(Terminal, iTerm, VS Code); if it was refused, allow it in System Settings > Privacy & "
                 "Security > Camera and start again")
    return cap, float(args.fps)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--camera", type=int, default=0, help="AVFoundation camera index (default 0, the built-in camera)")
    p.add_argument("--file", default=None, help="loop this video at its own frame rate instead of a camera")
    p.add_argument("--size", default="1280x720", help="camera picture size (default 1280x720)")
    p.add_argument("--fps", type=float, default=30.0, help="camera frame rate (default 30)")
    p.add_argument("--shm-name", default="webcam-hmr", help="ring name; HMR Studio reads it with --shm NAME")
    p.add_argument("--hfov", type=float, default=DEFAULT_HFOV,
                   help=f"horizontal field of view in degrees (default {DEFAULT_HFOV:g}, the MacBook's FaceTime HD camera)")
    p.add_argument("--height", type=float, default=1.0, help="camera height above the floor in metres (default 1.0)")
    p.add_argument("--tilt", type=float, default=0.0, help="degrees the camera looks DOWN from level (default 0)")
    args = p.parse_args()

    ShmRingWriter = load_ring_writer()
    cap, fps = open_source(args)
    ok, bgr = cap.read()
    if not ok:
        sys.exit("the source gave no picture (camera access refused, or an empty file)")
    height, width = bgr.shape[:2]
    intr = intrinsics(width, height, args.hfov)
    floor = floor_plane(args.height, args.tilt)
    ring = ShmRingWriter(args.shm_name, max_w=width, max_h=height, slots=4)
    zeros = np.zeros((height, width), np.uint16)

    stopping = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stopping.set())

    source = f"file {args.file} at {fps:.2f} fps" if args.file else f"camera {args.camera}"
    print(f"[webcam-live] {source}, {width}x{height}, hfov {args.hfov:g} deg (fx {intr['fx']:.1f} px), "
          f"camera {args.height:g} m above the floor looking {args.tilt:g} deg down "
          f"(HMR reports tilt {90 - args.tilt:g} deg from straight down)", flush=True)
    print(f"[webcam-live] ring '{args.shm_name}' ready", flush=True)

    period = 1.0 / fps
    next_t = time.perf_counter()
    frame_no = 0
    window_t, window_n = time.perf_counter(), 0
    try:
        while not stopping.is_set():
            if frame_no > 0:
                ok, bgr = cap.read()
                if not ok and args.file:
                    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)  # loop the file
                    ok, bgr = cap.read()
                if not ok:
                    print("[webcam-live] the source stopped giving pictures", flush=True)
                    break
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)  # the ring carries RGB (depthcam's Frame.color)
            ring.write(color=rgb, depth=zeros, intr=intr, ts=time.time(), floor=floor)
            frame_no += 1
            window_n += 1
            now = time.perf_counter()
            if now - window_t >= 10.0:
                print(f"[webcam-live] {window_n / (now - window_t):.1f} pictures/s into the ring", flush=True)
                window_t, window_n = now, 0
            if args.file:  # a camera paces itself; a file plays at its own frame rate
                next_t += period
                wait = next_t - time.perf_counter()
                if wait > 0:
                    stopping.wait(wait)
                elif wait < -period:
                    next_t = time.perf_counter()
    finally:
        cap.release()
        ring.close(unlink=True)
        print("[webcam-live] stopped, ring removed", flush=True)


if __name__ == "__main__":
    main()
