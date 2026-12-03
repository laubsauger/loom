# Stage and lighting rig (2026-12-01)

Three stage designs on the fur figure, as files: `looks/stage-a.loom.json` (chosen and finished),
`looks/stage-b.loom.json`, `looks/stage-c.loom.json`. Set pieces: `public/media/pom-pom-mirror/set.glb`
from `tools/blender/pom-pom-mirror/set.py`. Pictures: `renders/pom-pom-mirror/stage/`.

Why the old stage read cheap: one flat wall with painted relief, a floor of one grey with no
reflection, suns with no position or falloff, an environment that filled the coat from every
side, and a backdrop as bright and as saturated as the figure.

## The three designs

| | Idea | State |
|---|---|---|
| **A. Cove and blade** | A dark seamless cove (floor to wall through a 1.6 m radius) behind a light trough: a low sloped riser in satin grey with a strip of light along its top, at which 13 lamps wash the cyc in a graded band of colour from the floor up; one tall leaning light blade at the right edge of the frame is the visible back light. Satin dark floor that mirrors blade, horizon and figure. | Chosen, finished |
| **B. Fins** | Seven tall slabs at staggered depths and angles in front of a wall; three lamps behind them reach the stage only through the gaps, so the floor carries blades of light and the fins' shadows. | Built to judge: rig and reflection work; the fins' fronts take only grazing light from the side key, and the slab behind the figure is narrower than the figure with arms out, so a wide gesture crosses bright gaps |
| **C. Drape and plinth** | A pleated curtain on an arc (the pleats are geometry) raked by one lamp from above; a round plinth with a light ring under its lip in a floor 16 cm lower. | Built to judge: the drape is under-lit, the ring reads as dots, the plinth's top is darker than the floor round it |

Why A: every look has to read as a silhouette first, and A puts the figure in front of one unbroken
field that is darker than its lit side and graded (bright at the horizon, dark above), while B and C
put edges and texture behind it. A's colour comes from thirteen lamps and three kickers, so a colour
script is a recall of light colours with the geometry untouched. B is the strongest for light with
shape and is the one to return to for a harder, more architectural show.

## The rig (design A)

| Light | What it is | Where | Casts |
|---|---|---|---|
| `light_key` | The key: a lamp camera left, 85° off the lens (a side key: a lit side, a terminator down the chest, a shade side), inverse-square, so it falls off across the body and the floor; intensity 34 | (-3.75, 2.4, 0.3) | yes, softness 3 |
| `light_fill` | The only sun: a low coloured fill from camera right | direction (-0.55, -0.1, -0.8), 0.07 | no |
| `light_top` | Overhead: hair light, and the shadow directly under feet and coat | straight down, 0.22 | yes, softness 4 |
| `light_rim` | The blade as a kicker, high: rakes the fibres on the right and throws the figure's shadow forward left | (2.85, 2.3, -1.84) on the blade's face, intensity 30 | yes, hard (softness 1) |
| `light_kick` | The blade's foot: its pool on the floor and the cove (range 3.2 m, intensity 0.7; colour follows `light_rim`) | (2.8, 0.45, -1.8) | no |
| `light_edge` | The other side's kicker, out of frame camera left, behind the figure's plane | (-4.3, 1.7, -1.3) | yes, hard |
| `light_cyc` | The ground row: one Light in Points mode, 13 spots at the trough's strip aimed up the cyc, colour per lamp from `kernel_cyclamps` (left to right) | y 0.19, z -2.66, range 6 | no |
| `wgsl_studio` | The Render's environment: overhead softbox, key box, fill panel, two strips, black flags. Kept at 0.035: it is for reflections, not fill | | |

The blade's face (`material_blade`, gain 1.0, held well under clip so it does not pull the eye) follows `light_rim`'s colour by expression, and the trough's strip (`material_strip`) follows `kernel_cyclamps.left` and `.right`. The riser (`material_flag`) is 0.36 grey at roughness 0.4: nothing in the set is black. The fill from the
environment is deliberately almost off: at 0.12 it lit the coat from every side at about 40 % of
the key and flattened the figure (see gaps). Ambient occlusion is off for the same reason: it only
attenuates environment and ambient light, and here there is almost none; every shadow is a light's.

Post, all computed from the Render's picture and depth:
- `wgsl_reflect` → `blur_reflect` → `wgsl_floor`: the floor's reflection. The mirrored ray of every
  floor pixel (the plane y = 0) is walked through the depth picture (40 steps, 5 halvings); the
  result is added by the floor's Fresnel, sharp where the ray is short (a foot on its reflection),
  blurred where it is long.
- `wgsl_haze`: a light haze. Distance takes a little of the backdrop, and the three kickers glow in
  the air round them (closed-form single scattering of an inverse-square lamp along the sight line,
  ended at the picture's depth). Not shadowed.

## Colour scripts (design A)

Recalled as parameters; nothing else moves. Colours are display RGB.

| | Dusk (multicolour fur) | Ember (grey fur) | Orchid (leaves) | Brass (blue scales) | Chalk (painted body, dust) |
|---|---|---|---|---|---|
| `kernel_cyclamps.left` | 0.1, 0.25, 1 | 1, 0.32, 0.06 | 0.5, 0.14, 1 | 1, 0.45, 0.08 | 0.7, 0.82, 1 |
| `kernel_cyclamps.right` | 1, 0.25, 0.4 | 0.9, 0.06, 0.1 | 1, 0.18, 0.55 | 1, 0.72, 0.25 | 1, 0.86, 0.76 |
| `light_key.color` | 1, 0.93, 0.82 | 0.88, 0.94, 1 | 1, 0.9, 0.76 | 0.94, 0.97, 1 | 1, 0.92, 0.8 |
| `light_rim.color` | 1, 0.72, 0.5 | 1, 0.5, 0.18 | 1, 0.55, 0.75 | 1, 0.78, 0.42 | 1, 0.85, 0.7 |
| `light_edge.color` | 0.55, 0.75, 1 | 0.2, 0.75, 0.9 | 0.7, 0.6, 1 | 1, 0.88, 0.74 | 0.7, 0.85, 1 |
| `light_fill.color` | 0.45, 0.6, 1 | 1, 0.45, 0.35 | 0.6, 0.4, 1 | 1, 0.6, 0.3 | 0.6, 0.7, 1 |
| other | | | `light_key.intensity` 40 (dark leaves) | | `light_cyc.intensity` 10, `material_cyc.color` 0.34, 0.34, 0.36, `material_floor.color` 0.26, 0.26, 0.28 |

Defaults: `light_key.intensity` 34, `light_cyc.intensity` 14, `material_cyc.color` 0.22, 0.22, 0.24,
`material_floor.color` 0.17, 0.17, 0.185. Scales in Brass has not been rendered (the sheet shows
Brass on the fur). As one `pnpm render --set` string, Ember:
`kernel_cyclamps.left=[1,0.32,0.06];kernel_cyclamps.right=[0.9,0.06,0.1];light_key.color=[0.88,0.94,1,1];light_rim.color=[1,0.5,0.18,1];light_edge.color=[0.2,0.75,0.9,1];light_fill.color=[1,0.45,0.35,1]`

## Plugging the stage into a look file

The stage keeps `camera_stage`, `render_stage` (`out`, and now `depth`), `output_stage`,
`light_key`, `light_fill`, `light_rim`, `light_top`, `geometry_floor`, `grid_floor`,
`kernel_floorlay`, `material_floor`, `ramp_studio`. The dust and leaves sheets were made by this
exact merge on the dust and leaves files of the time (since retired: every look is a branch of `pom-pom-mirror-show.loom.json`).

1. Delete from the look: `geometry_wall`, `grid_wall`, `kernel_walllay`, `material_wall`,
   `light_wall`, and the edges `ramp_studio → render_stage.environment` and
   `render_stage.out → output_stage.input`.
2. Copy from `stage-a.loom.json`, with their parameters: `light_key`, `light_fill`, `light_top`,
   `light_rim` (replacing the look's), `light_kick`, `light_edge`, `light_cyc`, `grid_cyclamps`,
   `kernel_cyclamps`, `mesh_cove`, `mesh_row`, `mesh_strip`, `mesh_blade`, `mesh_bladeback`,
   `geometry_cyc`, `geometry_row`, `geometry_strip`, `geometry_blade`, `geometry_bladeback`,
   `material_cyc`, `material_flag`, `material_strip`, `material_blade`, `wgsl_studio`, `wgsl_reflect`, `blur_reflect`, `wgsl_floor`, `wgsl_haze`; and
   the parameters of `camera_stage` (eye 0, 1, 4.7; look at 0, 1, 0: the frame holds a raised hand
   at 2.3 m and both arms out), `ramp_studio`, `material_floor`, `grid_floor` (22 × 14 m).
3. Edges: `grid_cyclamps.out → kernel_cyclamps.in`, `kernel_cyclamps.out → light_cyc.points`;
   each `mesh_*.out →` its `geometry_*.points`; `ramp_studio.out → wgsl_studio.input`,
   `wgsl_studio.out → render_stage.environment`; `render_stage.out → wgsl_reflect.input`,
   `render_stage.depth → wgsl_reflect.more`; `wgsl_reflect.out → blur_reflect.input`;
   `wgsl_floor`: `input ← render_stage.out`, then `more` in this order: `wgsl_reflect.out`,
   `render_stage.depth`, `blur_reflect.out` (edge ids `ed_f1…`, `ed_f2…`, `ed_f3…` sort that way);
   `wgsl_floor.out → wgsl_haze.input`, `render_stage.depth → wgsl_haze.more`;
   `wgsl_haze.out → output_stage.input`.
4. `render_stage`: `scenes` = `geometry_floor geometry_cyc geometry_row geometry_strip geometry_bladeback
   geometry_blade` then the look's own geometries; `lights` = `light_key light_top light_fill
   light_rim light_kick light_edge light_cyc`; `depthOutput` on, `ambientIntensity` 0,
   `environmentIntensity` 0.035, `environmentFilter` prefiltered, `ambientOcclusion` off,
   `background` 0.004, 0.004, 0.005.
5. The three post nodes read the camera through expressions on `camera_stage` (eye, look at, FOV,
   far), and the haze reads `light_rim`, `light_kick` and `light_edge` the same way: keep those labels.

A look's geometry of points or primitive instances (the dust's grains) is not lit by `light_cyc`
(the Render warns: a Light in Points mode lights surfaces and mesh instances only). The dust file
with the stage is 4 MB over the project's 1,024 MB texture budget (a warning): the three lamps' cubes.

## Cost

Dawn/Metal, 1920 × 1080, the whole fur network, frame GPU extent median over 80 frames, the
minimum of four runs taken round-robin (other sessions were rendering on the machine: single runs
spread from 10 to 46 ms, the minima repeat within about 0.5 ms). Measured on the rig before the last
retune of positions and levels, which changed no light's kind and no pass.

| | ms |
|---|---|
| Current file (two casting suns, AO on, no post) | 9.9 |
| **Stage A as built** | **16.3** |
| Stage A, every shadow off | 9.0 |
| Stage A without the floor reflection | 14.5 |
| Stage A without the haze | 16.4 (free) |
| Stage A without `light_rim` (a casting lamp) | 14.0 |
| Stage A without `light_top` (a casting sun) | 14.6 |
| Stage A with `light_edge` as a casting sun | 16.2 (no saving) |
| Stage B | 14.3 |
| Stage C | 16.2 |

So stage A costs 6.4 ms over the current file against the 4 ms asked for, and the frame stays well
inside 30 fps. By feature: the four casting lights 7.3 (a lamp about 2.3, the overhead sun 1.7),
the floor reflection 1.8, the haze nothing measurable; the set, the environment, the 13 cyc lamps,
the kick and the fill together cost less than the old stage's ambient occlusion (1.9 on, now off)
gave back. An earlier rig with a four-lamp softbox key and eight casting lamps measured 39 to 47 ms
and was dropped. Ways down today: the reflection off (−1.8), `light_top` not casting (−1.7, loses
the shadow under the feet), `light_edge` off (about −2.3). The engine row that fixes it properly
is the first below.

## What the engine could not do (proposed rows)

1. **A casting Spot is a Point light.** Cone, Cone Softness and Direction are not read once Cast
   Shadows is on, and it sweeps six cube faces. Measured: about 2.3 ms a lamp on this file (six sweeps of
   110,000 hairs; the coat cannot be culled per face). *Row: a Spot that casts sweeps one perspective map along its axis, keeps its
   cone, and gives Lines the attenuated receive a sun does.* Buys: shadowed pools of light, kickers
   that do not also light the wall behind them, and three lamps at one sweep each instead of six.
2. **No penumbra that widens.** Shadow Softness is at most 4 texels of a fixed map: a sun's map is
   2,160 px across twice its Shadow Extent (2.2 mm a texel at extent 2.4, so a 2 cm penumbra at
   most), a lamp's cube face 810 px (6.8 mm a texel at 3.5 m, 6 cm at most), the same width at the
   foot and 2 m away. A 0.9 m softbox at 3.9 m should give 0 at the contact and 23 cm a metre behind
   the caster. Four lamps at the softbox's quarters did give that grading and cost four lamps
   (about 9 ms), so the key is one lamp and its shadow is harder than a softbox's. *Row: Light
   Size on a casting light: blocker search and a kernel that grows with the blocker's distance.*
3. **No light linking.** A light reaches every geometry in the Render. *Row: Lights Only / Lights
   Exclude on a Light, as Shadow Casters and Shadow Exclude are.* Buys: a kicker on the figure and
   not the floor, a cyc wash that cannot spill on the figure.
4. **Lines under a light that does not cast are lit through the body.** A back spot without shadows
   lit the whole front of the coat. Every light on the figure therefore has to cast, which is what
   makes kickers expensive. *Row: the Hair model ends an unshadowed light at the Shade Normal's
   terminator.*
5. **The environment fills a coat of Lines from every side** (no occlusion, no depth into the coat):
   at Env Intensity 0.12 the fur was lit evenly at about 40 % of the key. *Row: environment and
   ambient light on Lines take Root Shade and ambient occlusion.* Until then a studio environment
   can only be used for reflections.
6. **No area light.** The blade's light is two lamps at it; a lit surface lights nothing. *Row: a
   Light of Type Rect or Tube.*
7. **Reflection is a post pass.** `wgsl_reflect` knows only the plane y = 0 and only what is in the
   picture: a hand out of frame has no reflection, the reflection is not occluded by what stands in
   front of it, and the plinth's lower floor in C has none. *Row: a mirror plane on the Render (a
   second sweep with the camera reflected), read by materialPbr by roughness.*
8. **Haze cannot be shadowed.** Light Depth is the first casting light's map only, and a lamp's cube
   is not offered to a Custom WGSL. *Row: Light Depth per named light.* Buys shafts and a figure
   that cuts the haze.
9. **No stock bloom node** (Halo draws a ring). The lamp faces are held under clip instead.
10. **A Light in Points mode does not light Points or primitive instances** (the dust look's
    grains): existing warning `node.scene.lightDraw`.

## Defects in the chosen stage, as seen

- The key's shadow has one hard-ish edge; a softbox's would open with distance (gap 2).
- The camera-left edge of the figure has no separate rim: the key covers that side. The edge lamp
  shows on the back view and on the floor.
- The lamps' highlight on the floor under the blade is still the brightest patch of floor.
- The haze puts a soft round glow at `light_rim`'s position on the blade.
- In Chalk the horizon band and its reflection are the brightest things after the blade.
- The leaves are dark against Orchid even with the key at 40: their own albedo, not the stage.
- Reflections stop at the bottom of the frame, and a raised arm's reflection is missing where the
  arm is out of the mirrored ray's reach (gap 7).

## Update 2026-12-02: physical shading and set materials

The show renders with the Render's Physical shading (T1940b): lights x pi, the fur's Specular, Secondary and
Backlit divided by pi, the haze powers divided by pi. `set.glb` now carries white dielectric materials
(B310; before, glTF's default made the cove and riser rough metal), and the stage was rebalanced for it:
`light_cyc` 8 (Chalk 12), `material_cyc` 0.08 (Chalk 0.1236), cove lamps at 0.3 m, `material_flag` 0.12,
`light_kick` 1.1. Values above this section that disagree are the Loom-era ones.

## Update 2026-12-03: the figure first, contact, rooms per look

After the independent critique ("the light blade and its floor reflection are the brightest things in
frame; the grey colourway is flat; the feet float"): the blade is dimmed (`material_blade.gain` 1 to
0.35, `light_kick` 1.1 to 0.25, `material_strip.gain` 1.2 to 0.6) with a rougher, less mirroring floor
(roughness 0.3 to 0.38, mirror 2 to 1.3); `light_rim`'s cone narrowed 110 to 60 so its floor glare does
not take over; `light_top` is now a casting spot above the figure aimed at the feet (at (0, 4.2, -0.8),
cone 90, inverse-square, intensity 75), giving a soft pool and a real contact shadow; `light_fill`
0.377 to 0.25. Chalk has more contrast (cyc lamps 12 to 5, floor 0.32, warmer key against cooler fill).
New rooms after the references: Sky (Leaves), Ochre (Snippets), Salmon (Sequins). On Long Pom-Pom the
figure now holds 87 % of the brightest pixels (was 1 %), and the darkening round the feet went 11 to
53 %. The rig and colour-script tables above predate this update. Before/after per look:
`renders/pom-pom-mirror/stage3/<Look>.jpg`.
