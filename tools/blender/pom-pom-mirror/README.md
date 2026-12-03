# Pom-pom mirror fixture (T1887b)

A rigged, animated stand-in for the live tracked body: the bare CC0 MakeHuman body (MPFB, the
on-nothing human, see `tools/blender/on-nothing/README.md`), one mesh, one skin, one 16 s clip
named `loop`. Nothing is downloaded and MPFB is not needed at build time: the script reads
`renders/on-nothing/assets/mpfb-male-casual.blend`.

## Build

```bash
B=/Applications/Blender.app/Contents/MacOS/Blender
$B --background --factory-startup --python tools/blender/pom-pom-mirror/build.py -- \
   --human renders/on-nothing/assets/mpfb-male-casual.blend \
   --out public/media/pom-pom-mirror/fixture.glb \
   --sheet renders/pom-pom-mirror/fixture
```

Writes `fixture.glb`, `fixture-joints.json` beside it and, with `--sheet`, the contact sheet
(`sheet.png`, `row1..5.png`, `tiles/`). About 20 s. `--verts N` changes the vertex target
(default 18400). The build is deterministic: the same inputs give the same bytes.

## Verify

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/verify.py -- \
   public/media/pom-pom-mirror/fixture.glb
```

Reads the GLB alone and skins it with numpy (Blender only lends its Python): counts, clip
name and key rate, lowest vertex over the clip, planted soles, the hard stop, the loop seam,
the landmark indices. Prints PASS or FAIL per line.

## What the file holds

- Metres, +Y up, the figure faces +Z, its left is +X, soles on y = 0, height 1.75 m.
- POSITION, NORMAL, JOINTS_0, WEIGHTS_0 (four influences). No UVs, no colours, no material,
  so no vertex is split: the GLB's vertex order is the mesh's.
- 53 joints, the MPFB `game_engine` rig. Yaw is on `Root`, translation on `pelvis`.
- `loop`: 481 keys at 30 fps, key 480 repeats key 0.

## The loop

Beats, frames and seconds are in `fixture-joints.json` under `beats`, and in `BEATS` in
`build.py`. The motion is authored in `KEYS` as channels (pelvis, spine, head, wrist targets,
foot stances), interpolated with a monotone cubic that is flat across a hold, and solved to
bones by two-bone IK in `Rig.pose`. Frames 180 to 190 are the quick half-turn: every channel
runs on `u^1.7`, so the body is at its fastest on the last step and still on the next.

## fixture-joints.json

`joints` is the skin's joint table (index, name, parent, rest head). `landmarks` gives, per
landmark, the index of the nearest vertex as exported (`vertex`), and `across`: a second
vertex whose midpoint with the first is the joint centre (`acrossMidError` says how close),
with `radius` half their distance. `planted` lists the frame spans in which each foot is down.

## Mixamo dances and a stress reel on the fixture (2026-12-03)

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/retarget.py -- \
   --mixamo <folder of Mixamo FBX clips> --set stress \
   --out public/media/pom-pom-mirror/dances/stress.glb --sheet renders/pom-pom-mirror/dance/sheets
```

`--set dances` (Thriller 2/3/4, Hip Hop, Twist, Wave) or `--set stress` (roundhouse, back flip, crescent
kick, cross jumps, jump, uppercut hit, dive roll, flying knockdown); the clip lists are `SETS` in the script.
Writes one GLB per set with the fixture's mesh, skin and node table copied byte for byte from `fixture.glb`
and only the animations new: one clip per source at 30 fps, named by its slug, plus `reel` (all of them in a
row, each starting where the last ended, 0.3 s blends), and a `.json` beside it (sources, scale, centring
shift, the reel's segment times). About 5 s a set, deterministic; it never overwrites a file. Mixamo clips
may be used in finished work but not redistributed, so the output stays in the git-ignored `dances/` folder.
How the retarget works (rest alignment, leg and arm IK, the torso lean, the floor) is at the top of the
script. `--sheet-only FILE --sheet DIR` redraws the contact sheets (3/4, side and arms rows per clip).

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/motion.py -- \
   --fixture public/media/pom-pom-mirror/fixture.glb --out renders/pom-pom-mirror/dance/numbers.txt \
   public/media/pom-pom-mirror/fixture.glb public/media/pom-pom-mirror/dances/stress.glb
```

The checks: the body's identity with the fixture (POSITION, NORMAL, JOINTS_0, WEIGHTS_0, indices, inverse
bind matrices, nodes), and per clip, skinned as Loom skins it, the floor (penetration, planted float, foot
slide), airborne time, roam, speeds and accelerations of hands, feet, head and pelvis, the pelvis' angular
speed per axis, and what a portrait frame must hold. The fixture's `loop` is the baseline.
`--area cx,cz,hx,hz,from,to` also reports how long the pelvis stays outside a performance area.

A performance on a song's timeline (the music video's `mv3.glb`, clip `mv`):

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/retarget.py -- \
   --mixamo <folder of Mixamo FBX clips> --choreo <edit list .json> [--centre 0,-0.6] \
   --out public/media/pom-pom-mirror/dances/mv3.glb
```

bakes ONE clip whose time is the song's time. The edit list names each move's clip, its start (song
seconds), its blend and its anchors (source seconds pinned to song seconds: a dance beat onto a beat, a
jump's touchdown onto a hit, the flight left at 1.0x), the performance area and the windows the body may be
re-centred in (jump flights). The `.json` written beside the GLB is the edit list plus what each move
became (source range, speed); it can be fed back to `--choreo` to bake the same clip again.

## Attached shapes: leaves and scales (T1893b)

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/attachments.py -- \
   --out public/media/pom-pom-mirror
```

Writes `leaf.glb` (objects `leaf_a`, `leaf_b`, `leaf_c`, 180 triangles each) and `scale.glb`
(`scale_a` hollowed a little across its width for the torso and head, `scale_b` hollowed deeper for a
limb, 160 triangles each). About 2 s, no inputs, no random numbers.
Every piece is a closed solid: an upper face, an under face and a rounded rim, smooth-shaded. A leaf is
0.025 of its length thick at the midrib (2.9 mm at 11.5 cm) with a short round stem; a scale is a nearly
flat tongue 0.02 of its length thick (2.3 mm at 11.5 cm) with a faint ridge down its middle. The hinge
kernels' `thick`, `cup`, `cupLimb` and `halfWidth` parameters state these proportions (they are what a
piece is laid on its neighbours by): change the mesh and change them together.
Every shape has its hinge at the origin, its length 1 along +Z, its width along +X and its upper
face toward +Y, so a Geometry in Instances mode (Shape: Mesh, a Mesh File In with Select set to
one object and Frame: Object) draws it with Size as its length in metres and an `orient`
quaternion built from the frame (width, face, length). The outline is the mesh's own edge.

## Stage sets

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/set.py -- \
   --out public/media/pom-pom-mirror/set.glb
```

Writes `set.glb` (80 KB, about 1,000 triangles, no inputs, no random numbers; every object a white
dielectric material with its network material's roughness, see `MATERIALS` in `set.py`): the set pieces of the
three stage designs in `projects/pom-pom-mirror/STAGE.md`, one object each, picked by a Mesh File
In's Select. `a_cove`, `a_row`, `a_blade`, `a_bladeback` (the cove, its ground row, the light
blade's face and housing); `b_wall`, `b_fins`; `c_drape`, `c_plinth`, `c_ring`. Metres, +Y up, the
figure at the origin facing +Z, the floor at y = 0 (the floor itself is a grid in the network).

## Soft shell: the Inflated Suit (and the Marshmallow)

The inflated suit as SEPARATE BALLOONS (`suit-pieces.glb`, object `suit`, 22,042 vertices, owner's notes
of 2026-12-02: one continuous shell filled the armpits and crotch and stretched into webs between the
limbs): nine closed pieces of genus 0, one after another in the file (trunk with neck, upper arms,
forearms, thighs, calves), each an offset of 6 to 20 cm over its OWN part of the skin, cut where the
next part's skin is nearer (plus a 3 cm overlap, its rim rounded over 3 cm), so neighbours press into
one another at a joint and nothing joins one limb to another. Each tapers to nothing into the true neck,
wrists and ankles; the head, hands and feet have no piece. u is the piece (one capsule bit; the trunk
3), v its part, plus 0.25 where the vertex lies more than 5 mm inside another piece at rest:

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit.py -- --profile pieces \
   --cell 0.012 --smooth 20 --smooth-final 10 --voxel 0.02 \
   --out public/media/pom-pom-mirror/suit-pieces.glb
```

Its pin (`suit-pin.glb`, object `pin`, 30 triangles): a round-capped cylinder in units of its diameter,
its root at y = 0, its tip at y = 1.5, drawn once per pin as a mesh instance:

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/pin.py -- \
   --sides 6 --rings 2 --height 1.5 --out public/media/pom-pom-mirror/suit-pin.glb
```

Where the pins stand (`suit-pin-rows.glb`, object `pin_rows`, 59,184 pins): in rows along the streamlines
of the pins' whorl flow on each piece at rest (evenly spaced streamlines, rows 11 mm apart, a new row
wherever two fan more than 0.9 of that apart, a pin every 9 mm along a row, single pins in what is left),
each pin's POSITION its seat (shell triangle, two barycentric weights), not a place. It prints each
piece's widest bare place in pin spacings (1.83 here); `--measure FILE` reports that for an existing file:

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_pins.py -- \
   --spacing 0.011 --along 0.009 --out public/media/pom-pom-mirror/suit-pin-rows.glb
```

The suit as RODS (2026-12-02, the owner: "made up of cylinders ... poking up from the skin"): the pieces
above are the invisible envelope; each rod runs from the skin to it. The rod (`suit-rod.glb`, object `rod`,
24 triangles: a unit cylinder, root at y = 0, flat top at y = 1, scaled per axis by its instance) and where
the rods' tips sit on the envelope (`suit-rod-tips.glb`, object `pin_rows`, 36,960 tips, as above but none
where a piece lies inside another at rest):

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/pin.py -- \
   --rod --sides 8 --out public/media/pom-pom-mirror/suit-rod.glb
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_pins.py -- \
   --spacing 0.011 --along 0.009 --skip-hidden --out public/media/pom-pom-mirror/suit-rod-tips.glb
```

Where the rods stand ON THE SKIN (`suit-rod-roots.glb`, object `pin_rows`, 43,253 roots): rows along the
whorl flow on the fixture's rest skin, denser where the shell stands far out (a root every
Spacing x sqrt(r / (r + L)), r the limb's radius, L the inflation) so the tips land evenly on the outer
shell; each written as a seat on the pieces shell whose rest anchors meet at the root, with its way out
at rest (the skin's normal smoothed over 4 cm) as NORMAL:

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_roots.py -- \
   --spacing 0.0095 --along 0.0078 --out public/media/pom-pom-mirror/suit-rod-roots.glb
```

The earlier one-skin inflated suit (`suit-inflated.glb`) is still built by the same script with
`--profile suit --cell 0.012 --smooth 20 --smooth-final 10 --voxel 0.02 --cleft 0.05`.

Since 2026-12-03 the suit's outer shell is that one faired round the knees (`suit-inflated-knees.glb`, the
same 12,478 vertices, triangles and own-limb masks: behind each knee the offset met itself in a crease),
and the roots are PLACES on the rest skin, each tied to the skin round it by the network's own binding
(`suit-rod-roots-skin.glb`, 43,966 roots, NORMAL 0 a pad), spaced by how far their tips measurably spread
on that shell rather than the cylinder model (seats on the pieces shell could not stand where thigh meets
calf, which left a ring without rods round each knee):

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_fair.py -- \
   --shell public/media/pom-pom-mirror/suit-inflated.glb --iterations 40 \
   --out public/media/pom-pom-mirror/suit-inflated-knees.glb
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit_roots.py -- \
   --spacing 0.0108 --along 0.0089 --rest-roots --even-on public/media/pom-pom-mirror/suit-inflated-knees.glb \
   --out public/media/pom-pom-mirror/suit-rod-roots-skin.glb
```

The Marshmallow's shell (`marshmallow-shell.glb`, object `marshmallow`, 10,304 vertices, 8 to 14 cm thick):

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit.py -- \
   --profile marshmallow --voxel 0.024 --out public/media/pom-pom-mirror/marshmallow-shell.glb
```

an offset surface at a thickness per body part (`OFFSETS`), so the fingers fuse into a mitten and the
armpits, crotch and chin fill; smoothed, remeshed to about 2 cm edges, the trunk faired with a 9 cm kernel.

The show uses `marshmallow-shell-cleft.glb` since 2026-12-03 (10,596 vertices): the same shell with slots
between the trunk and each arm below the shoulder and between the legs, so a raised arm no longer pulls the
filled armpit out into a web (about 4 minutes):

```bash
$B --background --factory-startup --python tools/blender/pom-pom-mirror/suit.py -- \
   --profile marshmallow --voxel 0.024 --cleft 0.15 --clefts 0-1,0-2,3-4 --arm-cleft-top 1.30 \
   --out public/media/pom-pom-mirror/marshmallow-shell-cleft.glb
```

`--clefts` names the sides kept apart by `inflated_field`'s crease (0 trunk, 1 and 2 the arms, 3 and 4 the
legs); above `--arm-cleft-top` (metres, groom frame) a trunk/arm cleft stops, so the shoulder stays one round
mass and only the armpit is slotted.
(The first, smooth suit, `suit-shell.glb`, came from this script's `suit` profile before 2026-12-02's
inflated one; it is in git history.) Every shell is one closed, consistently wound skin of genus 0, about
2 minutes, no random numbers. In the groom frame, so a kernel binds it to any body through `canon`. TEXCOORD_0 is data,
not a texture: u the vertex's own limb colliders (13 bits, the strip solver's capsules), v its body
part. The script checks the skin is closed and outward and prints its counts, volume and thickness.
Read by `kernel_suit_bind` and `kernel_suit` (and the Marshmallow's twins) in the show (NEXT-LOOKS.md
sections 9 and 10).
