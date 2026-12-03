# Dancer mapping: where it stands and what is next

Written 2026-11-28. Open `dancer-mapping-17.loom.json` (= `-16` with a softer `tide`; seen live). About `-16`: `-15` (the last live state, written
through `serialize_project`) with the scene, body and fire selectors marked `@choice` and the
scene and fire banks fading again (3 s and 2.5 s). `-16` has NOT been seen running yet.
`-14` is the owner's last own save. Media: `public/media/dancer-mapping/dancer-locked.mp4` (not in git, see
"Decisions").

## Owner notes, 2026-11-29 (before the reboot)

Open `dancer-mapping-22.loom.json`. It is `-21` (the owner's last save) plus one tracker
parameter, `wgsl_track.lock`. Compiled and rendered offline with the lock off and on; NOT
seen running in the app. `-20` and later carry the camera input, the in-network feedback
reset on a source switch, and Depth Near at 0.2 m.

**1. A performer who holds still must not disappear.** Today the tracker's Absorb takes
anything that stays in front of the room into the room, after roughly 10 to 20 s at 0.015.
That is right for a chair and wrong for an artist holding a split or hanging in the silks.

- Built: `lock` on `wgsl_track`. Above 0.5 the learned room is frozen: nothing absorbed,
  nothing relearned. Use: learn the empty stage, lock. Still to do live: a toggle on the
  desk's Tracking group, and a test with a held pose of a minute.
- The open problem is the silks. They hang still for a long time, then move, and may come
  to rest somewhere else; the artist in them moves only a little. With the lock on, a silk
  resting in a new place stays lit for ever. With it off, the still artist is absorbed along
  with the silk. Depth alone cannot tell the two apart by stillness.
- Ideas, none built, to try in this order:
  a. Lock on, plus a slow absorb that works only on WEAK evidence (a little in front of the
     room). A body stands well in front of what is behind it and is never taken in; a silk
     that settles a hand's width from where it was learned is.
  b. Absorb gated by motion nearby (depth change from `wgsl_glide`, blurred wide): a region
     that still shows any movement is not absorbed. Risk: depth noise on a still chair
     reads as movement.
  c. A deliberate "take what is lit now into the room" button for the operator, for the
     moment a prop has been moved and no performer is in frame.
- Question for the owner: should moving silks light up as performer at all, or be scenery?

**2. Fire and its relatives need motion to be interesting.** With a still performer there
is no fire outline worth looking at. What the shaders say (not yet looked at live with a
still person):

- `wgsl_fire` does light a still outline, but weakly: only edges that face up burn fully
  (`up` is 0.2 on the rest), only in wandering patches (`lick` 0.6), only where the blurred
  mask is above `mass` 0.35, at `emit` 0.5. A thin or seated figure can fall under `mass`.
- The air (`wgsl_firevel`) is moved by heat and by a MOVING edge; at rest only the draft
  and buoyancy carry the flames, so they stand straight and small.
- `wgsl_smoke` is motion-led by design: `edge * (0.25 + 6 * speed)`.
- To try: a "smoulder" amount that burns the whole outline at rest, sides included, with a
  slow travelling pulse along it; breathing draft so still flames lean and sway; a lower
  `mass` for the camera input. Check first with a still person in the mask view whether the
  outline is in the mask at all, because a body absorbed by item 1 gives no fire either.

**3. Decided:** no second depth model (Marigold) for the room. Two models disagree by more
than a body's depth in places; the room is learned with the live model.

**4. Marked fine by the owner for now:** inner motion (a limb in front of the body), tested
with the camera.

## Chair hole in the chest, camera input: state at the reboot (2026-11-29, 16:40)

Open `dancer-mapping-24.loom.json`. Still broken: a chair behind the seated owner shows as a
hole in the mask, and comes back after every relearn.

Measured live inside the hole: learned room 1.17 (1.11 to 1.22), live body depth 1.12 (1.04
to 1.16). The room is NEARER than the body in front of it. The room can never rise above
the live depth (`min(live, prev + up)`), so this is not the room absorbing the body. The
chair was learned at 1.17 with the frame empty and the body then reads 1.12: the SCALE of
the depth picture changes when a person enters. Prime suspect: `wgsl_stagescale` rescales
depth between two reference rows (`nearRow` 0.82, `farRow` 0.24) that a close body covers.
Changing `nearSlack`, `nearLearn` and `body` for the camera (done, in the camera preset) did
not cure it, which fits.

**Fixed 2026-11-29 in `-25`:** `wgsl_stagescale` has `fixed` (bound to the source switch) and
`fixedNear` 0.5: with the camera the published depth is divided by a constant, no rows.
Measured after: chest 1.29 against a learned chair of 0.65, mask solid, no hole. With the rows
the near reference had followed the body from 0.10 (empty) to 0.66 (owner close). A room
locked or learned under the old scale must be relearned once.

Was: for the camera input feed the tracker metric depth, which Depth Pro gives directly,
without the stage rescale; or take the scale references only from pixels outside the mask.
Check with `measure_output` on `wgsl_stagescale` in one fixed background patch, frame empty
against person in frame: the value must not move. Pictures of the last state:
`scratchpad/dancer-mapping-tools/last-track.png`, `last-depth.png`; picture helper
`scratchpad/dancer-mapping-tools/pic.sh <nodeId> <out.png>`.

Also open: stray dots in front of the subject; Lock room, Smoulder and Sway are on the desk
and untested.

## What renders, 2026-11-29 (`-35`)

A mode that is off must be OFF, not an amount at 0: an amount is a number to the engine and
its branch renders all the same. A Switch does not help either: it renders every input.
What prunes is a `layer` node switched off, a bypassed node, and a branch nothing reaches.

- `layer_fire` (fire composite over the scene): the fire bank switches it; `off` is off.
- `layer_body`, `layer_room`: on the desk's Layers group as switches.
- The scene bank switches `wgsl_room` off in the 14 stage scenes and `wgsl_stage` off in the
  5 room scenes (`node.@on` in each preset); the reaction-diffusion jar goes with the room.

Passes, all on / fire off / + body off / + room off: 121 / 110 (98 without the pinned
`wgsl_fire` viewer) / 93 / 62. Frame GPU time 28 ms with fire, 15 without, 9 with only the
fire or nothing. Depth beside it: a result every 34 ms and 3 frames of lag when fire is off,
53 to 63 ms and 4 to 5 frames with flames.

Since `-36`: every fire look also switches `layer_room` off (the looks dimmed the room to
under 1.2 % and rendered it in full): 116 passes down to 95 with flames, depth back to a
result every 33 ms. The fire bank owns the Room switch from then on. And a phone panel,
`panel_phone` "Show": eight columns, scenes, fire, feel, input, the two layer switches and
six sliders; the desktop desk is no longer published. Seen on the owner's phone.

Open: a pinned viewer keeps its branch rendering (the `wgsl_fire` viewer costs about 12
passes with fire off); going to fire `off` cuts instead of fading; echoes and smoke still
render at gain 0; a returning branch starts empty (fine for fire, the jar needs about ten
seconds). Engine side: SPEC T1882b.

## What exists

- One depth pass (Core ML Depth Pro 2 S in the desktop app), stage scaling, self-timed
  glide, learned room + performer mask in one tracker node, flow, smoke, reaction-diffusion
  jar, distance field, echoes, fluid fire, projector simulation for previz.
- 19 scenes (`presets_looks`, quiet to loud): meridian, ripple, dusk, veil, marble, drip,
  ink, rings, petri, strata, filigree, coral, double, facet, razor, tide, then the three old
  bright ones jar, ember, liquid.
- 10 fire looks (`presets_fire`), 6 feels (`presets_feel`), 5 views (`presets_view`).
- Body looks on the performer: lit, terraces, facets, void, stripes, cell, silk, inset,
  bars, plane (`wgsl_body.mode` 0-9).
- Desk: Scenes · Feel · Fire · Picture (Master, Saturation, Tempo, Line weight) · Dancer
  (Fling, Push, Wake, Body relief) · Tracking · Previz (view, Projector power, House light).

## Measured on the owner's M3 Max, desktop app, 30 fps

- Depth: 10-15 results/s, lagFrames 3-4 (was 6-7.5 and 4-6 before commit 67cd2d84).
- GPU about 11-21 ms per frame with every branch cooking (114 passes).

## To fix next, most important first

1. **Scene changes: selector cut is built, crossfade is not.** Engine commit cc3d9f64: a
   parameter declared a choice (`i32`/`u32` field, or `@choice` on an `f32`, Switch index
   with crossfade off) cuts at the start of a morph while amounts fade. `-16` uses it. To
   check first thing: recall scenes in `-16`; the picture must change at once with no other
   scene flashing by, while body rim, speed and the like glide. Still open (SPEC T1862b
   part 2): a real crossfade of two rendered pictures.
2. **Her mask drops for about 2 s after scene switches and after shader pushes; cause
   open.** An earlier version of this note blamed "all feedback memory is wiped on any
   structural change". That was wrong: Loom carries feedback textures across rebuilds
   (pinned by 16 GPU tests, commit 7f865cad; `-16` itself kept all 15 pairs byte-identical
   across a shader edit and a bypass). Only a loop in a switched-off, pruned branch restarts
   when it returns. Suspects, unproven: depth result or movie restarting on a rebuild, or the
   stage-scale references re-settling. Test: mask view, push an unchanged shader to an
   unrelated node, watch. Until known, all branches cook (114 passes).
3. **Fan-shaped ghost trails behind fast moves in the mask.** Steps between depth results,
   blended in value, not in space. Needs motion-compensated prediction of the mask, or more
   depth results (second output surface, SPEC row proposed as T1856b by the cadence work;
   that number is now taken by another row, so it still needs filing).
4. **Autopair without a click in the desktop app.** Owner wants it. Changes invariant V1045
   for the desktop case. The link chip / broker (commit c0c223b4) has never been seen
   working: the session's helper was an old process. First: restart the helper, look.
5. **Previz wiring got scrambled once, cause unknown** (between revisions 915 and 973).
   Second case 2026-11-29, revisions 1633 to 1641, in the app before any agent edit:
   `blur_form` ended up spliced into the `wgsl_pack` to `wgsl_stage` wire (new edges
   `ed_8912c1eeccdfa`, `…dfb`), which is what dropping a node onto a wire would do. Symptom:
   body outline grows slowly and collapses on a move. Restored in `-28`. Compare edges against
   the last good file before trusting a look regression.
   Backups now refuse on any wiring or order change, so a repeat will be caught at the step.
6. **Line weight for a real projector.** Hairline scenes and body lines are 2 pixels at
   weight 1; start at 2-2.5 in the room and judge.
7. **Fire** reads as flames with gradient, strands and a back sheet, but clusters on one
   side at times; toxic (verdigris) and rose were only checked before the last flame change.
8. **Old three scenes** (jar, ember, liquid) are bright and off the dark-room brief; kept as
   catalogue. Dark rebuilds exist as coral, drip, marble.
9. **Small**: a `Store` button sits in every bank (one tap overwrites a scene; wants a bank
   lock); view buttons are small; no large "current scene" readout; the Previz strip is
   just below the fold of the controls pane.
10. **Tracker**: the floor strip rule held for one full clip loop; two frames showed small
    holes in her torso. The zone bottom (0.685) is tuned to this clip.
11. **RealSense**: nothing built. Plan: Python sender -> Syphon -> `syphonIn` -> unpack
    shader, no engine change; borrow a D455.
12. **Depth at 60 fps project rate** was never tried (`set_project_settings` exists now).

## Engine work from this session (committed, not pushed)

- 67cd2d84 depth cadence · c0c223b4 agent project tools + bridge link chip + top-bar save
  state + dev server ignoring agent worktrees · ca538a4d commit rule.
- Never run in a real browser: link chip/broker, `open_project`/`new_project` approval card.
- SPEC rows filed: T1853b, T1854b, T1856b-T1864b.

## Working method that held up

- Shaders live as files in the session scratchpad and are pushed through a second helper
  process that proxies to the live document; never retype a shader into a tool call.
- Truth about the live document: `serialize_project`. `get_graph` hides input order.
- Judge on the `output1` viewer; capture the Loom window by id (works behind other windows).
- Engine edits only after the project is saved; they hot-reload the app.

## Decisions waiting for the owner

- Put the 32 MB clip `dancer-locked.mp4` (and `room-plate.png`) in git? Left out: size, and
  the footage's licence is unknown to me. Without it the project opens with an empty movie.
- `scratchpad/dancer-mapping-history/` holds snapshots 5-10 and the owner's `-9`; delete,
  keep, or move back?
- The other agent's files (`projects/hyperreal-eye/*`, two `-WHIPPED` files) are untouched.

## 2026-11-30

- Latest file: `dancer-mapping-39`.
- Fire `off` now fades out over its 2.5 s instead of cutting (engine, T1885b). Under a fire look the room keeps rendering for those 2.5 s behind the flames, then stops.
- Clip or camera is a fixed Switch index written by the Input bank, so the source not shown stops.
- Body under fire: the Body switch in group Layers (desk and phone). The fire bank does not touch it.
- `blur_glow` runs at quarter size; every fire preset's glow radius was divided by four to match. Flames: frame GPU about 20 ms to 5-8 ms on mains, depth one result per frame again.
- The app renders at full rate when its window is covered or minimised. Not yet checked: output on a second screen.
- Open: silks against Lock room (needs the performer at the camera); range setup on site.

## 2026-12-03: the body's distance is measured, not grown

- Latest file: `dancer-mapping-40`. Open it instead of 39.
- New stock node `distance` (T1997b): the signed distance from every pixel to the contour of any shape. `distance_body` reads `wgsl_mask` (red, threshold 0.5, pixels, reach 400) at the mask's size, 405x720.
- `wgsl_reach` no longer grows the distance outward a few texels per step (sixteen neighbours, six substeps a frame). It reads `distance_body` and only eases it (`ease`); `feedback_reach` runs one substep. Every look that reads `wgsl_pack` (rings, ripple, tide, ink, petri, the halo) now has the true distance in the frame the body moves, not up to a second later far from the body.
- Seen on `rings`, clip source: bands follow the outline and stay steady over six frames spread across one second.
- Passes 117 to 129. Frame GPU 11 to 18 ms before and 13 to 18 ms after, both read while another session rendered on the same GPU, so the two are not told apart. Measure again on a quiet machine (T1998b).
- Start the app with `pnpm desktop:preview` while other sessions edit the engine: it serves a build, so their edits do not reload the page under the show (owner, 2026-12-03).
- `dancer-mapping-41`: fire can leave the body sideways. `wgsl_bodyfield` packs the mask, the direction away from the body (Distance, Vector: Normal) and the distance into the one input `wgsl_firevel` already had. `wgsl_firevel.shed` pushes heat along that direction, fading over `shedReach` texels; 0 is off and every old fire preset holds 0. New fire preset `corona`: `flames` with shed 900. Tried 1500: a wide wall of fire either side.
- A pinned viewer on `wgsl_fire` (in the app's own layout, not in the file) keeps the fire chain rendering while fire is off: 131 passes. Unpin it before reading costs.
- An agent's `open_project` over unsaved edits waits for an Allow card the owner did not see (B318), so the title can lag behind the content. Open the file from the file menu.
- Not done (T1998b): the aura and form blurs (`blur_aura`, `blur_form`) rebuilt on the distance; the camera source, where the mask's edge is noisier than the clip's.

## 2026-12-03, later: matter, first version (`dancer-mapping-42`)

- Direction: `DIRECTION.md` (the owner's text). Eight reference pictures are kept outside git in `scratchpad/dancer-mapping-tools/refs/`: a cymatic lattice on dark liquid, a dot vortex round a black hole, a stroboscopic dancer, a chrome liquid figure with band reflections, a body drawn in flow strokes (red to yellow), an aerialist before a red and white fluid wall, a body-only star texture, a white particle swarm on wall and floor. Common to them: black ground, one hue or none, fine detail (dots, lines, ridges).
- `dancer-mapping-42` adds ONE substance that does not reset when its state changes: `wgsl_mattervel`, `wgsl_matter`, `wgsl_matterlook`, `layer_matter` (T1999b). The states are parameters: `viscosity`, `gravity` (signed), `pull` (signed), `burn`, `freeze` (on both nodes), `deposit`, `fade`.
- Seen: matter gathers round the moving outline and flows; it draws as white ridges on black. `deposit` 0.25 and `fade` 0.12 were set by eye on a mask that was still relearning the room, so tune them again. NOT tried: thick, reversed gravity, pull, burn, freeze. No bank and no Panel control yet. `layer_matter` is ON in `-42`, which put its white ridges over every look (owner: "glitter overlay"); `dancer-mapping-43` is the same file with the layer OFF. Open 43. Unfinished work stays off until it has its own switch on the Panel.
- If nothing reacts and the mask stands still, depth has stopped (B319): switch `depth_live` off and on.

## 2026-12-03, later still: matter is a scene of its own (`dancer-mapping-44`)

- Owner: a new idea is a new scene, never an overlay on the existing looks ("an ugly collage of a toddler").
- `layer_matter` now REPLACES the picture, and bank `presets_matter` switches it: `off` (default, the layer is bypassed, 110 passes as before), `liquid`, `honey`, `float`, `gather`, `scatter`, `burn`, `frozen`. One substance; a state change never resets it. On the desk panel under "Matter: a scene of its own (in progress)". Not on the phone panel.
- Seen on the clip: `float` is a white cloth-like mass round the body on black; `burn` turns the same matter to orange glow and eats it. `honey` and `gather` ran without diagnostics, pictures not judged. `scatter`, `frozen` not looked at.
- Open: with matter on, the room and body below still render (122 passes); bypass them from the bank. The look fills the body's area instead of drawing fine ridges and dots as the references do. Deposit comes from mask change, so a fat or noisy mask deposits everywhere.

## 2026-12-03, afternoon: matter drawn as lines and dust, switched as a scene (`dancer-mapping-45`)

- `layer_matter` is gone. `switch_scene` (index 0 the show as before, 1 the matter picture) sits before `hsv_feed`, and `presets_matter` sets its index. Fixed index, so only the chosen side renders: 95 passes with matter off (as before), 57 with it on, about 2 ms of GPU on mains with the machine quiet.
- `wgsl_matterlook` is new: thin contour lines of the amount, fine dots where the matter thins out, almost no fill; burning turns the lines red, then yellow. Parameters `lines`, `weight`, `dust`, `body`, `gain`.
- `wgsl_matter` deposits only in a band on the outline, and its heat no longer depends on how thick the matter was.
- All eight states looked at on the clip in the app: `liquid`, `honey`, `float`, `gather` differ in how the drawn mass hangs; `scatter` throws dust wide; `frozen` holds still; `burn` reads as red and yellow strokes.
- Open: few contour levels (the amount peaks near 0.06, three or four lines), so the lines wobble; the bank's 2 s morph also morphs the switch index; no phone panel control; nothing yet for detach, touchable history, extended body, tension, growth, resonance.

## 2026-12-03, end of day: matter states are distinct and on both panels (`dancer-mapping-46`)

- Open `dancer-mapping-46`. Matter is `off` in the file; the show looks are unchanged (95 passes).
- `presets_matter` now also sets the drawing (`wgsl_matterlook.lines`, `weight`, `dust`, `body`) and `wgsl_mattervel.swirl`, so each state has its own physics AND its own hand: `liquid` many fine lines that run down, `honey` few heavy lines with a fill that clings, `float` rises, `gather` is drawn onto the body, `scatter` is dust only and driven away, `burn` red and yellow, `frozen` stops it (it takes liquid's drawing, so freezing honey redraws it: a freeze toggle beside the bank would be right).
- The look reads the field through a small tent, so the contours are steadier; the amount now reaches enough for many levels.
- On the desk panel and on the phone panel (group "Matter", at the bottom). The phone page was NOT looked at on a phone-size screen.
- Open, in order: the owner's eye on the states; freeze as its own toggle; `scatter` is still a dense field; the first quarter second of the cut from the show into matter was not captured; then detach, touchable history, extended body, tension, growth, resonance.

## Pick up here (written 2026-11-30, end of session)

State: everything is committed and pushed. Latest file `dancer-mapping-39`. The desktop app is stopped.
Start: `pnpm desktop:dev`, open `dancer-mapping-39` from the file menu, the agent links by itself.

Needs the owner at the camera:
1. Silks against Lock room: moving silks are learned as room or read as body. Try Lock room on and off with the silks moving, then decide whether silks need their own toggle.
2. Range and box setup on site (several metres): sliders in group "Range and box".
3. Output on a second screen or projector: confirm 30 fps with the editor covered (covered and minimised were measured on one screen).

Open, no owner needed:
4. Idle frame pacing: at 30 fps some frames arrive 50 to 80 ms apart at rest, the same with the window in front (55 to 70 ms) and covered. Not the pacing gate (read, sound) and not switches. Suspects, unmeasured: main-thread work between frames (the depth result delivery, the agent bridge's own calls while measuring, garbage collection). Measure with `longestFrameGapMs` while nothing calls the bridge (it restarts on read, so read once after a long quiet stretch), then with the Depth node bypassed. SPEC T1882b.
5. T1883b: the agent link dropped at the first call when the helper was a day older than the page. Not reproduced with a fresh helper. Workaround: `/mcp` reconnect after pulling or committing bridge changes.
6. T1884b rest: the autosave list as an agent tool; mark which snapshot is the open one.
7. T1885b rest: a component instance switched off by a fading preset still cuts.
8. T1881b: Neural Engine as a choice on the Depth node. T1877b: Core AI and MLX for depth.
9. T1882b rest: a warning for a branch that renders and contributes nothing; a held feedback picture while pruned; cost sums per group and per look.

Tools kept in `scratchpad/dancer-mapping-tools/` (not in git): `loomcall.mjs` (any tool from the shell), `abnodes.py` (frame cost with one node bypassed at a time), `scenes.py` (cost of every scene), `hitch.py` (worst frame gap across switches), `idle.sh` (worst gap at rest). A page reload without touching the window: `touch index.html`.
