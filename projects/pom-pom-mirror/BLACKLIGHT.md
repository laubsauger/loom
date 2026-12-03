# Black Light mode

Owner, 2026-12-03, after seeing an x4 pixel diff of two Long Pom-Pom renders (`renders/pom-pom-mirror/coat-contact/long-pompom-diff-x4-rest1.5s-hold10.8s-crouch12.8s.jpg`): "toggle off the environment ... We just render the additional things that we add and then in this neon UV way in a dark room of sorts", for "a more performative" use, "maybe even across all things".

Built from `scratchpad/blacklight/apply.py` (idempotent, by label). Evidence: `renders/pom-pom-mirror/blacklight/`.

Status 2026-12-03: the bank, the room switch, the UV lamps and the halation are in the show; dyed so far: Long Pom-Pom, Dust, Filaments. Then (`scratchpad/blacklight2-pieces/apply-pieces.py`, same day): Leaves (Hold, Shed; fallen leaves inherit), Scales (per plate lot; foil faces dark metal with violet glints; backs keep the dye at Back Shade), Spheres (Glass: uranium-green glass drawn Additive so the balls inside show; Carnival), Voxels (Dressed, Plaster; dye from the paint's own hue), Balloons, Snippets (brightener paper, pink and chartreuse inks), Sequins (violet dark-mirror faces, fluorescent pink backs, so a flip turns the body pink). Room renders byte-identical (30 of 30 stills), Black Light 0.42-0.59 of the Room's GPU. Open: fallen leaves keep the mode they fell in for up to 15 s after a live switch; Snippets paper and some balloons read pastel; Scales foil plates read as black blotches; a faint 4 % white rim at grazing angles on dyed PBR parts; Material Glass has no emission. Then (`scratchpad/blacklight/apply-fibres.py`, same day): Combed Fur (brightener per hair: blue glowing fuzz), Velvet Pile (pink pile, Lambert; less dye face-on and where crushed, more toward the silhouette; the nap by its UV material), Ribbons and Silk (each ribbon or panel takes the dye of its paint's hue; Silk keeps light-through so folds glow), Cables (a dye per colour lot: Hanging neon sleeves with dark plugs, Tethered UV string art), Suit (dark gold, chartreuse paint 4 mm down each rod tip: a skin of glowing dots), Marshmallow (fluorescent pastel bands; its UV material is rebuilt from the room source on every run). Dye share (`slider_dyeshare`, Black Light group) drives Long Pom-Pom, Combed Fur, Filaments and Cables Tethered: 1 every strand dyed, about 0.05 the diff image (1 to 0.5 barely changed in a dense coat, so the kernels read the slider cubed: 0.5 dyes 12.5 % of strands, 0.37 the diff image's 5 %). All 18 looks dyed except Fog. Then (`scratchpad/blacklight-fog/apply-fog.py`, same day) the Fog: UV-reactive fog fluid, cyan where it sits on the skin (Shed) or is held in the body (Vessel), turning to the tubes' faint violet leak over about 0.8 s once it is let go or leaks, so a fling leaves as a cyan burst and settles as low violet haze; in Vessel the held fog dims 3 cm in from the skin, so the body reads as a lit shell rather than a flat mass (fog puffs cast no shadow on one another, which would do this honestly). The ageing shift to violet is a styling choice, not physics. Fog brightness still rules it. Bank targets `geometry_fog.material` (`material_fog_uv`, Scatter, Anisotropy 0), `geometry_fog_body.material` (`material_skin_uv`), `kernel_fog.uv`. Fog Shed 116 -> 57 passes, Vessel 109 -> 48; Room renders byte-identical. Now all 18 looks are dyed. Then (`scratchpad/blacklight-snippets-balloons/apply-snippets-balloons.py`, run it after `apply-pieces.py`) Snippets and Balloons lost their pastel: the dyes were linear values whose small channels show large on screen (`[0.2, 0.42, 1]` displays as periwinkle), so they are re-picked as on-screen colours (blue-violet brightener paper, deeper pink, pure chartreuse; violet-blue, azure and cyan latex); Snippets' ink now filters the paper's glow instead of adding to it (no mint or peach at pool edges), and the balloon face shows its whole dye. Saturation Snippets 0.43 -> 0.75, Balloons 0.68 -> 0.89; both read darker (saturated blue carries little luminance). The shared dye table below is pastel on screen the same way (brightener, white, pink) for the looks still on it. The last white is engine: under Model PBR every light adds a white GGX lobe and a Material WGSL cannot weight it (proposed with T2014b; Lambert would lose the Balloons' Transmission). Then (`scratchpad/blacklight-velvet-scales/apply-velvet-scales.py`, run after `apply-fibres.py` and `apply-pieces.py`) Velvet and Scales: Velvet's dye was cut three times face-on, now 1 edge-on and 0.22 face-on, and toward the silhouette the shading normal turns to the eye (a fibre seen from the side shows its lit half), so the rim is 1.2-1.3x the face; crushed patches read brighter, standing pile darker; the nap fringe takes the pink dye. Median brightness 0.29 -> 0.64, about Long Pom-Pom's. Scales' foils carry a thin fluorescent lacquer over the mirror in Black Light (their plate's colour, a bit deeper, no gloss) instead of black metal (`foilBare` 0..1 brings the dark mirror back); black inside the figure 26.5/22.5/32.0 % -> 5.0/4.0/13.9 %. No violet glints on the foils: that needs a coat colour beside the albedo in Material WGSL (engine). Do not re-run `apply-fibres.py` as it stands: it would undo the Dye share cube (`share ^ 3`). Then the owner watched Black Light live ("I'm talking about the UV backlight, not the default stuff that's kind of dialed in"): good are Spheres, Balloons, Long Pom-Pom and Cables; Leaves too bright, Ribbons a bit too bright, Combed Fur too blue and cold, Snippets bad, Sequins should reach the ankles, black between the Scales, Marshmallow ugly and lame; the white stand-in lamps feel cold and overpowered. Round 3 (`scratchpad/bl3/`, run after every earlier script): Combed Fur is a warm mix per hair (orchid 55 %, rose-pink 30 %, orange 15 %, each leaning up to 0.35 toward a second dye) instead of brightener blue, pastel share 47 % -> 1.6 %, saturation 0.50 -> 0.91, Long Pom-Pom byte-identical; Leaves lots emerald, leaf green and a muted chartreuse with more drift, luminance 0.44 -> 0.19 (Long Pom-Pom's), chartreuse 83 % -> 55 % of lit pixels; Ribbons glow 0.62 (brightness 0.77 -> 0.66). Lamp study (not applied; touches every look, owner's call): a light violet tint at equal energy blows out the Balloons' blue and the Cables, a strong violet turns Spheres khaki and Leaves teal-grey, dimmer white (0.7x) keeps every hue and calms everything (recommended); `renders/pom-pom-mirror/blacklight3-fibres/lamp-study-*.jpg`. Marshmallow (round 3, `scratchpad/bl3/marshmallow/apply-marshmallow3.py`; options A and B kept beside it as `apply-marshmallow-opt-a.py`, `-opt-b.py`, whichever runs last wins): it read pastel, flat, busy and dead in motion, so it is now NEON SEAMS: a near-black shell with thin chartreuse rings round each limb and the torso, three per room band (the Bands slider sets their spacing), wider and brighter where the shell is pressed or folded, so the rings draw the puffs and bend as the shell squashes. Rejected: A, one glowing gel dye (a pink blob); B, a candy twist driven by the shell's lag (lively but busy, needs a kernel block and a bank row). About half Long Pom-Pom's light (`glow` 1.5); a few short dashes where torso and limb rings meet at hip and shoulder. Scales, Sequins, Snippets (round 3, `scratchpad/bl3/pieces/apply-pieces3.py`, run after `apply-snippets-balloons.py` and `apply-velvet-scales.py`; re-run it if `apply-snippets-balloons.py` is ever re-run): Scales wears a dim violet suit under its plates and a plate in all three lamps' shadow shows 5 % of its colour (`glowFill`, a stand-in for neighbouring plates lighting each other), black inside the figure 5.0/4.0/13.9 % -> 0.1/0.1/0.6 %. NEW CONVENTION: the suit colour is `material_skin_uv.color`, a target of `presets_looks` (Scales violet [0.3, 0.12, 0.75], the other 17 looks the original black), because the body geometry it colours is shared by eight looks and a Black Light swap would reach them all; it shows only in Black Light. Sequins: the costume stops below the knee in the Room too (capri length); in Black Light the bare shins read black, so there (`kernel_sequins.uv`, a new `presets_blacklight` target, 70 in all) the costume runs to the ankle with the Room's standing ruffle on the shins (`shinEdge` 1.08, `shinBand` 0.2, `shinStand` 1; about +0.4 ms). Snippets option (a): every card one electric blue, a tenth pink, print tone on tone (busyness 0.31 -> 0.18, saturation 0.86); options (b) pink backs and (c) warm post-it paper with black ink are `apply-snippets-opt-b.py` / `-opt-c.py` beside it. Open: switching into Black Light while Sequins runs leaves the shin sequins out of the flip waves until the look restarts; Sequins hands stay bare. Room renders byte-identical; Black Light 45-79 passes. Open: Velvet reads dim and even, the rim weak; Tethered threads fade before their anchors (outside the UV cones); the Suit's head, hands and feet are black and its gold has no violet glint; five hand-written UV material copies of code materials must follow if the room code changes (a Material WGSL lobe's fields exist only while it is on). The other looks switch into Black Light but show their room materials under the UV stand-in lamps (a lit object in a void) until their rows land. Room renders are pixel-identical to before; every look's Room pass count is unchanged; in Black Light a look compiles to about half its Room passes (Long Pom-Pom 123 to 60, Dust 135 to 69, Filaments 117 to 55) and its GPU frame is 0.4 to 0.7 of the Room's. Lamps (the owner's pick from the lamp study, 2026-12-03): the white stand-ins dimmed to 0.7x, `light_uv_front` / `side` / `back` 45 / 55 / 75 -> 31.5 / 38.5 / 52.5; white keeps every dye's hue (a violet tint blew out Balloons and Cables), dimmer answers "cold, overpowered". The lamps are off in the Room, so the Room is untouched.

## What glows, and why the proxy is honest

In a room lit only by UV tubes, a surface returns two things:
- fluorescence: dye efficiency x UV absorbed, re-emitted diffusely (no lobe, no Fresnel);
- reflection of the tubes' visible leak (a weak deep violet), by its ordinary BRDF.

Absorbed UV follows the tubes' direction and shadows (cos term, shadow maps, fur
self-shadow), and emission is isotropic. A diffuse BRDF of albedo = dye under a WHITE
light of the tube's position, intensity and shadow gives exactly dye x E x cos / pi.
So in a dark room the picture needs no engine feature, if every visible surface follows
one rule:
- dye surfaces: diffuse albedo = dye colour, NO white specular (hair: specular 0,
  secondary 0; WGSL: model Lambert; PBR only where a lobe forces it, roughness 1);
- non-dye surfaces: near black, with at most the leak (violet diffuse 1 %, Phong
  violet specular, the only coloured specular the proxy can carry honestly);
- no environment, no ambient, no haze (the room's visible light is gone).
Absolute brightness is free (nothing else reflects the white proxy), so "brighter than
white" fluorescence is just the light intensity. It breaks only for MIXED light (a white
spot and UV at once): then a material must answer UV and white lamps differently, which
needs a per-light fluorescence term or light linking (engine gap, not needed here).

## How the mode switches: one global bank, `presets_blacklight` (Room / Black_Light)

Not scoped, so a `presets_looks` recall (cue GO, a look button) never touches it, and it
touches nothing `presets_looks`, `presets_colour`, `presets_source` or a scoped mode bank
targets. Its targets, by kind:
1. Stage, structurally off: `geometry_floor/cyc/row/strip/blade/bladeback.@on`.
2. Light set: `render_stage.lights` (string) swaps the room rig for three casting UV
   spots `light_uv_*`. Room lamps (and `kernel_cyclamps` behind `light_cyc`) are then
   unreferenced and pruned. `presets_colour` keeps writing room lamps harmlessly.
3. Render: `mirrorPlane` off; `wgsl_haze.@on` off (then `depthOutput` off if nothing
   else reads depth); environment chain (`ramp_studio`, `wgsl_studio`) bypassed so
   the Render has no environment (`environmentIntensity` is a looks target, so it is
   not touched).
4. Halation: `bloompyramid_uv` (the shipped Bloom-Pyramid component) + `wgsl_uvglow`
   (picture + glow) between haze and output; `wgsl_uvglow.@on` false in Room, so the
   bloom has no consumer and costs nothing there.
5. Per look, two kinds of switch, by one rule:
   - MATERIAL: `geometry_X.material` -> `material_X_uv` when the room material is a
     stock node or carries `presets_looks` targets (fur, filaments, skin).
     The UV node binds by expression to the room node where the look should still
     rule (fur shadow absorption) and fixes what fluorescence decides (spec 0).
   - DYE: the look's own kernel (or WGSL material) gains `uv` (@choice) and dye
     colours; `uv` = 1 writes the dye instead of the room colour, keyed on the look's
     own structure (tuft, strand lot, paint band). Room bytes of the picture unchanged
     at uv = 0. The bank writes only `uv` (and a WGSL material's `model`), never a
     room colour, so a later room re-tune cannot be undone by the Room preset.

Trade-offs: a material swap duplicates knobs (bound by expression where they must
follow); an in-place `uv` keeps one source but edits a look's kernel text (anchored,
marker-delimited, so the apply refuses if the anchor moved). Expressions on a global
channel were rejected: the bench (`lock.ts`) evaluates none, and a bank target shows
in the bank what the mode changes.

## Dye keys (prototype)
- Long Pom-Pom: per tuft lot (4 dyes: pink, brightener blue, orange, chartreuse),
  per-hair hue drift, undercoat almost undyed so the long strands read as lines.
- Dust: per paint band of the shell's own palette (coral->orange, saffron->yellow,
  cream->brightener, rose->pink, ink->undyed black); grains inherit through
  kernel_seeds' tint.
- Filaments: per strand lot (cyan, brightener, chartreuse, pink), per-strand drift.

## Recipe for the remaining looks (second pass)

The mechanism is in place (`apply.py`): `presets_blacklight` (Room / Black_Light, not scoped), the stage,
haze, environment and room lamps switched off by `@on`, three casting UV spots, the halation, and the
black occluder `material_skin_uv` on `geometry_body`. A look joins by adding its rows to `apply.py`
(never by hand in the show), in two kinds of switch:

1. MATERIAL swap: the bank writes `geometry_X.material = material_X_uv` when the room material is a stock
   node, carries `presets_looks` targets, or has lobes (Sheen, Fibre) a Lambert model refuses. The UV
   node: Hair -> Specular 0, Secondary 0, Backlit about 0.5; PBR/WGSL -> Model Lambert (no highlight at
   all); a non-fluorescent part (metal, black rubber, glass) -> Material Phong, near-black colour and a
   violet specular (the tubes' leak, the only coloured highlight the white proxy carries honestly).
   Bind by expression to the room node whatever the look must keep ruling (shadow absorption, a slider).
2. DYE switch: the kernel (or WGSL material) that already decides the look's colour gains `uv`
   (`@default 0 @choice`) and `dye*` fields, inserted between the `// BLACK LIGHT (presets_blacklight) >>>`
   markers; `uv = 1` writes the dye instead of the room colour, keyed on the structure the kernel already
   has. The bank writes only `uv` (and a WGSL material's `model`), never a room colour.
3. Every body under a look's additions goes to `material_skin_uv` (the bank swaps the geometry's material).
4. Proof per look: Room render pixel-identical to the show before apply (PSNR inf), passes Room vs BL,
   GPU in lockstep (`bench.sh`), a turn clip.

Dyes: fluorescent pink [1,0.06,0.42], orange [1,0.33,0.02], yellow/chartreuse [0.62,1,0.04], cyan
[0.04,0.9,1], optical-brightener blue [0.2,0.42,1] (any white or cream fibre, paper, latex); ink, black
rubber, metal and glass carry none. Load per piece (a pow of a hash, Spread 1.6) makes single strands
read as lines; drift (0.06-0.07 of the wheel) varies the hue within a piece.

| Look | Swap | Dye keys on (node) |
|---|---|---|
| Combed Fur | done (shares the coat) | `kernel_hairs` Colorful 0 -> `dyeSolid` brightener per hair; check a render only |
| Velvet Pile | `geometry_velvet` -> Lambert WGSL copy (sheen lobe off), `geometry_nap` -> Hair uv | nap fibre per root (`kernel_nap` tint), crushed patches darker (`kernel_velvetskin` crush); one dye (brightener or pink) |
| Leaves | `material_leaf`, `material_leaf_fallen` have Sheen/Transmission: swap to PBR uv copies with sheen 0, roughness 1 | per leaf by its colour lot (`kernel_leaves_anchors`, colours are looks targets: add `uv` + `dye*` only), accents pink |
| Scales | `material_scale` uv branch: lacquer face = dye, foil plates and backs metal with violet albedo (leak) | per plate, lacquer vs foil (`kernel_scales` variant and foil lot) |
| Spheres | `material_spheres` uv; glass -> uranium-glass green (it fluoresces), glint geometry off by `@on` | per sphere paint (`kernel_spheres` paint lot; chartreuse already) |
| Voxels | `material_voxels` (PBR) -> Lambert/Phong uv | per cube colour (`kernel_voxels` colorA-F are `presets_voxels` targets: add `uv` + `dyeA-F`) |
| Ribbons | `material_ribbons` (Fibre + Sheen) -> uv copy without lobes; `geometry_ribbons_body` -> `material_skin_uv` | per ribbon (`kernel_ribbons_seats` colours, `presets_ribbons` targets: add `uv` + dyes) |
| Silk | `material_silk` (lobes) -> uv copy; `geometry_silk_body` -> `material_skin_uv` | per garment panel (`kernel_silk_roots` colorBack/Arm/Fore/Hip) |
| Cables | hanging: `material_cables_hanging` rubber stays undyed (black, violet glint), plugs metal; tethered: Hair uv | tethered thread per thread (UV string art); hanging optionally a fluorescent sleeve per cable |
| Balloons | `material_balloons` (Sheen, Transmission) -> uv copy; `geometry_balloons_body` -> `material_skin_uv` | per lobe colourway (`kernel_balloons`), neon latex: violet-blue, azure, cyan, pink as on-screen colours; the face shows the whole dye |
| Suit | `material_suit_pins` (gold metal) -> Phong violet glint; rods undyed | a fluorescent band on the soft rod tops only (the rod's along-coordinate), so the inflated shell reads as a glowing skin of dots |
| Marshmallow | after its worker lands: `material_marshmallow` (Wrap, Sheen) -> uv copy | per pastel band (its band index), fluorescent pastels |
| Snippets | `material_snippets` (Transmission, Sheen) -> uv copy | paper = brightener, printed ink per card = pink/yellow, the marbled second ink another dye (`kernel_snippets` print lot); in Black Light the ink filters the paper's glow (geometric blend) |
| Sequins | `material_sequins` uv: faces mirror metal with violet albedo, BACKS fluorescent pink: a flip swathe turns the dark mirror into glow | per sequin side (the flip state the kernel already keeps); `geometry_sequins_body` -> `material_skin_uv` |
| Fog | done: `geometry_fog` -> `material_fog_uv` (Scatter, Anisotropy 0); `geometry_fog_body` -> `material_skin_uv`; rejected: violet haze alone, one dye alone, two dyes by skin patch (renders in `renders/pom-pom-mirror/blacklight-fog/`) | per puff density; Soft Depth keeps working (it has its own `softDepth` prepass; checked: Fog in BL compiles to 64 passes with it, no diagnostic) |

All 18 looks already compile in Black_Light with no diagnostic (passes Room -> BL): Long Pom-Pom 123->60, Combed 123->60,
Velvet 107->45, Leaves 121->59, Scales 130->65, Dust 135->69, Spheres 140->76, Voxels 108->49, Ribbons 121->59,
Filaments 117->55, Silk 121->59, Cables 134->72, Balloons 118->56, Suit 140->79, Marshmallow 116->57, Snippets 137->72,
Sequins 109->47, Fog 123->64. Until a look has its rows, it shows its room materials under the white UV proxy
lamps on black: a lit object in a void, not black light.
