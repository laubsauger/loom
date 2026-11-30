# What renders when one network holds many modes (T1882b)

Written 2026-11-29 after a day in `projects/dancer-mapping`. Status: review, with a
recommendation per gap. Nothing here is built except where it says so.

## The question

A show file holds scenes, looks and layers in preset banks. It only scales if what is not
shown costs nothing, and if the author can see that it costs nothing. Today the first is
possible and the second is not, and because the second is not, the first is rarely done.

## What was measured

dancer-mapping, desktop app, M3 Max, 1080×1920 at 30 fps, one output. Pass counts are exact;
GPU times are single readings from `get_runtime_metrics`, on battery.

| State | Passes | Frame GPU |
| --- | ---: | ---: |
| As built until that day: every "off" an amount at 0 | 120 | 24–33 ms |
| Fire a `layer`, on (flames) | 121 | 28 ms |
| Fire off | 110 (98 with the fire viewer unpinned) | 15 ms |
| Fire and body off | 93 | 18 ms |
| Fire and room off | 79 | 10 ms |
| Fire, body and room off | 62 | 9 ms |

The live depth model shares that GPU: a result every 34 ms and 3 frames of lag with fire
off, every 53 to 63 ms and 4 to 5 frames with flames (T1877b, T1881b).

Latest file of every project under `projects/`: of the files with preset banks, only
dancer-mapping (since that day), glass-reef and hyperreal-eye have any bank that switches a
node on or off; sentinel (228 nodes, 6 banks), silk-medusa-one (280, 2) and joy-lisbon
(209, 2) have none. They have not been measured.

## What Loom does today

- A node nothing reaches from an active sink is pruned (§V25).
- A bypassed node passes its first input through; what fed only its other inputs is pruned.
- `layer` (T1498b): `below` and `picture`; off means the stack passes and the picture's chain
  is pruned. Its passes are built ahead, so switching on builds nothing (T1507b).
- Any node can be switched on and off from a preset (`node.@on`), a Panel board or a cue
  (T1770b, T1771b), with the same warm-up.
- A `switch` renders every input, whatever its index and whether or not it crossfades.
  Measured: pass count unchanged at index 0 with crossfade off.
- A pinned viewer is an active sink: its node and everything upstream render.
- A feedback loop that was pruned starts empty when it returns.
- Cost per node exists: the Performance pane lists every node's passes, GPU and CPU time
  (T256). Until this review an agent had only two numbers for the whole graph,
  `passCount` and `frameGpuMs`; `get_runtime_metrics` now lists the costliest nodes too.
  Nothing sums a branch, a group or a mode, and nothing shows cost on the canvas.

## TouchDesigner and Notch

From working knowledge of both, not re-checked against current documentation for this
review. Check the marked lines before a decision rests on one.

| | TouchDesigner | Notch | Loom |
| --- | --- | --- | --- |
| What cooks | Pull: an operator cooks when something that is viewed or output asks for it | Nodes and layers have an active state; inactive ones are skipped | Push from active sinks, after pruning at compile |
| A switch between inputs | Switch TOP cooks the input it shows; blending between two cooks both | Layer and node enable are keyed; a disabled branch does not process | Every input renders |
| Amount at zero | Still cooks: Level opacity 0 cooks its input | Still processes unless disabled | Still renders |
| Looking at a node | An open viewer makes its operator cook | Viewing a node's output processes it (to check) | A pinned viewer keeps its branch |
| Feedback while idle | Feedback TOP keeps its last picture | To check | Restarts empty |
| Seeing the cost | Cook time and cook count per operator, on the node and in the Performance Monitor | Per-node GPU profiler (to check) | Per node in the Performance pane and, since this review, in the agent's metrics; not on the canvas, not per branch |

The largest mismatch with what a TouchDesigner author expects is the Switch. The largest
gap against both is that cost is not where the author is looking: it sits in a pane, per
node, and says nothing about a mode.

## Gaps and recommendations

1. **Cost is per node and in a pane, not per branch and not where the author looks.
   Recommend: first.** Corrected after writing: the first draft said cost per node could not
   be seen at all. It can (Performance pane, T256); the author of this review did not know,
   which is gap 7 again. Done since: `get_runtime_metrics` lists the costliest nodes with
   passes, GPU and CPU time. Still to do: a sum per group, per `layer` and per bank preset
   ("this look costs 13 ms"), and a mark on the canvas for the expensive nodes.

2. **Nothing says that a branch renders and contributes nothing. Recommend: second.** The
   compiler must not guess from amounts (ruling at T1718b). It can report: a diagnostic, and
   a mark on the canvas, for a branch whose only route to a sink passes a factor that has
   been 0 for some seconds (opacity, gain, a Level's brightness), naming the `layer` or
   switch that would stop it. This is what would have caught every file in the audit.

3. **A Switch renders every input. DECIDED yes by the owner and built 2026-11-30:** a Switch
   with a fixed index (a stored number, crossfade off, no preset fading it) and two or more
   inputs is a wire to the input it shows; the warm plan renders every input, so the others
   are built ahead. Its output now takes the shown input's own shape. Original text:
   **Recommend: decide after 1, lean yes.** With crossfade off
   and an index that is a plain stored number, prune the inputs not shown, as TouchDesigner
   does. Not when the index is an expression or mid-morph: then it is a per-frame value and
   pruning would recompile on every change. That limit has to be visible on the node, or it
   becomes the next surprise. Cost of being wrong: a scene change that hitches. Measure the
   recompile with 100+ passes and warm-up first (gap 8).

4. **A preset's on/off lands at the start of a morph, so a look that fades out is cut.**
   Recommend: off at the end of the morph, on at its start. Not small, as first written here:
   scoped 2026-11-30 as T1885b (the compile must hold the node on until the fade ends).
   Built the same day: a node a fading recall switches off renders until the fade ends.

5. **A pruned feedback loop restarts empty.** Recommend a per-node choice on Feedback:
   restart (today), or hold the last picture while pruned. Holding costs its texture and no
   passes. A third value, "always render", for loops that must never stop: the tracker's
   learned room. Until then, such loops must sit where no layer or switch can reach them,
   and the node should say when it has just restarted.

6. **A pinned viewer keeps a branch alive and nothing says so.** Recommend: say it where the
   pin is, with the passes it holds, once gap 1 can count them.

7. **The tools are not found.** `layer`, `node.@on` and board switches have existed since
   October and November. An agent worked two days in dancer-mapping without using them and
   told the owner a Switch prunes. Recommend, now, no engine work: the agent instructions
   and `AGENTS.md` lead with one rule, "a mode is a Layer or a switched node, never an
   amount at 0", and the Layer's library entry says what it saves.

8. **Switch latency is not measured.** With warm-up on, how long does a scene change that
   flips nodes take at 100+ passes, in the app? Needed before 3.

## Rule for authors, until the engine says it itself

An amount is how much of a thing is seen: a number. A mode is whether a thing exists: a
`layer`, or a node switched on and off by its bank. Never an amount at 0. Keep what must
remember (a tracker, a learned background) outside anything that can be switched off.

## Order proposed

7 at once (documentation), then 1, 2, 8, then 3 and 4, then 5 and 6. dancer-mapping stays
the test file: its table above is the before and after.
