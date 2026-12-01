# Body Mesh In: a live posed body from HMR Studio (T1891b)

Design note, 2026-12-01. The boundary was agreed in
[`projects/pom-pom-mirror/HMR-BOUNDARY.md`](../projects/pom-pom-mirror/HMR-BOUNDARY.md): HMR Studio sends
posed vertices and joints, Loom grooms. Loom decodes no rig parameters.

## What the source is, measured 2026-12-01

HMR Studio in replay (`grid-narrative-1122`, ANE), `ws://localhost:8785/bridge`:

- `{"type":"model"}` answers once with `ready`: `faces` (110,622 indices, 36,874 triangles), `family`
  (`instanthmr`), `coordinates`. No vertex count and no joint names: the joints are MHR70's 70, in the
  order of InstantHMR's `skeleton.py` `JOINT_NAMES`.
- `{"type":"depth-step","coordinates":"studio-y-up"}` is a PULL: one binary frame
  (`[u32 headerLen][JSON][per person f32 joints2d J×2, joints3d J×3, vertices V×3]`), or
  `depth-empty` when nothing new came within 0.5 s. One request outstanding. 223 KB a frame for one
  person; pull interval median 35.5 ms, p95 45 ms.
- No frame id and no timestamp in the mesh frame. The per-person `root` is not the pelvis: on the saved
  frame it stands 6 cm above the floor and 44 cm in front of the hips. The hips' midpoint (joints 9
  and 10) is.
- The triangles wind counter-clockwise seen from outside (signed volume +0.093 m³ on the saved frame,
  the top vertex's normal +Y), so a normal from `cross(b − a, c − a)` points out.

## How others do it

| | Live body in | Who is tracked | Lost body | Smoothing / timing |
| --- | --- | --- | --- | --- |
| TouchDesigner, [Kinect Azure CHOP](https://derivative.ca/UserGuide/Kinect_Azure_CHOP) | Joints as channels, one set per player slot | `Max Players` slots, filled automatically | Unused slots read zero | None documented; body data trails the image by frames |
| TouchDesigner, [Body Track CHOP](https://derivative.ca/UserGuide/Body_Track_CHOP) | Keypoints, rotations, a box per body | Persistent ids (`peopletracking`), a probation age before an id is given | Dropped after `shadowtrackingage` frames (90) | None documented |
| TouchDesigner, [OAK Select POP](https://derivative.ca/UserGuide/OAK_Select_POP) | A device stream decoded off the main thread into a POP | By stream name | Not documented | A queue (`cachesize`, 2 suggested) |
| Notch, [Kinect4 Skeleton](https://manual.notch.one/latest/en/docs/reference/nodes/mocap/kinect4-skeleton/) | A skeleton that drives a rig | `Use Active Skeleton` or `Avatar Index` | Not documented | `Smoothing`; `Mirrored`; a Transform to place it |
| Loom today | Nothing: OSC carries scalars, Syphon/NDI 8-bit pictures, Float Map In is a file | | | |
| Loom, this node | A pointset per vertex with the triangles on the edge, a second pointset of joints, channels | Person Index or Track Id | Holds the last pose and says so (`tracked` 0) | Glides to each sample over the measured arrival interval |

Neither TD nor Notch takes a posed MESH from another process: both take joints and skin a rig
themselves (Notch) or leave the joints as channels (TD). HMR Studio already skins in about 10 ms, and
the boundary keeps it there. The shape here is TD's device-POP shape (the device's own stream
decoded outside the graph into a pointset), with Notch's placement and person choice on the node.

## The node

`bodyMeshIn`, kind `body`, category Input. Outputs: `out` (one point per vertex: `position`, `normal`,
`rest`, `restNormal`, the triangles riding the edge as a `mesh:` claim, the same shape Mesh File In
publishes for a clip), `joints` (70 points, `position` and `rest`, MHR order) and `info` (channels on
a wire, as Depth's Info). Facts written by the app when the stream is read, compile-time like Mesh
File In's: Vertices, Triangles, Joints (`index:name`).

### Where each half runs

- **The socket and its clock live outside `src/nodes`**: `src/devices/hmr-studio.ts` speaks the bridge
  (parse, pull loop, reconnect, person choice, generation, reference capture, the measured interval)
  with an injected clock; `src/app/use-body-mesh-sources.ts` registers its buffers, writes the facts
  through the bus, publishes the channels and registers the Capture Reference command.
- **The bytes ride the fed-buffer path (§V1025)**: four sources per node: the sample
  (a 16-word header, then joints and vertices exactly as the wire carries them), the reference capture
  (same layout), the triangle list and a vertex-to-triangle table (both once per topology).
  `queue.writeBuffer` is ordered on the queue before the frame's submit, so one buffer per source is
  safe; no CPU double buffer is needed.
- **The node is pure**: three dispatches a frame, all on the GPU. Pose (latch, place, blend), Advance
  (one thread records the newest sample it has seen), Normals (area-weighted, from the triangle table,
  for the posed and the reference surface).

### Timing: a glide, not a lerp between raw samples

**Replaced by T1922b's playout buffer** ([`body-playout-and-takes-2026-12-01.md`](body-playout-and-takes-2026-12-01.md)):
at 30 fps nearly every frame saw a new sample and restarted the glide at weight 0, so the body
stood still on 429 of 448 frames. What follows is the design as it shipped in T1891b.

Two samples are kept on the GPU: the pose that was SHOWN when the newest sample arrived (`from`,
latched by the pose pass on the first frame that sees the sample) and the newest sample. The shown pose
is `mix(from, newest, clamp((absTime − start) ÷ T))`, where `start` is that frame's absolute clock and T
the median of the last 15 arrival intervals, measured by the client and written in the sample's header.

A lerp between the two newest raw samples with a fixed delay jumps whenever an interval differs from
the delay (an early sample cuts the glide short). The glide from the shown pose cannot jump: position
is continuous under any jitter, and velocity changes only at an arrival. The cost is latency: the
newest sample is reached T after the frame it lands in, so about one arrival interval (35 ms median,
45 ms p95 on the replay) on top of the stream's own. `Interpolate` off shows each sample as it lands.

A discontinuity (track change, a person lost and found, a topology change, a reconnect) snaps instead
of gliding, so a simulation never sees a fake swing. The time reaching the node is only the frame's
`absTimeSeconds` (§V44); the arrival clock never enters `src/nodes`.

### Placement

Recenter Off keeps HMR's studio frame. Recenter Reference puts the hips' midpoint of the reference
capture on Stage Point, at floor height, and keeps the motion relative to it (walking moves the body).
Recenter Follow does that for every sample (the body stays on its mark). Turn turns about the vertical
through Stage Point. Done in the pose pass, so the reference and the joints follow the same placement.

### Reference

The reference is a whole sample: captured automatically on the first good frame and after a topology
change, and again on the Capture Reference pulse (`bodyMesh.captureReference`). It is kept across
reconnects with the same topology and across person changes. `rest` and `restNormal` are that sample,
placed like the posed body. Sprinkle binds to it.

### Facts and limits

The vertex, triangle and joint counts are what the stream reports: written as facts from the first
frame that carries a person (and `ready`'s triangles), never a constant. A stream whose topology
differs rewrites them (one Measure patch, as Mesh File In does) and raises the generation. Buffer
sizes follow from the facts; the device's byte budget is the compiler's own check (T1894b).

### Measured live, 2026-12-01

HMR Studio in replay, this worktree's dev server, headless Chromium on the M3 Max's GPU (the
`chromium-gpu` lane's settings), the pom-pom stage's camera, floor and four lamps with the body as a
Surface and its joints as octahedra, 1920 × 1080, 10 s windows:

- samples uploaded: 29.4 and 29.8 a second (one `queue.writeBuffer` of 222,172 bytes each);
- the `writeBuffer` call on the page's thread: 0.010 ms median, 0.015 ms p95, 0.045 ms worst (the
  call only: the copy itself happens in the GPU process);
- the app: 60 frames a second (display 120 Hz), the frame's GPU time 4.13 ms, CPU 0.28–0.31 ms, for
  the whole stage with three shadowed spots;
- still: `renders/pom-pom-mirror/live/first-live-mesh.png` (main checkout).

### Live only, for now

The headless helper and `pnpm render` do not open the socket: the node draws nothing there, and its
description says so. Offline renders of the fur keep using the fixture.

## Follow-ups (rows proposed in the T1891b report)

- The client in the headless helper (Node has a WebSocket), for an agent's live look.
- A pushed mesh frame with a frame id and a capture time from HMR Studio (`HMR-BOUNDARY.md` "Not yet
  provided" 1 and 4): then the glide can run on capture time instead of arrival time.
- Two bodies through one node (today: one node per person, each with its own socket).
- int16 positions relative to the root for wireless (the boundary's transport table).
