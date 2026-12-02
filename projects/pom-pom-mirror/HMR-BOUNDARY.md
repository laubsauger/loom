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
| **zeros (shipped)** | 182 / 422 mm | 219 / 502 mm | 6.4 mm | 11.4 m | 6.2 / 23.2 mm | 55 % | 12.0 |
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

### What is off: HMR Studio reads zeros as a depth dropout

With a zero depth plane and a focal length, `DepthMHRAligner.align` (hmr_studio/fusion.py) counts the
frame as having depth, finds no valid torso sample, and takes the ToF-dropout branch on every frame:
the root holds and adds HALF of each monocular step (clipped at 8 cm), with no velocity. The body moves
half as far as the person (11.4 m against 22.6 m above). The RGB-only branch, a Kalman filter on the
monocular root, is reached only with no depth array or fx 0, and the ring reader skips any slot without
depth. The fix belongs in HMR Studio: treat a depth plane with no valid pixel as no depth (or let the ring
reader pass colour-only slots as `depth=None`). `webcam-live.py` needs no change for it; rerun the table
with `webcam-depth-eval.py` once it lands, since the model is then compared with true monocular placement.
