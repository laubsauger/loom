# Pom-pom mirror: the input boundary with HMR Studio

What Loom consumes, what HMR Studio provides today, and what each transport costs.
The brief for this boundary is [handoff/HMR-INPUT.md](handoff/HMR-INPUT.md).

## The boundary

Per body and per sample, Loom needs:

- posed vertices in stage space, in a fixed vertex order
- joints in stage space, from the same sample as the vertices
- a tracking id, a sample time and a signal for a discontinuity

Once per topology, Loom needs the triangles and a reference (rest) mesh to sample the roots from.

Loom samples the roots by triangle area on the reference mesh and rebinds them when the topology
changes. The number of roots does not depend on the number of vertices, so the fixture and the live
body can have different topologies.

## Why posed vertices and not the rig stream (2026-12-01)

Hair needs a posed surface: the roots sit on triangles. The pushed rig stream carries parameters only
(`mhrParams[204]`, `shapeParams[45]`). They become a surface only through the MHR body model
(`mhr-body.onnx`: shape blend, pose correctives, skinning). Loom would have to port that decoder to WGSL
or run it as a second inference in the render process. That is large engine work, it competes with the
groom for the GPU, and it repeats what HMR Studio already does in about 10 ms.

The rig stream also carries no joints. Collision capsules, the palms-together gesture and the blade game
need stage-space joints, and today those exist only in the pulled binary frame.

## What HMR Studio provides, read on 2026-12-01

The repository had no commits on that day and everything in it was in flight. Check again before
relying on any line here.

- Body model: MHR (InstantHMR). Fixed topology, 18,439 vertices, 36,874 triangles, 70 joints.
- Service: `ws://host:8785/bridge`, plus `/healthz` and `/api/status` over HTTP.
- Pushed rig JSON (`rig-subscribe`): `frameId`, `ts`, the floor, and per person `trackId`, `score`,
  `root`, `rootFloor`, `footLocked`, `mhrParams[204]`, `shapeParams[45]`. No vertices and no joints.
- Pulled binary frame (`depth-step`): per person `joints2d` 70 x 2, `joints3d` 70 x 3 and
  `vertices` 18,439 x 3 as 32-bit floats; `frameId` and `ts` in its header since 46fcb84.
- The triangles arrive once, in the answer to a `model` request.
- Stage frame `studio-y-up`: right, up, minus forward, with the floor at y = 0. Grounding and foot lock
  are applied on the server, once, to the root, the joints and the vertices together.
- Up to two people by default. Ids come from ByteTrack.

## Not yet provided

Against [handoff/HMR-INPUT.md](handoff/HMR-INPUT.md):

1. A **pushed** frame that carries the vertices and the joints. Since hmr-studio 46fcb84 (2026-12-01, asked
   for by Loom) the pulled mesh frame's header carries `frameId` (steps by 1) and `ts` (the source's own
   clock in seconds: replay time on a replay, so Loom uses its differences, never its absolute value).
2. The rest-pose vertices as a reference mesh, and a topology key.
3. A discontinuity or generation signal, and a stale or held flag.
4. A monotonic capture clock. Today `ts` is wall clock, receive time or replay time, depending on the
   source.
5. An explicit pelvis, hand orientation, and a confidence per joint.
6. A recording that carries meshes, and a capture with two bodies.

## Transport costs

These numbers are arithmetic. None of them is measured.

| Transport | Per frame and person | At 30 Hz | Note |
|---|---|---|---|
| Vertices, 32-bit float | 221 KB | 6.6 MB/s | Nothing on loopback or a wire. Heavy on Wi-Fi. **The choice for now.** |
| Vertices, float16, absolute stage positions | 110 KB | 3.3 MB/s | Not usable, see below. |
| Vertices, int16, relative to the root | 110 KB | 3.3 MB/s | Steps of 0.04 mm in a box of plus or minus 1.28 m. The root itself travels as 32-bit floats. |
| Joint matrices, skinning in Loom | about 6 KB | about 180 KB/s | The answer for wireless. Loses the pose correctives, which the fur hides. Needs stock live skinning in Loom (SPEC row T1584b, open). |

**Why float16 on absolute positions fails.** A 16-bit float has 11 bits of precision: steps of 0.5 mm
between 0.5 and 1 m, 1 mm between 1 and 2 m, 2 mm between 2 and 4 m, 4 mm between 4 and 8 m. A person
3 m from the origin moves in steps of 2 mm. A still picture hides that under the fur. The simulation
does not: it reads velocity from the difference between two positions, and 2 mm over 33 ms is about
6 cm/s of false velocity at every root. The coat trembles at rest, which the brief names as a failure.

Positions relative to the person's root stay inside about 1 m, where float16 steps are 0.5 to 1 mm at
the hands and feet. That is usable. int16 over a fixed box is 25 times finer there for the same size and
is simpler to decode in a shader.

Whatever the transport, the groom does not change: the boundary stays a posed vertex buffer plus joints.

Loom has no node today that takes a live vertex buffer from another process. That node is Phase 2
engine work, and its upload path has not been measured.

## Loom's consumer (2026-12-01)

Body Mesh In (`bodyMeshIn`, SPEC T1891b, T1922b) pulls frames, stamps them against the source cadence and
plays them out from a buffer two sample periods (about 67 ms) behind, blended between the two samples
around each presented frame. Measured against the replay: 30 samples a second, 222 KB each; HMR's compute
goes from about 7 to 12 ms a frame once a client pulls meshes.

## Portable live from a webcam (2026-12-02)

The whole show from the Mac's own camera, with no depth camera and no network:
camera -> `tools/pom-pom-mirror/webcam-live.py` -> a shared-memory ring (`DCSHM001`, the format
`depthcam-studio --shm` writes) -> HMR Studio `--shm` on :8785 -> `body_live`. It replaces
`live-camera.sh`, whose WebRTC hop never connected on this Mac.

### Run it

```
tools/pom-pom-mirror/webcam-live.sh --height 1.0 --tilt 0     # Ctrl-C stops the camera and HMR Studio
tools/pom-pom-mirror/webcam-live.sh --file take.mp4             # a looping video instead of the camera
```

- The first run asks for camera access for the terminal app. Allow it; if it was refused, switch the app
  on in System Settings > Privacy & Security > Camera and start again.
- `--height` is the lens's height above the floor in metres, measured. `--tilt` is how far the camera
  looks down from level (0 level, negative looks up). HMR Studio puts the feet on the floor when they are
  within 30 cm of it: a body floating or sunk means the height is wrong by more than that; a body that
  drifts up or down as the person walks toward the camera means the tilt is wrong.
- `--hfov` (default 72, an estimate: macOS reports no field of view for the FaceTime HD camera) scales
  every distance. To check it, stand on a mark 2.0 m in front of the lens and run
  `~/work/code/hmr-studio/.venv/bin/python -W ignore -c "import json,time;from websockets.sync.client import connect;w=connect('ws://localhost:8785/bridge');w.send(json.dumps({'type':'mesh-options','reset':True}));w.recv();time.sleep(1);w.send(json.dumps({'type':'depth-step','rigOnly':True}));print([p['torsoZM'] for p in json.loads(w.recv())['persons']])"`
  (it restarts tracking where you stand and prints the torso's distance). The right value is
  2·atan(tan(hfov/2) · reading / 2.0); a reading too far means a wider field of view.
- In the Loom desktop app: open `pom-pom-mirror-show.loom.json`, recall `Live` on `presets_source`
  (`panel_operator`, Body), press Play. `body_live` dials `ws://localhost:8785/bridge` every second.
  Record with its Record pulse or `pnpm body:record public/media/pom-pom-mirror/takes/<name>.loomtake --seconds 20`.

### Measured

On the M3 Max, mains: the camera gives 1280x720 at 30.1 pictures a second; converting and writing a frame
into the ring takes 0.16 ms (p95 0.29). HMR Studio runs at 30.1 frames a second, 7.4 ms a frame with no
client and 11.5 ms while `pnpm body:record` pulls meshes; the take recorded 299 frames in 9.91 s, arrival
intervals p05 19.9, median 33.9, p95 46.5 ms. Loom's playout adds its 67 ms on top. Camera exposure and
capture latency were not measured. Proof: a 10 s take through this path
(`public/media/pom-pom-mirror/takes/webcam-live-check.loomtake`, from the recording below) renders the
Long Pom-Pom look in `pnpm render`.

### Why the depth plane is zeros

HMR Studio's ring reader takes only slots that carry both colour and depth, so a depth plane must be
written. A monocular metric depth model in that plane was measured against real depth. Depth Pro 2 S
(Core ML, Loom's desktop model cache, `.cache/depthpro2-coreml`) was the candidate: metric, already on
this Mac, 22 ms a run at 640x360 on the GPU and 53 ms on the Neural Engine from Python (Depth Anything
V2's Core ML models on this Mac give relative depth only; Marigold, a 15 GB diffusion model, was not tried). The recording
`grid-narrative-1122` (Orbbec Femto Bolt, 60 s, 1,800 frames, floor fitted from its depth) was fed
through the ring into HMR Studio with four depth planes, in lockstep, every frame pulled as Loom pulls it
(`tools/pom-pom-mirror/webcam-depth-eval.py`). The pictures are identical, so HMR's pose is too; only the
root placement differs.

| depth plane | root vs the real-depth run, horizontal, median / p95 | torso Z error, median / p95 | root jitter, depth axis | travel in 60 s | planted-foot slide, mean / p95 per frame | feet locked | HMR ms a frame |
|---|---|---|---|---|---|---|---|
| real ToF (reference) | 0 | 0 | 8.3 mm | 22.6 m | 2.1 / 8.3 mm | 76 % | 11.7 |
| zeros, before hmr-studio d64f2a1 | 182 / 422 mm | 219 / 502 mm | 6.4 mm | 11.4 m | 6.2 / 23.2 mm | 55 % | 12.0 |
| **zeros, since hmr-studio d64f2a1 (shipped)** | 59 / 131 mm | 116 / 189 mm | 8.6 mm | 21.4 m | 3.4 / 15.2 mm | 77 % | - |
| Depth Pro 2 S, GPU, every frame | 49 / 183 mm | 48 / 190 mm | 19.3 mm | 24.3 m | 13.7 / 38.3 mm | 24 % | 18.6 |
| the same, smoothed (0.25 a run, gated at edges) | 49 / 184 mm | 49 / 178 mm | 15.4 mm | 23.7 m | 10.1 / 32.7 mm | 40 % | 11.2 |
| Depth Pro 2 S on the Neural Engine | 48 / 183 mm | 49 / 187 mm | 19.6 mm | 24.2 m | 14.2 / 38.2 mm | 23 % | 64.7 |
| no depth and fx 0 (HMR's RGB-only branch) | 1880 / 2155 mm | 1824 / 2073 mm | 12.7 mm | 27.7 m | 8.8 / 28.7 mm | 40 % | 13.1 |

Jitter is the RMS of the root minus its centred 9-frame mean; planted feet are the reference run's feet
within 5 cm of the floor and slower than 0.3 m/s.

Depth Pro places the body nearly four times better, but it is not kept: its root jitters 2.4 to 3 times as
much as with zeros along the depth axis and planted feet slide 1.6 to 2.3 times as far, which the coat turns into trembling (see the
float16 note above), and its cost has no free place. On the Neural Engine it pushes HMR Studio from 12 to
55-65 ms a frame, below 30 frames a second; on the GPU it takes 22-25 ms a run beside the show's 14-16 ms
frame. Its torso depth is right on average (0.995 of the ToF, median) but moves 1.1 % from frame to frame
(25-32 mm at 2.2 m, against the ToF's 5-6 mm), and smoothing the map at 0.25 or 0.10 a run cut the jitter
only from 19 to 15 mm. Core ML's predict also holds Python's GIL for its whole run, so the model has to
live in its own process. The fx-0 row is not an option: HMR Studio then assumes a focal of 1.05 times the
picture's diagonal (45 degrees across 1280x720), and every distance is about twice too far.

### Fixed 2026-12-02: HMR Studio read zeros as a depth dropout

With a zero depth plane and a focal length, `DepthMHRAligner.align` (hmr_studio/fusion.py) used to count
the frame as having depth, find no valid torso sample and take the ToF-dropout branch on every frame,
adding only half of each monocular step: the body moved half as far as the person (11.4 m against
22.6 m). hmr-studio PR #1 (`d64f2a1`) treats a plane with no valid pixel anywhere as RGB-only, using the
given intrinsics (so the webcam's own field of view), while an empty plane within 0.5 s of a valid one is
still a dropout (`depth_stale_s`); a scan of all 12 Femto recordings (18,141 frames) found no real
dropout that empties the whole plane. Zeros now travel 21.4 m of 22.6 and keep feet locked 77 % of the
time (table above). Pull hmr-studio to get it.

## On the studio's Windows box (2026-12-04)

The show ran live for the first time on the studio's NVIDIA box: Femto Bolt above the mirror ->
depthcam-studio -> a shared-memory ring -> HMR Studio (TensorRT) -> `body_live` in Loom's desktop app.

### Run it

Start the camera, then HMR Studio, then the desktop app (`pnpm desktop:preview`). In the app: open
`pom-pom-mirror-show.loom.json`, recall `Live` on `presets_source` (`panel_operator`, Body), press
Play. HMR Studio must start after the camera, and again after every camera restart: it holds the
ring the camera created.

### Mirror

`presets_mirror` (`panel_operator`, Body, beside `presets_source`): `Off` | `On`. `On` switches
`transform_mirror` in, a horizontal flip of the finished picture between `switch_stage` and
`output_stage`. Use it when the picture is projected from behind with the camera facing the
visitor, so the figure moves as a reflection does. `Off` bypasses the node: 123 passes, and the
frame is byte-identical to the show before the switch existed. `On` is 124 passes, and its frame
flipped back equals `Off` exactly.

### Measured

HMR Studio on an RTX 4090 through TensorRT: 5 to 6 ms a frame with nobody in view. A first start
builds the engines (about 6 minutes); later starts take under 20 s.

Frames delivered by HMR Studio, counted per 250 ms window, nobody in view:

| camera to HMR Studio | min | p10 | median | max |
|---|---|---|---|---|
| WebRTC on the same box (`--remote`) | 14.8 | 22.2 | 29.8 | 45.3 |
| shared-memory ring (`--shm`) | 27.0 | 29.7 | 30.0 | 33.6 |

Over WebRTC the mesh jumped, paused and caught up, and lagged the body by close to a second. On
the ring, `pnpm body:record` on the box took 451 frames in 14.95 s (30.10 a second), arrival
intervals p05 28.2, median 33.2, p95 38.2, max 54.2 ms, no empty answers. On one box, use the ring.

Not measured: the delay from the lens to the picture, and Loom's frame time on that box.

### Found on the way (all fixed in HMR Studio)

- The body lay on its back. HMR Studio read the camera server's calibrated floor, then replaced it
  with a fit of the first twelve live depth frames: with a person 1.2 m from the lens the largest
  plane is not the floor. It now keeps the camera server's floor.
- Its NVIDIA install had no CUDA libraries and no TensorRT, and installed the CPU build of
  onnxruntime over the GPU build.

## When it glitches

A glitch seen in the studio can only be found afterwards if the stream was recorded while it happened.
Run all four of these for the whole session, from the Loom checkout on the machine that runs Loom.

1. **Record what Loom receives, in two-minute takes.** A take stays in memory until it is written, and
   the report reads a file whole (Node reads at most 2 GB), so record in a loop:

   ```
   mkdir -p public/media/pom-pom-mirror/takes/studio
   while true; do pnpm body:record public/media/pom-pom-mirror/takes/studio/studio-$(date +%Y%m%d-%H%M%S).loomtake --seconds 120 || sleep 1; done
   ```

   Add `--url ws://<host>:8785/bridge` when HMR Studio runs on another machine. Each take is about
   0.45 GB with the camera pictures (14 GB an hour); keep the pictures, because `pnpm body:frames`
   turns them into the camera's view of the glitch. A second or so is lost between takes. The recorder
   is a second client pulling meshes. One client took HMR's compute from about 7 to 12 ms a frame; two
   were not measured, so check `latencyMs` in the health log below.

2. **Save HMR Studio's health once a second:**

   ```
   while true; do echo "$(date +%H:%M:%S) $(curl -s -m 1 http://localhost:8785/healthz)"; sleep 1; done >> hmr-healthz-$(date +%Y%m%d-%H%M%S).log
   ```

   It records `fps`, `computeFps`, `latencyMs`, `persons`, `peers` and `depthEnabled` once a second.

3. **When you see a glitch, write down:** the wall-clock time to the second (`date +%H:%M:%S` in a spare
   terminal), the look recalled on `presets_looks`, what the figure did (a pop, a freeze, jitter, a limb
   flicking, the coat starting over, the body sinking or floating) and what the performer was doing. In
   Loom's Performance tab, set the timeline to 60 s, press Pause and take a screenshot. Then note the
   Frame row: `gpu time`, `frames`, `held ticks` and `timing lost` when it shows. A spike tick or a
   recompile line at that time means Loom's rendering hitched. Without one, the cause is in the stream,
   and the take shows it.

4. **If you can, record the depth camera for the same minutes,** so the same input can be replayed
   through HMR Studio here. On the depthcam-studio box:

   ```
   curl -X POST http://<box>:8777/api/record/start -H 'content-type: application/json' -d '{"seconds": 1800}'
   curl http://<box>:8777/api/record            # frames and dropped while it runs
   curl -X POST http://<box>:8777/api/record/stop
   ```

   The viewer's Record button does the same. The recording goes to
   `~/.depthcam-studio/recordings/take-<date>-<time>/` (or `--record-dir`), about 1 GB a minute at
   1280x720, 30 fps. Bring the folder. Here it plays with `./hmr-studio --replay <name>`.

**Afterwards:**

```
node --import ./src/tooling/alias-hooks.ts tools/pom-pom-mirror/take-report.ts <take>.loomtake --csv <take>.csv
pnpm body:frames <take>.loomtake <outdir> --fps 30 --from <S> --seconds 4 --keypoints
```

The report replays the take through Body Mesh In's own session and playout, `body_live`'s
settings. Per second and in total, it shows:

- arrival gaps
- HMR frame-number skips
- jitter against HMR's clock
- persons and the shown track
- generation rises with the rule that raised them
- frames without the person
- rendered freezes
- hip, vertex and floor jumps against the previous samples' velocity

It ends with a VERDICT that ranks the worst moments with their times. Times are seconds into the take.
The report also prints the take's start as the file's time minus its duration, accurate to about a
second. Match that against the written-down times and the health log.
