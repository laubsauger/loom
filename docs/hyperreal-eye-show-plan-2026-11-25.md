# Hyperreal Eye: hero quality, composable creatures, a multi-screen show

Plan of 2026-11-25 for `projects/hyperreal-eye/`. SPEC rows: §T1835b (umbrella) and §T1836b–§T1849b.
Visual ground truth: `~/Downloads/hyperreal-eye-agent-guide/images/` (original reference, hero crop, flesh crop) and that folder's `README.md` brief.

This is network authoring. Everything below is built in the `.loom.json`, its components and its assets. The one engine change it proposes (§T1849b) is an ask, not part of the plan until the owner approves it.

## 0. Where the network stands (read 2026-11-25)

- `wgsl_hero` is one Custom WGSL · Multi node holding an 89 KB, 1684-line ray tracer. It has a globe, a refracting corneal cap, a carved lid distance field, lashes, and three scene modes (Hero, Binocular, Colony). About 70 sliders feed it, plus 6 preset banks, 4 panels, webcam gaze and a webcam reflection.
- There is one Output at 1920×1080. The network has no audio, no cue list, no post chain (bloom, grade, tone map) and no second display.
- All four texture slots are in use: `movie_tissue_atlas` on `input`, then `wgsl_viewerprobe` (camera plus gaze row), `wgsl_lashbounds` and `movie_character_materials` on `more`. The three extra inputs bind unfilterable at mip level 0. Loom generates no mips anywhere (`mipLevelCount` appears nowhere under `src/runtime` or `src/nodes`).
- Materials are albedo only: AI-generated plates in two embedded JPEG atlases. Every surface normal is derived from albedo luminance. `shadeSkin` takes dx/dy of `lidMap` luminance. The iris `relief` and `crypt` terms compare luminance with neighbouring samples.
- Performance: an offline `pnpm render` of 2 s at 1080p took 0.32 s per frame. That figure includes readback and HEVC encode, so it is not a GPU number. Live GPU frame time has not been measured yet, and the show architecture depends on it (§T1836b).

## 1. Why the reference reads as an eyeball and ours does not

Colours below are mean sRGB 8-bit values from same-region crops (`ffmpeg crop,scale=1:1:flags=area`).

| Aspect | Reference | Ours (`preview-natural`, `preview-living-mass`) | Cause in the network |
|---|---|---|---|
| Globe exposure | The globe bulges past the orifice rim and about three quarters of its frontal disc shows. The lips wrap around a ball. | The almond aperture shows a band of the sphere. The ball sits back in the socket. | The aperture is an anatomical eyelid and the globe is recessed. Little curvature is visible, so little shading change is visible. |
| Sclera form | Lit side 216,160,136 (peach). Shadow side 130,46,32, with R/G 2.8 (blood under the conjunctiva). | Flat 160,132,116 on both sides, R/G 1.2. | Wrap diffuse on an ivory base. No path-length absorption at grazing angles and no red terminator. |
| Vessels | A dense crackle network covers the whole ball, with thick vessels toward the periphery. | Sparse branches on near-white. | Only atlas vessels, weighted by `veinDensity`×`scleraRedness`. No network at capillary scale. |
| Highlight | A large window reflection on the globe, clipped to white. It sells both wetness and form. | A small, faint catchlight. | Fresnel 0.022 × softbox peak 18 × `highlightIntensity` 0.8 gives about 0.3 linear at normal incidence. There is no bloom. |
| Iris | Distinct zones: a thick dark limbal ring, grey-blue stroma, an orange collarette, a big pupil with depth. Fibres are low contrast. | High-contrast hairy fibres from edge to edge. The pupil is a flat black disc. It reads as a decal. | One refracted sample plus one rear sample. Relief comes from albedo. Limbal weight is 0.19. No caustic and no pupil depth. |
| Flesh | Lacquer-gloss lips. Highlights break into streaks along every furrow. | Matte. | Skin specular ×0.35×0.86 and wet film ×0.002. No roughness map, no clear coat, bump from albedo. |
| Grade | High contrast, crushed blacks, saturated reds, pale porcelain skin, red drips. | Mid contrast, brown. | No post chain after `wgsl_hero`. |

**Are we missing normal and bump maps?** Partly. The network does have bump, but it is derived from albedo luminance. The AI plates have shading baked in, so "dark means deep" is wrong about half the time, and the result looks like an embossed photo. The fix is delit albedo plus a separate height, roughness and cavity map per plate, and parallax occlusion for the iris (§T1839b, §T1841b). The biggest wins, though, are globe exposure, form shading and specular (§T1837b, §T1838b). Maps alone will not make the eye read as an eyeball.

## 2. Hero quality pass

Judge each step from a clip beside the reference at the same framing, never from a single still. Do not darken a reference-matched material to fix lighting. Fix the light.

1. **Measure (§T1836b).** Attach a tab and record `frameGpuMs` for the hero at 1080p and 2160p, with lashes on and off, and for Binocular and Colony with 7 eyes. That table sets every budget below.
2. **Globe form (§T1837b).** Add a `proptosis` parameter (globe pushed forward through the rim) and scleral exposure. Use a peach-pink sclera base. Add absorption that grows with path length toward grazing angles, so the rim goes deep red. Add a red shift at the terminator and rim occlusion where the orifice meets the ball. Target the reference values in section 1.
3. **Specular and post (§T1838b).** Make the tear film reflect an HDR softbox with a peak around 30–60 linear and roughness around 0.03. Add a cool rim light to outline the ball. After `wgsl_hero`, chain the library's Bloom Pyramid, a tone map and a grade that keeps reds saturated while crushing blacks.
4. **Iris depth (§T1839b).**
   - Build a height field from procedural zones: crypts go down, the collarette ridge goes up, plus contraction furrows and the limbal ring. Multiply it by a high-pass of the atlas.
   - March it with 8–12 parallax steps along the refracted ray, with self-shadowing from the key light.
   - Add the corneal caustic, a bright crescent on the side away from the key, and limbal darkening.
   - Give the pupil depth, a faint red retro-reflection, Purkinje III/IV glints and a pigment ruff.
   - Add an option for a smaller iris, so more sclera shows.
5. **Bloodshot (§T1840b).** Layer a procedural crackle network (Voronoi F2−F1, domain-warped) over the atlas vessels at two depths: a deep, blurred layer and a sharp superficial one, both under the tear film. One `bloodshot` macro (0..1) drives density, width, periphery bias and redness.
6. **Material data atlas (§T1841b).**
   - Pack one RGBA data texture per plate set: height, roughness, cavity and mask. Delight the albedo by frequency separation.
   - Free a slot by appending the lash-bounds rows to `wgsl_viewerprobe`'s texture.
   - Replace the luminance-derived normals in `shadeSkin` and in the iris.
   - The tool that makes the maps is the owner's choice. See section 6.

## 3. Composable creatures

Compose with component instances and parameters, never with copies of the shader. All instances of one component share its WGSL, so one edit reaches every eye.

- **Hosts (§T1842b).** The ray tracer gets host modes: `eyelid` (today's), `lips` (the reference), `slit` or wound, `pore` or nostril, and `wall`. A host is an aperture curve set, a rim profile (thickness, eversion), a material plate and a wetness value.
  - Lips are the hero host: an everted, thick rim, vertical furrows, a lacquer clear coat, dark mucosa inside, and the globe standing proud of the rim.
  - Build the lips from the reference layout. Do not dress the eyelid up as lips.
  - The lips need a new lip plate and its height map.
- **Creature component (§T1843b).** `HyperrealEye` wraps the shader with show defaults and exposes about 20 parameters: host, iris preset, bloodshot, stare, gaze target in venue coordinates, sync group, seed, render scale. The seed varies the iris roll, the vessel layout and the rig phase, so seven instances are seven individuals.
- **Flesh wall and drips (§T1844b).** Generalise Colony into a 2D wall: N orifices on one continuous skin. The skin is pale porcelain with pores and wet folds, and each instance has its own orifice list. Drips are capsule distance fields growing down from lip rims: glossy red, with a bead at the tip. A cue resets them.
- **Texture budget.** The current slot plan is the albedo atlas, the camera/gaze/lash data, the character atlas and the new data atlas. Small eyes will alias until §T1849b or a pre-filtered small-atlas variant exists.

## 4. The show

### Screens and render roles (§T1847b)

**Scope change, owner 2026-11-26.** Distribution, per-machine rendering and routing to surfaces belong to studio-manager (`~/work/code/sentient-studio`). Treat that layer as already in place, and build no routing in this project. Here, the network exposes a surface contract as top-level parameters that `--set` or OSC can drive: role, surface size and aspect, venue pose, seed, scene, shared gaze target and sync clock. The rest of this section records the original design, kept as input for the studio integration.

There are 5–6 projection screens of mixed aspect ratios and 7 gallery screens. Rendering 13 independent ray-traced eyes is not the plan. Each screen takes one of three render roles:

- **Hero.** One full-quality raytrace at the resolution of the largest screen.
- **Wall.** One flesh-wall canvas laid out in venue coordinates across the projection screens. Each screen shows its slice, so a creature can span screens and the wall stays continuous across the gaps.
- **Gallery.** One tile sheet in a single pass: 7 cells, each with its own seed, host and iris, at roughly 720p per cell.

Each canvas is sliced with Tile Crop or Fit, then keystoned with Corner Pin or Grid Warp. Each slice leaves through a Window Out per display, through one large Window Out into a hardware splitter, or over NDI/Syphon to another machine.

A **venue map** holds every screen's position, size, aspect and rotation. Gaze is expressed in venue coordinates, so every eye can look at the same physical point: the performer, the crowd, or a sweep across the room. Fed by a camera and Pose, the eyes follow the DJ.

The budget at 60 fps is 16.7 ms. Each role sets its own render scale (0.6–0.75, upscaled under grain). A scene that is not on screen is structurally off: Layer bypass or Switch prunes it from the plan. It is never hidden behind uniform gates (§T1718b).

### Behaviours (§T1845b)

Each behaviour is one macro parameter from 0 to 1, so cues, pads and audio can all drive it. The rig stays deterministic in the shader, and the event parameters come in from expressions.

- **stare:** the lids retract until sclera shows above the iris, the pupil goes pinpoint or blown, blinking stops, the gaze locks on and a micro-tremor starts.
- **scan:** darting search saccades.
- **startle:** the lids snap wide and the pupil constricts.
- **blinkWave:** a blink travels across the venue's x axis.
- **twitch:** the lids flutter.
- **rollBack:** the eyes roll up until only whites show.
- **crossEye**
- **dilateBlowout**
- **closeCascade:** the eyes close one after another.

### Audio and glitch (§T1846b)

Live input feeds MusicFeatures (beats, levels, form, tempo). The component is already in the library. Every reactive parameter rests low and swings, and the set keeps a floor so it has dynamics (§V477, §V790).

- The kick constricts the pupil in a pulse and throbs the globe and flesh.
- Onsets raise the probability of a saccade. Not every hit moves the eyes.
- A build ramps the stare: the lids retract, the pupils dilate and blinking is suppressed.
- On the drop, every eye on every screen snaps to the audience at once. They hold for 2–4 bars, then scatter.
- High frequencies drive the micro-glitch amount.
- In a breakdown, slow blink waves cross the screens.

The glitch stack runs as post: RGB split, slit-scan, block displacement, stutter (a Cache retrigger) and tear. Onsets trigger it and the cue sets its scale.

### Set and operator (§T1848b)

The cue list has seven scenes:

1. **Awaken:** a skin slit opens on the hero screen while the gallery shows closed lips.
2. **Watcher:** lips host, wandering eyes, an occasional shared glance.
3. **Wall:** the flesh wall spans the projection screens.
4. **Bloodshot build**
5. **Stare drop**
6. **Rupture:** glitch, split and binocular.
7. **Close cascade with drips**

The panel holds GO, stare, blink and glitch pads (MIDI), master intensity, audio gain and blackout. The rehearsal gate is a full set run that holds 60 fps, with no hitch and no recompile on any cue.

## 5. Phases and gates

| Phase | Rows | Gate |
|---|---|---|
| P0 measure | §T1836b | A budget table exists |
| P1 hero look | §T1837b–§T1841b | Clip contact sheet beside the reference. The sclera hits the section 1 values and the highlight clips. |
| P2 hosts and component | §T1842b, §T1843b | Lips host clip beside the reference crop. Seven seeded instances read as seven individuals. |
| P3 wall and gallery | §T1844b, §T1847b | Venue-map slices line up across screens. Measured frame time is within budget. |
| P4 behaviours and audio | §T1845b, §T1846b | Clip under a real track. Rests low, swings, has dynamics. |
| P5 set | §T1848b | Full run: 60 fps hold, no hitch on any cue |

The look network (`hyperreal-eye.loom.json`) stays the look-development bench. The show becomes a second network that imports the creature component.

## 6. Open questions for the owner

1. **Hardware.** One machine or several? How many physical outputs, and are hardware splitters available?
2. **Screens.** The list of screens with resolution, aspect and position (a sketch is enough).
3. **Engine work.** May §T1849b (mipmapped, filterable extra inputs on Custom WGSL · Multi) be built?
4. **Maps.** Which tool makes the height, roughness and cavity maps (Substance Sampler, DeepBump, an in-house pass)? Who generates the lip and porcelain-skin plates?
5. **Audio and control.** The live audio source, and whether there is a MIDI controller.
6. **Scope.** A whole set, or one scene inside a VJ set?
