# Pom-pom mirror: the looks and where each stands

One file: `pom-pom-mirror-show.loom.json` holds the stage once and every look as a branch that the
`presets_looks` bank switches; a look that is not shown costs no pass. A look's mode bank (`presets_cables`,
`presets_voxels`, `presets_ribbons`, `presets_silk`, `presets_crumble`, `presets_suit`) is scoped to
`presets_looks` (T1959b): recalled under another look it shows nothing and is remembered for when its look returns. The operator steps through looks
from `panel_operator` (GO, BACK, or a look's button). Work happens in this file and nowhere else: the
separate per-look files were retired on 2026-12-01 (owner: "the show is the one we should work in"); they
are in git history before that date. State as of 2026-12-01. "First version" means it runs and has been looked at, not that it is accepted.

| Look | Where | State |
|---|---|---|
| Long Pom-Pom (default) | preset `Long_PomPom` | The owner: "a good direction". Open: lighting, strand realism (curves, soft coverage, deeper shading), scene too bright |
| Combed Fur | preset `Combed_Fur` (values below) | Reworked 2026-12-02: lies down the body along the comb (lift 0.12, droop 0.2, hold 200 over half the strand, bend 60), 8 cm, short at hands and feet (no cuffs or mitts), tight locks (clump 0.65), dark roots, highlight across the strands (Hair roughness 0.32, Specular 0.4). Settles about 0.3 s after the hard stop; 15.9 ms. Open: a little fuzz on the forearms and hands, white glints on single strands at the stop |
| Velvet Pile | preset `Velvet_Pile` | Reworked twice on 2026-12-02 after an independent critique ("blue sandpaper"): now a smooth velvet SURFACE: `material_velvet` (Material WGSL, PBR with Sheen 0.45 and Wrap 0.3: deep blue face-on, a soft lavender rim toward the silhouette, no glossy highlight), slow crushed-nap patches painted on the rest pose by `kernel_velvetskin` (pile direction and crush per vertex), and fuzz fibres (`kernel_nap`, 7 mm) drawn only where the surface is edge-on to `camera_stage`, leaning against motion. Speckle 15-18 to 0.5; rim 2-2.3x the interior; 8.9 ms (was 14.6). Open: the rim shows only on the key side (the Charlie sheen gives nothing for lights behind the surface), the fuzz reads as a 1-2 px outline, the anatomy shows through (costume base in progress) |
| Leaves | preset `Leaves` | Reworked 2026-12-02 to the owner's reference ("too overly curly ... maybe tweaking on its hinge dynamics") and the critique (wraps flat in the turn, never settles): each leaf is a nearly rigid lance blade swinging as a pendulum about its hinge (Hold 150, about 2 Hz, Damping 8, speed-squared drag), resting down and out with a Splay stop that keeps it at least half its rest angle off the skin, Carry 0.15; flutter only on the last third, small twist, a slow travelling gust; narrow lance shapes (aspect 7.5) with a gentle arc, yellow-green to olive with about 5 % magenta-pink leaves. Blade bend in the turn p95 249 to 21 degrees; rest frame difference 2.09 to 0.53 (pom-pom 0.32); ~7 ms. Open: thinner and less bulky than the reference, leg tiers read as regular skirt lines, the crown is a pineapple tuft, no leaf-leaf collision; lower `damping` on `kernel_leaves` for a livelier coat |
| Scales | preset `Scales` | Rebuilt 2026-12-01 as paillettes after the owner ("very stiff ... should feel like paillettes"): 2,784 thin oval plates in half-offset rows, each a damped pendulum about one hanging point, lying on the row below at rest, flipping on a hard stop; 70 % lacquer, 30 % angle-shifting foil, darker back; +0.5 ms. Open: fringe-like under a raised arm, dark backs showing under the thighs in a crouch, all-or-nothing flashes under point lamps. Since T1960b the plates swing clear of the skin (plates inside with the hinge outside 11 to 3 a frame), still flipping on a stop; the look builds the shared skin field (+0.6 ms) |
| Crumble to Dust | preset `Dust`, modes in `presets_crumble` (patches, top-down) | The owner: "the closest to what I want". Reworked 2026-12-02 after the owner ("the restore feels very disconnected", thicker skin, toes): the rebuild is tied to its grains: a `reveal` value trails the progress by the grains' flight, each grain leaves the pile (or the air) and flies, like the fall played backwards, to the exact place it came from, following the body, and that place shows on the frame it lands (places shown with no grain within 3 cm 94 % to 0.1 %); grains are born where the surface vanishes with the surface's velocity; the shell is twice as thick on torso, thighs and upper arms (7 to 14 mm, inward, the outer skin is the body, toes kept), the inner wall the paint's own duller colour. Open: with all 480,000 grains alive the GPU frame is 40-42 ms (over 30 fps; intact 13 ms) (§T1985b), the reform ends about 0.6 s later, grains in flight form a body-shaped cloud 0.3 s ahead of the surface, raised arms rebuild at their reference-pose height |
| Spheres | preset `Spheres` (cue 7), paints in `presets_spheres` (Glass default, Carnival) | Glass paint added 2026-12-02 to the owner's reference (`handoff/references/spheres-reference.png`): 1-2 cm satin chartreuse spheres with a tenth white and grey, and twelve teal glass spheres 11-22 cm sitting proud on head, shoulder, chest, hip, thigh and shin, half holding seven green and teal balls that ride inside; the glass spheres have their own capped spring, swing up to 9 cm at the stop and shove the small ones aside. Carnival is the earlier colourful paint. Neighbour search through the kernel grid (T1946b). 7.3-7.5 ms. Open: the glass refracts the busy yellow pack behind it, glass needs a hand-built Surface and an additive glint draw (§T1982b, §T1983b), two armpit spheres ring about 3 mm at rest |
| Box Voxels | preset `Voxels` (cue 8) | Built 2026-12-02 (NEXT-LOOKS §7, V1): the body quantised into world-grid rounded cubes (cell 2-8 cm, default 3.5) with 15 % hysteresis, one cube per occupied cell elected from 24,000 body samples, a lag that grows toward the hands and a trail of shrinking cubes where the body left; paints Dressed and Plaster (`presets_voxels`), dielectric since B311 (the cubes rendered as dark rough metal before); no flicker at rest; 5.2-5.5 ms. Open: the figure narrows for about 0.3 s in a quick turn (lower Lag), soft floor shadows hide the cube steps, a 24-36 ms first frame on switch-in |
| Satin Ribbons | preset `Ribbons` (cue 9) | Built 2026-12-02 (NEXT-LOOKS §3) with the cloth strip solver `kernel_strips_ribbons` (XPBD, 24 substeps at 30 fps, stretch/shear/bend/twist, limb capsules from the landmarks, floor, pay-out and two-pin options for Silk and Cables): 360 ribbons 2.5-4 cm wide and 0.4-0.9 m long from shoulders, upper back, upper arms and hips, satin by the Fibre lobe plus Sheen with a duller back; paints Crimson, Midnight, Emerald; mean stretch 0.7 %; 7.1 ms. Open: brief snags across a limb in the quick turn, no ribbon-ribbon contact, a few points inside a capsule where the skin lies inside it |
| Long Filaments | preset `Filaments` (cue 10) | Built 2026-12-02 (NEXT-LOOKS §2): 1,200 strands of 40 points (back 1.5 m pooling on the floor, front 0.75 m, none on face, hands, feet) on a copy of the fur's guide solver with Coulomb friction against the limbs and a floor that holds a pool, drawn as round Lines under Material · Hair; length within 0.8 %, settled about 1 s after a stop; 8.5 ms; panel length, density, thickness, stiffness, damping. Open: pinched strands sit 5-20 mm inside a limb stand-in where capsules overlap (T1955b), pooled ends stay put in a crouch, a strand with its tail on the floor pulls taut when its arm lifts. REWORKED 2026-12-02 after the critique ("straw curtain, birdcage in the crouch") and the owner's reference (springy curved strands flaring out): each strand has its own curved rest shape (lift, arc, outward flare, sideways wave) held by a stiff damped bend with a softer tip, floor points slide (friction, no pin), lengths mostly knee to shin with 20 % trailing to the floor, a thinner front; in the turn the strands burst outward and settle into a dome. Crouch straight bars 7 to 1, tips on the floor 34 to 10 %, front coverage of the torso 84 to 60 %; 7.9 ms. Open: settles in 0.5 s (brief asks 1.5-2.5 s), the back reads as a dense dome, no iridescent material yet |
| Silk | preset `Silk` (cue 11) | Built 2026-12-02 (NEXT-LOOKS §4, pay-out): 8 silk panels 0.18-0.28 m wide sewn on seams (shoulder blades, upper arms, forearms, back of the hips) on the strip solver with a pin per column; fast movement pays cloth out (2 m per m/s above 0.6 m/s, up to 2.4 m), 1.5 s of stillness reels it back to 0.35 m; sheen and light through the silk; paints Jewel, Flame, Pearl; 5.1 ms. The edge flap at rest is fixed (T1960b: holds about 5x calmer). Open: hip panels stretch over 3 % on the thigh capsule, falls in about 1 s rather than floating 2-3 s, reel-in barely shows in the fixture's short holds |
| Cables | preset `Cables` (cue 12), modes in `presets_cables` | Built 2026-12-02 (NEXT-LOOKS §5): HANGING (default) 40 heavy rubber cables 16-24 mm with metal plugs, swept tubes on the strip solver with one pin, length 0.4-2.2 m paid out at the root, lying and sliding on the floor; TETHERED 80 yarn threads from the body to anchors on the floor arc and the cove, both ends pinned, tension pay-out, Lines under Material Hair. Stretch 0.6-1.5 % mean; 5.1 / 5.5 ms. Hanging cables collide with each other since T1976b (crossings 1,647 to 81 a frame, +0.5 ms). Open: tethered threads still pass through each other, 15 % stretch on one cable for a frame at the hard stop, short cables stick out like a fringe. REWORKED 2026-12-02 after the critique ("weightless spaghetti"): the turn yanked short cables off the floor and nothing damped bending; now default length 2.0 m, Even 0.06, Inner Damping 30, Floor Friction 4 and a static Floor Grip 0.9 (hanging kernel only): ends' rise after the stop median 0.83 to 0.26 m, writhing in the hold 100 to 27 mm/s, floor creep 2.4 to 0.36 mm/frame. Open: short lengths still fly out in a fast turn, the long swing is still decaying at 15 s, pools lie as spokes from the feet |
| Balloon Cluster | preset `Balloons` (cue 13) | Rebuilt 2026-12-02 to the owner's reference (`handoff/references/balloon-cluster-reference.png`): one puffy mass over the torso, upper arms and thighs to 9 cm above the knee (knots stand up to 6 cm off the skin so lobes stack in depth), a hem of smaller darker lobes, the head its own round cluster of small navy lobes; forearms, hands, shins and feet bare on a white glossy mannequin-material body (`geometry_balloons_body`); rounder latex lobes (egg 0.78), squash bulging sideways; 231 outer and 531 filler lobes; studio colourway Chalk; 6.3 ms. Collides with capsules, not the skin field (the skin field rang 5-7 mm against bare hands and face, §T1984b). Open: lobes pinned between body parts in the crossed-arm hold overlap, one lobe pops 2 cm rising from the crouch |
| Inflated Suit | preset `Suit` (cue 14) | Rebuilt 2026-12-02 to the owner's reference (`handoff/references/inflated-suit-reference.png`: "a way more interesting and 3d material / surface"): a new shell `suit-inflated.glb` (12,478 vertices, `suit.py --profile suit`: a signed offset with a thickness profile along each bone) bulging thighs 16-20 cm, calves 13, upper arms 14, trunk 11-13, pear-shaped and tapering to the true ankles and wrists, the true body drawn gold at head, hands and feet; 37,430 short gold pins (`kernel_suit_pins`, Lines 2 mm by 1.6 cm, one per triangle centre and vertex) leaning along a flow of 54 whorls in the rest frame so the pattern rides the body, tips trailing on a 14 Hz spring, polished gold on a dark satin base; the soft shell solver as before (volume 98.8 % at rest, 81 % in the crouch hold). 7.4-7.9 ms. Open: in the crouch the lifted calf folds through the thigh as a dark inside-out plate (no self-contact), overall darker than the reference's bright gold, a crease between buttocks and thighs |
| Marshmallow | preset `Marshmallow` (cue 15) | Built 2026-12-02 (NEXT-LOOKS §10) on the Suit's solver with only parameters changed: a thicker shell (8-14 cm, `marshmallow-shell.glb`), bulk 1.2 Hz, damping 0.85, sag 0.2; pastel bands round each limb and the torso, matte with wrap and sheen. Settles 0.9 s after a hard stop against the suit's 0.43 s, lags up to 32 mm with one small overshoot; volume 94-97 % on the live take; about 6 ms. Open: a raised arm still stretches the armpit, the two skins cross where limbs press; §10's two-ring shape matching skipped because the settle and lag targets are met without it |
| Paper Snippets | preset `Snippets` (cue after Marshmallow) | Built 2026-12-02 from the owner's reference (`handoff/references/paper-snippets-reference.png`; NEXT-LOOKS "Third sprint: Paper Snippets"): 5,960 paper cards 3.2-4.2 cm (straight 60 %, jagged cut 40 %, `snippets.glb` from `tools/blender/pom-pom-mirror/snippets.py`) stuck by their top edge in half-offset rows over head, torso, arms and legs, splayed 0.55 rad at rest, on a copy of the Scales hinge solver with paper values, a flutter twist of the free end driven by the air across the card, rigid cards, contact on the row below and the skin push; blue-violet with magenta, lime and cream, 45 % printed, matte with a little light through; hands, feet and the last 2-3 cm above wrist and ankle bare on a black body; rows found once through the neighbour grid. Settles about 0.5 s after the hard stop; rest frame difference 0.05; 7.7 ms. Open: more saturated and flatter-lit than the reference's pastel layering, 125 cards into the row below in the crouch (between two skins), dark gaps on the shoulder tops from a low camera |

## Fur parameter sets

The presets in `presets_looks` hold these values (fur pass of 2026-12-02: Combed and Velvet reworked,
Long Pom-Pom unchanged). `pnpm render` cannot recall a preset yet; select a look by the `on` state a
preset writes. Long Pom-Pom and Combed use 7,000 guides and 125,000 hairs of 8 points; Velvet does not
use the coat at all (below). Since this pass `presets_looks` also stores `material_fur.roughness`,
`material_fur.specular`, `kernel_roots.forearms`, `kernel_roots.hands` and `kernel_roots.feet` for each
fur look (Long Pom-Pom and Velvet keep the file's 0.42, 0.222817, 0.35, 1, 0.8). Frame time at 1080p
headless (median of three alternating rounds): Long Pom-Pom 15.8 ms, Combed 15.9 ms (was 16.0),
Velvet 13.6 ms (was 18.1).

**Combed Fur** (colourway Ember): a sleek coat that lies down the body along the comb, short at the
hands and feet, tight locks, dark roots, and a narrower, stronger highlight that runs across the
strands (shoulders, chest, shoulder blades).

```
kernel_guides.length=0.08;kernel_guides.lift=0.12;kernel_guides.openLift=0.35;kernel_guides.droop=0.2;
kernel_guides.hold=200;kernel_guides.holdReach=0.5;kernel_guides.bend=60;
kernel_hairs.colorful=0;kernel_hairs.tipColor=[0.32,0.33,0.36];kernel_hairs.rootColor=[0.05,0.05,0.055];
kernel_hairs.clump=0.65;kernel_hairs.frizz=0.0015;kernel_hairs.under=0.4;kernel_hairs.underDark=0.6;
kernel_hairs.radius=2.2;kernel_hairs.strays=0.04;kernel_hairs.lengthVary=0.25;
kernel_roots.forearms=0.1;kernel_roots.hands=0.45;kernel_roots.feet=0.5;
material_fur.roughness=0.32;material_fur.specular=0.4;
material_skin.color=[0.1,0.1,0.11,1]
```

(`hold` and `bend` are stored as `200 *` and `60 * op('slider_fur_stiffness').chan.stiffness`; the
length as `slider_fur_length.value=0.08`.)

**Velvet Pile** (superseded 2026-12-02 by the sheen surface in the table above; the values below are the fibre nap it replaced) (colourway Brass): its own nap, not the coat. The preset switches `geometry_coat` and
`geometry_body` off and `geometry_velvet` and `geometry_nap` on (103 passes). Under it, the body is
`geometry_velvet` with `material_velvet` (Material · PBR with Sheen: bright where the surface turns away,
nothing head-on). Over it, `sprinkle_nap` (600,000 points, by area, seed 31) → `kernel_naproots` (rides
the posed body; the nap direction is the comb carried by each triangle; the skin's speed smoothed over
Settle) → `kernel_nap` (one straight fibre of 2 points per root: off the skin along the normal, leaning
toward the nap by Tilt, apart by Wander, against the smoothed speed by Drag; no solver) →
`topology_nap` → `geometry_nap` (thin Lines, Coverage) under `material_nap` (Material · Hair). One
fibre per Sprinkle point, so nothing bunches; the nap does not cast (the four casting lights exclude
`geometry_nap`). These values live on the velvet nodes, which only this look draws:

```
material_velvet: color=[0.16,0.14,0.9,1];roughness=0.85;sheenLobe=true;sheenLobeColor=[0.7,0.7,1,1];sheenLobeRoughness=0.35
kernel_nap: length=0.005;vary=0.4;tilt=0.35;wander=0.2;drag=0.1;maxLean=0.9;rootColor=[0.15,0.14,0.7];tipColor=[0.5,0.47,1.0];shade=0.15
kernel_naproots: outward=0.2;settle=0.12
material_nap: lobes=full;roughness=0.45;specular=0.05;scatter=1;wrap=0.35;rootShade=0.7;shadeExtent=1;secondary=0.2;backlit=0.5
geometry_nap: scale=0.00035 (map width);subdivisions=1;thinLines=coverage;minPixelWidth=1;tipWidth=0.5;taperFrom=0.3
```

The fur sliders on the panel (length, stiffness, damping, gravity) do nothing under Velvet now.
`kernel_guides`, `kernel_hairs`, `material_skin` and `geometry_coat` keep their old Velvet values in the
preset; they are not drawn.

What each of these had to learn the hard way is in [TARGET.md](TARGET.md) and in
`docs/pom-pom-critique-and-research-2026-12-01.md`.

## Second sprint: three more looks (owner, 2026-12-01, not started)

The owner asked for these to be written down for a second sprint with a different agent. Nothing is
built. His words are quoted; anything else is a note for whoever picks it up, not a decision.

| Look | Owner's words | Notes for the next agent |
|---|---|---|
| Spheres | preset `Spheres` (cue 7), paints in `presets_spheres` (Glass default, Carnival) | Glass paint added 2026-12-02 to the owner's reference (`handoff/references/spheres-reference.png`): 1-2 cm satin chartreuse spheres with a tenth white and grey, and twelve teal glass spheres 11-22 cm sitting proud on head, shoulder, chest, hip, thigh and shin, half holding seven green and teal balls that ride inside; the glass spheres have their own capped spring, swing up to 9 cm at the stop and shove the small ones aside. Carnival is the earlier colourful paint. Neighbour search through the kernel grid (T1946b). 7.3-7.5 ms. Open: the glass refracts the busy yellow pack behind it, glass needs a hand-built Surface and an additive glint draw (§T1982b, §T1983b), two armpit spheres ring about 3 mm at rest |
| Box voxels | "one with box voxel things" | No further brief. |
| Silk | "one with some silk that even gets pulled out with fast motion" | The pulling out with fast motion is the point of the look. |

Where to start: [TARGET.md](TARGET.md) for the bar every look is held to, [STAGE.md](STAGE.md) for the
shared stage and rig, the look branches in the show file for how a look hangs off the fixture
(Sprinkle roots on the posed mesh, a Point Kernel per look, a geometry and a material), and
[HMR-BOUNDARY.md](HMR-BOUNDARY.md) for what the live body supplies. Each new look joins the one-network
show file as a branch that is structurally off when not shown, with a preset in the looks bank.
SPEC row: T1920b.

