# Lines and Hair: strips drawn as camera-facing ribbons, and a lighting model for fibers (T1889b)

**Status, 2026-12-01: design only. Nothing is built, and nothing in section 7 is measured.** Every cost below is either a figure another note measured (cited) or arithmetic from one, marked "derived". Section 7.4 says what has to be measured before slice 1 fixes its vertex scheme.

Row T1889b and its neighbours T1887b to T1891b, and the consumer's folder `projects/pom-pom-mirror/`, are uncommitted in the main checkout and are not on this branch. They were read there. The acceptance criteria are the brief's two sections "Lighting and material acceptance" and "Surface attachment, simulation and rendering" (`projects/pom-pom-mirror/handoff/LOOM-POM-POM.md`).

**Revised the same day** for three inputs, all uncommitted in the main checkout and read there: the owner's addendum (`projects/pom-pom-mirror/handoff/materials-addendum/LOOM-MATERIALS-ADDENDUM.md` and `WEBGPU-RESEARCH.md`, with the reference sheet `references/fur-and-cloth.jpg`), and the stack survey `docs/hair-stack-td-notch-houdini-2026-12-01.md`, which this note cites for TouchDesigner, Notch, Houdini and Unreal in place of repeating its sources. The revision renamed the mode from Lines to **Lines**, moved everything hair-specific out of the geometry, and added D0, D19, D20 and D21. The file keeps its first name so the links to it hold.

Read for this: `src/nodes/definitions/scene.ts`, `src/nodes/shaders/scene-render.wgsl.ts`, `src/nodes/shaders/scene-lights.wgsl.ts` (head), `src/nodes/definitions/material-wgsl.ts`, `src/points/topology.ts`, `src/points/packing.ts`, `src/runtime/backend/plan.ts`, the vgpu build in `node_modules/vgpu/dist/draw.js`, and the designs `docs/sweep-design-2026-10-05.md`, `docs/mesh-instancing-design-2026-10-05.md`, `docs/lights-from-pointset-design-2026-10-06.md`, `docs/light-cost-investigation-2026-10-06.md`. TouchDesigner and Notch pages were fetched on 2026-12-01 (section 12). Neither program was run. Shading literature that could not be fetched is marked "from memory".

Line numbers are of this branch at `3628c729`.

## 0. The design on one page

- **The input is a strips pointset and nothing else.** Ordered centerlines with `position`, and by name whatever else the producer wrote: width, colour, tangent, position along the line, an id, a shading normal, a frame. The mode knows no solver, no guide and no groom (D0).
- **Lines is a fifth Geometry mode, and the only one that draws a strip.** It is the mode the curve family called "Beam draws a strip". Nothing in it is about hair: it draws trails, cables, a wire figure and tensioned threads as it draws a coat. Beam stays the segment-a-point mode it is, untouched, until a later row folds it in (D1). One instanced draw: an instance is a strand, the vertex index is a station and a side, the topology is a triangle strip. The vertex stage pulls the strand's points from the pointset's packed buffer and expands each station across the one axis the viewer can see. No swept copy, no index buffer, no degenerate joins.
- **It draws through the surface generator**, as a fourth vertex stage beside grid, mesh and mesh instances. Material · WGSL, the Render's light table, received shadows, additive blend and the G-buffer variants are then the surface path's own, which is what the mesh-instancing design ruled for a new kind of draw (its D11, "one generator path").
- **A strand is a stand-in for a cylinder.** So it faces every viewer, the light included: in a shadow sweep the same vertex chunk faces the light. That is why strands cast shadows where a Beam does not.
- **Width is in world units with a floor in pixels.** Below the floor the ribbon stays one floor wide and its coverage drops by the ratio. Coverage is a sample mask written by the fragment stage from a per-strand hash: opaque, depth-writing, order-independent, the same every frame, and exact to assert. MSAA 4x on the Render gives it five levels.
- **Hair is a lighting model**, selected like pbr, phong, lambert and unlit: a new Material · Hair node and a `hair` value in Material · WGSL's Lighting. It is one light block in the generator's one emitter, so the unrolled casting lights and the light table's rows both run it.
- **`surface()` gains `tangent`, `along`, `across`**; the strand's index is `instanceId`. Per-strand values a kernel wrote reach it through the material's `struct Instance`, read at the strand's root.
- **Self-shadow in the required set costs almost nothing beyond the shadow map**: lines as casters, a line receiver that attenuates by its depth behind the map's first surface (one layer, exponential), a body-form diffuse from the root's surface normal, and a kernel-written occlusion scalar. Deep opacity maps are a later slice, gated on a look review and a measurement.
- **The first useful slice set is 1 to 3**: lit camera-facing strands, casting and receiving shadows, with the tangent highlight.
- **One render option follows the camera-facing path**: ribbons oriented by the pointset's own frame, so a twist changes the light (D19). Compute rasterisation and a visibility buffer are evaluated as a future architecture with the measured condition that would start a prototype; the split of representation, visibility and shading is made now so that swap would change no input of the node (D20). Shells and fins are a benchmark in a row of their own (D21).
- **One thing the consumer must know now**: 150,000 fibers of 8 points are 1,200,000 points, and every pointset node refuses above 1,000,000 (section 2.6). 125,000 × 8 or 150,000 × 6 fit.

## 1. How TouchDesigner, Notch and the real-time literature do it

### 1.1 TouchDesigner

- **Line MAT.** It renders "3D line segments, dots and vectors". "Line Width is a resolution-independent quantity. A line width of 1 will draw a line that is 1/1000 the width of the image." Width Near and Width Far set a fixed width at or inside Distance Near and at or beyond Distance Far. "The width can be set by adding a point attribute `width` on the SOP being rendered." Joints are Round, Miter or Bevel; caps Round, Square, Triangle, Arrow or None. Its common page carries blending, depth test and "Discard Pixels Based on Alpha".
- "The light model is flat-shaded (no affect from scene lighting)." The page says nothing about casting shadows.
- So a lit line in TouchDesigner is real geometry with a surface material: Extrude POP turns strips into ribbons with a mapped `distance` and `taper`, Skin POP builds a surface between strips, and neither faces the camera (`docs/hair-stack-td-notch-houdini-2026-12-01.md`, stage F). No hair shading model is documented for any MAT.
- **Joining points into lines is a different operator from drawing them.** Line Break POP "can split a line strip every N points", or starts a strip where a `LineBreak` attribute is 1, or groups by a `LineStripIndex`; Convert POP changes primitive topology. Line Metrics POP then writes what a line shader reads, as attributes: the normalised vertex index, the normalised distance from the start, the strip's index, tangent, normal, binormal and a quaternion (the stack survey, stage C). Loom's Topology node set to Strips is the first, and Curve Frames the second.

### 1.2 Notch

- **Notch has no hair or fur renderer.** The row names a "Notch Hair renderer"; no node named Hair or Fur is in the 2026.2 index. Its line drawing is Thick Lines and Lines To Mesh, and its lit route goes through real tube geometry (the stack survey, "Where the evidence contradicts the plan" and question 5). The lead is correcting the row.
- **Trail Renderer**, read for this note, shows the same parameters on particles' trails: "Renders trails which follow the path of particles." Primitive Type is Lines, Thick Lines, Thick Lines (Simplified), Extruded Geometry or Line Geometry. Line Thickness, Minimum Line Thickness and Thickness Randomness; Line Softness ("the thickness of the gradient along the edge of the line"); Num Trail Vertices; Particle Use Amount ("percentage of particles that can be used by the node"); Cast Shadows; Sort Particles (back to front, for transparent ones). Its material has Lit, Shadows (Cast + Receive, Cast, Receive, Off) and Opacity Mode Solid, Blend or Clip.
- Notch therefore has lit, shadow-casting thick lines with a use fraction and a per-line thickness jitter, and no fiber shading model.
- Both programs have **one** line-drawing primitive, used for grass, wires, trails and rope alike. The survey's conclusion, taken here: the cut is geometry for width, taper and facing, material for lighting; and the mode is named for what it draws.

### 1.3 Strand rendering in game engines

- **Unreal Groom** (Epic tech blog, 2020; the page refused a fetch, the search summary is quoted): "Imported hair strands are converted into individual polylines and rendered as thin triangle strips facing the camera", with "a mixture of Deep Opacity Maps and a runtime voxelization to evaluate how much light passes through each strand". Its shadow settings expose `HairShadowDensity` ("override the hair shadow density factor") and `bVoxelize`. From memory: strands are rasterised into a visibility buffer with MSAA, the samples are compacted, and shading runs once per visible strand fragment; strand count is reduced by distance with the width raised to keep coverage.
- **TressFX** (from memory): vertex-shader expansion of line segments into camera-facing quads, a per-pixel linked list for order-independent transparency with thin-strand alpha, Kajiya-Kay with two lobes, and a "shortcut" variant that blends unsorted with a weighted average.
- **Frostbite** (Tafuri, Advances in Real-Time Rendering 2019, cited in section 12, details from memory): line rasterisation with analytic coverage into a visibility buffer, single scattering from the Marschner family with a precomputed table, and deep opacity maps for the light's transmittance.
- **SETech Strand Hair** (2026, a WebGPU browser demo, read): "Guide strands run on a GPU solver: a compute pass inside the engine's XPBD framework with one thread per strand", then "expanded on the GPU into tens of thousands of rendered fibres", "each one a camera-facing ribbon built in the vertex shader straight out of the solver's node buffer", "with no vertex data and no CPU work per hair". "The shading is a Marschner fibre model: the R, TT and TRT lobes that give hair its rim light." "An approximate deep shadow, one depth layer with exponential absorption, carries the light through the hair volume." It states no counts, no antialiasing and no timings. It is this design's first path, shipped by someone else on the same API.
- **Frostbitten Hair WebGPU** (2024, MIT, TypeScript and WGSL, README read): the colour of the hair is rasterised in compute. "The first pass calculates min and max depth for a tile as well as a list of its visible hair segments"; the second blends per tile with "order-independent transparency (OIT) using 2 passes and depth slices". Its reason: hair is "thin and tiny triangles (arranged into quads). This is a nightmare for the hardware rasterizer." It still draws the hair twice more with the hardware rasteriser: "I re-render the hair using a hardware rasterizer just for depth and normals" and "I also use a hardware rasterizer to render hair into shadow maps." Shading is "Kajiya-Kay diffuse, Marschner specular"; the TT lobe is "0 by default". LOD is "a strand% slider". Reported: "stable <10ms (total frame time) on RTX3060 in the default view". Stated faults: "Isolated pixel flickering sometimes", "Hair casts a shadow, but bias is complicated."
- **Lipp, Jarabo, Wimmer and Bode, High-Performance Graphics 2026** (project page read): "an efficient deferred software rasterization pipeline for real-time rendering of strand-based hair using hair meshes", "combining deferred shading with a strand filtering and reconstruction step", with a level of detail that "adapts hair representation and shading complexity based on viewing distance and screen-space coverage". The page gives no timings. The addendum reports that a Bevy prototype of it uses subgroup operations and a 64-bit atomic visibility buffer; that source was not read here.
- **Lengyel, Praun, Finkelstein and Hoppe, 2001**, "Real-time fur over arbitrary surfaces" (page read): fur as "a series of concentric shells of semi-transparent medium" over the surface, with "'fins' normal to the surface" for the silhouette, where shells alone are weak. A different representation: no line has a point of its own, so nothing in it can swing.

### 1.4 Hair shading models

| Model | Terms | Cost per light | What it cannot do |
|---|---|---|---|
| Kajiya-Kay (1989) | diffuse `sin(T,L)`, specular `pow(sin(T,H), n)` | a dot, a sqrt, a pow | one lobe on the tangent's cone, no backlight, not energy-bounded |
| Scheuermann (2004, from memory) | Kajiya-Kay twice, each tangent shifted along the normal by its own amount, the second lobe tinted and noise-modulated | two pows | backlight is absent; the lobes are authored colours |
| Marschner et al. (2003) | three paths: R (surface reflection), TT (transmission), TRT (internal reflection), each a longitudinal term times an azimuthal term | tables or root finding | "three transport modes are significant: surface reflection, transmission, and internal reflection" |
| d'Eon et al. (2011) | energy-conserving Marschner, adds TRRT | tables | offline cost |
| Karis (2016) | Marschner's three lobes with Gaussian longitudinal terms and fitted azimuthal curves, no tables; a wrapped Kajiya diffuse as a stand-in for multiple scattering, which its own slides call an artistic hack | three exponentials, one pow per coloured lobe | multiple scattering in light hair is a tint |

The consumer's reference is a light grey coat under a key and a rim, with a fringe that reads as separate fibers against the backdrop. A rim that separates fibers is the TT path, and a light coat is the case where the scattering stand-in matters most. That decides section 5.

### 1.5 Self-shadow in a dense coat

| Technique | What it stores | What it gives |
|---|---|---|
| Shadow map, percentage-closer filtered | first depth from the light | binary occlusion averaged over a kernel; correct for the floor and for body on coat, harsh strand on strand |
| Opacity shadow maps (Kim and Neumann 2001, from memory) | opacity summed in fixed slices through the volume | smooth transmittance, visible slice banding |
| One depth layer with exponential absorption (SETech 2026, quoted in 1.3) | first depth from the light, the map a shadow already has | transmittance `exp(−σ × depth behind the first surface)`: smooth, follows the light and the coat's thickness, assumes one uniform density |
| Deep opacity maps (Yuksel and Keyser 2008, from memory) | first depth, then opacity summed in three or four layers measured from that depth | smooth transmittance that follows the coat's shape, one extra draw from the light |
| Voxelised density (Unreal) | a density volume | transmittance and environment occlusion; a compute pass and a 3D texture |
| A groomed scalar | depth in the coat, written where the fibers are made | root-to-tip darkening that follows density; no light direction |

### 1.6 Comparison

| | TouchDesigner | Notch | Unreal Groom | Loom today | This design |
|---|---|---|---|---|---|
| Line primitive | Line MAT (unlit), or Extrude and Skin POP geometry | Thick Lines, Lines To Mesh | camera-facing triangle strips | Beam: one segment a point; Sweep: a swept copy | Lines: a camera-facing or oriented strip per line, vertex-pulled |
| What a line shader reads | attributes Line Metrics POP wrote | thickness weightmaps | Tangent, Root UV, Radius attributes | nothing | attributes by name, derived when absent (D0) |
| Width | 1/1000 of image width, near and far, `width` attribute | Line Thickness, a minimum, randomness | world units, raised as count drops | Beam half-width, mapped | world units, mapped, pixel floor, taper |
| Lit | no | Lit switch, stock material | Marschner fit, dual scattering | Beam: phong on a facing normal | Hair model, or the stock models on a tube normal |
| Shadows | not stated | cast and receive | deep opacity and voxels | Beam and Points cast none | cast and receive; deep opacity later |
| Thin coverage | alpha discard, blending | Line Softness, sorted blend | visibility buffer, MSAA | soft profile, additive only | hashed sample mask under MSAA |
| Count control | none | Particle Use Amount | distance LOD with width | Group predicate | Density, live, with width compensation |

## 2. What the engine has today

### 2.1 Geometry modes

- Mode is Surface, Instances, Points or Beam (`scene.ts:932`–`950`). Instances, Points and Beam are "the three per-point modes" (`scene.ts:1338`–`1341`).
- Surface draws through `sceneSurfaceModule` (`scene-render.wgsl.ts:1537`), which picks one of three vertex stages: grid, indexed mesh, instanced mesh (`:1885`–`1890`). All three end in one fragment stage.
- Points, Beam and primitive instances draw through `sceneInstancesWgsl` (`:2041`). A Beam is one quad per point between `positions[i]` and `endpoints[i]`, widened along `cross(axis, eye − along)` with a fixed-axis fallback when end-on (`:2327`–`2356`, the fallback at `:2341`). Six vertices an instance (`scene.ts:3457`, `:3502`).
- That generator takes no Material · WGSL (`scene.ts:3354`–`3362` refuses it by name), does not walk the light table (`scene.ts:3410` refuses point-set lights on it), and writes no Normal or Albedo layer (`scene.ts:2170`, `:2178`).

### 2.2 The fragment stage and the lighting models

- `SceneShadingOptions.model` is `"unlit" | "lambert" | "phong" | "pbr"` (`scene-render.wgsl.ts:30`); `MaterialPayload.model` adds `"glass"` (`src/domain/types/scene.ts:371`).
- One emitter writes a light's shading: `lightBlock` (`:1668`–`1719`). Phong is `pow(abs(dot(normal, halfway)), gloss)` (`:1712`–`1715`); pbr is `ggxSpecularWgsl` and a diffuse half (`:1701`–`1707`). A Render's light table calls the same emitter with a row's values (`:1721`), so a model added to `lightBlock` is on the many-light path with no second text.
- The fragment head sets `cover = 1.0` for a surface (`:1798`, `:1803`) and the tail multiplies colour and alpha by it (`:1729`, `:1744`).
- A stock material is a node per model: Material · Unlit, · Phong, · PBR, · Glass (`scene.ts:4427`–`4467`, `:4488`), all of kind `material` (`src/domain/graph/node-kinds.ts:294`–`299`). Material · WGSL carries the model as its own parameter (`material-wgsl.ts:205`, `:377`).
- Every option of the generator emits byte-identical text when absent (§V309, stated on each option, `:29`–`180`).

### 2.3 `SurfaceIn`

- `world, normal, uv, tint, attr, emissive, eye, albedo, roughness, metallic, absTime, footprint, curvature, local, localNormal, instanceId`, then an optional `instance: Instance` (`:265`–`288`). `SurfaceOut` is `albedo, roughness, metallic, normal, emissive` (`:290`–`296`).
- `surface()` runs before lighting and sees no light (`material-wgsl.ts:29`–`34`). The row's finding stands: there is no tangent, and a highlight cannot be written there. This design keeps `surface()` before lighting; the highlight belongs to the model.
- `struct Instance` fields are bound by name to point attributes on a mesh-instance draw and read per fragment at the instance's slot through one flat `u32` varying (`:1761`–`1782`).

### 2.4 Shadows, depth and the outputs

- A casting directional light's map is twice the Render's output on each axis, a cube atlas one and a half times (`scene.ts:4293`–`4294`); the maps are layers of one target (T1623b). The value stored is light-space depth in an `r32float` colour target (`scene-render.wgsl.ts:2428`–`2437`).
- The receive side is `shadowFactorWgsl`: `(2r+1)²` integer texel loads, box-averaged, with the bias `0.0015 + 0.012·(1 − lambert)` and its slope term scaled by the kernel's reach (`:1422`–`1487`, the bias at `:1454`). It reads `lambert` and `input.world` from the block it stands in.
- One function sweeps every geometry into a depth target for each casting light, the AO prepass and the Depth output (`sweepGeometry`, `scene.ts:2577`). Points and Beam are skipped in every sweep but the Depth output's (`:2592`–`2604`), with the reason written there: "the ribbon rotates about its own length to face the viewer, so the silhouette a light would see is not the silhouette anything has".
- Antialias is None, MSAA 4x or SSAA 2x, compile-time (`scene.ts:2151`–`2163`). MSAA is a property of the output target (`msaaWhen`, `scene.ts:2043`; `resources.ts:598` asks vgpu for `msaa: 4`). SSAA renders every scene pass into a 2x scratch and box-resolves (`scene.ts:2230`–`2235`).
- Normal, Albedo and Shadow outputs are one extra pass per surface geometry through the same material code (`scene.ts:2164`–`2187`, `:3896`–`3925`; the writes at `scene-render.wgsl.ts:1859`–`1868`).
- The AO map multiplies ambient and environment only, never a direct light (`scene-render.wgsl.ts:104`–`109`).

### 2.5 How an attribute reaches a draw

- A Geometry maps `tint`, `scale`, `orient` and `instanceTranslate`, and refuses any other map by name (`scene.ts:1274`–`1286`).
- A producer's attributes are regions of one packed buffer per half (`point-storage.ts:14`–`27`). A consumer binds a region with `attributeBinding` (`point-storage.ts:115`), one storage binding per attribute; the Group predicate's attributes "bind on demand from the edge" the same way (`scene.ts:1145`).
- An instanced mesh draw instead binds each producer's buffer whole, as `packed0…` from binding 130, and reads by offset, "so the draw spends one storage binding per producer whatever the shape carries" (`scene-render.wgsl.ts:182`–`204`).
- The budget is WebGPU's baseline of 8 storage buffers a stage (§V588, `SPEC.md:1429`; enforced for kernels at `src/points/codegen.ts:972`). The app asks a device for 64 (`gpu-host.ts:69`), and §V588 is the rule that a design counts against 8.
- One binding carries at most 128 MiB (`packing.ts:60`–`70`).

### 2.6 Strips, and the size of a pointset

- `strips:{cols}x{rows}[:closed]` is a run of `cols` consecutive slots a strand (`topology.ts:60`, `:87`). `stripsOf` reads a grid's rows as strips too (`topology.ts:161`–`166`), and `stripsOnEdge` is the curve nodes' one reading of an edge (`point-strips.ts:18`).
- **Every pointset node caps a pointset at 1,000,000 points**: Topology, Curve, Resample, Sweep (`point-topology.ts:7`, `point-curve.ts:81`, `point-resample.ts:79`, `point-sweep.ts:73`), the generators and the kernels' capacity (`point-generators.ts:92`, `points.ts:536`, `point-kernel-advanced.ts:124`). The constant is repeated per file. The row reads it as Sweep's limit; it is the strand pointset's limit too. The byte bound is looser: 1,200,000 points of 64 bytes are 73 MiB of 128.
- A pointset with a GPU live count is refused on every mode but Instances (`scene.ts:1511`–`1522`).

### 2.7 What a draw can say

- `DrawPassDescriptor.topology` already has `"triangle-strip"` (`plan.ts:544`); the Render uses `"triangle-list"` everywhere. `instances` is a literal or an indirect counter (`plan.ts:546`). There is `blend`, `depthWrite`, `clear` and `skip`, and no multisample state.
- vgpu's draw accepts `multisample: { alphaToCoverage?, mask? }` and checks it against the target's sample count (`node_modules/vgpu/dist/draw.js:351`–`356`, `:774`–`791`). Loom does not pass it.
- No shader in `src/` writes `@builtin(sample_mask)`.

### 2.8 Measured elsewhere, used here

- A vertex costs about 0.1 ms per million invocations per pass on the grid and mesh paths, Dawn on Metal, M3 Max (`mesh-instancing-design` section 2.10; `sweep-design` section 2.3). Both predate the reference-pass rule.
- One more Geometry costs about 0.3 ms of device time however small (`sweep-design` section 2.3), less since T1604b merged a node's draws into one pass.
- The rule for timing: "a fixed reference pass timed beside every frame, variants alternated in one process, and raw milliseconds never compared across runs" (`light-cost-investigation-2026-10-06.md:57`).

## 3. Geometry

### D0. The input contract: ordered centerlines and their attributes

The mode reads one pointset with a strips claim (or a grid, whose rows are strips). `position` is required. Everything else is optional, read **by name in Map mode**, and derived when nothing is mapped:

| What | Mapped from | Derived when not mapped | Why derive |
|---|---|---|---|
| width | Size in Map mode, an `f32` (TouchDesigner's name is `width`) | the Size constant | |
| colour | Tint in Map mode, `vec4f` | the Tint constant | |
| tangent | **Tangent** in Map mode, `vec3f` (Curve Frames' `tangent`, or a combed direction) | the derivative of the drawn curve at the station | The expansion needs the drawn curve's own tangent at every subdivided station in any case, so the derived one costs nothing more. A mapped tangent replaces it **for shading only**. |
| position along | **Along** in Map mode, `f32` (Curve Frames' `curveU`) | station ÷ (stations − 1) | exact for a line of full length; a padded line wants `curveU` |
| line id | **Id** in Map mode, `u32` or `f32`, read at the line's first point | the line's row in the claim | free from the instance index; a mapped id survives a re-ordered or thinned pointset |
| shading normal | Shade Normal in Map mode, `vec3f` | the tube normal (D6) | |
| light multiplier | Occlusion in Map mode, `f32` | 1 | |
| frame | Orient in Map mode, `vec4f` quaternion (D19) | none: Facing: Camera needs none | |

- This is the survey's refinement: tangent, position and id "arrive as point attributes that any node may write". The renderer invents none of them; it has a default for each.
- **Why not require Curve Frames.** Its pass over a million points every frame writes at least `tangent`, `distance` and `curveU` (24 bytes a point, 24 MiB) and costs its frame arithmetic per point (the curve-family note gives about 0.6 µs a point on long strips; short strips in parallel are not measured there). The derived tangent is two reads the vertex stage already makes. A network that has run Curve Frames for another reason maps its attributes and pays nothing twice.
- **Independent of any solver.** A kernel, a Rope, a Curve, a Resample or a file may be the producer. Guides and their expansion into render lines happen before this node (T1890b); the mode cannot tell.

### D1. Lines is a mode of Geometry, the one that draws a strip, drawn by the surface generator

A fifth value of Mode, "Lines", over a strips or grid claim.

**The name.** Lines, as the stack survey recommends: TouchDesigner and Notch each have one line primitive, and this one draws grass, wires, trails and rope. "Lines" is hair's word. The code's vocabulary agrees: Topology's Connectivity already says Strips for the claim, and a mode is named for what it draws (Surface, Instances, Points, Beam). In prose here a **line** is one strip of the claim.

**Beam.** The curve family's D12 planned "Beam draws a strip". This design rules that the strip is drawn by Lines instead, and that item is closed when slice 1 lands. What happens to Beam itself:

| Option | Verdict |
|---|---|
| **Keep Beam as it is, the segment-a-point mode with an Endpoint attribute (chosen for this row)** | Seventeen saved documents use it (nine shipped examples, E13, E34, E37, E45, E54, E75, E77, E78, E79, and eight project files). Their bytes, their generated shader text (§V309) and their GPU claims tests stay as they are. Beam is not a second strip mode: it draws no strip. |
| Fold Beam into Lines now: an Ends parameter (Next Point or Attribute) and a node migration from `mode: "beam"` | The right end state, and one mode in the menu. It cannot be in this row: a Beam is lit on a flat facing normal through the instances generator, has a premultiplied soft profile, an origin-side Taper, a Group predicate and a fixed-axis end-on fallback. Each must match to the pixel on nine examples before a migration is honest. Filed as a follow-up with that parity as its gate (section 9). |
| Leave both and say nothing | Two overlapping modes with no plan. Refused. | `sceneSurfaceModule` gains `lines?: SceneLinesOption` and a fourth vertex stage, `linesVertexWgsl`.

| Alternative | Why not |
|---|---|
| Extend Beam in `sceneInstancesWgsl` | That generator has no Material · WGSL (T1361b), no light table, no G-buffer variants. Adding all three to it is the second path the instancing design refused (D11), and T1592b F15 would still be owed. |
| A Ribbon node that writes a swept pointset | The swept copy the row rules out: 2 points a station doubles the pointset, the copy lags the camera by its own pass, and the 1,000,000 cap halves the fiber count. Sweep already is this, facing outward. |
| A separate `renderLines` node | Outside the Render: no shared depth, lights, shadows or outputs. |

Consequences, all conditional on the option so every existing text is unchanged (§V309):

- Additive blend, the light table walk, received shadows, projectors, Material · WGSL and its textures work as on any surface draw.
- `litSurfaceDraw` and the environment predicate (`scene.ts:4263`–`4329`) take the new mode by name.
- The stock models work on lines and are lit as round tubes (D6). Lines with Material · Unlit and Blend: Additive, with Soft, is the strip a Beam was going to draw: a trail, the emissive wire figure, the tensioned threads of the reference sheet.
- Nothing in the mode names hair. Shade Normal and Occlusion are a normal and a multiplier any lit model reads (D7).

### D2. One instanced triangle strip; the instance is the strand

`topology: "triangle-strip"`, `instances = rows`, `vertexCount = 2 × stations`, `stations = (cols − 1) × subdivisions + 1`. In the vertex stage `strand = instance_index`, `station = vertex_index / 2`, `side = vertex_index & 1`.

| Scheme | Vertex invocations, 150,000 strands of 8 points, subdivisions 1 / 2 | Notes |
|---|---|---|
| **Instanced strip (chosen)** | 2.4 M / 4.5 M | no joins; the strand index is free; the rasteriser restarts the strip per instance |
| Triangle list, one draw, six vertices a segment | 6.3 M / 12.6 M | the grid path's scheme; 2.6 to 2.8 times the vertex work |
| One strip with degenerate joins | 2.7 M / 4.8 M | a strand index by division; two wasted vertices a strand; no instance to count |
| Instanced segments (a quad a segment) | 6.3 M / 12.6 M | Beam's scheme; neighbours' tangents must be re-derived on both sides of every joint |
| Indexed quads | 4.8 M shaded / 9.0 M | needs an index buffer the size of the groom, or a mesh claim (T1592b F3 is not built) |

The Render has not used a strip or an instanced grid-like draw before, so this is the first thing section 7.4 measures.

A closed strip is refused by name in slice 1 and filed (section 9). A grid is accepted as its rows, as the curve nodes accept it.

### D3. The vertex stage: tangent, facing, and the end-on case

For station `k` with parameter `t` between solver points `i` and `i+1`:

```
P  = position at t          (linear, or Catmull-Rom over points i−1 … i+2, D5)
T  = unit derivative at t   (linear: the mean of the two segments at a joint)
V  = viewer.w > 0.5 ? viewer.xyz − P : viewer.xyz      // a point (camera, spot, point light) or a direction (sun)
s  = cross(T, V) / max(length(V), 1e-6)                // length is sin of the angle between T and V
f  = fallback(V)                                       // a unit vector perpendicular to V, from the view's right and up
f  = dot(f, s) < 0 ? −f : f
side = normalize(mix(f, s / max(length(s), 1e-6), smoothstep(0.0, 0.12, length(s))))
world = P + side × (vertex is odd ? +1 : −1) × halfWidth(t)
```

- `viewer` is a uniform row. The lit draw, the Depth sweep and the AO prepass pass the camera's eye; a shadow sweep passes its light (D12). One chunk, one implementation (§V349), in all of them.
- The end-on case: when the tangent points at the eye, `s` goes to zero. Beam snaps to a fixed axis below a threshold (`scene-render.wgsl.ts:2341`), which pops. Here the side turns continuously into a view-perpendicular fallback over the last seven degrees. The segment's projected length is near zero in exactly that range, so the area in which the direction is arbitrary is bounded by one width squared.
- Padding: a strand shorter than `cols` repeats its last point (the curve family's D2). Those segments have no length; `T` falls back to the last non-zero tangent and the ribbon has no area there.
- `halfWidth(t)` and the pixel floor are D4.

Alternative considered: expansion in clip space from the projected tangent (Unreal, TressFX). It is exact in pixels and needs the same end-on guard on a 2D vector. It does not serve a shadow sweep or a cube face without its own projection per face, and it gives no world-space side vector for the tube normal. Rejected for those two reasons.

### D4. Width, taper, and the pixel floor

- **Size** is the fiber's radius in scene units, as it is a Beam's half-width (`scene.ts:1077`). In Map mode an `f32` attribute multiplies it per point (the existing `scale` map, the sweep's D6).
- **Tip Width** (0 to 1, default 0.15): the share of the radius kept at the tip. **Taper From** (0 to 1, default 0.6): the position along the strand where the taper begins. Between them the radius falls by `smoothstep`. Beam's Taper is the share kept at the origin and is the wrong sense for a fiber, so Lines does not reuse the key.
- **Min Pixel Width** (default 1, 0 is off): the radius at a vertex is raised until the ribbon is that many pixels wide.

```
px        = radius × strand.pixelsPerUnit / clip.w      // pixelsPerUnit = projection[1][1] × target height ÷ 2
drawn     = max(px, 0.5 × minPixelWidth)
radius′   = radius × drawn / max(px, 1e-6)
thin      = px / drawn                                   // 1 when not clamped
```

`thin` goes to the fragment stage and is the strand's coverage (D8). `pixelsPerUnit` is a uniform written from the target the pass draws into, so an SSAA scratch and a shadow map each get their own.

A floor without the coverage ratio makes a coat coarser and brighter as the camera pulls back, and makes tips blunt. A coverage ratio without the floor is the aliasing the brief lists. Both are needed.

### D5. Subdivision in the vertex stage

**Subdivisions** 1 to 4, compile-time (it is the vertex count). Above 1 the station is evaluated on a uniform Catmull-Rom segment over points `i−1 … i+2`, clamped at the strand's ends by reflecting the end segment. Interpolated per-point values (width, tint, the mapped shading values) stay linear between the two solver points.

- Six to eight solver points then read as a smooth fiber for 4 storage reads a vertex in place of 2 or 3.
- Shadow sweeps use subdivisions 1 unless **Shadow Subdivisions** says otherwise: a silhouette a texel or two wide does not show the difference, and it is 1.9 times the vertex work.
- Alternative: a Resample node before the Geometry. It multiplies the pointset (the 1,000,000 cap, the kernel's work) and adds a pass a frame for what is four reads. It remains the answer when the solver itself wants the points.

### D6. The normal a strand hands to shading

`out.normal` is the tube normal: `normalize(facing × sqrt(1 − a²) + side × a)` with `a` the across coordinate, −1 to 1, and `facing = cross(side, T)`.

- Under lambert, phong and pbr a strand then shades as a round tube: a cable, a rope, the reference's long tendrils. `faceViewer` is not applied.
- Under hair it is the fallback for the body-form normal when Shade Normal is not mapped (D11).
- Alternative: the flat facing normal Beam uses (`scene-render.wgsl.ts:2352`). A lit ribbon then shades as a card turning with the camera, which reads as flicker in a coat.

### D7. Parameters and Map mode

| Key | Label | Type | Map | Live | Notes |
|---|---|---|---|---|---|
| `mode` | Mode | enum, adds `lines` | | compile | |
| `scale` | Size | number, radius | `f32`, multiplies | live | existing key and map |
| `tint` | Tint | color | `vec4f` | live | existing key and map |
| `tipWidth` | Tip Width | number 0–1 | | live | |
| `taperFrom` | Taper From | number 0–1 | | live | |
| `minPixelWidth` | Min Pixel Width | number, pixels | | live | 0 is off |
| `subdivisions` | Subdivisions | int 1–4 | | compile | |
| `shadowSubdivisions` | Shadow Subdivisions | int 1–4 | | compile | default 1 |
| `density` | Density | number 0–1 | | live | D17 |
| `densityWidth` | Keep Coverage | boolean | | live | D17 |
| `shadeNormal` | Shade Normal | vec3 | `vec3f`, replaces | Map only | the normal a lit model shades by in place of the tube normal; constant value is inactive and says so |
| `occlusion` | Occlusion | number 0–1 | `f32`, multiplies | live | multiplies the light a lit model receives (D14) |
| `lineTangent` | Tangent | vec3 | `vec3f`, replaces for shading | Map only | D0 |
| `lineAlong` | Along | number | `f32`, replaces | Map only | D0 |
| `lineId` | Id | number | `u32` or `f32`, at the first point | Map only | D0 |
| `facing` | Facing | enum Camera, Oriented | | compile | D19 |
| `orient` | Orient | | `vec4f` quaternion | Map only | existing key and map; read when Facing is Oriented |
| `soft` | Soft | number 0–1 | | live | existing key; the edge falloff, for additive lines |
| `shadowDensity` | Shadow Density | number 0–2 | | live | D12 |
| `instanceAttributes` | Instance Attributes | text | | compile | existing key; names a strand's root values |

- `MAPPABLE` (`scene.ts:1274`) gains `shadeNormal`, `occlusion`, `lineTangent`, `lineAlong` and `lineId`, and each is refused by name on any other mode, as `instanceTranslate` is off mesh instances (`scene.ts:1349`).
- Each Lines-only row carries `inactiveWhen` with the sentence for the other modes (§V146).
- The Group predicate is refused on strands in slice 1 (a predicate is per point; a strand with a hole is not a strand). Density is the count control.
- A pointset with a live count stays refused (`scene.ts:1511`); the sentence gains "lines".

### D8. Bindings: the packed path

The Lines draw binds the pointset's buffer whole, as the instanced mesh draw does (`INSTANCED_BINDING_BASE`, `packedAccessorWgsl`), and reads position, width, tint, Shade Normal, Occlusion and every bound `Instance` field by offset.

- One storage binding for the groom whatever it carries, against §V588's eight. The alternative, a binding per attribute as the grid path has, is five before a material's own fields and the light table's.
- A material's `struct Instance` on a Lines draw is read **at the strand's root slot**, `strand × cols`. It is one value per strand, as it is one per instance. Per-strand seed, colour, length or body region arrive this way with no new mechanism. Values that vary along a strand are the mapped parameters of D7.
- 128 MiB: the binding is the producer's buffer, already refused above that at the packer (`packing.ts:135`).

## 4. Coverage and antialiasing

### D9. Opaque, depth-writing, with a hashed sample mask

The fragment stage of a Lines draw writes `@builtin(sample_mask)`:

```
edge   = levels > 1 ? 1 : saturate((1 − abs(across)) × drawnPx + 0.5)   // analytic: pixels to the edge
alpha  = thin × tipFade(along) × edge × soft(across)
levels = sample count of the target (1 or 4)
kept   = floor(alpha × levels + hash(strandId, pixel.xy))   // 0 … levels, hash in [0,1)
mask   = the first `kept` bits of a per-strand rotation of the sample order
```

- **The signed width is carried across the primitive**: `across` runs −1 to 1 and `drawnPx` is the half-width in pixels, both interpolated, so the fragment knows its distance to the edge in pixels. Under MSAA the rasteriser's own coverage is the edge and the analytic term is 1; at one sample the analytic edge feeds the mask.
- Colour is written unblended, depth is written, alpha out is 1. Overlaps stay solid and no order is needed.
- The hash takes the strand's index and the pixel, never the frame. A still strand has a still mask; a thin strand in motion dithers in space, and the 4x resolve averages it.
- With Antialias: None the mask has one bit: a thin strand is a screen-door. With SSAA each of the four shaded sub-pixels has its own one-bit mask and the box resolve gives the same five levels at four times the fill. **The consumer sets Antialias: MSAA 4x.** The Geometry says so in an info diagnostic when Min Pixel Width is on and the Render has no antialias.
- **Bright-tip flicker** is three things, each addressed: a tip's width (taper to Tip Width, then the floor), its coverage (`thin`, and a tip fade over the last 5% of the strand), and a highlight narrower than the pixel (D11 widens the lobe by `1 − thin`).

| Alternative | Why not, or when |
|---|---|
| Opaque, floor, no coverage | Stable and one slice smaller. Slice 1 ships exactly this, and slice 4 adds the mask. It fails the brief at a distance: thin fibers read one pixel thick. |
| Alpha to coverage (pipeline state) | The addendum's second candidate. vgpu has it (`draw.js:774`); Loom would add `multisample` to `DrawPassDescriptor`. The mask a given alpha produces is left to the platform (WebGPU, "Alpha to Coverage"; from memory, the section could not be fetched), so no test could assert a pixel (§V147), and Dawn on Metal and Chromium may differ (§V47). It cannot be combined with a fragment sample mask (same section, from memory). **Second choice**, taken only if M5 shows the sample mask does not pass through. |
| Analytic edge coverage with alpha blend | Needs back-to-front order over 150,000 strands every frame, or it leaves holes in overlaps. The brief asks for overlaps that stay solid. |
| Per-pixel linked lists, weighted blended OIT | A second render target or a storage list per pixel, a resolve pass, and unbounded memory in a dense coat. Deferred with a row. |
| Visibility buffer and sample compaction (Unreal) | A different renderer. Out of scale for this engine. |
| SSAA 2x alone | Four times the lit fill of the densest thing in the picture. Available, not the recommendation. |

**Which first:** the floor with no coverage (slice 1), then the hashed sample mask with the analytic edge (slice 4). Alpha to coverage only on M5's failure.

**How the three things the addendum names are tested** (slice 4, on Dawn, against `src/points/lines.ts`):

| Check | Fixture | Assertion |
|---|---|---|
| Tip stability on a turn | 4,096 tapered lines on a sphere; the camera yaws in 16 steps of a tenth of a pixel at the limb | The summed resolved coverage of the tip band changes between steps by no more than the derived bound of the mask's quantisation (one sample a covered pixel). No pixel of the band exceeds the CPU model's brightest value times its coverage: a tip never out-shines the line it ends. The same step rendered twice is identical. |
| Grazing silhouette | lines tangent to the view along the limb, and lines aimed at the eye | The limb band's coverage equals the CPU reference's. Inside the region the reference calls solid there is no pixel with a sample of the backdrop. No value is NaN. |
| Depth layering | two crossing lines of different colours at known depths, the near one thin | Every sample the near line's mask keeps holds the near colour and the rest the far colour: the resolved pixel is the exact k-of-4 mix. Swapping the two lines' rows in the pointset gives the same picture. |

Not known, to be measured in slice 0: whether a fragment-written sample mask turns off early depth rejection on Metal. If it does, the lit pass shades every rasterised fragment and D18's prepass moves from "later" to "with slice 4".

### D10. What the outputs and the screen-space passes see

| Pass | Lines in it | Slice |
|---|---|---|
| Lit colour | yes, in the opaque phase, before additive and glass | 1 |
| Depth output (visibility sweep) | yes, same chunk, same mask at one sample | 1 |
| AO prepass | yes as occluders: floor contact under a foot needs the coat | 1 |
| AO received | **no**: the Hair model does not read the occlusion map. Screen-space AO over one-pixel fibers is noise at the tap radius, and D14's Occlusion is the coat's own. The stock models on strands read it as they always do. | 3 |
| Shadow maps | yes (D12) | 2 |
| Normal output | the shading normal and roughness | 8 |
| Albedo output | albedo after the material; metallic 0 | 8 |
| Shadow matte | yes | 8 |
| Glass | strands are opaque and are in the pyramid glass reads | 1 |

Until slice 8 the Normal and Albedo outputs hold "no surface" where the coat is, as they do for Points and Beam, and the parameter descriptions (`scene.ts:2170`, `:2178`) say so by name.

Required for the acceptance checks: slices 1 to 6. Slice 8 is required only if the network's post chain reads the Normal or Albedo output across the figure.

## 5. Shading

### D11. Hair is a lighting model with Gaussian lobes on the tangent

`model: "hair"` in `SceneShadingOptions` and `MaterialPayload`, with a `hair` block on the payload as `glass` has one (`src/domain/types/scene.ts:397`). The light block, per light, with `T` the unit tangent root to tip, `L` to the light, `V` to the eye, `Nb` the body-form normal, `u` the position along the strand, `h` a per-strand hash in 0 to 1:

```
sinL = dot(T, L);  sinV = dot(T, V)
cosD = cos(0.5 × abs(asin(sinV) − asin(sinL)))
Lp = L − sinL·T;  Vp = V − sinV·T
cosPhi     = dot(Lp, Vp) / sqrt(dot(Lp,Lp) · dot(Vp,Vp) + 1e-4)
cosHalfPhi = sqrt(saturate(0.5 + 0.5·cosPhi))

g(B, x) = exp(−0.5·x²/B²) / (sqrt(2π)·B)
F(c)    = F0 + (1 − F0)·(1 − c)^5,   F0 = 0.0465 (index 1.55)
r       = clamp(roughness·(1 + roughVar·(h − 0.5)), 0.04, 1);   r² widened by (1 − thin)
shift   = shiftAngle·(1 + shiftVar·(h − 0.5))

R   (primary, white):      g(r²,        sinL + sinV + 2·shift) · 0.25·cosHalfPhi · F(sqrt(saturate(0.5 + 0.5·dot(V,L)))) · specular
TRT (secondary, coloured): g(2·r²,      sinL + sinV − 4·shift) · exp(17·cosPhi − 16.78) · (1 − f)²·f · albedo^(0.8/cosD),  f = F(0.5·cosD)
TT  (transmission):        g(0.5·r²,    sinL + sinV − shift)   · exp(−3.65·cosPhi − 3.98) · (1 − f′)² · albedo^(0.5·sqrt(1 − (hh·a)²)/cosD) · backlit

diffuse = sqrt(albedo) · scatter/π · mix(wrapNb, 1 − abs(sinL), 0.33)
wrapNb  = saturate((dot(Nb, L) + wrap) / (1 + wrap)²)

lit += (radiance · (R + TRT + diffuse) + radianceUnshadowed · transmit · TT) · occlusionTerm
```

- The lobe set, shifts, widths, azimuthal fits and the diffuse stand-in are Karis' (2016), **written from memory**; the slice that builds them checks each constant against the slides (section 12) and corrects this note in place. `hh`, `a` and `f′` are that model's TT terms.
- `radiance` already holds the shadow factor (`scene-render.wgsl.ts:1699`). TT alone is taken out of that product and multiplied by `transmit = mix(1, shadow, 0.5)`: a fiber between the light and the eye is in its neighbours' shadow by construction, and a full shadow there would remove the rim the lobe exists for. That half is this design's choice and a parameter if the look asks.
- **Root darkening and variation** are applied to albedo before the block: `albedo × mix(rootColor, 1, smoothstep(0, rootExtent, u)) × mix(1, tipColor, smoothstep(tipFrom, 1, u))`, then value and hue jitter by `h`.
- **Body-form normal** `Nb` is the mapped Shade Normal (the root's surface normal, written by the kernel that attaches the roots) or the tube normal. It is what makes the key "reveal body volume": the wrapped term turns the whole coat away from the light as the body does, which the tangent terms alone cannot.
- **The highlight travels coherently** because `sinL + sinV` is continuous along a strand and across neighbours that share a groom direction, and the per-strand jitter is of the shift, bounded, and fixed in time.
- **Lobes** is a compile-time enum: Primary; Primary + Secondary; Full. A lobe that is off is not in the text. A strength at 0 still runs (the owner's rule: off is structure).

| Alternative | Why not |
|---|---|
| Kajiya-Kay with `pow(sin(T,H), n)`, a second shifted lobe later (the row's wording) | Cheapest by a little. It has no path for the rim: a backlight would be a separate hack, and moving to the lobe model later changes every look and every exact test. Slice 3 ships the Primary lobe and the diffuse alone, which is the same size of work and the same picture as Kajiya-Kay's highlight. Open question Q2. |
| Scheuermann's two authored lobes | The same objection, and its lobes are colours the artist sets per groom. |
| Marschner or d'Eon with tables | A table texture a material, root finding or a 3D lookup per light. Not needed at this fidelity; no measured gap asks for it. |
| The highlight in `surface()` | `surface()` runs before lighting and sees no light. Emissive is not light. This is the "fake the highlight through the tint" the consumer's plan dropped. |

### D12. Lines cast shadows, facing the light

A new generator `shadowLinesWgsl` beside `shadowSurfaceWgsl`, sharing `linesVertexWgsl`; `sweepGeometry` (`scene.ts:2577`) draws it for a Lines geometry in every sweep.

- `viewer` is the light: a direction for a directional light, a point for a spot, a point light's position for each cube face. The ribbon faces the light. A fiber is a cylinder and has the same silhouette from every side; the argument at `scene.ts:2597`–`2602` is true of a Beam of light and of a billboard, and that comment gains the sentence that separates the cases.
- **Width in the light's view**: the same floor, one shadow texel, from the sweep's own `pixelsPerUnit`. A depth map holds no partial coverage, so a floored strand would cast its full texel. Instead **a strand is drawn into a shadow sweep with probability `thin_light × shadowDensity`**, by the strand's hash: a groom of fibers a third of a texel wide casts a third of its strands, and the receive side's PCF averages them to the right density. The choice is per strand and fixed in time, so the shadow does not boil. Unreal exposes the same knob as Hair Shadow Density.
- **Bias**: the receive side's own (`:1454`), with `lambert` bound to `wrapNb` in the hair block so the slope term has its meaning. The light's Shadow Bias in world units (T1438b) is the artist's handle for strand-on-strand acne; its default for a groom is about two fiber widths, stated in the Hair node's description.
- A point light's cube is six sweeps of the groom. It is allowed and priced in the description; the consumer's key is directional.
- `castShadows`, Shadow Only and the light linking of `lights-spot-shadows-and-linking` apply unchanged.

### D13. `surface()` on a strand

`SurfaceIn` gains three always-present fields, appended before `instance` (zero on every other draw, as `local` and `instanceId` are):

| Field | On a strand | Elsewhere |
|---|---|---|
| `tangent: vec3f` | unit, root to tip, world | zero |
| `along: f32` | 0 at the root, 1 at the tip, by station | 0 |
| `across: f32` | −1 to 1 over the width | 0 |

`instanceId` is the strand's index. `normal` is the tube normal, or Shade Normal when mapped. `uv` is `(across·0.5 + 0.5, along)`. `local` is the point on the strand's axis in the pointset's frame; `localNormal` the tube normal there.

- Alternative: a `StrandIn` struct and a second entry point. Two contracts for one function, and a material could no longer be worn by a mesh and a groom. Rejected; the instancing design's D10 took the same route.
- `SurfaceOut` is unchanged. Saved networks may build it positionally, so it cannot grow. Under hair, `roughness` is the longitudinal roughness, `normal` is `Nb`, `metallic` is not read (said in the node's description). Per-fragment control of shift, backlit and scatter is a follow-up (section 9).
- Material · WGSL's Lighting gains Hair, with the Hair node's parameters shown beside the code's own when it is selected.
- `SURFACE_RESERVED_NAMES` (`scene-render.wgsl.ts:3181`) gains the new names.

### D14. Self-shadow: what is required, and what waits

| Option | Mechanism | Tracks density | Tracks the light | Cost at 150,000 × 8, derived |
|---|---|---|---|---|
| A. Shadow map with PCF | D12, the light's Shadow Softness | by coverage | yes | one sweep: 2.4 M vertices and the light-view fill; `(2r+1)²` loads a lit fragment |
| A′. One-layer attenuation (SETech's "one depth layer with exponential absorption") | the same map and the same loads; a line receiver replaces the binary compare with `exp(−σ × max(0, depth − stored − bias))`, σ from the model's Shadow Absorption | by one σ for the coat | yes, and by the coat's thickness along the light | nothing beyond A: the same texels, an `exp` a tap |
| B. Body-form diffuse | `wrapNb` of D11 | no | yes | nothing |
| C. Groomed occlusion | the mapped Occlusion scalar and `along` | yes, as authored | no | nothing in the Render |
| D. Deep opacity map | first depth is A's map; one more Lines draw from the light, additive, into an `rgba16float` target at output size, three layers behind the first depth; the block reads one texel and takes `exp(−k × opacity)` | yes | yes | one more sweep and its fill; one load a lit fragment in place of A's kernel |
| E. Voxel density | a compute pass into a 3D texture | yes | yes | a new resource kind |

**Required set: A with A′ on line receivers, + B + C.** A′ is the addendum's first candidate and costs nothing A has not paid: a fiber one millimetre behind the first one is lit almost fully, one four centimetres into the coat is dark, and a body in front of the coat is as dark as it was (the depth behind it is large). It removes the binary strand-on-strand shadow that is A's weakness, so it is the Hair model's default receive (Shadow: Attenuated, or Hard). The floor and every other receiver keep the hard compare.

```
occlusionTerm = mix(1, occlusion × mix(rootShade, 1, smoothstep(0, shadeExtent, along)), selfShadow)
```

`occlusion` is what the fiber kernel knows and the Render does not: how deep in the coat a point sits and how dense the coat is there. The consumer's kernel writes it as `1 − density × (1 − along)` scaled by the body region's length mask. It multiplies the direct terms and the ambient. With B it reads as a coat with a dark interior that turns from the light, and A puts the arm's shadow on the torso and the figure's on the floor.

**D is the addendum's second candidate ("a single key-light density/attenuation pass if the core coat looks flat") and is the last slice**, built when a look review against the reference stills shows the coat flat under A′ (one σ cannot tell a dense shoulder from a sparse forearm), or when C cannot be authored to follow a pose. It is the brief's "self-shadowing"; A + B + C is its "art-directed approximation that tracks groom density and body form". E is not proposed.

The floor's receiver shadow is A alone, on the floor's own stock material, and needs nothing from this design beyond D12.

### D15. Environment and the light table

- The light table's walk calls `lightBlock` (`scene-render.wgsl.ts:1721`); the hair block is in that emitter, so point-set lights and non-casting named lights shade a groom with no further work. B260's guard wraps it as it wraps the others.
- Environment: hair takes the **irradiance** term along `Nb`, times `sqrt(albedo) × scatter × occlusionTerm`, and no mirror reflection. `lit()` (`:530`) and the environment predicate (`scene.ts:4263`) gain the model. A fiber's environment specular (a cone about the tangent) is a follow-up.
- Projectors add light through the same block as a light does.

### D16. The Material · Hair node

`materialHair`, kind `material`, title "Material · Hair", output `MATERIAL_OUT`, albedo map input (read by `uv`, so a ramp along the strand is a texture).

| Parameter | Default | Meaning |
|---|---|---|
| Color | 0.55 grey | base albedo |
| Root Color, Root Extent | 0.35 grey, 0.3 | multiplies albedo from the root over that share of the strand |
| Tip Color, Tip From | white, 0.8 | multiplies albedo toward the tip |
| Color Variation | 0.1 | value and hue jitter per strand |
| Roughness, Roughness Variation | 0.3, 0.2 | longitudinal width of the lobes |
| Shift, Shift Variation | 3°, 0.3 | cuticle tilt: where the highlight sits along the strand |
| Specular | 1 | Primary lobe strength |
| Lobes | Primary | Primary; Primary + Secondary; Full. Compile-time |
| Backlit | 1 | TT strength (Full only) |
| Scatter, Wrap | 1, 0.5 | the diffuse stand-in and how far it wraps round the body |
| Self Shadow, Root Shade, Shade Extent | 1, 0.4, 0.5 | D14 |
| Shadow, Shadow Absorption | Attenuated, 40 per metre | D14's A′: how a line receives a shadow map. Compile-time, and the absorption live |
| Flatness | 0 | D19: 0 a round fiber, 1 a flat ribbon lit about its own normal |

The node is the only place the word hair appears. On any geometry but Lines the model is refused by name in v1: a surface has no tangent. Hair on mesh cards with a `tangent` attribute is T1444b's neighbour and is filed.

## 6. What changes where

| File | Change |
|---|---|
| `src/nodes/shaders/scene-render.wgsl.ts` | `SceneLinesOption`; `linesVertexWgsl`; the fragment head's strand fields and mask; `model: "hair"` in `lightBlock`; `shadowLinesWgsl`; `SurfaceIn` fields; reserved names |
| `src/nodes/shaders/scene-lines.wgsl.ts` (new) | D20's representation and visibility texts: `lineStation`, the expansion, the coverage functions |
| `src/nodes/definitions/scene.ts` | Mode: Lines, its parameters and maps, the payload, the lit draw, `sweepGeometry`, the G-buffer layers, `materialHairNode`, predicates. Beam's parameters, payload and passes are not edited |
| `src/domain/types/scene.ts` | `MaterialPayload.model` and `hair`; `GeometryPayload` lines fields |
| `src/nodes/definitions/material-wgsl.ts` | Lighting: Hair; the doc block's `SurfaceIn` list |
| `src/domain/graph/node-kinds.ts` | `materialHair: "material"` |
| `src/points/lines.ts` (new) | the CPU reference: station, tangent, side, width, floor, mask, and the BRDF. The test oracle, as `src/points/curve.ts` is the curve family's |
| `src/nodes/shaders/scene-preview.wgsl.ts` | a Lines tile, or the stated stock tile |
| `docs/`, `AGENTS.md`, node help | the mode and the model |

`src/nodes/definitions/**` is shared between tracks. A new command, storage key or factory is not needed. A new node type means `pnpm test:gates` once.

## 7. Performance

All derived unless a source is named. The target is the brief's 30 fps at 1920 × 1080 on an M3 Max with the whole look on, which leaves the strands about 10 ms of 33 beside the simulation, the floor, the post chain and the app's own frame.

### 7.1 Vertices

| Draw | Lines | Points | Subdivisions | Vertex invocations |
|---|---|---|---|---|
| Outer coat, lit | 125,000 | 8 | 2 | 3.75 M |
| Outer coat, one directional shadow | 125,000 | 8 | 1 | 2.0 M |
| Outer coat, Depth or AO sweep | 125,000 | 8 | 1 | 2.0 M |
| Root layer, lit | 150,000 | 4 | 1 | 1.2 M |
| Root layer, shadow | 150,000 | 4 | 1 | 1.2 M |
| **A frame with one casting light and AO** | | | | **about 10 M** |

At the grid path's measured 0.1 ms a million, about 1 ms. A strand vertex does four packed reads, a spline and two normalisations where a grid vertex does five reads and a cross, so two to three times that is the planning figure: **2 to 3 ms**, to be measured.

### 7.2 Fill

A 1.8 m figure framed with room is about 800 pixels tall: 2.25 mm a pixel. A fiber of 0.5 mm radius and 15 cm length is 0.44 pixels wide and 67 long: floored to one pixel, `thin` 0.44, about 100 rasterised pixels with MSAA's any-sample rule.

- 125,000 fibers: **12.5 M rasterised fragments** over a silhouette of about 300,000 pixels, a depth complexity near 40.
- If early depth rejection works, unsorted strands shade about `ln(40) + 0.6 ≈ 4` layers a sample: **1.2 to 3 M shaded fragments**. If it does not, all 12.5 M.
- The hair block with three lights and one PCF kernel of radius 1 is of the order of 150 arithmetic operations and 9 texel loads a light that casts.
- MSAA 4x at 1080p is about 100 MiB of colour and depth samples.

The spread between 1.2 M and 12.5 M is the whole question, and it is the second thing section 7.4 measures.

### 7.3 Knobs

### D17. Density is live, and width keeps the coverage

- **Density** 0 to 1: a strand is kept when `hash(strandId) < density`. The gate is in the vertex stage and collapses a dropped strand to a point, the Group predicate's idiom (`scene-render.wgsl.ts:2078`–`2086`): no recompile, no reallocation, and the same strands are kept at a given value on every frame, so a fade from 1 to 0.4 sheds fibers one at a time. A dropped strand costs its `2 × stations` trivial vertex invocations and no fragment.
- **Keep Coverage**: the radius is multiplied by `1 / max(density, 0.1)`, so the covered area, and with it the coat's opacity and its shadow, stays as the count falls. Unreal's distance LOD does the same.
- A hash gate needs no order in the pointset. A draw of the first `n` instances saves the vertex work too and needs the strands in random order and the instance count to be a value of the pass; both are a follow-up (section 9).
- Shadow Density (D12) is the same gate for the sweeps.

| Compile-time (structure) | Live (a uniform) |
|---|---|
| Mode, Subdivisions, Shadow Subdivisions | Size, Tip Width, Taper From, Min Pixel Width |
| which maps and `Instance` fields are bound | Density, Keep Coverage, Shadow Density |
| the model, Lobes, shadows on a light, Antialias | every Hair parameter but Lobes |
| the pointset's capacity and claim | positions and every attribute |

Quality levels for the operator are therefore a preset bank of live values (Density, Min Pixel Width, Shadow Density) plus Layers for what is structurally off (the root layer, a second light's shadow), as the project's rule for modes asks.

### D18. A depth prepass is the fallback, not the plan

If 7.4 shows the lit fill dominating, Lines draw twice: depth only with the mask, then lit with a depth-equal test, so each visible sample is shaded once. It costs a second vertex pass (about 3.75 M) and a depth compare state `DrawPassDescriptor` does not have. Filed, not scheduled.

### D19. Oriented ribbons: a Facing parameter and the frame the pointset already has

**Facing: Camera | Oriented**, compile-time. Camera is D3. Oriented takes the ribbon's width axis from the pointset: a twist of the line turns the ribbon's face, and the light changes with it. This is the addendum's satin ribbon, "a distinct render option after the camera-facing path lands".

| Carrier of the orientation | Verdict |
|---|---|
| **`orient`, a `vec4f` quaternion, through the existing Orient map (chosen)** | The curve family's frame: +Z tangent, +Y normal, so the width runs along +X. Curve Frames publishes it with twist minimised, a roll and a seed; the Geometry already maps `orient` for instances (`scene.ts:1274`); a kernel that twists a ribbon multiplies one quaternion. Interpolated along a segment by a normalised lerp with the sign fixed by the dot. |
| a `normal`, `vec3f` | Simpler to write by hand, and one more convention beside the frame. Derivable from `orient`; not a second input. |
| edge offsets: a `vec3f` from the centerline to one edge | Carries width and orientation in one value and suits a solver that moves the edges. It duplicates Size, and two solved edges are already a `grid:2×N` claim that Surface draws with sheets (T1587b). A ribbon whose edges are simulated is that, not this. |

- An oriented ribbon is two-sided: the normal handed to shading is the frame's +Y turned to face the viewer. It casts its real silhouette in a shadow sweep (it does not turn to the light), and it has no pixel floor on the axis it does not have: edge-on it is thin, as satin is.
- **The lighting**: the stock models light the flat normal, which already gives a highlight that moves with the twist. Under Hair, a **Flatness** parameter (0 a round fiber, 1 a flat ribbon) replaces the Primary lobe's azimuthal term `0.25·cosHalfPhi` with a lobe about the ribbon's normal in the plane across the tangent, so the tangent highlight brightens and dies as the ribbon turns.
- Lines oriented and wide are also the reference sheet's "long strand trails" and the wider twisting strands of the Long Pom-Pom preset. The broad metallic drape is cloth and is not this row.

### D20. Representation, visibility and shading are three texts, so the rasteriser can change

The addendum asks for the standard rasteriser first, and for compute rasterisation (Frostbitten) and the deferred software pipeline (Lipp et al.) to be weighed as future architecture "only if profiling shows that opaque/coverage strips miss the quality or cost target". The split that makes the swap possible is made in slice 1:

| Part | Text | Knows | Does not know |
|---|---|---|---|
| Representation | `lineStation(line, station) → LineStation { position, tangent, radius, along, id, tint, shadeNormal, occlusion, orient }` in `scene-lines.wgsl.ts`, over the packed pointset | the claim, the maps, subdivision, taper, Density | a camera, a pixel, a light |
| Visibility | the vertex expansion toward `viewer`, the pixel floor, the sample mask | the target and its samples | the material |
| Shading | the Hair block and the stock blocks, fed a `LineSample { world, tangent, normal, along, across, id, … }` | lights, shadows, the material | how the sample was found |

- A compute rasteriser would call `lineStation` from a compute pass, write a visibility buffer of (line, segment, parameter, coverage), and a full-screen pass would rebuild `LineSample` and call the same shading text. **The node's inputs, parameters and maps do not change.** The choice would be a Render parameter (Line Raster: Hardware or Compute), beside Antialias.
- The hardware path stays either way: Frostbitten itself keeps it for depth, normals and shadow maps (1.3), and so would Loom for every sweep.
- The CPU reference `src/points/lines.ts` has the same three parts and is the oracle for both rasterisers.

**The measured condition that starts a prototype** (all on the fixture camera and lighting of 7.5, slices 1 to 5 landed):

1. *Cost*: the lit Lines pass alone exceeds 8 ms of GPU time at the density that hides skin on the shoulders and crossed forearms, **and** M2 and P2 show the time follows shaded fragments and not vertices, **and** the depth prepass of D18 does not bring it under.
2. *Quality*: the tip-stability and grazing-silhouette checks of D9 pass, and a motion clip at presentation scale still shows thin-fiber shimmer that five coverage levels cannot hold, **and** SSAA 2x over MSAA does not fit the frame.

Either one, recorded with its numbers in section 11, opens the row. Neither is expected at 125,000 lines; both are plausible at several times that.

**What a prototype would have to settle first** (not designed here):

- Atomics. A visibility buffer needs an atomic minimum per pixel. WGSL has `atomic<u32>` and `atomic<i32>` only; the HPG prototype's 64-bit visibility word and its subgroup operations are not in WebGPU's core, so depth and payload would be two words and a second pass, or a tile list as Frostbitten has. The project's rule against atomics (`plan.ts:587`–`590`, §V45 and §V47) is about order-dependent results; a minimum is commutative, and the proof that the picture is the same on every run would be part of the design.
- Memory that grows with the coat: Frostbitten's per-tile segment lists and slices are storage sized for the worst tile (its README: "allocate more memory").
- Exactness: an analytic coverage in compute is a number the test can assert, which is the one thing it does better than the mask by construction.

### D21. Shells and fins are a benchmark for the short pile, in their own row

The addendum asks that Velvet Pile "benchmark shells and silhouette fins against dense short strands at output scale", as a comparison and not a commitment.

- **Not this row.** A shell is the body's mesh drawn K times, pushed out along its normal, with a cut-out texture; a fin is a quad on each silhouette edge. It reads no strips pointset and shares no text with Lines. It needs an alpha-tested surface, which is T1444b's ask, and it is nearly a network: mesh instances of the posed body with a Material · WGSL. It gets a row beside T1444b.
- **This row's half** is the other contestant: Lines at two or three points a line, very dense, which slices 1 to 5 already are.
- **A fair comparison**, on the fixture of 7.5 with the whole dancer in frame and one close shot:

| Measure | How |
|---|---|
| GPU time of the pile alone | reference-pass rule; Lines at the count that hides skin against shells at K = 8, 16, 32 with fins |
| Shaded fragments | shells are K times the body's pixels with no depth rejection through a cut-out; lines are 7.2's figure |
| Layer banding at a grazing edge | count the steps in the limb band of a still |
| Directional detail | does a raking key show a brushed direction: the tangent highlight exists per line, and on a shell only where a comb texture puts it |
| Shimmer on a turn | the tip-stability fixture of D9, on both |
| Shadow | does the pile shadow itself and take the body's shadow |

The pile can move under a hand in neither test; that is not what Velvet Pile asks.

### 7.4 What to measure first, and how

Slice 0, before any text lands. A scratch harness under the scratchpad (never `src/`), headless on Dawn, by the rule of `light-cost-investigation-2026-10-06.md:57`: a fixed reference pass timed beside every frame, variants alternated in one process, never two runs compared. `scratchpad/frame-bench` from the 2026-11-03 perf push is the starting point. A synthetic groom: strands on a sphere of the figure's screen size, 1920 × 1080, MSAA 4x.

| # | Question | Variants |
|---|---|---|
| M1 | The vertex scheme | instanced strip against triangle list, at 125,000 × 8, subdivisions 1 and 2, sub-pixel triangles so the frame is vertex-bound |
| M2 | Does a fragment sample mask defeat early depth? | no mask; mask; `discard`; each with a costly constant fragment so shaded fragments show in the time |
| M3 | Lit fill | the hair block with 1 and 3 lights, PCF radius 0, 1, 2 |
| M4 | The shadow sweep | with and without stochastic casters |
| M5 | Does `@builtin(sample_mask)` survive vgpu, Dawn and Chromium's headless GPU project unchanged | one pixel, four samples, each mask value, read back |
| M6 | Is `instances` a value of a draw pass or its structure | read `vgpu-backend.ts`; decides D17's follow-up |

M1, M2 and M5 can change D2 and D9 and are done before slice 1. The numbers go into section 11 of this note.

### 7.5 The addendum's three costs, on the fixture

"Profile three independent costs against the same fixture camera and lighting." One document, the consumer's fixture loop, its camera and its key, fill and rim; the same harness; each cost a pair or a sweep of variants alternated in one process beside the reference pass.

| # | Cost | Held fixed | Varied | Read |
|---|---|---|---|---|
| P1 | Solver | the Lines draw: capacity, Subdivisions, Density, every map | guide count (256, 512, 1,024, 2,048) and substeps | the slope is the solver's; the Lines pass must not move |
| P2 | Expansion and coverage | guide count and solver settings | render count, two ways: **Density** 0.25, 0.5, 0.75, 1 at one capacity with Keep Coverage off (vertices stay, fragments fall), and the capacity itself (both fall) | the two slopes separate vertex cost from fill; with Keep Coverage on, fill is held and count alone moves |
| P3 | Shadow | everything | the key's Cast Shadows off and on (two compiled plans; a value cannot switch a pass) | the difference is the sweep and the receive taps together; Shadow Softness 0 against 2 splits them |

**What makes slice 1 measurable this way:** it ships Density (the vertex-stage gate, D17) with the mode, so P2 runs on the first landed slice; and it ships the harness's fixture, a strips pointset on a sphere at the figure's screen size, as a test fixture. P3 becomes possible with slice 2 and P1 with the consumer's network. The plan's pass count and the per-node timings the app reports are recorded beside each run, with the counts of guides and lines, as the brief's log asks.

## 8. Slices

Each is one commit, path-scoped, with its named tests, `pnpm typecheck`, and `pnpm test:gates` where a node, a parameter shape or a file under `src/` is added. GPU tests run through `tools/heavy.sh`. Tests assert values a consumer reads back, exact or derived (§V147); each driven parameter has an assertion of what differs when its edge is cut; each gate is seen red once.

| # | Slice | Size | Files | Tests |
|---|---|---|---|---|
| 0 | Measurement (7.4) | S | scratchpad only; section 11 of this note | none land |
| 1 | **Lines mode**: instanced strip, the three texts of D20, Facing: Camera, Size and its map, Tint and its map, taper, pixel floor (no coverage yet), Soft, Density, packed bindings, stock models on the tube normal, Depth and AO sweeps, refusals, preview, the harness fixture of 7.5 | L | `scene-lines.wgsl.ts`, `scene-render.wgsl.ts`, `scene.ts`, `domain/types/scene.ts`, `points/lines.ts` | `scene-lines.gpu.test.ts`: covered pixels of one line across the view equal width × length from the CPU reference; the same count after the camera orbits the line's axis by 90° (a fixed ribbon would lose it); a line aimed at the eye draws finite values inside a width-squared bound; unmapping Size changes the count; a floored line is exactly the floor wide; Density 0.5 keeps exactly the lines the hash says; an unlit additive 2-point line equals the derived sum where two cross; byte identity of every existing generator text, Beam's included; `scene-lines.test.ts` for refusals by name |
| 2 | **Lines cast**: `shadowLinesWgsl`, light-facing, texel floor, stochastic casters, Shadow Density, received shadow through the existing factor | M | same, plus `shadow-casters` fixtures | a sheet of lines over a floor: floor luma under it equals the lit luma × (1 − the derived caster fraction) at PCF radius 2; cut the caster, the floor is lit; the shadow's width is the line's from a light at 90° to the camera (a camera-facing caster would give zero) |
| 3 | **Hair, Primary + diffuse**: the model, Material · Hair, `SurfaceIn` fields, Lighting: Hair in Material · WGSL, root and tip colour, variation, the Tangent, Along, Id, Shade Normal and Occlusion maps, attenuated receive (A′), irradiance, the light table | L | `scene-render.wgsl.ts`, `scene-lines.wgsl.ts`, `scene.ts`, `material-wgsl.ts`, `domain/types/scene.ts`, `node-kinds.ts`, `points/lines.ts` | one line, one directional light: pixel values along it equal the CPU model; on an arc the peak sits at the station the shift predicts, and moves by the derived amount when the light turns 10°; reversing the tangent moves it to the mirrored station; a mapped Tangent moves the peak and leaves the silhouette; a mapped Along moves the root colour; cutting Shade Normal changes the unlit side by the derived wrap; cutting Occlusion restores the root; a slab of lines receives `exp(−σ × depth)` at three depths; a point-set light lights it (table path); `surface()` reads `tangent`, `along`, `across` back as colours |
| **—** | **First useful for the consumer: 1 + 2 + 3** | | | |
| 4 | **Coverage**: `thin` and the analytic edge to a hashed sample mask, tip fade, lobe widening, the Antialias diagnostic | M | `scene-lines.wgsl.ts`, `scene.ts`, `points/lines.ts` | D9's three checks (tip stability on a turn, grazing silhouette, depth layering); 4,096 lines of 0.25 pixel: resolved mean coverage equals 0.25 × the floored area to the CPU reference's bit; MSAA against None has the same mean |
| 5 | **Subdivision and Keep Coverage**: Catmull-Rom stations, Shadow Subdivisions, Keep Coverage | M | same | a three-point arc at Subdivisions 4 passes through the CPU spline's stations; with Keep Coverage the covered area at Density 0.5 equals the area at 1 within the derived bound, without it half |
| 6 | **Secondary and transmission lobes**: Lobes enum, Backlit | M | `scene-render.wgsl.ts`, `scene.ts`, `points/lines.ts` | a backlit line against the CPU model; Lobes: Primary emits slice 3's text to the byte |
| 7 | **Oriented ribbons** (D19): Facing: Oriented from `orient`, two-sided, real-silhouette shadow, Flatness | M | `scene-lines.wgsl.ts`, `scene-render.wgsl.ts`, `scene.ts`, `points/lines.ts` | a ribbon twisted half a turn: covered width follows the cosine of the twist to the CPU reference; the highlight's pixel value at three twists equals the model; unmapping Orient is refused by name; a quaternion and its negative draw the same picture |
| 8 | **Outputs**: Normal, Albedo, Shadow matte from lines | S | `scene.ts`, `scene-render.wgsl.ts` | each layer's pixel on a line equals the derived value; off, the plan has no extra pass |
| 9 | **Deep opacity self-shadow** (gated, D14) | L | `scene.ts`, `scene-render.wgsl.ts`, a new target | a slab of lines of two densities: transmittance at three depths equals `exp(−k × n)` for the derived counts in each |

Slices 4 to 8 are independent of each other. The addendum's order of presets (Combed Fur and satin ribbons before Velvet Pile) puts 6 and 7 ahead of 8.

### 8.1 Proposed SPEC row text

The lead assigns the numbers.

- **LINES SLICE 1: GEOMETRY MODE LINES (from §T1889b, `docs/strands-hair-design-2026-12-01.md` D0–D8, D17, D20; closes "Beam draws a strip", §T1586b D12 and the open item of §T1587b).** Mode: Lines over a strips or grid claim, any producer: one instanced triangle strip, the instance is the line, expanded in the vertex stage from the packed pointset toward the pass's viewer; Size is the radius (mapped: multiplies), Tip Width, Taper From, Min Pixel Width, Soft, Density; drawn by the surface generator, so Material · WGSL, the light table and received shadows are the surface path's; stock models light a tube normal; representation, visibility and shading are three texts. in the Depth and AO sweeps. Beam is untouched. refused by name: closed strips, a Group, a live count. gate: covered pixels exact against `src/points/lines.ts`; orbit keeps coverage; end-on bounded; every existing generator text unchanged.
- **LINES SLICE 2: LINES CAST SHADOWS (D12).** the same vertex text facing the light in every sweep; one-texel floor; a line drawn with probability width ÷ floor × Shadow Density by its own hash. gate: floor luma under a sheet equals the derived fraction; a light at 90° to the camera still gets the line's width.
- **HAIR SLICE 3: A HAIR LIGHTING MODEL (D11, D13–D16).** `model: "hair"`: Primary lobe (Gaussian on the tangent, shifted) and a wrapped diffuse on the shading normal; root and tip colour, per-line variation; Tangent, Along and Id read by name in Map mode and derived when absent; mapped Shade Normal and Occlusion; a line receiver attenuates by depth behind the shadow map's first surface; `SurfaceIn.tangent/along/across`; Material · Hair and Lighting: Hair in Material · WGSL; irradiance from an environment; lights of the table. gate: pixels against the CPU model; the peak's station and how far it moves with the light, derived.
- **LINES SLICE 4: THIN-LINE COVERAGE (D9).** signed width across the primitive; a fragment sample mask from a per-line hash; analytic edge at one sample; tip fade; lobe widening under the floor. gate: tip stability on a turn, grazing silhouette and depth layering, each against the CPU reference; frame-to-frame identical.
- **LINES SLICE 5: SUBDIVISION AND KEEP COVERAGE (D5, D17).**
- **HAIR SLICE 6: SECONDARY AND TRANSMISSION LOBES (D11).**
- **LINES SLICE 7: ORIENTED RIBBONS (D19).** Facing: Oriented by the `orient` quaternion; two-sided; casts its real silhouette; Hair's Flatness.
- **LINES SLICE 8: NORMAL, ALBEDO AND SHADOW OUTPUTS (D10).**
- **HAIR SLICE 9: DEEP OPACITY SELF-SHADOW (D14 option D); starts only on a recorded look review or measurement.**

## 9. Deferred, each a row

| Item | Why it waits |
|---|---|
| **Beam folds into Lines**: an Ends parameter (Next Point, Attribute) and a node migration from `mode: "beam"`, `endpoint`, `taper` | D1. Gate: the nine shipped examples and eight project files that use Beam render the same pixels through Lines (flat facing normal, premultiplied Soft, origin taper, Group, end-on behaviour), shown by their own claims tests. Until then both modes stand and every stored document opens as it is |
| **Shells and fins for a short pile**, with the benchmark of D21 | another representation; needs an alpha-tested surface (beside T1444b) |
| **A compute rasteriser or visibility buffer for Lines** | D20: opens only on one of its two measured conditions |
| Closed strips drawn closed | one modular index; no consumer yet |
| Draw the first `n` lines by a live instance count | needs M6 and a random line order; the hash gate serves until measured |
| A depth prepass with a depth-equal lit pass (D18) | only if M2 and M3 say so; needs a depth compare on the pass |
| Hair on mesh cards with a `tangent` attribute | T1444b's neighbour; a surface has no tangent today |
| Per-fragment hair outputs from `surface()` (shift, backlit, scatter) | `SurfaceOut` cannot grow without breaking positional constructors; needs its own design |
| An environment specular for fibers | a cone about the tangent in the prefiltered atlas |
| A line builder beyond a fixed run: strips of unequal length by a break attribute or an index (TouchDesigner's Line Break POP) | the addendum: "generalize the primitive builder when another use such as trails, cables or nonuniform curves needs the same topology". Topology: Strips with padding and `live` serves until then |
| Beads or instances carried on the same lines | the addendum's later variant; Instances along a strip exists (T1581b) |
| Order-independent transparency for soft lit lines | D9's table |
| Motion vectors for lines | with T1592b F7 |
| The 1,000,000-point cap as one derived constant | section 2.6; it is seven copies of a number and the byte bound is the real limit |
| A Lines preview tile that shows the lines | slice 1 states the stock tile if that is what it ships |
| Group predicate per line | a predicate read at the first point |
| The reference pass as a tool under the test harness | asked for at `light-cost-investigation-2026-10-06.md:68`, still scratch |

## 10. Open questions

| # | Question | Recommendation |
|---|---|---|
| Q1 | The brief's scale tops out at 150,000 × 8 = 1.2 M points, over the 1,000,000 a pointset node allows. | Build the network at 125,000 × 8 or 150,000 × 6 and use Keep Coverage. File the cap as its own row; do not raise it under this one. |
| Q2 | The row says Kajiya-Kay first. This design ships the Gaussian Primary lobe first instead. | Accept. Same cost and picture in slice 3, and slice 6's lobes then add to it without changing a look or a test. SETech and Frostbitten both shade with the Marschner lobes. |
| Q3 | Is the shadow map with one-layer attenuation, the shading normal and Occlusion enough for "self-shadowing … that tracks groom density and body form"? | Yes for Phase 1A's gate. Hold slice 9 until a look review says the coat is flat. |
| Q4 | The name: Lines or Lines? | **Lines.** One line primitive, as the other tools have; nothing in the mode is hair's. |
| Q5 | Beam: fold it into Lines now, later, or never? | Later, as its own row with pixel parity on the seventeen documents as the gate (D1). Lines closes "Beam draws a strip" now. If the lead wants one menu entry sooner, the cheapest honest step is a description on Beam that points at Lines for strips. |
| Q6 | Alpha to coverage would be less text than a sample mask. | Keep the mask: it can be asserted exactly and is the same on every device. Alpha to coverage only if M5 fails. |
| Q7 | Should the Hair model read the Render's AO map? | No. Lines occlude in it; the Hair model does not receive it. |
| Q8 | Is Antialias: MSAA 4x acceptable as a requirement of the look? | Yes. It is the only option that gives a thin line five coverage levels at one shading cost. Its price is in M3. |
| Q9 | Tangent, Along and Id: derived by default and mapped by name (D0), or required from Curve Frames? | Derived by default. A Curve Frames pass over a million points every frame is unmeasured and at least 24 MiB; mapping stays open to whoever has the attributes. |
| Q10 | Oriented ribbons read `orient` (a quaternion). Is a plain `normal` wanted as well? | No: one carrier, the family's frame. A kernel that has a normal builds the quaternion with the `quat` module (T1592b F9). |
| Q11 | A point light's cube shadow is six sweeps of the lines. | Allow it, price it in the description, and let T1598b's `skip` cull faces the lines are not in. |
| Q12 | Occlusion and Shade Normal sit on the Geometry and are read by every lit model. Should they be the Hair node's alone? | On the Geometry: they are facts about the lines (a cable in a bundle is occluded too), and the mode must carry nothing hair-specific and withhold nothing general. |

## 11. Measurements

### 11.1 Slice 0, 2026-12-01: M1, M2, M5

A scratch probe (`scratchpad/t1889b/probe.ts`, not in the repository) on raw WebGPU through vgpu's Dawn device, Metal, Apple M3 Max. 125,000 lines of 8 points grown along a sphere's normals at the figure's screen size (a silhouette about 540 pixels across at 1920 × 1080), radius 0.5 pixel floored to one pixel. The fragment's cost is a loop of 48 sines, standing in for a lit block. Each variant is drawn with a fixed full-screen reference pass in the same frame; variants are alternated in one process; the figure is wall time per frame over 30 frames submitted back to back and the queue drained, median of 12 rounds, with the reference pass alone (0.21 ms) taken off. Timestamp queries were recorded too and agree, but a pass's span runs into its neighbour's on this GPU (the reference pass's own span read 0.8 to 3.9 ms depending on what was drawn before it), so they are not the figures used.

| Variant | ms |
|---|---|
| M1, 64-pixel target, no fragment cost: instanced strip (2.0 M vertex invocations) | 1.08 |
| M1, the same as a triangle list (5.25 M) | 1.17 |
| 1080p MSAA 4x, strip, no fragment cost | 0.85 |
| strip, cost 48, plain opaque | 1.34 |
| triangle list, cost 48, plain opaque | 1.74 |
| strip, cost 48, plain, one sample | 1.00 |
| strip, cost 48, `sample_mask` written, every bit set | 2.69 |
| strip, cost 48, `discard` present, never taken | 2.74 |
| strip, cost 48, alpha to coverage, alpha 1 | 2.75 |
| strip, cost 48, `sample_mask` keeping 2 of 4 samples | 4.64 |
| strip, cost 48, depth compare always (every fragment shades) | 4.99 |

- **M1: the instanced strip stands (D2).** It is the cheaper scheme in both tests, by 8% vertex-bound and 23% at full size. A strand vertex costs more than the grid path's 0.1 ms a million: about 0.4 to 0.5 ms a million with its triangles' setup, so section 7.1's frame of 10 M invocations is nearer 4 ms than 2 to 3.
- **M2: a sample mask does not defeat the depth test, and it does cost Apple's hidden-surface removal.** A plain opaque line is shaded once a visible sample (0.5 ms of shading over the no-cost draw). With a mask, a `discard` or alpha to coverage, the three indistinguishable, the same picture shades 3.8 times as much (1.84 ms): fragments are tested against depth in submission order, as section 7.2 assumed, where the plain draw is deferred. Every fragment shading is 4.1 ms, so the mask keeps a little over half of what depth rejection can give. Partial coverage costs what it must: with half the samples kept, 3.8 ms.
- **Consequence for D9 and D18** (slice 4, not built here): the mask is a property of the pipeline, not of a fragment, so a draw that has it pays for it on every line. Slice 4 should measure the depth prepass of D18 against splitting the draw in two (lines that are at least a floor wide, plain; the rest, masked) before choosing. Slices 1 to 3 draw plain opaque lines and are on the cheap side of this table.
- **M5: `@builtin(sample_mask)` passes through** vgpu's device and Dawn unchanged: a white fragment with masks 0000, 0001, 0010, 0100, 1000, 0011, 0101, 1010, 0111, 1110, 1111 resolved to 0, 64, 64, 64, 64, 128, 128, 128, 191, 191, 255. Alpha to coverage is not needed (Q6). Chromium's headless GPU project was not probed.

### 11.2 Slice 1 as built, 2026-12-01

Lines mode is in `src/nodes/shaders/scene-lines.wgsl.ts` (the representation and visibility texts), `scene-render.wgsl.ts` (the option, the fragment head, `shadowLinesWgsl`), `src/nodes/definitions/line-draw.ts` (what a draw binds and its rows, shared by the Render and the node's preview tile), `scene.ts` and `src/points/lines.ts` (the CPU reference).

**Where the build differs from the design:**

- **The lit draw's viewer is its `eye` row, and only a depth sweep has a `viewer` row.** A preview's orbit writes `viewProjection` and `eye` on the passes it names, so the tile's ribbons face the orbited eye with no change to the orbit.
- **A pixel is read off the pass's own clip matrix** (the length of its second row is projection[1][1]); the uniform is half the target's height. A zooming camera or an orbit needs no second write.
- **A ribbon a pixel wide or less is shaded on the direction it faces**, and the round normal comes in between one pixel of width and two. Found by looking at the first picture: with the tube normal alone, each sub-pixel line took the shade of whichever side its pixel's centre fell on, and a coat of them was salt and pepper. Not in D6.
- **A dropped line (Density) keeps its centerline and has no width**; it is not collapsed to a point. Same cost, no fragments.
- **Shade Normal, Occlusion and the Tangent, Along and Id maps are slice 3's**, with the model that reads them. Slice 1 maps Size and Tint.
- **Three shipped examples were regenerated** (E86, E87, E88): their Geometry is saved with every parameter, so four new parameters are four new lines in each.
- **The grid-path's "two-sided" lambert is one-sided for lines**, as it is for a file mesh: the tube normal already faces the viewer, and a light behind a line must not light its front.

**Measured**, the picture's own network (125,000 lines of 8 points from one kernel over 1,000,000 points, a floor, stock PBR, one directional key, no shadows, 1920 × 1080, MSAA 4x), Dawn on Metal, M3 Max. Each variant on a backend of its own, alternated in one process ten rounds with a full-screen reference graph beside them (its GPU extent 0.33 ms in every round); the figure is the frame's GPU extent by timestamp query, first pass's start to last pass's end, median of 100 frames.

| Variant | GPU ms a frame | The Lines draw alone |
|---|---|---|
| the kernel and the floor, one line drawn | 0.79 | |
| Density 0 (every vertex, no fragment) | 1.18 | 0.39 |
| Density 0.25 | 1.44 | 0.65 |
| Density 0.5 | 1.84 | 1.05 |
| Density 0.75 | 2.16 | 1.37 |
| Density 1 | 2.69 | 1.90 |

The vertex work of 2,000,000 invocations is 0.39 ms, and the fill is linear in the count: about 1.5 ms for the whole coat, lit by one light. This is P2 of section 7.5 on the first landed slice.

### 11.3 Slice 2 as built, 2026-12-01

Lines are in every depth sweep. In a light's own (`casters`) the ribbon faces the light, is floored at one texel of that map, and a station thinner than a texel is drawn when the line's number (another than Density's) is under its share of the texel times Shadow Density. The Geometry gains Shadow Density; Shadow Only works on lit lines; the sentence that separates a line from a beam of light is in the sweep's comment at `scene.ts`.

**Where the build differs from the design:**

- **A line is lit, and takes its shadow, at its place ON THE TUBE** (`lineWorld`): the ribbon's point lifted toward the viewer by the tube's height there. D12 said the receive side would work unchanged. It does not: the ribbon the camera is shown and the ribbon the light is shown cross through the axis, and a fragment on the camera's flat ribbon lies behind the light's across half the width. The first run of the self-shadow test showed it (the three lit columns nearest the terminator went black). On the tube a point the light reaches is in front of the light's ribbon by the radius times its lambert term. The varying that carried the side now carries it at the ribbon's width, so the fragment stage has the radius.
- **The thinning is per station, not per line**: a tapering line's thin end stops casting before its root does. One number a line, so it is still coherent and still the same on every frame.

**Measured**, slice 1's network and method, the key now a casting directional light (Shadow Extent 3.2, Softness 1, a 3,840 × 2,160 map):

| Variant | GPU ms a frame |
|---|---|
| Density 1, the key casts nothing | 2.69 |
| Density 1, the key casts | 3.67 |

The shadow of the whole coat, cast and received with nine taps, is 0.98 ms. This is P3 of section 7.5.

### 11.4 Slice 3 as built, 2026-12-01

The Hair model is `HAIR_PARAM_FIELDS`, `HAIR_SETUP_WGSL` and `HAIR_LIGHT_WGSL` in `scene-render.wgsl.ts`, in the one `lightBlock`; Material · Hair, its one schema and its one reader are `src/nodes/definitions/material-hair.ts`; `hairLight` in `src/points/lines.ts` is the same arithmetic on the CPU. The Geometry gains Occlusion and four Map-only rows (Shade Normal, Tangent, Along, Id).

**Where the build differs from the design:**

- **A positive Shift moves the highlight toward the line's FIRST point**: the lobe is a Gaussian in `sin θ_light + sin θ_view − 2 × shift`. D11's text had the sign the other way round, from memory; the test of the arc showed which way it went, and the node says the one it is.
- **The diffuse term is the fibers' colour, not its square root**, and carries no 1 ÷ π, as the house's other models carry none. Karis' square root brightens a dark, absorbing base colour; here Color is what the artist reads on the coat, and Root Color darkens it as authored.
- **Occlusion is the Geometry's and reaches every lit model**; the model's Self Shadow scales its Root Shade alone. D14's one formula mixed the two; kept apart they are a fact about the lines and a look of the material.
- **The line members of `SurfaceIn` (`tangent`, `along`, `across`) are in the struct only for a source that names one of them**, the way a grid's `uv` is bound only for a source that reads it. Added to every source, every Material · WGSL program in every saved network would have been another text; the pinned programs of `material-textures.test.ts` said so.
- **On Material · WGSL the model's rows are prefixed** (`hairShift`, `hairRootColor`): bare, `shift` took the name of a field in a shipped network's own `struct Params` (`projects/sentinel-bot`, found by `never-effective.test.ts`).
- **A material's `struct Instance` reads its defaults on lines**; binding a field to a line's attributes at its first point (D8) is not built. Per-line values reach the model through Tint, Id and the maps.
- **Material · Hair has no Albedo Map input yet**, and its own tile shows its colour on the stock solid. Projectors light hair through the surface's own lambert, not the model.
- **Id maps an f32** (or a channel of a float vector): the scalar map resolver takes no u32.
- **A point light's shadow is the hard compare** under either Shadow setting; the attenuated receive reads a directional or spot map.
- **Slice 3 has no lobe widening under the pixel floor** (slice 4) and no Lobes enum (slice 6): the model is the Primary lobe and the diffuse.

**Measured**, the review picture's network: 125,000 lines of 8 points, Material · Hair with Shade Normal, Occlusion and Tint mapped, a casting directional key (Softness 1), a fill and a rim (rows of the light table), a floor, 1920 × 1080, MSAA 4x. Method as 11.2 (reference graph 0.33 ms in every round).

| Variant | GPU ms a frame | Over the kernel, the floor and one line |
|---|---|---|
| the kernel, the floor, the passes, one line drawn | 1.11 | |
| Density 0 (every vertex, lit and shadow, no fragment) | 1.70 | 0.59 |
| Density 0.25 | 2.42 | 1.31 |
| Density 0.5 | 2.88 | 1.77 |
| Density 0.75 | 3.54 | 2.43 |
| Density 1 | 4.26 | 3.15 |
| Density 1, the key casts nothing | 3.28 | 2.17 |

**The three costs of section 7.5, as far as they exist.** Expansion and coverage (P2): 0.59 ms of vertices in two passes and about 2.6 ms of fill at full density under three lights, linear in the count. Shadow (P3): 0.98 ms for the sweep and the nine attenuated taps. Solver (P1): not measured; the fixture's kernel is a formula, not a solver, and is 0.5 ms of the 1.11 for a million points. At 30 frames a second the whole frame is 4.3 of 33 ms on this machine.

### 11.5 Slices 5, 4 and 6 as built, 2026-12-02

Built in that order, by what the consumer's picture gains (`projects/pom-pom-mirror`: 125,000 hairs of 8 points under Material · Hair, four lights, two of them casting with Shadow Softness 3 and 4).

**Slice 5, Subdivisions and Keep Coverage.** As D5 and D17, with one change: **the number of pieces is a value of the pass** (`grid.z`), not text, so the text has two forms (a station a point; a station on the spline) and not four (§V1029's ledger asked). The camera's depth sweeps draw the curve; a light's sweep draws Shadow Subdivisions.

**Slice 4, coverage. D18 is the plan, not the fallback.** The probe of 11.1 again, with a lit block's worth of work a fragment (a loop of 400 sines, which is what the consumer's 130 shadow taps are near): plain opaque 12.8 ms; a sample mask keeping half the samples on the lit draw 45.2; a coverage prepass with that mask and no work, then the lit draw plain with a depth test of EQUAL, 11.2. The mask on the lit draw is not an option on Metal. So:

- Thin Lines: Coverage is **two draws**: `linesCoverageWgsl` (the lit draw's own representation and visibility texts, the mask for a fragment stage) writes depth at the samples each line keeps; the lit draw has `depthEqual` and no depth write, and both positions are `@invariant`. `DrawPassDescriptor` gains `depthEqual`.
- **The split draw was not built.** At the consumer's framing a hair of 1.1 mm radius is 0.9 pixels wide at its root and 0.3 at its tip: nearly every line is under the floor, so a draw of the wide ones alone would hold almost nothing.
- The mask is `floor(alpha × samples + d)` samples, d a hash of the line's number and the pixel (D9 had the line's number alone in the rotation and the pixel in the count: as built). Since 11.6, d is the line's number alone. Alpha is `thin` times a fade over the last twentieth of the line.
- The Depth output and the occlusion prepass keep the solid floor (a dithered depth is noise to what reads it). Shadow sweeps keep their stochastic casters.
- Additive lines have no prepass: their colour carries the coverage.
- The Hair lobe is `2 − thin` times as wide.
- **Reading of the consumer** (`renders/pom-pom-mirror/lines/consumer/`, `before` against `slice4`): the coat goes from wiry to soft and the fringe thins out. It also covers less: a hair that was drawn a pixel wide and opaque now covers its 30 to 90 %, so the figure reads slimmer and the body shows through where the coat is sparse. That is the honest coverage of the groom, and Size or the count is how the author closes it. There is pixel-scale stipple at 4x zoom (five levels a pixel); a still cannot say whether it crawls in motion, and no clip was judged.

**Slice 6, lobes.** Lobes: Primary | Primary + Secondary | Full, compile-time; at Primary the text is slice 3's.

- Secondary (TRT) and transmission (TT) are Karis' fits with this model's sign of Shift. **TT is held to where the body is not in the way** by the body-form normal (`smoothstep(−0.7, 0.1, N·L)`): a rim that does not cast would otherwise light the chest through the body, which is why Frostbitten ships its TT weight at 0. D11 had `mix(1, shadow, 0.5)` for the same purpose; that needs the rim to cast.
- **Shade Color** is the critique's missing term (`docs/pom-pom-critique-and-research-2026-12-01.md`, 5.3): the diffuse term times `(albedo ÷ luminance) ^ ((1 − lit) × Shade Color)`, `lit` the light's shadow times the Geometry's Occlusion. The diffuse term is still the body-form one and still the fibers' colour, not its square root.
- **A point light's map is read by depth too** under Shadow: Attenuated (`pointShadowFactorWgsl`). A SPOT: one that does not cast is a row of the light table with its cone, and lights hair through the same block; one that casts (T1915b) keeps its cone and sweeps ONE perspective map along its Direction, which holds what a cube face holds (radial distance ÷ range), so Shadow: Attenuated reads it by depth with the point light's law (`spotShadowFactorWgsl`). A rig of casting spots on hair is one sweep of the lines each; only a Cone over 120 degrees sweeps the cube.
- **Reading of the consumer** (`slice6`): the fringe is lighter than the body of the coat against the rim, and the shaded sides stay pink, violet and orange where they went dull. The whole coat is brighter; the look's lights were set for one lobe.

**Measured on the consumer.** The machine was shared and loaded through all of this (the same plan read 23 ms alone and 46 to 76 ms beside other sessions' work), so only ratios inside one run mean anything: Subdivisions 3 about 1.03 times the frame as shipped; with Thin Lines: Coverage as well 1.15 times; with Lobes: Full as well, no more that the noise showed (1.00 in its run). The network without its coat is about half the frame; the coat's cost is its 130 shadow taps a fragment (Softness 3 and 4 on two lights), which a look can halve before it touches anything here. A clean figure needs the machine to itself.

### 11.6 The fringe's grain, 2026-12-01: the count is the line's, not the pixel's

The owner, on the coat at high zoom: grain where strands thin out, and single pixels and short dotted runs standing off the edge, which the solid coat did not have.

- **Cause.** The mask's count was `floor(alpha × samples + d)` with d a hash of the line's number AND the pixel (11.5 above, and D9's "dithers in space"). Every pixel of a line drew its own count, so a line 0.3 of a pixel wide was one sample here and two there, and a line 0.12 wide was one sample in some pixels and none in the next: measured on Dawn down one such line, `1001101110111110110000011111`. A coat's fringe is where its lines are that thin (Tip Width 0.35 of a sub-pixel root).
- **Not the cause.** The mask against the samples the rasteriser covered: a line across the boundary of two rows, a quarter of a pixel off, and tilted holds exactly `alpha × 4` samples in every column at alpha 0.5, because the floored ribbon is a pixel wide and each sample index lies in exactly one of the pixels it crosses. The prepass against the lit draw: every count read back is a count of LIT samples and equals the mask's, so the lit draw shades the samples the prepass wrote and no others.
- **The fix.** d is the line's own number, the same in every pixel of it. A line keeps one count of samples for as long as its width holds; the share alpha is met over the lines of a coat (the mean of four thousand lines' counts is the share within a hundredth) and not over the pixels of one line. Where a line tapers its count steps down, and it ends where `alpha × samples + d` falls under 1: a tip thinner than a sample is drawn SHORTER, each line by its own number, and not as dots. Nothing an author sets changed.
- **What is left.** The rasteriser places vertices on its own grid, so a nearly axis-aligned line can be one sample short in a single column where a sample passes from one row to the next (measured: one column in 28, on one sample index of four). A line at one sample in four is a continuous line a quarter as strong as its colour, in stair steps, as any one-pixel line without antialiasing is. The resolve is before the Output's tone curve; that was not changed and no bright stray pixel was traced to it.
- **Measured on the consumer** (frame 108, the region x 700 to 1260, y 240 to 800; coat-coloured pixels with no coat-coloured neighbour): Solid 2, coverage as it was 56, coverage now 4. Pixels in islands of three or fewer: 7, 109, 12. Picture: `renders/pom-pom-mirror/lines/consumer/fringe-compare.png`.

## 12. Sources

Fetched 2026-12-01:

- TouchDesigner, Line MAT: https://docs.derivative.ca/Line_MAT
- Notch, Trail Renderer: https://manual.notch.one/2026.2/en/docs/reference/nodes/particles/rendering/trail-renderer/
- Notch manual, searched for hair and fur nodes with no result: https://manual.notch.one/2026.2/en/docs/reference/nodes/particles/ , https://manual.notch.one/2026.2/en/docs/reference/nodes/3d/
- Unreal Engine, hair shadow settings: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/HairStrandsCore/FHairShadowSettings

Found by search, summary quoted, page not read (the fetch was refused or not attempted):

- Epic, "An early look at next-generation real-time hair and fur", 2020: https://www.unrealengine.com/en-US/tech-blog/an-early-look-at-next-generation-real-time-hair-and-fur
- Karis, "Physically Based Hair Shading in Unreal", SIGGRAPH 2016 course: https://blog.selfshadow.com/publications/s2016-shading-course/karis/s2016_pbs_epic_hair.pdf
- Tafuri, "Strand-based Hair Rendering in Frostbite", Advances in Real-Time Rendering 2019: https://www.advances.realtimerendering.com/s2019/hair_presentation_final.pdf
- Marschner et al., "Light Scattering from Human Hair Fibers", 2003: https://w1.graphics.cornell.edu/pubs/2003/MJC+03.pdf

From memory, not checked against a source in this pass: Kajiya and Kay 1989; Scheuermann, "Practical Real-Time Hair Rendering and Shading", 2004; d'Eon et al. 2011; Kim and Neumann, opacity shadow maps, 2001; Yuksel and Keyser, deep opacity maps, 2008; TressFX; the constants of section 5's light block; Unreal's visibility buffer and LOD behaviour.

Added in the revision, fetched 2026-12-01:

- SETech Strand Hair, technical demo: https://split-e.net/demos/hair/ ; write-up: https://split-e.net/blog/webgl-to-webgpu-compute/
- Frostbitten Hair WebGPU (README): https://github.com/Scthe/frostbitten-hair-webgpu
- Lipp, Jarabo, Wimmer, Bode, "Deferred Software Rasterization for Efficient Real-time Hair Rendering", HPG 2026 (project page): https://fknfilewalker.github.io/publications/2026_hpg_hair/ ; the Bevy prototype the addendum names was not read: https://github.com/mate-h/bevy_hair
- Lengyel, Praun, Finkelstein, Hoppe, "Real-time fur over arbitrary surfaces", I3D 2001: https://www.hhoppe.com/proj/fur/
- TouchDesigner, Line Break POP: https://docs.derivative.ca/Line_Break_POP
- WebGPU, multisample state and alpha to coverage (the section did not come back from the fetch; what is said of it is from memory): https://www.w3.org/TR/webgpu/#multisample-state
- TressFX, named by the addendum, not read: https://gpuopen.com/tressfx/

In the main checkout, uncommitted: `docs/hair-stack-td-notch-houdini-2026-12-01.md` (stages C and F, questions 5 and 6, "Where the evidence contradicts the plan"), cited for TouchDesigner, Notch, Houdini and Unreal; `projects/pom-pom-mirror/handoff/materials-addendum/`.

In the repository: the files and lines cited in section 2; `docs/sweep-design-2026-10-05.md`; `docs/mesh-instancing-design-2026-10-05.md`; `docs/curve-family-design-2026-10-05.md` (through its row); `docs/lights-from-pointset-design-2026-10-06.md`; `docs/light-cost-investigation-2026-10-06.md`; rows T1361b, T1444b, T1586b, T1587b, T1592b on this branch and T1887b to T1891b in the main checkout.
