# Body Mesh In: several people from one stream (T2028b, T2029b)

**Date:** 2026-12-04. **Rows:** T2028b (engine), T2029b (the pom-pom show). **Related:** T2030b (where
the person stands), T1891b / T1922b / T1942b / T1949b / T1995b (the node, its playout and its
same-body rules). **Reads with:** [`live-body-mesh-design-2026-12-01.md`](live-body-mesh-design-2026-12-01.md),
[`body-playout-and-takes-2026-12-01.md`](body-playout-and-takes-2026-12-01.md),
[`../projects/pom-pom-mirror/HMR-BOUNDARY.md`](../projects/pom-pom-mirror/HMR-BOUNDARY.md).

Design only: no engine code was written. Owner, 2026-12-04: *"HMR needs to provide us with optionally
more than one person, two, three, whatever configurable. Ideally from Loom ... allows that we can render
multiple characters in Loom accordingly and use the person ID person retracking stack"*.

How to read the marks. **Read**: I read the code at the line given. **Ran**: I ran it today (a script
in the scratchpad against this worktree's sources, or against HMR Studio's own `PersonTracker`).
**Unverified**: not checked; the sentence says what would check it. Nothing here was measured on the
studio box, on a live camera or with two real people: no two-person take exists.

Sender paths are in `/Users/flo/work/code/hmr-studio/.claude/worktrees/nvidia-install/` as it stood on
2026-12-04 (read only; its commit was not read).

## The recommendation, short

1. One stream per address, shared by every Body Mesh In on it: one socket, one pull loop, one copy of
   each frame. (Section 3a.)
2. The stream owns a **slot table**. Slot k holds one person and keeps them by the node's existing
   same-body rules, moved out of the per-node session into the one place that sees all slots. Person:
   By Index becomes "this node reads slot k". Two slots never hold one body. (3b.)
3. The number of slots is the highest slot any node on the address reads, plus one. Loom asks the
   sender for that many with `mesh-options`, raising only, sending the sender's whole option set back
   with one number changed. (3c.)
4. Several performers are **N nodes and N chains**, not one pointset of N bodies. The merged pointset
   is not built. What would reopen it is named in 3d.
5. Identity that survives leaving the frame is HMR Studio's to provide (a `personId` beside
   `trackId`). With two performers Loom gets it by elimination; with three it does not. (Section 4.)

## 1. Facts

### 1.1 What HMR Studio sends per person

| Fact | Where | Mark |
|---|---|---|
| A mesh frame's JSON header lists every person: `bbox`, `score`, `joints`, `vertices`, `trackId` when a tracker ran, `depthValid`, `torsoZM`, `footLocked`, `root`, `rootFloor`; then per person f32 `joints2d` J×2, `joints3d` J×3, `vertices` V×3 | `hmr_studio/model.py:508-542`, `:522-538` | Read |
| One person is (70×2 + 70×3 + 18,439×3) × 4 = **222,668 bytes** on the wire. Loom keeps 222,108 of them (no `joints2d`) plus a 64-byte header, the 222,172 bytes T1891b measured per upload | `model.py:539-542`; `docs/live-body-mesh-design-2026-12-01.md` "Measured live" | Read, arithmetic |
| Loom parses every person of every frame (`trackId`, `score`, counts, offsets, box) and copies one | `src/devices/hmr-studio-protocol.ts:151-176`, `src/devices/hmr-studio.ts:545` | Read |
| People are ordered by the detector's score on the frames the detector runs; a person carried without a detection comes after them; on the frames between detector runs (stride 3 by default) the order is the last one | `model.py:128-137`, `:175-196`, `:426-437`; `hmr_studio/cli.py:203` | Read |
| The pull has no person filter: a client always receives every person | `hmr_studio/server.py:774-818` | Read |
| The sender encodes the frame again for every socket that pulls it (the frame-to-floats conversion per person, and a JPEG when asked) | `server.py:815-818`, `:537-550` | Read |

### 1.2 How an id persists

There are three layers on the sender, and the row named one of them.

**(a) Detection hold, before any tracker.** A person with no matching detection is carried on the box
of their last pose for up to 15 frames (`HOLD_FRAMES`, 0.5 s at 30 Hz); the pose network keeps
reading the live picture inside that box (`model.py:140-146`, `:158-201`). A detection counts as a
known person at IoU 0.3 with a box of the last frame. Read. What the pose network returns for a box
the person has walked out of: unverified (a take of someone leaving would show it).

**(b) The tracker.** `PersonTracker` asks for `supervision.ByteTrack` with `lost_track_buffer=30`,
`track_activation_threshold=0.2`, `minimum_matching_threshold=0.8`, `minimum_consecutive_frames=1`
inside a `try`; **any failure silently selects an IoU fallback** (`hmr_studio/smoothing.py:268-292`).
Read.

- Ran, on this Mac: `/Users/flo/work/code/hmr-studio/.venv` holds supervision 0.32.3, and
  `hasattr(supervision, "ByteTrack")` is `False`. `PersonTracker()._bt` is `None`. On that install
  every id comes from the fallback, not ByteTrack. `pyproject.toml:16` asks for `supervision>=0.25`,
  so a fresh install takes whatever is newest.
- Which tracker runs on the studio box: unverified. One line there answers it:
  `python -c "import supervision as s; print(s.__version__, hasattr(s, 'ByteTrack'))"`.
- The fallback (`smoothing.py:366-393`): a box takes the id of the track whose LAST box it overlaps
  most, at IoU 0.3 or more; otherwise a new id, counted up and never reused. A track unseen for more
  than 15 updates is forgotten. No motion model, no appearance.
- ByteTrack, when it is there: association by IoU against Kalman-predicted boxes, lost tracks kept 30
  frames, no appearance. Not read (the installed package has no such file) and not run: unverified.
- Neither has appearance re-identification. That part of the row stands.

**(c) Per-id state.** The pose filter and the depth aligner keep their state per track id and drop it
after 2 s without that id (`smoothing.py:408`, `:479-482`; `hmr_studio/fusion.py:314`, `:369-373`,
`:608-611`). Read. A person back under a new id starts both from nothing.

**What happens to an id.** Ran: HMR Studio's own `PersonTracker` (the fallback, which is what this
Mac runs), fed synthetic boxes 200 × 500 px at 30 Hz. It is the tracker alone: no detector, no
detection hold, no pose network.

| Case | Result |
|---|---|
| One person gone 5, 14 or 15 frames, back at the same place | same id |
| Gone 16, 17 or 40 frames, back at the same place | **new id** |
| Gone 5 frames, back 300 px away (no overlap with the last box) | **new id** |
| Two people, B gone 20 frames, back at the same place | A keeps 1, B returns as 3 |
| Two people cross at 10 px a frame each, both detected in every frame | ids kept |
| Same crossing, the detector's order flips mid-way | ids kept (the order of the list flips, the ids follow the boxes) |
| Same crossing, the far person undetected while the centres are within 120 px | **the ids swap**: the person who was 1 comes out as 2, the other as 1 |

So today: a person who leaves the frame for longer than the hold and the tracker's memory (about half
a second on the fallback; unverified on ByteTrack, nominally one second more) returns as a stranger.
Two people who cross with one hidden can come out with each other's ids. The last row is the
tracker's behaviour in isolation; with the detection hold in front of it the real stream may do
better or worse. A two-person take decides.

**What the stream has already shown with ONE person** (measured for T1949b on two takes, 115 s,
`docs/body-playout-and-takes-2026-12-01.md:100-109`): fragments of the person under their own id for
1 to 3 frames, 23 to 109 cm from the person's pose; and twice a **duplicate of the whole body under a
second id, for 23 and for 40 frames**. Those takes are not in the repository; the numbers are that
document's. Section 3b leans on them: a second slot that takes any established stranger would draw one
performer twice for over a second.

### 1.3 What `maxPersons` is and costs on the sender

| Fact | Where | Mark |
|---|---|---|
| Hard ceiling `MAX_PERSONS = 4`; it is also the pose network's `max_batch` | `model.py:35`, `:253`, `:272`, `:281`, `:285` | Read |
| Launch flag `--max-persons`, **default 2** | `cli.py:204`, `server.py:127`, `:152-156` | Read |
| The detector keeps the top `maxPersons` boxes **by score**, per detector run | `model.py:128-137` | Read |
| With more people in view than `maxPersons`, the ones kept are whoever scores highest in that run. A carried person is dropped as soon as the list is full | `model.py:135`, `:188-196` | Read |
| `{"type":"mesh-options","options":{...},"reset":bool}` on the socket calls `configure_mesh`; answered `{"type":"mesh-configured","options":{...}}` or `{"type":"error","request":"mesh-options","message":...}` | `server.py:762-767`, `:329-337` | Read |
| **`options` is the COMPLETE option set, not a patch.** Every key left out returns to a default: `maxPersons` 4, `detectorStride` 1, `smoothing` `studio-euro`, `betaScale` 1, every body edit 0 | `model.py:75-87` ("Validate complete session settings") | Read |
| Any `mesh-options` with options builds a NEW tracker and new filters: every id starts again, all smoothing history is lost | `model.py:308-325` | Read |
| The options belong to the one pipeline of the process, not to the socket that sent them: every client sees the change | `server.py:329-337` (`for_session` at `model.py:302` exists and the handler does not use it) | Read |
| `ready` carries the options in force as `meshOptions`; Loom's `readHmrReady` drops them | `model.py:340`, `server.py:231-245`; `src/devices/hmr-studio-protocol.ts:86-104` | Read |
| `GET /api/status` reports `maxPersons`, `detectorStride`, `smoothing` | `server.py:280-309` | Read |
| A rig replay ignores `mesh-options` and answers nothing | `server.py:762` (`isinstance(pipeline, StudioPipeline)`) | Read |
| An out-of-range ask is refused by name: "Person limit must be between 1 and 4" | `model.py:93-95` | Read |

Cost per added person, by structure (Read): the detector runs once whatever the count; the pose
network and the skinning take the boxes as one batch (`model.py:371`, `:381-384`); the filter, the
aligner and the encode loop per person (`smoothing.py:462-474`, `fusion.py:368`, `model.py:508`).
**In milliseconds: unverified.** Neither repository holds a per-person timing. The only number is
5 to 6 ms a frame on the 4090 with nobody in view (`HMR-BOUNDARY.md`, "Measured"). The `server` block
of every mesh frame's header carries `detector`, `hmr`, `align`, `encode` and `predict` in
milliseconds (`server.py:430-438`, `model.py:546-547`), so a two-person take gives the answer for
free if the recorder keeps that block (it does not today: `src/devices/body-take.ts` keeps no header
field but `frameId` and `ts`).

A consequence for the show as it runs now, with one performer: if the box runs `--max-persons 1` and
a second person stands in view, the body goes to whoever scores higher in each detector run. Read
(`model.py:135`, `:188-190`); not seen live. What the studio row passes is in neither repository I
read: unverified.

### 1.4 What Loom does with several nodes on one address today

| Fact | Where | Mark |
|---|---|---|
| One `createHmrStudioClient` **per node**: its own socket, pull loop and session | `src/app/use-body-mesh-sources.ts:142`, `:174-186`; `src/devices/hmr-studio.ts:742-746` | Read |
| The headless helper does the same, keyed `nodeId\|url` | `src/mcp/headless-bodies.ts:93-108` | Read |
| So N nodes with P people in view receive N × P × 222,668 bytes a frame, and the sender encodes N times. 2 × 2: 0.89 MB a frame, 26.7 MB/s at 30 Hz. 3 × 3: 2.0 MB, 60 MB/s. 4 × 4: 3.56 MB, 107 MB/s | above and 1.1 | Arithmetic |
| A session holds ONE selection and decides it alone: `createHmrBodySession` has one `selection`, one `lastTrackId`, one book of track runs | `hmr-studio.ts:235-238`, `:262`, `:276` | Read |
| A free pick is `frame.persons.filter(established)[index]`: the index into this frame's order, counting only tracks seen in 4 frames | `hmr-studio.ts:330-331`, `:477` | Read |
| A followed track is kept until it has been gone more than 4 frame numbers; while missing, another id within 40 cm at every joint and vertex is the same body | `hmr-studio.ts:461-475`, `:337-349`; `GAP_PERIODS` at `src/devices/body-playout.ts:54` | Read |
| Nothing in a session knows another session exists. There is no rule that two nodes show two people | whole of `hmr-studio.ts` | Read |
| Loom never sends `mesh-options`: the strings `mesh-options`, `maxPersons`, `meshOptions` do not occur under `src/` | `grep` | Ran |
| A node whose person is gone holds its last pose, `tracked` 0 | `hmr-studio.ts:289-293`, `:479-482` | Read |
| A node that never had a person leaves its buffers at zero: every vertex at the origin | `src/nodes/shaders/body-mesh.wgsl.ts:108-111` | Read |
| A take keeps one player and one session per node; the file is fetched once per file | `use-body-mesh-sources.ts:255-262`, `:274`; `src/devices/body-take.ts:549-557` | Read |
| Record is per node and records every person of the stream | `src/app/body-mesh-sessions.ts:157-189`; `body-take.ts:227-239` | Read |
| On/off of a branch is structural and an expression cannot drive it: commands, Panels and presets set it | `src/nodes/definitions/layer.ts:20-24` (§T1014) | Read |

### 1.5 Two nodes showing one person: the failing scenarios

Ran: two real sessions (`createHmrBodySession`), Person Index 0 and 1, fed the same frames through
the real parser from the test fixture's encoder (`encodeFakeMeshFrame`); a two-joint, three-vertex
body; A at x = −1 m, B at x = +1 m; 30 Hz, numbered frames.

| Script | What the two nodes show |
|---|---|
| 1. A alone for 10 frames, then B enters scoring above A (the row's scenario) | Node 0 follows A throughout. Node 1 is empty until B has been seen in 4 frames; then `established` is [B, A] and index 1 is **A**. From frame 14 both nodes show A. B is never drawn |
| 2. A and B from the first frame, then A leaves | Node 0 holds A's last pose for 4 frames, then picks again: `established` is [B], index 0 is **B**. From frame 15 both nodes show B, and node 0's `generation` rises |
| 3. A and B, B gone 20 frames, back as id 3 | Works: node 1 takes id 3. By the luck of the order ([A, 3], index 1) |
| 4. A and B, then the sender swaps their ids (1.2's last row) | Each node follows its id: both bodies jump 2 m to the other's place, `tracked` stays 1 and **`generation` does not rise**. The playout mixes across the jump |
| 5. A and B, B's score rises above A's | Nothing changes (T1949b's rule holds) |

Script 2 is the simpler failure and the more certain one: it needs no particular score, only that
one of two people steps out for 5 frames. Script 4 is a second defect the row did not have. It does
not need two nodes: one node following an id the sender hands to another body mixes a 2 m move as if
the performer had made it. `discontinuous` (`hmr-studio.ts:500`) tests distance only for a person
who was missing, never for one who is in every frame.

### 1.6 Found on the way

- `wait_next_snapshot` returns the latest snapshot when its half second runs out, old or not
  (`server.py:351-363`), and the handler then sends it again (`:789-818`). `depth-empty` is sent only
  before the first snapshot exists. Loom's protocol note says otherwise
  (`hmr-studio-protocol.ts:8-10`). A repeated frame has the same `frameId`, which the session reads as
  a number that went back: a cut and a `generation` rise each half second of a stalled source
  (`hmr-studio.ts:447-450`). Read, not run against a stalled source: unverified live.
- The client answers ANY `error` text by scheduling another pull a second later
  (`hmr-studio.ts:822-826`). An error that answers a `mesh-options` would start a second pull loop on
  the socket. It matters the day Loom sends that request (3c).
- Body Mesh In's description says the headless helper has no socket and Live draws nothing there
  (`body-mesh-in.ts:88`); `headless-bodies.ts:93-108` dials. One of the two is stale.

## 2. How others expose several people

Read today from the manuals; quotation marks are theirs. Anything not in quotation marks and not on
the page is marked.

| | The count | Slots | A slot with nobody | Stickiness | Identity |
|---|---|---|---|---|---|
| TouchDesigner, [Kinect Azure CHOP](https://derivative.ca/UserGuide/Kinect_Azure_CHOP) | `Max Players`: "The number of player skeletons that should be tracked by the device" | The paired TOP "will automatically assign any bodies that are discovered by the device to the available player spaces" | "the extra channels will be set to zero" | Not documented | No per-player tracked flag; a confidence per bone |
| TouchDesigner, [Kinect Azure TOP](https://derivative.ca/UserGuide/Kinect_Azure_TOP) | | Player Index: "maps pixels to players"; "the body id multiplied by 25" | | Not documented | The SDK's body id |
| TouchDesigner, [Body Track CHOP](https://derivative.ca/UserGuide/Body_Track_CHOP) (Maxine) | `Max Bodies`: "The maximum number of people for the Maxine SDK to track"; at most 8; it "does not affect the number of output channels" | Past the limit "any new targets will be discarded": whoever is in keeps their place | Not documented | `Shadow Tracking Age` 90 frames: "the threshold ... after which the body is discarded and no longer tracked" | "Each person will have a persistent ID"; `Probation Age` 10 frames before a body "is appointed an ID" |
| TouchDesigner, [OptiTrack In CHOP](https://derivative.ca/UserGuide/OptiTrack_In_CHOP) | Set in Motive, not on the operator | The page documents rigid bodies only | Not documented | Identity is the asset in Motive (unverified: not on the page) | Marker-based: the hard problem does not arise |
| Notch, [Kinect4 Skeleton](https://manual.notch.one/latest/en/docs/reference/nodes/mocap/kinect4-skeleton/) | One node is one skeleton | `Avatar Index`: "Select which Skeleton to use from the avatar index"; or `Use Active Skeleton` | The node shows hashed red when "A suitable skeleton hasn't been found yet"; a lost one: not documented | Not documented | None documented |
| Loom today | Set on the sender's command line | Person Index, decided per node, alone | Holds the last pose, `tracked` 0 | Per node (T1949b); none between nodes | The sender's `trackId` |

What carries over:

1. **The count is a parameter on the operator** (Max Players, Max Bodies), not a launch flag of the
   device. That is the owner's "ideally from Loom".
2. **A fixed number of slots, each read by index.** Notch is one node per avatar; TouchDesigner is one
   operator with a channel set per player, and a character per player is still a COMP per player
   (unverified as a universal habit; it is how every Kinect example I know is built).
3. **An empty slot reads as nothing**, not as the last person: TouchDesigner zeroes it.
4. **Whoever is in keeps their place; the newcomer waits** (Maxine discards new targets past the
   limit). Neither product re-identifies a body that left: Maxine's 90-frame shadow age is a longer
   memory of the same kind as the sender's.
5. Maxine's probation is 10 frames where Loom's is 4, and its shadow age 90 where Loom frees a slot
   after 4. Loom's numbers were measured on this stream for one person (T1942b, T1949b); whether they
   hold for two is a question for the two-person take, not for a manual.

Neither product publishes N bodies as one geometry. Both give N handles and leave instancing to the
network.

## 3. The design

### 3a. One stream per address

Today's client is three things in one object: the socket and its pull loop; the stream's own facts
(the triangles, the family, frames received, people in the newest frame, connected); and one node's
view of one person (the choice, the ring, the cadence, the smoother, the reference, the playout).

Split them:

- **Stream**, keyed by the address: the socket, the pull, `ready`, the listeners a recorder hears, the
  preview flag, the stream-level channels (`connected`, `persons`, `frames`), and the slot table (3b).
  Opened when the first node on the address enters the plan, closed when the last leaves.
- **Session**, per node, as `createHmrBodySession` is now minus the choice: the stream hands it, each
  frame, the person its slot holds (or nobody) and whether that person is the same body under a new
  id. Everything else it decides as today: discontinuity, return and glide, cadence, smoothing,
  reference, playout. Delay, Interpolate, Smoothing and Capture Reference stay per node, so two nodes
  may read one slot with different settings (a body and its joints, say).

A take is a stream too: nodes that name the same file with the same Take Speed, Offset and Loop share
one player and one slot table; a different timing is a different stream.

Record records the stream, once, whichever node's pulse asked.

Alternatives weighed:

- *Keep a socket per node and add only a shared slot table.* It fixes who is shown and leaves N × P
  frames on the wire and N encodes on the sender. Rejected: 60 MB/s at three performers is not a
  cost to keep for no reason.
- *One node per address by rule, with N outputs.* It moves the same sharing into the node and forces
  the placement, the reference and the smoothing of every person to be one node's. Rejected: those are
  per performer in the show (3d).
- *Ask the sender to send only the people in slots.* The pull has no such option (1.1) and the slots
  are Loom's. Not proposed.

### 3b. Slots, owned by the stream

**A slot is a place for one body.** The table has `people` slots, numbered from 0 as Person Index is
(the stored value does not move; TouchDesigner counts players from 1 and Loom's index has always
counted from 0). `people` is the highest slot any node on the stream reads, plus one: a node reading
slot 2 makes slots 0, 1 and 2 exist, read or not. So the performers on stage always fill a prefix,
which is what an operator's "Performers: 1, 2, 3" expects.

The node: Person keeps its two values. `index` is relabelled By Slot and Person Index is relabelled
Slot; `track` (By Track Id) is unchanged and bypasses the table, as the operator's explicit choice.

The rules are the node's existing ones, said once for all slots. Each frame, in this order:

1. **Runs** (T1949b, unchanged): every track id is counted; a track is *established* when it has been
   seen in `PROBATION_FRAMES` (4) frames of its run, or was in the stream's first frame.
2. **A slot keeps its id.** A slot whose track id is in the frame takes that person, **if the person
   is where that body can be**: no joint farther from the slot's last pose than `returnReach` allows
   for the time since (`RETURN_REACH_M` 40 cm, or 3 m/s × the gap). This is the one new test. An id
   that fails it has been given to another body by the sender (1.5 script 4): the slot treats its
   person as missing.
3. **The same body under a new id** (T1949b, unchanged in meaning): a slot whose person is missing,
   within the dropout window, takes the person nearest its held pose when every joint lies within
   `RETURN_REACH_M`, **among the people no slot has taken this frame**. Claims are made nearest first
   across all slots, so two slots cannot both take one person and the nearer slot wins.
4. **Missing longer than the window frees the slot** (`GAP_PERIODS`, 4 frame numbers, the bound By
   Index already picks again at). The session of a freed slot holds or hides as its node asks (3d).
5. **A free slot takes a newcomer**: the first person in the frame's order who is established, is in
   no slot, and is **not a duplicate**: not within `RETURN_REACH_M` at every joint of a body a slot
   holds in this frame. The lowest free slot takes them. Order of arrival is therefore the order of
   becoming established, and among people who arrive in one frame, the sender's order.
6. **A person in no slot is ignored**, as Maxine discards a target past its limit.

What each rule is for, and what it would swallow:

| Rule | The bug it is against | The legitimate case it must not swallow |
|---|---|---|
| 2, reach | 1.5 script 4: a swapped id drags a body 2 m with no generation rise | A fast real move. T1942b and T1995b measured this stream: the largest single-frame step was 33.1 cm, the 99.9th percentile 21.3 cm; 40 cm is above both. A sprint across the frame at more than 12 m/s would be cut, as a return at more than 3 m/s already is |
| 3, unclaimed only | 1.5 script 1 and 2: the idle slot takes the body another slot shows | One performer whose id flips (the 95 s take at 75.75 s): still followed, by the slot that holds them |
| 5, not a duplicate | The 23- and 40-frame duplicates of 1.2: slot 1 would draw the one performer a second time | **Two people in an embrace.** Whether every joint of one lies within 40 cm of the same joint of the other when they face each other is unverified; shoulders and wrists are mirrored, which argues they do not. This is the first thing the two-person take must contain |
| 5, lowest free slot | Unpredictable placement | Predictability over cleverness: "nearest to where the slot's last person stood" was weighed and rejected, because it cannot be checked without a three-person take and an operator cannot predict it |

**What "the same body with a new id" means across slots.** It is rule 3 and nothing else: a claim by
pose, made only on people no slot holds, within four frames of the loss. After that the slot is free,
and whoever takes it is a new person to Loom: `motion` and `generation` rise, the playout does not
mix across, every simulation reseats. With **two** performers that is still the right body: one slot
is free and one stranger is unclaimed, so the returning performer gets their own slot back whatever
id they come back under. With **three**, two who leave and return in the other order swap slots.
Loom cannot know (section 4).

**The table's own memory** is small: per slot the track id, the frame it was last seen in, and the 70
joints of its last pose. It measures reach on joints only. Today's `reachFromHeld` walks every joint
and vertex of the node's ring (`hmr-studio.ts:299-313`); the vertices move with the joints, and the
table has no ring. Whether joints-only reach separates the same cases as joints-and-vertices on the
recorded takes is unverified: the existing takes replayed through both answers it before the table
ships.

A stream with one node on slot 0 and one person behaves as today, except rule 2. That is the
legitimate case the whole change could swallow, and its gate is the existing suite
(`src/devices/hmr-studio.test.ts`, the T1942b, T1949b and T1995b cases) passing unchanged.

### 3c. Asking the sender for N people

**What is asked.** `people` (3b), when it is more than the sender's `meshOptions.maxPersons`.

**How.** After `ready`, and again when `people` rises: send
`{"type":"mesh-options","options":{...ready.meshOptions, "maxPersons": people}}`. The whole set, as
the sender last reported it, with one number changed. Sending `{"maxPersons": N}` alone would put the
detector stride back to 1, the smoothing back to `studio-euro` and every body edit back to 0
(1.3). The reply `mesh-configured` carries the options in force and replaces what the stream
remembers.

**Raise only; never lower; never restore.** Every `mesh-options` rebuilds the sender's tracker and
filters (1.3): every id starts again and the pose loses its smoothing history. So it is sent only
when it changes something Loom needs. Lowering buys nothing Loom needs, since people in no slot are
ignored (rule 6), and costs a tracking restart for every client. Restoring on close costs the same
restart and may undo what another client asked. The sender returns to its launch flag when it is
restarted. Leaving the count raised also keeps a bystander from pushing a performer out of the
detector's top-N (1.3).

**Several askers.** Inside one Loom process there is one stream per address, so one ask: the largest.
Between processes (the app, the headless helper, `pnpm body:record`, HMR Studio's own viewer) the
options are global to the sender (1.3). Raise-only makes the asks commute: the sender ends at the
largest anyone asked, in any order. A client that connects later reads the count in force from
`ready`.

**What the tracking restart looks like in Loom.** Every id changes at once; each slot's person is
missing and is found again by pose (rule 3) in the next frame, with no generation rise, provided the
frame after the restart carries them. Unverified: it needs the real sender (a replay, `mesh-options`,
and a look at `trackId` and `generation` across it).

**A sender that refuses**, three ways, each a diagnostic on every node of the stream and never a
stopped stream:

| What happens | Loom says (`bodyMesh.people`, a warning) |
|---|---|
| `error` with `request: "mesh-options"` (more than 4, or an option an older sender does not know) | "HMR Studio at <address> refused <N> people: <its message>. It is sending up to <M>." The pull loop is not touched: this error is not a failed pull (1.6) |
| Nothing within two seconds (a rig replay; an HMR Studio older than the request, unverified which) | "HMR Studio at <address> did not answer a request for <N> people. Start it with `--max-persons <N>`." |
| `ready` carries no `meshOptions` | No request is sent (there is no set to send back). The same sentence |

Slots beyond what the sender sends stay empty and say so (`tracked` 0, `persons` below `people`).

**No Loom-side cap.** The 4 is the sender's (`model.py:35`); Loom learns it from the refusal and
repeats it. A second sender with another ceiling needs no change.

Alternative weighed: *a People parameter on the node* (the row's starting position). With slots per
node it would be a second place to say what the Slot numbers already say, and two nodes could
disagree with their own slots. Rejected for 3d's recommendation; it returns, as a compile-time fact,
only if the merged pointset is ever built.

### 3d. One pointset of N bodies, or N nodes and N chains

**The two shapes.**

- **Merged.** One Body Mesh In, `people` N as a compile-time fact, publishes N × 18,439 points and
  N × 36,874 triangles with offset indices, a per-point `person`, and a flag for an empty slot. A
  groom runs once over everyone.
- **Chains.** N Body Mesh In nodes, slots 0 to N−1, each the body of its own chain. A chain is what
  the show has today.

**What the show is** (parsed from `projects/pom-pom-mirror/pom-pom-mirror-show.loom.json`, 385 nodes,
339 edges; Ran):

- `body_live` (Body Mesh In, By Index 0, Recenter Reference, Stage Point from `xypad_spot`, Capture
  Reference from `button_recentre`) → `kernel_body_live.lookup`. Its `in` is **`mesh_canon`**
  (`mhr-canon.glb`, 18,439 vertices, 36,874 triangles). `mesh_live` (`mhr-static.glb`) has no wire in
  or out.
- `kernel_body_live` writes, per vertex, the posed position, normal and velocity from the lookup at
  the same index, `canon` / `rest` / `restNormal` from the table, and a `landmark` on its first 14
  points from pairs of fixed vertex numbers.
- `source_body` (a component: fixture or live) feeds **45 inputs**: 14 Sprinkles, 20 kernel lookups,
  5 kernel ins, 5 Geometries, 1 Mesh SDF. 119 nodes descend from it.
- 18 looks, switched by `presets_looks` turning Geometries on (`@on`); a look's live chain is 2 to 11
  body-dependent nodes behind 1 to 7 Geometries. The largest looks hold 1.07 to 1.24 million points
  per body in their capacities.
- 18 kernels read `lookupAt(slot).landmark` with slot 0 to 13. 57 places (parameters and kernel text) read
  `op('expression_generation').chan.generation`, and those kernels already keep a per-point `gen`
  and compare it.
- `sdf_body` (Mesh SDF, resolution 96) feeds 20 kernels: 14 of the 18 looks have a Geometry behind it:
  that is where strands collide with the skin.
- `presets_source` already changes five capacities between 18,394 (fixture) and 18,439 (live): a bank
  recall that recompiles is an accepted operator action in this file.

**Judged against it:**

| | Merged (one pointset) | Chains (N nodes) |
|---|---|---|
| Engine work | New: N× buffers and offset index and ring tables in the node, per-slot selector, reference and placement, per-slot channel names, a `person` attribute, an empty-slot flag | None beyond 3a to 3c |
| `kernel_body_live` and the canon table | Rewritten: `in` becomes the merged body (the triangles must come from it, not from the table), the table read at index modulo 18,439 | Unchanged, one per chain; `mesh_canon` shared |
| Landmarks | 18 kernels change: slot k of person p is at p × 18,439 + k, so each reader must carry its person through the Sprinkle (From Corner) | Unchanged |
| Generation | One scalar would reseat everyone when anyone's body jumps. Per person it must become a per-point read in 57 places (the per-point `gen` they already keep makes it mechanical) | Per chain already: each chain reads its own node's Info |
| Sprinkles | Count × N to keep the density (compile-time). Points are shared out by area over N copies of the rest surface: each body gets its share to within a few points, but not the same pattern. A third of them sit on nobody while a slot is empty | Unchanged |
| Skin collision | **`sdf_body` builds one box round the whole mesh** ("the mesh's bounds this frame, made a cube", `mesh-sdf.ts:72`). One body: a cube of about 2 m, cells about 2 cm. Two performers 2 m apart: about twice the cube, twice the cell, in 14 looks. The cure is resolution cubed, or an SDF per person, which a kernel's one SDF input does not take | One SDF per chain at today's resolution |
| Largest buffer | `kernel_grains` is 720,000 points × 128 bytes (tight) = 92 MB per half today. × 3 is 276 MB, over the document's own `maxBufferBytes` of 268,435,456. Whether the 4090's adapter reports more: unverified (T1894b's rule is to read it) | Every buffer stays today's size; N of them |
| Passes | As today | × N for the look that is on. The cost that matters is points, and it is × N in both |
| An empty slot | Cannot be structural: capacities are compile-time. Its points still simulate | The chain's Geometries are switched off by a bank, and it costs nothing (below) |
| Different looks on different performers | No | Yes, if a look bank is per chain |
| The document | Stays one chain | **119 body-dependent nodes per extra performer, and every bank that names them names them N times.** This is the real cost of the recommendation |
| Risk to the show that runs | Every look's kernels are edited | The first chain is not touched |

**Recommendation: chains.** The engine publishes one body per node, reading a slot; the merged
pointset is not built. The reasons, in order: the first chain keeps running untouched; skin collision
keeps its resolution; no buffer grows; an absent performer's chain is switched off and costs nothing;
it is what TouchDesigner and Notch do; and it needs no engine work beyond the slots, so the cost per
added body can be MEASURED on the box before anything else is decided.

What would reopen the merged pointset: the two-chain measurement on the box showing the frame lost to
the NUMBER OF PASSES and not to the number of points (the same look at 2 × the points in one chain
against two chains), or the document's size proving unworkable. Neither is known today.

**The cost named above, and how T2029b should meet it.** Tripling 119 nodes by hand, with 17 banks
addressing them by name, would not survive a week of look work (13 looks were reworked on
2026-12-03). So the second performer is not a copy of the document; it is a second instance of the
part that depends on the body. Whether a component can hold that part is unverified and is T2029b's
first slice: a bank can address an instance's published page (`src/domain/presets/commands.ts:92`),
but a page bank inside a component refuses `@on` (`src/domain/presets/bank-switches.ts:20`), and the
looks are switched by `@on` on Geometries. If components do not reach, that is an engine gap to name
and ask about, not a reason to copy 238 nodes.

**What each thing is, under chains:**

- **An empty slot.** Two different states, and the repository's rule applies to one of them.
  *The operator has fewer performers than chains*: a mode. It is structural: a `presets_performers`
  bank (1 | 2 | 3) switches chain k's Geometries with `@on`, as `presets_looks` switches looks, the
  chain is pruned, and its Body Mesh In leaves the plan, so the slot table shrinks with it (3b).
  *A performer of the N steps out of frame*: not a mode but a state of the input, and it cannot be
  structural, because on/off recompiles and no expression may drive it (1.4). Today the node holds
  the last pose, which for one performer is a frozen figure and for the second of two is a mannequin
  where they last stood. Proposed: a `Lost` parameter on the node, Hold (today, the default) or Hide.
  Hide collapses the body to one point at the stage point once the slot is free, so every triangle
  has no area and nothing is rasterized; `tracked` reads 0. The chain still simulates: that is the
  honest cost of a transient, and the operator's bank is the way to stop paying it.
  Automatic structural off (a command fired when a slot has been empty for some seconds) was weighed:
  it is a recompile on stage at a moment nobody chose. Not proposed until the recompile is measured.
- **Dropping from 2 to 1 while the remaining performer is in slot 1.** Chain 1 is cut, the table
  shrinks to one slot, the performer is unclaimed, slot 0 takes them: one generation rise, one
  reseat, at an operator's action. Accepted.
- **Reference capture.** Per node already. In this show it changes no look: `kernel_body_live` takes
  `rest` from the canon table, not from the reference. It only feeds Recenter.
- **Recentre and Stage Point.** Per node already, and that is the trap: Recenter Reference puts each
  node's own reference hips on its own Stage Point, so two performers recentred to one spot stand
  inside each other. For a mirror the spacing between people is the content. Proposed for the show:
  Recenter Off on every chain, and the Spot pad's value as the shared offset (Stage Point is an
  offset when Recenter is Off, `body-mesh-in.ts:240`), so the group keeps its true geometry and the
  operator moves it as one. Centring the group on its own measured position needs the hips as
  channels, which is T2030b part 1; this design adds nothing there.
- **Channels per slot.** Per node already: `tracked`, `trackId`, `score`, `ageMs`, `generation`,
  `playout`, `delayMs` are the slot's; `connected`, `persons`, `frames`, `intervalMs` are the
  stream's and read the same on every node of it.
- **Generation per slot.** Per node already. Each chain's `expression_generation` reads its own
  node's Info.
- **Takes with several people.** The format already holds every person of every frame: the recorder
  writes each (`body-take.ts:227-239`), the event row counts them (`:33-36`), `frame()` rebuilds them
  all (`:401-427`). Read. No test plays a take with two people: unverified until one exists. One
  person is 111,660 bytes a frame in int16, 3.35 MB/s at 30 Hz; two for a minute is about 400 MB
  before pictures, and the file's u32 offsets end at 4 GiB, near ten minutes of two people.
  `pnpm body:record` needs no flag to record two (it records what comes, and the sender's default is
  already 2); after 3c it should take `--people N` and ask as a node would.

## 4. Identity that survives leaving the frame

**What today's stack does.** The sender carries a body on its last box for half a second, then its
tracker remembers the last box for half a second (fallback) or a second (ByteTrack, unverified), by
overlap alone. Loom follows an id, takes a new id at the held pose as the same body for four frames,
and after that picks whoever is established. A performer who walks out and back is the same person
to this stack only if they were gone under about a second and came back where they left.

**What it does not do.** It does not know a person by anything but where their box was. It cannot
tell two performers apart after both have left. It can exchange two people who cross (1.2).

**What it would need.** Something measured from the person that stays the same while they are out of
view, and a table of the people enrolled:

1. *Body shape.* HMR Studio already estimates it for every person in every frame: `shape_params` (45
   numbers) and the body scales inside `mhr_params` (`model.py:399-400`, `fusion.py:187-188`), and
   filters both slowly (`smoothing.py:446-447`). It costs nothing new. Whether it separates two
   performers of similar build, from one camera, is unverified, and it is the first thing to measure.
2. *Appearance.* An embedding of the crop (a re-identification network). The crop exists only on the
   sender. Cost and reliability under stage light: unverified.
3. *An enrolment.* "Performer 1, stand here": the gallery the two above are matched against, kept for
   the show.

**Where it belongs: HMR Studio.** The pixels and the shape parameters exist only there; its viewer,
its rig stream and its recorder need the same answer; and the boundary already says Loom decodes no
rig (`HMR-BOUNDARY.md`). Loom could match bone lengths from the 70 joints it receives. That would be
a second, weaker copy of evidence the sender has in full, in the repository that does not own the
problem: not proposed.

**The contract Loom needs**, to send to that repository as a request: per person, beside `trackId`, a
`personId` that is stable for the session and absent while unknown. Then one line changes in 3b: a
slot keeps its `personId` when the frame has one (rule 2 by `personId`, the reach test still
applied), and a newcomer whose `personId` a freed slot last held returns to that slot. Everything
else stands, and a sender without `personId` behaves as designed here.

## 5. Slices, in build order

Each has its gate. "Literal" means through the real stack: the fake HMR Studio on a loopback socket
(`src/devices/hmr-studio.fixture.ts`), the real client, two `bodyMeshIn` nodes compiled, rendered on
Dawn, the points read back.

| # | Slice | Files | Gate: the literal bug, and the case a guard could swallow |
|---|---|---|---|
| 1 | **Slot table**, pure (rules 1 to 6) | new `src/devices/body-slots.ts` and its test; `src/devices/hmr-studio.ts` (the session takes its person from outside; `countRuns`, `established`, `sameBody` move) | 1.5's five scripts as tests of the table: after script 1 slot 1 holds B; after script 2 slot 0 is empty and slot 1 holds B; after script 4 neither slot follows the swapped id. Cut rule 3's "unclaimed" and scripts 1 and 2 go red. Legitimate: `hmr-studio.test.ts` passes unchanged; a duplicate of A never enters slot 1; the existing one-person takes replayed give the same `generation` sequence as before, bar rises at an id swap |
| 2 | **One stream per address**, live, takes, headless, offline | `src/devices/hmr-studio.ts` (stream and session split), `src/devices/body-take.ts` (a player with several sessions), `src/app/use-body-mesh-sources.ts`, `src/app/body-mesh-sessions.ts`, `src/mcp/headless-bodies.ts`, `src/tooling/offline-render.ts`, `src/nodes/definitions/body-mesh-in.ts` (labels, description) | Literal: two nodes, slots 0 and 1, script 2 through the fixture: node 0's vertices read back are not B's and node 1's are B's, exactly; the fixture counts ONE connection and one pull per frame. Cut the sharing: two connections. Legitimate: one node renders byte-identical frames of an existing take before and after; two nodes on two addresses still open two sockets; By Track Id still shows its id whoever the slots hold |
| 3 | **Ask for N** | `src/devices/hmr-studio-protocol.ts` (`ready` keeps `meshOptions`; the two replies), `src/devices/hmr-studio.ts`, the fixture (answers `mesh-options` with the sender's replace-whole semantics), `src/tooling/body-record.ts` (`--people`) | Literal: a fake sender at `maxPersons` 1, stride 3; two nodes; it receives exactly one `mesh-options` whose options are its own with `maxPersons` 2, **stride still 3**. Send the patch form and the fixture reports stride 1: red. A refusal becomes the named warning and the pull count stays one per frame. Legitimate: an `error` that answers a pull still retries a second later; a sender already at 2 is asked nothing. Once, by hand, against the real HMR Studio in replay: `/api/status` before and after |
| 4 | **Lost: Hold or Hide** | `src/nodes/definitions/body-mesh-in.ts`, `src/nodes/shaders/body-mesh.wgsl.ts`, `src/points/body-stream.ts` (a selector word) | Literal: slot 1's person leaves; with Hide the rendered frame equals the frame of a network without chain 1, exactly; with Hold it does not. Legitimate: a dropout of three frames inside the window is still held and glided across, not hidden |
| 5 | **A two-person take** (needs two people in front of the box's camera; nothing in Loom to build) | `public/media/pom-pom-mirror/` (the take; its size decides whether it is committed) | It must contain: both entering one after the other; a crossing with one hidden; an embrace; one leaving for 5 s and returning; both leaving and returning in the other order; a third person walking through behind |
| 6 | **Slices 1 to 4 against that take** | tests beside slices 1 and 2 | The row's gate: they cross and swap the detector's order, each slot keeps its person; cut rule 2 or 3 and both slots show one. The embrace is two slots. Every threshold of 3b confirmed or changed here |
| 7 | **T2029b, the spike**: Long Pom-Pom for two performers as two chains on the take; then whether a component can hold a chain | the show file only | Measured on the 4090 at 1920 × 1080: one chain, two chains, and one chain at twice the points, against 30 fps. That number is 3d's reopening condition |
| 8 | **T2029b, the rest**: every look, the `presets_performers` bank, the shared placement | the show file only | Per look on the box, per performer count |
| S | **HMR Studio, its repository, not Loom**: `personId`; pin or replace the tracker; a `mesh-options` that patches | none in Loom | That repository's |

Slices 1 to 4 need no two-person take and no sender change: the fixture writes any people it likes.
What needs the take: every threshold with two real bodies (duplicate against embrace, reach on
joints only, probation and the free-after-four-frames bound with a second person in view), the
sender's cost per person, and all of T2029b.

Not proposed, and each needs a row if the owner wants it kept in sight: the merged pointset; automatic
structural off for an empty slot; a per-person SDF input on a kernel.

## 6. Open questions for the owner

1. **Chains or one pointset for the show.** Recommended: chains, and the merged pointset not built
   until slice 7's number says the pass count is what costs. The price is a document that must become
   instanced per performer.
2. **A performer of the N who steps out: frozen or gone.** Recommended: gone (Lost: Hide) on every
   chain of the show, Hold stays the node's default so existing networks do not change.
3. **Several performers: true spacing, or each on their own spot.** Recommended: true spacing
   (Recenter Off, the Spot pad moving the group), because a mirror that rearranges people is not a
   mirror.
4. **Head-room on the sender.** Asking for one more person than there are slots keeps a bystander
   from pushing a performer out of the detector's top-N (1.3), at a sender cost nobody has measured.
   Recommended: ask for exactly the slots now; measure the bystander case on the take (slice 5 has a
   third person for this) and decide then.
5. **Is "the free slot" enough identity?** With two performers it is, by elimination. With three it
   is not. Recommended: send section 4's contract to HMR Studio's repository now as a request, and do
   not hold any Loom slice for it.
6. **Who stands in front of the camera for slice 5, and when.** Everything after slice 4 waits on it.
