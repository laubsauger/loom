#!/usr/bin/env bash
# Pom-pom mirror, live from a plain webcam on this Mac: no depth camera, no network, no WebRTC.
#   camera (or a looping video) -> webcam-live.py -> shared-memory ring 'webcam-hmr' (DCSHM001)
#   -> HMR Studio --shm on :8785 -> Loom's Body Mesh In (`body_live`, ws://localhost:8785/bridge)
#
# RUN IT
#   tools/pom-pom-mirror/webcam-live.sh                       # the built-in camera, 1 m high, level
#   tools/pom-pom-mirror/webcam-live.sh --height 1.2 --tilt 10  # camera 1.2 m above the floor, 10 deg down
#   tools/pom-pom-mirror/webcam-live.sh --file take.mp4         # a looping video instead (no person needed)
#   Stop with Ctrl-C: it stops HMR Studio and the camera together.
#
# FIRST TIME: macOS asks once for camera access for the app this runs in (Terminal, iTerm, VS Code).
#   Allow it. If it was refused: System Settings > Privacy & Security > Camera, switch the app on, start again.
#
# CAMERA PLACE: with no depth HMR Studio cannot measure the floor, so tell it where the camera is.
#   --height M   the lens's height above the floor in metres, measured (a laptop on a desk is about 1.0)
#   --tilt DEG   how far the camera looks DOWN from level (0 = level; a lid leaned back looks up: negative)
#   HMR puts the feet on the floor when they are within 30 cm of it. A body floating above or sunk into
#   Loom's floor means the height is off by more than that; drifting up or down as the person walks
#   toward the camera means the tilt is off.
#   --hfov DEG   horizontal field of view (default 72: the MacBook's FaceTime HD camera, an estimate). Every
#   distance scales with it; projects/pom-pom-mirror/HMR-BOUNDARY.md has a two-minute check.
#
# IN LOOM (the desktop app): open projects/pom-pom-mirror/pom-pom-mirror-show.loom.json, recall preset
#   `Live` on `presets_source` (operator panel: Body > Live), press Play. `body_live` dials
#   ws://localhost:8785/bridge every second until HMR Studio answers. Record a take with its Record pulse,
#   or from a terminal: pnpm body:record public/media/pom-pom-mirror/takes/<name>.loomtake --seconds 20
#
# Known limit (HMR Studio, 2026-12-02): it reads the all-zero depth plane as a depth camera that dropped
# out, and moves the body only half as far as the person walks. See HMR-BOUNDARY.md.
#
# Other options pass through to webcam-live.py (--camera N, --size WxH, --fps, --shm-name):
# tools/pom-pom-mirror/webcam-live.py --help. HMR_STUDIO_DIR and DEPTHCAM_STUDIO_DIR point at the two
# checkouts (default ~/work/code/hmr-studio and ~/work/code/depthcam-studio).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HMR_DIR="${HMR_STUDIO_DIR:-$HOME/work/code/hmr-studio}"
PY="${WEBCAM_LIVE_PYTHON:-$HMR_DIR/.venv/bin/python}"
PORT=8785
SHM=webcam-hmr
prev=""
for arg in "$@"; do
  case "$arg" in -h|--help) sed -n 2,34p "$0"; exit 0 ;; esac
  [ "$prev" = "--shm-name" ] && SHM="$arg"
  prev="$arg"
done

[ -x "$HMR_DIR/hmr-studio" ] || { echo "HMR Studio not found at $HMR_DIR (set HMR_STUDIO_DIR)" >&2; exit 1; }
[ -x "$PY" ] || { echo "no Python at $PY (HMR Studio's .venv; set WEBCAM_LIVE_PYTHON)" >&2; exit 1; }
command -v curl >/dev/null || { echo "needs curl" >&2; exit 1; }
if curl -s -m 1 "http://localhost:$PORT/healthz" >/dev/null || lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $PORT is taken (another HMR Studio?); stop it first" >&2; exit 1
fi

LOG="$(mktemp -t webcam-live)"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill -INT "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT INT TERM

"$PY" "$HERE/webcam-live.py" "$@" > >(tee "$LOG") 2>&1 &
PIDS+=($!)
# Wait for the first picture in the ring (the camera permission prompt can hold this up).
for _ in $(seq 1 240); do
  grep -q "ring '$SHM' ready" "$LOG" 2>/dev/null && break
  kill -0 "${PIDS[0]}" 2>/dev/null || { echo "webcam-live.py stopped"; exit 1; }
  sleep 0.5
done
grep -q "ring '$SHM' ready" "$LOG" || { echo "no picture after 2 minutes"; exit 1; }

echo "picture -> ring '$SHM' ok; starting HMR Studio on :$PORT ..."
(cd "$HMR_DIR" && exec ./hmr-studio --shm "$SHM" --device ane --port "$PORT" --headless) &
PIDS+=($!)

for _ in $(seq 1 120); do
  if curl -s -m 1 "http://localhost:$PORT/healthz" | grep -q '"ready": *true'; then break; fi
  kill -0 "${PIDS[1]}" 2>/dev/null || { echo "HMR Studio stopped"; exit 1; }
  sleep 1
done
echo "live: HMR Studio on ws://localhost:$PORT/bridge. In Loom: show file, presets_source > Live, Play."
echo "health: curl -s http://localhost:$PORT/healthz   stop: Ctrl-C"
# Stop both when either ends (bash 3.2 has no wait -n).
while kill -0 "${PIDS[0]}" 2>/dev/null && kill -0 "${PIDS[1]}" 2>/dev/null; do sleep 1; done
