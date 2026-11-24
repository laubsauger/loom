# Depth: a synced Picture output and an Info output (T1831b, T1832b)

Owner, 2026-11-23: "We need a way to sync back up RGB and depth … when we feed it into
DepthCut it would line up … do this internally in the depth node because that knows how
long this is taking and then have a second output for synced RGB." And: "another info
output … FPS … the real time factor, the delay … like TouchDesigner does with the
MediaPipe node."

## The problem

A Depth result arrives several frames after the picture that produced it: about 6 frames
for Depth Anything at 266 on a webcam, about 12 for Depth Pro 2 on Core ML, and seconds for
Depth Pro 2 in a browser. DepthCut takes `depth` and `picture` as two inputs. Wired straight
from the source, the cut lands on a newer picture than the one the depth describes, so
the edge trails every moving subject.

MatteCut solves the same problem at graph level: a Cache ring delayed by the measured
`cacheFrames`. That fits a fast matte. It does not fit depth: the ring has to hold every
frame of the lag (24 half-scale frames by default, 63 at most), so a Depth Pro 2 result a
second late is past its history and the cut goes transparent.

## How others do it

| | Picture/data sync | Timing numbers |
| --- | --- | --- |
| TouchDesigner, Kinect Azure / Orbbec TOP | One device capture gives colour and depth together. Kinect Azure Select TOP outputs colour aligned to depth ([docs](https://derivative.ca/UserGuide/Kinect_Azure_Select_TOP), [Kinect Azure TOP](https://derivative.ca/UserGuide/Kinect_Azure_TOP)). | Device info channels |
| TouchDesigner, MediaPipe tox ([repo](https://github.com/torinmb/mediapipe-touchdesigner)) | Detection runs in an embedded browser; results trail the video, and the README says `detectTime` is at least 3 frames. The user aligns with a Cache TOP. | A CHOP output with detection data and `detectTime` |
| TouchDesigner, generic | Cache TOP with a measured delay | Info CHOP on any operator ([docs](https://derivative.ca/UserGuide/Info_CHOP)) |
| Notch | Its AI nodes run inside the frame, so picture and result share a frame. Not verified for every node. | — |
| Loom today | MatteCut: Cache ring tapped at `cacheFrames`. DepthCut: none. | Expression channels `op('depth1').chan.fps`, `.realtimeFactor`, `.delaySeconds`, `.lagFrames`, `.cacheFrames`, `.ready`; no wire |

The device-camera answer is the right shape for a model: the node that owns the capture
hands out the picture it captured, beside the result. A delay line is the answer only when
the producer cannot do that.

## T1831b: the Picture output (building now)

Depth gets a second output, **Picture**. It is the exact frame whose depth the node is
showing, at the input's resolution. It costs nothing unless it is wired; there is no
switch, so it is "on" wherever someone connects it.

Mechanism, all existing parts plus one extension:

1. **Capture.** On every frame where the node hands its input to the model (the frame its
   preprocess dispatch gate opens), a copy pass writes the source into a held scratch
   texture. The copy and the model input come from one decision, so the held picture and
   the model input always belong to the same frame. A live run never overlaps another, so
   nothing overwrites the held picture while its run is in flight.
2. **Publish.** On the frame a new result is first shown, a copy pass writes the held
   picture to the Picture output. It runs before the capture pass in the plan, so a capture
   on that same frame cannot overwrite the held picture first.
3. **Follow.** Until the first result, and after a reset, Picture is the live input, so a
   document opened on a machine without the model still shows its picture.

Frames where none of these runs leave the Picture output as it was. Plan resources are
persistent and carried across recompiles by id and shape, so holding needs no new
resource kind.

The one engine extension: the backend's per-pass gate (`registerDispatchGate`, today
honoured only on dispatch passes) is also honoured on effect passes, and renamed
`registerPassGate`. A gate that says no skips the pass, and the target keeps its contents.

Both runtimes:
- **Browser worker** (`use-model-inference`): capture gate = the preprocess gate's
  decision this render; publish = the result generation changed; follow = no result.
- **Core ML desktop** (`native-vision-sources`): today the run is decided in a microtask
  after the frame. With a Picture wired, the decision moves to the capture gate at encode
  time, and the microtask runs only a frame the gate armed. Publish = a new result frame
  was uploaded; follow = no result yet.

Memory: two full-resolution rgba16float textures (held + output), about 32 MiB at 1080p.
That is constant at any model speed. A Cache ring for a one-second lag at half scale would
need 60 slices, about 240 MiB, and is past the 63-slice maximum for slower models.

Accepted behaviour:
- With **Refresh** off (one result, then hold), Picture holds the frame of that result.
- With **Smoothing** below 1, depth blends several results; Picture is the newest one's
  frame.
- After a resolution change, Picture is empty until the next result lands.

DepthCut's graph does not change: wire Depth.Depth to its `depth` and Depth.Picture to its
`picture`. Its description now says so.

Follow-up (T1833b): the same output on Matte and Person Mask would let MatteCut drop its
Cache ring and its History and Scale memory controls.

## T1832b: an Info output (built 2026-11-24, option A)

The numbers existed as channels and needed an expression to read. Two shapes were
offered:

- **(A) A value output on Depth itself, "Info"** (what the owner asked for).
- **(B) An Info node**, TouchDesigner's Info CHOP: a value source with a node parameter
  that publishes that node's timing channels. A reference rather than a wire.

The owner chose (A) on 2026-11-24. Depth has a value output **Info** with the channels
`ready`, `fps`, `realtimeFactor`, `delaySeconds`, `lagFrames` and `cacheFrames`. Wire it
to a Null to read or plot them.

The design first proposed making Depth a value-graph node (`valueEvaluate`, with the node
name added to `ValueEvaluateContext`). It was built differently, because a value-graph
member is also a plot tile, never reported dead, and resolves its parameters twice per
frame. Instead the definition declares `measuredValueOutput { port, channels }`, and the
value graph reads a wire from that port as the node's declared channels from the external
channel source, under the node's name. Those are the numbers `op('depth1').chan.fps`
reads. Depth stays outside the value graph:

- Its tile stays a picture. `publishesValueChannels` skips the measured port; the Null
  wired to Info is the plot.
- Nothing is ordered after it, so it cannot sit on a value cycle.
- A channel the source does not answer is left out (the desktop app's Core ML path
  publishes no `cacheFrames`). No channel at all is silence, as a mute is. A channel whose
  read throws is left out and reported as `valueGraph.measured`.
- Info alone runs no model. Depth compiles only for a texture consumer, so with only Info
  wired it is pruned and the wire is silent. The port's description says so.

Not built: `ms` (the last inference time), because no source measures it today. Matte,
Pose and Person Mask get the same port by declaring their channels (T1834b).
