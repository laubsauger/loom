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
  discontinuity starts the lock again. The first arrivals of a run average their phase (gain 1/n)
  before the lock settles at 1/8, and a residual larger than a period moves it by a period at most.
- **HMR Studio's frame number and clock** (hmr-studio 46fcb84 sends `frameId` and `ts`). With
  them, skipped frames are counted exactly (`frameId` steps), a frame number that goes back or
  leaps more than four is a discontinuity (the replay looped), a late arrival with the next frame
  number is only late (no restart on a page stall), and the period is fitted to HMR Studio's clock
  instead of to the arrivals. The stamps stay locked to the page clock. Measured in the browser
  lane (20 s, 598 samples, 600 presented frames, one page stall of 145 ms), replaying the arrivals
  through three stampings:

  | stamping | consecutive stamp steps, sd | arrival minus stamp, p95 / max | underflow frames at Delay 1 / 1.5 / 2 periods |
  | --- | --- | --- | --- |
  | arrivals only (an older HMR Studio) | 4.96 ms (the stall restarts the lock) | 13.0 / 39.5 ms | 127 / 4 / 3 |
  | frameId and HMR's clock for the period (the default now) | 0.97 ms | 9.8 / 111.8 ms (the stall) | 120 / 15 / 8 |
  | HMR's `ts` as the time base, offset locked | 2.98 ms | 9.2 / 101 ms | 121 / 10 / 8 |

  `ts` itself steps 33.3 ms with an sd of 3.6 ms (13 to 55 ms; the replay reader's clock, not a
  steady capture clock), so taking it as the time base puts that jitter into the playout; the
  frame number with a fitted period does not. The underflows at 1.5 and 2 periods are the one
  page stall (held) and seven extrapolated frames at 1.5 periods.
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
- **Short dropouts (T1942b, 2026-12-02).** The same track id found again within four frame numbers
  of its last sample (at most three frames lost; without frame numbers, four fitted periods of
  arrival time), with no stall, close or change of person between, and no joint or vertex more than
  40 cm from the held pose, is one motion: the playout mixes the held sample and the return, and
  neither `motion` nor `generation` rises. Measured on two takes of HMR Studio's replay (20 s and
  90 s, 22 such returns): the largest move at a return was 18.8 cm; the person's own largest move
  over four frame numbers is 40.7 cm at the 99th percentile; the 20 s take's loop cut moves 97.6 cm
  (HMR Studio's own replay loop moved 30.9 cm and is caught by its frame number going back). At the
  default delay the glide's one catch-up step is at most half of 40 cm, the stream's own
  99.9th-percentile step in a frame (21.3 cm). On the 20 s take this removes the rises at 0.6 and
  8.4 s; 13.3 s (seven frames lost), 15.57 and 15.70 s (a second detection, track 25, took person
  index 0 for three frames) and the loop still rise.
- **Who is followed (T1949b, 2026-12-02).** HMR Studio orders a frame's persons by the detector's
  score, so Person Index 0 used to be whoever scored highest in that frame. Two takes of its replay
  (the 20 s take, and a 95 s one recorded for this row, 2,849 frames) show what takes index 0 from
  the person:

  | where | what (box area: the person's is 0.24 to 0.27) | frames | score against the person's |
  | --- | --- | --- | --- |
  | 20 s take 15.49 s (95 s take 50.15 s) | a fragment, upper box (0.07), 46, 34, 23 cm from the person's pose | 3 | 0.68 / 0.59 |
  | 95 s take 10.15 s | two fragments, upper boxes (0.03, 0.01), 75 to 109 cm off | 2 and 1 | 0.52 / 0.46 |
  | 95 s take 27.35 s | a fragment, lower box (55 to 97 cm off), then the person's body under that id | 3, then 5 | 0.55 / 0.47 |
  | 95 s take 75.75 s | a duplicate of the body, then ByteTrack flips the body between the two ids every frame or two for a second | 23 | 0.79 / 0.77 |
  | 95 s take 93.65 s | a duplicate, then the new id keeps the body for good | 40 | 0.74 / 0.82 |

  The rule: By Index picks a track only when nobody is followed, and then shows that track
  wherever it stands in the frame. While it is missing the pose holds, except that another id
  within 40 cm of the held pose at every joint and vertex is the same body under a new id, followed
  on as one motion (no rise: the 31 such renames on the 95 s take lay 2 to 29 cm from the held pose,
  median 5 cm; the fragments were 46 to 95 cm off on their first frame, though track 25 came to
  23 cm on its third, so a fragment beside a missing person could pass for them for a frame,
  glided and without a rise). When the
  followed track has been gone longer than the dropout bound above (four frame numbers; by the
  arrival clock when the numbers go back at a replay's loop), the index picks again, among tracks
  seen in four frames of their run (a run ends when a track is missing from more than four
  frames): every fragment lived one to three frames. The first frame a session sees counts as seen
  (its people were in view before it looked: a take still shows its body from its first frame), and
  a track once shown stays established. Index order stays the detector's: once fragments are
  kept out, the takes never offer a choice between two established people.

  | generation rises after the first frame, Person Index 0, 30 rendered frames a second | before | after |
  | --- | --- | --- |
  | 20 s take | 3 (13.30, 15.57, 15.70 s) | 1 (13.30 s, seven frames lost) |
  | 95 s take | 31 | 2 (47.97 s, seven frames lost; 58.23 s, the replay's loop) |
  | frames holding a stale pose (tracked 0), 20 s / 95 s | 14 / 27 | 14 / 27 |

  Without the rename the 95 s take keeps a rise at 93.93 s and holds 57 stale frames. TD's Body
  Track CHOP has the same two parts: persistent ids, and a probation age before an id is given.
- **A long loss, and a stream that falls behind (T1995b, 2026-12-02).** `tools/pom-pom-mirror/take-report.ts`
  found two glitches. At 13.2 s of the 20 s take HMR Studio detected nobody for seven frames and
  the person came back 44.7 cm from the held pose (hips 13.5 cm), past both bounds above: the body
  held six frames, snapped 50.6 cm in one frame and generation rose (every look reseated). And a
  lasting +150 ms rise in latency (frame numbers consecutive) held the body 23 frames, because the
  lock moves a stamp at most an eighth of a period a sample.

  The person's own motion, the farthest any joint or vertex moved between their samples a given
  number of frame numbers apart (20 s take / 10 s webcam take / a 110 s replay take recorded for
  this row; 99th percentile, then max):

  | frame numbers apart | 99th percentile, cm | max, cm |
  | --- | --- | --- |
  | 4 | 38.2 / 33.0 / 40.9 | 40.8 / 36.0 / 76.0 |
  | 5 | 44.4 / 39.8 / 48.2 | 48.2 / 40.7 / 85.6 |
  | 8 | 67.2 / 55.6 / 68.0 | 69.2 / 57.6 / 106.9 |
  | 10 | 78.8 / 62.8 / 80.2 | 84.5 / 65.5 / 116.6 |

  So the same track id may come back within ten frame numbers (`RETURN_GAP_PERIODS`) and as far
  as 3 m/s carries a person in the time missing, never less than 40 cm (`returnReach`): above the
  99th percentile at every gap of five or more, and at four periods T1942b's 40 cm. The 110 s
  take's largest moves are beyond it (its stream also jumps 33.1 cm in one frame): such a return
  still rises. At ten the reach is a metre, the 20 s take's loop cut (97.6 cm). The same pose with
  the hips taken out does not tell people apart (the person eight frame numbers on, RMS up to 20.5
  and 45.2 cm; the loop cut 26.2 and 12.9 cm; the fragment of 15.49 s 6.6 to 16.9 cm), so a rename
  (another id) keeps T1949b's 40 cm within four.

  The glide: a sample that arrives while the playout HOLDS (the person was missing, or the stream
  is more than about half a period past the delay late) is reached from the pose on screen. That
  pose is kept as a bridge sample at the arrival's display time; the sample is due no sooner than a
  delay after it arrived, nor sooner than 3 m/s covers the distance, and the lock's phase moves
  there (the samples after follow on; the lag the glide added is given back at the lock's slew).
  A lasting rise in latency is so re-locked on its first late sample. Jitter the delay rides out
  never holds (arrival minus stamp on both takes at most 17.4 ms), so it moves nothing.

  | 30 fps, Person Index 0 | before | after |
  | --- | --- | --- |
  | 20 s take: rises after the start / holding frames | 1 (13.30 s) / 6 | 0 / 6 (nobody detected) |
  | 20 s take at 13.2 s: largest move of any point in one frame | 50.6 cm (and the rise) | 10.0 cm, a 4-frame glide (hips 2.9 cm) |
  | 20 s take: frames drawn differently (more than 0.1 mm) | | 13.23 to 15.17 s only (the glide, then 82 ms given back) |
  | 10 s webcam take | | every frame identical, at 30 and 60 fps |
  | 20 s take with +150 ms from 10 s: frames holding at the rise | 23 | 3 (nothing had arrived) |
  | the same: arrival minus stamp p95 / stamp step sd | 26.2 ms / 1.17 ms | 8.1 ms / 0.95 ms |
  | 110 s replay take: rises after the start / holding frames | 0 / 4 | 0 / 4 |
  | 110 s replay take, at 40.6 s (one sample 61 ms late): the frame after the hold | 15.0 cm jump | glides, 4.8 and 5.2 cm |

  A single late sample that makes the playout hold re-phases too: the 110 s take has four (61 ms
  late at most); each now costs up to about 45 ms of extra delay, given back within 1.8 s (the
  frames drawn differ by more than 0.1 mm for 1.1 to 1.8 s after each), where the old lock
  jumped to catch up. Not measured: a real page stall (no take holds one); it costs the same, up to
  its lateness, given back over about a second for 145 ms.
- **The channels' frame (T1943b, T1927b).** The value graph reads the channels before the backend
  asks for the buffers, so a live node's channels present the frame first, on the same per-frame
  clock the buffers read (`bodyFrameChannels`, `liveFrameClock` keyed by the frame object): a
  frame's `generation`, `tracked` and `playout` describe the pose it draws. A take's channels
  (`TakePlayer.channelsFor`) resolve in `pnpm render`'s and the harness's value graph too.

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
events      48 bytes each: f64 arrivalMs (from the take's first frame), u32 kind (1 frame,
            2 empty, 3 open, 4 closed), u32 persons, u32 dataOffset, u32 dataBytes,
            u32 pictureOffset, u32 pictureBytes, f64 frameId, f64 sourceTs (HMR Studio's frame
            number and its own clock's seconds; NaN from an HMR Studio that sends neither)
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
clamped. `f32` keeps the stream bit for bit.

Measured on a 20 s f32 take of the replay (599 frames, 55,527 coordinates a frame), re-encoded:
position error max 0.0305 mm (half a step), RMS 0.0176 mm; the false velocity the quantisation
adds between frames RMS 1.3 mm/s, max 3.0 mm/s, against the stream's own mean vertex speed of
597 mm/s and 87 mm/s on its stillest frame. The groom cannot see it.

Size at 30 Hz, one person: 3.33 MB/s int16 (6.73 f32); with the camera picture (480 px JPEG,
about 17 KB) 3.85 MB/s. Asking HMR Studio for the picture changed neither its rate (30.0 frames a
second either way) nor its logged compute (10.7 to 11.1 ms without, 11.1 to 11.4 ms with): the JPEG
is encoded on the bridge's thread. A 20 s take with pictures is 75.5 MB.

**The take's zero is its first frame.** A take that started at the socket's open showed nothing for
its first two or three frames, and the show's coat bound its roots to that empty body (Sprinkle binds
once per topology, §T1923b): the Long Pom-Pom look rendered a bare black body. From its first
frame, a take shows a body on its first rendered frame, as a stream does once its first sample is in.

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
`pnpm body:frames <take> <outdir> --fps 30 [--from S --seconds S] [--keypoints]` writes the take's
camera pictures as a sequence, each the picture of the sample the playback shows at that frame
(the nearer of the two it mixes), with the 2D joints and box drawn by ffmpeg on request: frame N of
it and frame N of a render of the take are one instant.

In the headless helper a Live node dials HMR Studio from the helper's own process and a `step`
renders the body as it is then; a Take node plays like `pnpm render`.

## 6. Smoothing and the velocity (T1996b, 2026-12-02)

The owner, watching the pom-pom show on the takes: looks flicker, Snippets "dramatically"; "if we
have jitter it reflects and flicks stuff back and forth". The looks that move with the body (cards,
leaves, scales, sequins, the roots of ribbons, silk, cables, fur and filaments, the velvet's nap,
the dust) took the skin's velocity by differencing its position from one frame to the next, and
several take an acceleration from that (a card's throw, a root's jolt).

**The jitter, measured** (a scratch script over the take's samples of the shown track, every 7th vertex, both takes;
the motion is a 7-sample quadratic Savitzky-Golay fit of each vertex's own path; frames classed by
the body's median vertex speed: quiet under 0.15 m/s, slow to 0.5, fast above):

| 20 s replay take / 10 s webcam take | quiet | slow | fast |
| --- | --- | --- | --- |
| a vertex off its own path, RMS mm (region lowest … highest) | 2.3 … 4.1 / 2.3 … 4.1 | 3.4 … 6.7 / 3.1 … 5.9 | 4.4 … 10.1 / 4.6 … 12.8 |
| steps that reverse direction (region lowest … highest) | 0.24 … 0.49 / 0.20 … 0.39 | 0.05 … 0.14 / 0.05 … 0.14 | 0.00 … 0.03 / 0.00 … 0.06 |
| the velocity differenced from it, change per sample RMS (m/s²) | 8.1 / 9.0 | 12.6 / 11.9 | 20.4 / 25.8 |
| of those changes, reversing the one before | 0.62 / 0.65 | 0.60 / 0.61 | 0.61 / 0.62 |

The velocity's spectrum has the person's motion below 3 Hz and a flat floor from 5 Hz to the
stream's 15 Hz (power 0.4 to 0.7 against 6.5 at 1 Hz): estimation noise, white from sample to
sample, so its differenced velocity flips sign at 30 Hz and the change of that velocity (what a
card's throw reads) is mostly noise. The flicker of the rendered looks follows the body's speed
(per-frame correlation 0.6) and its jitter (0.3 to 0.4).

**The filter.** The One Euro filter (Casiez, Roussel and Vogel, CHI 2012): a first-order low-pass
whose cutoff is `minCutoff + beta × speed`, the speed itself low-passed at `dCutoff`. One per point
(every joint and vertex), one cutoff for the point's three axes from its vector speed, so a limb
keeps its shape (a point lags at most about 1 / (2π beta) metres, 2 cm at beta 8). It runs in the
session once per SAMPLE, on the samples' stamps (the cadence's de-jittered time; the arrivals
would read a late sample as a slow step), before the playout mixes them: a frame is still a
function of its presentation time at any frame rate, and a take replays the filter exactly (its
session is fed from the take's start; a change of the node's smoothing replays it). A
discontinuity starts it again (the new motion shows whole, at rest), and T1995b's bridge seeds it
with the held pose. `devices/body-smoothing.ts`.

Chosen on both takes over minCutoff 0.5 to 3 Hz, beta 2 to 40, dCutoff 1 to 4 Hz: **1 Hz, 8, 2 Hz**.

| 20 s / webcam take | raw | smoothed |
| --- | --- | --- |
| a vertex off its path while quiet, RMS mm (region lowest … highest) | 2.3 … 4.1 / 2.3 … 4.1 | 0.8 … 1.6 / 0.9 … 1.6 |
| steps that reverse while quiet (region lowest … highest) | 0.24 … 0.49 / 0.20 … 0.39 | 0.05 … 0.14 / 0.04 … 0.16 |
| velocity spectrum at 10 to 15 Hz | 0.38 … 0.64 / 0.36 … 0.79 | 0.11 … 0.22 / 0.11 … 0.27 |
| the pose's lag at a point faster than 1 m/s, mean (p90), against its own fitted path | 0 | 12.7 (18.5) / 12.7 (20.3) ms |

Through the real take player at 60 fps (`createTakePlayer`, the pose with Smoothing off against on, the
velocities cross-correlated): during the take's fastest turn (shoulders 75°/s, 18.35 s; the webcam
take's, 65°/s at 1.07 s) the shown pose lags its unsmoothed self by 6.7 / 5.0 ms (5.0 / 3.3 ms at
points faster than 1 m/s; 4.2 ms over each whole take): under a third of a frame at 60 fps.

**The velocity.** Each sample carries every point's velocity beside its pose (the slot's second
half; `points/body-stream.ts`): the filtered pose's backward difference, low-passed with the same
per-point cutoff as the pose, so it is steady at rest and hardly late in a fast move. The pose pass
mixes the two samples' velocities with the pose's weight (held to 0..1), turns it with Turn, takes
the anchor's away where Follow takes the anchor away, and writes zero while the pose is held (the
selector's new fifth word, the playout's `moving`; with Interpolate off the newest sample's velocity
shows until its successor is overdue). `velocity` (m/s) is on Out and on Joints. Against the drawn motion's
own per-frame velocity it is 24 ms late on both takes (the raw backward difference, mixed: 8 ms),
under a frame at 30 fps. Its change per sample at rest falls from 8.1 to 2.0 m/s² (reversing on
0.15 of samples instead of 0.62). With Smoothing off it is the raw backward difference.

Cost: the slot doubles (an upload of 444 KB a sample for the 18,439-vertex body, 13 MB/s at
30 Hz), the pose pass writes one more vec3 a point, and the filter is one pass over 55,527 numbers
a sample on the main thread.

**The looks, before and after.** Every look of the show rendered from the 20 s take (`pnpm render
--clip 8 --from 2`, 1080p at 30 fps, Live, the take on `body_live`), three ways: the engine before
this row; Smoothing on (the show unchanged, its kernels still differencing positions); and Smoothing
on with the show's kernels reading `velocity` (the show patch of this row: kernel_body_live hands
it on, kernel_body_fixture publishes the clip's own step, and the anchor, root, seat, sequin, nap
and seed kernels read it through their triangle instead of differencing). FLICKER is luminance
that goes back and forth: per 32-pixel block, the smaller of two consecutive frame-to-frame changes
where they have opposite signs, averaged over the frame (×10⁻⁴ of full scale); a monotone change
(a card swinging out, the body moving) adds nothing to it. "Calm" is the frames where the body's
median vertex speed is under 0.3 m/s (47 of 238).

| look | before | Smoothing | + velocity | calm: before | Smoothing | + velocity |
| --- | --- | --- | --- | --- | --- | --- |
| Filaments | 14.5 | 14.1 (−3 %) | 14.1 (−3 %) | 11.9 | 11.6 | 11.5 (−3 %) |
| Cables | 6.9 | 6.2 (−9 %) | 6.2 (−11 %) | 5.0 | 4.1 | 4.1 (−19 %) |
| Ribbons | 6.5 | 5.4 (−16 %) | 5.5 (−16 %) | 5.4 | 4.2 | 4.3 (−20 %) |
| Silk | 5.2 | 4.3 (−17 %) | 4.3 (−16 %) | 3.6 | 2.7 | 2.7 (−25 %) |
| Sequins | 5.0 | 3.7 (−26 %) | 3.0 (−41 %) | 2.6 | 1.6 | 1.2 (−53 %) |
| Combed Fur | 3.8 | 2.2 (−41 %) | 2.0 (−47 %) | 3.0 | 1.3 | 1.1 (−65 %) |
| Balloons | 3.6 | 3.3 (−8 %) | 3.3 (−9 %) | 2.0 | 1.6 | 1.6 (−19 %) |
| Snippets | 3.6 | 2.6 (−29 %) | 2.1 (−41 %) | 2.1 | 1.2 | 0.9 (−54 %) |
| Long Pom-Pom | 3.4 | 2.9 (−16 %) | 2.8 (−17 %) | 2.2 | 1.8 | 1.8 (−18 %) |
| Scales | 3.3 | 2.9 (−11 %) | 2.9 (−13 %) | 2.3 | 2.1 | 1.9 (−18 %) |
| Suit | 3.1 | 2.7 (−13 %) | 2.7 (−13 %) | 2.3 | 1.8 | 1.8 (−22 %) |
| Spheres | 2.9 | 2.6 (−11 %) | 2.6 (−11 %) | 1.6 | 1.2 | 1.2 (−22 %) |
| Dust | 2.4 | 2.0 (−14 %) | 2.0 (−14 %) | 1.1 | 0.7 | 0.7 (−35 %) |
| Leaves | 2.4 | 2.1 (−9 %) | 2.2 (−8 %) | 1.4 | 1.3 | 1.3 (−9 %) |
| Voxels | 2.0 | 2.0 | 2.0 | 1.1 | 1.2 | 1.2 |
| Velvet Pile | 1.7 | 1.5 (−10 %) | 1.5 (−10 %) | 0.8 | 0.6 | 0.6 (−26 %) |
| Marshmallow | 1.5 | 1.3 (−11 %) | 1.3 (−12 %) | 0.7 | 0.7 | 0.6 (−15 %) |

The cards and plates that a throw swings (Snippets, Sequins) and the fur lose 41 to 47 % of their
flicker, more than half of it while the body is calm; the velocity does a third of that for the
cards. Filaments, the worst, is not the body's: its flicker does not change, and follows the body's
jitter least of all (correlation 0.26). What is left in Ribbons, Silk and Cables is their own
strips', not the root's velocity. Suit is measured with `kernel_suit_skin` sized for the live body
(the show sized it for the fixture only, so Suit did not compile on Live; the show patch fixes it).

**The jump** (`tools/pom-pom-mirror/take-report.ts` on the 20 s take): at 12.77 to 13.23 s HMR
Studio detected nobody for seven frames. Since T1995b the body holds the last pose for six frames
(the picture stands still: the change per frame falls from about 25 to 8) and then glides 44.7 cm
(a hand; the hips 2.9 cm a frame) back in four frames at up to 3 m/s. Generation does not rise, so
nothing reseats; but every card and leaf sees the skin stop dead and then move at 3 m/s, and swings
for it. It is HMR Studio losing the person, not jitter: smoothing does not take it out, and neither
should it. The take's loop at 19.93 s (the person 97.6 cm away, generation rises, every look
reseats) is the other jump a looped playback shows.

## Follow-ups

- A live camera texture on Body Mesh In for a live quad: an output port of texture type sized
  from the JPEG, the bytes decoded in the page (`createImageBitmap` on the picture the client
  already receives when asked) and fed as an image media source; headless, the take's JPEGs
  decoded by ffmpeg as `pnpm render` decodes a movie. About a day; not built here.
- A `ts` that is a steady capture clock (a live camera's) could become the time base; on the
  replay it is not steadier than the fitted period.
