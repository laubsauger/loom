# Pom-pom mirror: what the picture has to do

The whole target in one list, taken from the briefs ([handoff/LOOM-POM-POM.md](handoff/LOOM-POM-POM.md),
[handoff/materials-addendum/](handoff/materials-addendum/LOOM-MATERIALS-ADDENDUM.md)) and from the
reference frames. Every render is checked against this list and against the reference sheets before it is
called a result. State as of 2026-12-01; "stand-in" means it works but not in its final form.

## Motion

| Requirement | State |
|---|---|
| At rest the coat hangs under gravity and lies on the body, with no strand standing off like a needle | Done for short and long coats: strands are held only near the root and lie on per-part body capsules |
| A turn separates the outer fringe into moving strands | Partly: reads in stills, not yet judged from a clip |
| Hard stop: the body is still at once, the coat swings through, overshoots and settles under gravity | Partly: follow-through is there; overshoot and settle time are not tuned from a clip |
| Air: drag that grows with speed, so nothing moves as if in a vacuum; tips feel it most | Done (`drag`, `damping`) |
| Friction where a strand lies on the body, so it is carried and does not slide like ice | Stand-in: friction against the motion of the skin under the root |
| Length is kept through a stop (no stretch), bend resistance, no kinks | Follow-the-leader with the velocity correction of Mueller 2012 (the term the first solver lacked), a bend hold along the whole strand and a place hold near the root |
| Collision with the body: shoulders, crossed arms, torso, crouch | Stand-in: each strand collides with its own body part and the torso, not with other limbs (crossed arms will pass through) |
| Floor: no sinking, no trembling at rest | Floor plane kept. Trembling at rest not yet checked over a long hold |
| Substeps bounded after a stall; velocities cleared after a discontinuity | Not built (needs the reset signal of the input boundary) |
| Inertia from the body's own motion (a fast arm throws its fur) | A share of the skin's turn and travel is carried at once (TressFX's velocity shock propagation), all of it above a jolt threshold; strands also take the speed of the four strands round them |
| Clumping: tufts move together and separate at the fringe | Done: a few thousand simulated guides, each a tuft; the drawn hairs gather toward their guide at the tip, with strays, frizz and length variation |
| Wind or gusts as an operator control | Not built |

## Groom

| Requirement | State |
|---|---|
| Roots by triangle area, fixed seed, stable through a turn | Done (Sprinkle) |
| Groom direction authored in the reference pose and carried by each root's triangle frame | Done |
| Longer at shoulders, forearms, hips; shorter at hands and feet; gestures and floor contact stay readable | Stand-in: masks from the fixture's landmarks; steps still show as cuffs and a collar |
| Dense dark root layer under the moving outer coat, body coherent under backlight | Stand-in: the body is painted the root colour. No separate undercoat |
| One rich body colour with controlled tip variation; tufted palette for the pom-pom | Done: a tuft is a guide and takes its colour lot from it |
| No bald patches, no exposed triangles, no clipping through face or torso | Crown parting and the top of a raised arm show roots |
| Density, length, width per look; few thick strands for the long filaments | One branch only. The long-filament look needs its own branch |

## Fibre shading

| Requirement | State |
|---|---|
| Tangent highlight that travels coherently as strands move | Done: Material · Hair under the scene's own lights (T1889b slice 3). Not yet tuned against the reference |
| Diffuse or wrapped component, darker roots, variation in roughness and colour | Done in the Hair model; the kernel hands it the body's normal and how deep each point sits |
| Forward transmission or backlight lobe so the rim separates fibres without a flat glow | Not built (T1889b slice 6) |
| Self-shadow that follows groom density and body form | Strands cast and receive from the key (T1889b slice 2), plus the kernel's depth-in-coat value. Reads flat still: the shade side is too bright |
| Smooth strands, not straight segments | Lines mode draws each strand as one tapered ribbon. Curve subdivision is T1889b slice 5, not built |
| Stable under motion: no aliasing crawl, moiré, bright-tip flicker | Not checked from a clip. One-pixel beams alias today |
| Velvet: directional sheen at grazing angles | Not built |

## Stage and light

| Requirement | State |
|---|---|
| Broad key that shows volume, softer fill, distinct rim, restrained backdrop | Key, fill, rim in place and the coat is lit by them. Balance not yet right |
| Backdrop and floor as lit materials with depth, not flat colour | Wall: lit, painted panels with relief shadow and a light pool. Floor: lit, matt with a little sheen |
| Floor contact: soft shadow under the figure that includes the coat, foot contact, occlusion where wall meets floor | Soft pool from a floor-only pass through a stock Blur. Ambient occlusion on. The wall's foot is shaded in its material |
| Floor reflection or bounce so the figure sits in the room | Environment only. No reflection of the figure, no colour bounce |
| Exposure with headroom, black level, no clipped highlights | HDR working format, filmic tone map. Not checked on the output device |
| Colourway per look: wall, floor, coat palettes recalled together | Typed in per render. Not yet a preset bank |

## Looks (one network, one panel)

| Look | State |
|---|---|
| Long Pom-Pom (default) | Reads as the reference's tufted figure at rest and through the turn and stop. Open: gaps between tufts show the body (no undercoat), limbs are hard to read, tufts are flat ribbons |
| Combed Fur | Coat reads; too short and wolf-like, cuffs and collar from the masks |
| Velvet Pile | Closest at rest; no sheen |
| Long Filaments, Satin Ribbons | Not built |
| Crumble to Dust | Not started (T1892b) |
| Leaves, Scales, Balloons, Inflated Suit, Marshmallow | Not started (T1893b) |

## Operator and performance

| Requirement | State |
|---|---|
| Shed and regrow on a control, without rebuilding the groom | Not built |
| Panel: length, density, stiffness, damping, gravity, transition time, look, colourway, quality | Parameters exist on the kernels. No panel, no preset bank |
| Debug view: roots, capsules, floor, state, timings | Not built |
| 30 FPS at 1920 x 1080 with the whole look on | FIXTURE RESULT, 2026-12-01, Dawn/Metal headless on the M3 Max, not the browser and not the show machine: the whole pom-pom network (2,400 guides, 110,000 hairs of 8 points, Hair model, three lights with a casting key, ambient occlusion, the floor-shadow pass, 69 passes) has a frame GPU extent of 14.0 ms median over 84 frames, about 71 frames a second. By rank (spans overlap on this GPU and do not sum): the stage Render first by far, then the shadow composite, the Output and the Blur; the three kernels together about 0.4 ms. Not yet measured: the browser, two bodies, the split the addendum asks for (hair count sweep, shadow off and on) |
| Stills and a clip at output size | Stills only so far |

## Order from here

1. Clips of turn, hard stop and crouch for the pom-pom and the combed coat; tune overshoot and settle.
2. Frame time, with the split the addendum asks for (solver, drawing, shadow).
3. Lines mode and the Hair model replace the beam stand-ins as they land: smooth strands, real lights,
   strand shadows.
4. Collision against every limb (Copy node, T1906b), clumping, a real undercoat.
5. Looks as a preset bank with a Layer per branch; the long-filament branch; shed and regrow.
6. Dust, then the attached-object looks, then the soft bodies.
