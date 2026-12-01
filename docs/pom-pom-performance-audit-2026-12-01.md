# Pom-pom mirror: performance audit (2026-12-01)

Status: measured, nothing applied. No project file and no engine file was changed. Every
figure is from the fixture on the owner's M3 Max, Dawn on Metal, headless, 1920 × 1080, the
project's 60 fps step. It is not the browser and not the show machine.

Subjects: `projects/pom-pom-mirror/pom-pom-mirror.loom.json` (fur, as of `370851e0`),
`looks/leaves.loom.json`, `looks/scales.loom.json`, and a copy of `looks/dust.loom.json` taken
at 17:20 (another session was editing it; scales changed on disk during the audit too, the
copy measured is the 17:20 one).

## Do this, in this order

"Keeps the picture" means: against the unchanged network at 1.8 s and 6.2 s, no pixel moves
by more than 2/255 (8-bit sRGB of the Output) and fewer than 0.02 % of pixels move by more
than 1/255. An A/A run of the same network on two devices is identical to the bit (0.00).

| # | Edit (all four files unless said) | Saves, GPU ms a frame | Picture difference (max; share over 1/255) |
|---|---|---|---|
| 1 | `render_stage` → Env Taps (`environmentTaps`) 16 → **1** | fur 0.59 to 0.92; leaves 0.98; scales 0.92 to 0.98; dust 0.66 | fur 0.31 and 0.16; leaves 1.71 and 1.98 (0.011 %); scales 0.48; dust 1.12 |
| 2 | Fur only: `render_stage` → AO Quality (`aoQuality`) `high` → **`low`** | 0.66 to 0.85 (one early run 0.72, one late 1.25) | 1.37 at 1.8 s, 1.00 at 6.2 s; 0.000 % |
| 3 | `light_key` and `light_top` → Shadow Exclude (`shadowExclude`) = **`geometry_wall geometry_floor`** | 0 (−0.20 to +0.13, inside the noise); 4 passes fewer | 0.00, identical |
| | **1 + 2 + 3 together on the fur** (measured as one variant, twice) | **1.90** [1.64, 2.16] and **1.51** [1.18, 1.84] | 1.31 and 1.00; 0.000 % |

Then, engine work, in the order of what it returns (section 8 has the rows):

| # | Engine change | Measured on a prototype | Picture |
|---|---|---|---|
| E1 | Draws into a multisampled target share one device pass | fur 0.72 to 1.31; leaves 0.98; scales 0.85; dust 0.46 at rest, 1.3 on the pile | max 0.06 to 0.12 on a few pixels, else identical |
| E2 | Depth prepass for Lines (each visible sample shaded once) | not prototyped; the coat rasterises 18 layers a covered pixel and its fill is about 4 ms | none expected |
| E3 | Shadow map size as a parameter (1× the output with Softness 2 in place of 2× with 3 and 4) | fur 1.97 [1.70, 2.29] | changes it: 0.7 to 0.85 % of pixels over 4/255 |
| E4 | A geometry can stay out of the occlusion depth sweep | fur 0.85 [0.52, 1.11] | changes it slightly: max 7/255, 0.3 % over 1/255 |

After 1 + 2 + 3 and E1 together, measured as one variant: fur 11.80 → 8.91 ms and
10.62 → 8.45 ms (two runs), leaves 5.90 → 3.15, scales 5.51 → 2.88 (the last two include AO
Low, which moves a few pixels there; see section 7).

What is not on the list because it measured as nothing: holding the static passes (ramp, the
two grids and their layout kernels, Sprinkle) after the first frames, −0.07 ms GPU and −0.11 ms
CPU; a smaller environment ramp (64 × 256), between +0.33 and −0.66 across runs; drawing the
undercoat last, +0.13; Substeps on the guides, ±0.2.

## 1. Method

- `scratchpad/perf/bench.ts`: every variant gets its own backend and device in ONE process.
  Frame f of variant A is stepped, its GPU timing awaited, then frame f of B, and so on; the
  order rotates each frame. The first variant is the unchanged network and most sets end with
  it again. Reported: the median frame GPU extent (vgpu's, `GpuFrameTiming.gpuMs`), and the
  median and quartiles of the difference to the reference **on the same frame**.
- 410 frames from 0 s. Windows: rest 1.30 to 2.30 s (61 frames), turn 5.70 to 6.70 s (61),
  and "quiet": the rounds in which the reference's own frame was within 8 % of its 20th
  percentile. Other sessions used the GPU throughout; a contended round reads 14 to 50 ms.
  The quiet window had 100 to 320 rounds a run.
- Noise floor: the reference against itself, +0.07 [−0.13, +0.26] ms in a calm run, up to
  +0.5 in a busy one. A difference under 0.2 ms is not resolved. The same variant in
  different runs differs by up to 0.5 ms (AO Low: 0.66 to 1.25), so ranges are given.
- The reference itself moved with the machine: 9.57 ms in the first calm hour, 10.6 to 11.8
  later. Differences are paired and hold; absolute numbers are given with their run.
- Spans by pass overlap on this GPU (the Output's span reads 7 ms of a 9.6 ms frame). They
  rank; attribution below is by taking a thing out and measuring the frame.
- Pictures: both variants read back in the same process at frames 108 and 372, compared per
  channel after the sRGB curve, in 1/255 units. Above 0.5 a side-by-side crop is written.
- Engine prototypes without touching the engine: `patch-hooks.ts` rewrites three engine
  modules in memory behind flags, and a variant may edit the compiled plan or hold a pass with
  a pass gate. With no flag the modules run as written.

## 2. The pass lists

`scratchpad/perf/out/plan-<network>.txt` holds every pass with kind, node, target size,
format, samples, instances × vertices or workgroups, and substeps.

| | fur | leaves | scales | dust |
|---|---:|---:|---:|---:|
| Passes in the plan | 52 | 59 | 54 | 70 |
| of which bookkeeping (swap, loop marker: no GPU work) | 14 | 11 | 11 | 14 |
| of which CPU buffer writes (light table) | 2 | 2 | 2 | 2 |
| GPU passes (dispatch + effect + draw) | 36 | 46 | 41 | 54 |
| Device render passes after grouping | 10 | 12 | 11 | 13 |
| Needed only for an output nobody reads | 0 | 0 | 0 | 0 |
| No effect on the picture (wall and floor in two shadow sweeps) | 4 | 4 | 4 | 4 |
| Static, cooked again every frame (ramp, 2 grids, 2 layout kernels, 2 Sprinkle) | 7 | 7 | 7 | 7 |
| Larger or more precise than the picture shows | shadow maps, env taps, AO taps | shadow maps, env taps | same | same |

The 69 passes of the first measurement were the composited floor shadow and its Blur, removed
in `f1006ed7`. The fur's 36 GPU passes are:

| Group | Passes | Target | Note |
|---|---:|---|---|
| Mesh clip, Sprinkle (2), roots, guides (× 2 substeps), hairs | 6 | buffers | hairs: 1,000,000 points, 15,625 workgroups |
| Floor and wall: grid + layout kernel each | 4 | buffers | static |
| Ramp (the environment) | 1 | 1920 × 1080 rgba16float | static |
| Shadow sweeps, 2 lights × (clear + wall + floor + body + coat) | 10 | 3840 × 2160 r32float + depth, 2 layers, 127 MiB | one device pass a light |
| Light table: gather, grid | 2 | buffers | fill, rim and wall light as rows |
| Occlusion: depth sweep (clear + 4 geometries), resolve, blur | 7 | 1920 × 1080 r32float | sweep is one device pass |
| Backdrop + 4 lit draws | 5 | 1920 × 1080 rgba16float, MSAA 4×, 111 MiB | FIVE device passes (E1) |
| Output, filmic | 1 | 1920 × 1080 rgba16float | |

Answers to the brief's checks:

- **Outputs with no consumer:** none. `depthOutput`, Normal, Albedo, Shadow and Light Depth
  are all off in all four files.
- **Non-casting geometry in the shadow maps:** wall and floor are swept into both maps. The
  picture is identical without them and the frame does not get faster (edit 3). Worth doing
  for the pass count only.
- **Shadow maps at 2× the output:** yes, fixed in the engine (`SHADOW_MAP_SCALE = 2`,
  `scene.ts:4734`). A texel is 1.0 × 1.8 mm on the key (extent 1.9 m) where an output pixel is
  about 2.4 mm at the figure. Softness is in texels: 3 and 4 are 49 and 81 unfiltered loads a
  lit fragment for penumbras 7 and 9 texels wide. At 1× with Softness 2 on both the frame is
  1.97 ms shorter; 1× alone 0.52 to 0.66. The picture changes (the strand shadow is a hash
  against the texel), so it is E3 and under "changes the picture".
- **Environment re-filtered every frame:** it is not filtered at all (Env Filter: Taps). The
  ramp is drawn every frame, which costs nothing measurable when held (−0.07 ms). The cost is
  the 16 cone taps and 5 diffuse taps a lit fragment, each a load from the 1080p ramp: the
  environment in total is 1.25 to 1.31 ms (wire removed), and 1 tap in place of 16 returns
  0.6 to 0.9 of it with no visible change, because the map is a smooth vertical ramp (edit 1).
- **Occlusion at full resolution with more taps than the picture shows:** yes on the fur.
  Total 2.10 to 2.16 ms (switch off). High is 24 taps, Low 8; on the fur Low moves no pixel
  by more than 1.37/255 (edit 2). The blur is a 7 × 7 box with two loads a tap: radius 0 in
  its place saves 0.39 to 0.46 ms but moves pixels by up to 4.7/255. The coat's own sweep
  into the occlusion depth is 0.85 ms (E4).
- **MSAA on passes that do not need it:** only the colour target is multisampled; shadow and
  occlusion targets are single-sample. MSAA 4× costs 0.79 to 1.38 ms against None; SSAA costs
  3.60 ms more than MSAA. The lines need MSAA for their coverage mask
  (`strands-hair-design` D9). What MSAA does cost needlessly is E1.
- **Lines swept twice at full count:** Shadow Density 0.5 on `geometry_coat` saves 0.66 to
  1.05 ms. It is not invisible: max 42 to 55/255, 0.33 to 0.48 % of pixels over 4/255 (the
  floor shadow at the feet thins). Under "changes the picture".

## 3. Compute that cooks without need

| Thing | Measured | Verdict |
|---|---|---|
| Ramp, floor and wall grids and layout kernels, Sprinkle's two dispatches (7 passes) | spans sum to about 0.4 ms but overlap; held by pass gates after frame 4: −0.07 [−0.26, +0.07] ms GPU, −0.11 ms CPU, picture identical | cooks without need, costs nothing worth a change. No row |
| `kernel_roots`' N² neighbour search | inside `if (ctx.firstRun == 1u)`; the whole dispatch (7,000 points) spans 0.030 to 0.036 ms a frame | costs nothing after the first frame, confirmed |
| Substeps on stateless kernels | `kernel_hairs` has Substeps 1. Only `kernel_guides` (2) and `kernel_leaves` (2) step, and both hold state | none wasted |
| `kernel_guides` Substeps 2 → 1 | −0.20 [−0.52, +0.07] ms; span 0.068 + 0.059 ms | not a cost |
| `kernel_hairs`, 1,000,000 points every frame | span 0.34 to 0.42 ms | see below |

**Schemas against what is read.** One word is 4 bytes; a vec3f takes 4 words.

| Kernel | Declares | Read downstream | Unread |
|---|---|---|---|
| `kernel_hairs` (13 words × 1,000,000 = 49.6 MiB a half) | position, shadeNormal, tint, width | all four, by `geometry_coat` (position in four sweeps, the rest in the lit draw only) | none |
| `kernel_guides` (18 words × 56,000) | position, velocity, normal, groom, tuft, spacing | `kernel_hairs` reads position, normal, groom, tuft, spacing | velocity is the solver's own state |
| `kernel_roots` (75 words × 7,000) | 24 attributes | the guides' lookup | its `last*`, `prev*` are its own state |

Nothing is carried unread. What is wasted is **writing**: the Point Kernel declares every
attribute as read and written (`points.ts:858`, `:869`–`:870`), so `kernel_hairs` loads 13
words and stores 13 words a point each frame, 99 MiB of traffic, though tint and width (5
words) never change and are a function of the hair's index and the parameters. The engine
does not let a kernel write only some attributes. What a split could return is bounded by the
kernel's whole span, 0.34 to 0.42 ms, and by the difference between dropping lines by
capacity and by Density (section 4): about 0.2 ms for the static 5 of 13 words. Row E5, low.

## 4. The three-way split on the fur

**Solver against guide count** (hairs fixed at 125,000; quiet window, 271 rounds). The frame
difference is confounded: another guide count moves the hairs and so the fill. The kernel
spans are the solver's cost.

| Guides | `kernel_guides` spans, 2 substeps (ms) | `kernel_roots` | Frame against 7,000 |
|---:|---:|---:|---:|
| 1,000 | 0.028 + 0.021 | 0.031 | +0.33 [−0.07, +0.72] |
| 3,500 | 0.042 + 0.036 | 0.036 | +0.33 [−0.07, +0.79] |
| 7,000 | 0.068 + 0.059 | 0.033 | reference, 9.90 |
| 14,000 | 0.110 + 0.100 | 0.042 | +0.20 [−0.07, +0.46] |
| 28,000 (earlier run) | not ranked | | +0.66 [+0.46, +1.05] |

The solver is about 0.13 ms at 7,000 guides and linear, about 0.015 ms a thousand guides.
It is not a bottleneck at any count tried.

**Expansion and drawing against hair count** (guides fixed at 7,000; quiet window, 163
rounds; reference 10.09 ms).

| Hairs drawn | By kernel capacity + Topology rows | By Lines Density |
|---:|---:|---:|
| 125,000 | 10.09 | 10.09 |
| 90,000 | 8.91 (−1.11 [−1.38, −0.92]) | (0.72, earlier run: −1.11) |
| 60,000 | 8.06 (−2.03 [−2.29, −1.77]) | (0.48, earlier run: −2.10) |
| 30,000 | 6.75 (−3.34 [−3.60, −3.08]) | 7.34 (−2.75 [−3.01, −2.49]) at 0.24 |
| 0 | coat out of the Render: 4.13 (−5.96) | Density 0: 5.57 (−4.52) |

- The coat is 5.7 to 6.0 ms of the frame, in all its passes.
- They are not the same cost. Density keeps the kernel and every vertex: at Density 0 the
  coat still costs 1.44 ms (5.57 − 4.13) for 1,000,000 points computed and 8,000,000 vertex
  invocations (2,000,000 in each of four sweeps). Capacity removes both: at 30,000 hairs it is
  0.59 ms cheaper than Density 0.24.
- So of the coat's 6 ms, about 1.4 ms is the kernel and vertices and about 4.5 ms is fill,
  linear in the count: 0.036 ms a thousand hairs.

**Shadows** (first calm run, reference 9.44 to 9.63 ms; 380 rounds).

| Shadows | Frame | Against both |
|---|---:|---:|
| Key and top | 9.63 | reference |
| Key only | 8.45 | −1.25 [−1.51, −0.98] |
| Top only (later run) | | −1.05 [−1.64, +1.38] |
| Off | 7.27 | −2.42 [−2.69, −2.23] |
| The coat casts nothing, both lights on (later, busier run) | | −1.44 [−1.77, −0.52] |

Each casting light is 1.1 to 1.25 ms, and the coat's own sweeps are about 60 % of it. Drawing
only the first half of the coat's instances into the sweeps saves exactly what Shadow Density
0.5 saves (0.66 and 0.66 ms), so the sweeps are bound by fill and not by vertices.

## 5. Fill

Taking one thing out of the Render (quiet window, 104 rounds, a busy run; reference 10.88):

| Out | Frame against the reference |
|---|---:|
| Wall | −1.77 [−2.16, −1.11] |
| Floor | −1.57 [−1.97, −0.66] |
| Body | −0.72 [−1.05, +0.33] |
| Coat | −5.96 [−6.23, −5.64] (hair run) |
| Tone map | −0.33 [−0.79, +1.05] |
| Antialias None | −0.92 (calm run) to −1.38 |
| Antialias SSAA | +3.60 [+2.88, +6.03] |

The stage with nobody on it is about 3.3 ms; the figure is the rest.

**Overdraw of the coat** (`v/overdraw.ts`: every line drawn additively at 1/128 over a black
body, depth-tested against the body only; a second variant draws the coat opaque white for
its coverage; read back as floats):

| | 1.8 s | 6.2 s |
|---|---:|---:|
| Frame covered by the coat | 8.0 % (166,580 px) | 7.2 % (149,445 px) |
| Line layers rasterised in front of the body | 3,023,907 pixel-layers, 1.46 × the frame | 2,610,791, 1.26 × |
| Layers on a covered pixel: mean, median, p95, max | 18.2, 18.0, 35.8, 56 | 17.5, 17.1, 35.1, 53 |

The coat covers a twelfth of the frame and rasterises one and a half frames of fragments.
The lines write a sample mask, which keeps the depth test but loses hidden-surface removal
(`strands-hair-design` 11.1, M2), and the strands are in random order, so a large share of
those 18 layers is shaded with 130 shadow loads and (today) 21 environment loads each. Drawing
front to back in the Scenes list (body, coat, floor, wall) saves 0.33 [−0.07, +0.66] ms and
flips a few pixels at the feet by up to 89/255 where strands lie in the floor plane; not
recommended. The real lever is a depth prepass (E2).

## 6. CPU

| | fur | leaves | scales | dust |
|---|---:|---:|---:|---:|
| Mock device, whole frame JS (value graph, frame compile, push, encode), p50 of 300 | 0.37 ms | 0.44 | 0.38 | 1.53 |
| of which the frame compile (values lane) | 0.01 | 0.01 | 0.01 | 0.73 |
| Uniform blocks pushed a frame | 0 | 0 | 0 | 2.7 (56 keys: Render 42, grains 14) |
| On Dawn: before the frame / `render()` with encode and submit | 0.05 / 1.2 to 1.5 | 0.05 / 1.6 | 0.05 / 1.3 to 1.8 | 1.0 / 1.9 to 2.1 |

- No full compile fell back on any of the four; one command encoder a frame; no bind group
  or pipeline is created per frame.
- Everything in `render()` is O(passes): about 25 µs a pass on Dawn. E1 takes 0.12 to
  0.2 ms off by opening one render pass where there were five. Nothing here is worth a
  change at 30 fps: 1.5 ms of 33.
- Dust's 0.73 ms frame compile comes from the expression-driven parameters on five nodes
  (`progress`, `width`, `thickness`, `fling`, `reset`); it re-pushes 42 Render keys a frame.
  Fine for one body; it is per network, not per body.

## 7. Whole frames

Median GPU extent, ms. "Rest" and "peak" are the windows of section 1; for dust the collapse
is 5.5 to 7.5 s and the pile 9.3 to 11.7 s (cue at 4.4 s, as saved). Before and after were
measured side by side in one run each. "After" is edits 1 to 3; for leaves, scales and dust
AO stays High (column A) or goes Low (column B, which moves pixels there: max 5.5 to 11.7/255,
0.2 to 0.3 % over 1/255, under 0.012 % over 4/255).

| Look | Before, rest | Before, peak | After A (keeps the picture) | After B (AO Low) | After B + E1 |
|---|---:|---:|---:|---:|---:|
| Fur (run 1) | 11.53 | 12.19 (turn) | as B: Low keeps it on the fur | 9.63 / 10.22 | 8.78 / 9.18 |
| Fur (run 2) | 10.68 | 10.81 | as B | 9.04 / 9.37 | 8.32 / 8.72 |
| Leaves | 5.90 (quiet) | 5.96 (turn) | 4.85 | 4.00 / 4.06 | 3.15 |
| Scales | 5.51 (quiet) | 5.64 (turn, p25: the window was contended) | 4.59 | 3.60 | 2.88 |
| Dust, rest | 9.63 to 9.70 | | 8.91 | 8.19 | 7.86 |
| Dust, collapse | | 24.97 [23.00, 30.87] | not resolved (contended run) | not resolved | not resolved |
| Dust, pile | | 25.30 [24.31, 27.26] | 29.49 against 32.96 in the contended run: −3.47 [−4.78, −1.90] | −4.19 | −4.72 |

The fur is no heavier in the turn than at rest: +0.1 to +0.7 ms, inside the run's spread. Dust
is the heavy look: 25 ms a frame from the collapse on, 2.6 times its rest. Of that, drawing
the grains and the dust is 18.4 ms (out of the Render: 5.24 ms left), their shadows 5.6 ms,
all shadows 7.7 ms, occlusion 3.9 ms; the grains kernel spans 0.75 ms. It passes 30 fps here
for one body with 8 ms to spare and nothing else running.

**Two bodies: an estimate, not a measurement** (the figure branch was not duplicated; a
second figure at the same place would hide the first). One figure's own cost is the frame
minus the empty stage (about 3.3 ms).

| Look | One body | Second body adds | Two bodies, estimate |
|---|---:|---:|---:|
| Fur | 10.6 to 11.8 | 6.0 (coat) + 0.7 (body) | 17 to 18.5; after the list about 15.5 |
| Leaves, scales | 5.5 to 5.9 | about 2.5 | about 8.5 |
| Dust at the collapse | 25 | 18 to 20 | 43 to 45: over the 33 ms budget on this machine |

## 8. Engine-level waste, with proposed rows

Next free ids when this was written: T1916b, B310. Numbers are for the lead to give.

**E1. A multisampled target gets one device render pass per draw.**
`renderPassRuns` refuses to group draws into a multisampled target
(`src/runtime/backend/plan.ts:1518`, the comment above it records why: 0 to 8 pixels of
230,400 one unit off on sentinel-bot, cause not established). And the compiler places a
pair's swap right after its last consumer (`src/compiler/compile.ts:2670`, `:2718`), which
puts a swap between every two lit draws, so they would not group even without the rule. Each
of the five passes loads and stores 111 MiB of samples. Prototype (rule off, swaps moved
behind the last lit draw): fur −0.72, −1.11, −1.31, −0.72 ms in four runs; leaves −0.98
[−1.11, −0.85]; scales −0.85; picture max 0.06 to 0.12/255 on isolated pixels, 0.00 on dust.
> **T—: LIT DRAWS INTO A MULTISAMPLED TARGET IN ONE DEVICE PASS.** A Render with MSAA opens
> one device pass per geometry (`plan.ts:1518`), and buffer-pair swaps stand between the lit
> draws (`compile.ts:2670`). Measured 2026-12-01 on `projects/pom-pom-mirror` (audit doc):
> 0.7 to 1.3 ms of a 10 ms frame, four draws. Do: (1) find the cause of the 1-unit difference
> T1604b saw, or make exact pass timing not change pixels another way; (2) place swaps after
> the node's last draw into a target. Gate: the four pom-pom networks byte-identical or the
> difference explained; frame time as measured here.

**E2. Lines shade every rasterised layer.** 18 layers a covered pixel (section 5). The design
already names the fix (`strands-hair-design` D18, and SPEC `T1632b` "no depth prepass").
> **T—: DEPTH PREPASS FOR LINES (D18 of `strands-hair-design`, now measured).** The pom-pom
> coat rasterises 17 to 18 line layers a covered pixel (3.0 M pixel-layers for 0.17 M covered
> pixels) and its fill is about 4.5 ms of a 10 ms frame. Lines draw depth-only with the mask,
> then lit with depth-equal. Needs a depth compare on `DrawPassDescriptor`. Measure first on
> the audit's bench: target is the coat's lit fill down by more than the second vertex pass
> costs (0.35 ms).

**E3. Shadow map size is a constant.** `SHADOW_MAP_SCALE = 2` (`scene.ts:4734`, used at
`:3493`, `:3533`); Softness is a radius in texels with (2r + 1)² unfiltered loads
(`scene-render.wgsl.ts:1605`). The only way to a wide penumbra is many taps of a fine map.
> **T—: SHADOW MAP SIZE PER RENDER (OR PER LIGHT), AND SOFTNESS IN WORLD UNITS.** At 2× the
> output a directional map over a 3.8 m volume has 1 mm texels under a 2.4 mm pixel; Softness
> 3 and 4 are 49 and 81 loads a fragment. 1× with Softness 2: −1.97 ms of 11 on the pom-pom
> fur, picture changed in the strand shadow (0.7 to 0.85 % of pixels over 4/255). Add a Shadow
> Resolution parameter (0.5×, 1×, 2×) and state Softness so a look survives the change.

**E4. Every geometry is in the occlusion depth sweep.** No per-geometry switch
(`scene.ts:3788`–`3800`, `emitDepthSweep` over all). The coat's sweep is 0.85 ms and moves the
picture by at most 7/255 when left out (0.3 % of pixels over 1/255).
> **T—: A GEOMETRY CAN STAY OUT OF AMBIENT OCCLUSION.** A Lines coat in the occlusion depth
> costs a full sweep (0.85 ms, pom-pom audit) for a noisy field the coat's own Occlusion map
> already replaces. A Geometry parameter (In Occlusion, default on).

**E5. A kernel writes every attribute it declares.** `points.ts:858`, `:869`–`:870`.
Worth about 0.2 ms on a 1,000,000-point kernel. File only with the next pointset work.
> **T—: A KERNEL'S WRITES FROM ITS SOURCE.** `reads` and `writes` are both every declared
> attribute; a stateless kernel stores attributes that never change (pom-pom `kernel_hairs`:
> 5 of 13 words). Derive `writes` from assignments, or let a static kernel feed attributes
> that are computed once.

**E6. The occlusion blur is a 49-tap box with two loads a tap** (`scene-ao.wgsl.ts:198`,
`AO_BLUR_RADIUS = 3` at `scene.ts:90`). 0.39 to 0.46 ms. A separable depth-guided blur is 14
taps; it will not be pixel-identical. Low priority, no row proposed.

## 9. Changes the picture (not on the list; the owner's call)

Crops are side by side, reference left, under `scratchpad/perf/out/`.

| Edit | Saves | Difference at 1.8 s / 6.2 s | Crop |
|---|---:|---|---|
| `geometry_coat` Shadow Density 1 → 0.5 | 0.66 to 1.05 | max 42 / 55; 0.33 / 0.48 % over 4/255 | `proj2b/f108-shadow-density-0.5-crop.png` |
| Shadow Softness key 3 → 2, top 4 → 2 | 0.85 [0.59, 1.11] | max 42 / 45; 0.63 / 0.81 % over 4 | `proj2a/f108-soft-2-2-crop.png` |
| Shadow Softness 1 and 1 | 1.70 [1.31, 2.03] | max 67 / 71; 1.3 / 1.5 % over 4 | `proj2a/f108-soft-1-1-crop.png` |
| Leaves, scales, dust: AO Quality Low | 0.79 | max 5.5 to 11.7; 0.2 to 0.3 % over 1; under 0.012 % over 4 | `leaves-stage/f108-ao-low-crop.png` |
| Leaves, scales: AO Quality Medium | 0.39 [0.26, 0.52] | max 4.5 to 7.7; 0.06 to 0.12 % over 1; none over 4 | `leaves-ao/f108-ao-medium-crop.png` |
| Scenes order body, coat, floor, wall | 0.33 [−0.07, 0.66] | a few pixels at the feet, up to 89 | `proj2a/f108-front-to-back-crop.png` |

## 10. What the browser adds, and what must be off in a show

Read from the code, not run. The bench renders the plan's passes and nothing else.

| In the app | Cost in kind | Off by | Evidence |
|---|---|---|---|
| One blit per presentation surface per frame, at the canvas' CSS size × device pixel ratio (a perform window: 1:1) | a full-surface pass each | close viewer tabs and perform windows not in use; a hidden viewer tab still blits | `vgpu-backend.ts:2636`–`2649`, `:671`–`692` |
| Node previews on the graph: each kept tile is a compile sink, so a node only a tile shows renders every frame at full size; plus a frame of its own with a clear and a blit per tile | passes of otherwise pruned nodes, an extra submit | close the graph pane; there is no global switch (per node: `d`) | `use-node-previews.ts:949`–`1012`, `vgpu-backend.ts:3587`–`3772` |
| A viewer pinned to a node keeps it and its upstream alive; the pin is remembered per project | passes | point every viewer at the Output | `side-panes.tsx:1093`–`1104` |
| The Performance pane on screen turns on exact pass timing: one device pass per draw everywhere | every merged run split | hide the Performance tab | `performance-panel.tsx:216`–`244`, `vgpu-backend.ts:1799` |
| GPU timer: on whenever the device has timestamp-query, in the bench too | a query resolve a frame | cannot be turned off | `vgpu-backend.ts:2363`–`2381` |
| CPU spans: the app always listens | two clock reads a pass | cannot | `app.tsx:869`–`875` |
| Timeline pane repaints each display frame while playing | main thread | close the pane | `timeline-pane.tsx:196`–`207` |
| Pacing: rAF with a gate at the project rate | at 60 the look runs twice the gate's work | set the project to 30 fps for the show | `frame-pacing.ts:25`–`39` |

To measure in the real app, on the show machine, per look, with only a perform window open
and then with the editor as the operator will have it: `frameGpuMs` and `passCount` from
`get_runtime_metrics` (the pass count must equal this document's: 52, 59, 54, 70, or less
after edit 3); the presented frame interval over ten minutes as the brief's gate asks; and
the same with the graph pane open, to price the previews.

## 11. Not measured

- The browser, the show machine, live input and the inference that shares the GPU.
- Two bodies (estimated in section 7).
- E2, the depth prepass: no prototype is possible without a depth-equal state.
- Dust's collapse after the list: the run was contended (frames of 40 to 60 ms from other
  sessions); only the pile resolved. The attribution run at 25 ms was calm.
- Dust and scales as they are now on disk: both were being edited during the audit.
- A split of static from dynamic attributes in `kernel_hairs` (bounded at 0.2 ms, section 3).
- At 30 fps the guides step with twice the time step; the audit ran at the project's 60.

## Appendix: scripts

All in `/private/tmp/claude-501/-Users-flo-work-code-shaderloom/f8c785e5-9d4f-48a1-a7b2-cc578adb6258/scratchpad/perf/`
(call it `$P`); the session scratchpad is cleared by a reboot, so copy what is to be kept.

| Script | Use |
|---|---|
| `bench.ts` | `FRAMES=410 tools/heavy.sh node --import ./src/tooling/alias-hooks.ts --import $P/patch-hooks.ts $P/bench.ts <file.loom.json> $P/v/<set>.ts <out-dir>`; env `WINDOWS=rest:78-138,turn:342-402`, `SHOTS=108,372`, `RANK=1` (spans), `EXACT=1`, `ONLY=a,b`, `DUMP=name` (raw float frames) |
| `patch-hooks.ts` | the `--import` above: engine flags `mergeMsaa`, `shadowScale`, `aoBlur` for a variant's `engine: {…}` |
| `v/*.ts` | variant sets: `stage` (the list, any of the four files), `aa` (noise floor), `proj1`, `proj2a`, `proj2b`, `split-guides`, `split-hairs`, `shadows`, `fill`, `static`, `engine1`, `overdraw`, `dust`, `ao`, `knock` |
| `plan-dump.ts` | `node --import ./src/tooling/alias-hooks.ts $P/plan-dump.ts <file.loom.json> [--raw <pass index>]` |
| `overdraw.mjs` | `node $P/overdraw.mjs <out-dir of v/overdraw.ts run with DUMP=count,cover> <frame>` |
| `cpu-mock.ts` | `COUNT_PUSH=1 node --import ./src/tooling/alias-hooks.ts $P/cpu-mock.ts <file.loom.json>` (the repo's `scratchpad/frame-bench/bench.ts`) |
| `graph.py`, `defs.ts` | a network's nodes and wires; a node type's parameters |
| `queue2.sh` | the run order of the final measurements; logs in `out/*.log` |
