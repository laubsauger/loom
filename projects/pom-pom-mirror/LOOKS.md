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
| Combed Fur | preset `Combed_Fur` (values below) | First version. Not yet reviewed by the owner on the current solver |
| Velvet Pile | preset `Velvet_Pile` (values below) | First version: an even pile, but flat. Needs a grazing sheen (Hair model lobes, T1889b slice 6) |
| Leaves | preset `Leaves` | Rebuilt 2026-12-01 (slim bending blades on simulated chains), then loosened after the owner ("flowy, thin, move quite a bit"): spring hinge and blade, speed-squared drag, weight turning each leaf at its hinge, one slow travelling wind with correlated flutter, thinner blades (30 % grass-narrow), leg tiers every 13 cm; rest motion about 7 times the first rebuild's. Knobs on `kernel_leaves`: `gust` (rest motion), `damping` (swing decay), `carry` and `drag` (how hard a turn wraps the coat). Open: a quick turn wraps the coat flat for about half a second; leaf-leaf collision; leaves controls not on the panel yet |
| Scales | preset `Scales` | Rebuilt 2026-12-01 as paillettes after the owner ("very stiff ... should feel like paillettes"): 2,784 thin oval plates in half-offset rows, each a damped pendulum about one hanging point, lying on the row below at rest, flipping on a hard stop; 70 % lacquer, 30 % angle-shifting foil, darker back; +0.5 ms. Open: fringe-like under a raised arm, dark backs showing under the thighs in a crouch, all-or-nothing flashes under point lamps. Since T1960b the plates swing clear of the skin (plates inside with the hinge outside 11 to 3 a frame), still flipping on a stop; the look builds the shared skin field (+0.6 ms) |
| Crumble to Dust | preset `Dust` | The owner: "the closest to what I want". In rework: layered fall, a body with substance, real shadows, a playable cue |
| Spheres | preset `Spheres` (cue 7) | Built 2026-12-02 (NEXT-LOOKS §6, motion Jostle): about 635 outer spheres (2-6 cm, smaller on hands, feet and face) over 1,200 darker inner ones filling the gaps, each sprung to its seat (3-6 Hz) with contacts against its 12 nearest and the other limbs, floor-held; 95 % coverage at rest; settles about 0.5 s after a hard stop; 6.5 ms; panel: size, spring, bounce, sag. Open: fewer outer spheres than the brief's 2,000 (they do not fit at those radii), the body stays on near-black, pressed spheres overlap in a crossed-arm hold |
| Box Voxels | preset `Voxels` (cue 8) | Built 2026-12-02 (NEXT-LOOKS §7, V1): the body quantised into world-grid rounded cubes (cell 2-8 cm, default 3.5) with 15 % hysteresis, one cube per occupied cell elected from 24,000 body samples, a lag that grows toward the hands and a trail of shrinking cubes where the body left; paints Dressed and Plaster (`presets_voxels`), dielectric since B311 (the cubes rendered as dark rough metal before); no flicker at rest; 5.2-5.5 ms. Open: the figure narrows for about 0.3 s in a quick turn (lower Lag), soft floor shadows hide the cube steps, a 24-36 ms first frame on switch-in |
| Satin Ribbons | preset `Ribbons` (cue 9) | Built 2026-12-02 (NEXT-LOOKS §3) with the cloth strip solver `kernel_strips_ribbons` (XPBD, 24 substeps at 30 fps, stretch/shear/bend/twist, limb capsules from the landmarks, floor, pay-out and two-pin options for Silk and Cables): 360 ribbons 2.5-4 cm wide and 0.4-0.9 m long from shoulders, upper back, upper arms and hips, satin by the Fibre lobe plus Sheen with a duller back; paints Crimson, Midnight, Emerald; mean stretch 0.7 %; 7.1 ms. Open: brief snags across a limb in the quick turn, no ribbon-ribbon contact, a few points inside a capsule where the skin lies inside it |
| Long Filaments | preset `Filaments` (cue 10) | Built 2026-12-02 (NEXT-LOOKS §2): 1,200 strands of 40 points (back 1.5 m pooling on the floor, front 0.75 m, none on face, hands, feet) on a copy of the fur's guide solver with Coulomb friction against the limbs and a floor that holds a pool, drawn as round Lines under Material · Hair; length within 0.8 %, settled about 1 s after a stop; 8.5 ms; panel length, density, thickness, stiffness, damping. Open: pinched strands sit 5-20 mm inside a limb stand-in where capsules overlap (T1955b), pooled ends stay put in a crouch, a strand with its tail on the floor pulls taut when its arm lifts |
| Silk | preset `Silk` (cue 11) | Built 2026-12-02 (NEXT-LOOKS §4, pay-out): 8 silk panels 0.18-0.28 m wide sewn on seams (shoulder blades, upper arms, forearms, back of the hips) on the strip solver with a pin per column; fast movement pays cloth out (2 m per m/s above 0.6 m/s, up to 2.4 m), 1.5 s of stillness reels it back to 0.35 m; sheen and light through the silk; paints Jewel, Flame, Pearl; 5.1 ms. The edge flap at rest is fixed (T1960b: holds about 5x calmer). Open: hip panels stretch over 3 % on the thigh capsule, falls in about 1 s rather than floating 2-3 s, reel-in barely shows in the fixture's short holds |
| Cables | preset `Cables` (cue 12), modes in `presets_cables` | Built 2026-12-02 (NEXT-LOOKS §5): HANGING (default) 40 heavy rubber cables 16-24 mm with metal plugs, swept tubes on the strip solver with one pin, length 0.4-2.2 m paid out at the root, lying and sliding on the floor; TETHERED 80 yarn threads from the body to anchors on the floor arc and the cove, both ends pinned, tension pay-out, Lines under Material Hair. Stretch 0.6-1.5 % mean; 5.1 / 5.5 ms. Hanging cables collide with each other since T1976b (crossings 1,647 to 81 a frame, +0.5 ms). Open: tethered threads still pass through each other, 15 % stretch on one cable for a frame at the hard stop, short cables stick out like a fringe |
| Balloon Cluster | preset `Balloons` (cue 13) | Built 2026-12-02 (NEXT-LOOKS §8): 349 outer latex lobes (egg, round, long twist-balloon shapes, 4-21 cm) over 725 small inner ones, each tied at a knot on the skin and swinging on a stem with contacts (Spheres solver), squashing and stretching per axis with volume kept exactly and a small spring overshoot (T1929b), a slow out-of-step bob; navy/royal/sky/pale, sheen and some light through the rubber; 6.3 ms. Open: lobes 10-30 mm into a limb stand-in in fast moves and the crossed-arm hold, squash narrows a whole lobe rather than flattening a contact face |
| Inflated Suit | preset `Suit` (cue 14), paints in `presets_suit` (Gold, Patches) | Built 2026-12-02 (NEXT-LOOKS §9): one closed low-res shell (9,774 vertices, `suit-shell.glb` from `tools/blender/pom-pom-mirror/suit.py`: an offset surface 3 cm on hands and head to 7 cm on the torso, mitten hands, filled armpits and crotch) bound to the 16 nearest body vertices, so it follows fixture and live alike; a soft-shell solver over each vertex's one-ring (T1930b): a damped spring to the bound goal, stretch and bending, one whole-shell volume target, limb capsules, the skin and the floor; where the binding tears (an arm raised) the fill tucks onto the body and folds instead of webbing; normals recomputed every frame; collides with the skin field `sdf_body` (crouch: vertices pushed past their goal 109 to 26), trunk faired so the shoulder highlight is one arc. Volume 94.5-101.6 % of rest over the loop (116 % for about 0.1 s in the quick turn), settled about 1 s after a hard stop; smooth taut gold; about 5 ms. Open: where limbs press (crossed arms, crouch) the two skins cross (no self-contact), elbows and knees bulge rather than fold, a thin fold line in the armpit with the arm overhead |
| Marshmallow | preset `Marshmallow` (cue 15) | Built 2026-12-02 (NEXT-LOOKS §10) on the Suit's solver with only parameters changed: a thicker shell (8-14 cm, `marshmallow-shell.glb`), bulk 1.2 Hz, damping 0.85, sag 0.2; pastel bands round each limb and the torso, matte with wrap and sheen. Settles 0.9 s after a hard stop against the suit's 0.43 s, lags up to 32 mm with one small overshoot; volume 94-97 % on the live take; about 6 ms. Open: a raised arm still stretches the armpit, the two skins cross where limbs press; §10's two-ring shape matching skipped because the settle and lag targets are met without it |

## Fur parameter sets

The presets in `presets_looks` hold these values (Velvet's strand width scaled with the coat's base since).
`pnpm render` cannot recall a preset yet; select a look by the `on` state a preset writes.
All three use 7,000 guides and 125,000 hairs of 8 points.

**Combed Fur**

```
kernel_guides.length=0.11;kernel_guides.lift=0.3;kernel_guides.openLift=0.5;kernel_guides.droop=0.7;
kernel_guides.hold=140;kernel_guides.bend=40;
kernel_hairs.colorful=0;kernel_hairs.tipColor=[0.5,0.51,0.55];kernel_hairs.rootColor=[0.2,0.2,0.22];
kernel_hairs.clump=0.45;kernel_hairs.frizz=0.004;kernel_hairs.under=0.4;kernel_hairs.underDark=0.85;
material_skin.color=[0.3,0.3,0.33,1];
material_wall.base=[0.03,0.03,0.035];material_wall.disc=[0.45,0.45,0.47];material_wall.band=[0.75,0.7,0.5]
```

**Velvet Pile**

```
kernel_guides.length=0.045;kernel_guides.lift=0.6;kernel_guides.openLift=0.8;kernel_guides.droop=0.3;
kernel_guides.hold=300;kernel_guides.holdReach=1;kernel_guides.bend=120;
kernel_hairs.colorful=0;kernel_hairs.tipColor=[0.22,0.19,0.78];kernel_hairs.rootColor=[0.1,0.08,0.45];
kernel_hairs.clump=0;kernel_hairs.frizz=0.004;kernel_hairs.under=0;kernel_hairs.radius=2.6;
kernel_hairs.strays=1;kernel_hairs.lengthVary=0.25;
material_skin.color=[0.13,0.11,0.5,1];
geometry_coat.scale={"mode":"map","bindings":{"static":{"kind":"static","value":0.0018},"map":{"kind":"map","attribute":"width"}}};
material_wall.base=[0.45,0.06,0.14];material_wall.disc=[0.6,0.1,0.2];material_wall.band=[0.3,0.04,0.1]
```

What each of these had to learn the hard way is in [TARGET.md](TARGET.md) and in
`docs/pom-pom-critique-and-research-2026-12-01.md`.

## Second sprint: three more looks (owner, 2026-12-01, not started)

The owner asked for these to be written down for a second sprint with a different agent. Nothing is
built. His words are quoted; anything else is a note for whoever picks it up, not a decision.

| Look | Owner's words | Notes for the next agent |
|---|---|---|
| Spheres | "a variant with the character being made up of different sized and colored spheres with interesting motion" | "Interesting motion" is not defined yet: ask before building. |
| Box voxels | "one with box voxel things" | No further brief. |
| Silk | "one with some silk that even gets pulled out with fast motion" | The pulling out with fast motion is the point of the look. |

Where to start: [TARGET.md](TARGET.md) for the bar every look is held to, [STAGE.md](STAGE.md) for the
shared stage and rig, the look branches in the show file for how a look hangs off the fixture
(Sprinkle roots on the posed mesh, a Point Kernel per look, a geometry and a material), and
[HMR-BOUNDARY.md](HMR-BOUNDARY.md) for what the live body supplies. Each new look joins the one-network
show file as a branch that is structurally off when not shown, with a preset in the looks bank.
SPEC row: T1920b.

