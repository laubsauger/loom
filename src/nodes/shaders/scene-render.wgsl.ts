import { generatedOnce, wgsl } from "../../runtime/backend/wgsl.ts";
import type { EmittedWgsl } from "../../runtime/backend/wgsl.ts";
import { SHARED_UNIFORMS_WGSL } from "../../runtime/backend/shared-uniforms.ts";
import { SHARED_WGSL_MODULES, declaredNames } from "./shared-modules.ts";
import type { WgslPosition } from "../../runtime/backend/wgsl-source-map.ts";
import { advance, endOf } from "../../runtime/backend/wgsl-source-map.ts";
import { packedAccessorWgsl, packedBindingsWgsl, type InstanceRecordOffsets, type PackedRead } from "./instance-resolve.wgsl.ts";
import { LIGHT_GRID_FIELDS_WGSL, lightGridDeclarationsWgsl, lightTableWalkWgsl } from "./scene-lights.wgsl.ts";
import { SHEEN_FUNCTIONS_WGSL, SHEEN_ROUGHNESS_FLOOR } from "./surface-lobes.wgsl.ts";
import { LINES_CASTERS_FIELD, LINES_COVER_WGSL, LINES_FADE_COVER_WGSL, LINES_FRAGMENT_HEAD_WGSL, LINES_PARAM_FIELDS, LINES_VIEWER_FIELD, linesMaskWgsl, linesStorageWgsl, linesVertexWgsl, linesVisibilityWgsl, type SceneLinesOption } from "./scene-lines.wgsl.ts";
/**
 * The scene Render shader (T377/T428): the surface mesh machinery of T301 with the
 * SHADING GENERATED per material model — the V349 fix. The legacy renderers keep their
 * byte-identical shaders; this generator serves the `render` node only.
 *
 * Mesh side (unchanged from render-surface.wgsl.ts, credited): the vertex index IS the
 * grid connectivity, normals are central differences over grid neighbours, wrapped
 * axes address modularly so the seam cell closes the ring. What T377 adds: `uv` (the
 * grid coordinate — free, and what material maps sample by), `eye` (for the view
 * vector), and the LIGHTS of the scene's actual referenced count — structural in COUNT
 * (adding a light recompiles), pure values in CONTENT (moving one animates). They are not
 * an array: each Light in Single mode is three named rows of the params block and a block
 * of its own in the fragment stage (`lightBlock`), so the count has no cap in the block
 * and a real one in the program: a straight chain of such blocks is what a compiler sinks
 * to the end of the function, and past about twenty of them a fragment's cost jumps (B260,
 * measured and derived at `LIGHT_GUARD_ABOVE` below, which puts each block under a test of
 * its own above eight). Many lights are a Light in Points mode, rows of a table walked from
 * a grid (T1589b, `scene-lights.wgsl.ts`).
 */

export interface SceneShadingOptions {
  /**
   * `"hair"` (T1889b) lights LINES only: it needs the direction a line runs. Asked of any
   * other draw it shades as lambert; the Render refuses that pairing by name before it
   * reaches here.
   */
  readonly model: "unlit" | "lambert" | "phong" | "pbr" | "hair";
  /**
   * T1889b, with `model: "hair"`: `attenuate` is how a line RECEIVES a directional light's
   * shadow map. True: by its depth behind the map's first surface, `exp(-absorption × depth)`
   * (one depth layer with exponential absorption), so a fiber just under the coat's surface
   * is nearly lit and one deep in it is dark. Absent or false: the hard compare every other
   * receiver makes.
   */
  readonly hair?: {
    readonly attenuate?: boolean;
    /**
     * T1889b slice 6: the lobes beyond the primary one. `"secondary"`: light that entered the
     * fiber, reflected off its far wall and left (TRT), coloured by the fiber and shifted
     * toward the tip; and the coat keeps its colour in shade. `"full"`: also light straight
     * THROUGH the fiber (TT), which is what a rim light does to a fringe. Absent: the primary
     * lobe and the diffuse term, the text the model had (§V309). A lobe that is not asked for
     * is not in the text.
     */
    readonly lobes?: "secondary" | "full";
  };
  /** Lights the shader is compiled for. 0 is legal: ambient floor only. */
  readonly lightCount: number;
  readonly maps?: { readonly albedo?: boolean; readonly roughness?: boolean };
  /**
   * T1618b: how the maps are read past their edge, an axis at a time (the material's Map
   * Extend). Absent, or Hold on both axes, emits the text a map was always read by, to the
   * byte: the coordinate clamped to 0..1. Otherwise the maps are read through `mapTexel`,
   * which folds each axis by the shared module `extend`.
   */
  readonly mapExtend?: { readonly u: "hold" | "repeat" | "mirror"; readonly v: "hold" | "repeat" | "mirror" };
  /** T478: a vec4f attribute multiplies the base colour per point (the mapped tint). */
  readonly pointColor?: boolean;
  /**
   * T1587b: the grid this draws is SEVERAL SHEETS (`grid:{cols}x{rows}x{sheets}`): a sheet's
   * rows follow the one before it in the buffer and no cell joins two. The vertex chunk then
   * reads the sheet off the vertex index. Absent (one sheet), the text is the one a grid
   * always had, to the byte — see `GRID_SHEET_WGSL`.
   */
  readonly sheets?: boolean;
  /**
   * T1618b: the grid's pointset carries a `uv` (vec2f) AND this draw reads a texture
   * coordinate (a map is bound, or the Material · WGSL names `.uv`): the vertex chunk binds
   * the attribute and hands it on in place of the grid coordinate, carried past a wrapped
   * seam by whole turns — see `GRID_UV_WGSL`. Absent, the text is the one a grid has
   * without it, to the byte: a pointset that carries a `uv` nobody reads costs nothing.
   */
  readonly gridUv?: boolean;
  /**
   * T481: the LIGHT INDICES that cast, in casting order. Slot s of this list owns
   * `shadow{s}Matrix` (a named mat4 member, V380) and the `shadowMap{s}` texture at
   * binding 5+s. Empty or absent emits byte-identical text (§V309).
   */
  readonly shadows?: ReadonlyArray<number>;
  /**
   * T1285: the PCF kernel radius in SHADOW-MAP TEXELS, parallel to `shadows` BY SLOT —
   * the same slot-indexed shape `shadowMatrices` already has at the call site. Slot s
   * takes (2r+1)² taps; a missing entry or 0 means one tap, i.e. the pre-T1285 text
   * byte for byte (§V309), which is what the light's Shadow Softness knob at 0 buys.
   */
  readonly shadowSoftness?: ReadonlyArray<number>;
  /**
   * T1438b: an extra receiver bias in WORLD UNITS, parallel to `shadows` by slot. A missing
   * entry or 0 emits the text without it, byte for byte (§V309).
   */
  readonly shadowBias?: ReadonlyArray<number>;
  /**
   * T1362b: the shadow SLOTS (indices into `shadows`) whose light is a POINT light. Such a
   * slot owns `shadow{s}Light` (xyz position, w range) and six `shadow{s}Face{f}` matrices
   * instead of `shadow{s}Matrix`, and its map is a 3×2 atlas of cube faces holding radial
   * distance ÷ range. Absent: every slot is directional, the text unchanged (§V309).
   */
  readonly pointShadows?: ReadonlyArray<number>;
  /**
   * T1915b: the shadow SLOTS whose light is a SPOT with one perspective map. Such a slot owns
   * `shadow{s}Light` (xyz position, w range) and `shadow{s}Matrix` (the spot's frustum), and
   * its map holds radial distance ÷ range, as a cube face does.
   */
  readonly spotShadows?: ReadonlyArray<number>;
  /**
   * T1915b: the light BLOCKS (indices as `shadows` holds them) that are a casting Spot. Such a
   * block owns `light{i}Aim` (xyz the unit axis, w the cosine of the cone's outer half-angle)
   * and `light{i}Cone` (x the cosine of the inner one) and its light is multiplied by the
   * share the cone leaves, the light table's own arithmetic for a row. Whichever map the
   * spot has: one, or a cube when its cone is wider than one map holds.
   */
  readonly spotLights?: ReadonlyArray<number>;
  /**
   * T482: an equirect ENVIRONMENT is wired on the render. Phong (and pbr-through-
   * phong) adds its reflection — sampled along R, scaled by (1−roughness), the
   * specular tint and (T632) a SCHLICK FRESNEL factor, per T428's preserved IBL-lite
   * plan. Lambert and unlit ignore it, STATED on the input rather than silently
   * (V349). Absent emits byte-identical text.
   */
  readonly environment?: boolean;
  /**
   * T1289 — how many taps the specular cone takes. A KNOB and not a constant, for
   * §T1285's reason: if a bright small light in an environment aliases at high roughness,
   * whoever finds it turns it up rather than editing a shader, and §T1293 gets a real
   * measurement to be gated on rather than an argument.
   */
  readonly environmentTaps?: number;
  /**
   * T1427b: read the environment through the prefiltered atlas (`environmentAtlas`, bound
   * right after `environmentMap`) instead of the tap cone and the five irradiance taps.
   * Absent or false: the text is unchanged (§V309).
   */
  readonly environmentPrefiltered?: boolean;
  /**
   * T624: an ambient-occlusion map is bound, indexed by SCREEN PIXEL, and multiplies
   * the ambient and environment terms. Not the direct lights: occlusion says how much
   * of the surroundings a point can see, and the key light arrives from one direction
   * whether or not the neighbourhood is enclosed. Absent emits byte-identical text.
   */
  readonly ambientOcclusion?: boolean;
  /**
   * T704: PROJECTORS, in reference order — each an additive LIGHT whose beam carries
   * its cookie (§V644: light contribution, never an albedo tint). Slot p owns the
   * `projector{p}…` uniform rows and its optional cookie/depth textures, numbered
   * after the AO map. Unlit materials ignore projectors exactly as they ignore
   * lights. Empty or absent emits byte-identical text (§V309).
   */
  readonly projectors?: ReadonlyArray<SceneProjectorOption>;
  /**
   * T1353b: the surface is an INDEXED MESH (a `mesh:` topology), not a grid. The vertex
   * stage reads `meshIndices[vertex_index]` and pulls that vertex's attributes; the
   * normal is the `normal` attribute, never a grid difference. Each flag says an
   * attribute is bound: `uv` feeds the maps, `surface` makes roughness/metallic (and
   * the pbr F0) PER VERTEX in place of the material's, `emissive` adds unlit radiance
   * after lighting. Absent emits the grid text byte for byte (§V309).
   */
  readonly mesh?: SceneMeshOption;
  /**
   * T1355b: a Material · WGSL's code runs per fragment BEFORE lighting — its
   * `surface(SurfaceIn, Params) -> SurfaceOut` replaces the albedo, roughness, metallic,
   * normal and emissive the lighting reads. Its `Params` fields ride this pass's uniform
   * block as `m_<name>` members (the point kernels' prefix rule, T900). Absent emits the
   * stock text byte for byte (§V309).
   */
  readonly custom?: SceneCustomSurface;
  /**
   * T1371b: the G-BUFFER variant — the same vertex stage and the same material (maps, mesh
   * rows, a WGSL material's surface code), but instead of lighting the fragment writes what
   * the screen-space passes read: the shaded world normal encoded as n·0.5+0.5 in rgb, and
   * roughness in a (floored at 0.04, so 0 means "no surface here"). Lights, shadows,
   * environment, AO and projectors are not bound.
   *
   * `"albedo"` writes the other half a deferred pass needs to LIGHT the surface: the shaded
   * base colour (after the material) in rgb, linear, and metallic in a. Where nothing drew,
   * the clear leaves zero — the Normal output's alpha is the coverage test.
   */
  readonly gbuffer?: "normal" | "albedo" | "shadow";
  /**
   * T1411b: the surface is drawn ADDITIVELY (src + dst colour, no depth write) — light
   * added over what the opaques drew. Its alpha is written as 0, so the one/one blend
   * keeps the destination's coverage: a glow over a surface does not make the pixel
   * "more opaque" than 1. Absent emits the stock text byte for byte (§V309).
   */
  readonly additive?: boolean;
  /**
   * T1581b: the surface is a MESH DRAWN ONCE PER INSTANCE (Geometry, Instances mode, Shape:
   * Mesh). Needs `mesh`. The vertex stage pulls the shape's vertex as an indexed mesh does
   * and places it by the instance's RECORD — `Object · Instance`, resolved once a frame by
   * `instanceResolveWgsl` — instead of by the `model` uniform. Everything after the vertex
   * stage is the surface's own: lighting, shadows received, the G-buffer writes, a Material ·
   * WGSL. Absent emits the non-instanced text byte for byte (§V309).
   */
  readonly instanced?: SceneInstancedOption;
  /**
   * T1589b, T1623b: this draw walks its Render's LIGHT TABLE (`scene-lights.wgsl.ts`): the
   * rows that reach every pixel, then the rows its pixel's cell of the grid holds and whose
   * range holds the fragment, the light block once for each. After the unrolled blocks,
   * through the same block text. A Render's every lit Surface draw has it, whatever the
   * Render lists (the table then holds its Lights in Single mode that do not cast and the
   * lights of its Lights in Points mode), and `lightCount` is then its CASTING Lights alone,
   * each block under B260's guard at every count. An unlit model and the G-buffer variants
   * take no light and ignore it. Absent emits the text with no table (§V309): a tile's
   * preview, and what the gates of B260 pin.
   *
   * A FLAG, and nothing else: the table's size, its layout, how many lights it holds and of
   * what kind are read from the table, so a draw that walks it has one text whatever it
   * holds (T1623b).
   */
  readonly lightGrid?: boolean;
  /**
   * T1889b: the draw is LINES (Geometry, Lines mode): every strip of the pointset's claim as
   * one instanced triangle strip, expanded in the vertex stage toward the pass's viewer
   * (`scene-lines.wgsl.ts`). Everything after the vertex stage is the surface's own, lit on
   * the tube normal a line hands it, one-sided. Not with `mesh` or `instanced`. Absent emits
   * the text without it, byte for byte (§V309).
   */
  readonly lines?: SceneLinesOption;
  /**
   * T1889b slice 4, with `lines`: how lines thinner than the pixel floor are covered.
   * `"equal"`: a depth prepass (`linesCoverageWgsl`) has written, sample by sample, where
   * each line is; this draw shades exactly those samples (its pass's depth test is EQUAL),
   * so its position is `@invariant`, as the prepass's is. `"fade"`: the lines are light
   * (Blend: Additive), and their colour carries the coverage. Absent: every line is solid
   * at its drawn width, and the text is the one it was (§V309).
   */
  readonly lineCoverage?: "equal" | "fade";
  /**
   * T1910b: the DEPTH variant, for a material that CUTS (`custom.coverage`): the same vertex
   * stage, the same `SurfaceIn` and the material's own `coverage()`, and instead of shading
   * the fragment writes the depth a sweep stores (a light's map, the Light Depth output, a
   * projector's occlusion, the occlusion prepass, the Depth output). `viewProjection` is
   * then the sweep's matrix. Lights, shadows, environment, AO and projectors are not bound;
   * `surface()` is not called. Only a material that cuts is ever swept through here: every
   * other keeps the position-only depth programs, which let the GPU reject hidden fragments
   * before any runs. Absent emits the text without it, byte for byte (§V309).
   */
  readonly depth?: SceneDepthWrite;
  /**
   * T1915b: this draw READS the Render's mirror plane (its material's Mirror, on a Render
   * with Mirror Plane on): the mirror picture's five levels are bound, and where the fragment
   * lies on the plane the mirrored picture stands in for the environment's specular term, by
   * the model's own Fresnel. Phong and PBR. Absent emits the text without it, byte for byte.
   */
  readonly mirror?: boolean;
  /**
   * T1915b: this draw is IN the mirror picture. The one thing it does differently is the
   * alpha it writes: the length of the mirrored ray from the plane to the fragment, coded
   * t / (1 + t) (`MIRROR_TRAVEL_WGSL`), which the reading draw picks its blur by.
   */
  readonly mirrorPass?: boolean;
  /**
   * T1928b: the SURFACE LOBES the material switched on (`docs/surface-lobes-design-2026-12-01.md`),
   * terms of the PBR model's light block: read with `model: "pbr"` on a Surface or mesh
   * instances, never on lines. `sheen`: a grazing layer over everything, its energy taken from
   * what is under it. `fibre`: the Hair model's highlight on the surface's tangent (`u`, `v`: a
   * grid's directions, or a mesh's uv's; `attribute`: a grid's `tangent` points), mixed with
   * GGX. `wrap`: the diffuse wrapped past the terminator. `transmission`: each light behind the
   * sheet lights its front, through that light's shadow. Wrap and transmission give a grid a
   * FRONT, the side the viewer sees (T301's two-sided rule is the light they replace). The
   * `lobeSheen`, `lobeFibre`, `lobeWrap` and `lobeTransmission` rows carry the values. Absent
   * emits the text without them, byte for byte.
   */
  readonly lobes?: SurfaceLobesOption;
  /**
   * T1940b: the Render's Shading is Physical (`PHYSICAL_DIFFUSE`). Absent: Loom's, the text
   * byte for byte.
   */
  readonly physical?: boolean;
  /**
   * T1983b: the draw is GLASS (Material · Glass): the vertex stage, the light blocks, their
   * shadows and the light table's walk are this generator's own, and the fragment is the glass
   * fragment (`glassFragmentWgsl`) with each light's GGX lobe added (`GLASS_LIGHT_WGSL`). Reads
   * `lightCount`, the shadow options, `lightGrid`, `sheets`, `mesh` and `instanced`; no
   * material, map, environment, occlusion or projector option. `environment`: the glass's
   * reflection reads the Render's environment (else its Background).
   */
  readonly glass?: GlassShaderOptions;
}

/**
 * T1940b — THE RENDER'S SHADING: where a direct light's Lambertian terms stand against its
 * specular lobes.
 *
 * Loom (the text every Render had): a white Lambert under a light of intensity E returns
 * E · N·L, with no 1/π, while GGX, the sheen and the fibre lobe carry the standard
 * normalisation. So under a direct light a microfacet highlight is 1/π of what Blender,
 * Unreal and glTF pair with the same diffuse.
 *
 * Physical: every term a direct light (a Light, a row of the light table, a projector) lights
 * the way a Lambertian surface is lit carries its 1/π: the diffuse of every model, Wrap (the
 * same integral as Lambert), Transmission (a Lambertian BTDF), the Hair model's scatter (Karis'
 * diffuse, which carries it in Unreal). The lobes that are already normalised (GGX, sheen,
 * fibre, the Hair model's three paths) are unchanged, and so are the ambient and the
 * environment, which were physical already (a white Lambert under a uniform radiance L returns
 * L). The Phong model's highlight is no microfacet lobe and has no normalisation to keep: it
 * takes the 1/π with its diffuse, so a Phong material keeps its balance, and lights × π
 * gives back its picture exactly.
 */
const PHYSICAL_DIFFUSE = " * 0.318309886";
const lambertian = (physical: boolean): string => (physical ? PHYSICAL_DIFFUSE : "");

/** T1928b: which lobes a draw lights, and where a fibre's tangent comes from. */
export interface SurfaceLobesOption {
  readonly sheen?: boolean;
  /** `none`: the draw has no tangent to give (the Render says so); the fields stay, and no fibre highlight is drawn. */
  readonly fibre?: "u" | "v" | "attribute" | "none";
  readonly wrap?: boolean;
  readonly transmission?: boolean;
}

/** T1928b: a grid's `tangent` points (Fibre Tangent: Attribute), beside a mesh's attribute slots. */
export const GRID_TANGENT_BINDING = 105;

/** T1915b: the levels of the mirror picture a reading draw binds, `mirrorMap0..`, from this binding. */
export const MIRROR_TEXTURE_BINDING = 160;
/** T1915b: what a draw in the mirror picture declares beside its params block. `params.eye` is the MIRRORED eye. */
const MIRROR_PLANE_FIELD = "  mirrorPlane: vec4f,      // T1915b: xyz = the plane's unit normal, w = minus its distance along it\n";
/**
 * T2003b: the Scatter model's rows (`scatterUniforms`): the pass's phase and density and its
 * point count, the draw's emission; and the light the draw's vertex stage hands a splat's fragments.
 */
const SCATTER_PASS_FIELDS = "  scatter: vec4f,           // T2003b: x = Anisotropy (g), y = Density\n  points: u32,              // T2003b: the points lit (the capacity)\n";
const SCATTER_DRAW_FIELDS = "  emission: vec4f,          // T2003b: rgb = Emission x Emission Strength\n";
/** T2003b: the Scatter pass's workgroup: one invocation a point. */
export const SCATTER_WORKGROUP = 64;
const SCATTER_VARYING = "  /* T2003b: the light scattered at the splat's centre, one value a splat. */\n  @location(5) @interpolate(flat) scatter: vec3f,\n";
const SCATTER_LIT_FROM_VARYING = "  /* T2003b: with Spherical, the way that light arrives from, on screen (right, up). */\n  @location(6) @interpolate(flat) litFrom: vec2f,\n";
/**
 * T940b: a Spherical splat's coverage at `r2d`, its distance from the centre over its radius:
 * (1 − r) ÷ Soft, and at Soft 0 the hard disc, 1 where r ≤ 1 and 0 outside. Found under T2015b:
 * Soft 0 took the square profile's "coverage 1", so the whole card was drawn, corners and all.
 * Above 0 the value is the one it was. Round Lit and Even share it, to the byte.
 */
const ROUND_COVER_WGSL = "select(select(0.0, 1.0, r2d <= 1.0), clamp((1.0 - r2d) / max(soft, 1e-4), 0.0, 1.0), soft > 0.0)";
/**
 * Where a Spherical splat covers nothing its card draws nothing. An opaque draw replaces what is
 * there, so without this it wrote its corners black (and their depth) over what was behind;
 * Additive and Transparent add nothing there either way. The depth sweep discards on its own.
 */
const ROUND_DISCARD_WGSL = "  /* Outside the round splat the card draws nothing (an opaque one would write its corners). */\n  if (cover <= 0.0) { discard; }\n";
const MIRROR_TRAVEL_WGSL = `/* T1915b: how far the mirrored ray runs from the plane to this place, coded t / (1 + t).
   The ray is the one toward the mirrored eye: it crosses the plane where the reflection is seen. */
fn mirrorTravel(world: vec3f) -> f32 {
  let height = max(dot(params.mirrorPlane.xyz, world) + params.mirrorPlane.w, 0.0);
  let down = max(-dot(params.mirrorPlane.xyz, normalize(params.eye.xyz - world)), 1e-4);
  let travel = height / down;
  return travel / (1.0 + travel);
}
`;
const MIRROR_READ_FIELDS = `  mirror: vec4f,           // T1915b: x = Reflection, y = Mirror Tolerance, zw = mirror texels per pixel of this target
  mirrorLens: vec4f,       // x = mirror pixels per radian (perspective), y = per world unit (orthographic), z = far plane
  mirrorPlane: vec4f,      // xyz = the plane's unit normal, w = minus its distance along it
`;
/** T1915b: the reading draw's bindings and its lookup. The pyramid read is the glass's own text under other names (§V349). */
function mirrorReadDeclarationsWgsl(): string {
  const bindings = Array.from({ length: GLASS_PYRAMID_LEVELS }, (_, level) => `@group(0) @binding(${MIRROR_TEXTURE_BINDING + level}) var mirrorMap${level}: texture_2d<f32>;\n`).join("");
  const pyramid = glassPyramidWgsl().replaceAll("samplePyramid", "mirrorPyramid").replaceAll("samplePyr", "mirrorLevel").replaceAll("pyr", "mirrorMap");
  return `${bindings}${pyramid}
/* T1915b: the mirror picture at this pixel. Its alpha is the mirrored ray's length t, coded
   t / (1 + t); a cone of half-angle spread at the plane is seen from the eye, a distance e
   away, under spread · t / (e + t), and the level read is the one that wide in mirror pixels. */
fn mirrorRead(pixel: vec2f, eyeDistance: f32, spread: f32) -> vec3f {
  let size = vec2f(textureDimensions(mirrorMap0, 0));
  let near = textureLoad(mirrorMap0, vec2i(clamp(pixel, vec2f(0.0), size - vec2f(1.0))), 0);
  let code = clamp(near.a, 0.0, 1.0);
  let share = code / max(code + eyeDistance * (1.0 - code), 1e-6);
  let travel = min(code / max(1.0 - code, 1e-6), params.mirrorLens.z);
  let radius = spread * (share * params.mirrorLens.x + travel * params.mirrorLens.y);
  if (radius <= 1.0) { return near.rgb; }
  return mirrorPyramid(pixel / size, log2(radius));
}
`;
}
const MIRROR_READ_WGSL = `  /* T1915b: on the mirror plane, and seen from its front, the mirrored picture is the reflection. */
  let mirrorHeight = dot(params.mirrorPlane.xyz, input.world) + params.mirrorPlane.w;
  let mirrorSide = dot(params.mirrorPlane.xyz, params.eye.xyz) + params.mirrorPlane.w;
  let mirrorWeight = (1.0 - smoothstep(1.0, 2.0, abs(mirrorHeight) / max(params.mirror.y, 1e-6))) * step(0.0, mirrorSide);
  let mirrorColor = mirrorRead(input.position.xy * params.mirror.zw, length(params.eye.xyz - input.world), roughness * roughness);
`;

/** T1910b: what the depth variant stores, in `DepthPassOptions`' own terms. */
export interface SceneDepthWrite {
  /** Linear view distance over the far plane: `depthRow`, `depthRange`. */
  readonly linearDepth?: boolean;
  /** Fragment z (z ÷ w): a projector's frustum is perspective. */
  readonly perspective?: boolean;
  /**
   * One face of a point light's cube: `viewProjection` arrives already squeezed into the
   * face's tile, `cubeFace` is the face's own matrix (a fragment outside its frustum belongs
   * to a neighbouring tile) and what is stored is radial distance ÷ range (`cubeLight`).
   */
  readonly cube?: boolean;
}

/**
 * T1581b: where an instanced mesh draw reads from. Every buffer is bound WHOLE as
 * `packed<group>` and read by offset (the point kernels' accessors), so the draw spends one
 * storage binding per producer whatever the shape carries (§V588).
 */
export interface SceneInstancedOption {
  /** How many buffers are bound, as `packed0..` from `INSTANCED_BINDING_BASE`. */
  readonly groups: number;
  /** The shape's vertex attributes. */
  readonly position: PackedRead;
  readonly normal: PackedRead;
  readonly uv?: PackedRead;
  readonly color?: PackedRead;
  readonly surface?: PackedRead;
  readonly emissive?: PackedRead;
  /** The instance records: which bound buffer, and where its regions start. */
  readonly record: InstanceRecordOffsets & { readonly group: number };
}

/** T1581b: the first binding of an instanced draw's whole-buffer bindings — clear of every other slot. */
export const INSTANCED_BINDING_BASE = 130;
/** T1581b: the variable prefix of those bindings; a pass binds `packed0`, `packed1`, …. */
export const INSTANCED_BINDING_PREFIX = "packed";

/** T1355b: the author's surface code, placed into the lit surface generator. */
export interface SceneCustomSurface {
  /** The source minus its `struct Params` (shared-module prelude included). */
  readonly code: string;
  /** The author's `struct Params` declaration, verbatim, or "" when none. */
  readonly paramsDeclaration: string;
  readonly fields: ReadonlyArray<{ readonly name: string; readonly wgsl: string }>;
  /**
   * T1581b: the fields of the author's `struct Instance` (declared in `code`), in declared
   * order. `SurfaceIn` then carries `instance: Instance`. On an instanced draw a field the
   * geometry bound (`instanced.record.fields`) is read from the instance's record at the
   * fragment's slot; every other field, and every field on any other draw, is its
   * `default` (zero when the author declared none) — so one material compiles everywhere.
   */
  readonly instance?: ReadonlyArray<{ readonly name: string; readonly wgsl: string; readonly default?: readonly number[] }>;
  /**
   * T1658b: the textures the author's code reads, by the names it gave them
   * (`// @texture lens`), in order. Each is declared `var <name>: texture_2d<f32>;` at a
   * binding of its own (`MATERIAL_TEXTURE_BINDING` on) in front of the author's code, and a
   * pass binds it under that name. Absent or empty, the text is the one a custom surface
   * had, to the byte.
   */
  readonly textures?: ReadonlyArray<string>;
  /**
   * T1910b: the code declares `fn coverage(s: SurfaceIn, p: Params) -> f32`: the material
   * CUTS. The generator calls it in front of `surface()` and discards the fragment where it
   * returns less than 0.5, in every variant (the lit draw, the layers, the matte, `depth`).
   * Absent, the text is the one a custom surface had, to the byte.
   */
  readonly coverage?: boolean;
}

/**
 * T1658b: where a Material · WGSL's own textures are bound, the first of them: clear of the
 * lit module's bindings (0 up, growing with lights and projectors), of a mesh's (100 to 104)
 * and of the frame block (120). `MATERIAL_TEXTURE_LIMIT` of them: a stage may sample sixteen
 * textures on a baseline device, and a lit draw also binds shadow maps, an environment,
 * occlusion and two a projector (`docs/material-texture-inputs-2026-10-06.md`, section 5).
 */
export const MATERIAL_TEXTURE_BINDING = 110;
export const MATERIAL_TEXTURE_LIMIT = 4;

/** T1581b: the accessor a bound `struct Instance` field is read through, by field name. */
export function instanceFieldAccessor(name: string): string {
  return `instanceField_${name}`;
}

/** A `struct Instance` field's default as a WGSL constructor of its own type. */
function instanceDefaultWgsl(type: string, values: readonly number[] | undefined): string {
  const components = type === "vec2f" ? 2 : type === "vec3f" ? 3 : type === "vec4f" || type === "vec4u" ? 4 : 1;
  const numbers = Array.from({ length: components }, (_, index) => values?.[index] ?? 0);
  const unsigned = (value: number): string => `${Math.max(0, Math.trunc(value))}u`;
  if (type === "u32") return unsigned(numbers[0] ?? 0);
  if (type === "vec4u") return `vec4u(${numbers.map(unsigned).join(", ")})`;
  if (type === "f32") return biasLiteral(numbers[0] ?? 0);
  return `${type}(${numbers.map(biasLiteral).join(", ")})`;
}

/** T1355b: the uniform member a Material · WGSL field is carried under. */
export function materialParamUniformKey(name: string): string {
  return `m_${name}`;
}

/** T1355b: the binding the shared frame block rides on a custom-material draw. */
export const CUSTOM_SURFACE_FRAME_BINDING = "frameU";

const customSurfacePrelude = (instanceMember: string, lineMembers = "", lobes?: SurfaceLobesOption): string => `struct SurfaceIn {
  world: vec3f,
  normal: vec3f,
  uv: vec2f,
  tint: vec4f,
  attr: vec4f,
  emissive: vec3f,
  eye: vec3f,
  albedo: vec4f,
  roughness: f32,
  metallic: f32,
  absTime: f32,
  // T1377b: world metres per pixel here (filter detail finer than it), and how fast the
  // normal turns per metre (convex edges and bevels high, flats zero) — both derivatives,
  // taken by the generator in uniform control flow so the author's code may branch freely.
  footprint: f32,
  curvature: f32,
  // T1588b/T1581b: the SHAPE'S OWN FRAME — the vertex and its unit normal before the object
  // transform (and, on a mesh instance, before the instance's), so detail painted by them
  // sticks to a part however it is moved. instanceId is the instance's slot, 0 on a surface.
  local: vec3f,
  localNormal: vec3f,
  instanceId: u32,
${lineMembers}${instanceMember}};

${lobes === undefined ? SURFACE_OUT_WGSL : surfaceOutWithLobesWgsl(lobes)}`;

const SURFACE_OUT_WGSL = `struct SurfaceOut {
  albedo: vec4f,
  roughness: f32,
  metallic: f32,
  normal: vec3f,
  emissive: vec3f,
};

fn surfaceDefaults(s: SurfaceIn) -> SurfaceOut {
  return SurfaceOut(s.albedo, s.roughness, s.metallic, s.normal, s.emissive);
}
`;

/**
 * T1928b, T1935b — `SurfaceOut` with the lobes the material switched on: a field each, and
 * `surfaceDefaults` filling them from the material's own rows, so a source that only flips a
 * switch draws the stock lobe and one that writes a field draws its own per pixel. A lobe that
 * is off has no field: writing it is a WGSL error on the author's line.
 *
 *  - sheen (rgb), sheenRoughness: the sheen's colour and roughness.
 *  - fibre (0..1, how much of the specular is the fibre highlight), fibreRoughness, tangent
 *    (the way the fibres run; `s.tangent` is the surface's own, by the Fibre Tangent).
 *  - wrap (0..1).
 *  - transmission (rgb): the colour light from behind the sheet comes through as. `albedo` is
 *    what reflects; their sum a channel at most 1 is a sheet that makes no light.
 *    `surfaceDefaults` splits the base as Material · PBR does: albedo × (1 − Transmission
 *    Amount), and the base × Transmission Color × Transmission Amount through.
 */
function surfaceOutWithLobesWgsl(lobes: SurfaceLobesOption): string {
  const sheen = lobes.sheen === true;
  const fibre = lobes.fibre !== undefined;
  const wrap = lobes.wrap === true;
  const transmission = lobes.transmission === true;
  return `struct SurfaceOut {
  albedo: vec4f,
  roughness: f32,
  metallic: f32,
  normal: vec3f,
  emissive: vec3f,
  // T1928b: the lobes this material switched on.
${sheen ? "  sheen: vec3f,\n  sheenRoughness: f32,\n" : ""}${fibre ? "  fibre: f32,\n  fibreRoughness: f32,\n  tangent: vec3f,\n" : ""}${wrap ? "  wrap: f32,\n" : ""}${transmission ? "  transmission: vec3f,\n" : ""}};

fn surfaceDefaults(s: SurfaceIn) -> SurfaceOut {
  var o: SurfaceOut;
  o.albedo = ${transmission ? "vec4f(s.albedo.rgb * (1.0 - params.lobeTransmission.w), s.albedo.a)" : "s.albedo"};
  o.roughness = s.roughness;
  o.metallic = s.metallic;
  o.normal = s.normal;
  o.emissive = s.emissive;
${sheen ? "  o.sheen = params.lobeSheen.rgb;\n  o.sheenRoughness = params.lobeSheen.w;\n" : ""}${fibre ? "  o.fibre = params.lobeFibre.x;\n  o.fibreRoughness = params.lobeFibre.y;\n  o.tangent = s.tangent;\n" : ""}${wrap ? "  o.wrap = params.lobeWrap.x;\n" : ""}${transmission ? "  o.transmission = s.albedo.rgb * params.lobeTransmission.rgb * params.lobeTransmission.w;\n" : ""}  return o;
}
`;
}

/** T1928b: the SceneParams rows of the lobes a draw has, in every variant of it (`surfaceDefaults` reads them). */
function lobeFieldsWgsl(lobes: SurfaceLobesOption): string {
  return `${lobes.sheen === true ? "  lobeSheen: vec4f,         // T1928b: rgb = sheen colour, w = sheen roughness\n" : ""}${
    lobes.fibre === undefined ? "" : "  lobeFibre: vec4f,         // T1928b: x = fibre weight, y = fibre roughness\n"
  }${lobes.wrap === true ? "  lobeWrap: vec4f,          // T1928b: x = wrap amount\n" : ""}${lobes.transmission === true ? "  lobeTransmission: vec4f,  // T1928b, T1935b: rgb = transmission colour, w = transmission amount\n" : ""}`;
}

/**
 * T1928b: what `SurfaceIn` gains with a fibre lobe: the line members' names, so one material
 * compiles on a line and a surface alike. On a surface `tangent` is the surface's own (its
 * Fibre Tangent) and along and across are zero.
 */
const SURFACE_FIBRE_MEMBERS = `  // T1928b: the way the surface's fibres run (its Fibre Tangent: a grid's rows or columns, a
  // mesh's uv, or the points' tangent), unit. On a line, the line's own (T1889b), and where
  // along and across it; zero on a surface.
  tangent: vec3f,
  along: f32,
  across: f32,
`;

/**
 * T1889b: what `SurfaceIn` gains for a source that READS A LINE (`SURFACE_LINE_REFERENCE`):
 * on a Geometry in Lines mode the direction the line runs, where along it and where across
 * it; zero on every other draw, so one material compiles everywhere. A source that names
 * none of the three has the struct, and so the program, it always had (§V309).
 */
const SURFACE_LINE_MEMBERS = `  // T1889b: on a LINE (Geometry, Lines mode): the direction it runs, unit, first point to
  // last (the mapped Tangent where the Geometry maps one); where along it, 0 at its first
  // point and 1 at its last; where across its width, -1 to 1. Zero on every other draw.
  // There instanceId is the line's row, and uv is (across as 0..1, along).
  tangent: vec3f,
  along: f32,
  across: f32,
`;
/** Does a Material · WGSL's source read a line? A read of a member has to spell it after a dot, as `.uv` is found (T1618b). */
export const SURFACE_LINE_REFERENCE = /\.\s*(?:tangent|along|across)\b/;

/** T1535b: everything a custom surface's text puts in front of the author's `struct Params`. */
const customSurfaceHead = (instanceMember: string, lineMembers = "", lobes?: SurfaceLobesOption): string =>
  `${SHARED_UNIFORMS_WGSL}\n@group(0) @binding(120) var<uniform> ${CUSTOM_SURFACE_FRAME_BINDING}: SharedFrame;\n\n${customSurfacePrelude(instanceMember, lineMembers, lobes)}\n`;
const CUSTOM_SURFACE_HEAD = customSurfaceHead("");
/**
 * T1581b: the head for a source that declares `struct Instance`. The struct itself stays
 * where the author wrote it, in their code below: a module-scope declaration is in scope
 * for the whole module, so `SurfaceIn` may name it from above.
 */
const CUSTOM_SURFACE_INSTANCE_MEMBER =
  "  // T1581b: the material's own `struct Instance`: one value per instance on a mesh-instance\n  // draw (bound by name to the points' attributes), its declared defaults on any other.\n  instance: Instance,\n";
const CUSTOM_SURFACE_HEAD_WITH_INSTANCE = customSurfaceHead(CUSTOM_SURFACE_INSTANCE_MEMBER);

/** T1353b: which per-vertex attributes an indexed surface binds. */
export interface SceneMeshOption {
  readonly uv: boolean;
  readonly surface: boolean;
  readonly emissive: boolean;
}

/** T1371b: the G-buffer's clear — "no surface" (all zero) behind everything, depth at the far plate. */
export const GBUFFER_CLEAR_WGSL = wgsl`@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.9999, 1.0);
}
@fragment
fn fs() -> @location(0) vec4f { return vec4f(0.0); }`;

/** T1353b: fixed binding slots for the mesh buffers — clear of every other numbered slot. */
export const MESH_BINDINGS = { indices: 100, normals: 101, uvs: 102, surface: 103, emissive: 104 } as const;

/** T704: what is STRUCTURAL about one referenced projector — its bindings. */
export interface SceneProjectorOption {
  /** A cookie texture is wired; unwired projects plain white (a focus light). */
  readonly cookie: boolean;
  /** A depth map is bound and compared — surfaces the projector cannot see get nothing. */
  readonly occlusion: boolean;
}

/**
 * T704 — the projector uniform rows, bindings and fragment term, shared verbatim by
 * both generators (§V349: the surface and the instances cannot drift apart).
 *
 * The read side is the T481 shadow read PLUS THE W-DIVIDE: a projector's matrix is a
 * perspective frustum, so `pc.xyz / pc.w` is the step the ortho shadow read never
 * needed, and the depth it compares is the fragment-z the perspective depth sweep
 * stores (`input.position.z`, already divided by the rasterizer). Falloff is
 * inverse-square about the THROW DISTANCE — brightness is nominal AT the look-at —
 * and it is a value switch (`Color.w`), not a shader variant, so toggling it animates.
 */
function projectorBlocks(
  projectors: ReadonlyArray<SceneProjectorOption>,
  baseBinding: number,
  /** T1940b: a projector lights a surface as a lamp does: Physical gives it its 1/π. */
  physical = false,
): { fields: string; bindings: string; term: string; bindingCount: number } {
  let binding = baseBinding;
  const fields = projectors
    .map(
      (_, p) => `  projector${p}Matrix: mat4x4f,
  projector${p}Pos: vec4f,    // xyz = lens position, w = brightness (nominal at look-at)
  projector${p}Color: vec4f,  // rgb = tint, w = falloff switch (0 off, 1 inverse-square)
  projector${p}Meta: vec4f,   // x = throw distance |lookAt - eye|; y, z = near, far; w = image width as 2·tan(half), keystone included
`,
    )
    .join("");
  const bindings = projectors
    .map((proj, p) => {
      const cookie = proj.cookie ? `@group(0) @binding(${binding++}) var projectorCookie${p}: texture_2d<f32>;\n` : "";
      const depth = proj.occlusion ? `@group(0) @binding(${binding++}) var projectorDepth${p}: texture_2d<f32>;\n` : "";
      return cookie + depth;
    })
    .join("");
  const term = projectors
    .map((proj, p) => {
      const cookieExpr = proj.cookie
        ? `textureLoad(projectorCookie${p}, vec2i(clamp(puv, vec2f(0.0), vec2f(1.0)) * (vec2f(textureDimensions(projectorCookie${p}, 0)) - vec2f(1.0))), 0).rgb`
        : "vec3f(1.0)";
      const occlusionBlock = proj.occlusion
        ? `      let ddims = vec2f(textureDimensions(projectorDepth${p}, 0));
      let stored = textureLoad(projectorDepth${p}, vec2i(puv * (ddims - vec2f(1.0))), 0).r;
      if (projectorOccluded(pndc.z, stored, params.projector${p}Meta, ddims.x, plambert)) { beam = 0.0; }
`
        : "";
      return `  {
    let pc = params.projector${p}Matrix * vec4f(input.world, 1.0);
    /* Behind the lens (w <= 0) is outside the beam — the divide would mirror it in. */
    if (pc.w > 1e-4) {
      let pndc = pc.xyz / pc.w;
      let puv = vec2f(pndc.x * 0.5 + 0.5, 0.5 - pndc.y * 0.5);
      if (puv.x >= 0.0 && puv.x <= 1.0 && puv.y >= 0.0 && puv.y <= 1.0 && pndc.z >= 0.0 && pndc.z <= 1.0) {
        let poffset = params.projector${p}Pos.xyz - input.world;
        let pdist = max(length(poffset), 1e-4);
        /* Two-sided, like every light here (T301's rule). */
        let plambert = abs(dot(normal, poffset / pdist));
        var beam = 1.0;
${occlusionBlock}        let nominal = max(params.projector${p}Meta.x, 1e-4);
        let pfalloff = select(1.0, (nominal * nominal) / (pdist * pdist), params.projector${p}Color.w > 0.5);
        let cookie = ${cookieExpr};
        lit += albedo.rgb * cookie * params.projector${p}Color.rgb * params.projector${p}Pos.w * pfalloff * plambert * beam${lambertian(physical)};
      }
    }
  }
`;
    })
    .join("");
  // VNB11: compare DEPTHS, not fragment-z. Perspective fragment-z crowds toward 1 with distance
  // (near is 2% of the throw), so a fixed bias in it was a sliver of a texel by the lens and
  // metres at the end of a stage throw: a deck's top no longer shadowed its own front face.
  // Linearised, the bias is the depth map's texel footprint at this depth, scaled by the slope,
  // plus a hair for float precision. ONE function for every projector (§V1029: per-projector text
  // stays a call). m = (throw, near, far, image width as 2·tan(half)).
  const occluded = projectors.some((proj) => proj.occlusion)
    ? `fn projectorOccluded(z: f32, stored: f32, m: vec4f, texels: f32, lambert: f32) -> bool {
  let here = m.y * m.z / (m.z - z * (m.z - m.y));
  let there = m.y * m.z / (m.z - min(stored, 1.0) * (m.z - m.y));
  let texel = here * m.w / max(texels, 1.0);
  let slope = sqrt(max(1.0 - lambert * lambert, 0.0)) / max(lambert, 0.1);
  return here - (texel * (1.5 + 2.0 * slope) + here * 0.0005) > there;
}
`
    : "";
  return { fields, bindings: bindings + occluded, term, bindingCount: binding - baseBinding };
}

/**
 * T632 — the SCHLICK FRESNEL factor on the environment reflection, shared verbatim by
 * both generators so the surface and the instances cannot drift apart.
 *
 * The gap it closes (named by E33-Obol's author): an IBL-lite reflection along R with
 * NO view-dependent term reflects the same amount head-on as at a grazing angle, and a
 * dark surface that reflects its surroundings equally in every direction is a METAL.
 * What separates oil from chrome is that a dielectric reflects ~4% head-on and rises to
 * 1.0 at grazing incidence — so the environment shows only at the silhouette and the
 * body of the object stays dark.
 *
 * F0 is a SCALAR, mix(0.04, 1.0, metallic), and the reflection's COLOUR stays
 * `params.specular.rgb`, which the compiler already sets to mix(white, baseColor,
 * metallic) for a PBR material. The product is the textbook mix(vec3(0.04), albedo,
 * metallic) at both ends of `metallic` — a dielectric's 4% white base, a metal's own
 * albedo — while a Phong material keeps its authored specular tint as the tint of the
 * reflection. Two consequences worth stating: at metallic = 1 the factor is exactly 1
 * at every angle, so METALS ARE BYTE-IDENTICAL to what shipped before this; and for
 * everything else the factor is ≤ 1, so the environment term can only DECREASE and its
 * grazing value is exactly the value the whole surface used to carry.
 *
 * `abs(dot(N, V))` rather than `max(…, 0)`: a surface has no wrong side here (T301's
 * two-sided rule, kept by the lambert and the highlight above), and clamping a back
 * face to zero would flare it to a full-strength reflection instead of a grazing one.
 * The outer `max(…, 0.0)` only guards pow() against a negative base from float slop.
 *
 * Roughness keeps its LINEAR (1 − roughness) scale, deliberately, and it multiplies
 * this factor rather than being folded into it. That factor is the crude stand-in for
 * a prefiltered environment we do not have; leaving it outside means it still caps the
 * grazing reflection at the value that material reflected before, so no rough surface
 * can develop an edge glow it did not already have, and a rough METAL keeps its
 * dimming instead of snapping back to a mirror.
 */
/**
 * T1284 — THE SPECULAR LOBE, GGX/Smith, shared verbatim by both generators (§V349).
 *
 * What this replaces, and why "replaces" is the honest word: `materialPbr` collapsed to
 * Blinn-Phong. Every `pbr` material was mapped to `phong` with its shininess PINNED AT 96
 * and `metallic` used only to tint the specular colour toward the base colour
 * (`scene.ts:1682/1888`, `compile.ts:1770`), and the node description said so rather than
 * pretending. Roughness reached the highlight only through `gloss = specular.w * (1 −
 * roughness)`, which moves a Phong exponent and is not a microfacet distribution: it has
 * no Fresnel per light, no shadowing-masking, and its energy is whatever the exponent
 * happens to integrate to.
 *
 * The three terms, each the standard one and each chosen for a reason a reader can check:
 *
 *  - D, Trowbridge-Reitz (GGX). `alpha = roughness²` is the Disney/UE4 remap, so the
 *    parameter stays perceptually even rather than crowding every visible change into the
 *    bottom of its range.
 *  - V, Smith height-correlated, returning G/(4·NoL·NoV) as ONE factor. Heitz's form,
 *    and the fused version is not a micro-optimisation: the separable one divides by
 *    NoL·NoV and then the reflectance multiplies by them, which is a 0/0 at grazing that
 *    shows up as a bright rim on a silhouette — exactly where §V571 already fights.
 *  - F, Schlick, on `VoH` (the half-vector), not on `NoV`. Per-light Fresnel is a
 *    different quantity from the environment's: `FRESNEL_WGSL` below answers "how much
 *    does this surface reflect the world at this viewing angle" and this answers "how
 *    much does this facet reflect THIS light". Both are Schlick; they are not the same
 *    number and sharing one would be wrong.
 *
 * ⚑ ENERGY: the diffuse half is scaled by (1 − F)(1 − metallic) in the pbr branch, which
 * is what finally makes `metallic` mean something per light rather than only tinting. A
 * metal has no diffuse lobe at all, and this is the line that says so. The lambert and
 * phong models keep their unscaled diffuse EXACTLY — they are not PBR and pretending they
 * are would change every non-pbr scene in the catalogue for no stated reason.
 *
 * ⚑ TWO-SIDED (T301, kept): every dot with the normal is `abs`, so a back face shades as
 * a front face rather than going black. `max(…, 1e-4)` guards the divisions, never the
 * sidedness.
 */
/**
 * T1292 — EXPORTED, and the export is the point. A third copy of this lobe in
 * `scene-preview.wgsl.ts` is §V960's defect waiting to happen (one rule spelled in six
 * places is exactly what T1284's §V288 twin came from), so the material PREVIEW tile
 * generates its highlight from this same string. The parameterisation already existed
 * for the surface/instances split — the preview is the third caller, not a third copy.
 *
 * What a caller owes it: `normal`, `viewDir`, `toLight`, `radiance` and a mutable `lit`
 * in scope, and a uniform block with `specular: vec4f` (rgb = F0 tint) and
 * `material: vec4f` (x = metallic). `PreviewParams` carries both under the same names as
 * `SceneParams`, which is why this drops in verbatim.
 *
 * T1928b: `weight`, when given, multiplies the lobe (a light on the far side of a sheet, the
 * share a fibre lobe takes); absent, the text is the one every caller had.
 *
 * T1983b: `f0`, when given, is the reflectance at normal incidence in place of the metallic
 * mix (glass: its IOR's, the one its environment reflection takes); absent, the text is the
 * one every caller had.
 */
export const ggxSpecularWgsl = (roughnessExpr: string, weight?: string, f0?: string): string => `    let halfway = normalize(toLight + viewDir);
    let NoV = max(abs(dot(normal, viewDir)), 1.0e-4);
    let NoL = max(abs(dot(normal, toLight)), 1.0e-4);
    let NoH = abs(dot(normal, halfway));
    let VoH = abs(dot(viewDir, halfway));
    let alpha = max(${roughnessExpr} * ${roughnessExpr}, 1.0e-3);
    let alpha2 = alpha * alpha;
    let denom = (NoH * NoH * (alpha2 - 1.0)) + 1.0;
    let distribution = alpha2 / (3.14159265 * denom * denom);
    let lambdaV = NoL * sqrt((NoV * NoV * (1.0 - alpha2)) + alpha2);
    let lambdaL = NoV * sqrt((NoL * NoL * (1.0 - alpha2)) + alpha2);
    let visibility = 0.5 / max(lambdaV + lambdaL, 1.0e-5);
    let specF0 = ${f0 ?? "mix(vec3f(0.04), params.specular.rgb, params.material.x)"};
    let fresnel = specF0 + ((vec3f(1.0) - specF0) * pow(1.0 - VoH, 5.0));
    lit += radiance${weight === undefined ? "" : ` * ${weight}`} * distribution * visibility * fresnel * NoL;
`;

/**
 * T1983b — GLASS UNDER A LIGHT: the GGX lobe of the light block, on glass. Its roughness is
 * the glass's own (the one its frost reads), its F0 the glass's IOR's (`f0`, which the glass
 * fragment's environment reflection takes too), so a light and the environment are reflected
 * by one surface. It ADDS to what the glass shows: the transmitted picture and the reflected
 * environment, mixed by the Fresnel of the view, are the light from everywhere but the scene's
 * lights, and a light is not in either (it is drawn nowhere). The light block it stands in
 * gives it a light on the viewer's side of the surface only: from behind, a light reaches the
 * eye through the glass, which screen-space transmission cannot draw (a stated limit).
 */
const GLASS_LIGHT_WGSL = ggxSpecularWgsl("params.glassA.y", undefined, "vec3f(f0)");

/**
 * T1889b — THE HAIR MODEL (docs/strands-hair-design-2026-12-01.md, D11, D14, D15): how a
 * line is lit as a fiber. `src/points/lines.ts` holds the same arithmetic (`hairLight`), and
 * the tests compare pixels with it.
 *
 * A fiber's highlight does not sit where a surface's does. Light leaves a cylinder in a
 * CONE about its axis, so the highlight is a band across a lock of hair, and it travels
 * along the lock as the lock or the light turns. The primary lobe (light reflected off the
 * fiber's surface) is a Gaussian in `sin θ_light + sin θ_view`, the two angles measured from
 * the plane across the fiber, shifted toward the root by the cuticle's tilt (Shift) and as
 * wide as roughness squared; around the fiber it falls as the cosine of half the angle
 * between light and view; and it carries a dielectric's Fresnel term (index 1.55), which is
 * small head-on and rises to 1 at grazing. This is the R lobe of Marschner's model in the
 * form Karis gave it; the secondary and transmission lobes are a later slice and add to it.
 *
 * The body of the coat is a diffuse term: mostly the BODY-FORM lambert (`lambert`, wrapped,
 * on the normal the Geometry's Shade Normal supplies, so a coat turns from a light as the
 * body under it does) and a third Kajiya's (a fiber across the light is bright, a fiber
 * along it dark).
 *
 * House convention, as the other models have it: the diffuse term carries no 1 ÷ π. Under a
 * Render whose Shading is Physical it does (T1940b, `PHYSICAL_DIFFUSE`), as Karis' does.
 */
const HAIR_PARAM_FIELDS = `  hairRoot: vec4f,          // T1889b: rgb = root colour (multiplies), a = root extent
  hairTip: vec4f,           // rgb = tip colour (multiplies), a = tip from
  hairLobe: vec4f,          // x reserved, y = shift (radians), z = specular, w = scatter
  hairVary: vec4f,          // x = colour variation, y = roughness variation, z = shift variation, w = wrap
  hairShade: vec4f,         // x = self shadow, y = root shade, z = shade extent, w = shadow absorption (per world unit)
`;
/** Per fragment, before any light: the fiber's own numbers, its colour along itself, and its root shade. */
const HAIR_SETUP_WGSL = `  let hairT = normalize(input.lineFlow);
  let hairAlong = clamp(input.lineCoord.y, 0.0, 1.0);
  /* Three numbers of the line's own, the same on every frame: its colour, its roughness, its shift. */
  let hairA = lineHash(input.lineId);
  let hairB = lineHash(input.lineId + 7919u);
  let hairC = lineHash(input.lineId + 104729u);
  let hairAlbedo = albedo.rgb
    * mix(params.hairRoot.rgb, vec3f(1.0), smoothstep(0.0, max(params.hairRoot.a, 1e-4), hairAlong))
    * mix(vec3f(1.0), params.hairTip.rgb, smoothstep(min(params.hairTip.a, 0.9999), 1.0, hairAlong))
    * (1.0 + params.hairVary.x * (hairA - 0.5));
  let hairRough = clamp(roughness * (1.0 + params.hairVary.y * (hairB - 0.5)), 0.04, 1.0);
  /* A line thinner than its pixel is seen whole in it, every way its surface turns: its
     highlight is as much wider as the line is thinner, up to twice, and no brighter in sum
     (the lobe is a Gaussian of unit area). A tip does not sparkle. */
  let hairWidth = hairRough * hairRough * (2.0 - clamp(input.lineCoord.z, 0.0, 1.0));
  let hairShift = params.hairLobe.y * (1.0 + params.hairVary.z * (hairC - 0.5));
  let hairRootShade = mix(1.0, mix(params.hairShade.y, 1.0, smoothstep(0.0, max(params.hairShade.z, 1e-4), hairAlong)), params.hairShade.x);
`;
/** T1889b slice 6: the row the lobes beyond the primary add: x = secondary, y = backlit, z = shade colour, w reserved. */
const HAIR_LOBES_FIELD = `  hairMore: vec4f,          // T1889b: x = secondary, y = backlit, z = shade colour
`;
/**
 * T1889b slice 6 — THE LOBES BEYOND THE PRIMARY, per light, after it. Karis' fits to
 * Marschner's three paths (docs/strands-hair-design-2026-12-01.md, section 5; the constants
 * are that talk's), with this model's sign of Shift.
 *
 *  SECONDARY (TRT): light that entered the fiber, reflected off its far wall and left. It
 *    took the fiber's colour on the way (`albedo ^ (0.8 ÷ cos θd)`), it is twice as wide as
 *    the primary and shifted the OTHER way, toward the last point, by four times the tilt,
 *    and it is tight round the fiber about the light's own side (`exp(17 cos φ − 16.78)`).
 *    It is the coloured glint beside the white one.
 *  TRANSMISSION (TT, `full`): light straight THROUGH the fiber, strongest when the light is
 *    behind it (`exp(−3.65 cos φ − 3.98)`), narrow (half the primary's width), tinted a
 *    little. It is what a rim light does to a fringe: the fibers at the outline glow. It is
 *    held to where the BODY is not in the way, by the body-form normal: a fiber whose root
 *    faces away from the light has the body between it and the light, and takes none.
 *  SHADE COLOUR: among many light fibers, light arrives in shade by passing through
 *    neighbours, and comes out their colour. The stand-in (Karis'): the diffuse term is
 *    multiplied by `(albedo ÷ its luminance) ^ (1 − lit)`, lit the share of the light that
 *    reached the fiber (its shadow, and the Geometry's Occlusion). In full light it is 1; in
 *    shade a pink goes deep pink and not grey.
 *
 * `casts`: this light has a shadow slot, and `shadow` is in scope.
 */
function hairLobesWgsl(lobes: "secondary" | "full", casts: boolean): string {
  return `    let hairCosD = cos(0.5 * abs(asin(clamp(hairSinV, -1.0, 1.0)) - asin(clamp(hairSinL, -1.0, 1.0))));
    let hairFlux = hairSinL + hairSinV;
    {
      let x = hairFlux + 4.0 * hairShift;
      let m = exp(-0.5 * x * x / (4.0 * hairWidth * hairWidth)) / (2.50662827 * 2.0 * hairWidth);
      let f = 0.0465 + 0.9535 * pow(1.0 - 0.5 * hairCosD, 5.0);
      hairGlint += m * exp(17.0 * hairCosPhi - 16.78) * (1.0 - f) * (1.0 - f) * f * pow(max(hairAlbedo, vec3f(1e-4)), vec3f(0.8 / max(hairCosD, 1e-3))) * params.hairMore.x;
    }
${
    lobes === "full"
      ? `    {
      let x = hairFlux + hairShift;
      let m = exp(-0.5 * x * x / (0.25 * hairWidth * hairWidth)) / (2.50662827 * 0.5 * hairWidth);
      let a = 1.0 / (1.19 / max(hairCosD, 1e-3) + 0.36 * hairCosD);
      let h = hairCosHalfPhi * (1.0 + a * (0.6 - 0.8 * hairCosPhi));
      let f = 0.0465 + 0.9535 * pow(1.0 - hairCosD * sqrt(clamp(1.0 - h * h, 0.0, 1.0)), 5.0);
      let through = smoothstep(-0.7, 0.1, dot(normal, toLight));
      hairGlint += m * exp(-3.65 * hairCosPhi - 3.98) * (1.0 - f) * (1.0 - f) * pow(max(hairAlbedo, vec3f(1e-4)), vec3f(0.5 * sqrt(clamp(1.0 - h * h * a * a, 0.0, 1.0)) / max(hairCosD, 1e-3))) * (params.hairMore.y * through);
    }
`
      : ""
  }    let hairLit = clamp(${casts ? "shadow * " : ""}lineLight, 0.0, 1.0);
    let hairLuma = max(dot(hairAlbedo, vec3f(0.2126, 0.7152, 0.0722)), 1e-4);
    hairShadeTint = pow(max(hairAlbedo / hairLuma, vec3f(1e-4)), vec3f((1.0 - hairLit) * params.hairMore.z));
`;
}
/** Per light, in the one light block: `toLight`, `viewDir`, `lambert` (the wrapped body-form term) and `radiance` are in scope. */
const hairLightWgsl = (lobes: "secondary" | "full" | undefined, casts: boolean, physical: boolean): string =>
  lobes === undefined
    ? hairLightAloneWgsl(physical)
    : `${HAIR_LIGHT_HEAD_WGSL}    var hairGlint = vec3f(hairPrimary);
    var hairShadeTint = vec3f(1.0);
${hairLobesWgsl(lobes, casts)}    lit += radiance * hairRootShade * (hairGlint + hairAlbedo * hairShadeTint * (params.hairLobe.w * mix(lambert, hairKajiya, 0.33)${lambertian(physical)}));
`;
/**
 * T1889b's primary lobe, ONE emitter for its two users (§V349): the Hair model on a line
 * (`hair`, the line's flow, its Shift and width, its Specular) and T1928b's fibre lobe on a
 * surface (`fibre`, the surface's tangent, no shift, its own width, strength 1). `prefix`
 * names every local, so the two never meet in one block. `toLight` and `viewDir` in scope.
 */
const fibrePrimaryWgsl = (prefix: string, tangent: string, shift: string, width: string, strength: string): string => `    let ${prefix}SinL = dot(${tangent}, toLight);
    let ${prefix}SinV = dot(${tangent}, viewDir);
    let ${prefix}X = ${prefix}SinL + ${prefix}SinV - 2.0 * ${shift};
    let ${prefix}M = exp(-0.5 * ${prefix}X * ${prefix}X / (${width} * ${width})) / (2.50662827 * ${width});
    let ${prefix}Lp = toLight - ${prefix}SinL * ${tangent};
    let ${prefix}Vp = viewDir - ${prefix}SinV * ${tangent};
    let ${prefix}CosPhi = dot(${prefix}Lp, ${prefix}Vp) / sqrt(dot(${prefix}Lp, ${prefix}Lp) * dot(${prefix}Vp, ${prefix}Vp) + 1e-4);
    let ${prefix}CosHalfPhi = sqrt(clamp(0.5 + 0.5 * ${prefix}CosPhi, 0.0, 1.0));
    let ${prefix}Fresnel = 0.0465 + 0.9535 * pow(1.0 - sqrt(clamp(0.5 + 0.5 * dot(viewDir, toLight), 0.0, 1.0)), 5.0);
    let ${prefix}Primary = ${prefix}M * 0.25 * ${prefix}CosHalfPhi * ${prefix}Fresnel * (2.0 * ${strength});
`;
const HAIR_LIGHT_HEAD_WGSL = `${fibrePrimaryWgsl("hair", "hairT", "hairShift", "hairWidth", "params.hairLobe.z")}    let hairKajiya = 1.0 - abs(hairSinL);
`;
/** The primary lobe and the diffuse term alone: the text the model had before it had other lobes. T1940b: the scatter takes Physical's 1/π. */
const hairLightAloneWgsl = (physical: boolean): string => `${HAIR_LIGHT_HEAD_WGSL}    lit += radiance * hairRootShade * (vec3f(hairPrimary) + hairAlbedo * (params.hairLobe.w * mix(lambert, hairKajiya, 0.33)${lambertian(physical)}));
`;

/** The models that carry a specular response, and so an environment (T1284 added pbr). */
const lit = (model: SceneShadingOptions["model"]): boolean => model === "phong" || model === "pbr" || model === "hair";

const FRESNEL_WGSL = `  let envF0 = mix(0.04, 1.0, params.material.x);
  let envFresnel = envF0 + (1.0 - envF0) * pow(max(1.0 - abs(dot(normal, viewDir)), 0.0), 5.0);
`;

/**
 * T636 — the DIFFUSE half of the environment, shared verbatim by both generators.
 *
 * The gap the Fresnel work exposed: the IBL-lite had only the SPECULAR half, so when
 * T632 correctly removed the head-on reflection from a dielectric there was nothing
 * physical left to fill its shadows, and `environmentIntensity` had to stand in by
 * hand — E33 needed a 7× re-exposure that was a tuning constant doing a missing
 * term's job.
 *
 * The term is an irradiance lookup along N — five taps averaged over a wide cone,
 * because the equirect has no prefiltered mips to sample and five texel fetches are
 * the IBL-lite answer, an approximation stated as one — times the surface's DIFFUSE
 * reflectance (`albedo`, never the specular tint), times `(1 − F) · (1 − metallic)`:
 * energy the surface did not reflect specularly is what is available to the diffuse
 * half, and a metal has none. That factor is also what finally makes `metallic` mean
 * something for the diffuse term rather than only the specular one.
 *
 * Two properties, both deliberate and both gated:
 *  - AT GRAZING THE TERM IS ZERO. (1 − F) → 0 exactly where the specular ceiling
 *    (§V571) is doing its work, so the silhouette carries only what it carried
 *    before — this term can add no edge glow, ever.
 *  - A METAL GAINS NOTHING, at any angle: (1 − metallic) is a hard zero at
 *    metallic = 1, so every metal stays byte-identical to what shipped.
 *
 * It DOES brighten dielectric bodies facing the environment — that is its entire
 * job, it is what the hand-tuned intensity was standing in for, and it is why the
 * blast radius was measured by hashing every example's pass WGSL rather than
 * asserted (exactly the scenes that wire an environment change, nothing else).
 *
 * The sampling normal faces the viewer (`sign(dot(N, V))`) — the two-sided rule
 * (T301) applied to irradiance: a back face is lit by the hemisphere it shows the
 * camera, not by the one behind it. Roughness is deliberately absent: Lambertian
 * irradiance does not sharpen with polish, and tying it in would re-dim rough
 * dielectrics that this term exists to fill.
 */
const IRRADIANCE_WGSL = `  let envN = normal * select(-1.0, 1.0, dot(normal, viewDir) >= 0.0);
  let envUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(envN.y) > 0.9);
  let envTx = normalize(cross(envUp, envN));
  let envTy = cross(envN, envTx);
  let irradiance = (sampleEnvironment(envN)
    + sampleEnvironment(normalize(envN + envTx))
    + sampleEnvironment(normalize(envN - envTx))
    + sampleEnvironment(normalize(envN + envTy))
    + sampleEnvironment(normalize(envN - envTy))) / 5.0;
`;

/**
 * T1437b — a POINT light's distance falloff, shared verbatim by the surface, instances and
 * preview light blocks (§V349). It reads the `lightMeta` the block already holds:
 *
 *  - z selects the law: 0 is the shipped 1/(1 + d²), 1 is the physical 1/d² with d held at
 *    1 cm or more (a surface through the lamp must not divide by zero);
 *  - w is the range: 0 is unlimited, else the law is multiplied by the window
 *    (1 − (d/range)⁴)², clamped, which is 1 at the lamp, ~0.88 at half the range and exactly
 *    0 at it — a light that ends, rather than one that is cut.
 *
 * With z = w = 0 (every light saved before this row) the value is the pre-T1437b expression
 * to the bit: the soft arm is that expression, and the window branch is not taken.
 */
export const POINT_FALLOFF_WGSL = `      attenuation = select(1.0 / (1.0 + distance * distance), 1.0 / max(distance * distance, 1e-4), lightMeta.z > 0.5);
      if (lightMeta.w > 0.0) {
        let reach = distance / lightMeta.w;
        let reachWindow = clamp(1.0 - reach * reach * reach * reach, 0.0, 1.0);
        attenuation = attenuation * reachWindow * reachWindow;
      }
`;

/**
 * B260 — ABOVE THIS MANY LIGHTS, each light's block does its work under a test that the
 * light is on (`lightGuardWgsl`). At and below it the lit text is what it always was.
 *
 * The cause it answers. The lit sum is one chain of `lit +=` through every light's block.
 * Apple's Metal compiler runs with fast math: it takes every light's terms out of their
 * blocks, sums them at the END of the fragment function, and so moves each light's lobe
 * below every light's kind and range branch. What a fragment holds live at once then grows
 * with the light count, and past the GPU's registers its cost jumps: on a PBR floor 0.39 ms
 * at 20 lights and 1.51 ms at 24, 18.7 ms at 64 where the guarded text takes 1.3. A branch
 * on the light's own intensity ends the chain at every light.
 *
 * Why 8 and not the 20 where that floor's cliff is: a Material · WGSL moves it to between 16
 * and 20, a casting point light too, and both together are a timer step apart at 16. A file
 * mesh with surface rows, several casting lights, a projector and an environment in one
 * shader were not measured. The guard costs nothing that could be resolved at 8, 12 or 16
 * lights, so the margin goes to the side that cannot hurt.
 *
 * The count is LIGHTS. A projector adds into the same sum, but its addition has always sat
 * under two tests of the fragment's own place (in front of the lens, inside the frustum), so
 * `lit` is a merge after every projector and the chain ends there: 8 lights with 24
 * projectors cost what 24 projectors cost one by one, guarded or not. The gate
 * (`scene-light-guard.test.ts`) counts a projector written without its tests as a light.
 *
 * A stopgap with a named end, and T1623b's third slice took the first part of it: a
 * Render's lit Surface draw walks the light table now, its Lights that do not cast are rows,
 * and the blocks left in it (the casting Lights') are each guarded at EVERY count, whatever
 * this number is. What the threshold still decides is the texts with NO table: the instances
 * generator's (primitive instances, points and beams unroll a block for every Light in
 * Single mode until slice 7), a tile's preview (two stock lights) and the shadow matte. It
 * goes with the last of those blocks. Measured and derived in
 * `docs/light-cost-investigation-2026-10-06.md`.
 */
export const LIGHT_GUARD_ABOVE = 8;

/**
 * B260 — the two lines round a light block's work, after its three uniform reads and
 * before its closing brace; both empty at or below `LIGHT_GUARD_ABOVE` in a text with no
 * light table (beside the table's walk every block has them: `buildSceneSurfaceModule`).
 *
 * The test is `lightMeta.y != 0.0`: the Light's Intensity. A light of intensity 0 adds
 * `0 × lobe` without it, which is zero wherever the lobe is finite, so the sum is the same
 * sum. Where the lobe is NaN or infinite (a halfway vector of zero length, a light exactly
 * at the fragment) the unguarded block adds NaN for a light that is switched off and the
 * guarded one adds nothing. A light that is on runs the same code either way, NaN included,
 * and a NaN intensity is "not zero", so it still shows.
 */
export const lightGuardWgsl = (lightCount: number): { readonly open: string; readonly close: string } => (lightCount > LIGHT_GUARD_ABOVE ? LIGHT_GUARD : { open: "", close: "" });
const LIGHT_GUARD = { open: "    if (lightMeta.y != 0.0) {\n", close: "    }\n" } as const;

/**
 * T1437b — the `light{i}Meta` row every lit draw writes, in ONE place (the render's two
 * generators and the light preview wrote it three times): x = 1 for a point light, y = the
 * intensity, z = the falloff law (1 inverse square), w = the range (0 unlimited).
 */
export function lightMetaUniform(light: {
  readonly type: "directional" | "point";
  readonly intensity: number;
  readonly falloff?: "soft" | "inverseSquare";
  readonly range?: number;
}): number[] {
  return [light.type === "point" ? 1 : 0, light.intensity, light.falloff === "inverseSquare" ? 1 : 0, Math.max(0, light.range ?? 0)];
}

/** The equirect fetch, shared by the reflection and the five irradiance taps (T636). */
const ENV_SAMPLE_WGSL = `fn sampleEnvironment(direction: vec3f) -> vec3f {
  let uv = vec2f(
    atan2(direction.x, -direction.z) / 6.2831853 + 0.5,
    acos(clamp(direction.y, -1.0, 1.0)) / 3.14159265,
  );
  let dims = vec2f(textureDimensions(environmentMap, 0));
  return textureLoad(environmentMap, vec2i(clamp(uv, vec2f(0.0), vec2f(1.0)) * (dims - vec2f(1.0))), 0).rgb;
}
`;

/**
 * T1289 — THE SPECULAR CONE: roughness BLURS the reflection instead of DIMMING it.
 *
 * What shipped before this read the environment ONCE, sharply, and multiplied by
 * `(1 − roughness)`. So a brushed surface and a mirror sampled the SAME TEXEL and differed
 * only in brightness: rough metal read DARK rather than SOFT, which is the largest single
 * gap between what this renderer shipped and what "PBR" means to somebody looking at it.
 *
 * ⚑ WHY TAPS AND NOT A PREFILTERED PYRAMID. The pyramid was the plan (§T1289 named the
 * glass chain as the reuse, and the pass shapes really are the same) until the SIZING was
 * checked: `compile.ts` sizes every scratch target as `baseSize × scale`, where `baseSize`
 * is the NODE'S OUTPUT RESOLUTION and not any input's. Glass gets away with it because its
 * source IS the render target; an environment is an arbitrary TOP with its own size, so a
 * decimating kernel that assumes "target is half of source" is simply wrong at the first
 * level, and the blur radius would track the render resolution rather than the map. Doing
 * it properly means teaching the compiler to size a scratch from an INPUT (§T1293, filed
 * and gated on this landing's measurements). These taps need no scratch at all, cost ALU
 * per covered pixel instead of extra passes, and answer the claim the row actually makes.
 *
 * THE PATTERN IS A GOLDEN-ANGLE SPIRAL, deterministic by construction (§V44/§V45): tap i
 * sits at angle `i · 2.39996` and radius `spread · sqrt((i + 0.5) / taps)`, which fills a
 * disc evenly rather than clumping at its centre the way equal radial steps do. No hash,
 * no clock, no per-frame jitter — the same pixel is the same colour on every device and
 * every replay, and a stationary rough surface does not boil.
 *
 * `spread` is GGX's own `alpha` (roughness²), so the cone widens the way the lobe does
 * rather than the way the slider does, and the two halves of this material agree about
 * what roughness means.
 *
 * ⚑ AT ROUGHNESS 0 THE FUNCTION RETURNS THE SINGLE SHARP SAMPLE, by an early return
 * rather than by the arithmetic collapsing. A mirror must be BYTE-IDENTICAL to what it was
 * before this row, and `(N copies of v summed) / N` is not reliably `v` in float — the
 * branch is what makes "a polished surface is unchanged" a fact instead of a hope.
 */
const ENV_CONE_WGSL = (taps: number): string => `fn sampleEnvironmentCone(direction: vec3f, spread: f32) -> vec3f {
  if (spread <= 0.0) {
    return sampleEnvironment(direction);
  }
  let coneUp = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(direction.y) > 0.9);
  let coneTx = normalize(cross(coneUp, direction));
  let coneTy = cross(direction, coneTx);
  var total = vec3f(0.0);
  for (var i = 0; i < ${String(taps)}; i = i + 1) {
    let t = (f32(i) + 0.5) / ${String(taps)}.0;
    let angle = f32(i) * 2.3999632;
    let radius = spread * sqrt(t);
    let offset = (coneTx * (cos(angle) * radius)) + (coneTy * (sin(angle) * radius));
    total = total + sampleEnvironment(normalize(direction + offset));
  }
  return total / ${String(taps)}.0;
}
`;

/**
 * ═══════════════════════════════════════════════════════════════════════════════════
 * T1427b — THE PREFILTERED ENVIRONMENT (the Render's Env Filter = Prefiltered).
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * The taps above read a SHARP map: 8 (or up to 32) taps across a roughness cone, and five
 * for the diffuse irradiance. A small bright source in the map — a lamp in an HDRI — falls
 * between taps for one pixel and on one for the next, so a rough surface BANDS and a matte
 * one STREAKS as it moves. More taps only move the threshold.
 *
 * So the environment is filtered ONCE per frame, before the lit draws, into roughness
 * levels, and the lit draw reads one bilinear texel per level:
 *
 *  1. BASE: a box average of the source over each base texel's own footprint, measured at
 *     runtime with textureDimensions — so this assumes NOTHING about the source's size
 *     (§T1293's objection to a decimating pyramid over an arbitrary input: a kernel that
 *     assumes "target is half of source" is simply wrong at the first level). A lamp a
 *     tenth of a base texel wide still lands in it, averaged, never missed.
 *  2. LEVELS: each level blurs the PREVIOUS one by a cone of the incremental spread
 *     √(sₖ² − sₖ₋₁²), 64 golden-spiral taps, bilinear. The tap spacing stays under the
 *     previous level's own blur, so no level aliases what the one before it already
 *     smoothed. The spreads are GGX's alpha (roughness²), the unit the taps already use.
 *  3. ATLAS: the four levels and a cosine-weighted IRRADIANCE tile (64 taps over the
 *     hemisphere of the widest level, Malley's method) packed into one 3 × 2 atlas, so a
 *     lit draw binds ONE more texture, not five (§T1406b's budget).
 *
 * Every map here is an equirect in direction space and is read by DIRECTION: its texel
 * count follows the output's aspect (scratch targets scale with the node's output), which
 * changes texel density but not what a texel means. Longitude wraps, latitude clamps.
 *
 * The lookup blends the two levels whose spreads bracket the surface's; below the first
 * it blends from the sharp source, and at roughness 0 it IS the sharp source, by the same
 * early return the cone takes — a mirror is byte-identical under either filter.
 */
export const ENV_PREFILTER_SPREADS = [0.04, 0.12, 0.35, 1.0] as const;
/** T1427b: the short side, in texels, of the base, of each level, and of the atlas. */
export const ENV_PREFILTER_SIDES = { base: 256, levels: [128, 64, 32, 32], atlas: 256 } as const;

const FULLSCREEN_VS = `@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
`;

/**
 * Direction ↔ equirect uv, the exact inverse pair of `sampleEnvironment`'s mapping. At the
 * poles atan2(0, −0) is undefined in WGSL (NaN on Metal): a floor's irradiance normal is
 * exactly +Y, so the longitude is pinned to 0 there rather than trusted.
 */
const ENV_UV_WGSL = `fn envUv(direction: vec3f) -> vec2f {
  let around = select(atan2(direction.x, -direction.z), 0.0, abs(direction.x) + abs(direction.z) < 1e-12);
  return vec2f(around / 6.2831853 + 0.5, acos(clamp(direction.y, -1.0, 1.0)) / 3.14159265);
}
fn envBilinear(tex: texture_2d<f32>, origin: vec2i, size: vec2i, uv: vec2f) -> vec3f {
  let coord = vec2f(fract(uv.x), clamp(uv.y, 0.0, 1.0)) * vec2f(size) - vec2f(0.5);
  let base = floor(coord);
  let f = coord - base;
  let x0 = ((i32(base.x) % size.x) + size.x) % size.x;
  let x1 = (x0 + 1) % size.x;
  let y0 = clamp(i32(base.y), 0, size.y - 1);
  let y1 = clamp(i32(base.y) + 1, 0, size.y - 1);
  let c00 = textureLoad(tex, origin + vec2i(x0, y0), 0).rgb;
  let c10 = textureLoad(tex, origin + vec2i(x1, y0), 0).rgb;
  let c01 = textureLoad(tex, origin + vec2i(x0, y1), 0).rgb;
  let c11 = textureLoad(tex, origin + vec2i(x1, y1), 0).rgb;
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}
`;
const ENV_DIRECTION_WGSL = `fn envDirection(uv: vec2f) -> vec3f {
  let theta = uv.y * 3.14159265;
  let phi = (uv.x - 0.5) * 6.2831853;
  return vec3f(sin(theta) * sin(phi), cos(theta), -sin(theta) * cos(phi));
}
fn envBasis(direction: vec3f) -> mat3x3f {
  let up = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(direction.y) > 0.9);
  let tx = normalize(cross(up, direction));
  return mat3x3f(tx, cross(direction, tx), direction);
}
`;
const PREFILTER_PARAMS = `struct PrefilterParams {
  dims: vec4f,   // xy = this pass's target size in texels
};
@group(0) @binding(0) var<uniform> params: PrefilterParams;
`;

/** T1427b step 1: the source box-averaged over each target texel's footprint (≤ 16 × 16 loads, strided beyond). */
export const ENV_PREFILTER_BASE_WGSL = wgsl`${PREFILTER_PARAMS}@group(0) @binding(1) var sourceTex: texture_2d<f32>;
${FULLSCREEN_VS}@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let source = vec2i(textureDimensions(sourceTex, 0));
  let cell = floor(position.xy);
  let lo = vec2i(floor(cell / params.dims.xy * vec2f(source)));
  let hi = max(lo, vec2i(ceil((cell + vec2f(1.0)) / params.dims.xy * vec2f(source))) - vec2i(1));
  let span = hi - lo + vec2i(1);
  let count = min(span, vec2i(16));
  let stride = vec2f(span) / vec2f(count);
  var sum = vec3f(0.0);
  for (var j = 0; j < count.y; j = j + 1) {
    for (var i = 0; i < count.x; i = i + 1) {
      let at = clamp(lo + vec2i(vec2f(f32(i), f32(j)) * stride), vec2i(0), source - vec2i(1));
      sum = sum + textureLoad(sourceTex, at, 0).rgb;
    }
  }
  return vec4f(sum / f32(count.x * count.y), 1.0);
}`;

/** T1427b step 2: one level — the previous level blurred by a cone of `radius` (tangent units). */
export const envPrefilterLevelWgsl = generatedOnce("envPrefilterLevelWgsl", buildEnvPrefilterLevelWgsl);
function buildEnvPrefilterLevelWgsl(radius: number): EmittedWgsl {
  return wgsl`${PREFILTER_PARAMS}@group(0) @binding(1) var sourceTex: texture_2d<f32>;
${ENV_UV_WGSL}${ENV_DIRECTION_WGSL}${FULLSCREEN_VS}@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let direction = envDirection((floor(position.xy) + vec2f(0.5)) / params.dims.xy);
  let basis = envBasis(direction);
  let size = vec2i(textureDimensions(sourceTex, 0));
  var total = vec3f(0.0);
  for (var i = 0; i < 64; i = i + 1) {
    let t = (f32(i) + 0.5) / 64.0;
    let angle = f32(i) * 2.3999632;
    let offset = (basis[0] * cos(angle) + basis[1] * sin(angle)) * (${radius.toFixed(6)} * sqrt(t));
    total = total + envBilinear(sourceTex, vec2i(0), size, envUv(normalize(direction + offset)));
  }
  return vec4f(total / 64.0, 1.0);
}`;
}

/** T1427b step 3: the levels copied into atlas tiles 0–3, the irradiance into tile 4. */
export const ENV_PREFILTER_PACK_WGSL = wgsl`${PREFILTER_PARAMS}@group(0) @binding(1) var level0: texture_2d<f32>;
@group(0) @binding(2) var level1: texture_2d<f32>;
@group(0) @binding(3) var level2: texture_2d<f32>;
@group(0) @binding(4) var level3: texture_2d<f32>;
${ENV_UV_WGSL}${ENV_DIRECTION_WGSL}${FULLSCREEN_VS}@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let p = vec2i(floor(position.xy));
  let tileSize = vec2i(params.dims.xy) / vec2i(3, 2);
  let tile = p / tileSize;
  if (tile.x > 2 || tile.y > 1) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let uv = (vec2f(p - tile * tileSize) + vec2f(0.5)) / vec2f(tileSize);
  switch (tile.y * 3 + tile.x) {
    case 0: { return vec4f(envBilinear(level0, vec2i(0), vec2i(textureDimensions(level0, 0)), uv), 1.0); }
    case 1: { return vec4f(envBilinear(level1, vec2i(0), vec2i(textureDimensions(level1, 0)), uv), 1.0); }
    case 2: { return vec4f(envBilinear(level2, vec2i(0), vec2i(textureDimensions(level2, 0)), uv), 1.0); }
    case 3: { return vec4f(envBilinear(level3, vec2i(0), vec2i(textureDimensions(level3, 0)), uv), 1.0); }
    case 4: {
      /* Cosine-weighted over the hemisphere: an even disc lifted onto it (Malley). */
      let basis = envBasis(envDirection(uv));
      let size = vec2i(textureDimensions(level3, 0));
      var total = vec3f(0.0);
      for (var i = 0; i < 64; i = i + 1) {
        let t = (f32(i) + 0.5) / 64.0;
        let angle = f32(i) * 2.3999632;
        let r = sqrt(t);
        let d = basis[0] * (cos(angle) * r) + basis[1] * (sin(angle) * r) + basis[2] * sqrt(max(0.0, 1.0 - t));
        total = total + envBilinear(level3, vec2i(0), size, envUv(normalize(d)));
      }
      return vec4f(total / 64.0, 1.0);
    }
    default: { return vec4f(0.0, 0.0, 0.0, 1.0); }
  }
}`;

/** T1427b: the lit draw's lookup into the atlas — declared only under Env Filter = Prefiltered. */
function envPrefilteredLookupWgsl(binding: number): string {
  const s = ENV_PREFILTER_SPREADS;
  const f = (value: number): string => value.toFixed(4);
  const between = s
    .slice(1)
    .map(
      (upper, index) =>
        `  if (spread < ${f(upper)}) { return mix(envAtlasTile(${index}u, direction), envAtlasTile(${index + 1}u, direction), (spread - ${f(s[index]!)}) / ${f(upper - s[index]!)}); }\n`,
    )
    .join("");
  return `@group(0) @binding(${binding}) var environmentAtlas: texture_2d<f32>;
${ENV_UV_WGSL}fn envAtlasTile(tile: u32, direction: vec3f) -> vec3f {
  let size = vec2i(textureDimensions(environmentAtlas, 0)) / vec2i(3, 2);
  let origin = vec2i(i32(tile % 3u), i32(tile / 3u)) * size;
  return envBilinear(environmentAtlas, origin, size, envUv(direction));
}
fn sampleEnvironmentPrefiltered(direction: vec3f, spread: f32) -> vec3f {
  if (spread <= 0.0) {
    return sampleEnvironment(direction);
  }
  if (spread < ${f(s[0])}) { return mix(sampleEnvironment(direction), envAtlasTile(0u, direction), spread / ${f(s[0])}); }
${between}  return envAtlasTile(${s.length - 1}u, direction);
}
fn sampleIrradiance(direction: vec3f) -> vec3f {
  return envAtlasTile(4u, direction);
}
`;
}

/** T1427b: the diffuse half read from the irradiance tile — the same viewer-facing normal. */
const IRRADIANCE_PREFILTERED_WGSL = `  let envN = normal * select(-1.0, 1.0, dot(normal, viewDir) >= 0.0);
  let irradiance = sampleIrradiance(envN);
`;

/**
 * T659 — the BACKDROP, which until now could only ever be a flat colour.
 *
 * The gap the owner found by looking: `sampleEnvironment` appears in exactly two places
 * — the reflection vector and the five irradiance taps — and NO pass ever renders it.
 * So a wired environment was taking as LIGHT ONLY, and the visible sky behind a scene
 * was the backdrop colour, always. "Is the sky band taking, or are we using a skybox?"
 * had the answer "neither": it was taking, and it was never drawn.
 *
 * `environment: false` returns the T444 backdrop VERBATIM, which is why every scene that
 * does not opt in is byte-identical (§V461's other end, measured by hashing pass WGSL
 * across the catalogue rather than asserted).
 *
 * With it on, the same equirect fetch the reflection uses is read along a camera ray
 * through each pixel — one function, so the sky and its own reflection cannot drift
 * apart (§V349). The ray is built from a basis handed in as uniforms, `right` and `up`
 * PRE-SCALED by the frustum's half-extents, so the fragment shader does one add and one
 * normalize and the trigonometry lives on the CPU where the camera already is.
 *
 * Clip depth stays 0.999, but the render pass disables depth writes: valid distant
 * geometry can project beyond 0.999 and must still draw over this background.
 *
 * ORTHOGRAPHIC cameras get a CONSTANT direction, and that is correct rather than
 * degenerate: parallel rays see one point of an environment at infinity. Stated because
 * a flat sky under an ortho camera otherwise reads as a bug (§V403).
 */
export const backdropWgsl = generatedOnce("backdropWgsl", buildBackdropWgsl);
function buildBackdropWgsl(options: { readonly environment?: boolean } = {}): EmittedWgsl {
  if (options.environment !== true) {
    return wgsl`struct Backdrop { color: vec4f };
@group(0) @binding(0) var<uniform> backdrop: Backdrop;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.999, 1.0);
}
@fragment
fn fs() -> @location(0) vec4f { return backdrop.color; }`;
  }
  return wgsl`struct Backdrop {
  color: vec4f,       // rgb unused when the environment draws; a = the backdrop's alpha
  right: vec4f,       // camera right × tan(fovY/2) × aspect (zero under an ortho camera)
  up: vec4f,          // camera up × tan(fovY/2)             (zero under an ortho camera)
  forward: vec4f,     // unit view direction; w = environment intensity
};
@group(0) @binding(0) var<uniform> backdrop: Backdrop;
@group(0) @binding(1) var environmentMap: texture_2d<f32>;
${ENV_SAMPLE_WGSL}
struct BackdropOut {
  @builtin(position) position: vec4f,
  @location(0) ndc: vec2f,
};
@vertex
fn vs(@builtin(vertex_index) v: u32) -> BackdropOut {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  var out: BackdropOut;
  out.position = vec4f(corners[v], 0.999, 1.0);
  out.ndc = corners[v];
  return out;
}
@fragment
fn fs(input: BackdropOut) -> @location(0) vec4f {
  let direction = normalize(
    backdrop.forward.xyz + input.ndc.x * backdrop.right.xyz + input.ndc.y * backdrop.up.xyz,
  );
  return vec4f(sampleEnvironment(direction) * backdrop.forward.w, backdrop.color.a);
}`;
}

/**
 * T725 — the surface MESH chunk (grid connectivity, central-difference normals, uv,
 * tint), extracted verbatim so the lit generator and the glass generator share one
 * source (§V349). The lit template's emitted text is byte-identical to before the
 * extraction — the golden scene hashes are the proof.
 */
/**
 * T1588b — the two inter-stage members a Material · WGSL reads the SHAPE'S OWN FRAME by:
 * the vertex and its normal before any transform. Carried only when a custom surface is
 * placed, at the same locations in the grid and the mesh chunk.
 */
const LOCAL_VARYINGS = `  @location(6) local: vec3f,
  @location(7) localNormal: vec3f,
`;

/**
 * T1587b — A GRID OF SEVERAL SHEETS, as the two grid chunks (the lit one below and the depth
 * one, `shadowSurfaceWgsl`) read it. Ten tubes swept from ten strips are ONE pointset and
 * ONE draw of `sheets × cells × 6` vertices: a vertex's cell says which sheet it is in, and
 * since no cell joins two sheets there is no join to draw, degenerate or otherwise.
 *
 * ⚑ A BRANCH IN THE ONE EMITTER, AND ONLY FOR A CLAIM OF MORE THAN ONE SHEET. With `sheets`
 * false each chunk emits the text it always did, to the byte. That is on purpose: two
 * shader programs can round one expression differently (a fused multiply-add is the
 * compiler's choice), so the way to keep every grid that shipped on its picture is to keep
 * its program. `grid-sheets.test.ts` pins the one-sheet programs by their text.
 *
 * The sheet is a module-scope private, set once at the top of the vertex stage, so
 * `gridPosition` keeps its two arguments and every call of it (the vertex, its four
 * neighbours for the normal) stays the line it was.
 */
const GRID_SHEET_WGSL = {
  /** Declared before `gridPosition`. */
  declaration: `/* T1587b: the sheet this vertex is in. A sheet's rows follow the one before it in the
   buffer, and no cell joins two sheets. */
var<private> gridSheet: u32;

`,
  /** A row's first slot: the sheets before this one hold `rows` rows each. */
  row: (row: string): string => `(gridSheet * rows + ${row})`,
  /** In the vertex stage, after `cellsU` and `quad`: which sheet, and which cell of it. */
  cell: (cellsV: string): string => `  /* T1587b: a sheet is cellsU × cellsV cells, and the draw is every sheet's. */
  let sheetCells = cellsU * ${cellsV};
  gridSheet = quad / sheetCells;
  let cell = quad % sheetCells;
`,
} as const;

/**
 * T1618b — A GRID THAT CARRIES ITS OWN TEXTURE COORDINATE. A pointset with a vec2f `uv`
 * (a Sweep publishes one: round its profile, and along its path by length or by count) is
 * read by the material in place of the grid coordinate. It is a variant, emitted only for a
 * draw that reads a coordinate from a pointset that has one.
 *
 * ⚑ THE SEAM. On a wrapped axis the corner past the last point IS the first point, and its
 * coordinate is back where the axis began: read plainly, the seam cell would run the whole
 * map backwards. So past the seam the coordinate is CARRIED ON BY WHOLE TURNS: the first
 * point's, plus the whole number of turns the axis makes on its way to the last, up for a
 * coordinate that rises and down for one that falls. Once round a tube from 0 arrives at 1;
 * three tiles round arrive at 3; a mirrored coordinate that falls from 1 arrives at 0.
 * It takes the producer's coordinate to make a whole number of turns round a wrapped axis,
 * which a Sweep's always does (Metres on a closed path rounds its tiles to a whole number).
 *
 * `row` is the lit chunk's own row rule, so on a grid of several sheets a vertex reads its
 * own sheet's coordinate and each sheet's seam is carried by its own turns.
 */
const GRID_UV_WGSL = (rowOf: (row: string) => string): string => `/* T1618b: the pointset's own texture coordinate. */
fn gridUvAt(column: u32, row: u32) -> vec2f {
  let cols = u32(params.grid.x);
  let rows = u32(params.grid.y);
  return gridUvs[${rowOf("row")} * cols + column];
}

/* Past a wrapped seam: the first point's coordinate, carried on by the whole turns the axis
   makes on its way to the last point, in the direction it goes. */
fn gridUvPastSeam(first: f32, last: f32) -> f32 {
  let turns = last - first;
  return first + sign(turns) * ceil(abs(turns));
}

fn gridUvOf(gx: u32, gy: u32) -> vec2f {
  let cols = u32(params.grid.x);
  let rows = u32(params.grid.y);
  let wrapU = params.grid.z > 0.5;
  let wrapV = params.grid.w > 0.5;
  let column = select(gx, gx % cols, wrapU);
  let row = select(gy, gy % rows, wrapV);
  var coordinate = gridUvAt(column, row);
  if (wrapU && gx == cols) {
    coordinate.x = gridUvPastSeam(coordinate.x, gridUvAt(cols - 1u, row).x);
  }
  if (wrapV && gy == rows) {
    coordinate.y = gridUvPastSeam(coordinate.y, gridUvAt(column, rows - 1u).y);
  }
  return coordinate;
}

`;

/**
 * T1928b — A GRID'S TANGENT, for a fibre lobe: the direction along its rows (`u`: the same
 * central difference `du` its normal is made of), down its columns (`v`: `dv`), or its points'
 * `tangent` (`attribute`), each through the object transform. Handed on at location 9, which
 * nothing else in the grid chunk uses; absent, the chunk is the text it was.
 */
const gridTangentWgsl = (fibre: "u" | "v" | "attribute", rowOf: (row: string) => string): string =>
  `  /* T1928b: the way the surface's fibres run. */
  out.tangent = (params.model * vec4f(${fibre === "u" ? "du" : fibre === "v" ? "dv" : `gridTangents[${rowOf("select(gy, gy % rows, wrapV)")} * cols + select(gx, gx % cols, wrapU)]`}, 0.0)).xyz;
`;

/**
 * T1961b — THE SHADOW TERMINATOR: a shadow is looked up on the surface the normals describe,
 * not on the flat triangle under it.
 *
 * A coarse mesh with smooth normals is SHADED as the round thing its normals say it is, but
 * the shadow map is asked about the flat triangle, which lies inside that round thing by up
 * to its sagitta. Near the shading terminator the flat triangles' depths and the smooth
 * normal's slope bias disagree triangle by triangle, and a soft (PCF) shadow draws the
 * triangles as stepped bands across the shaded side (measured on a 512-triangle sphere under
 * a Softness 3 spot: up to 45% of a pixel's light, in bands that follow the triangles).
 *
 * The fix is Hanika's ("Hacking the shadow terminator", Ray Tracing Gems II, 2021; Blender
 * Cycles' Shadow Terminator Geometry Offset is the same patch): the shadow is read at the
 * fragment moved onto its triangle's smooth patch. Corner i has a tangent plane, its unit
 * normal n_i through its place p_i; the patch point over x is Σ b_i · (x projected onto plane
 * i), b the fragment's barycentric weights (Phong tessellation's patch). Its offset from x is
 *
 *     v − M x,   M = Σ b_i n_i n_iᵀ,   v = Σ b_i (n_i · p_i) n_i,
 *
 * and M and v are LINEAR in the weights, so each vertex hands on its own corner's n nᵀ and
 * (n · p) n and the rasterizer's perspective-correct interpolation sums them exactly: nine
 * floats a vertex, and no vertex reads another corner.
 *
 * What moves is the offset's height along the shading normal, and only TOWARD THE LIGHT:
 * on the side of the normal a light is on, the patch's height above the triangle when it
 * bulges that way, else nothing. So
 *  - a FLAT face (every corner carrying the face's normal) has height zero and reads its
 *    shadow where it always did;
 *  - a concave region (the patch lies below the triangle as the light sees it: a notch, a
 *    crease, the inside of a bowl) is never moved, so nothing is lifted out of a shadow it is
 *    in (Hanika's clamp does this per corner);
 *  - a light on the other side of the surface (a two-sided grid lit from behind, the
 *    transmission lobe's light through a sheet) reads the patch's bulge toward it, which on a
 *    convex region is none.
 * The move is the patch's height: at most about twice the mesh's sagitta, and zero where
 * the mesh is flat. Only an occluder thinner than that, lying closer than that to a convex
 * receiver, can be stepped past.
 *
 * Only a draw that reads a shadow carries the rows (`terminator`); every other text is unchanged.
 */
const TERMINATOR_VARYINGS = `  @location(10) terminatorSquare: vec3f,
  @location(11) terminatorCross: vec3f,
  @location(12) terminatorPlane: vec3f,
`;
/** T1961b: a vertex's own tangent plane as the three rows the fragment's patch sums: n nᵀ (diagonal, off-diagonal) and (n · p) n. */
const terminatorOutWgsl = (normal: string, world: string): string => `  /* T1961b: this corner's tangent plane, as the rows the fragment's smooth patch is summed from. */
  let terminatorUnit = ${normal} / max(length(${normal}), 1e-30);
  out.terminatorSquare = terminatorUnit * terminatorUnit;
  out.terminatorCross = vec3f(terminatorUnit.x * terminatorUnit.y, terminatorUnit.x * terminatorUnit.z, terminatorUnit.y * terminatorUnit.z);
  out.terminatorPlane = terminatorUnit * dot(terminatorUnit, ${world});
`;
/** T1961b: in the fragment, once, before its lights: the shading normal and the patch's height above the triangle along it. */
const TERMINATOR_PATCH_WGSL = `  /* T1961b: how far the triangle's smooth patch stands off it here, along the shading normal. */
  let terminatorAxis = input.normal / max(length(input.normal), 1e-30);
  let terminatorReach = input.terminatorPlane - vec3f(
    dot(vec3f(input.terminatorSquare.x, input.terminatorCross.x, input.terminatorCross.y), input.world),
    dot(vec3f(input.terminatorCross.x, input.terminatorSquare.y, input.terminatorCross.z), input.world),
    dot(vec3f(input.terminatorCross.y, input.terminatorCross.z, input.terminatorSquare.z), input.world),
  );
  let terminatorHeight = dot(terminatorReach, terminatorAxis);
`;
/** T1961b: where a light's shadow is read: moved by the patch's height, if that is toward the light. */
const SHADOW_PLACE_WGSL =
  "    let shadowPlace = input.world + terminatorAxis * select(min(terminatorHeight, 0.0), max(terminatorHeight, 0.0), dot(terminatorAxis, toLight) >= 0.0);\n";

function surfaceMeshWgsl(pointColor: boolean, carriesLocal = false, sheets = false, gridUv = false, fibre?: "u" | "v" | "attribute", terminator = false): EmittedWgsl {
  /* One sheet: the cell IS the quad, and a row's first slot is `row × cols`. */
  const cell = sheets ? "cell" : "quad";
  const rowOf = (row: string): string => (sheets ? GRID_SHEET_WGSL.row(row) : row);
  /* §B255 in the grid's own coordinate; T1618b where the pointset brings one that is read. */
  const coordinate = gridUv
    ? `  /* T1618b: the pointset's own uv, carried past a wrapped seam by whole turns. */
  out.uv = gridUvOf(gx, gy);`
    : `  /* The grid coordinate IS the uv — free, and what material maps sample by. B255: an axis
     runs over its CELLS. A wrapped axis has as many cells as points (the last is the seam
     cell), so the coordinate is 1 at the seam vertex and a texture goes once round. It was
     the points less one on every axis, which on a wrapped one ran to cols ÷ (cols − 1):
     the seam cell read past the map's edge and showed its last texel all the way across. */
  out.uv = vec2f(
    f32(gx) / max(select(params.grid.x - 1.0, params.grid.x, wrapU), 1.0),
    f32(gy) / max(select(params.grid.y - 1.0, params.grid.y, wrapV), 1.0),
  );`;
  return wgsl`struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
  @location(2) uv: vec2f,
  @location(3) tint: vec4f,
${carriesLocal ? LOCAL_VARYINGS : ""}${fibre === undefined ? "" : "  @location(9) tangent: vec3f,\n"}${terminator ? TERMINATOR_VARYINGS : ""}};

fn cellCorner(v: u32) -> vec2u {
  var corners = array<vec2u, 6>(
    vec2u(0u, 0u), vec2u(1u, 0u), vec2u(0u, 1u),
    vec2u(0u, 1u), vec2u(1u, 0u), vec2u(1u, 1u),
  );
  return corners[v];
}

${sheets ? GRID_SHEET_WGSL.declaration : ""}fn gridPosition(gx: u32, gy: u32) -> vec3f {
  let cols = u32(params.grid.x);
  let rows = u32(params.grid.y);
  let px = select(gx, gx % cols, params.grid.z > 0.5);
  let py = select(gy, gy % rows, params.grid.w > 0.5);
  return positions[${rowOf("py")} * cols + px];
}

fn nextIndex(i: u32, extent: u32, wrapped: bool) -> u32 {
  return select(min(i + 1u, extent - 1u), (i + 1u) % extent, wrapped);
}
fn previousIndex(i: u32, extent: u32, wrapped: bool) -> u32 {
  return select(max(i, 1u) - 1u, (i + extent - 1u) % extent, wrapped);
}

${gridUv ? GRID_UV_WGSL(rowOf) : ""}@vertex
fn vs(@builtin(vertex_index) vertex: u32) -> VertexOut {
  let cols = u32(params.grid.x);
  let rows = u32(params.grid.y);
  let wrapU = params.grid.z > 0.5;
  let wrapV = params.grid.w > 0.5;
  let cellsU = select(cols - 1u, cols, wrapU);
  let quad = vertex / 6u;
  let corner = cellCorner(vertex % 6u);
${sheets ? GRID_SHEET_WGSL.cell("select(rows - 1u, rows, wrapV)") : ""}  let gx = (${cell} % cellsU) + corner.x;
  let gy = (${cell} / cellsU) + corner.y;

  let local = gridPosition(gx, gy);
  let du = gridPosition(nextIndex(gx, cols, wrapU), gy) -
    gridPosition(previousIndex(gx, cols, wrapU), gy);
  let dv = gridPosition(gx, nextIndex(gy, rows, wrapV)) -
    gridPosition(gx, previousIndex(gy, rows, wrapV));
  /* T1588b: the object transform. The cross product of two transformed edges is the
     cofactor of the transform applied to the cross product of the edges themselves. */
  let world = (params.model * vec4f(local, 1.0)).xyz;
  let localNormal = cross(du, dv);

  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = (params.modelNormal * vec4f(localNormal, 0.0)).xyz;
  out.world = world;${carriesLocal ? "\n  out.local = local;\n  out.localNormal = localNormal;" : ""}
${coordinate}
  /* Same modular indexing as the position read, so the seam vertex wears column 0's tint. */
  out.tint = ${pointColor
    ? `pointColors[${rowOf("select(gy, gy % rows, wrapV)")} * cols + select(gx, gx % cols, wrapU)]`
    : "vec4f(1.0)"};
${fibre === undefined ? "" : gridTangentWgsl(fibre, rowOf)}${terminator ? terminatorOutWgsl("out.normal", "world") : ""}  return out;
}`;
}

/**
 * T1353b — the INDEXED mesh chunk: the grid chunk's contract (same VertexOut fields, so
 * the fragment stage is shared) plus the two per-vertex material rows. The index list
 * is zero until the file's bytes arrive, which makes every triangle degenerate — no
 * fragments, rather than a shape made of whatever vertex 0 happens to be.
 */
function meshVertexWgsl(pointColor: boolean, mesh: SceneMeshOption, carriesLocal = false, terminator = false): EmittedWgsl {
  return wgsl`struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
  @location(2) uv: vec2f,
  @location(3) tint: vec4f,
  @location(4) surface: vec4f,
  @location(5) emissive: vec3f,
${carriesLocal ? LOCAL_VARYINGS : ""}${terminator ? TERMINATOR_VARYINGS : ""}};

@vertex
fn vs(@builtin(vertex_index) vertex: u32) -> VertexOut {
  let index = meshIndices[vertex];
  let local = positions[index];
  let localNormal = meshNormals[index];
  /* T1588b: the object transform; the normal takes its cofactor. */
  let world = (params.model * vec4f(local, 1.0)).xyz;
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = (params.modelNormal * vec4f(localNormal, 0.0)).xyz;
  out.world = world;${carriesLocal ? "\n  out.local = local;\n  out.localNormal = localNormal;" : ""}
  out.uv = ${mesh.uv ? "meshUvs[index]" : "vec2f(0.0)"};
  out.tint = ${pointColor ? "pointColors[index]" : "vec4f(1.0)"};
  out.surface = ${mesh.surface ? "meshSurface[index]" : "vec4f(0.0)"};
  out.emissive = ${mesh.emissive ? "meshEmissive[index]" : "vec3f(0.0)"};
${terminator ? terminatorOutWgsl("out.normal", "world") : ""}  return out;
}`;
}

/** T1353b: the mesh storage declarations, at `MESH_BINDINGS`. */
function meshBindingsWgsl(mesh: SceneMeshOption): string {
  return [
    `@group(0) @binding(${MESH_BINDINGS.indices}) var<storage, read> meshIndices: array<u32>;\n`,
    `@group(0) @binding(${MESH_BINDINGS.normals}) var<storage, read> meshNormals: array<vec3f>;\n`,
    mesh.uv ? `@group(0) @binding(${MESH_BINDINGS.uvs}) var<storage, read> meshUvs: array<vec2f>;\n` : "",
    mesh.surface ? `@group(0) @binding(${MESH_BINDINGS.surface}) var<storage, read> meshSurface: array<vec4f>;\n` : "",
    mesh.emissive ? `@group(0) @binding(${MESH_BINDINGS.emissive}) var<storage, read> meshEmissive: array<vec3f>;\n` : "",
    FACE_VIEWER_WGSL,
  ].join("");
}

/** B227: the normal of the side the viewer sees. */
const FACE_VIEWER_WGSL = "fn faceViewer(n: vec3f, toEye: vec3f) -> vec3f { return select(-n, n, dot(n, toEye) >= 0.0); }\n";

/**
 * T1581b: an instanced draw's storage — the index list, the buffers bound whole, and one
 * accessor per attribute read. `instanceSlot` is the ONE place a drawn instance index
 * becomes a record slot. For a geometry that leaves instances out (F1) it reads the
 * records' `visible` list, the slots of the instances that are drawn; the draw's count is
 * that list's length, so a rejected instance runs no vertex. For one that draws every point
 * it is the identity. Nothing else here has to know which.
 */
function instancedStorageWgsl(instanced: Pick<SceneInstancedOption, "groups" | "position" | "record"> & Partial<SceneInstancedOption>): string {
  const read = (name: string, attribute: PackedRead | undefined): string =>
    attribute === undefined ? "" : `${packedAccessorWgsl(name, INSTANCED_BINDING_PREFIX, attribute)}\n`;
  const row = (name: string, offset: number): string => read(name, { group: instanced.record.group, offset, type: "vec4f" });
  return [
    `@group(0) @binding(${MESH_BINDINGS.indices}) var<storage, read> meshIndices: array<u32>;\n`,
    packedBindingsWgsl(INSTANCED_BINDING_PREFIX, instanced.groups, INSTANCED_BINDING_BASE),
    read("meshPositionAt", instanced.position),
    read("meshNormalAt", instanced.normal),
    read("meshUvAt", instanced.uv),
    read("meshColorAt", instanced.color),
    read("meshSurfaceAt", instanced.surface),
    read("meshEmissiveAt", instanced.emissive),
    row("recordM0", instanced.record.m0),
    row("recordM1", instanced.record.m1),
    row("recordM2", instanced.record.m2),
    instanced.record.tint === undefined ? "" : row("recordTint", instanced.record.tint),
    instanced.record.visible === undefined
      ? "fn instanceSlot(drawn: u32) -> u32 { return drawn; }\n"
      : read("instanceSlot", { group: instanced.record.group, offset: instanced.record.visible, type: "u32" }),
  ].join("");
}

/** The world position of a shape-local point under the record's three rows. */
const RECORD_PLACE_WGSL = `  let slot = instanceSlot(drawn);
  /* The record is Object · Instance, resolved once this frame (instance-resolve.wgsl.ts). */
  let r0 = recordM0(slot);
  let r1 = recordM1(slot);
  let r2 = recordM2(slot);`;

/**
 * T1581b — the INSTANCED mesh chunk: the indexed chunk's fetch, placed by the instance's
 * record instead of the model uniform. Same VertexOut fields, so the fragment stage is the
 * surface's own. The tint is the shape's colour times the instance's.
 */
function meshInstancedVertexWgsl(instanced: SceneInstancedOption, carriesLocal: boolean, terminator = false): EmittedWgsl {
  const tint = [instanced.color === undefined ? "" : "meshColorAt(index)", instanced.record.tint === undefined ? "" : "recordTint(slot)"].filter((term) => term !== "").join(" * ");
  return wgsl`struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
  @location(2) uv: vec2f,
  @location(3) tint: vec4f,
  @location(4) surface: vec4f,
  @location(5) emissive: vec3f,
${carriesLocal ? `${LOCAL_VARYINGS}  @location(8) @interpolate(flat) slot: u32,\n` : ""}${terminator ? TERMINATOR_VARYINGS : ""}};

@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) drawn: u32) -> VertexOut {
${RECORD_PLACE_WGSL}
  let index = meshIndices[vertex];
  let local = meshPositionAt(index);
  let localNormal = meshNormalAt(index);
  let world = vec3f(dot(r0, vec4f(local, 1.0)), dot(r1, vec4f(local, 1.0)), dot(r2, vec4f(local, 1.0)));
  /* The normal takes the inverse transpose's direction: the cofactor of the record's 3x3
     (its rows are r1×r2, r2×r0, r0×r1) times the sign of its determinant, made unit HERE so
     a very small instance does not reach the fragment stage's zero-length guard. An
     instance that is not drawn has a zero record: a zero normal, on triangles with no area. */
  let c0 = cross(r1.xyz, r2.xyz);
  let c1 = cross(r2.xyz, r0.xyz);
  let c2 = cross(r0.xyz, r1.xyz);
  let turned = vec3f(dot(c0, localNormal), dot(c1, localNormal), dot(c2, localNormal)) * select(-1.0, 1.0, dot(r0.xyz, c0) >= 0.0);
  let turnedLength = length(turned);
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = select(vec3f(0.0), turned / max(turnedLength, 1e-30), turnedLength > 0.0);
  out.world = world;${carriesLocal ? "\n  out.local = local;\n  out.localNormal = localNormal;\n  out.slot = slot;" : ""}
  out.uv = ${instanced.uv === undefined ? "vec2f(0.0)" : "meshUvAt(index)"};
  out.tint = ${tint === "" ? "vec4f(1.0)" : tint};
  out.surface = ${instanced.surface === undefined ? "vec4f(0.0)" : "meshSurfaceAt(index)"};
  out.emissive = ${instanced.emissive === undefined ? "vec3f(0.0)" : "meshEmissiveAt(index)"};
${terminator ? terminatorOutWgsl("out.normal", "world") : ""}  return out;
}`;
}

/** A number as a WGSL float literal: a light's Shadow Bias in world units (T1438b), an instance field's default (T1581b). */
function biasLiteral(metres: number): string {
  const text = String(metres);
  return /[.e]/.test(text) ? text : `${text}.0`;
}

/**
 * T481/T1285 — the shadow term for one slot, SHARED VERBATIM by the surface and the
 * instances generators (§V349, the rule FRESNEL_WGSL and INSTANCE_SHAPES_WGSL already
 * live under). The two copies of this block were identical to the byte before PCF; a
 * kernel that landed in one of them would have put a soft edge on E28's floor and a
 * hard one on the three boxes standing in the middle of it.
 *
 * `radius` is the light's Shadow Softness in SHADOW-MAP TEXELS: the box filter 2r+1 texels
 * wide, centred where the fragment falls in the map (`pcfKernelWgsl`, T1967b), so the
 * penumbra a straight edge gets is a continuous RAMP 2r+1 texels wide, not a dimming: the
 * fully-occluded interior still reads 0 and the fully-lit side still reads 1, which is
 * exactly what a uniformly darker shadow would not do. r = 0 is the pre-T1285 hard compare,
 * one load of the texel the fragment falls in: turning the knob down is turning the feature
 * OFF, not approximating it with one tap of a loop.
 *
 * THE BIAS, AND WHAT PCF DID TO IT — said out loud rather than quietly retuned. T624's
 * `0.0015 + 0.012·(1−λ)` is kept EXACTLY, and at r = 0 the emitted text is that line to
 * the byte. But a wider kernel compares the receiver's OWN depth against stored depths up
 * to r texels away, and on a planar receiver those differ by r × (the depth grown over one
 * texel) — which is precisely what the slope term measures. Left unscaled it is not enough:
 * measured on `scene-shadow-pcf.gpu.test.ts`'s flat floor under a 45° key, r = 2 speckled
 * the lit floor and r = 3 darkened ALL of it by ~5%, both of them PCF self-shadowing, not
 * penumbra. So the slope term — and only it, never the constant — is multiplied by the
 * kernel's reach r+1. That is a derivation from the term's own meaning, not a fitted
 * number, and the gate holds it: the lit floor's luma is identical at r = 0, 1, 2 and 3.
 *
 * The bias stays OUTSIDE the loop: it is a property of the receiver, and every tap
 * comparing one receiver depth against a different stored depth is what makes the average
 * a coverage fraction rather than a blur.
 *
 * Outside the volume (uv or depth out of range) means UNSHADOWED: the volume is
 * explicit (V426), and beyond it the light simply shines.
 */
/**
 * T1967b — THE SOFT KERNEL, one text for the three kinds of map (a sun's, a spot's, a cube
 * face's tile): the shadow term at Shadow Softness r ≥ 1 is the share of a box 2r+1 texels
 * wide, centred EXACTLY where the fragment falls in the map, that the map holds lit.
 *
 * Texel j covers [j, j+1) in texel units and its centre, j + 0.5, is where the sweep
 * rasterized it, so a place `p` in the map (in texels: uv × size, not uv × (size − 1), which
 * put the kernel up to a texel short of the fragment at the far side of the map) is
 * `t = p − 0.5` texel centres along. With b = ⌊t⌋ and f = t − b the box [p − r − ½, p + r + ½]
 * covers texels b − r … b + r + 1: the first by 1 − f, the last by f, every other whole. So
 * the taps are a (2r+2)² square, the outer ring weighted by the sub-texel fraction, the
 * weights summing to (2r+1)². The integer-texel box this replaces held one value while the
 * fragment stayed in a texel and stepped by 1/(2r+1)² between texels: a grid of bands on a
 * curved receiver (the pom-pom Balloons). The weighted box is continuous in `p`.
 *
 * In hardware, a comparison sampler's linear filter gives these weights for a 2×2, but it
 * reads a depth-format texture, and these maps are r32float colour (a radial distance over
 * the range for a spot or a cube face, the Hair model's depth behind the first surface read
 * from the stored value, T1889b), so the weights are taken here.
 *
 * A plateau is exact: with no weighted tap shadowed the term is 1, with none lit it is 0
 * (the lit sum is then a sum of zeros), so a lit floor is the unshadowed picture to the
 * byte and softness is never dimming. `compare` reads `stored`, 1 lit and 0 shadowed (or a
 * share of light through the first surface, `binary` false). Taps clamp to [first, last]:
 * the map's edge, or the cube face's own tile.
 */
function pcfKernelWgsl(slot: number, r: number, place: string, first: string, last: string, compare: string, binary: boolean): string {
  const taps = (2 * r + 1) * (2 * r + 1);
  const weight = (axis: "x" | "y", offset: string): string =>
    `select(select(1.0, pcfFrac.${axis}, ${offset} == ${r + 1}), 1.0 - pcfFrac.${axis}, ${offset} == -${r})`;
  return `        let pcfTexel = ${place} - vec2f(0.5);
        let pcfBase = vec2i(floor(pcfTexel));
        let pcfFrac = pcfTexel - floor(pcfTexel);
        var pcfLit = 0.0;
${binary ? "        var pcfDark = 0.0;\n" : ""}        for (var oy = -${r}; oy <= ${r + 1}; oy = oy + 1) {
          let wy = ${weight("y", "oy")};
          for (var ox = -${r}; ox <= ${r + 1}; ox = ox + 1) {
            let w = wy * ${weight("x", "ox")};
            let stored = textureLoad(shadowMap${slot}, clamp(pcfBase + vec2i(ox, oy), ${first}, ${last}), 0).r;
${
  binary
    ? `            let tap = ${compare};
            pcfLit = pcfLit + w * tap;
            pcfDark = pcfDark + w * (1.0 - tap);
`
    : `            pcfLit = pcfLit + w * ${compare};
`
}          }
        }
        shadow = ${binary ? `select(pcfLit / ${taps}.0, 1.0, pcfDark == 0.0)` : `pcfLit / ${taps}.0`};
`;
}

/**
 * B313 — THE SLOPE TERM OF A BIAS: what a plane's own depth grows by across the kernel's
 * reach, per texel of reach.
 *
 * A texel spans t at right angles to the ray (a lamp's: 2d ÷ its map's texels across the
 * field at distance d; a sun's: its volume's height ÷ its texels). On a plane met at angle θ
 * to its normal (λ = cos θ) the ray through a texel one step along the plane's slope meets the
 * plane t·tan θ further along. The kernel's taps reach r+1 texels along each map axis (the
 * outer ring, weighted by the sub-texel fraction, T1967b), so along a slope that runs
 * diagonally across the map up to √2 (r+1): the plane under a tap stands up to
 * √2 (r+1) t tan θ deeper than the fragment, and a bias short of that shades a lit plane with
 * its own depth. A lamp's old term, 2 (1 − λ)(r+1) texels, is below tan θ at every angle (it
 * goes as θ² where tan θ goes as θ): measured, a casting spot's lit flat faces at λ 0.56 to
 * 0.75 and Softness 2 were up to 25% dark. A sun's, T624's 0.012 (1 − λ)(r+1) of its depth, was
 * measured on maps fine enough; on a coarse one (a texel of a tenth of a metre) it falls short
 * the same way.
 *
 * tan θ grows without bound toward grazing, and a bias without bound lets light through any
 * occluder at a grazing receiver. So the term is held at the old one's own ceiling (its value
 * at λ = 0: 2 texels for a lamp, 0.012 of the depth for a sun), the bias every grazing receiver
 * already had: no receiver gets more bias than one did before, and where the ceiling does not
 * bind (for a lamp, √2 tan θ ≤ 2, λ ≥ 0.58) the reach is covered. On a plane met at θ the bias
 * lets light a distance (bias × sin θ) under an occluder standing on it: at most about the
 * kernel's own half-width on that plane, (r + ½) t ÷ cos θ, at every angle. A sun keeps T624's
 * term where it is the larger, so a map fine enough for it moves nothing.
 *
 * A line under the Hair model reads its BODY-FORM term as `lambert` (T1889b), which is no
 * plane's slope: it keeps the old term, and a coat's depth behind its body is what it was.
 */
const PLANE_SLOPE_WGSL = "1.41421356 * sqrt(max(1.0 - lambert * lambert, 0.0)) / max(lambert, 1e-4)";
/** B313: a lamp's slope term, in texels a texel of reach (see `PLANE_SLOPE_WGSL`'s docblock). */
const lampSlopeWgsl = (hairLines: boolean): string => (hairLines ? "2.0 * (1.0 - lambert)" : `min(${PLANE_SLOPE_WGSL}, 2.0)`);

/**
 * T1362b — the shadow term of a POINT light's slot: pick the cube face by the dominant axis
 * of light → fragment, project with that face's own matrix (the one the sweep drew it with),
 * and compare RADIAL distance ÷ range against the atlas tile, PCF taps clamped inside the
 * tile so a kernel never reads a neighbouring face. Beyond the range the light is too faint
 * to matter and the fragment is unshadowed.
 *
 * The bias is measured in SHADOW-MAP TEXELS at the fragment, not in a share of the range: a
 * face texel covers 2·d ÷ tile metres at distance d, so the bias is one texel plus the slope
 * term over the kernel's reach (`lampSlopeWgsl`, B313), converted to the stored units
 * (÷ range). A fixed share of the range grows with it — at an 80 m range it was over a metre,
 * thicker than a furnace shell, and the arc shone through the wall it sits behind. A tile is
 * a third of the atlas across and a half of it down, so its texels are not square (on a
 * square output a face is 2/3 as many texels across as down): the texel is the coarser side's.
 */
function pointShadowFactorWgsl(slot: number, radius: number, extraBias = 0, absorption?: string, place = "input.world", hairLines = false): EmittedWgsl {
  const r = Math.max(0, Math.min(4, Math.floor(radius)));
  /* T1889b: as `shadowFactorWgsl`'s, for a cube: the stored value is radial distance over the
     light's range, so a depth behind the first surface is their difference times the range. */
  const through = absorption === undefined ? undefined : `exp(-${absorption} * max(current - bias - stored, 0.0) * params.shadow${slot}Light.w)`;
  const extra = extraBias > 0 ? ` + ${biasLiteral(extraBias)}` : "";
  const compare = through ?? "select(1.0, 0.0, current - bias > stored)";
  const faceCases = [1, 2, 3, 4, 5].map((face) => `        case ${face}u: { faceMatrix = params.shadow${slot}Face${face}; }`).join("\n");
  return wgsl`    var shadow = 1.0;
    {
      let lightToFragment = ${place} - params.shadow${slot}Light.xyz;
      let current = length(lightToFragment) / max(params.shadow${slot}Light.w, 1e-4);
      if (current < 1.0) {
        let axes = abs(lightToFragment);
        var face = 0u;
        if (axes.x >= axes.y && axes.x >= axes.z) {
          face = select(1u, 0u, lightToFragment.x > 0.0);
        } else if (axes.y >= axes.z) {
          face = select(3u, 2u, lightToFragment.y > 0.0);
        } else {
          face = select(5u, 4u, lightToFragment.z > 0.0);
        }
        var faceMatrix = params.shadow${slot}Face0;
        switch face {
${faceCases}
          default: {}
        }
        let sc = faceMatrix * vec4f(${place}, 1.0);
        let suv = clamp(vec2f(sc.x / sc.w * 0.5 + 0.5, 0.5 - sc.y / sc.w * 0.5), vec2f(0.0), vec2f(1.0));
        let atlas = vec2f(textureDimensions(shadowMap${slot}, 0));
        /* T1967b: the face's tile is the atlas's own third by half, as the sweep draws it
           (its cubeTile), whole texels or not; its taps are the texels whose centres it holds. */
        let tile = atlas / vec2f(3.0, 2.0);
        let corner = vec2f(f32(face % 3u), f32(face / 3u)) * tile;
        let first = vec2i(ceil(corner - vec2f(0.5)));
        let last = vec2i(ceil(corner + tile - vec2f(0.5))) - vec2i(1);
        let texelWorld = 2.0 * length(lightToFragment) / max(min(tile.x, tile.y), 1.0);
        let bias = (texelWorld * (1.0 + ${lampSlopeWgsl(hairLines)} * ${r + 1}.0) + 1e-3${extra}) / max(params.shadow${slot}Light.w, 1e-4);
${
  r === 0
    ? `        let stored = textureLoad(shadowMap${slot}, clamp(vec2i(floor(corner + suv * tile)), first, last), 0).r;
        shadow = ${compare};
`
    : pcfKernelWgsl(slot, r, "corner + suv * tile", "first", "last", compare, through === undefined)
}      }
    }
`;
}

/**
 * T1915b — the shadow term of a SPOT's slot: ONE perspective map along its axis. What is
 * stored and compared is a cube face's (radial distance ÷ range, the bias in map texels at
 * the fragment, T1362b), so a line under the Hair model reads its depth behind the first
 * surface the same way; there is one matrix and no face to pick. A texel spans
 * 2·d ÷ (f × height) at distance d, where f is the length of the matrix's y row (1 over the
 * tangent of half the vertical field of view). Outside the map or beyond the range is
 * unshadowed: the map holds the whole cone, so the light is nothing there.
 */
function spotShadowFactorWgsl(slot: number, radius: number, extraBias = 0, absorption?: string, place = "input.world", hairLines = false): EmittedWgsl {
  const r = Math.max(0, Math.min(4, Math.floor(radius)));
  const through = absorption === undefined ? undefined : `exp(-${absorption} * max(current - bias - stored, 0.0) * params.shadow${slot}Light.w)`;
  const extra = extraBias > 0 ? ` + ${biasLiteral(extraBias)}` : "";
  const compare = through ?? "select(1.0, 0.0, current - bias > stored)";
  return wgsl`    var shadow = 1.0;
    {
      let lightToFragment = ${place} - params.shadow${slot}Light.xyz;
      let current = length(lightToFragment) / max(params.shadow${slot}Light.w, 1e-4);
      let sc = params.shadow${slot}Matrix * vec4f(${place}, 1.0);
      if (current < 1.0 && sc.w > 0.0 && abs(sc.x) <= sc.w && abs(sc.y) <= sc.w) {
        let suv = vec2f(sc.x / sc.w * 0.5 + 0.5, 0.5 - sc.y / sc.w * 0.5);
        let sdims = vec2f(textureDimensions(shadowMap${slot}, 0));
        let last = vec2i(sdims) - vec2i(1);
        let focal = length(vec3f(params.shadow${slot}Matrix[0].y, params.shadow${slot}Matrix[1].y, params.shadow${slot}Matrix[2].y));
        let texelWorld = 2.0 * length(lightToFragment) / max(focal * sdims.y, 1.0);
        let bias = (texelWorld * (1.0 + ${lampSlopeWgsl(hairLines)} * ${r + 1}.0) + 1e-3${extra}) / max(params.shadow${slot}Light.w, 1e-4);
${
  r === 0
    ? `        let stored = textureLoad(shadowMap${slot}, min(vec2i(suv * sdims), last), 0).r;
        shadow = ${compare};
`
    : pcfKernelWgsl(slot, r, "suv * sdims", "vec2i(0)", "last", compare, through === undefined)
}      }
    }
`;
}

/** T1915b: the two rows a casting Spot's block reads its cone from. */
const spotLightFields = (index: number): string => `  light${index}Aim: vec4f,\n  light${index}Cone: vec4f,\n`;
/**
 * T1915b — what a casting Spot's cone leaves of its light, in its block: the light table's
 * arithmetic for a row (`lightTableWalkWgsl`: 0 at the outer cosine, 1 from the inner one,
 * a smoothstep written out because equal edges have no defined value), on the block's own
 * `toLight`. A Light that casts with no caster in its way is the picture of the same Light
 * as a row (`spot-shadow.gpu.test.ts` holds the two to each other).
 */
const spotConeWgsl = (index: number): string => `      {
        let coneOff = dot(-toLight, params.light${index}Aim.xyz);
        let coneFade = clamp((coneOff - params.light${index}Aim.w) / max(params.light${index}Cone.x - params.light${index}Aim.w, 1.0e-6), 0.0, 1.0);
        attenuation = attenuation * coneFade * coneFade * (3.0 - 2.0 * coneFade);
      }
`;

function shadowFactorWgsl(slot: number, radius: number, extraBias = 0, absorption?: string, place = "input.world", hairLines = false): EmittedWgsl {
  const r = Math.max(0, Math.floor(radius));
  /* T1889b: a line under the Hair model takes a tap as light that came THROUGH what the map
     saw first: `exp(-absorption × its depth behind that surface)`, the depth in world units
     (the matrix's z row is 1 ÷ (far − near) long). The taps, the bias and the volume are the
     hard compare's own, so a body in front of a coat is as dark as it was. */
  const through = absorption === undefined ? undefined : `exp(-${absorption} * max(sc.z - bias - stored, 0.0) / max(length(vec3f(params.shadow${slot}Matrix[0].z, params.shadow${slot}Matrix[1].z, params.shadow${slot}Matrix[2].z)), 1e-6))`;
  /* T1438b: metres → this map's depth units. The ortho volume's depth is linear, and the
     length of the matrix's z ROW is exactly 1 ÷ (far − near), so the conversion needs no
     new uniform and follows Shadow Extent as it animates. */
  const extra =
    extraBias > 0
      ? ` + ${biasLiteral(extraBias)} * length(vec3f(params.shadow${slot}Matrix[0].z, params.shadow${slot}Matrix[1].z, params.shadow${slot}Matrix[2].z))`
      : "";
  /* The reach factor is r+1 texels — see the docblock. It is a substitution in CODE, never
     inside the emitted comment (§V685's gate: a `${…}` hidden in a WGSL comment runs
     without showing). The note below is therefore a fixed string, chosen rather than
     interpolated. */
  const reach = r === 0 ? "" : ` * ${r + 1}.0`;
  const reachNote =
    r === 0
      ? ""
      : `        /* T1285: the SLOPE TERM — and only it — is multiplied by the kernel's REACH
           in texels. That term IS "depth grown over one texel"; a kernel that samples r
           texels out compares the receiver's own depth against stored depths r texels
           away, so the allowance has to cover r+1 of them or every planar receiver
           self-shadows. Measured, not guessed: on scene-shadow-pcf.gpu.test.ts's flat
           floor under a 45 degree key, r = 3 without this factor darkened the WHOLE lit
           floor by 5% and r = 2 speckled it; with it both are clean, and the constant
           T624 measured is untouched at r = 0. */
`;
  const bias = `${reachNote}        /* T624 look pass: a CONSTANT bias acnes at the terminator, and every curved
           object has one. Depth per shadow texel grows as 1/|N·L|, so the bias has to
           grow with it — measured on E33, where 0.002 flat put a dotted crescent across
           the lit half of a medallion and this removes it without visible peter-panning
           (the slope term only reaches its maximum where the light is already grazing
           and the surface is dark anyway). */
${
  hairLines
    ? `        let bias = 0.0015 + 0.012 * (1.0 - lambert)${reach}${extra};`
    : `        /* B313: or the plane's own depth over a texel of this map where that is the larger
           (a coarse map), held at the ceiling T624's term reaches at grazing. */
        let bias = 0.0015 + max(0.012 * (1.0 - lambert), min(${PLANE_SLOPE_WGSL} * 2.0 / max(length(vec3f(params.shadow${slot}Matrix[0].y, params.shadow${slot}Matrix[1].y, params.shadow${slot}Matrix[2].y)) * sdims.y, 1.0) * length(vec3f(params.shadow${slot}Matrix[0].z, params.shadow${slot}Matrix[1].z, params.shadow${slot}Matrix[2].z)), 0.012))${reach}${extra};`
}
`;
  const head = `    var shadow = 1.0;
    {
      let sc = params.shadow${slot}Matrix * vec4f(${place}, 1.0);
      let suv = vec2f(sc.x * 0.5 + 0.5, 0.5 - sc.y * 0.5);
      if (suv.x >= 0.0 && suv.x <= 1.0 && suv.y >= 0.0 && suv.y <= 1.0 && sc.z <= 1.0) {
        let sdims = vec2f(textureDimensions(shadowMap${slot}, 0));
`;
  if (r === 0) {
    /* T1967b: the texel the fragment falls in, uv × size (the last one at uv = 1). */
    return wgsl`${head}        let stored = textureLoad(shadowMap${slot}, min(vec2i(suv * sdims), vec2i(sdims) - vec2i(1)), 0).r;
${bias}        ${through === undefined ? "if (sc.z - bias > stored) { shadow = 0.0; }" : `shadow = ${through};`}
      }
    }
`;
  }
  /* Clamped to the map's own edge rather than treated as out-of-volume: a receiver one
     texel inside the border would otherwise take a partly-lit average from taps that
     fell off the map, which reads as a bright fringe all the way round the volume. */
  return wgsl`${head}        let slast = vec2i(sdims) - vec2i(1);
${bias}${pcfKernelWgsl(slot, r, "suv * sdims", "vec2i(0)", "slast", through ?? "select(1.0, 0.0, sc.z - bias > stored)", through === undefined)}      }
    }
`;
}

export function sceneSurfaceWgsl(options: SceneShadingOptions): EmittedWgsl {
  return sceneSurfaceModule(options).wgsl;
}

/**
 * T1535b: the surface module, and where a custom material's two texts start in it — its
 * `struct Params` declaration (absent when the author wrote none: the stand-in is the
 * generator's) and its `code`. Only this generator knows; the Scene node moves the
 * material's own source map there.
 */
export interface SceneSurfaceModule {
  readonly wgsl: EmittedWgsl;
  readonly placed: { readonly params?: WgslPosition; readonly code?: WgslPosition };
}

/**
 * T1618b — THE TEXEL A MAP IS READ AT WHEN AN AXIS TILES (the stock materials' Map Extend).
 *
 * ⚑ WHY THIS IS A PARAMETER AND NOT A RULE ABOUT THE COORDINATE. "Repeat whatever leaves
 * 0..1" was built first and moved a shipped picture (E75): under multisampling a partly
 * covered pixel interpolates its coordinate at the pixel centre, which lies OUTSIDE the
 * triangle, so at every open edge of a surface whose own coordinate is in range the
 * fragment sees one that is not. The clamp absorbed that; a repeat puts the map's opposite
 * edge there. A fragment cannot tell a coordinate that tiles from an open edge, so tiling is
 * said by the material, an axis at a time, and Hold stays the read it always was.
 *
 *  - Hold: the coordinate clamped to 0..1, times the size less one, as ever. The last texel
 *    is read only at exactly 1 (a known oddity of this address, recorded and not changed).
 *  - Repeat: `floor(extendRepeat(c) × size)`. A tile is all `size` texels, and one tile
 *    length further on reads the same texel.
 *  - Mirror: `floor(extendMirror(c) × size)`: every odd tile is read backwards.
 * The two folds are the shared module `extend`, pasted, so a Material · WGSL that asks for
 * it tiles the same way. The `min` keeps a fold that rounds up to 1 inside the map.
 */
function mapTexelWgsl(u: "hold" | "repeat" | "mirror", v: "hold" | "repeat" | "mirror"): string {
  const axis = (extend: "hold" | "repeat" | "mirror", coordinate: string, size: string): string =>
    extend === "hold"
      ? `i32(clamp(${coordinate}, 0.0, 1.0) * (${size} - 1.0))`
      : `i32(min(floor(${extend === "repeat" ? "extendRepeat" : "extendMirror"}(${coordinate}) * ${size}), ${size} - 1.0))`;
  return `${SHARED_WGSL_MODULES["extend"]!.source}

/* T1618b: Map Extend, across: ${u}; along: ${v}. */
fn mapTexel(uv: vec2f, size: vec2f) -> vec2i {
  return vec2i(${axis(u, "uv.x", "size.x")}, ${axis(v, "uv.y", "size.y")});
}
`;
}

export const sceneSurfaceModule = generatedOnce("sceneSurfaceModule", buildSceneSurfaceModule);
function buildSceneSurfaceModule(asked: SceneShadingOptions): SceneSurfaceModule {
  /* T1889b: Hair lights lines. On any other draw it is lambert (the Render refuses the pairing by name). */
  const options: SceneShadingOptions = asked.model === "hair" && (asked.lines === undefined || asked.mesh !== undefined) ? { ...asked, model: "lambert" } : asked;
  const hair = options.model === "hair";
  /* T1983b: a glass draw: the light blocks below, on the glass fragment. */
  const glass = options.glass;
  /* T1940b: the Render's Shading (`PHYSICAL_DIFFUSE`). */
  const diffuseScale = lambertian(options.physical === true);
  /* T1928b: the surface lobes, terms of the PBR model's light, on a Surface or mesh instances.
     `lobesLit`: this variant lights (a layer or a sweep has the rows and the fields, and no
     light). `sided`: wrap and transmission give a grid a front, the side the viewer sees. */
  const lobes = options.model === "pbr" && options.lines === undefined && options.lobes !== undefined && (options.lobes.sheen === true || options.lobes.fibre !== undefined || options.lobes.wrap === true || options.lobes.transmission === true) ? options.lobes : undefined;
  const lobesLit = lobes !== undefined && options.gbuffer === undefined && options.depth === undefined;
  const sheen = lobesLit && lobes?.sheen === true;
  const fibre = lobes?.fibre;
  const wrap = lobesLit && lobes?.wrap === true;
  const transmission = lobes?.transmission === true;
  const sided = lobes !== undefined && (lobes.wrap === true || lobes.transmission === true);
  /* T1928b: a grid hands its fibre tangent on from the vertex stage, in every variant of the
     draw (they bind one list of buffers, its `tangent` points among them). */
  const tangentVarying = fibre !== undefined && fibre !== "none" && options.mesh === undefined ? fibre : undefined;
  const lightCount = Math.max(0, Math.floor(options.lightCount));
  const pointColor = options.pointColor === true;
  /* T1618b: a grid's own `uv`. A mesh has its own (`mesh.uv`), and an instanced draw no grid. */
  const gridUv = options.gridUv === true && options.mesh === undefined;
  const albedoMap = options.maps?.albedo === true;
  const roughnessMap = options.maps?.roughness === true;
  const shadows = options.shadows ?? [];
  const shadowSlotOf = (index: number): number => shadows.indexOf(index);
  const pointSlots = new Set(options.pointShadows ?? []);
  const spotSlots = new Set(options.spotShadows ?? []);
  const spotLights = new Set(options.spotLights ?? []);
  const shadowFields = shadows
    .map((index, slot) =>
      (pointSlots.has(slot)
        ? `  shadow${slot}Light: vec4f,\n${[0, 1, 2, 3, 4, 5].map((face) => `  shadow${slot}Face${face}: mat4x4f,\n`).join("")}`
        : `${spotSlots.has(slot) ? `  shadow${slot}Light: vec4f,\n` : ""}  shadow${slot}Matrix: mat4x4f,\n`) + (spotLights.has(index) ? spotLightFields(index) : ""),
    )
    .join("");
  const shadowBindings = shadows
    .map((_, slot) => `@group(0) @binding(${5 + slot}) var shadowMap${slot}: texture_2d<f32>;\n`)
    .join("");
  /* T1961b: a draw of triangles that reads a shadow reads it on the triangle's smooth patch
     (`TERMINATOR_VARYINGS`): the lit picture and the shadow matte. A line reads its own on its
     tube already (`lineWorld`, T1889b); a sweep and a layer read none. */
  const terminator =
    shadows.length > 0 &&
    (options.mesh !== undefined || options.lines === undefined) &&
    options.depth === undefined &&
    (options.gbuffer === "shadow" || (options.gbuffer === undefined && options.model !== "unlit"));
  /* T1285: the tap set is the light's own Shadow Softness, by slot. */
  const shadowFactor = (index: number): string => {
    const slot = shadowSlotOf(index);
    if (slot < 0) return "";
    const absorption = hair && options.hair?.attenuate === true ? "params.hairShade.w" : undefined;
    const place = terminator ? "shadowPlace" : undefined;
    return `${terminator ? SHADOW_PLACE_WGSL : ""}${
      pointSlots.has(slot)
        ? pointShadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, absorption, place, hair)
        : spotSlots.has(slot)
        ? spotShadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, absorption, place, hair)
        : shadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, absorption, place, hair)
    }`;
  };
  const environment = options.environment === true && lit(options.model);
  /* T1289: the shipped default is 8 — measured enough to read as a blur at roughness 1
     without the cost of a pyramid, and cheap enough that a scene already paying for
     shadows does not notice it. Clamped because a tap count is a loop bound in generated
     WGSL: 0 would silently turn the cone back into the sharp sample this row removed. */
  const envTaps = Math.min(32, Math.max(1, Math.round(options.environmentTaps ?? 8)));
  const envBinding = 5 + shadows.length;
  /* T1427b: the atlas binds right after the sharp map, so every later binding shifts by one
     only when it is on. */
  const prefiltered = environment && options.environmentPrefiltered === true;
  const envDeclarations = environment
    ? `@group(0) @binding(${envBinding}) var environmentMap: texture_2d<f32>;\n${ENV_SAMPLE_WGSL}${prefiltered ? envPrefilteredLookupWgsl(envBinding + 1) : ENV_CONE_WGSL(envTaps)}`
    : "";
  const envField = environment ? "  environment: vec4f,   // x = intensity\n" : "";
  /* Equirect, documented exactly: u = atan2(R.x, −R.z)/2π + 0.5, v = acos(R.y)/π. */
  /* T624: bound after the environment, so a scene without AO emits the same bindings
     it always did and a scene with it needs no renumbering of the shadow slots. */
  /* T1889b: the Hair model does not read the occlusion map. Screen-space occlusion over
     fibers a pixel wide is noise at the tap radius, and a coat has its own (the Geometry's
     Occlusion, the model's Root Shade). Lines are still IN the map, as occluders. */
  const ambientOcclusion = options.ambientOcclusion === true && options.model !== "unlit" && !hair;
  const aoBinding = envBinding + (environment ? 1 : 0) + (prefiltered ? 1 : 0);
  const aoDeclarations = ambientOcclusion
    ? `@group(0) @binding(${aoBinding}) var occlusionMap: texture_2d<f32>;\n`
    : "";
  /* T1889b: a line's Occlusion multiplies what the occlusion map multiplies (the ambient and
     the environment), and each light besides. */
  const aoTerm = `${ambientOcclusion ? " * occlusion" : ""}${options.lines !== undefined && options.mesh === undefined ? " * lineLight" : ""}`;
  /* T704: projectors are LIGHTS, so an unlit material takes none (mirrors the light
     blocks, which unlit never reaches). Bound after the AO map. */
  const projectors = projectorBlocks(
    options.model === "unlit" ? [] : options.projectors ?? [],
    aoBinding + (ambientOcclusion ? 1 : 0),
    options.physical === true,
  );
  /* T1915b: a draw in the mirror picture reads no mirror, and nor does a layer or a sweep. */
  const mirrorPass = options.mirrorPass === true && options.gbuffer === undefined && options.depth === undefined;
  const mirror = options.mirror === true && !mirrorPass && (options.model === "phong" || options.model === "pbr") && options.gbuffer === undefined && options.depth === undefined;
  const mirrorTerm = `  lit += mirrorColor * params.specular.rgb * envFresnel * params.mirror.x * mirrorWeight${aoTerm};\n`;
  const envTerm = mirror
    ? environment
      ? `${MIRROR_READ_WGSL}  let envColor = ${prefiltered ? "sampleEnvironmentPrefiltered" : "sampleEnvironmentCone"}(reflect(-viewDir, normal), roughness * roughness);
${FRESNEL_WGSL}  lit += envColor * params.specular.rgb * envFresnel * params.environment.x * (1.0 - mirrorWeight)${aoTerm};
${mirrorTerm}${prefiltered ? IRRADIANCE_PREFILTERED_WGSL : IRRADIANCE_WGSL}  lit += irradiance * albedo.rgb * (1.0 - envFresnel) * (1.0 - params.material.x) * params.environment.x${aoTerm};
`
      : `${MIRROR_READ_WGSL}${FRESNEL_WGSL}${mirrorTerm}`
    : environment
    ? `  let envColor = ${prefiltered ? "sampleEnvironmentPrefiltered" : "sampleEnvironmentCone"}(reflect(-viewDir, normal), roughness * roughness);
${FRESNEL_WGSL}  lit += envColor * params.specular.rgb * envFresnel * params.environment.x${aoTerm};
${prefiltered ? IRRADIANCE_PREFILTERED_WGSL : IRRADIANCE_WGSL}  lit += irradiance * albedo.rgb * (1.0 - envFresnel) * (1.0 - params.material.x) * params.environment.x${aoTerm};
`
    : "";
  /* T1928b: the lobes under the environment, after its own terms (whose `irradiance` they
     read: the average radiance round the viewer's side). Sheen: its albedo times that, exact
     for a uniform environment. Transmission: the same average round the FAR side. */
  const lobeEnvTerm = !environment
    ? ""
    : `${sheen ? `  sheenLit += irradiance * sheenColor * min(sheenE, 1.0) * params.environment.x${aoTerm};\n` : ""}${
        lobesLit && transmission
          ? `  /* T1935b: light from the far side of the sheet, through it. */
  let irradianceThrough = ${
              prefiltered
                ? "sampleIrradiance(-envN)"
                : "(sampleEnvironment(-envN) + sampleEnvironment(normalize(-envN + envTx)) + sampleEnvironment(normalize(-envN - envTx)) + sampleEnvironment(normalize(-envN + envTy)) + sampleEnvironment(normalize(-envN - envTy))) / 5.0"
            };
  lit += irradianceThrough * transmission * params.environment.x${aoTerm};
`
          : ""
      }`;


  /* Lights as GENERATED SCALAR MEMBERS — three vec4 rows per light (meta / colour /
     vector) with the index in the NAME. The count is structural anyway (a new light
     recompiles), and named members keep the uniform writer on the plainest possible
     path: vgpu writes by name, and a named vec4 is the one shape every reflector
     agrees on. */
  const lightField = Array.from({ length: lightCount }, (_, index) =>
    `  light${index}Meta: vec4f,\n  light${index}Color: vec4f,\n  light${index}Vector: vec4f,\n`,
  ).join("");

  /* Maps read with textureLoad (the T262 bridge's precedent): draw passes carry no
     sampler slot, and a texel fetch keeps unfilterable formats working on Tier B. */
  /* T1618b: Map Extend. Hold on both axes is the read a map always had, and the text below
     is then the text it was; an axis that tiles sends every map through `mapTexel`. */
  const extendU = options.mapExtend?.u ?? "hold";
  const extendV = options.mapExtend?.v ?? "hold";
  const extended = (albedoMap || roughnessMap) && (extendU !== "hold" || extendV !== "hold");
  const mapBindings = [
    albedoMap ? `@group(0) @binding(3) var albedoMap: texture_2d<f32>;\n` : "",
    roughnessMap ? `@group(0) @binding(${albedoMap ? 4 : 3}) var roughnessMap: texture_2d<f32>;\n` : "",
    extended ? mapTexelWgsl(extendU, extendV) : "",
  ].join("");

  const mapLoad = (name: string): string =>
    extended
      ? `textureLoad(${name}, mapTexel(input.uv, vec2f(textureDimensions(${name}))), 0)`
      : `textureLoad(${name}, vec2i(clamp(input.uv, vec2f(0.0), vec2f(1.0)) * (vec2f(textureDimensions(${name})) - vec2f(1.0))), 0)`;

  const albedoExpr = `${albedoMap ? `params.baseColor * ${mapLoad("albedoMap")}` : "params.baseColor"}${pointColor ? " * input.tint" : ""}`;
  /* T1353b: a mesh with a `surface` row carries its OWN roughness and metallic per
     vertex (the file's material, flattened), and the pbr F0 follows its metallic — the
     same mix(white, albedo, metallic) the CPU does per object, done per fragment. The
     generated terms below read three names; in mesh mode they are rebound to locals.
     Grid surfaces never reach this and emit their text unchanged. */
  const meshSurface = options.mesh?.surface === true;
  const custom = options.custom;
  /* T1581b: an instanced draw needs the mesh options it rides on. */
  const instanced = options.mesh === undefined ? undefined : options.instanced;
  /* T1889b: a Lines draw has the grid's params block and a vertex stage of its own. */
  const lines = options.mesh === undefined ? options.lines : undefined;
  /* A file mesh has authored sides (B227); a line is lit on a tube normal that already faces
     the viewer. Both are dark on the side away from a light. A grid has no wrong side.
     T1983b: glass reflects a light from the side the camera sees (its normal faces the camera). */
  const oneSided = options.mesh !== undefined || lines !== undefined || glass !== undefined;
  /* Only PBR derives its specular tint from metallic (the CPU does the same per object);
     Phong's specular colour is AUTHORED, so it stays the material's own. */
  const perVertex = (text: string): string => {
    if (!meshSurface && custom === undefined) return text;
    const metallic = text.replaceAll("params.material.x", "surfaceMetallic");
    return options.model === "pbr" ? metallic.replaceAll("params.specular.rgb", "surfaceSpecular") : metallic;
  };
  /* B311: a row below 0 is a vertex whose primitive the file gave no material
     (`MESH_NO_MATERIAL`): there the Geometry's material decides, as it does on a grid. */
  const roughnessBase = meshSurface ? "select(params.material.y, clamp(input.surface.x, 0.04, 1.0), input.surface.x >= 0.0)" : "params.material.y";
  const meshMetallic = "select(params.material.x, clamp(input.surface.y, 0.0, 1.0), input.surface.y >= 0.0)";
  const roughnessExpr = roughnessMap
    ? `clamp(${roughnessBase} * ${mapLoad("roughnessMap")}.r, 0.04, 1.0)`
    : roughnessBase;

  /* T1589b: the walk of a Render's light table stands after the unrolled blocks. Lit draws
     only: an unlit model takes no light and a G-buffer variant lights nothing. */
  const lightGrid = options.lightGrid === true && options.model !== "unlit" && options.gbuffer === undefined && options.depth === undefined;
  /* ONE emitter of a light's shading. A block reads its three rows off the params block by
     its index; a row of the table (`lightTableWalkWgsl`) hands the same block its rows as
     expressions and no index, so it has no shadow slot.

     B260's guard is for the blocks that stand one after another. T1623b: in a draw that walks
     the table the blocks are the casting Lights alone, and each works under its guard at
     EVERY count: what follows them is the walk's loops, which add into the same `lit`, and a
     block that ends at a merge leaves no chain for any of them to join. A text with no table
     (a tile's preview with its two stock lights, the shadow matte) keeps the threshold. A
     row of the walk stands in a loop's turn or under a test of the loop's bound, a merge
     either way, and takes no guard (`scene-light-guard.test.ts` counts it: one source in a
     straight line, at every count). */
  /* T1928b, T1935b — THE PBR MODEL'S LIGHT WITH ITS LOBES, after `radiance` (which carries the
     light's shadow). On a surface with a front (`sided`), `front` is 1 for a light on the
     viewer's side: GGX, the diffuse, the fibre and the sheen take it; a light behind lights
     the front only through the sheet. The fibre lobe is the Hair model's primary lobe on the
     surface's tangent (`fibreT`, made unit in the surface's plane before the lights), and
     Fibre Weight (`fibreMix`) moves the specular from GGX to it. The sheen adds into its own
     sum, `sheenLit`, which goes over the rest once every light is in (`sheenScale`). */
  const lobeLightWgsl = (): string => {
    const front = sided ? "front" : undefined;
    const weight = [front, fibre !== undefined ? "(1.0 - fibreMix)" : undefined].filter((term) => term !== undefined).join(" * ");
    const gated = front === undefined ? "" : " * front";
    return `${sided ? "    let front = select(0.0, 1.0, facing > 0.0);\n" : ""}${ggxSpecularWgsl("roughness", weight === "" ? undefined : weight)}${
      wrap
        ? "    /* T1928b: the Hair model's wrap: the same light over the sphere as Lambert, moved round the terminator. */\n    let wrapLambert = clamp((facing + wrapAmount) / ((1.0 + wrapAmount) * (1.0 + wrapAmount)), 0.0, 1.0);\n"
        : ""
    }    lit += albedo.rgb * radiance * ${wrap ? "wrapLambert" : sided ? "max(facing, 0.0)" : "lambert"} * (vec3f(1.0) - fresnel) * (1.0 - params.material.x)${diffuseScale};
${
  fibre === undefined
    ? ""
    : `${fibrePrimaryWgsl("fibre", "fibreT", "0.0", "fibreWidth", "1.0")}    lit += radiance${gated} * (fibreMix * fibrePrimary);
`
}${
  sheen
    ? `    sheenLit += radiance${gated} * sheenColor * (sheenCharlie(sheenAlpha, NoH) / ((1.0 + sheenLambdaV + sheenLambda(NoL, sheenAlpha)) * 4.0 * NoV) * sheenNorm);
`
    : ""
}${transmission ? `    /* T1935b: a light behind the sheet lights its front through it. */\n    lit += transmission * radiance * max(-facing, 0.0)${diffuseScale};\n` : ""}`;
  };

  const lightGuard = lightGrid ? LIGHT_GUARD : lightGuardWgsl(lightCount);
  const lightBlock = (
    index: number,
    rows: { readonly meta: string; readonly color: string; readonly vector: string } = {
      meta: `params.light${index}Meta`,
      color: `params.light${index}Color`,
      vector: `params.light${index}Vector`,
    },
    guard: { readonly open: string; readonly close: string } = lightGuard,
  ): string => `  {
    let lightMeta = ${rows.meta};
    let lightColor = ${rows.color};
    let lightVector = ${rows.vector};
${guard.open}    var toLight: vec3f;
    var attenuation = 1.0;
    if (lightMeta.x < 0.5) {
      toLight = normalize(-lightVector.xyz);
    } else {
      let offset = lightVector.xyz - input.world;
      let distance = max(length(offset), 1e-4);
      toLight = offset / distance;
${POINT_FALLOFF_WGSL}${spotLights.has(index) ? spotConeWgsl(index) : ""}    }
${
  hair
    ? `    /* T1889b: the body-form term. The coat turns from the light as the body under it
       does, and wraps a little round it; it is also what the shadow's slope bias reads. */
    let lambert = clamp((dot(normal, toLight) + params.hairVary.w) / ((1.0 + params.hairVary.w) * (1.0 + params.hairVary.w)), 0.0, 1.0);
`
    : lobesLit && sided
    ? `    /* T1928b: a surface that wraps or transmits has a front, the side the viewer sees (its
       normal faces the viewer). 'facing' says which side the light is on; the shadow's slope
       bias reads the surface's own slope to the light, whichever side it is on. */
    let facing = dot(normal, toLight);
    let lambert = abs(facing);
`
    : !oneSided
    ? `    /* Two-sided lambert: a surface has no wrong side (T301's rule, kept). */
    let lambert = abs(dot(normal, toLight));
`
    : `    /* B227: a FILE mesh has authored sides — its normal already faces the viewer, and the
       side facing away from the light is dark (else a wall glows inside where the sun
       strikes its outside). */
    let lambert = max(dot(normal, toLight), 0.0);
`
}${shadowFactor(index)}    let radiance = lightColor.rgb * lightMeta.y * attenuation${shadowSlotOf(index) >= 0 ? " * shadow" : ""}${!oneSided || hair || (lobesLit && sided) ? "" : " * sign(lambert)"}${lines === undefined ? "" : " * lineLight"};
${
  glass !== undefined
    ? GLASS_LIGHT_WGSL
    : hair
    ? hairLightWgsl(options.hair?.lobes, shadowSlotOf(index) >= 0, options.physical === true)
    : lobesLit
    ? lobeLightWgsl()
    : options.model === "pbr"
    ? ggxSpecularWgsl("roughness") +
      /* The diffuse half, AFTER the lobe so it can read `fresnel`: energy the facets sent
         back specularly is not available to the body of the material, and a metal has no
         diffuse lobe at all. This is the line that makes `metallic` a physical quantity
         per light rather than a tint (T1284). */
      `    lit += albedo.rgb * radiance * lambert * (vec3f(1.0) - fresnel) * (1.0 - params.material.x)${diffuseScale};
`
    : `    lit += albedo.rgb * radiance * lambert${diffuseScale};
` +
      (options.model === "phong"
        ? `    let halfway = normalize(toLight + viewDir);
    let gloss = max(2.0, params.specular.w * (1.0 - roughness));
    let highlight = pow(abs(dot(normal, halfway)), gloss);
    lit += params.specular.rgb * radiance * highlight${diffuseScale};
`
        : "")
}${guard.close}  }
`;

  const lightGridLoop = lightGrid ? perVertex(lightTableWalkWgsl((rows) => lightBlock(-1, rows, lightGuardWgsl(0)))) : "";
  const needsViewDir = lightCount > 0 || environment || lightGrid || mirror || lobesLit;
  /* T1928b: what the lobes need once a fragment, before its lights: the sheen's albedo from
     the view (and the ambient's share of it), the fibre's tangent made unit in the surface's
     plane (a tangent along the normal has no fibre highlight), the ambient through a sheet.
     And after every light, the projectors and the environment: the sheen over the rest. */
  const lobePrepare = !lobesLit
    ? ""
    : `${
        sheen
          ? `  /* T1928b: the sheen's albedo from this view (surface-lobes.wgsl.ts): the lobe is held to at most 1 of it,
     and everything under it gives up as much as it takes. */
  let sheenR = clamp(sheenRough, ${SHEEN_ROUGHNESS_FLOOR}, 1.0);
  let sheenAlpha = sheenR * sheenR;
  let sheenNoV = max(abs(dot(normal, viewDir)), 1.0e-4);
  let sheenE = sheenAlbedo(sheenNoV, sheenR);
  let sheenNorm = 1.0 / max(sheenE, 1.0);
  let sheenScale = max(1.0 - max(sheenColor.r, max(sheenColor.g, sheenColor.b)) * min(sheenE, 1.0), 0.0);
  let sheenLambdaV = sheenLambda(sheenNoV, sheenAlpha);
  var sheenLit = sheenColor * min(sheenE, 1.0) * ambient;
`
          : ""
      }${
        fibre === undefined
          ? ""
          : `  let fibreAcross = fibreTangent - dot(fibreTangent, normal) * normal;
  let fibreLength = length(fibreAcross);
  let fibreT = select(vec3f(0.0), fibreAcross / max(fibreLength, 1e-6), fibreLength > 1e-6);
  let fibreMix = fibreWeight * select(0.0, 1.0, fibreLength > 1e-6);
  let fibreWidth = clamp(fibreRough, 0.04, 1.0) * clamp(fibreRough, 0.04, 1.0);
`
      }${transmission ? "  lit += transmission * ambient;\n" : ""}`;
  const lobeFinish = sheen ? "  lit = lit * sheenScale + sheenLit;\n" : "";
  const emissiveTerm =
    custom !== undefined ? "  lit += shaded.emissive;\n" : options.mesh?.emissive === true ? "  lit += input.emissive;\n" : "";
  const aoLookup = ambientOcclusion
    ? `  let occlusion = textureLoad(occlusionMap, vec2i(input.position.xy), 0).r;\n`
    : "";
  /* T1411b: an additive draw writes alpha 0 — the one/one blend then keeps dst coverage. */
  const alphaOut = options.additive === true ? "0.0" : mirrorPass ? "mirrorTravel(input.world)" : "albedo.a * cover";
  const hairShading = !hair
    ? ""
    : `${HAIR_SETUP_WGSL}  let ambient = params.ambientColor.rgb * params.ambientColor.a * lineLight * hairRootShade;
  var lit = hairAlbedo * ambient;
${
  !needsViewDir
    ? ""
    : `  let viewDir = normalize(params.eye.xyz - input.world);
${Array.from({ length: lightCount }, (_, index) => perVertex(lightBlock(index))).join("")}${lightGridLoop}`
}${projectors.term}${
        environment
          ? `${prefiltered ? IRRADIANCE_PREFILTERED_WGSL : IRRADIANCE_WGSL}  lit += irradiance * hairAlbedo * params.environment.x * lineLight * hairRootShade;
`
          : ""
      }${emissiveTerm}  return vec4f(lit * cover, ${alphaOut});`;
  const shading = hair
    ? hairShading
    : options.model === "unlit"
      ? custom !== undefined
        ? `  return vec4f((albedo.rgb + shaded.emissive) * cover, ${alphaOut});`
        : options.mesh?.emissive === true
        ? `  return vec4f((albedo.rgb + input.emissive) * cover, ${alphaOut});`
        : `  return vec4f(albedo.rgb * cover, ${alphaOut});`
      : `${aoLookup}  let ambient = params.ambientColor.rgb * params.ambientColor.a${aoTerm};
  var lit = albedo.rgb * ambient;
${
  !needsViewDir
    ? ""
    : `  let viewDir = normalize(params.eye.xyz - input.world);
${terminator ? TERMINATOR_PATCH_WGSL : ""}${lobePrepare}${Array.from({ length: lightCount }, (_, index) => perVertex(lightBlock(index))).join("")}${lightGridLoop}`
}${projectors.term}${perVertex(envTerm)}${lobeEnvTerm}${lobeFinish}${emissiveTerm}  return vec4f(lit * cover, ${alphaOut});`;
  /* T1355b — the custom surface: its uniform members, its module text, and the fragment
     head that calls it. Without `custom` the head is the stock text, character for
     character, so every existing scene's shader is unchanged. */
  const customFields =
    custom === undefined
      ? ""
      : custom.fields.map((field) => `  ${materialParamUniformKey(field.name)}: ${field.wgsl},\n`).join("");
  const customParamsDeclaration =
    custom === undefined ? "" : custom.paramsDeclaration === "" ? "struct Params {\n  unused: f32,\n};" : custom.paramsDeclaration;
  /* T1889b: a source that reads a line gets the three members; any other has the head it had. */
  const readsLine = custom !== undefined && SURFACE_LINE_REFERENCE.test(custom.code);
  /* T1928b: a material with lobes has their fields; with a fibre, `SurfaceIn` carries the surface's tangent under the line's member names. */
  const customHead =
    lobes !== undefined
      ? customSurfaceHead(custom?.instance === undefined ? "" : CUSTOM_SURFACE_INSTANCE_MEMBER, fibre !== undefined ? SURFACE_FIBRE_MEMBERS : readsLine ? SURFACE_LINE_MEMBERS : "", lobes)
      : !readsLine
      ? custom?.instance === undefined
        ? CUSTOM_SURFACE_HEAD
        : CUSTOM_SURFACE_HEAD_WITH_INSTANCE
      : customSurfaceHead(custom.instance === undefined ? "" : CUSTOM_SURFACE_INSTANCE_MEMBER, SURFACE_LINE_MEMBERS);
  const customDeclarations = custom === undefined ? "" : `${customHead}${customParamsDeclaration}\n\n${custom.code}\n`;
  /* T1658b: the textures the author's code names, declared above it (in `top`, so the place
     of the author's two texts is still read off the text in front of them). */
  const customTextures = (custom?.textures ?? [])
    .map((name, index) => `@group(0) @binding(${MATERIAL_TEXTURE_BINDING + index}) var ${name}: texture_2d<f32>;\n`)
    .join("");
  /* T1581b (D9): the material's `struct Instance`, filled per fragment. A field the geometry
     bound is read from the instance's record at the slot the vertex stage passed down (one
     flat u32, so the field count is not an inter-stage budget); the rest are constants. */
  const boundFields = instanced?.record.fields ?? {};
  const instanceFields = custom?.instance ?? [];
  /* T1889b: on lines a bound field is read out of the points' own buffer, at the line's first point. */
  const lineFields = lines?.fields ?? {};
  const lineInstanceAccessors = instanceFields
    .flatMap((field) => {
      const read = lineFields[field.name];
      return read === undefined ? [] : [`${packedAccessorWgsl(instanceFieldAccessor(field.name), INSTANCED_BINDING_PREFIX, { group: read.group, offset: read.offset, type: read.type })}\n`];
    })
    .join("");
  const lineInstanceValue = (name: string): string | undefined => {
    const read = lineFields[name];
    return read === undefined ? undefined : `${instanceFieldAccessor(name)}(input.slot * max(u32(params.grid.x), 1u))${read.channel === undefined ? "" : `.${read.channel}`}`;
  };
  const instanceAccessors =
    instanced === undefined
      ? ""
      : instanceFields
          .flatMap((field) => {
            const stored = boundFields[field.name];
            return stored === undefined
              ? []
              : [`${packedAccessorWgsl(instanceFieldAccessor(field.name), INSTANCED_BINDING_PREFIX, { group: instanced.record.group, offset: stored.offset, type: stored.type })}\n`];
          })
          .join("");
  const instanceFill =
    custom?.instance === undefined
      ? ""
      : `  surfaceIn.instance = Instance(${instanceFields
          .map((field) => lineInstanceValue(field.name) ?? (instanced !== undefined && boundFields[field.name] !== undefined ? `${instanceFieldAccessor(field.name)}(input.slot)` : instanceDefaultWgsl(field.wgsl, field.default)))
          .join(", ")});\n`;
  const customParams =
    custom === undefined || custom.fields.length === 0
      ? "Params(0.0)"
      : `Params(${custom.fields.map((field) => `params.${materialParamUniformKey(field.name)}`).join(", ")})`;
  const unlitModel = options.model === "unlit";
  /* T1910b: a material that cuts. Its `coverage()` is asked once the fragment's `SurfaceIn`
     is whole and before anything else of the author's runs, so every variant of this module
     drops the same fragments: the picture, the layers, the matte and the depth sweeps. */
  const depth = options.depth;
  const coverageCut =
    custom?.coverage === true
      ? `  /* T1910b: the material's own coverage: below a half, this fragment is not the surface. */
  if (coverage(surfaceIn, ${customParams}) < 0.5) { discard; }
`
      : "";
  /* B227: a file mesh's normal turned to face the viewer, so its back side reads as the
     side it is — the one-sided lambert below then lights only what faces the light. */
  const meshFacing = (expression: string): string =>
    options.mesh === undefined ? expression : `faceViewer(${expression}, params.eye.xyz - input.world)`;
  /* T1889b: a line's head is the surface's, reading the tube normal where a surface reads
     its vertex normal and the soft edge where a surface's coverage is the constant 1. */
  const lineHead = (head: string): string =>
    lines === undefined ? head : head.replaceAll("input.normal", "lineNormal").replace("  let cover = 1.0;\n", options.lineCoverage === "fade" ? LINES_FADE_COVER_WGSL : LINES_COVER_WGSL);
  /* And the whole fragment body reads the place on the tube where a surface reads its own. */
  const lineBody = (body: string): string => (lines === undefined ? body : `${LINES_FRAGMENT_HEAD_WGSL}${body.replaceAll("input.world", "lineWorld")}`);
  /* T1928b: a surface that wraps or transmits is lit on the side the viewer sees: the normal
     the lights read is turned to the viewer (a mesh's already is, B227). */
  const sidedFacing = (expression: string): string => (sided ? `faceViewer(${expression}, params.eye.xyz - input.world)` : expression);
  /* T1928b: the way the fibres run, first in the head (derivatives want uniform control flow):
     a grid hands its own on from the vertex stage; a mesh's is the way its uv's u (or v) grows
     on screen, solved from the derivatives of the place and the uv. A mesh has no `tangent`
     points (the Render says so of Attribute), and a zero tangent draws no fibre highlight. */
  const surfaceTangent =
    fibre === undefined || (custom === undefined && !lobesLit)
      ? ""
      : fibre === "none" || (options.mesh !== undefined && fibre === "attribute")
        ? "  let surfaceTangent = vec3f(0.0);\n"
        : options.mesh === undefined
          ? `  let tangentLength = length(input.tangent);
  let surfaceTangent = select(vec3f(0.0), input.tangent / max(tangentLength, 1e-6), tangentLength > 1e-6);
`
          : `  let placeDx = dpdx(input.world);
  let placeDy = dpdy(input.world);
  let uvDx = dpdx(input.uv);
  let uvDy = dpdy(input.uv);
  let uvTurn = sign(uvDx.x * uvDy.y - uvDx.y * uvDy.x);
  let tangentRaw = ${fibre === "u" ? "(placeDx * uvDy.y - placeDy * uvDx.y) * uvTurn" : "(placeDy * uvDx.x - placeDx * uvDy.x) * uvTurn"};
  let tangentLength = length(tangentRaw);
  let surfaceTangent = select(vec3f(0.0), tangentRaw / max(tangentLength, 1e-12), tangentLength > 1e-12);
`;
  /* T1928b: the lobes' values, from the material's rows (stock) or what `surface()` returned. */
  const stockLobeLocals = !lobesLit
    ? ""
    : `${sheen ? "  let sheenColor = params.lobeSheen.rgb;\n  let sheenRough = params.lobeSheen.w;\n" : ""}${
        fibre === undefined ? "" : "  let fibreWeight = params.lobeFibre.x;\n  let fibreRough = params.lobeFibre.y;\n  let fibreTangent = surfaceTangent;\n"
      }${wrap ? "  let wrapAmount = params.lobeWrap.x;\n" : ""}${transmission ? "  let transmission = baseAlbedo.rgb * params.lobeTransmission.rgb * params.lobeTransmission.w;\n" : ""}`;
  const customLobeLocals = !lobesLit
    ? ""
    : `${sheen ? "  let sheenColor = max(shaded.sheen, vec3f(0.0));\n  let sheenRough = shaded.sheenRoughness;\n" : ""}${
        fibre === undefined ? "" : "  let fibreWeight = clamp(shaded.fibre, 0.0, 1.0);\n  let fibreRough = shaded.fibreRoughness;\n  let fibreTangent = shaded.tangent;\n"
      }${wrap ? "  let wrapAmount = clamp(shaded.wrap, 0.0, 1.0);\n" : ""}${transmission ? "  let transmission = max(shaded.transmission, vec3f(0.0));\n" : ""}`;
  /* T1935b: Material · PBR's split of the base: what reflects, and (above) what goes through. */
  const stockAlbedo =
    lobes !== undefined && transmission
      ? `  let baseAlbedo = ${albedoExpr};
  let albedo = vec4f(baseAlbedo.rgb * (1.0 - params.lobeTransmission.w), baseAlbedo.a);
`
      : `  let albedo = ${albedoExpr};
`;
  const fragmentHead = lineHead(
    custom === undefined
      ? `${surfaceTangent}  let magnitude = length(input.normal);
  let normal = ${options.mesh === undefined ? sidedFacing("select(vec3f(0.0, 0.0, 1.0), input.normal / max(magnitude, 1e-6), magnitude > 1e-6)") : meshFacing("select(vec3f(0.0, 0.0, 1.0), input.normal / max(magnitude, 1e-6), magnitude > 1e-6)")};
  /* T917: the soft profile lives on the point primitives; a SURFACE has no across axis,
     so its coverage is the constant 1 and the shared shading tail multiplies by nothing. */
  let cover = 1.0;
${stockAlbedo}${unlitModel ? "" : `  let roughness = ${roughnessExpr};\n  _ = roughness;\n`}${stockLobeLocals}`
      : `${surfaceTangent}  let magnitude = length(input.normal);
  let geometryNormal = ${meshFacing("select(vec3f(0.0, 0.0, 1.0), input.normal / max(magnitude, 1e-6), magnitude > 1e-6)")};
  let cover = 1.0;
  var surfaceIn: SurfaceIn;
  surfaceIn.world = input.world;
  surfaceIn.normal = geometryNormal;
  surfaceIn.uv = input.uv;
  surfaceIn.tint = input.tint;
  surfaceIn.attr = ${meshSurface ? "input.surface" : "vec4f(params.material.y, params.material.x, 0.0, 0.0)"};
  surfaceIn.emissive = ${options.mesh?.emissive === true ? "input.emissive" : "vec3f(0.0)"};
  surfaceIn.eye = params.eye.xyz;
  surfaceIn.albedo = ${albedoExpr};
  surfaceIn.roughness = ${roughnessExpr};
  surfaceIn.metallic = ${meshSurface ? meshMetallic : "params.material.x"};
  surfaceIn.absTime = ${CUSTOM_SURFACE_FRAME_BINDING}.absTime;
  surfaceIn.footprint = length(fwidth(input.world));
  surfaceIn.curvature = length(fwidth(geometryNormal)) / max(surfaceIn.footprint, 1e-5);
  let localLength = length(input.localNormal);
  surfaceIn.local = input.local;
  surfaceIn.localNormal = select(vec3f(0.0, 0.0, 1.0), input.localNormal / max(localLength, 1e-6), localLength > 1e-6);
  surfaceIn.instanceId = ${instanced === undefined && lines === undefined ? "0u" : "input.slot"};
${
          lobes !== undefined && fibre !== undefined
            ? `  surfaceIn.tangent = surfaceTangent;
  surfaceIn.along = 0.0;
  surfaceIn.across = 0.0;
`
            : readsLine
            ? `  surfaceIn.tangent = ${lines === undefined ? "vec3f(0.0)" : "normalize(input.lineFlow)"};
  surfaceIn.along = ${lines === undefined ? "0.0" : "input.lineCoord.y"};
  surfaceIn.across = ${lines === undefined ? "0.0" : "input.lineCoord.x"};
`
            : ""
        }${instanceFill}${coverageCut}${
          depth !== undefined
            ? ""
            : `  let shaded = surface(surfaceIn, ${customParams});
  let shadedLength = length(shaded.normal);
  let normal = ${sidedFacing("select(geometryNormal, shaded.normal / max(shadedLength, 1e-6), shadedLength > 1e-6)")};
  _ = normal;
  let albedo = shaded.albedo;
${unlitModel ? "" : `  let roughness = clamp(shaded.roughness, 0.04, 1.0);
  _ = roughness;
  let surfaceMetallic = clamp(shaded.metallic, 0.0, 1.0);
  let surfaceSpecular = mix(vec3f(1.0), albedo.rgb, surfaceMetallic);
  _ = surfaceSpecular;
`}${customLobeLocals}`
        }`,
  );
  const surfaceLocals = meshSurface && custom === undefined && options.model !== "unlit"
    ? `  let surfaceMetallic = ${meshMetallic};
  let surfaceSpecular = mix(vec3f(1.0), albedo.rgb, surfaceMetallic);
  _ = surfaceSpecular;
`
    : "";

  /* T1414b: the SHADOW MATTE layer — for the first three casting lights, the lit block's
     own toward-light and lambert (the bias reads it) and its own shadow test, written as
     1 − shadow in r, g, b; a = 1 marks a surface. */
  const shadowMatteWrite = (): string =>
    `  var matte = vec3f(0.0);
${terminator ? TERMINATOR_PATCH_WGSL : ""}${shadows
  .slice(0, 3)
  .map(
    (index, channel) => `  {
    let lightMeta = params.light${index}Meta;
    let lightVector = params.light${index}Vector;
    var toLight = normalize(-lightVector.xyz);
    if (lightMeta.x >= 0.5) { toLight = normalize(lightVector.xyz - input.world); }
    let lambert = ${!oneSided ? "abs(dot(normal, toLight))" : "max(dot(normal, toLight), 0.0)"};
${shadowFactor(index)}    matte.${"xyz"[channel]} = 1.0 - shadow;
  }
`,
  )
  .join("")}  return vec4f(matte, 1.0);`;
  const gbufferMetallic =
    options.model === "unlit" ? "0.0" : custom !== undefined ? "surfaceMetallic" : meshSurface ? meshMetallic : "params.material.x";
  const gbufferWrite =
    options.gbuffer === "normal"
      ? `  return vec4f(normal * 0.5 + vec3f(0.5), ${options.model === "unlit" ? "1.0" : "max(roughness, 0.04)"});`
      : options.gbuffer === "albedo"
        ? `  return vec4f(albedo.rgb, ${gbufferMetallic});`
        : options.gbuffer === "shadow"
          ? shadowMatteWrite()
          : undefined;
  /* T1910b: what a depth sweep stores, by the depth programs' own three rules
     (`shadowSurfaceWgsl`), read off the fragment's world position: clip depth and linear
     distance are affine in it, so a value taken here is the one a vertex would have carried. */
  const depthFields =
    depth === undefined
      ? ""
      : `${
          depth.linearDepth === true
            ? `  depthRow: vec4f,         // dot(depthRow, vec4f(world,1)) = linear view distance
  depthRange: vec4f,       // x = far plane
`
            : ""
        }${depth.cube === true ? "  cubeLight: vec4f,        // xyz = the light, w = its range\n  cubeFace: mat4x4f,       // this face's own matrix, before the tile\n" : ""}`;
  const depthWrite =
    depth === undefined
      ? undefined
      : depth.cube === true
        ? `  let faceClip = params.cubeFace * vec4f(input.world, 1.0);
  let faceNdc = faceClip.xy / faceClip.w;
  if (abs(faceNdc.x) > 1.0 || abs(faceNdc.y) > 1.0) { discard; }
  return vec4f(length(input.world - params.cubeLight.xyz) / max(params.cubeLight.w, 1e-4), 0.0, 0.0, 1.0);`
        : `  return vec4f(${
            depth.perspective === true
              ? "input.position.z"
              : depth.linearDepth === true
                ? "dot(params.depthRow, vec4f(input.world, 1.0)) / max(params.depthRange.x, 1e-6)"
                : "(params.viewProjection * vec4f(input.world, 1.0)).z"
          }, 0.0, 0.0, 1.0);`;

  /* T1535b: split where the custom texts are pasted, byte-identical to the one template it
     was, so their start is read off the text in front of them (each piece is the `wgsl`
     tag's cached string, so the position memo hits frame after frame). */
  /* T1581b: an instanced draw is placed by its records (the object transform is already in
     them), so it declares neither the model uniforms nor the per-attribute bindings. */
  const modelFields = instanced === undefined ? "  model: mat4x4f,           // T1588b: the object transform\n  modelNormal: mat4x4f,     // its normal matrix (upper 3x3)\n" : "";
  const pointBindings =
    instanced === undefined && lines === undefined
      ? `@group(0) @binding(1) var<storage, read> positions: array<vec3f>;\n${pointColor ? "@group(0) @binding(2) var<storage, read> pointColors: array<vec4f>;\n" : ""}${
          /* T1618b: a grid's own uv attribute, at the slot a mesh's has (a draw is one or the other). */
          gridUv ? `@group(0) @binding(${MESH_BINDINGS.uvs}) var<storage, read> gridUvs: array<vec2f>;\n` : ""
        }${tangentVarying === "attribute" ? `@group(0) @binding(${GRID_TANGENT_BINDING}) var<storage, read> gridTangents: array<vec3f>;\n` : ""}`
      : "";
  /* T1928b: what the lobes declare at module scope: the sheen's table and functions where a
     draw lights them, and the viewer-facing turn a grid with a front needs (a mesh has it). */
  const lobeDeclarations = `${sheen ? SHEEN_FUNCTIONS_WGSL : ""}${sided && options.mesh === undefined ? FACE_VIEWER_WGSL : ""}`;
  const meshDeclarations =
    lines !== undefined
      ? `${linesStorageWgsl(lines, { prefix: INSTANCED_BINDING_PREFIX, base: INSTANCED_BINDING_BASE }, "params.modelNormal")}${lineInstanceAccessors}`
      : options.mesh === undefined ? "" : instanced === undefined ? meshBindingsWgsl(options.mesh) : `${instancedStorageWgsl(instanced)}${instanceAccessors}${FACE_VIEWER_WGSL}`;
  const vertexStage =
    lines !== undefined
      ? linesVertexWgsl(custom !== undefined, options.lineCoverage === "equal")
      : options.mesh === undefined
      ? surfaceMeshWgsl(pointColor, custom !== undefined, options.sheets === true, gridUv, tangentVarying, terminator)
      : instanced === undefined
        ? meshVertexWgsl(pointColor, options.mesh, custom !== undefined, terminator)
        : meshInstancedVertexWgsl(instanced, custom !== undefined, terminator);
  /* T1983b: GLASS — this generator's vertex stage, light blocks and table walk; the glass's
     own optics, rows and textures; no material. */
  if (glass !== undefined) {
    const glassLights = `${terminator ? TERMINATOR_PATCH_WGSL : ""}${Array.from({ length: lightCount }, (_, index) => lightBlock(index)).join("")}${lightGridLoop}`;
    return {
      wgsl: wgsl`struct SceneParams {
  viewProjection: mat4x4f,
${modelFields}  eye: vec4f,
${GLASS_PARAM_FIELDS}  grid: vec4f,              // cols, rows, wrapU, wrapV
${lightField}${shadowFields}${lightGrid ? LIGHT_GRID_FIELDS_WGSL : ""}};

@group(0) @binding(0) var<uniform> params: SceneParams;
${pointBindings}${shadowBindings}${glassBindingsWgsl(glass)}${meshDeclarations}${lightGrid ? lightGridDeclarationsWgsl() : ""}
${vertexStage}

${glassPyramidWgsl()}
${glassFragmentWgsl(glass, glassLights)}`,
      placed: {},
    };
  }
  const top = wgsl`struct SceneParams {
  viewProjection: mat4x4f,
${modelFields}  eye: vec4f,
  ambientColor: vec4f,      // rgb colour, a = intensity
  baseColor: vec4f,
  specular: vec4f,          // rgb specular colour, w = shininess
  material: vec4f,          // x = metallic, y = roughness, zw reserved
  grid: vec4f,              // cols, rows, wrapU, wrapV
${lines === undefined ? "" : LINES_PARAM_FIELDS}${hair ? `${HAIR_PARAM_FIELDS}${options.hair?.lobes === undefined ? "" : HAIR_LOBES_FIELD}` : ""}${lightField}${shadowFields}${envField}${projectors.fields}${customFields}${lobes === undefined ? "" : lobeFieldsWgsl(lobes)}${lightGrid ? LIGHT_GRID_FIELDS_WGSL : ""}${mirror ? MIRROR_READ_FIELDS : mirrorPass ? MIRROR_PLANE_FIELD : ""}${depthFields}};

@group(0) @binding(0) var<uniform> params: SceneParams;
${mirror ? mirrorReadDeclarationsWgsl() : mirrorPass ? MIRROR_TRAVEL_WGSL : ""}${pointBindings}${mapBindings}${shadowBindings}${envDeclarations}${aoDeclarations}${projectors.bindings}${meshDeclarations}${lightGrid ? lightGridDeclarationsWgsl() : ""}${lobeDeclarations}${customTextures}`;
  const text = wgsl`${top}${customDeclarations}
${vertexStage}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
${lineBody(`${fragmentHead}${depthWrite ?? gbufferWrite ?? `${surfaceLocals}${shading}`}`)}
}`;
  if (custom === undefined) return { wgsl: text, placed: {} };
  const params = advance(endOf(top), customHead);
  return {
    wgsl: text,
    placed: {
      ...(custom.paramsDeclaration === "" ? {} : { params }),
      code: advance(advance(params, customParamsDeclaration), "\n\n"),
    },
  };
}

/**
 * T428(b): the INSTANCES variant — the T299 primitive mesh (quad/box/octahedron from
 * the vertex index, per-instance translate from the SoA position buffer, analytic
 * shape normals) shaded through the same generated material/light block the surface
 * uses. The legacy renderInstances shader stays byte-identical; this serves the scene
 * Render only. Maps are refused upstream for instances (no uv yet), so this generator
 * takes no map options.
 */
/**
 * T725 — the instance PRIMITIVES chunk (quad/box/octahedron from the vertex index,
 * analytic normals), extracted verbatim so the lit generator and the glass generator
 * share one source (§V349). Byte-identical to the pre-extraction inline text.
 */
/**
 * T1063 — exported: interpolated everywhere a shader draws instance shapes (this
 * file's lit/glass/shadow variants, `render-instances`, the scene-preview stock
 * box), because the copies had already diverged once (a local renamed to `sign`,
 * shadowing the WGSL builtin) and a fourth shape added to one copy would render
 * as a box in every other.
 */
export const INSTANCE_SHAPES_WGSL = wgsl`fn quadCorner(v: u32) -> vec2f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return corners[v];
}

fn shapeVertexCount(shape: u32) -> u32 {
  if (shape == 0u) { return 6u; }
  if (shape == 2u) { return 24u; }
  return 36u;
}

fn boxVertex(v: u32) -> vec3f {
  let face = v / 6u;
  let corner = quadCorner(v % 6u);
  let flip = f32(face % 2u) * 2.0 - 1.0;
  let axis = face / 2u;
  if (axis == 0u) { return vec3f(flip, corner.x * flip, corner.y); }
  if (axis == 1u) { return vec3f(corner.x, flip, corner.y * flip); }
  return vec3f(corner.x * flip, corner.y, flip);
}

fn boxNormal(v: u32) -> vec3f {
  let face = v / 6u;
  let flip = f32(face % 2u) * 2.0 - 1.0;
  let axis = face / 2u;
  if (axis == 0u) { return vec3f(flip, 0.0, 0.0); }
  if (axis == 1u) { return vec3f(0.0, flip, 0.0); }
  return vec3f(0.0, 0.0, flip);
}

fn octaVertex(v: u32) -> vec3f {
  let face = v / 3u;
  let sx = f32(face & 1u) * 2.0 - 1.0;
  let sy = f32((face >> 1u) & 1u) * 2.0 - 1.0;
  let sz = f32((face >> 2u) & 1u) * 2.0 - 1.0;
  let corner = v % 3u;
  if (corner == 0u) { return vec3f(sx, 0.0, 0.0); }
  if (corner == 1u) { return vec3f(0.0, sy, 0.0); }
  return vec3f(0.0, 0.0, sz);
}

fn shapeVertex(shape: u32, v: u32) -> vec3f {
  if (shape == 0u) { return vec3f(quadCorner(v), 0.0); }
  if (shape == 2u) { return octaVertex(v); }
  return boxVertex(v);
}

fn shapeNormal(shape: u32, v: u32) -> vec3f {
  if (shape == 0u) { return vec3f(0.0, 0.0, 1.0); }
  if (shape == 2u) {
    let face = v / 3u;
    let sx = f32(face & 1u) * 2.0 - 1.0;
    let sy = f32((face >> 1u) & 1u) * 2.0 - 1.0;
    let sz = f32((face >> 2u) & 1u) * 2.0 - 1.0;
    return normalize(vec3f(sx, sy, sz));
  }
  return boxNormal(v);
}`;

/** T642: the group option both instance generators take — the draw and its shadow. */
export interface SceneGroupOption {
  expression: string;
  binds: ReadonlyArray<{ attribute: string; type: string }>;
}

/** The per-instance gate, emitted identically into the lit draw and the depth pass. */
function groupBlocks(
  group: SceneGroupOption | undefined,
  baseBinding: number,
  gatedReturn: string,
): { bindings: string; declarations: string; gate: string } {
  if (group === undefined) return { bindings: "", declarations: "", gate: "" };
  const bindings = group.binds
    .map(
      (bind, index) =>
        `@group(0) @binding(${baseBinding + index}) var<storage, read> group_${bind.attribute}: array<${bind.type}>;\n`,
    )
    .join("");
  const declarations = `
struct GroupPoint {
${group.binds.map((bind) => `  ${bind.attribute}: ${bind.type},`).join("\n")}
};

fn groupMatch(p: GroupPoint) -> bool {
  return (${group.expression});
}
`;
  const gate = `  var gp: GroupPoint;
${group.binds.map((bind) => `  gp.${bind.attribute} = group_${bind.attribute}[instance];`).join("\n")}
  if (!groupMatch(gp)) {
    /* Excluded: every vertex lands on one clip-space point — zero area, no cost (§V219). */
${gatedReturn}
  }
`;
  return { bindings, declarations, gate };
}

export const sceneInstancesWgsl = generatedOnce("sceneInstancesWgsl", buildSceneInstancesWgsl);
function buildSceneInstancesWgsl(options: {
  /**
   * T2003b: `scatter` (Material · Scatter, billboards only): the draw reads each splat's light
   * from `scatterLights`, which the Scatter pass (`scatterLight`) wrote once a point. Absent,
   * not one byte of the other models' text changes (§V309).
   */
  model: "unlit" | "lambert" | "phong" | "pbr" | "scatter";
  lightCount: number;
  /**
   * T2003b: with model `scatter`, the text is the SCATTER PASS instead of the draw: a compute
   * shader that lights each point ONCE, at its place (the splat's centre): every Light in
   * Single mode (`lightCount`) through a Henyey-Greenstein phase and each casting light's
   * shadow map there (the shadow options), into `scatterLights` (with `sphericalPoints`, the
   * way that light arrives from beside it, unless `evenPoints`). The draw's six vertices and its mirror picture's
   * read it, so a splat is lit once a picture and not once a vertex.
   */
  scatterLight?: boolean;
  /** Camera visibility depth uses the identical ribbon/billboard vertices and coverage. */
  cameraDepth?: boolean;
  /** T478: a vec4f attribute multiplies the base colour per point (the geometry's mapped tint). */
  pointColor?: boolean;
  /**
   * T721: an f32 attribute — or one channel of a float vector — multiplies the instance
   * SCALE per point, exactly as `pointColor` multiplies the base colour. Absent, not one
   * byte of this shader changes (§V309).
   */
  pointScale?: { type: string; channel?: string };
  /** T481: casting light indices — see SceneShadingOptions.shadows. */
  shadows?: ReadonlyArray<number>;
  /** T1285: PCF kernel radius per slot — see SceneShadingOptions.shadowSoftness. */
  shadowSoftness?: ReadonlyArray<number>;
  /** T1438b: extra receiver bias per slot, world units — see SceneShadingOptions.shadowBias. */
  shadowBias?: ReadonlyArray<number>;
  /** T1362b: shadow slots that are point lights (see SceneShadingOptions.pointShadows). */
  pointShadows?: ReadonlyArray<number>;
  /** T1915b: shadow slots that are a spot's one map (see SceneShadingOptions.spotShadows). */
  spotShadows?: ReadonlyArray<number>;
  /** T1915b: light blocks that are a casting spot (see SceneShadingOptions.spotLights). */
  spotLights?: ReadonlyArray<number>;
  /** T482: equirect environment wired — see SceneShadingOptions.environment. */
  environment?: boolean;
  /**
   * T1289 — how many taps the specular cone takes. A KNOB and not a constant, for
   * §T1285's reason: if a bright small light in an environment aliases at high roughness,
   * whoever finds it turns it up rather than editing a shader, and §T1293 gets a real
   * measurement to be gated on rather than an argument.
   */
  environmentTaps?: number;
  /** T1427b: see SceneShadingOptions.environmentPrefiltered. */
  environmentPrefiltered?: boolean;
  /** T624: an occlusion map is bound — see SceneShadingOptions.ambientOcclusion. */
  ambientOcclusion?: boolean;
  /** T704: referenced projectors — see SceneShadingOptions.projectors. */
  projectors?: ReadonlyArray<SceneProjectorOption>;
  /**
   * T642: §V471's selection idiom through the shared camera and depth buffer. The SAME
   * {expression, binds} `resolveGroupPredicate` hands renderPoints (§V349: one
   * resolver, one concept), executed as renderPoints executes it: a per-instance
   * vertex gate that collapses every excluded instance's vertices onto one point —
   * zero area, no discard, no indirect rewrite, no fragment work (§V219). Excluded
   * instances therefore cost `shapeVertexCount` trivial vertex invocations and
   * nothing else, which is why a predicate needed no T481/T624-style pricing (§V605).
   * Each referenced attribute is one storage buffer against the BASELINE 8 per stage.
   */
  group?: SceneGroupOption;
  /**
   * T647: POINTS mode — a camera-facing billboard per point through this same
   * machinery (same lights, same environment, same group gate — §V349: a third path
   * would have been born broken). The quad expands along camera right/up handed in as
   * uniforms, its normal faces the camera (−forward), and it casts NO shadow: a
   * screen-aligned card has no light-facing geometry, so its shadow would be a lie —
   * the scene loop skips points geometries in the depth pass and says so there.
   */
  billboard?: boolean;
  /**
   * T680: BEAM mode — one quad per point, spanning `positions[i]` → `endpoints[i]`,
   * widened along the one axis the camera can see. Same lights, same environment, same
   * group gate, same depth buffer as the other two (§V349, again): the vertex stage is
   * the only thing that differs, and it differs by where the quad's LONG axis comes
   * from — the camera in billboard mode, the DATA here.
   *
   * It casts no shadow for the same reason a billboard does not (§V610): the ribbon
   * turns to face the viewer, so the silhouette a light would see is not the silhouette
   * anything has. The scene loop skips it in the depth pass and says so there.
   */
  beam?: boolean;
  /** T1915b: a draw in the mirror picture — see SceneShadingOptions.mirrorPass. */
  mirrorPass?: boolean;
  /**
   * T723: a vec4f attribute holding a unit QUATERNION turns each instance. Instances
   * only — a billboard faces the camera by construction and a beam takes its axis from
   * its endpoints, so neither has a free frame to orient, and the geometry node refuses
   * both by name rather than binding a buffer nothing could read.
   *
   * The binding lands AFTER the group binds, at the very end of the numbering, because
   * T680 and T721 took the last two holes below the shadow maps. Absent, not one byte of
   * this shader changes (§V309).
   */
  pointOrient?: boolean;
  /**
   * T940b: POINTS mode only — the billboard reads as a tiny SPHERE instead of a card:
   * radial soft coverage (a round splat, not a square) and a lambert term over a sphere
   * normal lit from the azimuth the point's tint ALPHA carries (the kernel writes the
   * direction light actually arrives from — for E13's dust, the beam). Off, not one
   * byte changes (§V309).
   */
  sphericalPoints?: boolean;
  /**
   * T2015b: with `sphericalPoints`, the Geometry's Shade: Even. The coverage is the round one,
   * to the byte, and there is no lit side: not the tint alpha's azimuth, and under Scatter not
   * the way the light arrives (the pass gathers none). Absent, not one byte changes (§V309).
   */
  evenPoints?: boolean;
  /** T1940b: the Render's Shading is Physical (`PHYSICAL_DIFFUSE`). Absent: the text byte for byte. */
  physical?: boolean;
  /**
   * T1983b: GLASS primitives (Quad, Box, Octahedron): the glass draw's own vertex stage (an
   * instance at its point at its Size, as glass instances always were drawn), this
   * generator's light blocks and their shadows, and the glass fragment with each light's GGX
   * lobe. Reads `lightCount` and the shadow options; no other.
   */
  glass?: GlassShaderOptions;
  /**
   * T1992b: the geometry SELECTED its points (`GeometryPayload.selection`): the draw runs
   * only those, and reads each at `visibleSlots[drawn]`, bound last of all. A selecting
   * geometry's draw carries no `group`: the selection already applied it. Absent, not one
   * byte of this shader changes (§V309).
   */
  selected?: boolean;
  /**
   * T1992b: with `selected`, the draw runs more than a card's six vertices a point (the
   * mirror's `spreadArgs`, `SELECT_SPREAD` in the Geometry): the ones past the sixth
   * collapse as a rejected point's do, so the pixels are the six's alone.
   */
  spread?: boolean;
  /**
   * T2001b: SOFT DEPTH, points and beams drawn additively. The coverage is multiplied by
   * saturate((scene depth − own depth) ÷ Soft Depth), both linear view depth along
   * `depthRow`. `map`: the scene depth is the Render's camera depth (`sceneDepthMap`, linear
   * view distance over the far plane, as the Depth output stores it), bound last of all.
   * `plane`: a draw in the mirror picture, which has no depth of its own and is clipped at
   * the plane: the fade is to the plane, along the pixel's ray back toward the viewer (with
   * `mirrorPass`). Absent, not one byte of this shader changes (§V309).
   */
  softDepth?: "map" | "plane";
  /**
   * T2002b: BLEND TRANSPARENT (points and beams). Its opacity a = Opacity (`params.opacity.x`,
   * times `pointOpacity`) times the splat's coverage: its profile and its Soft Depth, not the
   * lit side a spherical splat's colour carries. `accumulate`: the draw into the Render's
   * transparent layer, summed (an additive blend): it returns (colour x w, a x w),
   * w = -ln(1 - a) / a, and with `softDepth: "map"` it hides behind the scene by that map, a
   * hard cut at Soft Depth 0 (the layer has no depth of its own). `over`: the mirror
   * picture's draw, (colour, a), laid over by a premultiplied blend. Absent, not one byte of
   * this shader changes (§V309).
   */
  transparent?: "accumulate" | "over";
  /** T2002b: with `transparent`, an f32 attribute (or one channel of one) multiplies Opacity per point, bound last of all. */
  pointOpacity?: { type: string; channel?: string };
}): EmittedWgsl {
  const diffuseScale = lambertian(options.physical === true);
  const glass = options.glass;
  const pointColor = options.pointColor === true;
  const billboard = options.billboard === true;
  const spherical = options.sphericalPoints === true && billboard;
  /* T2015b: a round splat with a lit side (Shade: Round Lit); Shade: Even is the round coverage alone. */
  const roundLit = spherical && options.evenPoints !== true;
  /* T2003b: the depth sweep shares the vertices and reads no light. */
  const scatter = options.model === "scatter" && options.cameraDepth !== true;
  if (scatter && (!billboard || glass !== undefined)) throw new Error("sceneInstancesWgsl: the Scatter model lights billboards (Geometry Mode: Points) only; the Render refuses it on the rest.");
  const beam = options.beam === true;
  const pointOrient = options.pointOrient === true;
  /* T721: binding 4 is the other half of the hole T680 documented below — 3 took the
     beam's endpoints, 4 takes the per-point size, and the shadow maps still start at 5,
     so nothing existing moves. `scaleAt` is 1.0 when nothing is mapped, which is why an
     unmapped geometry's WGSL is unchanged to the byte. */
  const pointScale = options.pointScale;
  const scaleDeclaration =
    pointScale === undefined
      ? ""
      : `@group(0) @binding(4) var<storage, read> pointScales: array<${pointScale.type}>;\n`;
  const scaleAt =
    pointScale === undefined
      ? "params.instance.x"
      : `(params.instance.x * pointScales[instance]${pointScale.channel === undefined ? "" : `.${pointScale.channel}`})`;
  const lightCount = Math.max(0, Math.floor(options.lightCount));
  const shadows = options.shadows ?? [];
  const shadowSlotOf = (index: number): number => shadows.indexOf(index);
  const pointSlots = new Set(options.pointShadows ?? []);
  const spotSlots = new Set(options.spotShadows ?? []);
  const spotLights = new Set(options.spotLights ?? []);
  const shadowFields = shadows
    .map((index, slot) =>
      (pointSlots.has(slot)
        ? `  shadow${slot}Light: vec4f,\n${[0, 1, 2, 3, 4, 5].map((face) => `  shadow${slot}Face${face}: mat4x4f,\n`).join("")}`
        : `${spotSlots.has(slot) ? `  shadow${slot}Light: vec4f,\n` : ""}  shadow${slot}Matrix: mat4x4f,\n`) + (spotLights.has(index) ? spotLightFields(index) : ""),
    )
    .join("");
  const shadowBindings = shadows
    .map((_, slot) => `@group(0) @binding(${5 + slot}) var shadowMap${slot}: texture_2d<f32>;\n`)
    .join("");
  const environment = options.environment === true && options.model !== "scatter" && lit(options.model);
  /* T1289: the shipped default is 8 — measured enough to read as a blur at roughness 1
     without the cost of a pyramid, and cheap enough that a scene already paying for
     shadows does not notice it. Clamped because a tap count is a loop bound in generated
     WGSL: 0 would silently turn the cone back into the sharp sample this row removed. */
  const envTaps = Math.min(32, Math.max(1, Math.round(options.environmentTaps ?? 8)));
  const envBinding = 5 + shadows.length;
  /* T1427b: the atlas binds right after the sharp map, so every later binding shifts by one
     only when it is on. */
  const prefiltered = environment && options.environmentPrefiltered === true;
  const envDeclarations = environment
    ? `@group(0) @binding(${envBinding}) var environmentMap: texture_2d<f32>;\n${ENV_SAMPLE_WGSL}${prefiltered ? envPrefilteredLookupWgsl(envBinding + 1) : ENV_CONE_WGSL(envTaps)}`
    : "";
  const envField = environment ? "  environment: vec4f,   // x = intensity\n" : "";
  /* T624 — see the surface generator: bound after the environment, ambient and
     environment only, byte-identical when absent. */
  /* T2003b: a puff is not a surface the opaque scene's occlusion map describes. */
  const ambientOcclusion = options.ambientOcclusion === true && options.model !== "unlit" && options.model !== "scatter";
  const aoBinding = envBinding + (environment ? 1 : 0) + (prefiltered ? 1 : 0);
  const aoDeclarations = ambientOcclusion
    ? `@group(0) @binding(${aoBinding}) var occlusionMap: texture_2d<f32>;\n`
    : "";
  const aoTerm = ambientOcclusion ? " * occlusion" : "";
  /* T704: projector textures after the AO map — see the surface generator. */
  const projectors = projectorBlocks(
    /* T2003b: a projector lights a surface by its texture there; the Render says a puff takes none. */
    options.model === "unlit" || options.model === "scatter" ? [] : options.projectors ?? [],
    aoBinding + (ambientOcclusion ? 1 : 0),
    options.physical === true,
  );
  /* T642: the group binds come last in the numbering, after every optional texture. */
  const groupBinding = aoBinding + (ambientOcclusion ? 1 : 0) + projectors.bindingCount;
  const gatedReturn = `    var gated: VertexOut;
    gated.position = vec4f(2.0, 2.0, 2.0, 1.0);
    gated.normal = vec3f(0.0, 0.0, 1.0);
    gated.world = vec3f(0.0);
    gated.tint = vec4f(0.0);
    return gated;`;
  const group = groupBlocks(options.group, groupBinding, gatedReturn);
  /* T723: after the group binds, which are themselves last — the two holes below the
     shadow maps went to T680's endpoints and T721's sizes. */
  const orientDeclaration = pointOrient
    ? `@group(0) @binding(${groupBinding + (options.group?.binds.length ?? 0)}) var<storage, read> pointOrients: array<vec4f>;\n`
    : "";
  /* T1992b: the selected slots, after everything: the drawn index names a slot through them. */
  const selected = options.selected === true;
  const selectedDeclaration = selected
    ? `@group(0) @binding(${groupBinding + (options.group?.binds.length ?? 0) + (pointOrient ? 1 : 0)}) var<storage, read> visibleSlots: array<u32>;\n`
    : "";
  /* T2001b: the scene's camera depth, after everything. */
  const softDepth = options.cameraDepth === true ? undefined : options.softDepth;
  const softDepthDeclaration =
    softDepth === "map"
      ? `@group(0) @binding(${groupBinding + (options.group?.binds.length ?? 0) + (pointOrient ? 1 : 0) + (selected ? 1 : 0)}) var sceneDepthMap: texture_2d<f32>;\n`
      : "";
  const softDepthField =
    softDepth === undefined
      ? ""
      : softDepth === "map"
        ? "  depthRow: vec4f,          // T2001b: dot(depthRow, vec4f(world, 1)) = view depth\n  softDepth: vec4f,         // x = Soft Depth (world units), y = the depth map's far plane, z = its texels per pixel of this target\n"
        : "  depthRow: vec4f,          // T2001b: dot(depthRow, vec4f(world, 1)) = view depth\n  softDepth: vec4f,         // x = Soft Depth (world units), y = 1 for an orthographic camera\n";
  /* T2002b: the transparent draw's opacity, per point, after everything (the scene depth too). */
  const transparent = options.cameraDepth === true ? undefined : options.transparent;
  const pointOpacity = transparent === undefined ? undefined : options.pointOpacity;
  const opacityDeclaration =
    pointOpacity === undefined
      ? ""
      : `@group(0) @binding(${groupBinding + (options.group?.binds.length ?? 0) + (pointOrient ? 1 : 0) + (selected ? 1 : 0) + (softDepth === "map" ? 1 : 0)}) var<storage, read> pointOpacities: array<${pointOpacity.type}>;\n`;
  const opacityField = transparent === undefined ? "" : "  opacity: vec4f,           // T2002b: x = Opacity\n";
  /* T2003b: the Scatter pass's light, after everything (the opacities too). */
  const scatterDeclaration = scatter
    ? `@group(0) @binding(${groupBinding + (options.group?.binds.length ?? 0) + (pointOrient ? 1 : 0) + (selected ? 1 : 0) + (softDepth === "map" ? 1 : 0) + (pointOpacity === undefined ? 0 : 1)}) var<storage, read> scatterLights: array<vec4f>;\n`
    : "";
  const opacityVarying = transparent === undefined ? "" : "  /* T2002b: the point's Opacity, one value a splat. */\n  @location(4) @interpolate(flat) opacity: f32,\n";
  const opacityOut =
    transparent === undefined
      ? ""
      : `  out.opacity = params.opacity.x${pointOpacity === undefined ? "" : ` * pointOpacities[instance]${pointOpacity.channel === undefined ? "" : `.${pointOpacity.channel}`}`};\n`;
  /* The scene depth behind this fragment, from the map; or, in the mirror picture, the depth
     where this pixel's ray back toward the viewer (toward the mirrored eye; along the view for
     an orthographic camera) crosses the plane, which is IN FRONT of the fragment there.
     T2002b: a transparent draw keeps the fade apart (its opacity takes it too), and into the
     layer, which has no depth, Soft Depth 0 is the hard cut. */
  const softDepthBlock =
    softDepth === undefined
      ? ""
      : `  /* T2001b: SOFT DEPTH — the coverage rises from 0 where the draw meets the scene. */
  let softOwn = dot(params.depthRow, vec4f(input.world, 1.0));
${
  softDepth === "map"
    ? `  let softScene = textureLoad(sceneDepthMap, vec2i(input.position.xy * params.softDepth.z), 0).r * params.softDepth.y;
${
  transparent === undefined
    ? "  cover = cover * clamp((softScene - softOwn) / params.softDepth.x, 0.0, 1.0);\n"
    : "  let softFade = select(select(0.0, 1.0, softOwn < softScene), clamp((softScene - softOwn) / params.softDepth.x, 0.0, 1.0), params.softDepth.x > 0.0);\n  cover = cover * softFade;\n"
}`
    : `  let softToEye = select(normalize(params.eye.xyz - input.world), -params.depthRow.xyz, params.softDepth.y > 0.5);
  let softHeight = max(dot(params.mirrorPlane.xyz, input.world) + params.mirrorPlane.w, 0.0);
  let softTravel = softHeight / max(-dot(params.mirrorPlane.xyz, softToEye), 1e-4);
  let softPlane = dot(params.depthRow, vec4f(input.world + softToEye * softTravel, 1.0));
${
  transparent === undefined
    ? "  cover = cover * clamp((softOwn - softPlane) / params.softDepth.x, 0.0, 1.0);\n"
    : "  let softFade = clamp((softOwn - softPlane) / params.softDepth.x, 0.0, 1.0);\n  cover = cover * softFade;\n"
}`
}`;
  /* T2002b: what a transparent fragment returns, for its colour (premultiplied by its coverage). */
  const transparentReturn = (rgb: string): string => {
    const opacity = `  let opacity = clamp(input.opacity * shapeCover${softDepth === undefined ? "" : " * softFade"}, 0.0, 1.0);\n`;
    return transparent === "over"
      ? `${opacity}  return vec4f(${rgb}, opacity);`
      : `${opacity}  /* -ln(1 - a) / a, 1 + a/2 near 0 (its series), and 1 at a = 0: an opacity of 0 adds its colour and hides nothing. */
  let weight = select(-log(max(1.0 - opacity, 1e-7)) / opacity, 1.0 + 0.5 * opacity, opacity < 1e-3);
  return vec4f(${rgb} * weight, opacity * weight);`;
  };
  /**
   * Rotating a vector by a UNIT quaternion, Rodrigues form: two cross products, no
   * matrix and no trig. Right-handed and ACTIVE — q = (0, 0, sin45, cos45) is a +90°
   * turn about +Z and carries +X to +Y, which is the domain fact `scene-orient.gpu.test`
   * pins rather than re-deriving here (§V683: a gate that recomputes the author's own
   * arithmetic agrees with an inverted sign as happily as with a correct one).
   */
  const quaternionHelper = pointOrient
    ? `
fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`
    : "";
  const envTerm = environment
    ? `  let envColor = ${prefiltered ? "sampleEnvironmentPrefiltered" : "sampleEnvironmentCone"}(reflect(-viewDir, normal), params.material.y * params.material.y);
${FRESNEL_WGSL}  lit += envColor * params.specular.rgb * envFresnel * params.environment.x${aoTerm};
${prefiltered ? IRRADIANCE_PREFILTERED_WGSL : IRRADIANCE_WGSL}  lit += irradiance * albedo.rgb * (1.0 - envFresnel) * (1.0 - params.material.x) * params.environment.x${aoTerm};
`
    : "";
  /* T1285: the same text the surface generator emits, from the same function (§V349).
     T2003b: `place` is where the light is looked for: the fragment, or a splat's centre. */
  const shadowFactor = (index: number, place = "input.world"): string => {
    const slot = shadowSlotOf(index);
    if (slot < 0) return "";
    return pointSlots.has(slot)
      ? pointShadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, undefined, place)
      : spotSlots.has(slot)
      ? spotShadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, undefined, place)
      : shadowFactorWgsl(slot, options.shadowSoftness?.[slot] ?? 0, options.shadowBias?.[slot] ?? 0, undefined, place);
  };
  const lightField = Array.from({ length: lightCount }, (_, index) =>
    `  light${index}Meta: vec4f,\n  light${index}Color: vec4f,\n  light${index}Vector: vec4f,\n`,
  ).join("");
  const lightGuard = lightGuardWgsl(lightCount);
  const lightBlock = (index: number): string => `  {
    let lightMeta = params.light${index}Meta;
    let lightColor = params.light${index}Color;
    let lightVector = params.light${index}Vector;
${lightGuard.open}    var toLight: vec3f;
    var attenuation = 1.0;
    if (lightMeta.x < 0.5) {
      toLight = normalize(-lightVector.xyz);
    } else {
      let offset = lightVector.xyz - input.world;
      let distance = max(length(offset), 1e-4);
      toLight = offset / distance;
${POINT_FALLOFF_WGSL}${spotLights.has(index) ? spotConeWgsl(index) : ""}    }
${
  /* T1983b: glass reflects a light from the side the camera sees (its normal faces the camera). */
  glass !== undefined ? "    let lambert = max(dot(normal, toLight), 0.0);\n" : "    let lambert = abs(dot(normal, toLight));\n"
}${shadowFactor(index)}    let radiance = lightColor.rgb * lightMeta.y * attenuation${shadowSlotOf(index) >= 0 ? " * shadow" : ""}${glass !== undefined ? " * sign(lambert)" : ""};
${
  glass !== undefined
    ? GLASS_LIGHT_WGSL
    : options.model === "pbr"
    ? ggxSpecularWgsl("params.material.y") +
      /* The diffuse half, AFTER the lobe so it can read `fresnel`: energy the facets sent
         back specularly is not available to the body of the material, and a metal has no
         diffuse lobe at all. This is the line that makes `metallic` a physical quantity
         per light rather than a tint (T1284). */
      `    lit += albedo.rgb * radiance * lambert * (vec3f(1.0) - fresnel) * (1.0 - params.material.x)${diffuseScale};
`
    : `    lit += albedo.rgb * radiance * lambert${diffuseScale};
` +
      (options.model === "phong"
        ? `    let halfway = normalize(toLight + viewDir);
    let gloss = max(2.0, params.specular.w * (1.0 - params.material.y));
    let highlight = pow(abs(dot(normal, halfway)), gloss);
    lit += params.specular.rgb * radiance * highlight${diffuseScale};
`
        : "")
}${lightGuard.close}  }
`;
  /**
   * T2003b — THE SCATTER MODEL: the light a puff sends toward the eye, worked out ONCE at its
   * centre. Each Light in Single mode as every block reads it (its kind, falloff, range and a
   * casting spot's cone), through its shadow map at the centre, times the Henyey-Greenstein
   * phase normalised to average 1 over the sphere, (1 − g²) ÷ (1 + g² − 2g cos θ)^1.5, where
   * cos θ = (the way the light travels) · (the way to the eye); then the ambient, which a phase
   * that averages 1 scatters unchanged. Physical shading puts its ÷ π on each light's term, the
   * Lambertian card's (T1940b). A volume has no slope, so the lookups' bias is the least a
   * receiver takes (`lambert` 1). Density multiplies the sum; `scatter.x` is g.
   *
   * With Spherical (Shade: Round Lit), it also gathers the way the light arrives from (`toward`: each light's way,
   * weighted by the luminance it gives), which the vertex stage hands the fragments as seen on
   * screen: the mote's lit side, where a stock material reads a kernel's azimuth off the tint.
   */
  const scatterBlock = (index: number): string => `  {
    let lightMeta = params.light${index}Meta;
    let lightColor = params.light${index}Color;
    let lightVector = params.light${index}Vector;
${lightGuard.open}    var toLight: vec3f;
    var attenuation = 1.0;
    if (lightMeta.x < 0.5) {
      toLight = normalize(-lightVector.xyz);
    } else {
      let offset = lightVector.xyz - centre;
      let distance = max(length(offset), 1e-4);
      toLight = offset / distance;
${POINT_FALLOFF_WGSL}${spotLights.has(index) ? spotConeWgsl(index) : ""}    }
${shadowSlotOf(index) >= 0 ? `    let lambert = 1.0;\n${shadowFactor(index, "centre")}` : ""}    let radiance = lightColor.rgb * lightMeta.y * attenuation${shadowSlotOf(index) >= 0 ? " * shadow" : ""};
    let phaseDen = max(1.0 + g2 - 2.0 * g * dot(-toLight, viewDir), 1e-6);
${
  roundLit
    ? `    let term = radiance * ((1.0 - g2) / (phaseDen * sqrt(phaseDen)))${diffuseScale};
    scattered += term;
    *toward += toLight * dot(term, vec3f(0.2126, 0.7152, 0.0722));
`
    : `    scattered += radiance * ((1.0 - g2) / (phaseDen * sqrt(phaseDen)))${diffuseScale};
`
}${lightGuard.close}  }
`;
  const scatterFunction = scatter && options.scatterLight === true
    ? `
fn scatterAt(centre: vec3f${roundLit ? ", toward: ptr<function, vec3f>" : ""}) -> vec3f {
  let viewDir = normalize(params.eye.xyz - centre);
  let g = params.scatter.x;
  let g2 = g * g;
  var scattered = params.ambientColor.rgb * params.ambientColor.a;
${Array.from({ length: lightCount }, (_, index) => scatterBlock(index)).join("")}  return scattered * params.scatter.y;
}
`
    : "";
  /* T2003b: the Scatter pass: each point's light, once, where it is. */
  if (scatterFunction !== "") {
    return wgsl`struct SceneParams {
  eye: vec4f,
  ambientColor: vec4f,
${lightField}${shadowFields}${SCATTER_PASS_FIELDS}};

@group(0) @binding(0) var<uniform> params: SceneParams;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
@group(0) @binding(2) var<storage, read_write> scatterLights: array<vec4f>;
${shadowBindings}${scatterFunction}
@compute @workgroup_size(${SCATTER_WORKGROUP})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.x;
  if (index >= params.points) { return; }
${
  roundLit
    ? `  var toward = vec3f(0.0);
  scatterLights[2u * index] = vec4f(scatterAt(positions[index], &toward), 0.0);
  scatterLights[2u * index + 1u] = vec4f(toward, 0.0);`
    : "  scatterLights[index] = vec4f(scatterAt(positions[index]), 0.0);"
}
}`;
  }
  /* T1983b: GLASS primitives — the glass draw's own vertex stage, these light blocks. */
  if (glass !== undefined) {
    return wgsl`struct SceneParams {
  viewProjection: mat4x4f,
  eye: vec4f,
${GLASS_PARAM_FIELDS}  instance: vec4f,          // x = scale, y = shape (0 quad, 1 box, 2 octahedron)
${lightField}${shadowFields}};

@group(0) @binding(0) var<uniform> params: SceneParams;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
${shadowBindings}${glassBindingsWgsl(glass)}struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
};

${INSTANCE_SHAPES_WGSL}

@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> VertexOut {
  let shape = u32(params.instance.y);
  let count = shapeVertexCount(shape);
  let v = min(vertex, count - 1u);
  let world = shapeVertex(shape, v) * params.instance.x + positions[instance];
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = shapeNormal(shape, v);
  out.world = world;
  return out;
}

${glassPyramidWgsl()}
${glassFragmentWgsl(glass, Array.from({ length: lightCount }, (_, index) => lightBlock(index)).join(""))}`;
  }
  const needsViewDir = lightCount > 0 || environment;
  const aoLookup = ambientOcclusion
    ? `  let occlusion = textureLoad(occlusionMap, vec2i(input.position.xy), 0).r;\n`
    : "";
  const alphaOut = options.mirrorPass === true ? "mirrorTravel(input.world)" : "albedo.a * cover";
  const finish = (rgb: string): string => (transparent === undefined ? `  return vec4f(${rgb}, ${alphaOut});` : transparentReturn(rgb));
  const shading =
    options.model === "unlit"
      ? finish("albedo.rgb * cover")
      : scatter
      ? /* T2003b: the light the Scatter pass found at its centre, in this point's colour, and its own glow. */
        finish(`(albedo.rgb * input.scatter${roundLit ? " * litSide" : ""} + params.emission.rgb * input.tint.rgb) * cover`)
      : `${aoLookup}  let ambient = params.ambientColor.rgb * params.ambientColor.a${aoTerm};
  var lit = albedo.rgb * ambient;
${
  !needsViewDir
    ? ""
    : `  let viewDir = normalize(params.eye.xyz - input.world);
${Array.from({ length: lightCount }, (_, index) => lightBlock(index)).join("")}`
}${projectors.term}${envTerm}${finish("lit * cover")}`;

  return wgsl`struct SceneParams {
  viewProjection: mat4x4f,
  eye: vec4f,
  ambientColor: vec4f,
  baseColor: vec4f,
  specular: vec4f,
  material: vec4f,
  instance: vec4f,          // x = scale (beam: HALF-WIDTH), y = shape (0 quad, 1 box, 2 octahedron), z = beam taper, w = soft profile (T917)
${billboard ? "  billboardRight: vec4f,\n  billboardUp: vec4f,\n" : ""}${lightField}${shadowFields}${envField}${projectors.fields}${options.mirrorPass === true ? MIRROR_PLANE_FIELD : ""}${options.cameraDepth ? "  depthRow: vec4f,\n  depthRange: vec4f,\n" : ""}${softDepthField}${opacityField}${scatter ? SCATTER_DRAW_FIELDS : ""}};

@group(0) @binding(0) var<uniform> params: SceneParams;
${options.mirrorPass === true ? MIRROR_TRAVEL_WGSL : ""}@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
${pointColor ? "@group(0) @binding(2) var<storage, read> pointColors: array<vec4f>;\n" : ""}${
    /* T680: bindings 3 and 4 have always been free here — the shadow maps start at 5 and
       everything optional is numbered after them — so the beam's second position buffer
       lands in a hole rather than shifting a single existing slot. T721 took the other
       one for the per-point size. */
    beam ? "@group(0) @binding(3) var<storage, read> endpoints: array<vec3f>;\n" : ""
  }${scaleDeclaration}${shadowBindings}${envDeclarations}${aoDeclarations}${projectors.bindings}${group.bindings}${orientDeclaration}${selectedDeclaration}${softDepthDeclaration}${opacityDeclaration}${scatterDeclaration}
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
  @location(2) tint: vec4f,
  /* T917: the primitive's own local coordinate — x is the ACROSS axis (−1..1, beam side /
     billboard corner), y the ALONG one. What the soft profile falls off over; solid
     shapes carry zero and are untouched. */
  @location(3) profile: vec2f,
${opacityVarying}${scatter ? `${SCATTER_VARYING}${roundLit ? SCATTER_LIT_FROM_VARYING : ""}` : ""}};
${group.declarations}

${INSTANCE_SHAPES_WGSL}
${quaternionHelper}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) ${selected ? "drawn" : "instance"}: u32) -> VertexOut {
${selected ? "  let instance = visibleSlots[drawn];\n" : ""}${selected && options.spread === true ? `  if (vertex >= 6u) {\n${gatedReturn}\n  }\n` : ""}${group.gate}${
    beam
      ? `  /* T680: corner.y picks the END (−1 = origin, +1 = endpoint), corner.x the SIDE.
     The width axis is the one direction perpendicular to the beam that the camera can
     actually see — cross(axis, toEye) — so the ribbon turns with the viewer about its
     own length and never goes edge-on and vanishes. */
  let corner = quadCorner(min(vertex, 5u));
  let a = positions[instance];
  let b = endpoints[instance];
  let axis = b - a;
  let along = mix(a, b, corner.y * 0.5 + 0.5);
  let across = cross(axis, params.eye.xyz - along);
  let acrossLen = length(across);
  /* Exactly end-on, or a zero-length beam: divide by nothing and fall back to a fixed
     axis. A zero-length beam still collapses to zero AREA — both ends land on the same
     point — which is the honest reading of a ray that never travelled. */
  let side = select(across / max(acrossLen, 1e-6), vec3f(1.0, 0.0, 0.0), acrossLen < 1e-6);
  /* z = TAPER: the share of the width the beam keeps at its ORIGIN. At 1 this is a
     parallel-sided ribbon; below it the near end pinches, which is both what a divergent
     beam does and the only thing that stops N beams sharing one origin from fusing into a
     solid wedge there. */
  let widthAt = mix(params.instance.z, 1.0, corner.y * 0.5 + 0.5);
  let world = along + side * corner.x * ${scaleAt} * widthAt;
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  /* Perpendicular to the width AND to the length, which for this width axis is the
     component of the view vector across the beam: the ribbon faces the camera. */
  out.normal = normalize(cross(side, axis));
  out.world = world;
  out.tint = ${pointColor ? "pointColors[instance]" : "vec4f(1.0)"};
  out.profile = corner;
${opacityOut}  return out;`
      : billboard
      ? `  let corner = quadCorner(min(vertex, 5u));
  let world = positions[instance]
    + (params.billboardRight.xyz * corner.x + params.billboardUp.xyz * corner.y) * ${scaleAt};
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  /* r × u = −forward for an orthonormal camera basis: the card faces the camera. */
  out.normal = normalize(cross(params.billboardRight.xyz, params.billboardUp.xyz));
  out.world = world;
  out.tint = ${pointColor ? "pointColors[instance]" : "vec4f(1.0)"};
  out.profile = corner;
${opacityOut}${
          !scatter
            ? ""
            : roundLit
              ? /* T2015b: over the way's own length, so `litFrom`'s length is the share of it that lies across the screen. */
                "  out.scatter = scatterLights[2u * instance].rgb;\n  let toward = scatterLights[2u * instance + 1u].xyz;\n  out.litFrom = vec2f(dot(toward, params.billboardRight.xyz), dot(toward, params.billboardUp.xyz)) / max(length(toward), 1e-30);\n"
              : "  out.scatter = scatterLights[instance].rgb;\n"
        }  return out;`
      : `  let shape = u32(params.instance.y);
  let count = shapeVertexCount(shape);
  let v = min(vertex, count - 1u);
${
          pointOrient
            ? `  /* T723: the primitive turns, AND SO DOES ITS NORMAL. Rotating only the positions
     is the fault this generator would otherwise ship: a box turned ninety degrees would
     be shaded for the way up it no longer has — every face taking the light meant for
     another one. Invisible on a flat-lit scene, glaring under a key light, and not a
     thing a still frame of an unlit example can see. */
  let turn = pointOrients[instance];
  let local = qrot(turn, shapeVertex(shape, v) * ${scaleAt});
  let world = local + positions[instance];
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = qrot(turn, shapeNormal(shape, v));`
            : `  let local = shapeVertex(shape, v) * ${scaleAt};
  let world = local + positions[instance];
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(world, 1.0);
  out.normal = shapeNormal(shape, v);`
        }
  out.world = world;
  out.tint = ${pointColor ? "pointColors[instance]" : "vec4f(1.0)"};
  out.profile = vec2f(0.0);
${opacityOut}  return out;`
  }
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  let normal = normalize(input.normal);
  let albedo = params.baseColor * input.tint;
  /* T917: SOFT PROFILE — §T845's AA-disc formula on the ribbon's cross axis. soft = 0 is
     coverage 1 everywhere: today's hard quad, bit-identical. Above 0 the edge falls off
     over that share of the half-width, and the COLOUR carries the coverage (premultiplied)
     so an additive draw sums light and never fringes. */
  let soft = params.instance.w;
${
    roundLit
      ? `  /* T940b: a round splat with a lit and an unlit side. */
  let r2d = length(input.profile);
  var cover = ${ROUND_COVER_WGSL};
${options.cameraDepth === true ? "" : ROUND_DISCARD_WGSL}${transparent === undefined ? "" : "  let shapeCover = cover;\n"}${
        scatter
          ? `  let sphereN = vec3f(input.profile, sqrt(max(0.0, 1.0 - dot(input.profile, input.profile))));
  /* T2003b: lit from the side its lights arrive from at its centre, as the screen sees it.
     T2015b: by the share of that way that lies across the screen (the length of litFrom), so
     light from straight in front or behind (or none) lights it evenly and the side fades in as
     the light turns across. The light it scatters has the side; its own glow does not. */
  let litShare = min(length(input.litFrom), 1.0);
  let sphereL = normalize(vec3f(input.litFrom / max(litShare, 1e-6), 0.55));
  let litSide = mix(1.0, 0.25 + 0.75 * max(dot(sphereN, sphereL), 0.0), litShare);
`
          : `  let sphereN = vec3f(input.profile, sqrt(max(0.0, 1.0 - dot(input.profile, input.profile))));
  /* The alpha is a NORMALIZED azimuth (0..1 = -PI..PI) — the colour pipeline clamps
     alpha to unit range, so the angle rides inside it and rescales here. */
  let litFrom = input.tint.a * 6.28318530717958647692 - 3.14159265358979323846;
  let sphereL = normalize(vec3f(cos(litFrom), sin(litFrom), 0.55));
  cover = cover * (0.25 + 0.75 * max(dot(sphereN, sphereL), 0.0));
`
      }`
      : spherical
      ? `  /* T2015b: a round splat, the same on every side (Shade: Even). */
  let r2d = length(input.profile);
  ${softDepth === undefined ? "let" : "var"} cover = ${ROUND_COVER_WGSL};
${options.cameraDepth === true ? "" : ROUND_DISCARD_WGSL}${transparent === undefined ? "" : "  let shapeCover = cover;\n"}`
      : `  ${softDepth === undefined ? "let" : "var"} cover = select(1.0, clamp((1.0 - abs(input.profile.x)) / max(soft, 1e-4), 0.0, 1.0), soft > 0.0);
${transparent === undefined ? "" : "  let shapeCover = cover;\n"}`
  }${softDepthBlock}${options.cameraDepth ? `  if (cover <= 0.0) { discard; }
  let depth = clamp(dot(params.depthRow, vec4f(input.world, 1.0)) / params.depthRange.x, 0.0, 1.0);
  return vec4f(depth, 0.0, 0.0, 1.0);` : shading}
}`;
}


/**
 * T481: the SHADOW pass shaders — the scene's own analytic vertex generation with the
 * shading stripped, drawing LIGHT-SPACE CLIP DEPTH into an r32float colour target.
 * Not the depth aspect: binding one as a texture would be new resource plumbing, and
 * r32float is renderable everywhere with the float32-filterable compile gate already
 * standing (we read it with textureLoad, so even that gate never fires).
 *
 * The far plate (`SHADOW_CLEAR_WGSL`) paints depth 1.0 across the target first, the
 * same way the render's backdrop paints its background (T444): a cleared shadow map
 * must read "nothing here", and the target's own clear colour is not ours to choose.
 */
export const SHADOW_CLEAR_WGSL = wgsl`@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.9999, 1.0);
}
@fragment
fn fs() -> @location(0) vec4f { return vec4f(1.0, 0.0, 0.0, 1.0); }`;

/**
 * T624: the same depth-only draw serves the AO prepass. `linearDepth` swaps the stored
 * value from LIGHT-SPACE CLIP DEPTH to LINEAR VIEW DISTANCE over the far plane — one
 * extra uniform row and one changed expression, so the grid/primitive vertex arithmetic
 * has exactly one implementation rather than a shadow copy and an AO copy that drift.
 * `dot(depthRow, vec4f(world, 1))` is affine in world position, so interpolating it
 * across a triangle is exact. Absent, the emitted text is byte-identical (§V309).
 */
export interface DepthPassOptions {
  readonly linearDepth?: boolean;
  /**
   * T704: store FRAGMENT-Z (`input.position.z` — clip z ÷ w, done by the rasterizer)
   * instead of the interpolated clip z. For the ortho shadow matrices w is 1 and the
   * two are identical; a PROJECTOR's frustum is perspective, where undivided clip z is
   * not a depth at all. The read side does the matching divide (`pc.xyz / pc.w`).
   */
  readonly perspective?: boolean;
  /** T1587b: the grid is several sheets (the surface chunk's `sheets`). Grid sweeps only. */
  readonly sheets?: boolean;
}

/** The surface mesh from the light's view — grid arithmetic identical to the lit draw. */
export const shadowSurfaceWgsl = generatedOnce("shadowSurfaceWgsl", buildShadowSurfaceWgsl);
function buildShadowSurfaceWgsl(options: DepthPassOptions = {}): EmittedWgsl {
  const linear = options.linearDepth === true;
  /* T1587b: several sheets, by the lit chunk's own pieces (`GRID_SHEET_WGSL`). */
  const sheets = options.sheets === true;
  const cell = sheets ? "cell" : "quad";
  const depthExpr = linear
    ? `dot(params.depthRow, vec4f(world, 1.0)) / max(params.depthRange.x, 1e-6)`
    : `clip.z`;
  const linearFields = linear
    ? `  depthRow: vec4f,         // dot(depthRow, vec4f(world,1)) = linear view distance
  depthRange: vec4f,       // x = far plane
`
    : "";
  return wgsl`struct ShadowParams {
  lightViewProjection: mat4x4f,
  model: mat4x4f,           // T1588b: the object transform
  grid: vec4f,              // cols, rows, wrapU, wrapV
${linearFields}};

@group(0) @binding(0) var<uniform> params: ShadowParams;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;

fn cellCorner(v: u32) -> vec2u {
  var corners = array<vec2u, 6>(
    vec2u(0u, 0u), vec2u(1u, 0u), vec2u(0u, 1u),
    vec2u(0u, 1u), vec2u(1u, 0u), vec2u(1u, 1u),
  );
  return corners[v];
}

${sheets ? GRID_SHEET_WGSL.declaration : ""}fn gridPosition(gx: u32, gy: u32) -> vec3f {
  let cols = u32(params.grid.x);
  let rows = u32(params.grid.y);
  let px = select(gx, gx % cols, params.grid.z > 0.5);
  let py = select(gy, gy % rows, params.grid.w > 0.5);
  return positions[${sheets ? GRID_SHEET_WGSL.row("py") : "py"} * cols + px];
}

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) depth: f32,
};

@vertex
fn vs(@builtin(vertex_index) vertex: u32) -> VertexOut {
  let cols = u32(params.grid.x);
  let wrapU = params.grid.z > 0.5;
  let cellsU = select(cols - 1u, cols, wrapU);
  let quad = vertex / 6u;
  let corner = cellCorner(vertex % 6u);
${sheets ? GRID_SHEET_WGSL.cell("select(u32(params.grid.y) - 1u, u32(params.grid.y), params.grid.w > 0.5)") : ""}  let gx = (${cell} % cellsU) + corner.x;
  let gy = (${cell} / cellsU) + corner.y;
  let world = (params.model * vec4f(gridPosition(gx, gy), 1.0)).xyz;
  let clip = params.lightViewProjection * vec4f(world, 1.0);
  var out: VertexOut;
  out.position = clip;
  out.depth = ${depthExpr};
  return out;
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  return vec4f(${options.perspective === true ? "input.position.z" : "input.depth"}, 0.0, 0.0, 1.0);
}`;
}

/**
 * T1353b — the indexed mesh from the light's (or the camera's) view: the same depth
 * contract as `shadowSurfaceWgsl`, with positions pulled through the index list. Shares
 * the MESH_BINDINGS slot for indices, so the draw's buffer list is the lit draw's prefix.
 */
export const shadowMeshWgsl = generatedOnce("shadowMeshWgsl", buildShadowMeshWgsl);
function buildShadowMeshWgsl(
  options: DepthPassOptions & {
    /**
     * T1581b: the mesh is drawn once per instance, placed by its record — the lit draw's
     * own placement, so a shadow is cast by exactly the shape that is in the picture.
     */
    readonly instanced?: Pick<SceneInstancedOption, "groups" | "position" | "record">;
  } = {},
): EmittedWgsl {
  const linear = options.linearDepth === true;
  const instanced = options.instanced;
  const depthExpr = linear ? `dot(params.depthRow, vec4f(world, 1.0)) / max(params.depthRange.x, 1e-6)` : `clip.z`;
  const linearFields = linear
    ? `  depthRow: vec4f,         // dot(depthRow, vec4f(world,1)) = linear view distance
  depthRange: vec4f,       // x = far plane
`
    : "";
  const storage =
    instanced === undefined
      ? `@group(0) @binding(1) var<storage, read> positions: array<vec3f>;\n@group(0) @binding(${MESH_BINDINGS.indices}) var<storage, read> meshIndices: array<u32>;\n`
      : instancedStorageWgsl(instanced);
  const place =
    instanced === undefined
      ? "  let world = (params.model * vec4f(positions[meshIndices[vertex]], 1.0)).xyz;"
      : `${RECORD_PLACE_WGSL}\n  let local = vec4f(meshPositionAt(meshIndices[vertex]), 1.0);\n  let world = vec3f(dot(r0, local), dot(r1, local), dot(r2, local));`;
  return wgsl`struct ShadowParams {
  lightViewProjection: mat4x4f,
${instanced === undefined ? "  model: mat4x4f,           // T1588b: the object transform\n" : ""}${linearFields}};

@group(0) @binding(0) var<uniform> params: ShadowParams;
${storage}
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) depth: f32,
};

@vertex
fn vs(@builtin(vertex_index) vertex: u32${instanced === undefined ? "" : ", @builtin(instance_index) drawn: u32"}) -> VertexOut {
${place}
  let clip = params.lightViewProjection * vec4f(world, 1.0);
  var out: VertexOut;
  out.position = clip;
  out.depth = ${depthExpr};
  return out;
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  return vec4f(${options.perspective === true ? "input.position.z" : "input.depth"}, 0.0, 0.0, 1.0);
}`;
}

/**
 * T1889b — LINES in a depth sweep: the lit draw's own representation and visibility texts
 * (`scene-lines.wgsl.ts`), so what a sweep sees is the line the picture has. The ribbon
 * faces the sweep's VIEWER (`params.viewer`): the camera in the Depth output and the
 * occlusion prepass, the light in a shadow sweep, because a line stands in for a cylinder
 * and a cylinder has the same silhouette from every side. Its floor is in the sweep's own
 * pixels (`line.z`), and in a light's sweep (`casters`) a line thinner than a texel casts
 * by its share of one. The anchors `cubeShadowVariant` rewrites are the other generators'.
 */
export const shadowLinesWgsl = generatedOnce("shadowLinesWgsl", buildShadowLinesWgsl);
function buildShadowLinesWgsl(
  options: DepthPassOptions & {
    readonly lines: SceneLinesOption;
    /** A LIGHT's sweep (a shadow map, the Light Depth output, a projector's occlusion): thin lines cast by their share of a texel. */
    readonly casters?: boolean;
  },
): EmittedWgsl {
  const linear = options.linearDepth === true;
  const casters = options.casters === true;
  const depthExpr = linear ? `dot(params.depthRow, vec4f(world, 1.0)) / max(params.depthRange.x, 1e-6)` : `clip.z`;
  const linearFields = linear
    ? `  depthRow: vec4f,         // dot(depthRow, vec4f(world,1)) = linear view distance
  depthRange: vec4f,       // x = far plane
`
    : "";
  return wgsl`struct ShadowParams {
  lightViewProjection: mat4x4f,
  model: mat4x4f,           // T1588b: the object transform
  grid: vec4f,              // x = points a line, y = lines
${LINES_PARAM_FIELDS}${LINES_VIEWER_FIELD}${casters ? LINES_CASTERS_FIELD : ""}${linearFields}};

@group(0) @binding(0) var<uniform> params: ShadowParams;
${linesStorageWgsl(options.lines, { prefix: INSTANCED_BINDING_PREFIX, base: INSTANCED_BINDING_BASE })}
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) depth: f32,
};

${linesVisibilityWgsl("params.lightViewProjection", "params.viewer", casters)}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) line: u32) -> VertexOut {
  let world = lineVertex(line, vertex).world;
  let clip = params.lightViewProjection * vec4f(world, 1.0);
  var out: VertexOut;
  out.position = clip;
  out.depth = ${depthExpr};
  return out;
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  return vec4f(${options.perspective === true ? "input.position.z" : "input.depth"}, 0.0, 0.0, 1.0);
}`;
}

/**
 * T1889b slice 4 — A LINE'S COVERAGE PREPASS, into the Render's own colour target ahead of
 * the lit draw of the same lines: the lit draw's representation and visibility texts, to
 * the letter, and for a fragment stage the coverage mask (`linesMaskWgsl`). It writes DEPTH
 * at the samples each line keeps and nothing a picture shows; the lit draw then passes
 * where its depth EQUALS (both positions are `@invariant`) and shades those samples once.
 *
 * Why two draws and not a mask on the lit one: a fragment stage that writes a sample mask
 * (or discards, or has alpha to coverage) is shaded in submission order on a tile-based GPU,
 * every line under every other, where an opaque draw is shaded once a visible sample.
 * Measured on Metal with a lit block's worth of work a fragment: 45 ms masked, 13 plain, 11
 * as this pair (docs/strands-hair-design-2026-12-01.md, section 11).
 *
 * `samples` is the target's: 4 under MSAA, 1 otherwise.
 */
export const linesCoverageWgsl = generatedOnce("linesCoverageWgsl", buildLinesCoverageWgsl);
function buildLinesCoverageWgsl(options: { readonly lines: SceneLinesOption; readonly samples: number }): EmittedWgsl {
  return wgsl`struct SceneParams {
  viewProjection: mat4x4f,
  model: mat4x4f,           // T1588b: the object transform
  eye: vec4f,
  grid: vec4f,              // x = points a line, y = lines, z = pieces a segment
${LINES_PARAM_FIELDS}};

@group(0) @binding(0) var<uniform> params: SceneParams;
${linesStorageWgsl(options.lines, { prefix: INSTANCED_BINDING_PREFIX, base: INSTANCED_BINDING_BASE })}
${linesVertexWgsl(false, true)}

${linesMaskWgsl(options.samples)}`;
}

/** The instance primitives from the light's view — shapes identical to the lit draw. */
export const shadowInstancesWgsl = generatedOnce("shadowInstancesWgsl", buildShadowInstancesWgsl);
function buildShadowInstancesWgsl(
  options: DepthPassOptions & {
    group?: SceneGroupOption;
    pointScale?: { type: string; channel?: string };
    /**
     * T723 — AND A MAPPED ORIENTATION HAS TO REACH THE SWEEP FOR THE SAME REASON T721's
     * size did, with more force. A wrongly-sized shadow is a shadow of the right shape;
     * a wrongly-ORIENTED one is the silhouette of a thing that is not in the picture,
     * which reads as a lighting fault and is really a missing binding.
     */
    pointOrient?: boolean;
  } = {},
): EmittedWgsl {
  const linear = options.linearDepth === true;
  /* T642: an excluded instance must not cast a GHOST SHADOW — the depth pass gates on
     the same predicate, from the same shared block, or an invisible instance would
     still darken the ground beneath where it is not. Binding 2: after params(0) and
     positions(1), and this pass binds nothing else. */
  const group = groupBlocks(
    options.group,
    2,
    `    var gated: VertexOut;
    gated.position = vec4f(2.0, 2.0, 2.0, 1.0);
    gated.depth = 1.0;
    return gated;`,
  );
  /* T721 — a MAPPED SCALE HAS TO REACH THE DEPTH SWEEP OR THE SHADOW LIES. Instances
     are the one per-point mode that casts (§V610 excuses the two billboard modes), so a
     per-point size that only the lit draw knew about would paint a shadow the size of
     the AUTHORED scale under a primitive drawn at another one — a mismatch that reads
     as a lighting bug and is really a missing binding. It goes AFTER the group binds so
     an unmapped geometry's depth shader is unchanged to the byte (§V309). */
  const pointScale = options.pointScale;
  const scaleDeclaration =
    pointScale === undefined
      ? ""
      : `@group(0) @binding(${2 + (options.group?.binds.length ?? 0)}) var<storage, read> pointScales: array<${pointScale.type}>;\n`;
  const scaleAt =
    pointScale === undefined
      ? "params.instance.x"
      : `(params.instance.x * pointScales[instance]${pointScale.channel === undefined ? "" : `.${pointScale.channel}`})`;
  /* T723: after the group binds AND after T721's sizes, so a geometry that orients
     nothing keeps a byte-identical depth shader — and so does one that only sizes. */
  const pointOrient = options.pointOrient === true;
  const orientDeclaration = pointOrient
    ? `@group(0) @binding(${2 + (options.group?.binds.length ?? 0) + (pointScale === undefined ? 0 : 1)}) var<storage, read> pointOrients: array<vec4f>;\n`
    : "";
  /** The same Rodrigues rotation the lit draw uses, and it must stay the same one. */
  const quaternionHelper = pointOrient
    ? `
fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`
    : "";
  const depthExpr = linear
    ? `dot(params.depthRow, vec4f(world, 1.0)) / max(params.depthRange.x, 1e-6)`
    : `clip.z`;
  const linearFields = linear
    ? `  depthRow: vec4f,         // dot(depthRow, vec4f(world,1)) = linear view distance
  depthRange: vec4f,       // x = far plane
`
    : "";
  return wgsl`struct ShadowParams {
  lightViewProjection: mat4x4f,
  instance: vec4f,          // x = scale, y = shape (0 quad, 1 box, 2 octahedron)
${linearFields}};

@group(0) @binding(0) var<uniform> params: ShadowParams;
@group(0) @binding(1) var<storage, read> positions: array<vec3f>;
${group.bindings}${scaleDeclaration}${orientDeclaration}
${INSTANCE_SHAPES_WGSL}

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) depth: f32,
};
${group.declarations}${quaternionHelper}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> VertexOut {
${group.gate}  let shape = u32(params.instance.y);
  let count = shapeVertexCount(shape);
  let v = min(vertex, count - 1u);
  let world = ${pointOrient ? "qrot(pointOrients[instance], shapeVertex(shape, v) * " + scaleAt + ")" : "shapeVertex(shape, v) * " + scaleAt} + positions[instance];
  let clip = params.lightViewProjection * vec4f(world, 1.0);
  var out: VertexOut;
  out.position = clip;
  out.depth = ${depthExpr};
  return out;
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  return vec4f(${options.perspective === true ? "input.position.z" : "input.depth"}, 0.0, 0.0, 1.0);
}`;
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════════
 * T725 — SCREEN-SPACE TRANSMISSION: the glass pyramid and the glass draw.
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * vgpu's own transmission example, read at the source (vercel-labs/vgpu,
 * apps/docs/examples/transmission): render the opaques, blur the frame into a
 * pyramid, and let the glass draw bend rays back into it — Snell refraction to pick
 * the sample point, roughness to pick the pyramid LEVEL (frosted glass is a coarser
 * read of the scene, never a per-fragment blur), a spectral IOR loop for chromatic
 * dispersion, Beer-Lambert absorption along the internal path, and a Schlick Fresnel
 * mix toward the environment reflection at grazing angles.
 *
 * Two deliberate departures from the reference, both stated:
 *  - NO SAMPLERS. The reference assembles a real mip texture and reads it with
 *    hardware trilinear; our pyramid is five separate scratch targets, read with
 *    textureLoad and MANUAL bilinear + a level mix (§V57's house idiom — draw passes
 *    bind no samplers anywhere in this codebase, and this feature does not get to be
 *    the reason they start).
 *  - THICKNESS MODE ONLY (v1). The reference's "double" refraction analytically
 *    traces its CUBE's exit face — meaningless for an arbitrary grid surface. Its own
 *    GUI ships the thickness-based "simple" mode; that is what every geometry gets
 *    here, and an exact box-exit trace for instances is the stated follow-up.
 */

/**
 * ═══════════════════════════════════════════════════════════════════════════════════
 * T1289 — THE PREFILTERED ENVIRONMENT: roughness BLURS instead of DIMMING.
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * What shipped before this: the reflection term read the environment ONCE, sharply, and
 * then multiplied the result by `(1 − roughness)`. A rough metal therefore read DARK
 * rather than SOFT — the single largest gap between what this renderer shipped and what
 * "PBR" means to somebody looking at the picture. A mirror and a brushed surface sampled
 * the same texel; only their brightness differed.
 *
 * The chain is the GLASS PYRAMID, pointed at the environment. `scene.ts` already builds a
 * separable blur pyramid for transmission — blit to level 0, then per level a horizontal
 * decimating pass into a scratch and a vertical pass into the level — and a prefiltered
 * environment is structurally that same chain with a roughness→level lookup replacing
 * glass's own. Same scratch mechanism, same pass shapes, same file.
 *
 * ⚑ BUT THE KERNELS COULD NOT BE REUSED VERBATIM, AND THE REASON IS THE EQUIRECT'S OWN
 * GEOMETRY. The glass kernels CLAMP at every edge, which is right for a frame: a screen
 * has borders. An equirect has none in longitude — its left and right columns are
 * adjacent directions in the world — so clamping there smears the seam into a visible
 * vertical bar in every reflection, at every roughness, and it gets worse as the levels
 * coarsen. These kernels WRAP in x and clamp in y.
 *
 * ⚑ AND THE POLES ARE NOT FIXED, THEY ARE BOUNDED, WHICH IS WORTH STATING RATHER THAN
 * PRETENDING. A separable blur in equirect space filters a constant angular width in
 * TEXELS, and a texel near the pole subtends far less solid angle than one at the
 * equator — so the top and bottom rows are under-blurred relative to a true spherical
 * convolution. The honest fix is a cosine-weighted or spherical prefilter, which is a
 * different and much larger piece of work. What this does instead is clamp in y, so the
 * pole rows average toward their own neighbourhood rather than wrapping onto the far
 * side of the sphere — the error is a slightly sharper pole, not a wrong direction.
 */
export const ENV_BLIT_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(sourceTex, 0));
  let p = clamp(vec2i(position.xy), vec2i(0), dims - vec2i(1));
  return textureLoad(sourceTex, p, 0);
}`;

/** Longitude WRAPS: the column past the right edge is the one at the left (T1289). */
const ENV_WRAP_X = `fn envWrapX(x: i32, width: i32) -> i32 {
  return ((x % width) + width) % width;
}
`;

/** The horizontal half, decimating: [1,3,3,1]/8 across a wrapped longitude. */
export const ENV_DOWN_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
${ENV_WRAP_X}@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(sourceTex, 0));
  let base = vec2i(position.xy) * 2;
  var weights = array<f32, 4>(1.0, 3.0, 3.0, 1.0);
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i = i + 1) {
    let x = envWrapX(base.x + i - 1, dims.x);
    let a = textureLoad(sourceTex, vec2i(x, clamp(base.y, 0, dims.y - 1)), 0);
    let b = textureLoad(sourceTex, vec2i(x, clamp(base.y + 1, 0, dims.y - 1)), 0);
    sum += (a + b) * 0.5 * weights[i];
  }
  return sum / 8.0;
}`;

/** The vertical half: [1,4,6,4,1]/16 at the level's own resolution, clamped at the poles. */
export const ENV_VBLUR_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(sourceTex, 0));
  let p = vec2i(position.xy);
  var weights = array<f32, 5>(1.0, 4.0, 6.0, 4.0, 1.0);
  var sum = vec4f(0.0);
  for (var i = 0; i < 5; i = i + 1) {
    let y = clamp(p.y + i - 2, 0, dims.y - 1);
    sum += textureLoad(sourceTex, vec2i(clamp(p.x, 0, dims.x - 1), y), 0) * weights[i];
  }
  return sum / 16.0;
}`;

/** How many prefiltered levels the environment carries. Level k is 1/2^k of the source. */
export const ENV_PYRAMID_LEVELS = 5;

/** Pyramid depth: level k is the frame at scale 1/2^k. Five reaches 1/16 resolution. */
export const GLASS_PYRAMID_LEVELS = 5;
/** Spectral samples in the dispersion loop — the reference uses 11; 7 reads the same. */
export const GLASS_SPECTRAL_SAMPLES = 7;

/** Level 0: the rendered opaques, copied so the glass draw never reads its own target. */
/**
 * T939 — the SSAA resolve: each output pixel averages its 2x2 supersampled block. Box on
 * purpose: the samples ARE the coverage, and any wider kernel would blur detail the
 * supersampling paid to keep.
 */
export const SSAA_RESOLVE_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let base = vec2i(position.xy) * 2;
  let a = textureLoad(sourceTex, base, 0);
  let b = textureLoad(sourceTex, base + vec2i(1, 0), 0);
  let c = textureLoad(sourceTex, base + vec2i(0, 1), 0);
  let d = textureLoad(sourceTex, base + vec2i(1, 1), 0);
  return (a + b + c + d) * 0.25;
}`;

/**
 * T2002b: the Render's transparent layer laid over its picture, a premultiplied blend. The
 * layer holds (sum C w, A), A = sum -ln(1 - a), the optical depth of every splat over the
 * pixel: what is behind keeps exp(-A) of itself, and the colours, averaged by A, fill the
 * rest: sum C w x (1 - exp(-A)) / A (its series 1 - A/2 near 0, and 1 at 0, where the layer is
 * light alone). At z 0, so it passes the depth test everywhere, and it writes no depth.
 */
export const TRANSPARENT_COMPOSITE_WGSL = wgsl`@group(0) @binding(0) var layer: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let sums = textureLoad(layer, vec2i(position.xy), 0);
  let depth = max(sums.a, 0.0);
  let hidden = 1.0 - exp(-depth);
  let share = select(hidden / depth, 1.0 - 0.5 * depth, depth < 1e-3);
  return vec4f(sums.rgb * share, hidden);
}`;

/** T1915b: the mirror picture into the Mirror port, held (nearest) where it is smaller. */
export const MIRROR_OUT_WGSL = wgsl`struct MirrorOut { scale: vec4f };
@group(0) @binding(0) var<uniform> params: MirrorOut;
@group(0) @binding(1) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(sourceTex, 0));
  return textureLoad(sourceTex, clamp(vec2i(position.xy * params.scale.xy), vec2i(0), size - vec2i(1)), 0);
}`;

export const GLASS_BLIT_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  return textureLoad(sourceTex, vec2i(position.xy), 0);
}`;

/**
 * Downsample-with-blur, horizontal: each half-res texel reads a [1,3,3,1]/8 horizontal
 * kernel centred between its two source columns, averaging the two source rows it
 * straddles — decimation and the horizontal half of the Gaussian in one pass.
 *
 * B312: it is the first pass to read the picture it blurs (the frame for glass, the mirror
 * picture for a mirror floor), so it reads a channel that is not a finite number as 0. One NaN
 * fragment of one draw otherwise lands in every coarser level, and a mirror floor reads those
 * levels at every pixel: one NaN patch on a hanging sheet turned the whole floor of a 128-pixel
 * frame NaN (`scene-nonfinite.gpu.test.ts`). The test is on the exponent
 * bits (all set: Inf or NaN), which no compiler's assumptions about NaN can fold away. A finite
 * texel is read as it was, to the bit.
 */
export const GLASS_DOWN_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
fn finiteTexel(texel: vec4f) -> vec4f {
  return select(texel, vec4f(0.0), (bitcast<vec4u>(texel) & vec4u(0x7f800000u)) == vec4u(0x7f800000u));
}
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(sourceTex, 0));
  let base = vec2i(position.xy) * 2;
  var weights = array<f32, 4>(1.0, 3.0, 3.0, 1.0);
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i = i + 1) {
    let x = clamp(base.x + i - 1, 0, dims.x - 1);
    let a = finiteTexel(textureLoad(sourceTex, vec2i(x, clamp(base.y, 0, dims.y - 1)), 0));
    let b = finiteTexel(textureLoad(sourceTex, vec2i(x, clamp(base.y + 1, 0, dims.y - 1)), 0));
    sum += (a + b) * 0.5 * weights[i];
  }
  return sum / 8.0;
}`;

/** The vertical half: a [1,4,6,4,1]/16 kernel at the level's own resolution. */
export const GLASS_VBLUR_WGSL = wgsl`@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  return vec4f(corners[v], 0.0, 1.0);
}
@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let dims = vec2i(textureDimensions(sourceTex, 0));
  let p = vec2i(position.xy);
  var weights = array<f32, 5>(1.0, 4.0, 6.0, 4.0, 1.0);
  var sum = vec4f(0.0);
  for (var i = 0; i < 5; i = i + 1) {
    let y = clamp(p.y + i - 2, 0, dims.y - 1);
    sum += textureLoad(sourceTex, vec2i(p.x, y), 0) * weights[i];
  }
  return sum / 16.0;
}`;

export interface GlassShaderOptions {
  /** An equirect environment is wired on the render — the reflection samples it. */
  readonly environment?: boolean;
}

/** Manual bilinear per level + a level mix: textureLoad trilinear, exact at lod 0. */
function glassPyramidWgsl(): string {
  const perLevel = Array.from({ length: GLASS_PYRAMID_LEVELS }, (_, level) =>
    `fn samplePyr${level}(uv: vec2f) -> vec3f {
  let dims = vec2f(textureDimensions(pyr${level}, 0));
  let coord = clamp(uv, vec2f(0.0), vec2f(1.0)) * dims - vec2f(0.5);
  let base = floor(coord);
  let f = coord - base;
  let i0 = vec2i(clamp(base, vec2f(0.0), dims - vec2f(1.0)));
  let i1 = vec2i(clamp(base + vec2f(1.0), vec2f(0.0), dims - vec2f(1.0)));
  let c00 = textureLoad(pyr${level}, i0, 0).rgb;
  let c10 = textureLoad(pyr${level}, vec2i(i1.x, i0.y), 0).rgb;
  let c01 = textureLoad(pyr${level}, vec2i(i0.x, i1.y), 0).rgb;
  let c11 = textureLoad(pyr${level}, i1, 0).rgb;
  return mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
}
`).join("\n");
  const top = GLASS_PYRAMID_LEVELS - 1;
  const branches = Array.from({ length: top - 1 }, (_, level) =>
    `  if (l < ${(level + 1).toFixed(1)}) { return mix(samplePyr${level}(uv), samplePyr${level + 1}(uv), l - ${level.toFixed(1)}); }\n`,
  ).join("");
  return `${perLevel}
fn samplePyramid(uv: vec2f, lod: f32) -> vec3f {
  let l = clamp(lod, 0.0, ${top.toFixed(1)});
${branches}  return mix(samplePyr${top - 1}(uv), samplePyr${top}(uv), l - ${(top - 1).toFixed(1)});
}
`;
}

/**
 * The glass FRAGMENT, shared by the surface and the instances generator (§V349).
 *
 * Uniform contract (both generators declare these):
 *   glassA = [ior, roughness, thickness, dispersion]
 *   glassB = [absorption.rgb, envIntensity]
 *   fallback = [background.rgb, unused] — what a ray that leaves the frame sees when
 *     no environment is wired.
 *
 * Identity gate (§V147): at ior = 1 `refract` returns the incident ray unchanged, so
 * the extended sample point stays ON the eye ray and projects to this very fragment —
 * a polished, non-absorbing, ior-1 pane is byte-identical to the pixels behind it.
 *
 * T1983b: `lights` is the generator's light blocks and its light table's walk, each adding
 * its light's GGX lobe (`GLASS_LIGHT_WGSL`) into `lit`, which the glass adds to what it shows.
 * They read the glass's `normal` (the face the camera sees), `viewDir`, `f0` and the
 * fragment's place. With no light the sum is zero and the picture is the one it was.
 */
function glassFragmentWgsl(options: GlassShaderOptions, lights: string): EmittedWgsl {
  const reflectionExpr =
    options.environment === true
      ? "sampleEnvironment(reflected) * params.glassB.w"
      : "params.fallback.rgb";
  return wgsl`fn spectralWeight(t: f32) -> vec3f {
  return vec3f(
    exp(-pow((t - 0.05) / 0.45, 2.0)),
    exp(-pow((t - 0.50) / 0.38, 2.0)),
    exp(-pow((t - 0.95) / 0.45, 2.0)),
  );
}

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  let magnitude = length(input.normal);
  let geometric = select(vec3f(0.0, 0.0, 1.0), input.normal / max(magnitude, 1e-6), magnitude > 1e-6);
  let view = normalize(params.eye.xyz - input.world);
  /* Two-sided (T301): the face the camera sees is the entry face. */
  let normal = select(-geometric, geometric, dot(geometric, view) > 0.0);
  let incident = -view;
  let facing = clamp(dot(view, normal), 0.0, 1.0);

  let reflected = reflect(incident, normal);
  let reflection = ${reflectionExpr};
  let lod = pow(params.glassA.y, 0.8) * ${(GLASS_PYRAMID_LEVELS - 1).toFixed(1)} * 0.55;

  var spectrum = vec3f(0.0);
  var total = vec3f(0.0);
  for (var i = 0; i < ${GLASS_SPECTRAL_SAMPLES}; i = i + 1) {
    let t = (f32(i) + 0.5) / ${GLASS_SPECTRAL_SAMPLES}.0;
    let ior = max(1.0, params.glassA.x + (t - 0.5) * params.glassA.w);
    let inside = refract(incident, normal, 1.0 / ior);
    /* Total internal reflection or a degenerate normal: the ray never enters the
       scene — it sees the reflection, which is what TIR literally is. */
    var sampleColor = reflection;
    if (dot(inside, inside) > 1e-6) {
      /* Thickness mode: travel the assumed internal path, then well past the exit so
         the projected point reads the scene BEHIND the body, not its own surface. */
      let exitPoint = input.world + inside * (params.glassA.z + 4.0);
      let clip = params.viewProjection * vec4f(exitPoint, 1.0);
      if (clip.w > 1e-4) {
        let ndc = clip.xy / clip.w;
        let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
        /* The reference's border blend: a ray that leaves the frame fades to the
           reflection instead of smearing the clamped edge texel. */
        let edge = smoothstep(vec2f(0.0), vec2f(0.06), uv) * smoothstep(vec2f(0.0), vec2f(0.06), vec2f(1.0) - uv);
        sampleColor = mix(reflection, samplePyramid(uv, lod), edge.x * edge.y);
      }
    }
    let weight = select(vec3f(1.0), spectralWeight(t), params.glassA.w > 1e-5);
    spectrum += sampleColor * weight;
    total += weight;
  }
  var transmitted = spectrum / max(total, vec3f(1e-4));

  /* Beer-Lambert: the glass's colour, by removal only (§V644 — nothing multiplies in). */
  transmitted *= exp(-params.glassB.rgb * params.glassA.z);

  let f0 = pow((params.glassA.x - 1.0) / (params.glassA.x + 1.0), 2.0);
  let fresnel = f0 + (1.0 - f0) * pow(1.0 - facing, 5.0);

  /* T1983b: the scene's lights, reflected: a GGX lobe each, on top of the rest. */
  var lit = vec3f(0.0);
  let viewDir = view;
${lights}  return vec4f(mix(transmitted, reflection, fresnel) + lit, 1.0);
}`;
}

/**
 * T1983b: where a glass draw binds its pyramid and its environment: past every binding a lit
 * generator numbers (the shadow maps from 5, the mesh rows, the instance buffers, the light
 * table at 150, the mirror's levels at 160), so the two sets never meet.
 */
const GLASS_TEXTURE_BINDING = 170;

function glassBindingsWgsl(options: GlassShaderOptions): EmittedWgsl {
  const levels = Array.from(
    { length: GLASS_PYRAMID_LEVELS },
    (_, level) => `@group(0) @binding(${GLASS_TEXTURE_BINDING + level}) var pyr${level}: texture_2d<f32>;\n`,
  ).join("");
  const env =
    options.environment === true
      ? `@group(0) @binding(${GLASS_TEXTURE_BINDING + GLASS_PYRAMID_LEVELS}) var environmentMap: texture_2d<f32>;\n${ENV_SAMPLE_WGSL}`
      : "";
  return wgsl`${levels}${env}`;
}

/** T1983b: the rows a glass draw's params block carries for its optics. */
const GLASS_PARAM_FIELDS = `  glassA: vec4f,            // ior, roughness, thickness, dispersion
  glassB: vec4f,            // absorption rgb, w = environment intensity
  fallback: vec4f,          // background rgb — the off-frame / no-env answer
`;

/**
 * T1355b — every name the lit surface generator declares around a Material · WGSL's code,
 * read off a generator run with EVERY feature on (so a feature's helper is never missed),
 * minus the one function the author is required to declare. A Material · WGSL refuses a
 * source that declares any of these rather than shadowing one.
 */
const ALL_SURFACE_FEATURES: SceneShadingOptions = {
  model: "pbr",
  lightCount: 1,
  maps: { albedo: true, roughness: true },
  pointColor: true,
  shadows: [0],
  shadowSoftness: [1],
  environment: true,
  environmentPrefiltered: true,
  ambientOcclusion: true,
  projectors: [{ cookie: true, occlusion: true }],
  mesh: { uv: true, surface: true, emissive: true },
  custom: { code: "fn surface(s: SurfaceIn, p: Params) -> SurfaceOut { return surfaceDefaults(s); }", paramsDeclaration: "", fields: [] },
  lightGrid: true,
  mirror: true,
};

/**
 * T1581b: the same run for a mesh drawn per instance, which declares other functions (the
 * accessors, `instanceSlot`).
 */
const ALL_INSTANCED_FEATURES: SceneShadingOptions = (() => {
  const read = (group: number): PackedRead => ({ group, offset: 0, type: "vec4f" });
  return {
    ...ALL_SURFACE_FEATURES,
    instanced: {
      groups: 2,
      position: { ...read(0), type: "vec3f" },
      normal: { ...read(0), type: "vec3f" },
      uv: { ...read(0), type: "vec2f" },
      color: read(0),
      surface: read(0),
      emissive: { ...read(0), type: "vec3f" },
      record: { group: 1, m0: 0, m1: 0, m2: 0, visible: 0, tint: 0 },
    },
  };
})();

/** T1889b: the same run for a Lines draw, which declares the line texts' functions. */
const ALL_LINES_FEATURES: SceneShadingOptions = (() => {
  const { mesh: _mesh, ...surface } = ALL_SURFACE_FEATURES;
  return { ...surface, lines: { groups: 1, position: { group: 0, offset: 0, type: "vec3f" }, width: { group: 0, offset: 0, type: "f32" }, tint: { group: 0, offset: 0, type: "vec4f" } } };
})();

/** T1928b: every lobe on, a grid's tangent from its points. */
const ALL_LOBES: SurfaceLobesOption = { sheen: true, fibre: "attribute", wrap: true, transmission: true };
/** T1928b: the same on a grid, which is where a tangent is the points'. */
const ALL_GRID_LOBES_FEATURES: SceneShadingOptions = (() => {
  const { mesh: _mesh, ...surface } = ALL_SURFACE_FEATURES;
  return { ...surface, lobes: ALL_LOBES };
})();

export const SURFACE_RESERVED_NAMES: ReadonlySet<string> = new Set(
  [
    ALL_SURFACE_FEATURES,
    ALL_INSTANCED_FEATURES,
    ALL_LINES_FEATURES,
    { ...ALL_LINES_FEATURES, model: "hair" as const, hair: { attenuate: true, lobes: "full" as const } },
    { ...ALL_SURFACE_FEATURES, mirror: false, mirrorPass: true },
    ALL_GRID_LOBES_FEATURES,
    { ...ALL_INSTANCED_FEATURES, lobes: { ...ALL_LOBES, fibre: "u" as const } },
  ]
    .flatMap((features) => declaredNames(String(sceneSurfaceWgsl(features))))
    .filter((name) => name !== "surface"),
);

/**
 * T1658b: the names the surface module declares at module scope as a binding or a constant
 * (`params`, `positions`, `albedoMap`, `frameU`, …), read off the same two texts. A texture
 * a Material · WGSL names becomes a module-scope `var` of that name, so it may be none of
 * these, nor one of the numbered families a Render with more lights or projectors declares.
 */
const MODULE_SCOPE_NAME = /^(?:@group\([^)]*\)\s*@binding\([^)]*\)\s*)?(?:var(?:<[^>]*>)?|const|override|alias)\s+([A-Za-z_]\w*)/gm;
const SURFACE_BOUND_NAMES: ReadonlySet<string> = new Set(
  [ALL_SURFACE_FEATURES, ALL_INSTANCED_FEATURES, ALL_LINES_FEATURES, ALL_GRID_LOBES_FEATURES].flatMap((features) => [...String(sceneSurfaceWgsl(features)).matchAll(MODULE_SCOPE_NAME)].map((match) => match[1] as string)),
);
const SURFACE_BOUND_FAMILIES = /^(shadowMap|projectorCookie|projectorDepth|packed|mirrorMap)\d+$/;
export const isSurfaceBoundName = (name: string): boolean => SURFACE_BOUND_NAMES.has(name) || SURFACE_BOUND_FAMILIES.test(name);

/**
 * T1362b — a depth sweep's CUBE-FACE variant, made from the directional one's own text so
 * every generator (grid surface, mesh, instances) gets it without a second copy of itself.
 * The face's clip position is squeezed into its tile of the 3×2 atlas (`cubeTile`: scale
 * xy, centre zw in NDC), a fragment that falls outside its face's frustum is discarded (it
 * belongs to a neighbouring tile), and what is stored is RADIAL distance from the light ÷
 * range (`cubeLight`), which is what the lit lookup compares. Throws if an anchor it
 * rewrites is missing, so a generator that changes shape fails here, loudly.
 */
export const cubeShadowVariant = generatedOnce("cubeShadowVariant", buildCubeShadowVariant);
function buildCubeShadowVariant(shader: EmittedWgsl): EmittedWgsl {
  let text = String(shader);
  const swap = (from: string, to: string): void => {
    if (!text.includes(from)) throw new Error(`cubeShadowVariant: depth shader lacks "${from.slice(0, 60)}"`);
    text = text.replace(from, to);
  };
  swap("  lightViewProjection: mat4x4f,\n", "  lightViewProjection: mat4x4f,\n  cubeLight: vec4f,\n  cubeTile: vec4f,\n");
  swap("  @location(0) depth: f32,\n};", "  @location(0) depth: f32,\n  @location(1) world: vec3f,\n  @location(2) faceClip: vec3f,\n};");
  swap(
    "  out.position = clip;\n",
    "  out.position = vec4f(clip.x * params.cubeTile.x + params.cubeTile.z * clip.w, clip.y * params.cubeTile.y + params.cubeTile.w * clip.w, clip.z, clip.w);\n  out.world = world;\n  out.faceClip = clip.xyw;\n",
  );
  swap(
    "return vec4f(input.depth, 0.0, 0.0, 1.0);",
    "let faceNdc = input.faceClip.xy / input.faceClip.z;\n  if (abs(faceNdc.x) > 1.0 || abs(faceNdc.y) > 1.0) { discard; }\n  return vec4f(length(input.world - params.cubeLight.xyz) / max(params.cubeLight.w, 1e-4), 0.0, 0.0, 1.0);",
  );
  return wgsl`${text}`;
}
