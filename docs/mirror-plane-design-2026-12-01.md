# A mirror plane on the Render (T1915b, pom-pom stage gap 7)

Written before the build, 2026-12-01.

## The defect

`projects/pom-pom-mirror` gets its floor reflection from a post chain that walks mirrored rays
through the Render's depth picture (`wgsl_reflect`, `blur_reflect`, `wgsl_floor`). A floor pixel
behind the figure needs the lit wall the figure hides on screen; the ray finds nothing, so the
floor loses the wall's glow there and the figure prints a dark shape of itself on the floor.
Reflections also stop at the frame's edge. Screen space cannot know what is hidden.

## How others do it

| | What it is | Clip at the plane | Blur | Who is reflected | How a material reads it |
|---|---|---|---|---|---|
| Unreal, Planar Reflection actor [1] | The level rendered again from the reflected direction ("your entire scene rendered twice") | A project-wide global clip plane | Prefilter Roughness, reached at Prefilter Roughness Distance | Primitive Render Mode: all, all but hidden, or a Show Only list | Automatically; faded by Distance from Plane and Angle from Plane |
| Notch, Planar Reflection node [2][3] | A second render about the node's plane, forward rendering only | Not documented | None of its own; the guide says lower the Width/Height and add a post blur | A Reflected Nodes input | Not documented; Reflection Blend Amount on the node |
| TouchDesigner [4][5][6] | No node. Forum idiom: a second Render TOP from a mirrored camera, masked by the floor, textured onto the floor by a shader | None exposed (`gl_ClipDistance` was not available, 2016); Camera COMP has a Custom Projection Matrix | By hand, on the TOP | The second Render TOP's own geometry list | A hand-written lookup |
| Loom today | A post chain over the depth picture (screen space) | n/a | One Blur, mixed in by ray length | Only what is on screen and not hidden | A Custom WGSL per project |
| Loom proposed | The Render's lit draws again through the camera reflected in the plane | An oblique near plane in the matrix: no shader change, no discard | A blur pyramid of the mirror picture, level picked by roughness and the mirrored ray's length | Mirror Scenes / Mirror Exclude, as Shadow Casters / Shadow Exclude | A flag and a strength on the lit materials; Fresnel as the stock model has it |

Sources: [1] https://dev.epicgames.com/documentation/en-us/unreal-engine/planar-reflections-in-unreal-engine
[2] https://manual.notch.one/0.9.23/en/docs/nodes/lighting/planar-reflection/
[3] https://manual.notch.one/0.9.23/en/docs/techniques/reflections-a-practical-guide/
[4] https://docs.derivative.ca/Render_TOP [5] https://forum.derivative.ca/t/resolved-pbr-reflection-issue-099/141001
[6] https://forum.derivative.ca/t/gl-clipdistance-in-glsl/7913.
Not confirmed from an official page: Notch's 1.0 manual page for the node, and how a Notch
material picks the reflection up.

## Design

**On the Render.** Mirror Plane (off by default; off emits the plan and the texts it emits
today). Mirror Point and Mirror Normal (values: moving the plane rebuilds nothing). Mirror
Resolution: Full, Half, Quarter. Mirror Antialias: follows measurement (below). Mirror Scenes and
Mirror Exclude (name lists; empty = every geometry). Mirror Tolerance (how far off the plane a
surface still reads it). Mirror Output and a `Mirror` port. The mirrored draws always read the
frame's shadow maps (no second sweep); a switch to leave them out was asked for and is NOT built:
a casting Spot's cone travels with its shadow slot in the lit text (T1915b slice 1), so a mirror
picture without shadows would also lose the cones, and the taps are the smaller part of the cost.

**The mirrored pass.** With R the reflection in the plane, the mirrored draws use `VP · R` and
the eye `R · eye`: world positions stay true, so lights, shadow maps, projectors and the
environment are read as they are, and the picture a floor pixel needs is at that pixel's own
place in the mirror picture. The z row of `VP · R` is replaced by the plane (Lengyel's oblique
near plane, scaled so every visible point stays under the far plane): nothing below the plane is
drawn, by clipping, in every generator, with no fragment discard (a discard costs Metal its
hidden-surface removal, `docs/strands-hair-design-2026-12-01.md`). No pipeline culls, so no
winding changes. Same lit texts as the picture but for one option: the alpha written is the
length of the mirrored ray from the plane to the fragment, coded `t / (1 + t)` (the backdrop
writes 1: nothing, at infinity). Lines and their coverage prepass are the picture's own draws
with the mirrored eye as viewer. No ambient occlusion, no G-buffer layers; glass is not mirrored
(it would need a pyramid of the mirror picture's own). A geometry whose material reads the mirror
is the mirror and is not drawn in it. The light table is built a second time over the mirrored
view: a fragment finds its ranged lights by its tile and depth, and those are another view's.
With the eye on the wrong side of the plane the mirrored draws carry `skip`.

**Blur.** The mirror picture goes through the glass pyramid's own down-and-blur passes (five
levels). A reading fragment takes the ray length t from level 0 and reads the level
`log2(roughness² · t / (e + t) · F)`, e its distance to the eye and F the mirror picture's
pixels per radian: a cone of the GGX lobe's width (the environment cone's own `roughness²`),
seen from the eye. A foot's reflection is sharp where it meets the foot and soft further out.

**Reading it.** Material · Phong, PBR and WGSL get Mirror Plane (`mirrorPlane`, structure: a
material that does not read it has the text and the bindings it had) and Mirror Plane Reflection
(`mirrorPlaneReflection`, strength, a value). The keys carry the feature's name: they were first
`mirror` and `mirrorReflection`, and `mirror` was a field of a saved Material · WGSL's own
`struct Params`, whose project then failed to open. On Material · WGSL these two keys YIELD: a
Params field of the same name is the author's parameter, the material then reads no mirror plane,
and the node says so (info). The keys the node always had stay reserved, with their refusal. The term is
`mirror · specular tint · Fresnel · Reflection`, and it stands in for the environment's specular
term where the fragment is on the plane (the mirror picture's backdrop is the environment when
one is wired, the Background colour otherwise).

## Accepted limits (each a row if it bites)

- One plane a Render. A second floor at another height (stage C's plinth) reads nothing.
- The blur is not depth-aware: a near thing bleeds into the far backdrop's blur round it.
- Glass is not mirrored; a normal-mapped floor does not distort the reflection.
- A Material · WGSL gets the stock read; a function to call from `surface()` is a follow-up.
