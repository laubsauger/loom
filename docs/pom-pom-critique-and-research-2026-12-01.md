# Pom-pom mirror: critique of the current coat, and what the references already know (T1887b)

**Status, 2026-12-01: a review, nothing built.** Written against `projects/pom-pom-mirror/pom-pom-mirror.loom.json` as saved (kernels `kernel_roots`, `kernel_guides`, Beam drawing), `TARGET.md`, the renders `renders/pom-pom-mirror/v5`, `v7`, `v7b` and `clips/pompom-turn-stop-2.mp4`, and the two reference sheets. External sources were read on this date: the source of Frostbitten Hair WebGPU and of TressFX 4.1 (cloned, file paths below), the text of Müller et al. 2012, Karis 2016 and Tafuri 2019 (PDF text extracted). Anything not read is marked **from memory**; arithmetic of mine is marked **derived**. Section 9 lists what could not be verified.

## 0. Do this next

1. **Draw with what is already built.** Lines mode, line shadows and the Hair model (T1889b slices 1 to 3, commits `c81defae`, `9dbeee55`, `8824f4df`, all three on `main`; measured at 3.7 ms for 125,000 × 8 with a casting key) replace Beam and the tint-baked light. Delete every lighting line of `kernel_guides` (its lines 82 to 90 and 162 to 185) and the parameters `keyDir`, `eye`, `wrap`, `rim`, `shade`, `rootShade`, `sky`, `sheen`, `gloss`, `keyColor`, `rimColor`.
2. **Roots dark by the light's own shadow, not by a ramp.** Use the attenuated receive of slice 3 (one depth layer, exponential); set Root Shade near 1; paint the body under the coat with the coat's own colour at about half value, not `[0.08, 0.02, 0.07]`. This removes the dead patches on the raised arm and the crown.
3. **Split guides from hairs.** Simulate 1,000 to 6,000 guides (count is a look parameter: it is the number of tufts), and make the 110,000 hairs a stateless kernel that reads its guide and converges on it toward the tip (clumping). This is what turns wires into tufts, and it is the cheap form of hair-hair friction.
4. **Add the velocity correction of Dynamic Follow-The-Leader** (Müller eq. 9, `sdamping` 0.9 to 1) to the length projection. The kernel today is the uncorrected method, whose behaviour the paper shows in its Figure 3 and calls "strange". Three lines.
5. **Carry the strand with its root's rotation, not only its translation** (TressFX velocity shock propagation: coefficient 0.8, forced to 1 above an acceleration threshold). The half-turn is a rotation; `follow` handles translation only.
6. **Damp against the neighbours, not against the air.** A guide reads its nearest guides' velocity of the last frame through `pointAt` and blends toward their mean (Müller eq. 10; Frostbitten `friction: 0.3`). Remove `weight` (a gravity multiplier makes a coat faster, not heavier).
7. **Bend stiffness along the whole strand**, constant, plus a root-only global hold. Today one hold fades to 5 % by 40 % of the length, which is why the long coat hangs like a poncho and cannot stand out as the reference's tufts do.
8. **Fixed solver step.** The shape hold is a positional pull whose spring frequency depends on `dt` (derived, section 3.4). Step at a fixed 1/120 s with a bounded number of steps a frame.
9. **Tufts by nearest guide, with jittered borders**, in place of the 14 cm rest-space grid cells of `kernel_roots` line 54. Colour lot, clump and motion then share one boundary.
10. **A real undercoat**: a second short, upright, dense population (or shells, section 6) in the coat's colour. It fills the crown parting and the top of a lifted limb.
11. **Coverage and motion blur.** Lines slice 4 (thin-line coverage, tip fade) is the next engine slice for this project; until it lands, render stills at SSAA 2x. Render clips with `pnpm render --spp` if it samples time within the frame (not verified).
12. **Measure before the next look pass**: frame time split into solver, drawing and shadow (T1898b, the addendum's three-way profile), and a stop-and-hold clip of 3 s to read the settle time from `read_points`.

## 1. What the pictures show, as a supervisor would say it

Looked at: `renders/pom-pom-mirror/v5/sheet.png` (three looks at rest), `v7/sheet.png`, `v7b/sheet.png`, and 24 frames from 0.9 s to 3.3 s of the clip, beside `handoff/references/method-studios-stills.jpg` and `materials-addendum/references/fur-and-cloth.jpg`.

| Aspect | Reference | Current output |
|---|---|---|
| Silhouette, pom-pom | tufts stand out 15 to 25 cm in every direction, upward on the head and sideways at the hips; the outline is spiky cones | a hanging cape: everything falls straight down, shoulders form a shelf, the legs merge into one skirt; in the turn (1.5 s) the coat is pressed flat on the body and the outline shrinks to a coat-shaped blob |
| Silhouette, gray fur | fluffy, 6 to 10 cm, stands 45 to 70 degrees off the skin, outline soft and lumpy | thin strokes lying along the skin, with a collar, sleeve cuffs and mitts where the length masks step |
| Structure | locks: hairs gathered into tapered clumps with dark gaps between them (the close-up frame is nothing but clumps and whorls) | every strand separate, parallel, the same thickness: reads as needles at rest and as scratched wire in motion |
| Colour | tufts are irregular patches a few centimetres across that interleave at their borders | rectangular blocks with straight horizontal and vertical borders (a grid in rest space) |
| Light | soft key from the upper left, visible gradient from lit side to shade side, deep soft shadow between tufts, bright fringe | flat poster colour; no shadow of one tuft on another; no shadow of the arm on the torso; near-black streaks at roots and a black hole at the crown |
| Softness | motion blur on every fast frame; tips dissolve | one-pixel hard lines, stair-stepped, no blur |
| Grounding | near-white floor, soft contact shadow that touches the feet, a long soft shadow toward the wall | a blurred blob left of the figure that does not meet the feet; in v7 the floor is mid grey with a hard bright band at the left edge |
| Motion | the fringe is thrown outward on the turn and falls back in about half a second | the coat smears around the body in a swirl of crossing directions and keeps writhing; the frame-to-frame difference of the clip never returns to its starting level within the 2 s after the stop (it reads 9 to 13 of 255 before the turn, 33 at the peak, 13 to 17 at 2.5 to 2.9 s; the body may still be moving, section 9) |

### The five most damaging defects, in order

1. **No clumps.** Fix: guides and clumped hairs (section 4), tufts by nearest guide.
2. **No light transport in the coat.** Fix: Hair model with the attenuated shadow, a coat-coloured body, the saturating scatter term (section 5).
3. **The solver throws and then cannot settle.** Fix: the DFTL correction, root rotation carried, neighbour friction, a fixed step (section 3).
4. **The groomed shapes are wrong for every look.** Fix: lift and whole-length bend stiffness per look, noise in place of landmark steps, an undercoat (sections 3.5, 4.4).
5. **No softness and weak grounding.** Fix: coverage, tip fade, motion blur in clips, shadows cast by the lines onto a light floor (sections 5.4, 5.5).

## 2. The sources, and what each one ships

| Source | Read how | What it is |
|---|---|---|
| Frostbitten Hair WebGPU, MIT, <https://github.com/Scthe/frostbitten-hair-webgpu> | cloned; `src/passes/simulation/**`, `src/passes/hairShadingPass/**`, `src/constants.ts` | every strand simulated, Verlet + position constraints, grid for friction and volume, software rasteriser |
| TressFX 4.1, MIT, <https://github.com/GPUOpen-Effects/TressFX> | cloned; `src/Shaders/TressFXSimulation.hlsl`, `TressFXLighting.hlsl`, `src/TressFX/TressFXSettings.h` | guides simulated, follow hairs by offset, VSP, capsules, Kajiya-Kay with two lobes |
| Müller, Kim, Chentanez, "Fast Simulation of Inextensible Hair and Fur", VRIPHYS 2012, <https://matthias-research.github.io/pages/publications/FTLHairFur.pdf> | PDF text | Dynamic Follow-The-Leader; fur of 100,000 strands with grid friction and repulsion |
| Karis, "Physically Based Hair Shading in Unreal", 2016, <https://blog.selfshadow.com/publications/s2016-shading-course/karis/s2016_pbs_epic_hair.pdf> | PDF text (speaker notes) | lobes, the scatter stand-in, shadows |
| Tafuri, "Strand-based Hair Rendering in Frostbite", 2019, <https://advances.realtimerendering.com/s2019/hair_presentation_final.pdf> | PDF text | grid interactions, dual scattering, deep opacity, thin strands, timings |
| SETech Strand Hair, <https://split-e.net/demos/hair/> and <https://split-e.net/blog/webgl-to-webgpu-compute/> | pages | prose only; no counts, constants or timings are published |
| Macklin et al., "Small Steps in Physics Simulation", 2019, <https://diglib.eg.org/handle/10.1145/3309486-3340247> | abstract | substeps beat iterations |
| Unreal groom interpolation, <https://dev.epicgames.com/documentation/unreal-engine/groom-interpolation-in-unreal-engine> | page | guide binding options |
| Lengyel et al. 2001, <https://www.hhoppe.com/proj/fur/> | page | shells and fins |

## 3. Simulation

### 3.1 What shipped solvers do each step

| | Frostbitten Hair | TressFX 4.1 | Müller 2012 | SETech | `kernel_guides` today |
|---|---|---|---|---|---|
| Integration | Verlet; displacement blended with the grid's mean displacement (`integration.wgsl.ts`) | Verlet with `decay = exp(-damping × dt × 60)` (`TressFXSimulation.hlsl:440`) | PBD, eq. 1 to 4 | XPBD | explicit velocity, `exp(-damping dt)`, quadratic drag |
| Time step | fixed `1/30` (`constants.ts:275`: "It's fine to hardcode delta time. It guarantees stability") | fixed per frame | 0.01 s in the rope test | not stated | frame delta ÷ 2 substeps |
| Length | PBD stretch, both ends moved by inverse mass, stiffness 1.0, inside 7 iterations | 2 iterations (`m_lengthConstraintsIterations(2)`), red-black pairs | follow-the-leader, one pass, plus eq. 9 | "inextensible with a follow-the-leader projection" | follow-the-leader, two rounds, **no eq. 9** |
| Global shape | pull to the skinned rest position, 0.2, full over the first 10 % of the strand, fading over the next 75 % (`globalExtent 0.1`, `globalFade 0.75`) | stiffness and range per asset (defaults 0, 0) | none | "local and global constraints" | one hold: `stiffness 42`, to 5 % by 40 % of length |
| Local shape (bend) | triangle bending (Kelager 2010) 0.3, whole strand, tail matched to the rest tangent | 0.9, 2 iterations, whole strand | none | yes | none along the strand |
| Body motion | hair is skinned rigidly with the head in the demo | **VSP**: 0.8, forced to 1 over a pseudo-acceleration threshold 1.4 | "characters constantly add energy" | not stated | `follow 0.45` of the root's linear velocity, as the frame of the air |
| Hair on hair | 64³ grid: mean velocity (friction 0.3) and density gradient (volume preservation) | none; follow hairs move as their guide | grid: eq. 10 friction, eq. 11 repulsion | not stated | none |
| Colliders | one sphere and an SDF of the face, skipping the 3 points nearest the root | capsules; a hit also resets the previous position (kills velocity) | 8 ellipsoids; **none for fur** | head colliders | one capsule a strand plus the torso |
| Wind | per strand jitter and phase, lull inside and behind colliders | four cone directions blended per strand, `-cross(cross(v, w), v)` | none | not stated | none |
| Counts | every strand of the asset, 7 iterations | guides plus follow hairs | 100,000 strands, 684,000 particles for the furry monster; 47,000 hairs at 25 fps on a GTX 480 | "tens of thousands" of fibres | 110,000 × 8, all simulated |

Frostbite's own numbers (slide 34, regular PS4, 900p): 10,000 strands of 240,000 points, physics 4.7 ms; 15,000 strands of 75,000 points, physics 0.4 ms, render 1.9 ms.

### 3.2 "Thrown wires": the missing velocity correction

`kernel_guides` lines 137 to 146:

```wgsl
var d = x - prev;
...
x = prev + d * (segment / max(length(d), 1e-6));
...
hereVelocity = (x - oldPosition) / max(dt, 1e-4);
```

This is follow-the-leader used as the projection of a dynamic step with the plain PBD velocity update. Müller et al., section 3.2: "moving just the second particle corresponds to the situation in which the first particle has infinite mass … a system with masses m, sm, s²m, … with s → 0 is simulated", and "this straight forward method yields the strange behavior shown in Figure 3". Every point throws everything below it "effortlessly", and "none of its motion is propagated to the parents". That is a whip: the owner's thrown wire.

The paper's fix, eq. 9, with `d(i+1)` the correction the projection applied to the next point:

```
v(i) = (p(i) − x(i)) / Δt + sdamping × (−d(i+1)) / Δt        sdamping in [0, 1]
```

"For sdamping = 1 the uneven masses are completely compensated for but with the introduction of numerical damping … For sdamping smaller but close to 1, damping is reduced" (Figure 4 uses 1 and 0.9). The paper's conclusion is the brief's hard stop in one line: "zero-stretch in a single iteration per visual frame", and the damping is welcome because "characters constantly add energy".

The kernel already walks one station past its own (`last = min(station + 1u, STATIONS - 1u)`), so the term costs nothing:

```wgsl
var pull = vec3f(0.0);                       // sum of length corrections of the point being walked
for (var round = 0; round < 2; round += 1) {
  ...
  let before = x;
  x = prev + d * (segment / max(length(d), 1e-6));
  pull += x - before;
}
if (i == station)      { here = x; hereVelocity = (x - oldPosition) / dt; }
if (i == station + 1u) { hereVelocity -= ctx.params.settle * pull / dt; }   // settle 0.9 .. 1.0, Müller eq. 9
```

Cost: none. Expected: tips stop cracking past the strand, and the swing after a stop loses energy each time the chain straightens.

### 3.3 "Carried by a fast body": velocity shock propagation

TressFX computes, per strand, the rigid motion of its first segment between two frames and applies it to every point's current and previous position (`TressFXSimulation.hlsl:697`–`716`, `:750`–`758`):

```hlsl
float4 rot   = QuatFromTwoUnitVectors(u, v);          // old root direction to new
float3 trans = pos_new[0].xyz - MultQuaternionAndVector(rot, pos_old[0].xyz);
float accel  = length(pos_new[1] - 2.0 * pos_old[1] + pos_old_old[1]);
if (accel > vspAccelThreshold) vspCoeff = 1.0f;
...
pos_new_n.xyz = (1.f - vspCoeff) * pos_new_n.xyz + vspCoeff * (MultQuaternionAndVector(vspQuat, pos_new_n.xyz) + vspTrans.xyz);
pos_old_n.xyz = (1.f - vspCoeff) * pos_old_n.xyz + vspCoeff * (MultQuaternionAndVector(vspQuat, pos_old_n.xyz) + vspTrans.xyz);
```

Defaults `m_vspCoeff(0.8f)`, `m_vspAccelThreshold(1.4f)` (`TressFXSettings.h:39`–`40`). AMD's note on it (<https://gpuopen.com/tressfx-4-simulation-changes/>): "propagating acceleration from the root of the hair to the tip according to a weighting factor … At one, the fur will move completely rigidly … there's a threshold setting to only enable it under fast motion."

The kernel's stand-in, lines 116 to 123:

```wgsl
let carried = r.rootVel * ctx.params.follow;
var velocity = old.velocity - carried;
...
x = old.position + (velocity + carried) * dt;
```

Two differences. It carries nothing: `carried` is subtracted and added back, so it only changes the frame the damping acts in. And `rootVel` is the root's linear velocity: on a turn, a point 30 cm from its root on a body rotating at 6 rad/s needs 1.8 m/s the root does not have (derived), so the strand is left behind and then yanked by the length projection. That is the swirl at 1.5 s.

Change: `kernel_roots` also keeps last frame's `normal` and `groom` (it already keeps `last`), so the guide kernel can build the root frame's rotation. Then, before integrating:

```wgsl
let R = rotationBetweenFrames(r.lastNormal, r.lastGroom, r.normal, r.groom);   // mat3x3f
var c = ctx.params.carry;                                   // 0.3 .. 0.5 for a coat that should swing
if (length(r.rootAccel) > ctx.params.snap) { c = 1.0; }     // a tracking spike or a jolt moves the coat rigidly
let carriedPos = r.position + R * (old.position - r.last);
let startPos   = mix(old.position, carriedPos, c);
let startVel   = mix(old.velocity, R * old.velocity, c);
```

TressFX's 0.8 is for head hair that must not lag; the brief wants the lag to read, so start lower and let the threshold do the protecting. The threshold is also the brief's "reject large tracking spikes before they inject energy". `maxSpeed` then becomes a last guard, as TressFX's `g_ClampPositionDelta` is (`TressFXSimulation.hlsl:960`).

### 3.4 "Vacuumy", "too light", "freaks out too long"

Three causes, none of them the damping number: TressFX's default `m_damping(0.08f)` is `exp(-0.08 × 60 × dt)`, 4.8 per second, the same as the kernel's 5.

- **Each strand is alone.** In every reference a strand's velocity is pulled toward the coat's around it. Müller eq. 10: `v ← (1 − sfriction) v + sfriction vgrid`. Frostbitten: `finalPointDisp = mix(pointDisp, gridDisp, friction)` with `friction: 0.3` at a 1/30 step (`integration.wgsl.ts`, `constants.ts:281`), its README: it "stops single strands from fluttering". Frostbite slide 8: "strand interactions, like friction, volume preservation and aerodynamics, are calculated using a grid". Damping against the air slows the whole coat (floaty); damping against the neighbours removes only the disagreement, so the mass moves together and at full speed. That is what "weight" looks like.
- **The settle time is the damping alone** (derived). A point with velocity decay `c` per second on a spring or pendulum loses amplitude at `c/2`: with `damping 5` the 2 % settle time is `4 / 2.5 = 1.6 s`, whatever `stiffness` is. A 0.3 m strand under `gravity × weight = 15.7` swings at 1.15 Hz with damping ratio 0.35: two to three visible swings. One overshoot and rest inside 0.5 to 0.7 s needs a ratio of 0.5 to 0.7, which the DFTL term and neighbour friction supply without making the first throw slower.
- **`weight` multiplies gravity** (line 118). The pendulum then runs √1.6 = 1.26 times faster. A faster swing reads smaller and lighter. Remove it; heaviness is lag behind the body (3.3), agreement with neighbours, and a low drag-to-inertia ratio at the tip.
- **The hold's frequency depends on the step** (derived). Line 125, `x = mix(x, rest, 1.0 - exp(-stiffness * grip * dt))`, moves the position and the velocity is then read from the position change, so it acts as a spring of `ω² ≈ stiffness × grip / dt`. At 2 substeps of 60 fps the tip (`grip 0.05`) rings at 2.5 Hz; at 30 fps the same network rings at 1.8 Hz. Frostbitten fixes `dt` and divides each stiffness by the iteration count (`hairSimIntegrationPass.wgsl.ts`); XPBD's compliance does the same job (from memory: `Δx = −C / (1 + α/Δt²)`). "Small Steps": "a single large step with n constraint iterations is less effective than n smaller steps, each with one iteration". Use a fixed step of 1/120 s, one projection a step, at most four steps a frame after a stall (TARGET.md's unbuilt "substeps bounded").

**Neighbour friction inside the engine's limits.** A kernel has no atomics, so the grid splat of Frostbitten (`densityVelocityGrid.wgsl.ts:114`, `atomicAdd`) is out. A kernel does read its own population's previous state, so a guide can read other guides. On the first run each guide finds its four nearest guides in the reference pose (4,000 × 4,000 distance tests once, derived) and stores their strand numbers in a `vec4u`; each step:

```wgsl
var mean = vec3f(0.0);
for (var k = 0u; k < 4u; k += 1u) { mean += pointAt(q.near[k] * STATIONS + i).velocity; }
velocity = mix(velocity, mean * 0.25, ctx.params.together);     // 0.2 .. 0.4; Müller eq. 10 on neighbours, one frame late
```

The same four reads give a repulsion: push a point away from a neighbour's point when closer than their reference spacing (Müller eq. 11 moves along the density gradient; this is its neighbour form, my adaptation, not a quoted method). Müller: "hair-hair repulsion is needed to get volumetric hairstyles", and for fur "hair-hair repulsion makes the hairs move away from the skin", to the point that the furry monster has no body collision at all. That is the remedy for the coat collapsing flat in the turn.

### 3.5 Shape: why the long looks hang wrong

Lines 105 to 106 and 124:

```wgsl
let out = mix(ctx.params.lift, ctx.params.lift * (1.0 - ctx.params.curl), ti);
let shape = normalize(r.groom * (1.0 - out) + n * out + down * ctx.params.curl * ti * 0.5);
let grip = mix(1.0, ctx.params.tipLoose, smoothstep(0.0, max(ctx.params.held, 0.02), ti));
```

With `lift 0.35`, `held 0.4`, `tipLoose 0.05` the strand leaves the skin at about 20 degrees and is free after 40 % of its length. Shipped solvers keep bend stiffness along the whole strand (TressFX 0.9 with 2 iterations; Frostbitten 0.3, with its global hold over the first 10 % and fading out by 85 %). Make it two terms: a local one, constant along the strand, toward `prev + restDirection(i) × segment` (already the kernel's `rest`), and a global one near the root only. Starting values per look, to be judged from clips:

| Look | Length | Lift | Local stiffness | Guides | Hairs | Clump at tip |
|---|---|---|---|---|---|---|
| Long Pom-Pom | 18 to 28 cm | 0.8 to 1 (stands out, then droops) | high: tufts hold a cone | 800 to 1,500 | 40,000 to 60,000 | 0.8 to 0.95 |
| Combed Fur | 6 to 10 cm | 0.5 to 0.7 | medium | 4,000 to 6,000 | 110,000 to 125,000 | 0.5 to 0.7 |
| Velvet Pile | 1 to 2 cm | 0.9 | none needed (no solver: a posed kernel) | 0 | 125,000+ or shells | 0.2 |
| Long Filaments | 0.6 to 1 m, 1 to 2 cm thick | 1 | very high, 12 to 16 points | 300 to 600 | the guides themselves | 0 |

Guide counts are derived from the tuft size seen in the frames against a body surface of about 1.9 m² (from memory): 1,000 guides is a tuft every 4.4 cm, 5,000 one every 2 cm.

### 3.6 Body transport and collision

- The attach is the established one: Unreal binds a root to its closest skin triangle and offers "the local skin rigid transform" or RBF for the rest (interpolation page). `kernel_roots` lines 72 to 87 carry the comb by the triangle's own edges, which also carries shear; that is fine for a comb direction.
- Frostbitten skips collision for the three points nearest the root ("they are going to be naturally close to mesh"); the kernel instead removes the inward component near the root (lines 139 to 140). Equivalent.
- TressFX on a capsule hit sets the previous position to the current one (`:969`), killing the velocity at contact. The kernel's friction (line 134) blends toward the skin's motion by `friction × 0.5 = 0.1`. For a coat lying on a body use the TressFX form scaled: at contact, velocity relative to the skin times `(1 − friction)` with friction 0.5 to 0.8.
- Crossed arms (TARGET.md: "will pass through"): the reference answer is all capsules for every strand (TressFX loops its capsule list; 8 ellipsoids in Müller). Sixteen capsules a point is cheap for 4,000 guides and dear for 110,000 strands, one more reason for item 3. It needs the colliders as a population beside the roots (T1906b).

## 4. Guides to hairs

### 4.1 What the references do

| System | Simulated | Rendered | Hair from guide |
|---|---|---|---|
| TressFX | guides | guide + N follow hairs each | `followPos = guidePos + (tipSeparation × t + 1) × rootOffset`: one guide, a fixed offset, spreading toward the tip (`TressFXSimulation.hlsl:994`–`995`) |
| Unreal | "Hair to Guide Density … the ratio of strands used as guides" | all strands | nearest guides chosen at build time by root distance or curve shape; "Randomize Guide … to break up clumps"; "a single guide" as the cheap option |
| SETech | guides, one thread each | "tens of thousands of rendered fibres", built in the vertex shader "straight out of the solver's node buffer" | not published |
| Frostbite, Frostbitten | every strand ("probably not something someone would do in a game", slide 34) | every strand | none |
| Müller | every strand | every strand | none; notes a hair blower "would be difficult to handle with the key hair approach" |

Blending across body parts is avoided the same way everywhere: the guide of a hair is chosen once, in the reference pose, where limbs are apart, and never by distance in the current pose. `kernel_roots` already picks the body part in the reference pose (lines 100 to 126); a hair takes a guide only from its own part.

### 4.2 The change

Sprinkle's guarantee, "a prefix of Count is a prefix of 2 × Count" (T1888b), means the first G roots are a uniform subset: they are the guides, with no second scatter. `kernel_guides` runs on G × 8 points with everything in section 3. A second kernel, stateless, makes the hairs:

```wgsl
// one thread per hair point; lookup = the guides; nothing of its own is read back
let g  = guideOf(hair);                                    // chosen in the reference pose, same body part
let G0 = lookupAt(g * STATIONS);                           // carries the root frame: position, normal, groom
let Gi = lookupAt(g * STATIONS + station);
let t  = f32(station) / f32(STATIONS - 1u);
let disc   = sqrt(h1) * radius * vec2f(cos(TAU * h2), sin(TAU * h2));
let offset = G0.groom * disc.x + cross(G0.normal, G0.groom) * disc.y;
let gather = 1.0 - ctx.params.clump * pow(t, ctx.params.clumpShape);     // 1 at the root, 1 − clump at the tip
q.position = Gi.position + offset * gather + frizz(hair, t) * ctx.params.frizz * t;
q.along = t * mix(1.0 - ctx.params.lengthVary, 1.0, h3);                 // per-hair length, read by Tip Width and coverage
```

- This is TressFX's follow hair with the spread turned into a gather. Tufts taper to a point, which is the silhouette of both fur references.
- Per-hair variation is what stops a clump reading as a cone of parallel lines: frizz (a fixed noise offset growing with `t`), length variation of 20 to 40 %, a share of strays (5 to 10 % of hairs with `clump` near 0), and colour jitter. These are the standard groom modifiers (Houdini's Clump, Frizz and Length; from memory).
- **The one-lookup limit.** A hair needs its own root and its guide: two populations. Until Copy (T1906b) lands, the follow-hair form above needs only the guide, at the price that a hair's root sits on the guide root's tangent plane, not on its own triangle: an error of `radius² / (2 × limb radius)`, about 4 mm for a 2 cm clump on a forearm (derived). Under a coat-coloured body that is invisible. With Copy, the root rides on `in` and the brief's "keep their roots on their own triangles" is met exactly.
- An engine alternative worth a design line in T1889b: copies of a line in the Lines vertex stage (count, radius, gather), which is SETech's shape and needs no 880,000-point buffer. It is generic (cables, trails), but it puts groom words on a geometry mode, which D0 of the strands design rules out; the lead decides.

### 4.3 Tuft colour

`kernel_roots` line 54:

```wgsl
let cell = vec3u(vec3i(floor(p.position / max(ctx.params.tuft, 0.005))) + vec3i(512));
```

Axis-aligned cubes in rest space: the straight block borders in every render. Take `tuft` from the hair's guide (a hash of the guide's number). The cells become the surface's own Voronoi cells, and choosing between the two nearest guides with probability by distance (Unreal's Randomize Guide) interleaves the borders as the reference does.

### 4.4 Undercoat and bald places

The crown hole and the bare top of a raised arm have one cause: the comb is "down the surface" (`kernel_roots` line 68), so on up-facing skin every strand leaves in a different horizontal direction and nothing covers the root. The references have no such place because (a) the coat stands off the skin there (lift), (b) there is a second layer. Fixes, cheapest first: make `lift` rise to 1 where the reference normal faces up; colour the body as the coat; add an undercoat of short upright hairs (1.5 to 3 cm, no solver, 60,000 to 125,000 lines, or shells per section 6). The kernel's own patch for it (line 174, `covered = 1.0 - smoothstep(0.15, 0.75, n.y)`) lights exposed roots instead of covering them, and should go with the rest of the kernel's lighting.

## 5. Shading, shadow, softness

### 5.1 The model

The kernel's light (lines 164 to 185) is Kajiya-Kay per point into `tint`, drawn unlit. TressFX's Kajiya-Kay has two shifted lobes (`TressFXLighting.hlsl:159`–`181`: primary shifted toward the root by twice a 10 degree cone angle, secondary toward the tip by three times, `Kd`, `Ks1`, `Ex1`, `Ks2`, `Ex2`). Karis replaces it with the three paths R, TT, TRT; Frostbitten ships `specular 0.9`, `weightTT 0.0` ("It needs depth test as light ignores meshes"), `weightTRT 1.4`, `roughness 0.3` (`constants.ts:203`–`215`). The Hair model built in slice 3 is the Primary lobe plus a diffuse, evaluated per fragment from the scene's lights. Nothing in the kernel's version is worth keeping.

### 5.2 Dark roots without dead patches

Every reference darkens the inside of the coat by how much hair lies between the point and the light:

- Karis, slide 44: "I rely on shadows for the shading model. It is absolutely vital to the look … Shadow maps are PCF filtered with an exponential falloff instead of a hard comparison. The result is volumetric looking without any provided normals."
- TressFX (`TressFXLighting.hlsl:194`–`203`): `numFibers = depthBehindFirstSurface / (fiberSpacing × fiberRadius)`, at least 1 when occluded, transmittance `pow(1 − hairShadowAlpha, numFibers)`.
- Frostbitten: shadow map with PCF or PCSS, capped (`shadows: 0.5`, "Limit how much shadows affect the scene … Non-physical, but makes things prettier"), plus `attenuation: 30.0` times the depth behind the first visible strand, standing in for Beer-Lambert.
- Frostbite: deep opacity maps, "4 deep opacity map layers", feeding dual scattering (slide 28).

The kernel instead uses position along the strand: `depth = mix(mix(1.0, rootShade, covered), 1.0, smoothstep(0.0, 0.7, t))`. A root in the open is as dark as a root under 10 cm of coat, and the patch for it keys on `n.y`, which is wrong the moment an arm is raised. Slice 3's attenuated receive (`exp(−σ × depth behind the map's first surface)`) is the TressFX and SETech form. Start σ from TressFX's reading: one fibre spacing of depth should pass `1 − alpha`; with a 4 mm spacing and alpha 0.35, σ ≈ 108 per metre (derived), so 2 cm into the coat passes 12 %. Cap the darkening as Frostbitten does (floor of 0.3 to 0.5 on a light coat) and set Root Shade to 1.

### 5.3 A light, saturated coat needs the scatter term

Karis slide 36: without multiple scattering "it's still missing something. Especially for light hair". Frostbite slide 25: it is what gives "realistic color saturation and sense of depth/volume, especially for lightly colored hair". The cheap stand-in, as Frostbitten wrote it from Karis' slide 39 (`hairShadingPass.wgsl.ts:216`–`234`):

```wgsl
let fakeNormal = normalize(toCamera - tangent * dot(toCamera, tangent));
let diffuseScatter = (saturate(dot(fakeNormal, toLight)) + 1.0) / (4.0 * PI);
let tint = pow(baseColor / luma, vec3f(1.0 - shadow));
return sqrt(baseColor) * diffuseScatter * tint;
```

The third line is the one this project lacks: in shadow the colour is raised to a higher power of its own chroma, so the shaded side of a pink tuft goes deep saturated pink, not grey or black. Slice 3 kept its diffuse on the body-form normal and dropped the square root (strands design 11.4); it does not say whether the shadow tint exists. Add it to the Hair model if absent. The pom-pom reference's shaded sides are exactly this.

### 5.4 Softness at 2.4 mm a pixel

The stage camera (`fov 34`, 4.3 m) shows 2.63 m of height in 1,080 pixels: 411 pixels a metre (derived). Real fibres are "~17-181 µm" (Frostbite slide 3), under a tenth of a pixel. Frostbite, slides 28 to 30: "Width is usually less than pixel size", so "take the pixel size into account when tessellating, and increase the width appropriately, or we will risk getting missing or broken up hair strands", and "Just enabling MSAA does not really help". TressFX thins the tip (`lerp(1.0, FiberRatio, fractionOfStrand)`, `TressFXStrands.hlsl:94`) and turns the lost width into alpha (`ComputeCoverage`, `TressFXRendering.hlsl:104`). Frostbitten fades the last shading point to transparent.

`geometry_guides` draws `scale 0.0016` tapering to a quarter: 1.3 pixels at the root and 0.3 at the tip if Beam's scale is a half-width, half that if not. Either way the outer half of each strand is a sub-pixel line with no coverage, which is the aliasing and the needle look. Lines slice 1 has the pixel floor, slice 4 has coverage and tip fade: slice 4 is the next slice this project needs, ahead of subdivision. What a strand count buys at this framing (derived, 1.2 pixel floor, front silhouette about 110,000 pixels for a short coat and 250,000 for the pom-pom):

| Coat | Hairs | Pixels a hair | Layers of overdraw | Verdict |
|---|---|---|---|---|
| Velvet, 1.5 cm | 125,000 | 7 | 8 | enough to close the surface; shells compete (section 6) |
| Combed, 8 cm | 125,000 | 40 | 45 | plenty; spend on clumps and coverage, not count |
| Pom-pom, 25 cm | 110,000 | 123 | 54 | far too many: 40,000 to 60,000 wider hairs draw the same picture |
| Filaments | 500 tubes of 1.5 cm | n/a | low | a different primitive (tube normal, slice 1 has it) |

### 5.5 Stage

- The floor shadow is a blurred matte from a second render (`wgsl_floorshadow`), offset by the shadow light and not joined to the feet. With lines casting (slice 2, 0.98 ms measured) the key's own map gives the floor a shadow that meets the feet and has the coat's fringe in it. Keep ambient occlusion for contact.
- The reference floor is near white and slightly glossy and the wall's colour bounces into it; `material_floor` is 0.46 grey. Raise it to about 0.8 and let the key's fall-off make the gradient.
- Every fast reference frame is motion blurred. For clips, sample time inside the frame (`--spp`, if it does that; section 9). Live, the coverage slice's tip fade is the available softness.

## 6. Fur: shells, fins or strands

Lengyel et al.: fur as "a series of concentric shells of semi-transparent medium", with "'fins' normal to the surface" to "improve the visual quality of the fur near silhouettes"; the page's hindsight adds that "the shells can be sheared with a simple physical simulation". Shells have no point that can swing and no tapered lock at the silhouette.

| | Shells (+ fins) | Strands |
|---|---|---|
| Wins when | pile shorter than about 8 pixels (2 cm here), viewed mostly face-on, motion is a shear | anything that swings, clumps or forms the silhouette |
| Cost here | 16 to 32 passes of the body's 110,000 front pixels, alpha tested (derived: 2 to 4 M fragments) | 125,000 × 8 points: 3.7 ms measured with shadow (strands design 11.3) |
| Fails as | banding at grazing angles, a hard silhouette without fins | sparkle and aliasing without coverage |

For this project: Velvet Pile and the undercoat are the two shell candidates, as the addendum and D21 already say. Strands at 125,000 cover a 1.5 cm pile (table in 5.4), so benchmark shells only if the velvet sheen fails with strands. The typical shell count is from memory (16 to 32); the page gives none.

## 7. Motion direction for weight

Sources give mechanisms, not frame counts; the numbers here are derived from the damped-oscillator arithmetic of 3.4 and should be judged from clips (the owner's rule: motion review, not stills).

| Reads as heavy | Reads as light |
|---|---|
| lag behind the body on the start of a move (carry 0.3 to 0.5), then catching up | follows instantly, or floats behind |
| one overshoot after a stop, at rest in 0.5 to 0.7 s (damping ratio 0.5 to 0.7) | several swings over 1.5 s or more (ratio 0.2 to 0.35: today) |
| tufts move as masses; neighbours agree | every strand has its own phase |
| swing frequency set by length and real gravity (0.9 Hz for 0.3 m) | faster swing (`weight 1.6` gives 1.15 Hz) |
| tips trail the mid-strand by a visible fraction of a cycle | the strand moves as one stick, or the tip whips ahead |

TressFX's defaults say the same thing from a game's side: carry most of the body's motion (0.8), hold local shape hard (0.9), damp at 4.8 per second, 2 length iterations.

## 8. What to throw away, and what to keep

**Throw away**

- All lighting in `kernel_guides`, and its typed-in light and eye. TARGET.md already calls it a stand-in; the replacement is built.
- Beam drawing of the coat.
- The rest-space grid tuft hash.
- `weight`.
- The `covered` term and the root-to-tip shade ramp as the only self-shadow.
- One independent solver per rendered hair, **on look grounds, not cost**: 110,000 uncoupled strands cannot form tufts and need a friction model the engine cannot splat. The cost of today's solver is unmeasured (TARGET.md), and Frostbite's and Müller's numbers suggest it would fit; do not claim a saving before T1898b's measurement.
- The floor-only render and blur for the shadow, once lines cast.

**Keep**

- The attach in `kernel_roots` and its reference-pose choice of body part.
- One thread per point re-walking its strand: it is the engine's race-free form of the "one thread per strand, walked root to tip" that SETech and Müller use. At 8 points it costs 4.5 station solves a point on average (derived).
- Follow-the-leader for length, with eq. 9 added.
- Capsules from the posed body and the floor plane.
- The landmark masks only until the live body arrives: they are tied to the fixture's vertex numbers, and HMR Studio's mesh has others.

## 9. Not verified

- **SETech**: no guide count, fibre count, points per strand, iteration count or frame time is published on either page. Its "XPBD", "follow-the-leader" and "one depth layer with exponential absorption" are quoted prose.
- **The Method Studios reel** was not watched; motion claims about the reference come from the stills and the brief's wording.
- **Settle time of the current coat**: the clip has no long hold, and its frame difference is above zero before the turn, so body motion and coat motion are not separated. The 1.6 s figure is derived from the kernel's constants.
- **TressFX's VSP threshold unit**: 1.4 is a position second difference per frame in asset units; the scale of AMD's assets was not checked. The Ratboy fur settings and the developer guide were not read.
- **Karis' lobe constants** (shifts, roughness multipliers): the PDF text holds the speaker notes, not the slide equations. The strands design's own caveat (written from memory, to be checked) stands.
- **Frostbite**: strand width in pixels, deep opacity resolution and the interpolation plan are not in the extracted text.
- **Lipp et al. 2026** and the cloth and dust references were not read for this note.
- **Whether `pnpm render --spp` samples time** within a frame, and whether slice 3's Hair model has the shadow-saturation tint.
- **Slide numbers** for Karis and Frostbite are read off extracted text, where a number may belong to the slide before or after: each may be one off.
- Slices 1 to 3 are on `main` (`git branch --contains 8824f4df`); the saved network still draws Beam, and they were not run here.
- **Body surface area, shell counts, Houdini modifier names, the XPBD formula**: from memory.
- **Solver and frame cost of anything proposed here**: nothing was run.

## 10. The action list with cost and dependencies

| # | Do | Visible gain | Cost | Depends on |
|---|---|---|---|---|
| 1 | Lines + Material · Hair replace Beam and kernel light | real key, fill, rim; shadows of arm on torso and coat on floor | network edit; 3.7 ms measured for 125,000 × 8 | T1889b slices 1 to 3 (on `main`) |
| 2 | Attenuated shadow, Root Shade 1, coat-coloured body | no dead patches; depth between tufts | parameters | slice 3 |
| 3 | Guides (first G roots) + stateless hair kernel with clump, frizz, length variation | tufts; pointed silhouette; coherent motion | one new kernel; solver work falls by 20 to 100 times | one lookup today (follow-hair form); exact roots need T1906b |
| 4 | DFTL eq. 9 | no whip; faster settle | 3 lines | none |
| 5 | Root rotation carried, with the acceleration threshold | the turn throws the fringe out instead of smearing it; spikes rejected | two attributes on roots, 10 lines | none |
| 6 | Neighbour friction and spacing on guides; remove `weight` | the coat moves as a mass; volume kept in a turn | a first-run neighbour search, 4 reads a point | item 3 (affordable only at guide counts) |
| 7 | Whole-length bend term + root-only global hold; per-look lift | pom-pom stands out; fur is fluffy | kernel edit, tuning from clips | item 3 |
| 8 | Fixed 1/120 s step, bounded | same motion at 30 and 60 fps | kernel or engine substep setting | check what `substeps` offers; else a T1890b note |
| 9 | Tuft id from the guide, jittered borders | organic colour patches | with item 3 | item 3 |
| 10 | Undercoat population; lift up on up-facing skin | no crown hole, no bare limb tops | one posed kernel, one Lines geometry, about 1 to 2 ms (derived from 11.3) | slices 1 to 3; shells are T1889b D21's row |
| 11 | Coverage and tip fade; SSAA 2x for stills meanwhile; time-sampled clips | soft tips, no crawl | engine slice | T1889b slice 4 |
| 12 | Three-way timing and a stop-and-hold clip | a budget; a measured settle time | one session | T1898b |
