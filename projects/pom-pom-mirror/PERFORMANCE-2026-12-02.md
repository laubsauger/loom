# Frame-time budget, 2026-12-02

This file gives the GPU time per frame for every look and mode in `pom-pom-mirror-show.loom.json` at
1920 x 1080 and 30 fps. The budget is 33.3 ms. Each look was measured twice: with Loom running alone,
and with HMR Studio running live inference on the same Mac
(`./hmr-studio --replay grid-narrative-1122 --device ane --port 8785 --headless`) while one client
pulled posed meshes from it at 30 Hz, the way Body Mesh In does. The point is to know which looks
hold 30 fps with the whole stack running before the next studio day.

Measured on the owner's M3 Max (14 cores, 36 GB). The show file is the version committed in 37655209
(repo HEAD 4e7a402a). Suit, Ribbons and Scales changed in later commits (f510f277, a0d59457, 291d22d0,
e6ee4871), so those three were measured again from a0d59457. Their rows show the newer figure.

## Headline

- **Every look except Crumble to Dust holds 30 fps with HMR Studio running.** In nine frames out of
  ten, each one leaves at least 9 ms of GPU budget unused.
- **Three looks have the least room.** Combed Fur takes 18.2 ms with HMR (p90 24.1). Long Pom-Pom
  takes 17.2 ms (p90 20.9). The Inflated Suit at a0d59457 takes 13.5 ms (p90 21.9). The Suit got
  heavier and spikier after the 37655209 version: 140 passes against 116, and 13.3 ms hot against
  11.3. Its p10 of 11 ms matches the 10.9 ms in the commit message, but its p90 was 20-21 ms in
  every run, including runs where the reference stayed steady. Every other look is 7.3 to 9.7 ms
  at the show's pace.
- **Crumble to Dust is tight.** From the collapse peak to the end of the reform it takes 26.5 to
  30 ms a frame (median), and its p90 is 29 to 34 ms. Even before the app adds its own cost, up to
  19 % of frames in those phases went over 33.3 ms (measured in the last round). In the desktop app
  these phases will drop frames unless something gives. Both crumble modes (Patches, Top Down) cost
  about the same; Patches is slightly worse in the hold.
- **HMR Studio on the ANE costs Loom no measurable GPU time.** Back to back, every look measured the
  same with and without it (Long Pom-Pom 15.7 against 15.7 ms, Combed 16.3 against 16.3). At the
  show's pace the two coat looks read about 1.3 ms higher with HMR. That is inside their
  run-to-run spread (15.5 to 18.7 ms). HMR's cost lands on the CPU: 1.7 to 1.8 cores for HMR
  itself. When the CPU was saturated, HMR fell below 30 fps while Loom's GPU time did not change.

## The table

Times are GPU time per frame in ms: the median, with the p90 in brackets. Each look ran alone in its
own process, one frame every 33.3 ms (the show's pace), 150 frames after 60 warm-up frames. Each
figure is the median over three runs (two for the three looks remeasured at a0d59457), with alone
and with-HMR runs alternated. Headroom is 33.3 ms
minus the with-HMR p90, so it is what is left in nine frames out of ten. The verdict rule is
deliberately strict, because these numbers leave out the app (see Caveats):

- **yes**: with-HMR p90 is 25 ms or less, which leaves at least 8 ms for the app.
- **tight**: the median is under 33.3 ms but the p90 is over 25 ms.
- **no**: the median is over 33.3 ms.

| Look / mode | Loom alone ms | With HMR ms | Headroom to 33.3 ms | 30 fps |
|---|---|---|---|---|
| Long Pom-Pom | 15.9 (18.1) | 17.2 (20.9) | 12.4 | yes |
| Combed Fur | 16.9 (20.1) | 18.2 (24.1) | 9.2 | yes, the least room of the steady looks |
| Velvet Pile | 9.1 (10.6) | 9.1 (10.7) | 22.6 | yes |
| Leaves | 8.9 (10.6) | 9.0 (11.5) | 21.8 | yes |
| Scales (a0d59457, two runs) | 7.6 (10.5) | 7.3 (10.6) | 22.7 | yes |
| Crumble to Dust, intact | 9.7 (11.7) | 9.0 (11.9) | 21.4 | yes |
| Dust, Patches: crumbling | 23.3 (29.2) | 23.9 (30.7) | 2.6 | tight |
| Dust, Patches: collapse peak | 28.0 (32.5) | 27.8 (32.4) | 0.9 | tight |
| Dust, Patches: all grains alive | 29.6 (33.7) | 29.8 (33.8) | -0.5 | tight: 6-19 % of frames over 33.3 |
| Dust, Patches: reform | 28.6 (31.2) | 29.3 (32.8) | 0.5 | tight |
| Dust, Top Down: crumbling | 22.4 (28.2) | 22.5 (28.4) | 4.9 | tight |
| Dust, Top Down: collapse peak | 26.5 (31.3) | 26.9 (29.1) | 4.2 | tight |
| Dust, Top Down: all grains alive | 29.6 (33.0) | 29.4 (32.2) | 1.1 | tight: 6-7 % of frames over 33.3 |
| Dust, Top Down: reform | 28.8 (31.7) | 28.7 (31.6) | 1.7 | tight |
| Spheres, Glass | 9.2 (11.5) | 9.0 (11.4) | 21.9 | yes |
| Spheres, Carnival | 9.0 (11.1) | 9.1 (12.1) | 21.2 | yes |
| Box Voxels | 8.7 (11.9) | 8.7 (12.7) | 20.6 | yes |
| Satin Ribbons (a0d59457, two runs) | 9.2 (11.0) | 8.7 (13.5) | 19.8 | yes |
| Long Filaments | 8.8 (10.6) | 9.1 (11.9) | 21.4 | yes |
| Silk | 8.8 (12.0) | 9.3 (12.1) | 21.2 | yes |
| Cables, Hanging | 9.0 (12.3) | 9.2 (12.6) | 20.7 | yes |
| Cables, Tethered | 9.2 (12.2) | 8.9 (11.8) | 21.5 | yes |
| Balloon Cluster | 8.7 (12.3) | 8.9 (11.7) | 21.6 | yes |
| Inflated Suit (a0d59457, two runs) | 12.4 (20.1) | 13.5 (21.9) | 11.4 | yes, but spiky: p90 near twice its p10 |
| Marshmallow | 8.5 (11.0) | 8.8 (12.6) | 20.7 | yes |
| Paper Snippets | 9.2 (11.7) | 8.9 (11.9) | 21.4 | yes |
| Flip Sequins | 9.4 (11.5) | 8.8 (11.7) | 21.6 | yes |

The Dust phases come from the take built into the file (Timeline take on: the cue at 4.0 s, collapse,
reset at 9.5 s, reform). The frame windows are: intact 2.0-3.8 s, crumbling 5.0-7.4 s, collapse peak
6.5-7.4 s, all grains alive 7.6-9.4 s, reform 9.6-12.4 s. The fixture body moves throughout.

### What the looks cost on a hot GPU

At the show's pace the GPU sits idle between frames and clocks down, so a light look reads 7.5 to
9.5 ms even though its work is smaller. To compare looks with each other, use the figures below.
These ran back to back, with all the looks of a batch in one process stepped in lockstep beside the
Box Voxels look as a reference, so every look saw the same GPU clock. Each figure is the median of
three to four runs (two for the looks remeasured at a0d59457), 120 frames each.

| Look / mode | Alone ms | With HMR ms | x Voxels | Passes |
|---|---|---|---|---|
| Long Pom-Pom | 15.7 | 15.7 | 3.48 | 123 |
| Combed Fur | 16.3 | 16.3 | 3.60 | 123 |
| Velvet Pile | 8.7 | 8.7 | 1.92 | 105 |
| Leaves | 6.0 | 6.1 | 1.34 | 121 |
| Scales (a0d59457) | 5.7 | 5.7 | 1.25 | 130 |
| Dust, intact | 6.9 | 6.9 | 1.52 | 134 |
| Dust, collapse peak (Patches / Top Down) | 26.6 / 26.9 | 27.1 / 26.6 | | 134 |
| Dust, all grains alive (Patches / Top Down) | 29.5 / 28.8 | 28.6 / 29.4 | | 134 |
| Spheres, Glass | 7.4 | 7.7 | 1.48 | 140 |
| Spheres, Carnival | 7.1 | 7.3 | 1.42 | 125 |
| Box Voxels (reference) | 4.6 | 4.8 | 1.00 | 108 |
| Satin Ribbons (a0d59457) | 8.4 | 8.5 | 1.85 | 121 |
| Long Filaments | 8.2 | 8.5 | 1.65 | 117 |
| Silk | 6.6 | 6.8 | 1.33 | 119 |
| Cables, Hanging | 6.3 | 6.5 | 1.27 | 134 |
| Cables, Tethered | 5.5 | 5.5 | 1.22 | 123 |
| Balloon Cluster | 5.9 | 5.9 | 1.30 | 118 |
| Inflated Suit (a0d59457) | 13.3 | 14.2 | 2.84 | 140 |
| Marshmallow | 5.2 | 5.2 | 1.15 | 109 |
| Paper Snippets | 7.0 | 7.0 | 1.54 | 137 |
| Flip Sequins | 7.3 | 7.3 | 1.61 | 102 |

These agree with the figures in LOOKS.md to within about 1 ms, with four exceptions that run
higher. Ribbons is 8.4 here against 7.1. Cables Hanging is 6.3 against 5.1, which includes its
cable-to-cable contact. The Dust all-grains-alive hold is 29-30 against 28.3. The Suit at a0d59457
is 13.3 against the 10.9 in its commit message; that commit figure matches its p10. Box Voxels is
the cheapest look at 4.6 ms.

## HMR Studio's numbers

From its `/healthz`, sampled every 5 s throughout (`fps` is the stream rate, `computeFps` is
1000 / inference time, `latencyMs` is the inference time):

| Condition | Stream fps | computeFps | Latency ms | HMR CPU | Machine CPU busy |
|---|---|---|---|---|---|
| Started, no client yet (one sample) | 32.6 | 136 | 7.3 | | |
| One client pulling meshes, machine otherwise ordinary (four windows, 25 min) | 29.9-30.0 (p10 29.0-29.8) | 73-84 (p10 63-81) | 12.0-13.7 (p90 12.4-15.8) | 166-178 % (p90 182-229 %) | 51-71 % |
| Same, while another session's runaway ffmpeg used 3 to 6.5 cores (two windows, 15 min) | 20-22 (p10 18-20) | 47-56 | 18-21 (p90 24-26) | about 104 % | 96-97 % |

The client received 29.9 frames a second (median) and used about 1 % of a core. One sample, taken
before the client connected, read 136 computeFps. With the client pulling meshes, HMR read about 80.
This measurement does not show why (the mesh requests, or a reading taken while HMR was still
warming up). Either way, HMR keeps up with the 30 fps source with room to spare. On the ANE it showed no GPU cost in Loom's numbers (its README states 0 %
Metal use), so Loom's GPU numbers did not change between the full-rate and starved rounds. The risk
for the stack is CPU, not GPU: once the CPU is saturated, HMR is what slows down.

Loom's CPU time to encode a frame was 2 to 6 ms (Silk 5-6 ms; Spheres, Cables, Ribbons and Balloons
3.5-5 ms; the rest 2-4 ms), with or without HMR. That excludes the value graph (see Caveats).

## Method

- **Documents.** Each look was recalled from a snapshot of the show through the real command bus
  (`preset.recall` on `presets_looks`, then the mode bank: `presets_cables:Tethered`,
  `presets_spheres:Carnival`, `presets_crumble:Patches|Top_Down`). The results were written as
  scratch documents; the project file was not touched. The look bench evaluates no expressions, so
  every expression-driven Substeps was fixed at its 30 fps value: guides, leaves, scales, spheres,
  filaments, balloons, snippets and sequins at 4, the strip solvers at 24, suit and marshmallow at
  12. Guides, leaves and scales store 2 as their retained value, which would have undercounted them.
- **Looks.** The bench is a lockstep variant of `gpu-rank.ts`. It feeds the fixture meshes the
  loader's way, uses the offline transport at 30 fps, and takes each frame's GPU extent (first to
  last timestamp). It ran two ways. (1) At the show's pace: each look alone in its own process, one
  frame every 33.3 ms. This is the table above. (2) Back to back: six or seven looks in one process,
  one frame of one document on the GPU at a time, beside the Voxels reference. This is the hot-GPU
  table.
- **Dust.** The dust bench runs the value graph and the Timeline take. It ran both ways: alone at
  the show's pace (the table above), and back to back beside the reference.
- **Alone against with HMR.** HMR Studio and the client stayed loaded. They were paused with
  SIGSTOP for the alone rounds (memory resident, no CPU or ANE work) and resumed (10 s settle) for
  the with-HMR rounds. The rounds alternated: alone, with, alone, with, alone, with, alone. The three
  changed looks had two more pairs of rounds.
- **The shared machine.** Sibling sessions were rendering through `tools/heavy.sh` the whole time.
  Every timing run for the main tables held both heavy-queue slots, taken in turn like any queued
  job, so no queued render shared the GPU with a run. The three changed looks ran in one ordinary
  slot, because holding both slots had begun to starve a long queue of other sessions' jobs. Their
  back-to-back figures are checked against the reference in the same process.
- **Scripts.** The scripts are in this session's scratchpad (`perf/`), which may be cleared:
  `lock.ts` (the look bench), `dust-bench.ts`, `singles.sh`, `run3.sh`, `ab3.sh`/`ab4.sh` (the
  alternation), `excl.sh` (holds every queue slot), `pull.ts` (the mesh client), `sampler.sh` and
  `analyze3.py`.

## Caveats

- **These are GPU times for the network only.** The desktop app adds its UI, the editor's viewers
  and previews, the output window's presentation, and the per-frame value graph and animation
  compile on the main thread. None of that is in these numbers, which is why the verdict keeps
  8 ms back. The look bench measures frame encoding (2-6 ms of CPU); the dust bench's full
  per-frame recompile (13-21 ms) is not the app's values-only per-frame compile, so it is not a
  measure of the app either.
- **The desktop measurement was skipped.** Port 5187 was free and no Electron was running. But
  `pnpm desktop:preview` opens a window on the owner's desktop under the shared profile
  `.cache/electron-dev`, and pairs itself with whichever live Loom helper holds the bridge
  credential. Two helpers were running, one of them another session's. Reading the performance
  panel would also have meant driving the UI on a desktop the owner was using. Worth doing on the
  studio day: open the show in the desktop app, play the Dust take and Combed Fur, and read the
  performance panel.
- **The fixture body, not the live one.** The live Body Mesh In adds a per-frame upload of 18,439
  vertices and its decode on the CPU. Both are small next to these figures, but they were not
  measured here.
- **The GPU clock follows load on this Mac.** At the show's pace a light look reads 1.5 to 1.9 times
  its hot figure, because the GPU clocks down between frames. Heavy looks read close to their hot
  figure. Two kinds of run gave figures that are artefacts and were discarded. Pacing several
  documents in one process at 30 fps often left the GPU in a low clock state and read about 3 times
  too high. In the back-to-back Dust runs, from the later rounds on, the reform phase slowed both the
  Dust document and the reference 3 to 5 times; the Dust look alone at the show's pace did not
  (28.6-29.3 ms). If the reform ever reads near 100 ms in the app, this is the place to look.
- **The machine was busy.** Sibling sessions' renders, a runaway ffmpeg comparison clip from another
  session (3 to 6.5 cores for about 40 minutes, until about 22:10), the owner's desktop (QuickLook,
  Chrome, Steam under CrossOver), two MCP helpers and a headless engine all ran alongside. Only
  queued jobs could be held off. In two of the with-HMR rounds that ffmpeg starved HMR to 20-22 fps.
  The others ran at a full 30 fps, and Loom's figures did not differ between the two kinds. Runs
  where the whole GPU slowed show up as the reference slowing with the look. Medians over three or
  four alternated runs keep them out of the tables.
- **HMR's replay has stretches with nobody in view.** `persons` reads 0 there, and HMR does less
  work. The 124 s take looped several times per round, so every round saw both.
- **Not measured:** the presentation path, the output window, two people, a cold first frame after
  switching looks (LOOKS.md notes 24-36 ms for Voxels), and look-to-look transitions.

## Update 2026-12-03

Dust is no longer the outlier. The lifecycle block scans (T1994b), the mirror's spread draw (T1992b) and
leaving the fine specks out of Dust's floor mirror (T2000b) bring the frame with every grain in the air to
19.6 ms median, 21.3 ms p90 (was 26.5-30 ms), measured alone at the show's 30 fps pace on 1080p.

A look switch no longer drops frames once the show has warmed up (T2005b, T2007b-T2009b): about 5.5 s after
loading, every look's pipelines are built between frames; a switch then costs about 5 ms on the main thread
(was 50-230 ms, and 780-950 ms for Marshmallow and Snippets the first time). The warm-up itself makes about
13 of 161 frames late and holds about 70 MB of extra JS heap.

New looks since: Fog Walker about 5 ms at rest, 10 ms in motion (p90 16-18 ms at show pace), plus about
0.5-1 ms for Soft Depth.
