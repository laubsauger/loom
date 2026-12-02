# Sheen, a fibre lobe, wrap and thin transmission on surfaces (T1928b, T1935b)

2026-12-01. Engine rows T1928b (four lobes on Material · PBR and Material · WGSL) and T1935b (a
transmission colour in `SurfaceOut`, lit from the back face through that light's own shadow map).
Consumers: the pom-pom looks in `projects/pom-pom-mirror/NEXT-LOOKS.md` (Satin Ribbons §3, Silk
§4, Balloon Cluster §8, Marshmallow §10, Velvet Pile's sheen) and the leaves that landed today
(`material_leaf`, which fakes light through the blade with lamp positions bound by expression).

## 1. What there is today, from the code

- `sceneSurfaceModule` (`src/nodes/shaders/scene-render.wgsl.ts`) lights a Surface (grid or mesh)
  and mesh instances. Each light is one block (`lightBlock`): a casting Light is a block with its
  shadow map; every other Light is a row of the light table, walked through the same block text.
  The PBR model is GGX/Smith with Schlick Fresnel and a diffuse half `(1 − F)(1 − metallic)`.
- A grid surface is lit TWO-SIDED (T301): every dot with the normal is `abs`, so a lamp behind a
  sheet lights the face the camera sees as if it were in front. A mesh is one-sided (B227): its
  normal is turned to the viewer and a light behind it adds nothing.
- Material · WGSL's `SurfaceOut` is albedo, roughness, metallic, normal, emissive. A material
  cannot read a light, so the leaves compute light through the blade themselves, as emissive,
  from three lamp positions copied in by expression, unshadowed (T1935b: at most 32/255 from the
  front camera, false glow on the inner thighs).
- The Hair model (T1889b) has the fibre highlight (Karis' fit of Marschner's R lobe), a wrapped
  diffuse and a backlit lobe, on Lines only.

House conventions this keeps: the diffuse carries no 1/π (a white Lambert under a light of
intensity 1 returns N·L; this is the Render's Loom shading, and Physical has it since T1940b, §6), the GGX lobe is `D·V·F·N·L` per unit intensity, and the environment
terms are physical (diffuse = albedo × average radiance, specular = F × radiance). So under a
direct light a microfacet lobe is 1/π of what a physical renderer pairs with the same diffuse;
the new lobes follow GGX's convention, not the diffuse's (recorded, not changed: §6).

## 2. How others do it (sources read 2026-12-01)

| | Sheen | Fibre / anisotropy | Wrap | Thin transmission |
|---|---|---|---|---|
| **TouchDesigner** PBR MAT, Phong MAT ([PBR MAT](https://docs.derivative.ca/PBR_MAT), [Phong MAT](https://docs.derivative.ca/Phong_MAT), [GLSL MAT](https://docs.derivative.ca/Write_a_GLSL_Material)) | none | none (`anisotropy` is texture filtering) | none (rim lights; Front/Back Lit is two-sided lighting) | none; a GLSL MAT can sample `TDHardShadow(light, pos)` and write its own |
| **Notch** Material ([manual](https://manual.notch.one/2026.2/en/docs/reference/nodes/materials/material/)) | none | Specular Anisotropy (no tangent source stated) | none | Translucency: Refraction, Subsurface Scattering, Single Sided SSS; no thin diffuse transmission; shadows unstated |
| **Unreal** legacy ([shading models](https://dev.epicgames.com/documentation/en-us/unreal-engine/shading-models-in-unreal-engine)) | Cloth: Fuzz Color, Cloth (a lerp over the base) | Anisotropy −1..1 with a Tangent input | Subsurface models | Two Sided Foliage: Subsurface Color transmitted through the leaf |
| **Unreal** Substrate ([overview](https://dev.epicgames.com/documentation/unreal-engine/overview-of-substrate-materials-in-unreal-engine)) | Fuzz Amount, Color, Roughness, energy-conserved over the slab | Anisotropy with a Tangent input | SSS Type: Wrap, Two-Sided Wrap (= Two Sided Foliage) | thin slab, Two-Sided Wrap |
| **Blender** Principled ([manual](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/principled.html), [Sheen BSDF](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/sheen.html), [Translucent](https://docs.blender.org/manual/en/latest/render/shader_nodes/shader/translucent.html)) | Weight, Roughness, Tint, a layer on top (OpenPBR); Sheen BSDF: Ashikhmin or Microfiber | Anisotropic, Rotation, Tangent | none (Oren-Nayar roughness) | Thin Wall ("papers, leaves"); Translucent BSDF is Lambertian transmission |
| **glTF** [KHR_materials_sheen](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_sheen), [_anisotropy](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_anisotropy), [_diffuse_transmission](https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Khronos/KHR_materials_diffuse_transmission) | Charlie D, Charlie (Estevez-Kulla) V; base × `1 − max3(color)·E(N·V)`; says the Ashikhmin V breaks energy with albedo scaling | anisotropic GGX on the mesh's TANGENT | — | `mix(diffuse_brdf(base), diffuse_btdf(color), factor)`, BTDF `color/π` on the far hemisphere; shadows not addressed |
| **OpenPBR** ([spec](https://academysoftwarefoundation.github.io/OpenPBR/)) | fuzz: Zeltner 2022 LTC, tabulated albedo, `f = F·f_fuzz + lerp(1, 1−E, F)·base` | specular_roughness_anisotropy, geometry_tangent | — | thin-walled: R = ½S(1−g), T = ½S(1+g), R + T = S ≤ 1 |
| **Three.js** MeshPhysicalMaterial ([docs](https://threejs.org/docs/pages/MeshPhysicalMaterial.html)) | Charlie D, Neubelt V, base × `1 − max3(color)·max(E(V),E(L))`, E an exp fit | KHR anisotropy, tangent attribute or uv derivatives | — | specular only (no diffuse transmission) |
| **Loom today** | none | Hair model, Lines only | Hair model, Lines only | emissive fakes in a Material · WGSL |
| **Loom, this row** | Charlie D + Charlie V, base scaled by the tabulated albedo | the Hair model's R lobe on a surface tangent, mixed with GGX | the Hair model's wrapped diffuse | a back-face Lambert per light, through that light's shadow map; the KHR split of the diffuse |

None of the sources says how a thin transmission takes a light's shadow. TD hands the shadow term
to a GLSL MAT, which is the shape chosen here: the transmitted light is that light's radiance,
shadow included.

## 3. Decisions

**D1. Four lobes, each a switch (structure) and values (uniforms), on one shared schema.** Sheen,
Fibre, Wrap and Transmission are compile-time switches on Material · PBR and Material · WGSL
(`src/nodes/definitions/material-lobes.ts`, one schema and one reader for both nodes, as the Hair
rows are). A switch off emits the program the material had, byte for byte (pinned by digest in
`material-lobes.test.ts`); its values are uniform writes and never rebuild a pass. Read by the
PBR model only (the lobes are terms of its light block); a WGSL material on another model says
so. Drawn on Surface geometry and mesh instances; primitive instances, points, beams and lines
do not read them, and a Render says so by name.

The keys carry the lobe's name (`sheenLobe`, `sheenLobeColor`, …). On Material · WGSL they YIELD
to a field of the author's `struct Params` of the same name (T1915b's rule): the leaves already
have a field named `sheen`.

**D2. Sheen: Charlie distribution, Charlie visibility, energy by the tabulated albedo.**
`f = sheenColor · D · V`, D = (2 + 1/α) sin(θh)^(1/α) / 2π, α = roughness², V the
Estevez-Kulla form KHR_materials_sheen gives. Chosen over the Ashikhmin/Neubelt visibility
(three.js, Filament) because its directional albedo is not bounded: integrated numerically, 3.9
at μ = 0.02 for roughness 0.05 and still 1.2 at roughness 0.3, so albedo scaling cannot conserve
energy with it (KHR says the same). Zeltner's LTC sheen (Blender, OpenPBR) is the better lobe and
needs three tabulated coefficients a fragment; Charlie is the glTF interchange form and cheap.

Energy: E(μ, r) = ∫ f N·L dω is tabulated over √μ (17 columns) and roughness 0.125..1 (15 rows),
integrated numerically (`surface-lobes.wgsl.ts`; the test integrates it again). Per fragment, from
the view: the lobe is divided by max(1, E) (Charlie's albedo passes 1 at grazing for roughness
under about 0.3: the microfibre model is not a heightfield), and everything under it (diffuse,
GGX, the fibre lobe, transmission, ambient, environment, projectors) is multiplied by
`1 − max3(sheenColor) · min(E, 1)`. So base + sheen ≤ 1 wherever the base ≤ 1 (KHR's cheaper
layering, view only: non-reciprocal, energy-conserving). Bilinear in the table is within 0.02 of
the integral (the tolerance class of the energy test). Roughness below 0.125 is held at 0.125:
below it the lobe is narrower than the table can hold to that.

Under the environment: sheen adds `sheenColor · min(E, 1) · irradiance` (the average radiance the
diffuse already reads), exact for a uniform environment.

**D3. Fibre: the Hair model's primary lobe on a surface tangent, mixed with GGX.** The SPEC row
asks for the Hair model's highlight across the weave. A cylinder's highlight is a cone (where
sin θL + sin θV = 0), which is what satin shows; anisotropic GGX (KHR, OpenPBR, Blender) is the
general tool for brushed metal and gives an ellipse. The lobe text is the Hair model's, emitted by
the same function (`fibrePrimaryWgsl`), with Shift 0 and the dielectric Fresnel of index 1.55.
Fibre (0..1) mixes the specular from GGX toward it, so a satin keeps one specular budget. The
tangent: a grid's direction along its rows (U: across its columns, the `du` its normal is made
of) or down them (V), or the points' `tangent` attribute (vec3f, Map); on a mesh, the direction its
uv's u (U) or v (V) grows, from screen derivatives of the uv (flat across a triangle, so a coarse
mesh shows its facets in the band). Material · WGSL reads it as `s.tangent` and may return its own
in `SurfaceOut.tangent` (a weave that alternates warp and weft). A draw that has no tangent (a grid
with no `tangent` points under Attribute; a mesh under Attribute) hands a zero one and the Render
says so: the stock fibre then draws nothing, and a Material · WGSL that returns its own tangent
draws by it. A mesh whose uv does not vary (Mesh File In publishes zeros for a file with none) has
no U or V either, which no compile can see.

**D4. Wrap: the Hair model's wrapped diffuse.** `clamp((N·L + w) / (1 + w)², 0, 1)`: the same
integral as Lambert over the sphere (π), so wrap moves light past the terminator without adding
any. A surface that wraps is lit from its viewer's side (below).

**D5. Thin transmission: a back-face Lambert per light, through that light's shadow map.**
`lit += transmission · radiance · max(−N·L, 0)`, N facing the viewer, radiance carrying the light's
shadow. A thin leaf lit from behind is the first surface its lamp's map holds, so it is lit; where
the body stands between, the map holds the body and the leaf is dark. The ambient term lights it
from both sides; the environment from the far hemisphere (`−N`). The PBR split is KHR's:
reflected albedo = base × (1 − Transmission), transmitted = base × Transmission Color ×
Transmission, so a sheet under uniform light keeps its brightness. On Material · WGSL,
`SurfaceOut.transmission` is the transmitted colour as given (`surfaceDefaults` applies the split);
albedo + transmission ≤ 1 a channel is a sheet that makes no light.

**D6. A surface that transmits or wraps has a front: the side the viewer sees.** T301's two-sided
rule lights a sheet from a lamp behind it as if the lamp were in front, which is exactly the light
transmission replaces. With Transmission or Wrap on, a grid's normal is turned to the viewer (as a
mesh's always is), lights on its side reflect and lights behind it transmit. Sheen and Fibre alone
keep the two-sided rule (as GGX does).

## 4. What is not in this row (follow-up rows)

- Wrap under a casting light is cut at the terminator by the light's own shadow (the surface past
  it is in its own shadow). A depth-attenuated shadow for wrap and subsurface (UE's transmission
  shadow, the Hair model's Attenuated mode) would soften it.
- Light through two leaves is shadowed as through a body (the map holds the nearer leaf). A
  shadow that lets a fraction through thin casters is a caster property, not a lobe.
- The environment's specular is the isotropic cone under a fibre lobe; the material preview tile
  shows the base without the lobes; Lines and primitive instances do not read the lobes.
- A mesh's own tangent attribute (Mesh File In publishes none): U and V read the uv.

## 5. Cost

Measured 2026-12-02 on the M3 Max, Dawn on Metal: every variant on its own device in ONE process,
alternated in six rounds with the lobes-off reference first and last in each, 30 timed frames a
run, one device pass per draw so the lit draw has its own span (`setExactPassTiming`). The scene:
a 1920 × 1080 wall of PBR surface (a 640 × 360 grid filling the frame), three casting spots and
four lamps that do not cast (rows of the light table). The lit draw's span, median:

| Lobes | Lit draw | vs off | Frame |
|---|---|---|---|
| off | 2.29 ms | 1.000 | 2.95 ms |
| Sheen | 2.56 ms | 1.114 | 3.28 ms |
| Fibre | 2.69 ms | 1.171 | 3.34 ms |
| Wrap | 2.29 ms | 1.000 | 3.02 ms |
| Transmission | 2.36 ms | 1.029 | 3.02 ms |
| all four | 3.02 ms | 1.324 | 3.74 ms |

Per round the ratios agree to the timer's step. Sheen's cost is its table read once a fragment and
Λ(N·L) (a `pow` and two `exp`) per light; the fibre's is the Hair lobe per light.

The leaves of the pom-pom show (preset Leaves recalled, 1080p, the same protocol): `material_leaf`
with its fake (three lamps copied in by expression) against the same material on Transmission.
The leaves' two draws (the picture and the mirror picture) 1.31 ms against 1.31 ms (per-round
ratios 0.87 to 1.10, median 1.02: the timer's step), the frame 5.90 ms against 5.96 ms. The
transmission costs what the fake cost.

## 6. Recorded, then changed (T1940b)

Under direct lights the diffuse is π times what a physical renderer pairs with the GGX lobe (§1).
The lobes take GGX's side so a sheen sits on a GGX highlight as it does elsewhere; whether the
house diffuse or the house specular should move is a separate question for the whole PBR model.

T1940b answered it on the Render: Shading, Physical (the default for a new Render) or Loom (§1's
convention; a document saved before the choice opens as Loom). Physical puts 1/π on every term
a direct light lights the way a matte surface is lit: the diffuse of every model, Wrap,
Transmission (KHR's BTDF is color/π), the Hair model's scatter, a projector's throw, and a Phong
highlight with its diffuse. GGX, sheen, fibre, the Hair model's glints, the ambient and the
environment are unchanged. So the white-furnace bound of §D2 holds in both shadings (it is the
environment's), and under Physical a light and an environment that deliver the same irradiance
light a matte surface the same.
