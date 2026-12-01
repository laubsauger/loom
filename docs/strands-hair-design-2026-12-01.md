# Strands and Hair: strips drawn as camera-facing fibers, and a lighting model for them (T1889b)

**Status, 2026-12-01: design only. Nothing is built, and nothing in section 7 is measured.** Every cost below is either a figure another note measured (cited) or arithmetic from one, marked "derived". Section 7.4 says what has to be measured before slice 1 fixes its vertex scheme.

Row T1889b and its neighbours T1887b to T1891b, and the consumer's folder `projects/pom-pom-mirror/`, are uncommitted in the main checkout and are not on this branch. They were read there. The acceptance criteria are the brief's two sections "Lighting and material acceptance" and "Surface attachment, simulation and rendering" (`projects/pom-pom-mirror/handoff/LOOM-POM-POM.md`).

Read for this: `src/nodes/definitions/scene.ts`, `src/nodes/shaders/scene-render.wgsl.ts`, `src/nodes/shaders/scene-lights.wgsl.ts` (head), `src/nodes/definitions/material-wgsl.ts`, `src/points/topology.ts`, `src/points/packing.ts`, `src/runtime/backend/plan.ts`, the vgpu build in `node_modules/vgpu/dist/draw.js`, and the designs `docs/sweep-design-2026-10-05.md`, `docs/mesh-instancing-design-2026-10-05.md`, `docs/lights-from-pointset-design-2026-10-06.md`, `docs/light-cost-investigation-2026-10-06.md`. TouchDesigner and Notch pages were fetched on 2026-12-01 (section 12). Neither program was run. Shading literature that could not be fetched is marked "from memory".

Line numbers are of this branch at `3628c729`.

## 0. The design on one page

- **Strands is a fifth Geometry mode over strips topology.** One instanced draw: an instance is a strand, the vertex index is a station and a side, the topology is a triangle strip. The vertex stage pulls the strand's points from the pointset's packed buffer and expands each station across the one axis the viewer can see. No swept copy, no index buffer, no degenerate joins.
- **It draws through the surface generator**, as a fourth vertex stage beside grid, mesh and mesh instances. Material · WGSL, the Render's light table, received shadows, additive blend and the G-buffer variants are then the surface path's own, which is what the mesh-instancing design ruled for a new kind of draw (its D11, "one generator path").
- **A strand is a stand-in for a cylinder.** So it faces every viewer, the light included: in a shadow sweep the same vertex chunk faces the light. That is why strands cast shadows where a Beam does not.
- **Width is in world units with a floor in pixels.** Below the floor the ribbon stays one floor wide and its coverage drops by the ratio. Coverage is a sample mask written by the fragment stage from a per-strand hash: opaque, depth-writing, order-independent, the same every frame, and exact to assert. MSAA 4x on the Render gives it five levels.
- **Hair is a lighting model**, selected like pbr, phong, lambert and unlit: a new Material · Hair node and a `hair` value in Material · WGSL's Lighting. It is one light block in the generator's one emitter, so the unrolled casting lights and the light table's rows both run it.
- **`surface()` gains `tangent`, `along`, `across`**; the strand's index is `instanceId`. Per-strand values a kernel wrote reach it through the material's `struct Instance`, read at the strand's root.
- **Self-shadow in the required set is three terms that cost almost nothing**: the plain shadow map with strands as casters, a body-form diffuse from the root's surface normal, and a kernel-written occlusion scalar. Deep opacity maps are a later slice, gated on a look review and a measurement.
- **The first useful slice set is 1 to 3**: lit camera-facing strands, casting and receiving shadows, with the tangent highlight.
- **One thing the consumer must know now**: 150,000 fibers of 8 points are 1,200,000 points, and every pointset node refuses above 1,000,000 (section 2.6). 125,000 × 8 or 150,000 × 6 fit.

## 1. How TouchDesigner, Notch and the real-time literature do it

### 1.1 TouchDesigner

- **Line MAT.** It renders "3D line segments, dots and vectors". "Line Width is a resolution-independent quantity. A line width of 1 will draw a line that is 1/1000 the width of the image." Width Near and Width Far set a fixed width at or inside Distance Near and at or beyond Distance Far. "The width can be set by adding a point attribute `width` on the SOP being rendered." Joints are Round, Miter or Bevel; caps Round, Square, Triangle, Arrow or None. Its common page carries blending, depth test and "Discard Pixels Based on Alpha".
- "The light model is flat-shaded (no affect from scene lighting)." The page says nothing about casting shadows.
- So a lit fiber in TouchDesigner is not a stock operator. It is a GLSL MAT on line or ribbon geometry, or instanced ribbons with a custom vertex stage (from memory; the sweep note's survey reached the same conclusion for tubes).

### 1.2 Notch

- **No hair or fur renderer was found.** Two searches of `manual.notch.one` (2026.1 and 2026.2) returned no Hair or Fur node. The row names a "Notch Hair renderer"; this design could not confirm one exists.
- **Trail Renderer** is the nearest stock thing: "Renders trails which follow the path of particles." Primitive Type is Lines, Thick Lines, Thick Lines (Simplified), Extruded Geometry or Line Geometry. Line Thickness, Minimum Line Thickness and Thickness Randomness; Line Softness ("the thickness of the gradient along the edge of the line"); Num Trail Vertices; Particle Use Amount ("percentage of particles that can be used by the node"); Cast Shadows; Sort Particles (back to front, for transparent ones). Its material has Lit, Shadows (Cast + Receive, Cast, Receive, Off) and Opacity Mode Solid, Blend or Clip.
- Notch therefore has lit, shadow-casting thick lines with a use fraction and a per-line thickness jitter, and no fiber shading model.

### 1.3 Strand rendering in game engines

- **Unreal Groom** (Epic tech blog, 2020; the page refused a fetch, the search summary is quoted): "Imported hair strands are converted into individual polylines and rendered as thin triangle strips facing the camera", with "a mixture of Deep Opacity Maps and a runtime voxelization to evaluate how much light passes through each strand". Its shadow settings expose `HairShadowDensity` ("override the hair shadow density factor") and `bVoxelize`. From memory: strands are rasterised into a visibility buffer with MSAA, the samples are compacted, and shading runs once per visible strand fragment; strand count is reduced by distance with the width raised to keep coverage.
- **TressFX** (from memory): vertex-shader expansion of line segments into camera-facing quads, a per-pixel linked list for order-independent transparency with thin-strand alpha, Kajiya-Kay with two lobes, and a "shortcut" variant that blends unsorted with a weighted average.
- **Frostbite** (Tafuri, Advances in Real-Time Rendering 2019, cited in section 12, details from memory): line rasterisation with analytic coverage into a visibility buffer, single scattering from the Marschner family with a precomputed table, and deep opacity maps for the light's transmittance.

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
| Deep opacity maps (Yuksel and Keyser 2008, from memory) | first depth, then opacity summed in three or four layers measured from that depth | smooth transmittance that follows the coat's shape, one extra draw from the light |
| Voxelised density (Unreal) | a density volume | transmittance and environment occlusion; a compute pass and a 3D texture |
| A groomed scalar | depth in the coat, written where the fibers are made | root-to-tip darkening that follows density; no light direction |

### 1.6 Comparison

| | TouchDesigner | Notch | Unreal Groom | Loom today | This design |
|---|---|---|---|---|---|
| Fiber primitive | Line MAT, or instanced ribbons by hand | Trail Renderer, Thick Lines | camera-facing triangle strips | Beam: one segment a point; Sweep: a swept copy | camera-facing strip per strand, vertex-pulled |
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

### D1. Strands is a mode of Geometry, drawn by the surface generator

A fifth value of Mode, "Strands", over a strips or grid claim. `sceneSurfaceModule` gains `strands?: SceneStrandsOption` and a fourth vertex stage, `strandsVertexWgsl`.

| Alternative | Why not |
|---|---|
| Extend Beam in `sceneInstancesWgsl` | That generator has no Material · WGSL (T1361b), no light table, no G-buffer variants. Adding all three to it is the second path the instancing design refused (D11), and T1592b F15 would still be owed. |
| A Ribbon node that writes a swept pointset | The swept copy the row rules out: 2 points a station doubles the pointset, the copy lags the camera by its own pass, and the 1,000,000 cap halves the fiber count. Sweep already is this, facing outward. |
| A separate `renderStrands` node | Outside the Render: no shared depth, lights, shadows or outputs. |

Consequences, all conditional on the option so every existing text is unchanged (§V309):

- Additive blend, the light table walk, received shadows, projectors, Material · WGSL and its textures work as on any surface draw.
- `litSurfaceDraw` and the environment predicate (`scene.ts:4263`–`4329`) take the new mode by name.
- The stock models work on strands and are lit as round tubes (D6). Strands with Material · Unlit and Blend: Additive is the lit-or-unlit strip a Beam was going to draw (T1586b D12, the open item of T1587b). This design proposes closing that item when slice 1 lands.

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
- **Tip Width** (0 to 1, default 0.15): the share of the radius kept at the tip. **Taper From** (0 to 1, default 0.6): the position along the strand where the taper begins. Between them the radius falls by `smoothstep`. Beam's Taper is the share kept at the origin and is the wrong sense for a fiber, so Strands does not reuse the key.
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
| `mode` | Mode | enum, adds `strands` | | compile | |
| `scale` | Size | number, radius | `f32`, multiplies | live | existing key and map |
| `tint` | Tint | color | `vec4f` | live | existing key and map |
| `tipWidth` | Tip Width | number 0–1 | | live | |
| `taperFrom` | Taper From | number 0–1 | | live | |
| `minPixelWidth` | Min Pixel Width | number, pixels | | live | 0 is off |
| `subdivisions` | Subdivisions | int 1–4 | | compile | |
| `shadowSubdivisions` | Shadow Subdivisions | int 1–4 | | compile | default 1 |
| `density` | Density | number 0–1 | | live | D17 |
| `densityWidth` | Keep Coverage | boolean | | live | D17 |
| `shadeNormal` | Shade Normal | vec3 | `vec3f`, replaces | Map only | D11; constant value is inactive and says so |
| `occlusion` | Occlusion | number 0–1 | `f32`, multiplies | live | D14 |
| `shadowDensity` | Shadow Density | number 0–2 | | live | D12 |
| `instanceAttributes` | Instance Attributes | text | | compile | existing key; names a strand's root values |

- `MAPPABLE` (`scene.ts:1274`) gains `shadeNormal` and `occlusion`, and each is refused by name on any other mode, as `instanceTranslate` is off mesh instances (`scene.ts:1349`).
- Each strands-only row carries `inactiveWhen` with the sentence for the other modes (§V146).
- The Group predicate is refused on strands in slice 1 (a predicate is per point; a strand with a hole is not a strand). Density is the count control.
- A pointset with a live count stays refused (`scene.ts:1511`); the sentence gains "strands".

### D8. Bindings: the packed path

The strands draw binds the pointset's buffer whole, as the instanced mesh draw does (`INSTANCED_BINDING_BASE`, `packedAccessorWgsl`), and reads position, width, tint, Shade Normal, Occlusion and every bound `Instance` field by offset.

- One storage binding for the groom whatever it carries, against §V588's eight. The alternative, a binding per attribute as the grid path has, is five before a material's own fields and the light table's.
- A material's `struct Instance` on a strands draw is read **at the strand's root slot**, `strand × cols`. It is one value per strand, as it is one per instance. Per-strand seed, colour, length or body region arrive this way with no new mechanism. Values that vary along a strand are the mapped parameters of D7.
- 128 MiB: the binding is the producer's buffer, already refused above that at the packer (`packing.ts:135`).

## 4. Coverage and antialiasing

### D9. Opaque, depth-writing, with a hashed sample mask

The fragment stage of a strands draw writes `@builtin(sample_mask)`:

```
alpha  = thin × tipFade(along) × edge(across)              // edge is 1 unless Soft Edge > 0
levels = sample count of the target (1 or 4)
kept   = floor(alpha × levels + hash(strandId, pixel.xy))   // 0 … levels, hash in [0,1)
mask   = the first `kept` bits of a per-strand rotation of the sample order
```

- Colour is written unblended, depth is written, alpha out is 1. Overlaps stay solid and no order is needed.
- The hash takes the strand's index and the pixel, never the frame. A still strand has a still mask; a thin strand in motion dithers in space, and the 4x resolve averages it.
- With Antialias: None the mask has one bit: a thin strand is a screen-door. With SSAA each of the four shaded sub-pixels has its own one-bit mask and the box resolve gives the same five levels at four times the fill. **The consumer sets Antialias: MSAA 4x.** The Geometry says so in an info diagnostic when Min Pixel Width is on and the Render has no antialias.
- **Bright-tip flicker** is three things, each addressed: a tip's width (taper to Tip Width, then the floor), its coverage (`thin`, and a tip fade over the last 5% of the strand), and a highlight narrower than the pixel (D11 widens the lobe by `1 − thin`).

| Alternative | Why not, or when |
|---|---|
| Opaque, floor, no coverage | Stable and one slice smaller. Slice 1 ships exactly this, and slice 4 adds the mask. It fails the brief at a distance: thin fibers read one pixel thick. |
| Alpha to coverage (pipeline state) | vgpu has it (`draw.js:774`); Loom would add `multisample` to `DrawPassDescriptor`. The mask a given alpha produces is implementation-defined, so no test could assert a pixel (§V147), and Dawn on Metal and Chromium may differ (§V47). Not chosen. |
| Analytic edge coverage with alpha blend | Needs back-to-front order over 150,000 strands every frame, or it leaves holes in overlaps. The brief asks for overlaps that stay solid. |
| Per-pixel linked lists, weighted blended OIT | A second render target or a storage list per pixel, a resolve pass, and unbounded memory in a dense coat. Deferred with a row. |
| Visibility buffer and sample compaction (Unreal) | A different renderer. Out of scale for this engine. |
| SSAA 2x alone | Four times the lit fill of the densest thing in the picture. Available, not the recommendation. |

Not known, to be measured in slice 0: whether a fragment-written sample mask turns off early depth rejection on Metal. If it does, the lit pass shades every rasterised fragment and D18's prepass moves from "later" to "with slice 4".

### D10. What the outputs and the screen-space passes see

| Pass | Strands in it | Slice |
|---|---|---|
| Lit colour | yes, in the opaque phase, before additive and glass | 1 |
| Depth output (visibility sweep) | yes, same chunk, same mask at one sample | 1 |
| AO prepass | yes as occluders: floor contact under a foot needs the coat | 1 |
| AO received | **no**: the Hair model does not read the occlusion map. Screen-space AO over one-pixel fibers is noise at the tap radius, and D14's Occlusion is the coat's own. The stock models on strands read it as they always do. | 3 |
| Shadow maps | yes (D12) | 2 |
| Normal output | the body-form normal and roughness | 6 |
| Albedo output | albedo after the material; metallic 0 | 6 |
| Shadow matte | yes | 6 |
| Glass | strands are opaque and are in the pyramid glass reads | 1 |

Until slice 6 the Normal and Albedo outputs hold "no surface" where the coat is, as they do for Points and Beam, and the parameter descriptions (`scene.ts:2170`, `:2178`) say so by name.

Required for the acceptance checks: slices 1 to 5. Slice 6 is required only if the network's post chain reads the Normal or Albedo output across the figure.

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

### D12. Strands cast shadows, facing the light

A new generator `shadowStrandsWgsl` beside `shadowSurfaceWgsl`, sharing `strandsVertexWgsl`; `sweepGeometry` (`scene.ts:2577`) draws it for a strands geometry in every sweep.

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
| B. Body-form diffuse | `wrapNb` of D11 | no | yes | nothing |
| C. Groomed occlusion | the mapped Occlusion scalar and `along` | yes, as authored | no | nothing in the Render |
| D. Deep opacity map | first depth is A's map; one more strands draw from the light, additive, into an `rgba16float` target at output size, three layers behind the first depth; the block reads one texel and takes `exp(−k × opacity)` | yes | yes | one more sweep and its fill; one load a lit fragment in place of A's kernel |
| E. Voxel density | a compute pass into a 3D texture | yes | yes | a new resource kind |

**Required set: A + B + C.**

```
occlusionTerm = mix(1, occlusion × mix(rootShade, 1, smoothstep(0, shadeExtent, along)), selfShadow)
```

`occlusion` is what the fiber kernel knows and the Render does not: how deep in the coat a point sits and how dense the coat is there. The consumer's kernel writes it as `1 − density × (1 − along)` scaled by the body region's length mask. It multiplies the direct terms and the ambient. With B it reads as a coat with a dark interior that turns from the light, and A puts the arm's shadow on the torso and the figure's on the floor.

**D is slice 8**, built when a look review against the reference stills shows A's strand-on-strand shadow reading as noise at Shadow Softness 2, or when C cannot be authored to follow a pose. It is the brief's "self-shadowing"; A + B + C is its "art-directed approximation that tracks groom density and body form". E is not proposed.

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

On any geometry but Strands the model is refused by name in v1: a surface has no tangent. Hair on mesh cards with a `tangent` attribute is T1444b's neighbour and is filed.

## 6. What changes where

| File | Change |
|---|---|
| `src/nodes/shaders/scene-render.wgsl.ts` | `SceneStrandsOption`; `strandsVertexWgsl`; the fragment head's strand fields and mask; `model: "hair"` in `lightBlock`; `shadowStrandsWgsl`; `SurfaceIn` fields; reserved names |
| `src/nodes/shaders/scene-strands.wgsl.ts` (new) | the vertex chunk and the coverage functions, if `scene-render.wgsl.ts` (3,227 lines) should not grow; the lead's call |
| `src/nodes/definitions/scene.ts` | Mode: Strands, its parameters and maps, the payload, the lit draw, `sweepGeometry`, the G-buffer layers, `materialHairNode`, predicates |
| `src/domain/types/scene.ts` | `MaterialPayload.model` and `hair`; `GeometryPayload` strands fields |
| `src/nodes/definitions/material-wgsl.ts` | Lighting: Hair; the doc block's `SurfaceIn` list |
| `src/domain/graph/node-kinds.ts` | `materialHair: "material"` |
| `src/points/strands.ts` (new) | the CPU reference: station, tangent, side, width, floor, mask, and the BRDF. The test oracle, as `src/points/curve.ts` is the curve family's |
| `src/nodes/shaders/scene-preview.wgsl.ts` | a strands tile, or the stated stock tile |
| `docs/`, `AGENTS.md`, node help | the mode and the model |

`src/nodes/definitions/**` is shared between tracks. A new command, storage key or factory is not needed. A new node type means `pnpm test:gates` once.

## 7. Performance

All derived unless a source is named. The target is the brief's 30 fps at 1920 × 1080 on an M3 Max with the whole look on, which leaves the strands about 10 ms of 33 beside the simulation, the floor, the post chain and the app's own frame.

### 7.1 Vertices

| Draw | Strands | Points | Subdivisions | Vertex invocations |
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

If 7.4 shows the lit fill dominating, strands draw twice: depth only with the mask, then lit with a depth-equal test, so each visible sample is shaded once. It costs a second vertex pass (about 3.75 M) and a depth compare state `DrawPassDescriptor` does not have. Filed, not scheduled.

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

## 8. Slices

Each is one commit, path-scoped, with its named tests, `pnpm typecheck`, and `pnpm test:gates` where a node, a parameter shape or a file under `src/` is added. GPU tests run through `tools/heavy.sh`. Tests assert values a consumer reads back, exact or derived (§V147); each driven parameter has an assertion of what differs when its edge is cut; each gate is seen red once.

| # | Slice | Size | Files | Tests |
|---|---|---|---|---|
| 0 | Measurement (7.4) | S | scratchpad only; section 11 of this note | none land |
| 1 | **Strands mode**: instanced strip, facing, Size and its map, Tint and its map, taper, pixel floor (no coverage yet), packed bindings, stock models on the tube normal, Depth and AO sweeps, refusals, preview | L | `scene-render.wgsl.ts`, `scene.ts`, `domain/types/scene.ts`, `points/strands.ts`, `scene-preview.wgsl.ts` | `scene-strands.gpu.test.ts`: covered pixels of one strand across the view equal width × length from the CPU reference; the same count after the camera orbits the strand's axis by 90° (a fixed ribbon would lose it); a strand aimed at the eye draws finite values inside a width-squared bound; unmapping Size changes the count; a floored strand is exactly the floor wide; byte identity of every existing generator text; `scene-strands.test.ts` for refusals by name |
| 2 | **Strands cast**: `shadowStrandsWgsl`, light-facing, texel floor, stochastic casters, Shadow Density, received shadow through the existing factor | M | same two, plus `shadow-casters` fixtures | a sheet of strands over a floor: floor luma under it equals the lit luma × (1 − the derived caster fraction) at PCF radius 2; cut the caster, the floor is lit; the shadow's width is the fiber's from a light at 90° to the camera (a camera-facing caster would give zero) |
| 3 | **Hair, Primary + diffuse**: the model, Material · Hair, `SurfaceIn` fields, Lighting: Hair in Material · WGSL, root and tip colour, variation, Shade Normal, Occlusion, irradiance, the light table | L | `scene-render.wgsl.ts`, `scene.ts`, `material-wgsl.ts`, `domain/types/scene.ts`, `node-kinds.ts`, `points/strands.ts` | one strand, one directional light: pixel values along it equal the CPU BRDF; on an arc the peak sits at the station the shift predicts, and moves by the derived amount when the light turns 10°; reversing the tangent moves it to the mirrored station; cutting Shade Normal changes the unlit side by the derived wrap; cutting Occlusion restores the root; a point-set light lights it (table path); `surface()` reads `tangent`, `along`, `across` back as colours |
| **—** | **First useful for the consumer: 1 + 2 + 3** | | | |
| 4 | **Coverage**: `thin` to a hashed sample mask, tip fade, lobe widening, the Antialias diagnostic | M | `scene-render.wgsl.ts`, `scene.ts`, `points/strands.ts` | 4,096 strands of 0.25 pixel: resolved mean coverage equals 0.25 × the floored area to the CPU reference's bit; the same frame twice is identical; MSAA against None has the same mean; a strand's mask does not change when another strand is added |
| 5 | **Subdivision and Density**: Catmull-Rom stations, Shadow Subdivisions, Density, Keep Coverage | M | same | a three-point arc at Subdivisions 4 passes through the CPU spline's stations; Density 0.5 keeps exactly the strands the hash says; with Keep Coverage the covered area at 0.5 equals the area at 1 within the derived bound, without it half |
| 6 | **Outputs**: Normal, Albedo, Shadow matte from strands | S | `scene.ts`, `scene-render.wgsl.ts` | each layer's pixel on a strand equals the derived value; off, the plan has no extra pass |
| 7 | **Secondary and transmission lobes**: Lobes enum, Backlit | M | `scene-render.wgsl.ts`, `scene.ts`, `points/strands.ts` | a backlit strand against the CPU BRDF; Lobes: Primary emits slice 3's text to the byte |
| 8 | **Deep opacity self-shadow** (gated, D14) | L | `scene.ts`, `scene-render.wgsl.ts`, a new target | a slab of strands: transmittance at three depths equals `exp(−k × n)` for the derived strand counts |

Slices 4 and 5 are independent of each other and of 6 and 7.

### 8.1 Proposed SPEC row text

The lead assigns the numbers.

- **STRANDS SLICE 1: GEOMETRY MODE (from §T1889b, `docs/strands-hair-design-2026-12-01.md` D1–D8).** Mode: Strands over a strips or grid claim: one instanced triangle strip, the instance is the strand, expanded in the vertex stage from the packed pointset toward the pass's viewer; Size is the radius (mapped: multiplies), Tip Width, Taper From, Min Pixel Width; drawn by the surface generator, so Material · WGSL, the light table and received shadows are the surface path's; stock models light a tube normal. in the Depth and AO sweeps. refused by name: closed strips, a Group, a live count, Hair on another mode. gate: covered pixels exact against `src/points/strands.ts`; orbit keeps coverage; end-on bounded; every existing generator text unchanged.
- **STRANDS SLICE 2: STRANDS CAST SHADOWS (D12).** the same vertex chunk facing the light in every sweep; one-texel floor; a strand drawn with probability width ÷ floor × Shadow Density by its own hash. gate: floor luma under a sheet equals the derived fraction; a light at 90° to the camera still gets the fiber's width.
- **HAIR SLICE 3: A HAIR LIGHTING MODEL (D11, D13, D15, D16).** `model: "hair"`: Primary lobe (Gaussian on the tangent, shifted) and a wrapped diffuse on the body-form normal; root and tip colour, per-strand variation, mapped Shade Normal and Occlusion; `SurfaceIn.tangent/along/across`; Material · Hair and Lighting: Hair in Material · WGSL; irradiance from an environment; lights of the table. gate: pixels against the CPU BRDF; the peak's station and how far it moves with the light, derived.
- **STRANDS SLICE 4: THIN-STRAND COVERAGE (D9).** a fragment sample mask from a per-strand hash; tip fade; lobe widening under the floor. gate: mean resolved coverage exact; frame-to-frame identical.
- **STRANDS SLICE 5: SUBDIVISION AND DENSITY (D5, D17).**
- **STRANDS SLICE 6: NORMAL, ALBEDO AND SHADOW OUTPUTS (D10).**
- **HAIR SLICE 7: SECONDARY AND TRANSMISSION LOBES (D11).**
- **HAIR SLICE 8: DEEP OPACITY SELF-SHADOW (D14 option D); starts only on a recorded look review or measurement.**

## 9. Deferred, each a row

| Item | Why it waits |
|---|---|
| Closed strips drawn closed | one modular index; no consumer yet |
| Draw the first `n` strands by a live instance count | needs M6 and a random strand order; the hash gate serves until measured |
| A depth prepass with a depth-equal lit pass (D18) | only if M2 and M3 say so; needs a depth compare on the pass |
| Hair on mesh cards with a `tangent` attribute | T1444b's neighbour; a surface has no tangent today |
| Flat strands: a ribbon with its own facing from an attribute | the brief's "flattened strands that catch the key as they twist"; a camera-facing strip cannot twist. A Facing: Camera or Attribute parameter and a two-sided normal |
| Per-fragment hair outputs from `surface()` (shift, backlit, scatter) | `SurfaceOut` cannot grow without breaking positional constructors; needs its own design |
| An environment specular for fibers | a cone about the tangent in the prefiltered atlas |
| `along` by arc length for padded strands | by station today; a mapped `curveU` would fix it |
| Order-independent transparency for soft fibers | D9's table |
| Motion vectors for strands | with T1592b F7 |
| The 1,000,000-point cap as one derived constant | section 2.6; it is seven copies of a number and the byte bound is the real limit |
| A strands preview tile that shows the groom | slice 1 states the stock tile if that is what it ships |
| Group predicate per strand | a predicate read at the root |
| The reference pass as a tool under the test harness | asked for at `light-cost-investigation-2026-10-06.md:68`, still scratch |

## 10. Open questions

| # | Question | Recommendation |
|---|---|---|
| Q1 | The brief's scale tops out at 150,000 × 8 = 1.2 M points, over the 1,000,000 a pointset node allows. | Build the network at 125,000 × 8 or 150,000 × 6 and use Keep Coverage. File the cap as its own row; do not raise it under this one. |
| Q2 | The row says Kajiya-Kay first. This design ships the Gaussian Primary lobe first instead. | Accept. Same cost and picture in slice 3, and slices 7's lobes then add to it without changing a look or a test. |
| Q3 | Is A + B + C enough for "self-shadowing … that tracks groom density and body form"? | Yes for Phase 1A's gate; the brief allows an art-directed approximation. Hold slice 8 until a look review asks. |
| Q4 | Strands as a mode of Geometry, or a node? | A mode. One Render, one generator path. |
| Q5 | Does Strands close "Beam draws a strip" (T1586b D12, T1587b's open item)? | Yes once slice 1 lands: unlit additive strands are that draw. Beam stays the two-point segment. |
| Q6 | Alpha to coverage would be less text than a sample mask. | Keep the mask: it can be asserted exactly and is the same on every device. Revisit only if M5 fails. |
| Q7 | Should the Hair model read the Render's AO map? | No. Strands occlude in it and do not receive it. |
| Q8 | Is Antialias: MSAA 4x acceptable as a requirement of the look? | Yes. It is the only option that gives a thin fiber five coverage levels at one shading cost. Its price is in M3. |
| Q9 | A new file for the strand shader text, or more of `scene-render.wgsl.ts`? | A new file for the vertex chunk and coverage functions; the model stays in `lightBlock`. |
| Q10 | The Notch comparison the row asks for names a Hair renderer that this survey could not find. | Take section 1.2 as the comparison, or point at the page. |
| Q11 | A point light's cube shadow is six sweeps of the groom. | Allow it, price it in the description, and let T1598b's `skip` cull faces the groom is not in. |

## 11. Measurements

Empty until slice 0. M1 to M6 of section 7.4 are recorded here, with the harness's variants and the reference pass's reading beside each.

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

In the repository: the files and lines cited in section 2; `docs/sweep-design-2026-10-05.md`; `docs/mesh-instancing-design-2026-10-05.md`; `docs/curve-family-design-2026-10-05.md` (through its row); `docs/lights-from-pointset-design-2026-10-06.md`; `docs/light-cost-investigation-2026-10-06.md`; rows T1361b, T1444b, T1586b, T1587b, T1592b on this branch and T1887b to T1891b in the main checkout.
