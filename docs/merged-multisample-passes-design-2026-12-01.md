# Draws into one multisampled target share one device pass (T1916b)

Status: built. Engine waste E1 of `docs/pom-pom-performance-audit-2026-12-01.md`. No node,
parameter or saved file changed; every network gets it.

## What was wrong

A Render with MSAA opened one device render pass per geometry. Each such pass loads every
sample of the target, stores every sample and resolves the whole target (at 1080p, 4×,
rgba16float with depth: 111 MiB of samples). Two separate things caused it.

1. **The run rule excluded multisampled targets.** `renderPassRuns` (`plan.ts`, T1604b)
   groups a node's consecutive draws into one target into one device pass, and made a
   multisampled target the exception. The reason is in §T1604b and §T1614b: grouped,
   sentinel-bot's colour differed from one pass per draw on 0 to 8 of 230,400 pixels by one
   unit in the last place, the cause was not found, and the frame must not depend on whether
   the performance panel is open (which asks for one pass per draw).
2. **Swaps stood between the lit draws.** A pointset is a buffer pair, and its swap is
   placed right after the last pass that binds it (T297, §V22, §V197). For a pointset only a
   Render draws, that pass is its lit draw, in the middle of the colour's draws. A swap is
   not a draw, so it ended the run there, on single-sampled targets too.

## The history, and what it rules

| Decision | What it protects | Kept by |
|---|---|---|
| T297, §V22, §V197: a pair swaps after the last pass that BINDS it, found by bindings, never by graph reachability | a reader never gets next frame's half | unchanged. The swap only moves LATER, past draws that by that same scan do not bind it |
| T237: a ring rotates under the same rule (texture bindings and targets) | a tap is never one slice off | same move, same argument |
| T387 (substeps), T1583b (kernel steps): regions are placed after the swaps | a region is a whole iteration | they still run after placement. A swap moves only within one node's consecutive draws, so it crosses no region boundary; a loop marker ends a run |
| T725: glass draws after the opaques and samples a pyramid of the finished opaque picture | the pane refracts what is behind it | the pyramid's draws are into other targets, which end the run: the colour resolves before level 0 reads it |
| T1411b: additive geometry draws last, writes no depth | light is laid over the finished picture | it reads nothing: it blends in the same pass, after the draws it glows over, in the order it had |
| T1604b: one node per run, a run never crosses a loop marker, only the head may clear | a node's GPU figure is a measurement | unchanged |
| T1604b, T1614b: the frame does not depend on exact pass timing | every byte-exact gate, and the panel | see "Exact pass timing" below |
| T1889b slice 4: a Lines depth prepass and its depth-equal lit draw | each visible sample shaded once | both are draws of one node into one target: one pass, same order |

## The rule

Consecutive draws share one device render pass when all of these hold:

- they are draws of one node into one target (and one layer of a layered target);
- none but the first clears (so every later one loads what the earlier ones drew);
- nothing stands between them in the plan: no effect, dispatch, loop marker, write, swap,
  or draw into another target.

The sample count is no longer part of the rule. The attachments are the target's own, so
"same attachments" is "same target and layer".

What still ends a pass:

- **Anything that reads the picture.** A reader is never a draw into the target it reads
  (a draw must not sample its own target), so it is another kind of pass or a draw into
  another target, and either ends the run. The glass pyramid, an SSAA resolve, a later
  node's effect: each sees a finished resolve.
- **A draw that samples the Depth output** reads the single-sampled `depth` target, which
  is drawn in a run of its own before the colour. It is not the multisampled depth
  attachment, which no pass binds as a texture.
- **A swap a later consumer needs before the run ends.** There is none by construction: a
  swap moves only past draws that do not bind its resource. A swap whose last reader is
  not a draw of the run is not moved.
- **A dispatch between two draws**, such as a counted pointset's indirect-args dispatch
  emitted at its first draw (§T1615b (3), still open: dust keeps two colour passes for it).
- A clearing draw, another node's draw, a loop marker.

Resolve count: one per run. A Render's colour resolves once a frame, or twice with glass
(opaques, then glass and additive after the pyramid). Before, it was once per draw.

## How it is built

- `renderPassRuns(passes)` (`src/runtime/backend/plan.ts`) lost its multisampled exception
  and its `resources` argument.
- `compileGraph` (`src/compiler/compile.ts`) places each pair's swap, and each ring's
  rotation, behind the run its last binder is in, using `renderPassRuns` itself so the
  compiler and the encoder cannot disagree on what a run is.
- The encoder (`vgpu-backend.ts`) keeps a multisampled target's run whole under
  `setExactPassTiming`.

Single-sampled targets benefit from the swap move as well: across the 83 shipped examples
the device render passes for draws go from 271 to 107, of which 165 to 13 are into
multisampled targets.

## Why a pass per draw is not the same picture: the cause §T1614b asked for

Measured on the device with no engine (the last describe of
`merged-multisample-runs.gpu.test.ts`; M3 Max, Dawn on Metal, 4× rgba16float with depth,
600 flat-coloured triangles in two draws, 256 × 256):

- **No sample differs.** Read back one by one, all four samples of every texel are the same
  bytes whether the two draws share a pass, have a pass each, or are followed by a pass that
  draws nothing.
- **The resolve differs, by one half-float step, on a few texels.** The device resolves a
  texel its pass wrote a sample of by one routine, and a texel it only loaded by another.
  Both round an exact halfway case up. They disagree on about 1 in 6,000 channel values
  whose samples differ (50 against 4 departures from the exactly rounded mean in 285,569).
  The differing texels are the ones the second pass wrote no sample of (27 of 28).
- With colours a half float holds exactly, in one binade, the two routines agree on every
  texel. An rgba8unorm multisampled target showed no difference in the same scenes.
- The second routine is stable: resolving loaded samples again changes nothing.

With one pass per draw, the last pass writes only where the last draw is, so every other
texel gets the "loaded" routine. With one pass, the backdrop writes every texel. That is the
whole difference, in sentinel-bot (reproduced: 3 to 53 texels of 230,400 a frame after its
finish chain) and in the audit's prototype (0.06 to 0.12 of 255).

## Exact pass timing

`setExactPassTiming(true)` (the performance panel on screen) encodes one device pass per
draw. On a multisampled target that would change the picture as above, so such a run stays
one pass and its draws share one GPU span (`head+N`), as they do unmeasured. The frame is
the same bytes with the panel open or shut. The cost: a Render with MSAA shows one GPU
figure for its colour draws, not one per geometry; set Antialias to None to split them.
The alternative (split under exact timing and accept one half-float step on a few texels
while the panel is open) is a one-line change in the encoder if the owner prefers it.

## The picture against the engine before this change

- Single-sampled targets, and the Depth, Normal, Albedo and Shadow outputs under MSAA: the
  same bytes.
- The multisampled colour: within one half-float step per channel on the Render's own
  target, on a handful of texels (the mixed fixture: 1 of 36,864; the pom-pom networks at
  1080p: fur 0 to 2 texels a frame, leaves 14 to 37, scales 8 to 16, dust 0, after the
  Output's tone map at most 0.12 of 255).
- Plans: the passes that are not swaps are the same list in the same order for every
  shipped example, and the swaps are the same set. Seven fingerprints that pin whole plans
  were re-taken for the swap order alone.
