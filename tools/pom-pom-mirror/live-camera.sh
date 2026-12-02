#!/usr/bin/env bash
# SUPERSEDED 2026-12-02 by webcam-live.sh (same folder): the camera reaches HMR Studio through a shared-memory
# ring there, with no network and no WebRTC. Kept only as a record of the WHEP route; do not use it.
#
# Pom-pom mirror, live from an ordinary camera (no depth camera): the Mac's camera (or a video file)
# -> MediaMTX (RTSP in, WebRTC/WHEP out) -> HMR Studio in its RGB-only mode (--whep) on :8785
# -> Loom's Body Mesh In (`body_live`, show file source Live).
#
# HMR Studio estimates the 3D body from colour alone; depth only refines metric placement, so no depth
# camera and no depth model is needed. Without depth it cannot measure the floor, so the camera's height
# above the floor and its tilt are given here (--height, --tilt).
#
# usage: tools/pom-pom-mirror/live-camera.sh [--camera N | --file video.mp4] [--height M] [--tilt DEG]
#   --camera N   AVFoundation video device (default 0; list: ffmpeg -f avfoundation -list_devices true -i "")
#   --file F     loop a video file instead of a camera (a test without a person in front of the Mac)
#   --height M   camera height above the floor in metres (default 1.0: a laptop on a desk)
#   --tilt DEG   camera tilt from straight down in degrees (default 90: looking level)
# STATUS 2026-12-01: the WebRTC hop does not connect on this Mac (ICE stays 'checking' between HMR Studio's
# aiortc and MediaMTX; the firewall blocks unknown Pythons). Waiting on a direct camera source in HMR Studio.
# Stop with Ctrl-C: it stops all three. Port 8785 must be free (stop any other HMR Studio first).
set -euo pipefail

CAMERA=0
FILE=""
HEIGHT=1.0
TILT=90
while [ $# -gt 0 ]; do
  case "$1" in
    --camera) CAMERA="$2"; shift 2 ;;
    --file) FILE="$2"; shift 2 ;;
    --height) HEIGHT="$2"; shift 2 ;;
    --tilt) TILT="$2"; shift 2 ;;
    -h|--help) sed -n 2,19p "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

HMR_DIR="${HMR_STUDIO_DIR:-$HOME/work/code/hmr-studio}"
for tool in mediamtx ffmpeg curl; do
  command -v "$tool" >/dev/null || { echo "needs $tool on PATH (brew install $tool)" >&2; exit 1; }
done
[ -x "$HMR_DIR/hmr-studio" ] || { echo "HMR Studio not found at $HMR_DIR (set HMR_STUDIO_DIR)" >&2; exit 1; }
if curl -s -m 1 http://localhost:8785/healthz >/dev/null; then
  echo "port 8785 is taken: another HMR Studio is running; stop it first" >&2; exit 1
fi

WORK="$(mktemp -d -t pom-pom-live)"
cat > "$WORK/mediamtx.yml" <<'YML'
logLevel: warn
rtsp: yes
rtspAddress: 127.0.0.1:8554
webrtc: yes
webrtcAddress: 127.0.0.1:8889
rtmp: no
hls: no
srt: no
api: no
paths:
  pompom-cam: {}
YML

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

# Reuse a MediaMTX that already serves the default ports (the studio often runs one); else start one.
if lsof -nP -iTCP:8889 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "using the MediaMTX already on :8554/:8889"
  PIDS+=("")
else
  mediamtx "$WORK/mediamtx.yml" > "$WORK/mediamtx.log" 2>&1 &
  PIDS+=($!)
  sleep 1
fi

# H.264 baseline, no B-frames, a keyframe a second: what a WebRTC reader takes without transcoding.
ENCODE=(-c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -pix_fmt yuv420p -bf 0 -g 30 -f rtsp rtsp://127.0.0.1:8554/pompom-cam)
if [ -n "$FILE" ]; then
  ffmpeg -hide_banner -loglevel warning -re -stream_loop -1 -i "$FILE" -vf "scale=1280:720,fps=30" "${ENCODE[@]}" > "$WORK/ffmpeg.log" 2>&1 &
else
  # macOS asks once for camera access for the app this runs in.
  ffmpeg -hide_banner -loglevel warning -f avfoundation -framerate 30 -video_size 1280x720 -i "$CAMERA:none" -vf "fps=30" "${ENCODE[@]}" > "$WORK/ffmpeg.log" 2>&1 &
fi
PIDS+=($!)
sleep 2
if ! kill -0 "${PIDS[1]}" 2>/dev/null; then
  echo "the picture source stopped:"; cat "$WORK/ffmpeg.log"; exit 1
fi

echo "camera -> MediaMTX ok; starting HMR Studio (RGB only) on :8785 ..."
(cd "$HMR_DIR" && exec ./hmr-studio --whep http://127.0.0.1:8889/pompom-cam/whep --device ane --port 8785 --headless \
  --floor-height "$HEIGHT" --floor-tilt "$TILT") &
PIDS+=($!)

for _ in $(seq 1 120); do
  if curl -s -m 1 http://localhost:8785/healthz | grep -q '"ready": *true'; then break; fi
  kill -0 "${PIDS[2]}" 2>/dev/null || { echo "HMR Studio stopped"; exit 1; }
  sleep 1
done
echo "live: HMR Studio on ws://localhost:8785/bridge. In Loom: show file, Controls > Body > Live, Play."
echo "health: curl -s http://localhost:8785/healthz   stop: Ctrl-C"
wait "${PIDS[2]}"
