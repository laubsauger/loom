# Pom-pom mirror: the music video

Started 2026-12-03 (owner): the figure dances to the owner's own track, cut "stepping fluently through the different
setups", rendered offline "close to what we would expect ... running through our sensor stack". Vertical 9:16 first
(1080x1920, social), a 16:9 edit later as its own camera pass, never a crop. Under 60 s so it can be boosted.

## Song and cut
The track stays out of git. Measured: a constant 87.00 BPM (drift under 6 ms), 16th-note drums. The cut is song
19.103-77.035 s (beats 27-111, 21 bars, 57.93 s): one bar of bass hook, the drop at 21.861, a bass gap 39.10-43.93 with
the riff slamming back at 43.93, then the double-time break. The end flows back into the start when a platform loops it.

## Performance
`public/media/pom-pom-mirror/dances/mv2.glb`, clip `mv` (git-ignored: Mixamo clips may be used in finished work, not
redistributed). Clip time is song time (keys 15.0-78.6 s). Baked by `tools/blender/pom-pom-mirror/retarget.py --choreo
mv2.json`; the edit list holds every move, its steady speed (0.85-1.08x of natural, eased over a beat, flights at 1.0x)
and its pinned accents (the drop, 43.93, bar lines). The owner rejected beat-by-beat warping ("speed ups and slow downs
... too excessive"). The dancer stays inside the WIDE shot's performance area (pelvis x -0.8..+0.8 m, z -1.4..+1.2 m);
re-centring happens only in flights.

## Stages (`presets_stage`, unscoped; the file rests on Room)
- **Room**: the show as dialed in, byte-identical.
- **Night**: black surround, a hard top-back follow spot whose shaft shows in haze, a narrow front-left key, two coloured
  backlights, black vinyl floor with worn glossy patches (figure over background 8.6-17.8 against today's 0.4-5.2).
- **UV**: recall with `presets_blacklight:Black_Light`. A glossy black floor mirrors the glowing figure and catches its
  spill, fluorescent tape lanes and six practical UV tubes give the space, so jumps and lying poses no longer float.
`switch_stage` before `output_stage` has a fixed index, so the stages not chosen are pruned. Night pairs with the Room
mode, UV with Black_Light. Night 106 passes, UV 102 (Long Pom-Pom).

## Shots (`slider_shot`: 0 WIDE, 1 MEDIUM, 2 CLOSE, 3 OTS, 4 LOW)
WIDE 10.4 m back on a 24 degree lens, near-locked, feet always above the bottom UI zone; MEDIUM 3.6 m, knees or waist up;
CLOSE 2.3 m, chest and head, shallow depth of field; OTS behind the shoulder looking downstage; LOW 28 cm off the floor
looking up. Handheld is a sum of incommensurate sines of `time` per shot (about 1 cm sway, 0.3 degree aim, no per-frame
re-roll). Follow shots read the dancer's pelvis, chest and head from `automation_follow`, keys baked offline from the
clip; every new clip needs its lanes re-baked (scratchpad `mv/scene/mv-follow.py`, to move into tools once the pipeline
settles; T2017b would let Mesh File In publish joints instead). Render: `pnpm render <copy> --set slider_shot.value=N`,
about 0.15-0.20 s a frame at 1080x1920.

## Open
Velvet's nap faces `camera_stage`, not the shot camera; `presets_colour` does not reach Night's lamps; a faint violet veil
on UV's lower frame. Engine gaps: T2017b (joint channels), T2018b (spot visibility reader), T2019b (haze in the mirror),
T2020b (Phong mirror tint), area lights T1633b. Looks under fast motion: LOOKS.md (Marshmallow 2026-12-03 row note) and
the looks-motion round in progress.
