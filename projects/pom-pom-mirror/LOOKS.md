# Pom-pom mirror: the looks and where each stands

One fixture, one stage. The fur looks are parameter sets of `pom-pom-mirror.loom.json`; the others are
their own files under `looks/` until all of them are branches of one network behind a preset bank.
State as of 2026-12-01. "First version" means it runs and has been looked at, not that it is accepted.

| Look | Where | State |
|---|---|---|
| Long Pom-Pom (default) | `pom-pom-mirror.loom.json` as saved | The owner: "a good direction". Open: lighting, strand realism (curves, soft coverage, deeper shading), scene too bright |
| Combed Fur | the same file with the values below | First version. Not yet reviewed by the owner on the current solver |
| Velvet Pile | the same file with the values below | First version: an even pile, but flat. Needs a grazing sheen (Hair model lobes, T1889b slice 6) |
| Leaves | `looks/leaves.loom.json` | Reworked once: solid leaves in shingled rows. Open: loud accents, thin coat, no visible ripple |
| Scales | `looks/scales.loom.json` | Reworked once: solid scales in rows. Open: reads satin, not lacquered; hands and feet bristle |
| Crumble to Dust | `looks/dust.loom.json` | The owner: "the closest to what I want". In rework: layered fall, a body with substance, real shadows, a playable cue |
| Long Filaments, Satin Ribbons, cables | none | Not started. Needs its own branch: few thick strands of many points |
| Balloon Cluster, Inflated Suit, Marshmallow | none | Not started. Needs a cloth or pressure solver in the engine |

## Fur parameter sets

Rendered with `pnpm render projects/pom-pom-mirror/pom-pom-mirror.loom.json --set "<values>"`.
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
shared stage and rig, the existing look files under `looks/` for how a look hangs off the fixture
(Sprinkle roots on the posed mesh, a Point Kernel per look, a geometry and a material), and
[HMR-BOUNDARY.md](HMR-BOUNDARY.md) for what the live body supplies. Each new look joins the one-network
show file as a branch that is structurally off when not shown, with a preset in the looks bank.
SPEC row: T1920b.

## The show file is generated

`pom-pom-mirror-show.loom.json` holds the stage once and every look as a branch that a bank switches.
It is assembled from the four look files, so a change to a look is made in its own file and the show
file is rebuilt (a rebuild overwrites anything edited in the show file by hand or in the app):

```bash
python3 -I tools/pom-pom-mirror/build-show.py projects/pom-pom-mirror projects/pom-pom-mirror/pom-pom-mirror-show.loom.json
```
