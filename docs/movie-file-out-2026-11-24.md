# Movie File Out: recording live, as a node (T210)

Owner, 2026-11-24: "our record feature is still a bit wonky … we have this offline
rendering record feature, but we also need an online recording feature. TouchDesigner
does this with a Movie File Out … that would let us actually record input into this node
in the different formats … We don't have that yet."

## What exists today

| | What it records | When | Formats | Where |
| --- | --- | --- | --- | --- |
| Render dialog (T433, T1741b) | The declared Output | Offline: frame by frame over a range, waiting for each frame | H.264, H.264 High, HEVC Main 10 (WebCodecs, mp4), AAC audio | Browser save |
| `pnpm render` (T1738b) | The declared Output of a saved file | Offline, on Dawn | 16-bit PNG, ProRes 4444, HEVC Main 10 (ffmpeg) | Disk |
| Audio feature track (T452) | The audio features the engine saw | Live | Loom's own track | Browser save |

Nothing records **live**: a performance, a webcam, an input played by hand, a branch while
you tweak it. And nothing records anything but the one declared Output. SPEC already ruled
the shape in 2026-08 ("media as NODES": recording belongs in the graph, so topology decides
what is recorded) and filed it as T210. This is that row, designed.

## How TouchDesigner does it

[Movie File Out TOP](https://derivative.ca/UserGuide/Movie_File_Out_TOP):

- **Input 0** is the picture to record. The TOP's own output is its input, so it sits
  inline in a chain.
- **Record** toggle: records while on, any length. **Pause**, and **Add Frame** (a pulse
  that adds one frame while paused, for stop-motion). **Limit Length** auto-stops.
- **Type**: Movie, Image, Image Sequence, Stop-Frame Movie. **Video Codec**: ProRes, Hap,
  NotchLC, H.264/H.265 (NVIDIA), VP8/9, and others. **Movie Pixel Format** sets bit depth
  and chroma; alpha needs an RGBA format. **Movie FPS**.
- **File** with **Unique Suffix**, so each take gets a new name.
- **Audio CHOP**: a named, time-sliced CHOP muxed into the file.
- **Dropped frames**: with audio, when TD runs below Movie FPS it repeats video frames to
  keep sync. An Info CHOP reports `total_frames_written`, `total_frames_dropped`,
  `active_records`.
- **Stall for File Open**: holds playback until the file is open, so the first frame is
  not lost.
- Non-realtime recording (every frame, no drops) means turning TD's Realtime flag off.

Notch: not checked for this note.

## Proposal: a Movie File Out node

**Shape.** Picture in, the same picture out (an alias, no copy), and an **Info** value
port (T1832b's mechanism) with `recording`, `seconds`, `framesWritten`, `framesRepeated`,
`framesDropped`. It is a sink, so whatever feeds it renders while it records, even with
its output unwired. Several can record at once, each a different branch.

**Parameters (v1).**
- **Record** (toggle) and **Pause**. Expressions and cues can drive both, so a cue can
  start a take.
- **Format**: the three the Render dialog already encodes (H.264, H.264 High, HEVC Main 10).
  The browser has no ProRes or Hap encoder.
- **Movie FPS**: defaults to the project rate.
- **Name**: the file's base name, numbered per take (`perf.0001.mp4`, `perf.0002.mp4`).
- **Audio**: Off, or Project Mix (what Loom plays through the speakers: Audio File In,
  monitored inputs). AAC, as the Render dialog already writes.
- **Limit Length** (seconds, 0 = none).

**Capture, without stalling the live render.** The node compiles one display-encode pass
(the Output node's transform, so the file looks like the viewer) into its own target, and
presents that target to an OffscreenCanvas. Each recorded frame is `new VideoFrame(canvas)`,
the GPU path the Render dialog uses, with no CPU readback, handed to a hardware
`VideoEncoder`. HEVC Main 10 needs a full-precision readback per frame for its 10-bit codes;
that has to be measured live before it is offered while recording live.

**Timing: a constant-rate file from a variable-rate render.** File frame k is stamped
k / Movie FPS. On each rendered frame the recorder writes as many file frames as the clock
says are due since Record went on: none when Loom renders faster than Movie FPS, one
normally, and a repeat when Loom fell behind (counted in `framesRepeated`, TouchDesigner's
behaviour, so audio stays in sync). If the encoder's queue backs up, the frame is dropped
and counted, and the live render never waits for the encoder.

**Destination.** On the first Record of a session, Loom asks for a folder (File System
Access) and writes each take into it as it encodes, through the OPFS spool the Render
dialog already uses. A browser without folder access (Safari, Firefox) downloads the file
at Stop. Record never starts without a user gesture to grant the folder: a document that
opens with Record on asks, it does not record silently.

**Offline.** In the Render dialog and `pnpm render`, a Movie File Out with Record on
writes every rendered frame exactly, with no repeats or drops (TouchDesigner with the
Realtime flag off). Follow-up; v1 is live only.

## Questions for the owner

1. **Is Record saved with the document?** Recommended: no. Record is a session state, and
   a document never opens recording. A cue or expression can still start a take. (TD
   saves it.)
2. **Destination**: a folder picked once per session with numbered takes (recommended), or
   a save dialog at every Stop?
3. **Audio in v1** (Project Mix), or video only first?
4. **The transport's ⏺** (T860 phase 2): should it record the declared Output through the
   same recorder (one click, no node), with Movie File Out for everything else?
   Recommended: yes, after the node lands.

## Follow-ups (not v1)

- ProRes and Hap in the desktop app, which needs an ffmpeg it ships.
- Image and image-sequence types (PNG, EXR), stop-frame (Add Frame).
- Alpha (no WebCodecs format here carries it).
- Offline recording in the Render dialog and `pnpm render`.
