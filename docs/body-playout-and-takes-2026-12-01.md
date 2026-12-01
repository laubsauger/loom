# Body Mesh In: a playout buffer, recorded takes and offline replay (T1922b)

Design note, 2026-12-01. Follows [`live-body-mesh-design-2026-12-01.md`](live-body-mesh-design-2026-12-01.md)
(T1891b). Three things, one path: the live body is played out like a network stream instead of
glided; the stream can be recorded as a take; a take plays through the same playout at the frame
clock, so it renders the same in the app, in `pnpm render`, in the helper and in a Dawn test.

## 1. The stutter, measured

The owner ran the pom-pom show live against HMR Studio's replay: choppy at 60 fps, "really stuttery
with massive gaps" at 30. Measured in headless Chromium on the GPU (`chromium-gpu` settings), the
live body network at 30 fps, the left wrist read back from the joints buffer on every presented
frame for 15 s, HMR Studio in replay on the same machine:

| | before (T1891b glide) | after (playout) |
| --- | --- | --- |
| presented frames | 450 (30.1/s) | 450 (30.1/s) |
| frames where the wrist did not move while the person moved | **429 of 448** | **1 of 447** |
| wrist step per frame, median | 0 mm | 20.5 mm |
| \|second difference\| per frame, median (how much the step itself jumps) | 0 mm (frozen, then jumps of up to 0.4 m) | 9.4 mm |
| HMR Studio samples | 30.0/s, intervals 14 to 58 ms (p05 21, median 35, p95 46) | same |
| HMR compute (its log) | 12.0 to 12.7 ms with a Loom client (6.5 to 6.9 ms without) | same |

The "after" window holds six sample-to-sample wrist jumps of 0.1 to 0.47 m in HMR Studio's own
stream (a tracking glitch the playout shows as it came); its mean step is 25.5 mm and its mean
second difference 18.1 mm with them, 0.71 of a step.

The cause is the glide (`body-mesh.wgsl.ts` before this row): a sample's glide started on the first
frame that SAW it, from the pose shown then, with weight 0 on that frame. At 30 fps nearly every
frame sees a new sample, so nearly every frame restarts the glide at weight 0 and the body does not
move; it moves only on the rare frame without a new sample. At 60 fps half the frames move. The
"gaps" are that, not HMR Studio stalling: its stream held 30.0 samples a second throughout.

Plot: `renders/pom-pom-mirror/live/stutter-before-after.png` (main checkout).

## 2. The playout buffer

The standard answer for interpolating a jittery stream (a game client's entity interpolation, an
RTP jitter buffer): render the past at a fixed delay, between the two samples that bracket it.

- **Stamps.** Each sample is stamped on arrival (the page's `performance.now()`), locked to the
  source's cadence: the period is the least-squares slope of the last 30 arrivals against their
  frame numbers (a frame a slow pull skipped is counted when an interval exceeds 1.8 periods), and
  the stamp is the previous stamp plus a period, moved 1/8 of the way toward the arrival. On the
  measured arrivals: consecutive stamps 0.63 to 0.67 ms (sd) from a period apart, against 8.5 to
  8.9 ms for the raw arrivals; arrival minus stamp p95 8 ms, max 18 ms. A gap of four periods or a
  discontinuity starts the lock again.
- **The time shown.** A frame presented at `now` shows the body at `T = now − D`, mixed between the
  two samples whose stamps bracket T. D (Delay) defaults to two periods (67 ms at 30 Hz): one to mix
  between, one of room for a late sample. Replaying the measured arrivals: no underflow at 1.5 or 2
  periods, 12 to 109 extrapolated frames in 300 to 450 at one period.
- **Underflow.** Nothing after T: the last two samples are extrapolated for at most half a period
  past the newest, then the newest is held. The `playout` channel says which (1 between, 2
  extrapolating, 3 holding).
- **Discontinuities** (a new person, lost and found, reconnect, topology) are never mixed across: the
  old pose holds until T reaches the new sample.
- **Where it runs.** The choice is made outside the graph (`devices/body-playout.ts`) for each
  rendered frame: the backend now hands a fed buffer's source the frame being rendered
  (`MediaSource.currentFrame(frame)`, one object for every source of one render), so the two slots
  and the selector are answered for one time. The GPU holds two sample slots and a 16-byte
  selector (from slot, to slot, weight); a sample is uploaded once, into the slot the pair does not
  need. The pose pass is `mix(slot[from], slot[to], weight)`, placed. Nothing carries from frame to
  frame on the GPU any more (the latch and state buffers and the advance pass are gone), so a frame
  is a function of its selector and slots.
- **The generation channel** follows the sample SHOWN, so a network resetting on it resets on the
  frame the picture changes.

Not changed: the paced frame gate. In the lane, 95 % of presented frames came 33.3 ms apart and the
rest 25 or 41.7 ms, where the lane's own rAF ticks jitter (7.6 to 9.3 ms, 120.4/s); callback lag was
under 0.5 ms (p95), so the gate's reading of `performance.now()` is not the cause. The desktop app on
a real display was not measured from here. With the playout, a frame drawn early or late shows the
body where it was at its own time.

## 3. How TouchDesigner and Notch record and replay a live input

| | Record | Store | Replay |
| --- | --- | --- | --- |
| TouchDesigner, [Record CHOP](https://derivative.ca/UserGuide/Record_CHOP) | Channels sampled each cook while Active (or Auto Range from a trigger); missed samples filled by Interpolation (Hold, Linear, Cubic) | In the CHOP, saved as `.chan`/`.clip`/`.bclip` | [File In CHOP](https://derivative.ca/UserGuide/File_In_CHOP): the channels, Extend Left/Right Hold or Cycle |
| TouchDesigner, [Cache SOP](https://derivative.ca/UserGuide/Cache_SOP) | One snapshot of the input geometry per cook while Active, Step Size apart | In memory only (Cache Size); Pre-Fill re-cooks on open | Output Index (0 newest) |
| TouchDesigner, [Kinect Azure TOP](https://derivative.ca/UserGuide/Kinect_Azure_TOP) | No playback on the operator (a `kinectRecorder` palette is linked, undocumented) | | |
| Notch, [Kinect setup](https://manual.notch.one/0.9.23/en/topic/kinect-setup) | Devices > Capture Kinect Data, from now until switched off (15 fps) | `.kinect` (colour and depth), `.kskel` (skeleton) as resources | The resource on the source or skeleton node's Kinect Stream parameter overrides the live sensor |
| Loom today | Nothing: a live body exists only while the socket is open | | |
| Loom, this row | A take of the stream, from the node or `pnpm body:record` | `.loomtake`: arrivals, persons, int16 posed vertices, joints, 2D joints, bbox, camera JPEG | Body Mesh In's Source: Take, played at the frame clock through the same playout |

Notch's shape is the one taken: the device node itself switches between the live device and a
recording, so nothing downstream changes. TD's Record CHOP shows what to keep per sample (the
value when it arrived, not resampled to the cook rate): Loom records each sample with its arrival
time and lets the playout resample it, exactly as it resamples the live stream.

## 4. The take file (`.loomtake`)

A small documented binary, because no format the repo reads holds this (a GLB clip bakes joint
rotations, not posed vertices with arrival times; a movie holds pictures). Little-endian, every
section 4-byte aligned:

```
"LOOMTAKE"  u32 headerBytes  JSON header (space-padded to 4)
faces       u32 × 3T, the triangles once
events      32 bytes each: f64 arrivalMs (from the take's start), u32 kind (1 frame, 2 empty,
            3 open, 4 closed), u32 persons, u32 dataOffset, u32 dataBytes, u32 previewOffset,
            u32 previewBytes
data        per frame, per person: u32 flags (1: trackId present), i32 trackId, f32 score,
            f32 step (metres per unit), f32 origin x y z, f32 bbox × 4 (image fraction),
            f32 joints2d J × 2 (image fraction), then joints3d J × 3 and vertices V × 3,
            each int16 (origin + q × step) or f32 (encoding "f32"), padded to 4 bytes;
            then the frame's camera JPEG, when recorded with pictures
```

The JSON header names the format version, the source address, the model family and coordinates,
the counts (vertices, joints, triangles), the encoding, the default step, the duration, the event
count, and the section offsets.

**int16, relative to the hips.** The origin is the hips' midpoint (MHR70's joints 9 and 10), or the
vertices' centroid when the joints are unnamed; the step is 2⁻¹⁴ m (0.061 mm), a box of ±2 m, which
holds any pose about the hips. A power of two decodes exactly in f32 (`origin + q × step` is one
rounding). A person who does not fit is stored with a coarser power of two for that sample, never
clamped. Measured error on the recorded 20 s take: see the T1922b report. `f32` keeps the stream
bit for bit.

## 5. Replay

Body Mesh In gains **Source** (Live, Take), **Take** (a `.loomtake` under `public/media` or the
project's folder), **Take Speed**, **Take Offset**, **Take Loop** (Mesh File In's clip parameters).
The take's time is `absTime × Speed + Offset`, wrapped over its duration when Loop is on and held at
the end otherwise. Its events are replayed into a body session at their recorded arrival times
(the same session the socket feeds: person choice, discontinuities, the reference, the cadence
lock), and each frame's slots and selector come from the same playout at that time. A loop or a
seek back starts the session again from the take's start; the generation channel keeps rising
across laps. The GPU side holds no state, so a frame is a function of its time: two renders of one
frame are byte-identical and a render can start anywhere.

The hosts that read the file: the app (fetched), `pnpm render` and the headless harness (read from
disk, measured before the first compile as Mesh File In is), the headless helper (read and measured
through the bus). Recording: the node's Record pulse records Record Seconds of the live stream and
downloads the file; `pnpm body:record <out> --seconds S [--url …]` records from HMR Studio directly.

## Follow-ups

- HMR Studio's mesh frame carries no frame id and no capture time (`snap.frame_id`, `snap.ts` exist
  server-side; `encode_mesh` does not send them). With `frameId` the skip count would be exact
  instead of inferred; with a capture time the stamps would be the source's own.
- A live camera texture on Body Mesh In (the JPEG decoded in the page) for a live quad.
