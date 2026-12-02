# Pom-pom mirror: the looks on hold, formulated for building

Written 2026-12-01 as a design. Nothing in it is built. It turns the looks that [LOOKS.md](LOOKS.md) only
names into specifications a building agent can start from, and puts the few choices that are the owner's
in one list at the end ([section 13](#13-owner-decisions)). Every look here is held to [TARGET.md](TARGET.md)
and joins `pom-pom-mirror-show.loom.json` as a branch that is structurally off when not shown.

Sources: the briefs ([handoff/LOOM-POM-POM.md](handoff/LOOM-POM-POM.md),
[LOOM-MATERIALS-ADDENDUM.md](handoff/materials-addendum/LOOM-MATERIALS-ADDENDUM.md),
[WEBGPU-RESEARCH.md](handoff/materials-addendum/WEBGPU-RESEARCH.md)), the reference sheets
(`handoff/materials-addendum/references/*.jpg`, `handoff/references/method-studios-stills.jpg`), the owner's
words of 2026-12-01 in LOOKS.md, the show file as saved at 22:47 that day (read, not edited), and SPEC rows
T1585b, T1889b, T1890b, T1893b, T1906b, T1913b, T1915b, T1920b, T1922b.

Figures marked **est.** are arithmetic from the measured figures named beside them. None of them was measured.

| § | Look | Owner's or brief's words | Shares a solver with |
|---|---|---|---|
| 2 | Long Filaments | brief: "Long Filaments / Satin Ribbons" | the fur's guide kernel |
| 3 | Satin Ribbons | brief | Silk, Cables (cloth strip solver) |
| 4 | Silk | owner: "some silk that even gets pulled out with fast motion" | Ribbons, Cables |
| 5 | Cables | LOOKS.md: "Long Filaments, Satin Ribbons, cables" | Ribbons, Silk |
| 6 | Spheres | owner: "the character being made up of different sized and colored spheres with interesting motion" | Balloons, Voxels (anchored pieces) |
| 7 | Box Voxels | owner: "one with box voxel things" | Spheres (lag and shed) |
| 8 | Balloon Cluster | brief | Spheres (anchored pieces) |
| 9 | Inflated Suit | brief | Marshmallow (soft shell) |
| 10 | Marshmallow | brief | Inflated Suit |

One correction to the working assumption that all three of Balloons, Suit and Marshmallow need a soft-body
solver: the brief's own build path for the Balloon Cluster is "stable attachments and damped shape frames, with
bounded local squash" (rigid lobes that squash), not a pressure shell. Balloons therefore share the Spheres'
solver plus a per-axis squash, and only the Suit and the Marshmallow need the shell.

---

## 0. What every new look shares

### 0.1 The body it reads

Every look reads `source_body.body`, which is `kernel_body_fixture` or `kernel_body_live` (picked by
`presets_source`). Per vertex it carries `position`, `normal` (posed), `rest`, `restNormal`, `canon` (the
vertex's place in the GROOM FRAME: the fixture's rest pose in metres, whichever body is wired) and
`landmark` (slots 0 to 13 hold posed joint centres: shoulder L, R; hip L, R; neck; crown; elbow L, R;
wrist L, R; knee L, R; ankle L, R; zero after). Triangles ride the edge, so a Sprinkle and a Surface
downstream see the mesh.

- **Roots and anchors** come from a `pointSprinkle` on the body (stable by triangle area, `prim` = three
  vertex slots and the triangle, `primuv` = weights, `seed`, `id`).
- **The attach kernel** is the pattern of `kernel_roots` (copy it, trim what the look does not use): read
  the three vertices through `prim`, take `position`, `normal`, and the comb carried from the reference
  triangle into the posed one; compute masks from `here = Σ w·canon` (never from Sprinkle's own position,
  which stays at the old reference after a Capture Reference: T1923b); keep `last`, `prevNormal`,
  `prevGroom`, `rootVel`, `jolt` for carry and friction.
- **Every limb as a collider.** The fur collides each strand with its own part and the torso only, because
  a strand kernel has one `lookup` (T1906b). The new attach kernels also copy the 14 landmarks into a
  `landmark` attribute of their own first 14 slots (`if (ctx.index < 14u) { q.landmark = lookupAt(ctx.index).landmark; }`),
  so a solver reading the attach kernel through `lookup` has every capsule: torso (shoulder midpoint to hip
  midpoint, r 0.15), head (neck to crown, r 0.10), upper arms (r 0.055), forearms (elbow to wrist plus 35 %,
  r 0.047), thighs (r 0.085), shins (r 0.058), plus a sphere at each hand and foot. The radii are the ones
  `kernel_roots` already uses. T1906b stays the general fix.

### 0.2 Time, resets and the live body

- Substeps as the fur has them: `clamp(ceil(delta * 120 - 0.01), 1, 12)`; Iterations only where a
  constraint solver relaxes (§3, §9). Keep Substeps × Iterations at 32 or less (dispatch cost, §0.5).
- **Switched in** (a preset recall turns the branch on): the kernel starts on its first run. Every kernel
  seeds its state from the current pose on `ctx.firstRun` (rest shape at the posed body, zero velocity),
  as `kernel_guides` does. Nothing may assume it was running before.
- **Discontinuity:** Body Mesh In raises `generation` on a new track, a lost-and-found person, a
  reconnect, a topology change and every reference capture. Each new solver takes a `generation` param
  bound to `op('body_live').chan.generation` and stores the last seen value; on a change it reseeds as on
  a first run (zero velocity, rest shape, silk and cables reeled in). The jolt guard (`snap` in the fur)
  stays as the second line for spikes the source does not flag. Body channels do not resolve in
  `pnpm render` yet (T1927b); on the fixture the param keeps its retained value, which is correct.
- **Lost** (`tracked` 0): the source holds the last pose. Every look keeps simulating against the held
  body and settles under gravity; idle motion (gust, sway) keeps going, so the figure does not freeze dead.
  No look collapses on a short dropout.
- **Shape randomness** comes from a frame-independent hash of the id (`pcg`, `hash1` as in the existing
  kernels), never `pointRand`, which re-rolls every frame (the Silk Medusa jitter).

### 0.3 Joining the show file

For each look, in this order:

1. Nodes named `kind_role` (`sprinkle_spheres`, `kernel_sphereanchors`, `geometry_spheres`, ...). A
   solver shared by several looks is a component instanced once per look (`cloth_ribbons`, `cloth_silk`)
   if presets can reach its exposed parameters; otherwise a copied kernel per look, as the leaves and
   scales do today. Either way each look has its own state, so a recall never inherits another look's.
2. Its geometry nodes appended to `render_stage.scenes`.
3. Each of its geometry nodes as a `geometry_x.@on` target of `presets_looks`, **false in every existing
   preset** and true in its own (a preset that does not name it leaves it as it was, so an old preset
   recalled after the new one would draw both). Its own preset sets the look's values and recalls a
   colourway in `presets_colour`.
4. A cue in `cuelist_looks`; a group in `panel_operator` (at most six controls, each a slider whose
   channel the kernels read by expression, as the Fur group does); its counts in `presets_density`
   (Full / Lite) as the quality control.
5. `compile_project` per preset: the look's passes appear in its own preset and in no other, and the
   other presets' pass counts are unchanged. Save, reopen, compare again.
6. Renders: `pnpm render` cannot recall a preset and `--set` does not reach `@on`. Render a look from a
   scratch copy saved with its preset recalled (`recall_preset`, `serialize_project` into the scratchpad),
   through `tools/heavy.sh`. Only frames you would defend go to `renders/pom-pom-mirror/<look>/`.

### 0.4 Acceptance, common to every look

The fixture loop (`tools/blender/pom-pom-mirror/build.py`, 30 fps, 16 s): still 0 to 2.0 s; overhead
sweep of the left arm 2.0 to 5.6 s; wind-up 5.6 to 6.0 s; quick half-turn 6.0 to 6.33 s; hard stop and
hold, back to camera, to 7.83 s; turn back to 9.5 s; cross-arm hold 10.3 to 11.3 s; crouch on the left
leg with the right foot lifted 12.3 to 13.3 s; up and still to 16 s.

| Check | How |
|---|---|
| Stills | `--at 1.5,4.0,7.0,10.8,12.8` (rest, sweep, after the stop, crossed arms, crouch) beside the reference frame the look names |
| Motion | clips, never stills alone: `--clip 2.5 --from 5.6` (turn and stop), `--clip 3.6 --from 2.0` (sweep), `--clip 3.5 --from 11.3` (crouch), `--clip 1.4 --from 14.6` and `--clip 2 --from 0` (the two still beats) for trembling |
| Numbers | `read_points` on the headless document at the named times: no point inside a capsule by more than 5 mm, none below the floor, stretch and penetration as each look states, displacement between frames in the still beats under 0.5 mm (no tremble). A hold longer than 2 s needs a held take on Body Mesh In |
| Switching | recall every preset in turn, then this one twice quickly, reload, and change `generation`: the look starts at the current pose, nothing flings, no previous look keeps drawing |
| Frame time | the paired method of `docs/pom-pom-performance-audit-2026-12-01.md` (each variant beside the unchanged network on the same frame), at 1920 × 1080, labelled as fixture results |

A defect the builder can name is a reason not to publish a render, not a caveat to attach (owner, 2026-12-01).

### 0.5 Budget

The gate is 30 presented frames a second for the whole stack, with HMR Studio on the same machine. The
default look (fur) is the heaviest preset at about 16 ms frame GPU extent headless on the M3 Max (STAGE.md:
16.3 ms; since then Spots cast one map, T1915b slice 1). **Rule: no new look costs more than the default;
target 12 ms or less**, so the worst preset stays the one already accepted.

What the estimates below rest on (measured, cited):

- the stage and the bare body: leaves (about 9,600 pieces, 768,000 triangles) and scales (about 2,270
  pieces) each measure about 6 ms for the whole frame, so stage plus body is **at most about 5 ms est.**
- a Point Kernel dispatch: about 0.019 ms at a few hundred points (the submission floor), 0.076 to 0.24 ms
  at 100,000 points of four attributes (`docs/point-kernel-substeps-assessment-2026-10-05.md`)
- Lines: 125,000 lines of 8 points at 1080p with MSAA cost 3.15 ms lit and 0.98 ms per casting light (T1889b)
- a first-run neighbour search over 14,000² pairs (the leaves) runs once and then costs nothing (audit:
  `kernel_roots`' 7,000² search is 0.03 ms a frame after the first)

---

## 1. Solvers: what exists, what each look adds

| Solver | Method | Looks | Today |
|---|---|---|---|
| Guide chain | follow-the-leader with Müller 2012's velocity correction, carry of the skin's turn (TressFX), friction against the skin, floor | Long Filaments | Exists: `kernel_guides`, 8 stations. Filaments copy it with 40 stations and every-limb colliders |
| Cloth strip | XPBD in small steps (Macklin 2019), Jacobi with averaged corrections; stretch along and across, shear on the diagonals, bend over two cells, long-range tethers to the root (Kim et al. 2012), capsules, floor with friction, pay-out of rest length | Satin Ribbons, Silk, Cables | To build in the network. The Rope node (T1585b) exists with anchors (first, second, last) and a chain solve, but no colliders or floor, and its latest slice is parked off main; the stock home later is R5 |
| Anchored piece | per piece a spring-damper about a seat on the skin (natural frequency, damping ratio), carry share, contact with its rest neighbours, capsules, floor; optional release and return | Spheres, Balloon Cluster, Box Voxels (lag, shed) | To build. The leaves' hinge kernel is the nearest relative (neighbour search on first runs, carry, coupling) |
| Soft shell | XPBD on a closed shell mesh bound to the body: attachment to a posed target with stiffness by depth, edge stretch, bending, outward pressure, shape matching on vertex neighbourhoods, capsules inflated by the shell's thickness, floor | Inflated Suit, Marshmallow | To build. Needs a shell mesh asset and a one-ring per vertex (first-run search until row R3) |

Each of the last three gets a design note before its first build (owner's standard: TD and Notch first,
`docs/rope-solver-design-2026-10-05.md` has the shape; stage J of
`docs/hair-stack-td-notch-houdini-2026-12-01.md` already surveyed cloth, pressure and soft volume:
nothing in TD POPs, Notch's Cloth Deformer with Volumetric Pressure, Houdini Vellum's Cloth, Pressure and
Shape Match constraints). Each stays a kernel in the network until it has been measured, as T1890b decided
for the fur.

---

## 2. Long Filaments

**Reference:** fur-and-cloth sheet, 00:22.8 "Long strand trails"; method-studios-stills "Long filaments and
motion". Brief: "Fibers or strips retain length, trail through a stop."

### Visual target

| | |
|---|---|
| Shape | Round strands, few and thick: about 1,200 strands of 40 points |
| Scale | 0.5 to 1.1 m long, longest from the upper back, shoulders and outer arms, so the longest reach the floor and pool there; 0.3 to 0.5 m on the legs; none on palms and face. Radius 3 to 5 mm (6 to 10 mm across: 2.5 to 4 px at 1080p in the stage camera) |
| Density | The figure reads under the strands at rest (dark body between them), the silhouette is the strands; individual strands separate at the fringe |
| Colour, material | Pale cyan, white, teal and lilac lots per colourway; glossy plastic: a sharp tube highlight that runs along each strand, a coloured secondary glint, light through the fringe under the rim |
| Light | Key: highlight bands that travel as strands swing. Rim (`light_rim`): a bright edge on each strand of the fringe, not a glow. Strands cast on the body and the floor; the mirror plane reflects the pool round the feet |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Hang straight under gravity, lie on the body (no strand through a limb), the longest pool on the floor round the feet without trembling |
| Fast arm (sweep) | The arm's strands trail behind the hand in an arc and catch up after it; no visible stretch (length within 1 %) |
| Turn and hard stop | The curtain fans out in the turn, carries on past the stop, wraps round the body, overshoots once and hangs again within 1.5 to 2.5 s |
| Crouch | Strands fold onto the floor and slide outward; no sinking; on rising they lift off root first |
| Lost / reset | Settle on the held pose; on `generation`, hang at the new pose in one frame |

### Construction

`sprinkle_filaments` (Count 1,200, own Seed) ← body → `kernel_filamentroots` (attach, length mask,
landmarks, lookup ← body) → `kernel_filaments` (lookup ← roots; capacity 48,000; no `in`) →
`topology_filaments` (Strips, Columns 40, Rows 1,200) → `geometry_filaments` (Lines, Size map `width`,
Shade Normal map, Subdivisions 3, Shadow Subdivisions 1, Min Pixel Width 1) with `material_filaments`
(Material · Hair, Lobes Full, Roughness about 0.18, Specular 1.0, Backlit 0.5, Self Shadow 0.3: strands are
apart, so little root shade). `geometry_body` stays on in a dark colour by the preset.

**Solver:** a copy of `kernel_guides` with STATIONS 40 and three changes: (1) a groom that hangs (Lift
about 0.1, Droop about 1.5, Hold Reach 0.05 so only the root is held); (2) the two capsules per strand
replaced by a loop over every limb from the landmarks (§0.1); (3) a floor friction high enough that a
pooled strand stays put (0.7). Its O(stations) walk per point is 1,200 × 40 × 40 = 1.9 million steps a
substep, trivial.

**Option, after review:** beads that slide down the strands ("hair or cables with beads transported on the
same curves", addendum): `kernel_beads` reads `kernel_filaments` by lookup, each bead a parameter along its
strand that gravity drives along the local tangent; drawn as sphere mesh instances.

**Engine:** none blocks it. A flat filament that twists is T1889b slice 7 (Lines, Facing: Oriented, D19),
already open.

**Budget est.:** kernels under 0.5 ms (48,000 points, 4 substeps); Lines 1,200 × 39 × 3 = 140,000 pieces
against the fur's 2.6 million, fill a few layers deep where the fur's is 18; with three casting lights about
2 to 3 ms; **whole frame 7 to 8 ms est.**

**Show file:** preset `Long_Filaments` (`geometry_filaments.@on` true, `geometry_body` dark), colourway
Dusk or a new cool one; panel group **Strands**: Length, Stiffness, Damping, Thickness.

**Acceptance:** stills against 00:22.8 and "Long filaments and motion": silhouette widened by strands,
strands separable at the fringe, a pool at the feet. Clips: no strand longer than its rest length by 1 %
at the stop (read_points), settle time 1.5 to 2.5 s after 6.33 s, none inside a forearm during the cross
(10.3 to 11.3 s), none under the floor in the crouch.

---

## 3. Satin Ribbons, and the cloth strip solver

**Reference:** brief, "Long Filaments / Satin Ribbons": "for a broad ribbon that visibly twists, add oriented
edges or a narrow triangulated strip with bend and shear constraints"; "show changing highlights when they
twist". Sheet 02:14.7 (metallic drape) for how a satin face catches the key.

### Visual target

| | |
|---|---|
| Shape | Flat ribbons, each a narrow strip of 3 points across and 40 down |
| Scale | 2.5 to 4 cm wide, 0.4 to 0.9 m long; about 360 ribbons from shoulders, upper back, upper arms and hips |
| Density | A layered fringe, not a coat: the painted body shows between ribbons |
| Colour, material | One rich hue per colourway with two accent hues; satin: a bright band across the ribbon where the weave meets the key, dark when the ribbon turns edge-on |
| Light | The highlight changes along each ribbon as it twists (bright, dark, bright down its length); ribbons cast real silhouettes (thin edge-on, wide face-on) on the body and the floor |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Hang and lie in folds on the body; faces turned at different angles, so highlights vary along each ribbon |
| Fast arm | Trail and twist behind the hand; the highlight runs along a ribbon as it twists |
| Turn and stop | Flare out like a skirt, wrap round past the stop, flutter (air on the face), settle in 1.5 to 3 s |
| Crouch | Fold onto the floor without sinking |
| Lost / reset | As §0.2 |

### Construction

`sprinkle_ribbons` (Count 360) ← body → `kernel_ribbonroots` (attach, landmarks; for each root also its
width axis `side = cross(normal, groom)`) → the cloth strip solver (lookup ← roots; capacity 360 × 3 × 40 =
43,200) → `topology_ribbons` (Grid, Columns 3, Rows 40, Sheets 360) → `geometry_ribbons` (Surface; its
normals are central differences over the grid, so a twist changes the light with no extra pass) with
`material_ribbons`.

Why a triangulated strip and not oriented Lines: the strip twists by itself, from its own in-plane
stiffness, needs no orientation state in the solver, and Surface with Sheets (T1587b) draws it today. Lines
with Facing: Oriented (T1889b slice 7) needs the solver to carry a frame (a Cosserat rod: Kugelstadt and
Schömer 2016) and is the better route only past a few thousand thin ribbons.

**The cloth strip solver** (one kernel, used by §3, §4, §5; a component if presets reach its parameters):

- State per point: `position`, `velocity`, `rest` (its place in the strip: column, row). Strip `k` of
  `W × S` points; row 0 is pinned to the root line: root position plus `side × (column − (W−1)/2) × spacing`.
- Run 0 of each substep integrates: gravity, damping `exp(−d·dt)`, air drag that grows with speed and acts
  mostly on the face (the normal component of the relative air speed, so a ribbon flutters and silk
  floats), a share of the skin's turn and travel carried at once (as the fur's `carry`, jolt guard `snap`).
- Runs 1 and on relax, each point gathering from the constraints it is in and moving by their average times
  about 1.5 (Jacobi with over-relaxation): stretch along and across (stiff), shear on both diagonals, bend
  over two cells along (soft) and across (stiffer for ribbons, soft for silk), a tether to the root
  (distance at most the rest length along the strip: kills the visible stretch in a few runs), every limb
  capsule plus a margin, the floor with friction. Velocity is the position change over the step.
- Starting values: Substeps 8 at 30 fps (240 Hz), Iterations 2 (16 dispatches); compliance near zero
  along and across.
- Pay-out (§4, §5): a per-strip length `out` kept on the root (the roots kernel is stateful); rows past
  `out` have rest length 0 and sit at the root line; raising `out` frees the next row, lowering it pulls
  rows back in.

**Material:** first version Material · WGSL on the PBR model, roughness about 0.25, colour from the tint;
it gives an isotropic highlight that already moves with the twist. The satin band across the weave is row
R1 (a fibre lobe along the grid's row direction).

**Engine:** none blocks it; R1 for the satin highlight.

**Budget est.:** solver 43,200 points × 16 dispatches at 0.03 to 0.1 ms each = 0.5 to 1.6 ms; 360 × 2 × 39 × 2 =
56,000 triangles; **whole frame 6.5 to 7.5 ms est.**

**Show file:** preset `Satin_Ribbons`; body painted (`geometry_body` in a satin colour by the preset, or the
dust's painted body at progress 0 if it reads better); panel group **Ribbons**: Length, Width, Weight,
Flutter.

**Acceptance:** a clip of the sweep where at least one ribbon visibly runs bright-dark-bright as it twists;
length kept within 2 % at the stop; no ribbon through the torso at the cross; flutter that dies out (no
endless shiver: displacement under 0.5 mm a frame by the end of the still beat at 14.6 to 16 s).

---

## 4. Silk

**Owner (2026-12-01):** "one with some silk that even gets pulled out with fast motion". LOOKS.md: "The
pulling out with fast motion is the point of the look." What "pulled out" means is decision 3; this section
specifies the recommended reading: silk is drawn out of the body by speed and reeled back in by stillness.

**Reference:** the cloth drape at 02:14.7 for folds and specular; for the motion, Loïe Fuller's Serpentine
Dance (1890s, and the early films of it and its imitators) and the rhythmic-gymnastics ribbon: cloth that
keeps travelling after the body, billows and floats down slowly.

### Visual target

| | |
|---|---|
| Shape | A few wide panels, not a coat: 8 panels of 10 points across and up to 80 down |
| Scale | 30 cm wide; 0.35 m long at rest (reeled in), up to 2.4 m when pulled out; attached along lines on the upper back over the shoulder blades (2), the outer upper arms (2), the outer forearms (2) and the back of the hips (2) |
| Colour, material | One saturated colour per panel pair from the colourway; silk: a soft sheen that shifts hue toward the light at grazing angles, light through the cloth where the rim is behind it, smooth (not crumpled) folds |
| Light | Folds that travel down a panel catch the key one after another; the panel shades the body under it; thin cloth glows at its edges against the rim |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Short panels lie and hang on the body in soft folds |
| Fast arm | Above about 1 m/s at the attachment line, silk pays out of the line, about 1.5 m of cloth for each m/s above it per second, and streams behind the arm; it floats (low mass, high drag on the face) and falls slowly when the arm stops |
| Turn and stop | The back panels pay out in the turn and sweep round in a spiral; after the stop they float down over 2 to 3 s and pool on the floor |
| Crouch | Pooled silk stays on the floor; the hips' panels fold over the thighs |
| Stillness | After about 1.5 s with little motion, panels reel back in at about 0.4 m/s to their rest length; reeling pulls folds out of the pool toward the body, it does not shrink the cloth |
| Lost / reset | Held pose: reel in slowly. `generation`: reseed at rest length |

### Construction

`kernel_silkroots`: 8 panel lines written in the groom frame (two end points each, on the fixture's rest
skin); on its first run each of the line's 10 points is bound to the nearest body triangle by `canon`
(a search of 80 points over 36,874 triangles, once; row R4 replaces it), then attached every frame as
`kernel_roots` does; it keeps each panel's `out` and the root speed it is driven by. → the cloth strip
solver (W 10, S 80, capacity 6,400; bend across soft, drag on the face high, mass low) →
`topology_silk` (Grid, Columns 10, Rows 80, Sheets 8) → `geometry_silk` (Surface) → `material_silk`
(Material · WGSL, PBR model, roughness 0.3, a sheen approximated with a Fresnel term on the albedo until R1).

**Engine:** none blocks it. R1 (sheen, fibre lobe, thin transmission) is what makes it read as silk rather
than as painted plastic. Self-contact (silk folding through itself on the floor) is left out until a clip
shows it fails (R5, a later slice).

**Budget est.:** 6,400 points × 24 dispatches sits at the submission floor, about 0.5 ms; about 12,000
triangles; **whole frame about 6 ms est.**

**Show file:** preset `Silk` (body painted); panel group **Silk**: Pull-out (speed threshold), Pull rate,
Reel-in, Max length, Weight. The same group's Pull-out could later drive Cables (§5).

**Acceptance:** a clip of the sweep and the turn where the silk visibly comes out of the line as the body
speeds up and goes back in when it is still; read_points: cloth length within 3 % of `out` at all times
(it pays out, it does not stretch); no panel through the torso at the cross; pooled silk with no tremble.

---

## 5. Cables

**Reference:** fur-and-cloth sheet, 02:24.0 "Tensioned fiber trails": many coloured threads run from the
dancer's body to points off-frame and stay taut while it moves. Which cable look is wanted is decision 4;
this section specifies the recommended one (tethered threads); the alternative is at the end.

### Visual target

| | |
|---|---|
| Shape | About 80 threads, each from a root on the torso or arms to a fixed anchor on the set |
| Scale | Radius 1.5 to 2.5 mm (yarn); 1.5 to 4 m long, 64 points each |
| Anchors | On the floor along an arc behind and to camera right (radius about 2.5 m) and on the cove up to 1.5 m high, so the threads fan across the frame as in the reference |
| Colour, material | Multicoloured yarn (red, pink, blue, yellow lots by colourway); matte-satin fibre (Hair model, roughness 0.4) |
| Light | Thin bright lines where the key rakes them, fine shadows on the floor |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Threads run from the body to the anchors with a little slack (8 %), sagging in catenaries, the lowest touching the floor |
| Moving away from the anchors | Threads go taut and straight; past a tension threshold the thread pays out from the body (the body is never yanked, nothing snaps) |
| Moving toward them | Slack threads fall to the floor and lie there |
| Turn and stop | Threads wrap round the body in the turn (they collide with every limb), unwrap after the stop |
| Stillness | Reel in to 8 % slack over a few seconds |
| Lost / reset | As §0.2; `generation`: rest length from the new distance |

### Construction

`sprinkle_cables` (Count 80) ← body → `kernel_cableroots` (attach, landmarks, the anchor per thread as a
stage-space point from a hash of its id) → the cloth strip solver with W 1 and both ends pinned (tethers
from both pins) → `topology_cables` (Strips, Columns 64, Rows 80) → `geometry_cables` (Lines, Thin Lines:
Coverage) → `material_cables` (Material · Hair). The pay-out is §4's, driven by the thread's stretch instead
of the root's speed.

**Both modes, an operator toggle (owner, 2026-12-01, after the decisions: "maybe there should be a toggle:
cables just hanging down, a little longer or shorter, touching the ground or not, or attached somewhere ...
I think heavy hanging could definitely look good").** HANGING is the default mode:

| | Hanging (default) | Tethered |
|---|---|---|
| What | About 40 heavy cables hanging from roots on shoulders, upper arms, chest and back, free at the lower end | The threads above, both ends pinned (body and set) |
| Scale | Radius 8 to 12 mm; length a panel slider from 0.4 m (swinging clear of the floor) to 2.2 m (the lower part lying and dragging on the floor) | As above |
| Motion | Heavy and slow: stiff bend, high mass, low drag on the cable, strong friction on the floor; a fast arm swings them out in a slow arc, a turn wraps them round the body and they swing back, a hard stop lets them keep swinging and knock against the legs; resting ends pool on the floor and slide | As above |
| Material | Rubber or braided cable, gloss 0.3 to 0.5, optional beads or plugs on the ends | Yarn |

Same cloth strip solver for both (W 1): one pin in Hanging, two in Tethered. The mode changes the solver's
constraints and the geometry's thickness and material, so it is two bank-switched branches (`presets_cables`:
Hanging, Tethered) under the one Cables look, never a uniform: the branch not shown costs no pass. Length is a
plain slider (it changes rest length, not structure); "touching the ground or not" follows from it.

**Engine:** none.

**Budget est.:** 5,120 points, trivial solver; about 5,000 segments of Lines; **whole frame about 6 ms est.**

**Show file:** preset `Cables` (body painted, the reference's figure wears a pattern); panel group shares
**Silk**'s Pull rate and Reel-in, plus Slack.

**Acceptance:** stills against 02:24.0 (threads fan across the frame from the body); a clip of the turn:
threads wrap and unwrap, never pass through a limb; no thread longer than its current rest length by 2 %.

---

## 6. Spheres

**Owner (2026-12-01):** "a variant with the character being made up of different sized and colored spheres
with interesting motion". The character IS the spheres: the body is not seen.

### Visual target

| | |
|---|---|
| Shape | Spheres in two layers: an outer layer of about 2,000 that is the figure, and an inner layer of about 1,500 smaller, darker ones sunk into the skin that fills every gap (the fur's undercoat, in spheres) |
| Scale | Radius 1.5 to 6 cm, log-uniform, larger on torso, back and thighs, small on hands, feet and face so gestures and the floor contact stay readable (the fur's masks) |
| Density | At rest no body shows (target: 95 % of the figure's projected area at rest is spheres); overlap at most a quarter of the smaller radius |
| Colour, material | Five palette colours from the colourway, dealt in patches over the body (the fur's colour lots), a few metallic accents (one in ten); glossy dielectric, roughness 0.2 to 0.35 by sphere |
| Light | A crisp highlight of the key on every sphere, a rim crescent from the blade, spheres shading their neighbours and casting on the floor; the mirror plane doubles the figure |

### Motion: three proposals

"Interesting motion" is not defined; these are three concrete behaviours. Decision 1 picks one.

| | M1 Jostle (recommended) | M2 Throw and return | M3 Pulse wave |
|---|---|---|---|
| What it is | Each sphere is held to its seat on the skin by a damped spring and pushes against its neighbours. A fast move throws spheres out, they bump and jostle, and settle back with a bounce | Spheres hold on until the skin under them speeds up past a threshold; then they let go, fly, bounce on the floor and roll, and after a delay (or when the body is still) fly home to their seats | Spheres stay on the body, but motion at a joint starts a wave that runs over the body: spheres swell, lift off and change colour as it passes, then shrink back |
| Rest | Packed, a little sag, still | As M1 | A slow breathing swell |
| Fast arm | The arm's spheres lag and swing out, collide and rattle, reseat with an overshoot in 0.4 to 0.8 s; big ones lag more | The arm sheds a spray of spheres that bounce away across the floor | A bright swelling wave runs from the shoulder down the arm and over the chest |
| Turn and stop | The silhouette swells about 10 to 15 % as outer spheres fling out, contracts past rest, rattles twice, settles | The turn throws a ring of spheres outward; the stop leaves the figure partly bare (inner layer) until they return | Waves from both shoulders meet across the back |
| Crouch | Spheres between thigh and calf squash together, push out; those at the floor rest on it | Spheres that touch the floor roll away | Little |
| References | Method Studios, Light It Up director's cut 00:09 to 00:11 (balloon cluster, "subtle asynchronous motion") and 01:30 (granular coat with larger glossy bubbles), both in the addendum | Sony Bravia "Balls" (2005): coloured balls bouncing and rolling with real restitution; the return is the Crumble look's reform | ART+COM, Kinetic Sculpture, BMW Museum (2008): spheres moving as waves through a field |
| Why or why not | Carries the show's main interaction (the delayed swing a visitor finds with one turn) in a new material; the figure always reads; the same solver makes the Balloon Cluster | Spectacular and easy to discover, but the figure loses its outline exactly when it moves, and it needs a release, flight and homing state machine | Reads at rest and is cheap, but the motion is the body's own shape changing, not inertia, so a hard stop shows nothing |

**Recommendation: M1.** M2 is worth keeping as a Perform cue built on M1's state later (a "throw"
button), as the Crumble cue is on the dust.

### Motion target (M1)

| Situation | What must happen |
|---|---|
| Rest | Packed, slight sag under gravity, no rattle (no contact pushing at rest: the packing is done in the rest pose, §Construction) |
| Fast arm | Lag and swing out, jostle, reseat with one or two overshoots in 0.4 to 0.8 s |
| Turn and stop | Fling out, contract past rest, settle within about 1 s; large spheres slower (3 Hz), small faster (6 Hz) |
| Crouch | Neighbours squash together and push out, none through the floor (centre height at least its radius) |
| Lost / reset | As §0.2 |

### Construction

`sprinkle_spheres` (about 12,000 candidates) ← body → `kernel_sphereanchors` (attach; radius from the
region mask and a hash; **packing on the first runs in the groom frame**: a candidate is kept unless a
larger or equal candidate of a higher priority overlaps it by more than a quarter of the smaller radius,
two rounds, then the inner layer from the rejected candidates at 0.6 of their radius; the leaves' `alive`
and `stage` pattern; landmarks) → `kernel_spheres` (lookup ← anchors; per sphere: seat = skin point + normal ×
r × (1 − sink), sink 0.35 outer and 0.8 inner; spring-damper with natural frequency f = 3 to 6 Hz by
size and damping ratio 0.25 to 0.35; carry share 0.5 of the skin's turn and travel; the six nearest seats in
the rest pose found once, and pushed apart to non-overlap in one Jacobi run after the integration, with
restitution 0.3; every limb capsule; floor at y = r) → `geometry_spheres` (Instances, Shape Mesh ←
`mesh_sphere`, an icosphere of 320 triangles made by a Blender script beside `attachments.py`; Size map
`size`; Tint map; Instance Attributes for roughness and metallic) with `material_spheres` (Material · WGSL,
PBR model, `struct Instance`). `geometry_body` off.

**Engine:** none blocks it. The largest spheres span about 50 px; if the 320-triangle silhouette shows
facets there, split by Group into a finer mesh for radius above 4 cm (several meshes per Geometry is
§T1913b (2)). An analytic sphere impostor is a row only if the mesh measures over budget (§11, not filed).

**Budget est.:** 3,500 × 320 = 1.1 million triangles, close to the leaves' 768,000 (whole frame about 6 ms);
**whole frame 6 to 7 ms est.**

**Show file:** preset `Spheres` (colourway Dusk); panel group **Spheres**: Size, Spring (frequency), Bounce
(damping ratio), Spread.

**Acceptance:** stills: no bare body at rest, front and back; visible size variation with small spheres at
hands and feet. Clips: the turn and stop shows fling, overshoot and settle under 1.2 s; read_points: no
sphere centre below its radius, overlap after settle under a quarter radius; no rattle at rest.

---

## 7. Box Voxels

**Owner (2026-12-01):** "one with box voxel things". No further brief. Three directions; decision 2 picks one.

| | V1 Snapped voxels (recommended) | V2 Body-frame bricks | V3 Pin screen |
|---|---|---|---|
| What it is | The body's surface quantised into a world-aligned grid of cubes: a cube wherever the skin passes through a cell. As the body moves, cubes switch on and off: a 3D pixel figure | Cubes on a grid in each body part's own frame, so a forearm is a rigid stack of bricks that turns with it; bricks rattle on their seats and fall away on a fast move | A field of box columns standing on the floor (or out of the cove), each pushed to the body's depth: the figure is imprinted in the field, not covered |
| Reads as | Digital, crisp, quantised; the motion is the switching | Toy-like, solid; motion is inertia | A shape display; a mirror in the literal sense |
| References | the film Pixels (2015): characters built of voxel cubes; Minecraft's world grid | LEGO; Method's reflective plates at 01:56 and large fragments at 02:26 (addendum) | MIT Tangible Media Group, inFORM (2013); Daniel Rozin's mechanical mirrors (Wooden Mirror, 1999; his PomPom Mirror, 2015, is this project's closest relative) |
| Why or why not | Distinct from every other look, cheap, no engine work, and lag and decay give it motion | Close to Scales and Leaves (pieces on hinges); joints show gaps between parts' grids | A different paradigm: not a covered character, and the body's depth must come from a second render; strong, but it is a different show |

**Recommendation: V1** with lag and decay; V3 noted as a later scene mode.

### Visual target (V1)

| | |
|---|---|
| Shape | Cubes on a world grid, origin on the floor so the bottom layer sits on it |
| Scale | Cell 3.5 cm by default (operator range 2 to 8 cm); about 3,000 to 4,000 visible cubes; each cube 94 % of the cell, so the grid shows as dark seams |
| Colour, material | Flat colours in body-region lots (the paint of the groom frame); satin plastic, roughness 0.45, a slight bevel (a bevelled cube mesh rather than the built-in Box, for the highlight on edges) |
| Light | Each face takes a distinct shade from the key (top, side, front read as three values), crisp cube shadows on the body and the floor; staircase silhouettes |

### Motion target (V1)

| Situation | What must happen |
|---|---|
| Rest | Static, crisp; no flicker at a cell border (hysteresis of 15 % of a cell) |
| Fast arm | The arm's samples lag behind on a critically damped spring (about 18 rad/s), so its cubes trail in a staircase; a cell the body has left shrinks away over 0.2 s, a new one grows in 0.06 s |
| Turn and stop | The figure re-voxelises as it turns; on the stop the trailing cubes catch up and the last ones shrink away |
| Crouch | Cubes stack on the floor plane, none below it |
| Lost / reset | Held: static. `generation`: snap with no trail |
| Option (shed) | Above a speed threshold a share of cubes leave as rigid boxes that tumble, bounce on the floor and lie there, then fade or fly home (M2's state machine) |

### Construction

`sprinkle_voxels` (about 24,000 samples, so every cell the skin crosses holds several) ← body →
`kernel_voxelanchors` (attach, region lot) → `kernel_voxels` (capacity 48,000: two instances per sample,
even = its current cell, odd = the cell it left, shrinking; lagged position, cell by `floor(p / s + 0.5)`
with hysteresis, size and timers) → `geometry_voxels` (Instances, Shape Mesh ← `mesh_voxel`, bevelled cube;
Size and Tint maps) with `material_voxels` (Material · PBR or WGSL). `geometry_body` off.

Several samples share a cell and draw the same cube. Same place, size and shading would z-fight if their
colours differ: either colour by the cell (a hash of its world coordinate: colours sparkle as the body
moves through cells) or give each sample a stable rank and make its cube larger by rank × 0.2 mm, so the
highest rank in a cell wins deterministically and the colour is that sample's body lot. Recommended: the
rank (colours stay with the body).

**Engine:** none. Per-axis instance scale (R2) would allow bricks instead of cubes.

**Budget est.:** 48,000 instances × 12 to 44 triangles (bevelled), duplicates rejected by the depth test;
**whole frame 5.5 to 6.5 ms est.**

**Show file:** preset `Voxels` (colourway Chalk or Brass); panel group **Voxels**: Cell, Lag, Decay, Shed.

**Acceptance:** stills: a readable figure at 3.5 cm cells, hands distinguishable from forearms; a clip at
rest with no cube toggling (count of changed cells between frames at 1 to 2 s is zero); a sweep clip with a
visible trailing staircase that clears within 0.3 s after the arm stops.

---

## 8. Balloon Cluster

**Reference:** leaves-and-soft-bodies sheet, 00:11.2 "Blue balloon cluster"; brief: "Prepack varied, rounded
lobes in rest space. Transport them on stable attachments and damped shape frames, with bounded local
squash/recovery on bends or proximity. Add local contact only where silhouettes show obvious
intersections." Must show: "tension and size variation. Each lobe has smooth softbox highlights, some color
transmitted through thin edges, and subtle asynchronous motion."

### Visual target

| | |
|---|---|
| Shape | Teardrop lobes (and a share of rounder ones), knot toward the skin, long axis outward and down along the comb; an inner layer of small round lobes so no body shows |
| Scale | 8 to 15 cm long, width 0.55 to 0.65 of the length; about 700 outer lobes, 600 inner |
| Colour, material | Four blues as in the reference (navy, royal, sky, pale) by colourway; rubber: roughness 0.2 to 0.3, broad soft highlights, colour glowing through the thin edges |
| Light | Each lobe a smooth gradient with one soft highlight; lobes shadow each other; edges lit from behind by the rim show transmitted colour |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Packed under tension (lobes press each other: visible flattening where they touch), each bobbing slowly on its own (0.3 to 0.6 Hz, a few mm) |
| Fast arm | Lobes swing on their knots, bump, squash up to 20 % against neighbours and rebound with an overshoot |
| Turn and stop | Swing out, collide, squash, rebound, settling out of step with each other (each its own frequency by size, 1.5 to 3 Hz, damping ratio 0.15 to 0.25) |
| Crouch | Lobes at hips and knees compress against each other; none through the floor |
| Lost / reset | As §0.2 |

### Construction

As Spheres (§6), with: lobes as Shape Mesh instances (`mesh_balloona` teardrop, `mesh_balloonb` round, by
a Blender script; one Geometry per outline with a Group predicate, as the leaves do); the anchor packing
by the lobe's footprint; per lobe a swing about its knot (two angles and their rates, the leaves' hinge in
2D) instead of a free centre; contact gives a squash amount and axis (the direction to the most
penetrating neighbour), volume kept (scale 1 − s along it, 1 + s/2 across). Material · WGSL: PBR model,
roughness 0.25; thin-edge transmission approximated by a tinted Fresnel term until R1.

**Engine: R2 (per-axis instance scale) is needed for the squash**, the one visible difference from Spheres.
Until it lands, the cluster can be built and reviewed with rigid lobes. R1 for the transmission through
edges. Several outline meshes per Geometry is §T1913b (2).

**Budget est.:** 1,300 lobes × 512 triangles = 670,000 triangles; **whole frame 6 to 7 ms est.**

**Show file:** preset `Balloons` (colourway Brass: warm cyc behind blue lobes); panel group **Balloons**:
Size, Squash, Sway, Bounce.

**Acceptance:** stills against 00:11.2: clustered tension (flattened contacts), size variation, soft
highlights; a turn clip with asynchronous settling (neighbouring lobes visibly out of phase) and squash
that recovers; no bare body at rest.

---

## 9. Inflated Suit, and the soft shell solver

**Reference:** leaves-and-soft-bodies sheet, 00:28.0 "Inflated gold silhouette" and 02:32.6 "Patterned
inflated-looking shell". Brief: "a continuous, watertight low-resolution shell, bound to the fitted pose.
Drive it with compliant constraints and a target volume or controlled outward pressure, plus body/floor
contact ... recompute normals. Start with a visible closed suit before adding seams." Must show: "The full
silhouette looks pressurized. Elbows and knees crease while the bulk holds, then rebound. Stable environment
reflections should follow deformation as one skin." SideFX's breakdown: a cloth shell with a pressure force.

### Visual target

| | |
|---|---|
| Shape | One closed skin over the whole body: detail smoothed away (fingers fused into mittens, face a smooth dome, armpits and crotch filled), the body's proportions kept |
| Scale | 4 to 8 cm thicker than the body (most on torso and thighs, least on hands and head) |
| Colour, material | Gold: metallic, base about (1.0, 0.78, 0.34), roughness 0.2, with a fine hammered bump (cells about 1.5 cm) as in 00:28; variant: pastel patches on a glossy dielectric as in 02:32 (paint by groom-frame position) |
| Light | The studio environment's softboxes and the blade reflected as long bands that slide over the skin as it moves; the preset raises `render_stage.environmentIntensity` (it is kept at 0.035 for the fur, which this look does not draw) |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Taut and smooth, a slight sag of the bulk |
| Fast arm | The sleeve's bulk lags and wobbles (2 to 4 Hz) and recovers in about 0.3 s |
| Elbow or knee bend | The inside of the joint creases into one to three folds while the outside stays round; on straightening the folds pop out within 0.2 to 0.3 s |
| Turn and stop | The torso's bulk wobbles once or twice and holds |
| Crouch | Knees and hips crease, the belly bulges, the skin flattens on the floor without sinking |
| Lost / reset | As §0.2 |

### Construction

- **The shell asset:** `mesh_suit` (Mesh File In) ← `public/media/pom-pom-mirror/suit-shell.glb`, made by a
  Blender script beside `set.py` and `attachments.py` from the fixture's rest body: voxel remesh at about
  1.5 cm (fuses fingers and fills folds), offset outward by region, smoothed, about 8,000 to 10,000
  vertices, closed and consistently wound, in the groom frame (the fixture's rest pose). Because it is
  written in the groom frame it binds to the live body through `canon` as every look does.
- **`kernel_suit`** (`in` ← `mesh_suit`, so its triangles ride through to the Surface; lookup ← body):
  - first runs: bind every shell vertex to the nearest body triangle by `canon` (prim, primuv, offset
    along the normal and in the triangle's plane; 10,000 × 36,874 tests once, about twice the leaves'
    one-time search; row R4 replaces it), and find each vertex's neighbours in fan order among the shell's
    own triangles (row R3 replaces that). Mesh File In writes `position` every frame, so the simulated
    place is kept in its own attribute (`sim`) and copied to `position`.
  - every frame: target = posed bind point + posed normal × offset; run 0 integrates (gravity, damping,
    outward pressure along the area-weighted normal); runs 1 and on relax (Jacobi, as §3): attachment to
    the target with a stiffness that falls with the offset (thin places held, thick bulk free to lag),
    edge lengths of the shell (stretch, near-inextensible), bending over the one-ring, every limb capsule
    inflated by the local thickness (keeps an arm's shell out of the torso's), the floor with friction.
    Substeps 6, Iterations 3.
  - last: normals from the one-ring, written to `normal` for the Surface.
- `geometry_suit` (Surface over the mesh claim) with `material_suit` (Material · WGSL: PBR model, metallic 1
  for gold, the hammered bump in the shape's own frame on `s.normal`). `geometry_body` off.

Pressure: a constant outward pressure against near-inextensible edges is the membrane model (it inflates
until the skin's tension balances it); it does not keep a part's volume when squeezed. If clips show a
squeezed limb losing bulk, add a volume per body part, which needs a sum over the part's triangles
(either a part-sorted triangle range in the asset or a reduction pass: no row until a clip asks for it).

**Alternative (decision 5):** one closed tube per body part (13 grid sheets with Wrap U and pinched ends),
overlapping at the joints like a balloon animal. No asset, normals free from the grid, constraints indexed
by row and column; but the joints show as creases between separate balloons, not as one skin, and the brief
asks for one skin.

**Engine:** none blocks a first version. R3 (one-ring and recomputed normals) and R4 (nearest on a mesh)
remove its two first-run searches; R5 is the stock node later.

**Budget est.:** 10,000 points × 18 dispatches at about 0.03 ms = 0.5 ms; 20,000 triangles; **whole frame
5.5 to 6.5 ms est.** The first-run search will hitch the frame the look is switched in (est. 0.1 to 0.4 s);
measure it, and if it shows, spread it over the first frames with a `stage` attribute.

**Show file:** preset `Inflated_Suit` (colourway Chalk, environment intensity raised by the preset);
panel group **Soft**: Inflation, Stiffness, Rebound (damping), Sag.

**Acceptance:** stills against 00:28.0 at rest and in the crouch; clips: elbow crease in the sweep that
pops out on straightening, the bulk wobble after the stop, reflections sliding as one skin (no swimming
texture: the bump is in the shape's own frame); read_points: no shell vertex inside a capsule, none under
the floor; no tremble at rest.

---

## 10. Marshmallow

**Reference:** leaves-and-soft-bodies sheet, 00:42.1 "Squishy pastel figure". Brief: "a coarse pose-driven
cage with soft shape matching or a tetrahedral simulation, then bind a smooth art-directed surface to it.
Keep core anchors firm and the outer volume compliant. Use matte microtexture and broad scattering or
wrapped lighting. Squash travels through connected soft mass and rebounds at a slower tempo. It should look
soft and dry under the same rig."

### Visual target

| | |
|---|---|
| Shape | Thick, rounded, chunky limbs: the shell 8 to 14 cm over the body, fingers and toes gone, a pillowy torso |
| Colour, material | Pastel bands round each limb and the torso (pink, butter, cream, sky, lilac), 10 to 20 cm wide, painted by position along the body part in the groom frame; matte, dry, a fine fuzz (a 2 mm normal noise), no sharp highlight |
| Light | Broad soft gradients, light wrapping past the terminator, a soft contact shadow where limbs press together and on the floor |

### Motion target

| Situation | What must happen |
|---|---|
| Rest | Soft sag; thighs pressed together flatten against each other |
| Fast arm | The outer mass lags noticeably and returns slowly (0.6 to 1 s), with at most one small overshoot |
| Turn and stop | The mass carries on past the stop and sags, the squash travels from the side that stopped through the torso, slow return |
| Crouch | Thigh and calf squash together, the bottom flattens on the floor and spreads; slow recovery on rising |
| Lost / reset | As §0.2 |

### Construction

The suit's branch with a second preset and a second shell asset (`mesh_marshmallow`, thicker and rounder,
from the same Blender script with other offsets). The solver adds **shape matching over vertex
neighbourhoods** (lattice shape matching, Rivers and James 2007): on odd runs each vertex fits the rotation
of its two-ring cluster (polar decomposition of the 3×3 moment matrix) and stores it; on even runs each
vertex moves toward the average of the goal positions its own and its neighbours' clusters give it. With a
low attachment stiffness except near the body (the core anchors) and a high damping, a squash spreads
through the mass and rebounds slowly. Material · WGSL with the paint, roughness 0.85, wrap approximated
until R1.

A surface shell stands in for the volume. A tetrahedral cage (Holtsetio's softbodies, in WEBGPU-RESEARCH.md)
is the brief's other route; it needs a tet mesh asset and per-vertex tet lists and is not proposed until the
shell has been reviewed against 00:42.1.

**Engine:** as §9; R1 for the wrap and the dry sheen.

**Budget est.:** as §9 plus the shape-matching runs (Iterations 4): **whole frame about 6 to 7 ms est.**

**Show file:** preset `Marshmallow` (colourway Orchid); the **Soft** group's controls.

**Acceptance:** stills against 00:42.1 (bands, chunky silhouette, matte); clips against the suit's: the
same stop must read slower and softer (settle time at least twice the suit's, measured on one vertex of
the forearm with read_points), with the crouch's floor contact spreading and recovering.

---

## 11. Engine gaps, as row text

Take the next free T number when filing (T1928b was the next free on 2026-12-01 at 23:00). None of these
blocks a first version of any look; each is what the look needs to reach the reference. Each gets a design
note with the TouchDesigner and Notch comparison before it is built, and its own worktree.

**R1. Surface lobes for cloth, rubber and soft matter** (Satin Ribbons, Silk, Balloons, Marshmallow; also
Velvet Pile's grazing sheen):

```
T1928b|.|**SHEEN, A FIBRE LOBE ALONG A TANGENT, WRAP AND THIN TRANSMISSION ON SURFACES AND MESH INSTANCES (from `projects/pom-pom-mirror/NEXT-LOOKS.md`: satin ribbons, silk, balloon cluster, marshmallow; Velvet Pile's sheen in LOOKS.md).** found 2026-12-01: Material · PBR has base colour, metallic and roughness only; Material · WGSL's SurfaceOut has albedo, roughness, metallic, normal and emissive, no specular tint, sheen or anisotropy (§T1913b (9)); a material cannot read a light (§T1913b (1)), so light through a thin sheet is emissive from a typed-in direction and ignores shadows; the Hair model's fibre lobe, Wrap and Backlit exist on Lines only, where the tangent is the line's. wanted, as terms of the stock lighting loop so every light, its shadow and the mirror plane see them: (1) Sheen, a grazing retro-reflective lobe with colour and roughness (cloth, velvet); (2) a fibre lobe along a tangent on a Surface or a mesh instance: a grid's row direction, a mapped `tangent`, or the mesh's own, so satin and silk take the Hair model's highlight across their weave; (3) Wrap on the diffuse (soft matter); (4) thin Transmission: light through a sheet from its far side, tinted by the base colour and attenuated by that light's shadow; each as Material · PBR parameters and SurfaceOut fields. design note first: TD and Notch materials, glTF KHR_materials_sheen, KHR_materials_anisotropy, KHR_materials_diffuse_transmission, OpenPBR, Three.js MeshPhysicalMaterial.|T1913b,T1889b,T1893b,T1920b
```

**R2. Per-axis instance scale** (Balloon squash; bricks for Voxels; leaves narrowed by region):

```
T1929b|.|**MESH INSTANCES SCALE PER AXIS (split out of §T1913b (3); D7 of `docs/mesh-instancing-design-2026-10-05.md`).** found: an instance is T · R(orient) · S(Size × size) with one scale, so a balloon lobe cannot squash, a voxel cannot be a brick and a leaf cannot be narrowed by region (`projects/pom-pom-mirror/NEXT-LOOKS.md` §8). wanted: a vec3f per-instance scale through the Size map in Map mode, multiplying per axis in the instance's own frame after Orient; the same transform in every shadow sweep, the mirror plane, the AO and Depth sweeps and the Normal output; normals by the inverse transpose; a non-uniform scale on a Shape Mesh with its own normals tested on Dawn. first consumer: Balloon Cluster's squash.|T1913b,T1581b,T1920b
```

**R3. A mesh's one-ring for kernels, and normals for a mesh a kernel deforms** (Suit, Marshmallow):

```
T1930b|.|**A MESH'S ONE-RING FOR KERNELS, AND NORMALS FOR A MESH A KERNEL DEFORMS (found designing the soft shells of `projects/pom-pom-mirror/NEXT-LOOKS.md` §9).** found 2026-12-01: a kernel reading a mesh has lookupTriangle(t) but not the triangles or neighbours round a vertex, so a shell solver finds its edges by searching every triangle on its first run (§T1913b (4)); and a mesh whose vertices a kernel moved keeps the normals it arrived with unless the kernel recomputes them from a ring it had to find. wanted: Mesh File In and Body Mesh In (and every node that keeps their triangles) publish each vertex's neighbours in fan order, computed once per topology on the CPU from the triangle list and read by a kernel as lookupRing(v) with its valence (a valence past the table's width reported by name, never truncated silently); and a Surface over a mesh claim can recompute smooth normals from the positions it draws. Houdini's point neighbours and Normal SOP are the reference; the TD POP and Notch equivalents are surveyed in the design note.|T1913b,T1582b,T1888b
```

**R4. Nearest on a mesh: bind an existing point to a mesh** (Suit and Marshmallow shells, Silk's panel
lines):

```
T1931b|.|**NEAREST ON A MESH: BIND ANY POINT TO A MESH BY ITS NEAREST POINT OR A RAY HIT, PUBLISHING WHAT SPRINKLE PUBLISHES (the half of the attach §T1888b's Sprinkle does not cover).** found 2026-12-01: Sprinkle binds points it creates; a point that already has a place (a shell vertex, the top edge of a silk panel, a cable's root) can only be bound by a search in a kernel's first run over every triangle, written again by every look (`projects/pom-pom-mirror/NEXT-LOOKS.md` §4, §9). wanted: a node taking points and a mesh pointset that publishes per point `prim` and `primuv` of the nearest point on the mesh (or the first hit of a ray along a direction attribute) and the signed distance, computed once per topology and on a rest change, on the reference pose (`canon` or `rest` by name) so the binding is the same whichever body is wired; the attach stays §T1888b (b) Lookup Attribute. TouchDesigner's Ray POP publishes Hit Primitive Index and Barycentric Coordinates; Houdini's Ray SOP and xyzdist() (`docs/hair-stack-td-notch-houdini-2026-12-01.md`, stage B).|T1888b,T1913b,T1923b
```

**R5. The stock cloth node, recorded now, built after the kernels have measured it:**

```
T1932b|.|**CLOTH: THE ROPE'S SIBLING FOR SHEETS AND CLOSED MESHES, WITH PRESSURE AND SHAPE MATCHING (record row; no engine work until the network's kernels have been measured, as §T1890b decided for hair).** the pom-pom's cloth strip kernel (satin ribbons, silk, cables) and soft shell kernel (inflated suit, marshmallow) of `projects/pom-pom-mirror/NEXT-LOOKS.md` are its first consumers. TD POPs have no cloth or soft body; Notch's Cloth Deformer has spring and stretch models, bend springs, anchors, collision nodes, self collisions and Volumetric Pressure with a weightmap on a closed mesh; Houdini Vellum has Cloth, Pressure and Shape Match constraints on one solver (`docs/hair-stack-td-notch-houdini-2026-12-01.md`, stage J). wanted when promoted: grid sheets and mesh claims, anchors by attribute, stretch, shear and bend, long-range tethers, pressure, shape matching, capsule and floor colliders from a second pointset, rest length paid out by an attribute, the time model of §T1585b; self contact as a later slice, filed when a clip shows folds passing through each other.|T1585b,T1890b,T1893b,T1920b
```

**Not filed, with the condition that would file it:**

- An analytic sphere impostor for instances (ray-cast per pixel with true depth and normal, cast in every
  sweep): only if the Spheres look measures over 12 ms or the mesh sphere's silhouette facets show at the
  largest size in a review.
- Lines with Facing: Oriented: already T1889b slice 7. Needed only for flat twisting filaments or past a
  few thousand thin ribbons.
- Every limb as a collider: T1906b (Copy). The landmark copy of §0.1 covers these looks.
- A run-once pass for first-run searches: already §T1913b (4).
- Light Size, light linking: already T1915b.

---

## 12. Build order

| # | Look | Size | Depends on | Shares | Engine in parallel |
|---|---|---|---|---|---|
| 1 | Spheres (M1 Jostle) | M | §0 pattern only | builds the anchored-piece solver | |
| 2 | Box Voxels (V1) | M | 1 (lag, attach) | | R2 can start (S) |
| 3 | Long Filaments | M | the fur's guide kernel | | |
| 4 | Satin Ribbons | L | none: builds the cloth strip solver | | R1 design note (M to L) |
| 5 | Silk | M | 4 | cloth strip solver, pay-out | R4 (M) |
| 6 | Cables | S | 4, 5's pay-out | cloth strip solver | |
| 7 | Balloon Cluster | M | 1; squash needs R2 | anchored-piece solver | |
| 8 | Inflated Suit | L | none: builds the soft shell solver and the shell asset | | R3 (S to M) |
| 9 | Marshmallow | M | 8 | soft shell solver | |

S is a day or less, M two to three days, L about a week, each including clip review and tuning. Rows 1, 3,
4 and 8 can run in parallel (four families with no shared files except the show file, which one agent at a
time edits and saves). At most three building workers at once on this machine (heavy queue).

The owner's three (Spheres, Voxels, Silk) come first in their families; the brief's order (ribbons before
the soft bodies, balloons before suit and marshmallow) is kept inside them.

| Look | Branch passes | Whole frame est. |
|---|---|---|
| Long Filaments | about 10 | 7 to 8 ms |
| Satin Ribbons | about 8 + 16 dispatches | 6.5 to 7.5 ms |
| Silk | about 8 + 24 dispatches | about 6 ms |
| Cables | about 8 + 16 dispatches | about 6 ms |
| Spheres | about 10 | 6 to 7 ms |
| Box Voxels | about 9 | 5.5 to 6.5 ms |
| Balloon Cluster | about 12 | 6 to 7 ms |
| Inflated Suit | about 8 + 18 dispatches | 5.5 to 6.5 ms |
| Marshmallow | about 8 + 24 dispatches | 6 to 7 ms |

Pass counts are est. (Sprinkle 2, kernels with their steps, a geometry in each casting light's sweep, the
mirror and the lit draw); every one is confirmed with `compile_project` per preset.

---

## 13. Owner decisions

1. **Spheres: which motion?** (a) M1 Jostle: spheres on springs that fling out, bump and reseat with a
   bounce; (b) M2 Throw and return: spheres let go on fast moves, bounce and roll on the floor, fly home;
   (c) M3 Pulse wave: waves of swelling and colour run over the body from moving joints. **Recommended: (a)**,
   with (b) later as a Perform cue on the same state.
2. **Box voxels: which direction?** (a) V1 snapped voxels on a world grid, with lag and decay (a 3D pixel
   figure); (b) V2 bricks in each body part's frame that rattle and fall (a toy figure); (c) V3 a pin
   screen the body imprints (inFORM, Rozin). **Recommended: (a)**; (c) as a separate scene mode later if
   wanted.
3. **Silk: what does "pulled out with fast motion" mean?** (a) silk pays out of seams on the body in
   proportion to speed and reels back in at rest; (b) silk panels tear free above a speed, float down and
   regrow on the body; (c) both: it pays out, and tears off when it reaches its longest. **Recommended: (a)**
   with a few wide panels (8 of 30 cm); (c) is (a) plus a release, if (a) alone feels too tame.
4. **Cables: which?** (a) tethered threads from the body to anchors on the set that go taut and pay out, as
   at 02:24; (b) heavy cables that hang from the body and drag on the floor. **Recommended: (a)**: (b)
   overlaps Long Filaments.
5. **Inflated Suit: one skin or segments?** (a) one continuous shell made from the fixture's body (needs a
   shell asset; creases form by compression); (b) a closed tube per body part, overlapping at joints like a
   balloon animal (no asset, cheaper, joints read as separate balloons). **Recommended: (a)**, as the brief
   asks; the Marshmallow follows the same choice.
6. **Order and engine start.** Approve section 12's order (Spheres, Voxels, Filaments, then the cloth
   family with Silk, then Balloons, then Suit and Marshmallow), and whether R1 (cloth and soft lobes) and
   R2 (per-axis scale) start now in worktrees, in parallel. **Recommended: yes to both**; R3 and R4 start
   when the suit does.

## Decisions taken (owner, 2026-12-01)

The owner accepted every recommendation above ("let's keep going, sounds good"): Spheres move by Jostle (M1;
Throw kept as a later cue), Box Voxels are world-grid voxels with lag and decay (V1), Silk pays out with
speed and reels back in at rest (8 panels, 30 cm), Cables come in two bank-switched modes with Hanging as the default and Tethered as the other (owner's follow-up), with a length slider from clear of the floor to dragging on it, the Inflated Suit and the
Marshmallow use one continuous skin from the fixture body, the build order of section 12 stands, and the
sheen lobe (T1928b) and per-axis instance scale (T1929b) start in engine worktrees when a builder is free.
Engine rows of section 11 are filed as T1928b to T1932b.

## Third sprint: Paper Snippets (owner, 2026-12-02)

The owner sent a reference frame (Method Studios, kept locally as
`handoff/references/paper-snippets-reference.png`; PNGs under `projects/` are gitignored): "another variant
we don't have yet. different colored little snippets like post-its that are neatly layered. with hands and
feet clear".

### Visual target

Small paper snippets, about 2-4 cm, mostly rectangular with some cut or slightly jagged ends, layered in
neat overlapping rows like shingles that hang down and splay a little outward, so the coat has a ruffled,
fringed edge everywhere and a shaggy silhouette. Head, torso, arms and legs are covered; the hands and feet
are clear (the bare body there, black in the frame, with fingers and toes). Colours mixed snippet by snippet:
blue to violet, magenta-pink, yellow-green and a pale cream, many of them two-tone or printed (a second
colour on part of the snippet), matte paper with a little light through it at the edges.

### Motion target

Paper, not leaves and not plates: light and a little stiff, each snippet swinging about the edge it is
stuck on and fluttering at the free end, the rows lifting and splaying outward in a fast arm move and
settling back into their layers within about half a second, without curling and without passing through
the row beneath.

### Construction

The Scales look's solver is the nearest: plates in half-offset rows, each a damped pendulum about one
hanging point, lying on the row below at rest (LOOKS.md, Scales). Snippets are that with paper instead of
lacquer: rectangular cards with a slight bend, smaller and denser rows, a wider splay at rest, a free-end
flutter, the per-snippet colour and print from a palette, a paper material (matte, a little transmission),
hands and feet excluded from the seats, and the skin collision the scales got (T1960b). One more look on
`presets_looks`, structurally off when not shown.

## Third sprint: Flip Sequins (owner, 2026-12-02)

The owner: "we're missing this variant with the reversible sequin fabric resp. flip sequins". Two reference
frames (Method Studios), kept locally as `handoff/references/flip-sequins-reference-1.png` and `-2.png`.

### Visual target

The body wears a skin of tiny metallic sequins, small squares and short rectangles about 5-8 mm, ice-blue
silver mirror on the face side and dark gunmetal on the back. Where they lie flat (shoulders, chest, belly,
buttocks, upper thighs) they read as one crumpled mirror-foil surface that catches broad highlights and
glitters at the edges of each highlight. Toward the edge of the costume (lower thighs and knees, forearms)
the sequins stand up off the skin in a dense ruffled bristle, showing their dark backs and edges, and the
coverage thins out into bare skin: the shins, feet, hands and part of the forearms are bare (a pale pink
skin in the frames). The transition flat, then lifted and bristling, then bare, is the look's signature.

### Motion target

Reversible sequins flip when brushed: a fast limb movement against the lie of the sequins turns them over
so the dark back shows in a swathe that follows the motion, and they stay flipped until brushed back the
other way, so the figure carries traces of its own movement. Lifted sequins near the edges swing and
shiver with the motion and settle quickly; flat ones only tilt a little, which keeps the glitter alive.

### Construction

Tens of thousands of tiny instanced cards seated by Sprinkle on the posed body (denser than the Scales'
2,784 paillettes), each sewn along one edge with a lie direction from a comb field, carrying a flip state
(face or back up) with hysteresis: it flips when the skin's velocity along the surface, against its lie,
passes a threshold, rotating over its sewn edge on a damped spring, and flips back only when brushed the
other way. A lift field (by body region from canon, lifting toward the coverage edge) tilts sequins off
the skin; seats stop at the coverage edge and the bare body shows below. Material: a mirror metal front
(low roughness, ice-blue silver) and a darker, rougher back; the skin of the bare parts is a separate
material. Shares the Scales' hinge solver and the skin collision; one more look on `presets_looks`,
structurally off when not shown.

## Fourth sprint: shedding and fog (owner, 2026-12-02)

The owner: "another variant that is a bit more dynamic and loses bits and pieces. I think dropping some
leaves on very fast movements could be fun too. Walking fog machine or something."

### Leaves: Shed mode

A mode of the Leaves look (`presets_leaves`, scoped to `presets_looks` like the other mode banks): on a very
fast movement the leaves at the moving parts let go: a leaf whose hinge is jerked past a threshold
(acceleration, not just speed, so a smooth walk sheds nothing) detaches, keeps its momentum, tumbles and
flutters down under air drag (a falling leaf rocks side to side, it does not drop like a stone), lands and
lies on the floor, sliding a little, and fades after a while; the coat regrows the gap slowly (a new leaf
unfurls from the hinge over a second or two), so the figure never goes bald and a sequence of fast moves
leaves a trail of leaves on the floor around the performer. Hold mode stays as today.

### Fog Walker (a new look)

A figure made of fog: the body itself is barely there (a dark or glassy silhouette, or nothing), and it
continuously breathes out soft fog from its surface, more where it moves fast and from the hands, head and
shoulders, so movement draws trails of smoke that drift, curl and slowly rise or sink and spread over the
floor; at rest the fog thins to a low steady exhale and the shape still reads. Soft, lit fog: many soft
particles advected by a curl-noise flow plus the body's velocity, lit by the stage lights with forward
scattering (bright when backlit) and self-shadowed if the engine allows, no hard particle edges. Budget like
the other looks (30 fps with the full stack). One more look on `presets_looks`, structurally off when not
shown.
