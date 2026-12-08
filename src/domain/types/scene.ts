import type { PointTopology } from "./ports.ts";

/**
 * T447/T377: the SCENE payloads — what camera, light, geometry and material nodes
 * publish on their (reference-synthesized) edges, and what a Render consumes.
 *
 * All CPU VALUES, resolved at compile and re-resolved by the animate path, so an
 * orbiting camera or a moving light is a uniform write and never a rebuild (§V5).
 * The payloads travel the same structural channel `pointsets` does (compile.ts reads
 * them off CompiledNodeDescription and hands them to consumers on the input binding):
 * ports are the plumbing, references are the authoring surface (V373).
 */

export interface CameraPayload {
  readonly kind: "camera";
  readonly eye: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  /** Degrees. The matrix is composed where CONSUMED — the render knows the aspect. */
  readonly fovDeg: number;
  readonly near: number;
  readonly far: number;
  readonly ortho: boolean;
  /** World-units height of the ortho frustum (width follows aspect). */
  readonly orthoHeight: number;
  /** Degrees of bank around the view axis (T706). Optional: absent reads as 0. */
  readonly roll?: number;
  /**
   * T1421b: where the camera is a hair either side of this moment along its own path — the
   * DERIVATIVE a motion blur wants (a frame-to-frame difference reprojects a fast whip from
   * behind the lens). Present when the camera compiled with a frame; absent in a static compile.
   */
  readonly motion?: CameraMotion;
}

/** One camera orientation: eye, look-at, field and bank, as the Camera node states them. */
export interface CameraPose {
  readonly eye: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg: number;
  readonly roll: number;
}

/**
 * T1421b: the camera's path around the frame. `before` and `after` are the pose `dt` seconds
 * either side (clocks moved, channels not); `frameSeconds` is one transport step — what a
 * shutter of 1 spans. Two sides, so a consumer can differentiate on the side that does not
 * cross a cut.
 */
export interface CameraMotion {
  readonly dt: number;
  readonly frameSeconds: number;
  readonly before: CameraPose;
  readonly after: CameraPose;
}

export interface LightPayload {
  readonly kind: "light";
  readonly light: {
    readonly type: "directional" | "point";
    /** Linear-space colour, premultiplied by nothing — intensity is separate. */
    readonly color: readonly [number, number, number];
    readonly intensity: number;
    /** Direction the light TRAVELS (directional). Normalised by the consumer. */
    readonly direction: readonly [number, number, number];
    readonly position: readonly [number, number, number];
    /**
     * T481: this light CASTS — one extra scene pass per render, stated on the
     * parameter. Directional only in this build; a casting point light refuses by
     * name at the render (six faces is a different feature).
     */
    readonly shadows: boolean;
    /**
     * T1688b: a CASTING light's shadow, on or out THIS FRAME. A value: `false` and none of
     * this light's sweeps draws a caster this frame (each draw is skipped, the far plate
     * still clears), so its map says "nothing here" and the light shades unoccluded. The
     * map, the passes and the lit text are what they are with it on. Absent: on.
     */
    readonly shadowOn?: boolean;
    /**
     * T481 (V426): the world-units half-extent of the ortho shadow volume around the
     * origin. EXPLICIT, never auto-fit — payloads carry no scene bounds, and a derived
     * box would silently crop the shadow plausibly-wrong. A number the user can see
     * beats a guess they cannot.
     */
    readonly shadowExtent: number;
    /**
     * T1285: the PCF kernel radius in SHADOW-MAP TEXELS — (2r+1)² taps in the main
     * pass, box-averaged, so a straight edge gets a 2r+1 texel penumbra. Per light
     * because the cost is per light: a key that frames a tight volume can afford a
     * wider kernel than a fill that frames the whole set. 0 is one tap, the hard edge
     * this shipped with before PCF.
     */
    readonly shadowSoftness: number;
    /**
     * T1438b: extra receiver bias for this light's shadow, in WORLD UNITS, on top of the
     * built-in texel-plus-slope bias. 0 is the built-in bias alone. Compile-time: it is a
     * literal in the lit shader, absent at 0 (§V309).
     */
    readonly shadowBias: number;
    /**
     * T1405b: the world point a DIRECTIONAL light's shadow volume is framed around (the
     * volume is Shadow Extent either side of it). The origin by default; a value, so it can
     * follow a set or a camera by expression. Point lights ignore it.
     */
    readonly shadowCenter: readonly [number, number, number];
    /**
     * T1598b: the ONLY geometries that cast this light's shadow, as geometry NODE IDS (the
     * Light resolved its Shadow Casters names). Absent: every geometry a Render draws casts.
     * A Render keeps its own geometries that are listed; one that is not still receives.
     */
    readonly shadowCasters?: ReadonlyArray<string>;
    /** T1598b: geometries that do NOT cast this light's shadow, as node ids. Wins over `shadowCasters`. */
    readonly shadowExclude?: ReadonlyArray<string>;
    /**
     * T1437b: how a POINT light's radiance falls with distance d. "soft" is 1/(1 + d²),
     * which is nearly flat inside a metre and so washes a close-up evenly; "inverseSquare"
     * is the physical 1/d² (d held at 1 cm or more). Both equal the intensity's reading at
     * large d. Directional lights ignore it.
     */
    readonly falloff: "soft" | "inverseSquare";
    /**
     * T1437b: a POINT light's reach in world units — the falloff is windowed by
     * (1 − (d/range)⁴)², clamped to 0..1, so it reaches exactly zero at the range. 0 is
     * unlimited (no window).
     */
    readonly range: number;
    /**
     * T1623b: present when the Light's Type is SPOT: `cone` is the full angle at which its
     * light reaches zero, in degrees, `softness` the share of the half-angle over which it
     * fades. `type` is then "point": a spot stands at a place. A row of a Render's light
     * table takes the cone; a casting Light, still a block of the lit shader, does not yet.
     */
    readonly spot?: { readonly cone: number; readonly softness: number };
  };
  /**
   * T1589b — present exactly when the Light is in POINTS mode: it is not one light but one
   * at every point of a pointset, and `light` above is then only the node's own values (what
   * its tile shows). `records` names the buffer the Light RESOLVES once a frame: one record
   * a slot, 64 bytes, laid out as `scene-lights.wgsl.ts` states it (where the light stands
   * and its range, below 0 for a slot that is off; its colour times intensity and its
   * falloff law; the way it travels; its kind). A Render copies them into its own light
   * table and culls them by range on the GPU; it does not put such a light among the blocks
   * its lit shaders unroll, and such a light casts no shadow. `capacity` is the pointset's:
   * every slot counts against the Render's table, live or not. `always` (T1623b) says that
   * the set's lights reach every pixel as its values stand (Type: Directional, or a Range of
   * 0 that no attribute scales): a Render walks such rows with a plain loop and keeps them
   * out of its grid. A value, like the Type and the Range it is read from.
   */
  readonly points?: {
    readonly records: string;
    readonly capacity: number;
    readonly always: boolean;
  };
}

/**
 * One point attribute as the edge map carries it (T296 vocabulary, T1076 layout).
 *
 * Structurally `PointsetAttributeRef` with everything readonly: the scene channel copies
 * the pointset payload verbatim, so the two shapes must stay identical or a geometry
 * payload would carry an attribute the renderer cannot address.
 */
export interface ScenePairRef {
  /** The bufferPair holding this attribute's region — one per producer, not per attribute. */
  readonly buffer: string;
  readonly half: "read" | "write";
  /** T1076: byte offset of the attribute's region inside `buffer`. */
  readonly offset: number;
  /** T1076: bytes the region occupies (`stride × capacity`). */
  readonly bytes: number;
  readonly type?: string;
}

export interface GeometryPayload {
  readonly kind: "geometry";
  /** The bound pointset, forwarded from the geometry node's points edge (T296). */
  readonly pairs: Readonly<Record<string, ScenePairRef>>;
  readonly capacity: number;
  readonly topology?: PointTopology | string;
  /**
   * T1588b — the OBJECT TRANSFORM as one matrix (16 numbers, column-major), composed by the
   * Geometry node from its Translate, Rotate, Scale and Pivot (`domain/geometry/transform.ts`
   * states the order). Every pass of every Render draws by it and none composes it again.
   * Absent means the identity (a payload built by hand, a test).
   */
  readonly objectMatrix?: readonly number[];
  /**
   * T1581b — present exactly when this is Instances mode drawing a MESH: the shape, and the
   * records each instance is drawn by.
   *
   * `pairs` is the shape's own pointset (the Geometry's Shape Mesh input: position, normal,
   * and uv, color, surface, emissive where it carries them), `triangles` and `indexBuffer`
   * its mesh topology. `records` names the buffer the Geometry node RESOLVES once a frame —
   * per instance slot the three rows of `Object · Instance` at byte offsets `m0`, `m1`,
   * `m2`, and the instance's tint at `tint` when Tint is mapped. An instance that is not
   * drawn (its Group predicate) holds a zero matrix. Every draw of this geometry reads the
   * records and evaluates no per-instance attribute itself, so `scaleAttribute`,
   * `orientAttribute`, `colorAttribute` and `group` below are absent on such a payload.
   * The instance count is `capacity`, or on the GPU (`drawArgs`) when the geometry leaves
   * instances out: the points its Group keeps, of the live ones.
   */
  readonly instanceMesh?: {
    readonly pairs: Readonly<Record<string, ScenePairRef>>;
    readonly triangles: number;
    readonly indexBuffer: string;
    /**
     * F1: present when the geometry can leave instances out (a Group, or counted points):
     * the indirect arguments of every draw of it (vertex count, VISIBLE instances, 0, 0),
     * written by its resolve pass. A draw runs that many instances and finds each one's
     * record through `records.visible`. Absent: every slot is drawn, `capacity` of them.
     */
    readonly drawArgs?: string;
    /**
     * T1689b: the SHADOW MESH, when the Geometry has one: what every sweep that asks what
     * stands between a source of light and a surface draws in the shape's place (a light's
     * shadow map, the Light Depth output, a projector's occlusion map). The same records
     * place it, so it is authored in the shape's own frame. `drawArgs` is its own indirect
     * arguments (its vertex count, the same instance count), present exactly when the
     * shape's are. Nothing the camera sees reads it.
     */
    readonly shadow?: {
      readonly pairs: Readonly<Record<string, ScenePairRef>>;
      readonly triangles: number;
      readonly indexBuffer: string;
      readonly drawArgs?: string;
    };
    readonly records: {
      readonly buffer: string;
      readonly m0: number;
      readonly m1: number;
      readonly m2: number;
      /** With `drawArgs`: the slots of the instances that are drawn, dense, in slot order (one u32 a slot). */
      readonly visible?: number;
      readonly tint?: number;
      /**
       * The material's `struct Instance` fields this geometry BOUND to a point attribute,
       * by field name: where the resolve pass copied each one, and its type. A field that
       * is not here reads its declared default.
       */
      readonly fields?: Readonly<Record<string, { readonly offset: number; readonly type: string }>>;
    };
  };
  /**
   * T1598b — a sphere IN WORLD SPACE that holds everything this geometry draws, when that is
   * known exactly on the CPU: a Surface over a pointset that carries its own bound (a Mesh
   * File In, wired directly), turned by `objectMatrix`. Absent means "it can be anywhere"
   * — kernel-moved points, instances, billboards — and a consumer then always draws it.
   * A Render uses it to leave the geometry out of a shadow sweep that cannot reach it.
   */
  readonly bounds?: { readonly center: readonly [number, number, number]; readonly radius: number };
  /** How this object renders. */
  readonly mode: "surface" | "instances" | "points" | "beam" | "lines";
  /**
   * T1889b — present exactly when `mode` is "lines": how every strip of the pointset's claim
   * is drawn as a ribbon. All of it is VALUES (a uniform write); what is structure is the
   * claim (`topology`), and which attributes are mapped (`scaleAttribute`, `colorAttribute`).
   */
  readonly lines?: {
    /** The line's radius, world units. A mapped `scaleAttribute` multiplies it per point. */
    readonly radius: number;
    /** The share of the radius kept at the last point. */
    readonly tipWidth: number;
    /** Where along the line (0 to 1) the taper begins. */
    readonly taperFrom: number;
    /** The narrowest a ribbon is drawn, in pixels of the pass that draws it. 0 is no floor. */
    readonly minPixelWidth: number;
    /** Edge falloff as a share of the half-width (lines that are light). */
    readonly soft: number;
    /** The share of the lines drawn, chosen by each line's own hash. */
    readonly density: number;
    /** How much of its share of a shadow-map texel a line thinner than one casts: 1 is its own width. */
    readonly shadowDensity: number;
    /** Multiplies the light a lit model receives on the lines; a mapped `occlusion` multiplies it per point. */
    readonly occlusion: number;
    /**
     * T1889b slice 5: the stations a segment between two points is drawn with (1 to 4), on
     * the Catmull-Rom spline through the points, in every pass but a light's own sweep, which
     * draws `shadowSubdivisions`. Structure: it is the draw's vertex count. Absent is 1.
     */
    readonly subdivisions?: number;
    readonly shadowSubdivisions?: number;
    /** T1915b: Subdivisions for the draw in a Render's mirror picture. Structure. Absent is 1. */
    readonly mirrorSubdivisions?: number;
    /** Lines drawn wider by 1 ÷ density, so a thinned coat covers what the whole one did. A value. */
    readonly keepCoverage?: boolean;
    /**
     * T1889b slice 4: a line thinner than the pixel floor covers its own share of the pixel
     * it is drawn in, and fades out at its tip (Thin Lines: Coverage). Structure: a Render
     * draws such lines twice, a coverage prepass and the lit draw. Absent: every line is
     * solid at the width it is drawn.
     */
    readonly coverage?: true;
    /**
     * What the lines' points carry for a material to read, each mapped by name on the
     * Geometry and absent when it is not: where a point is along its line (0 to 1), the
     * line's own number (read at its first point), the direction a material shades by, the
     * normal a lit model shades by, and the light multiplier per point.
     */
    readonly along?: ScenePairRef & { readonly type: string; readonly channel?: string };
    readonly id?: ScenePairRef & { readonly type: string; readonly channel?: string };
    readonly tangent?: ScenePairRef;
    readonly shadeNormal?: ScenePairRef;
    readonly occlusionMap?: ScenePairRef & { readonly type: string; readonly channel?: string };
    /** The material's `struct Instance` fields bound to an attribute of the points by name: one value a line, read at its first point. */
    readonly fields?: ReadonlyArray<{ readonly name: string; readonly source: Pick<ScenePairRef, "buffer" | "offset" | "half">; readonly type: string; readonly channel?: string }>;
  };
  /**
   * The per-point primitive's sizing. Instances wear the `shape` (T428b); the two
   * billboard modes ignore it and use `scale` alone; `taper` is beam-only.
   */
  readonly instance?: {
    readonly shape: "quad" | "box" | "octahedron";
    readonly scale: number;
    /**
     * T680, beam mode: the fraction of the full width the beam has AT ITS ORIGIN. 1 is a
     * parallel-sided ribbon; 0 pinches the near end to a point, which is what a
     * divergent beam does and — measured, not assumed — the only thing that keeps N
     * beams sharing one origin from fusing into a solid opaque wedge around it.
     */
    readonly taper?: number;
    /** T917: soft edge falloff share (0 hard .. 1 from the centreline). Rides instance.w. */
    readonly soft?: number;
    /** T940b: points mode — draw each billboard as a lit spherical splat. */
    readonly spherical?: boolean;
    /** T2015b: with `spherical`, Shade: Even — the round coverage with no lit side. Absent: Round Lit. */
    readonly shade?: "even";
    /**
     * T2001b: points and beams drawn ADDITIVELY only — the world distance over which the
     * draw's coverage rises from 0 where it meets the scene behind it. Absent: the hard cut.
     * T2002b: and drawn Transparent.
     */
    readonly softDepth?: number;
    /** T2002b: Blend Transparent only — the share of what is behind that a splat's whole coverage hides (0..1). */
    readonly opacity?: number;
  };
  /**
   * T721 — a PER-POINT size factor, as an f32 attribute (or one channel of a float
   * vector). It MULTIPLIES `instance.scale` rather than replacing it, for two reasons
   * that are not style: the authored Scale stays a live number the inspector can move,
   * which is the fault §B132 shipped for weeks in the other direction; and it makes the
   * attribute dimensionless, so a kernel writes "twice as big" rather than having to
   * know the object's world size. Same shape and same arithmetic as the mapped `tint`
   * one field up, which is the other map on this node.
   */
  /**
   * T917: additive light — the draw blends additively and stops writing depth.
   * T2002b: `transparent` (points and beams) — its colour is added as Additive adds it and it
   * hides `instance.opacity` of what is behind, order-independently: every such geometry of a
   * Render accumulates into one target (weighted blended, McGuire and Bavoil 2013) that is laid
   * over the picture once. Light, not a body, in every sweep, as additive geometry is.
   */
  readonly blend?: "additive" | "transparent";
  /** T2002b: a PER-POINT opacity factor, an f32 attribute (or one channel); multiplies `instance.opacity` as `scaleAttribute` multiplies the size. */
  readonly opacityAttribute?: ScenePairRef & {
    readonly type: string;
    readonly channel?: string;
  };
  /**
   * B256: the Geometry's In Depth Output, read for ADDITIVE geometry only (an opaque one is
   * a body in every sweep whatever this says). Absent, additive geometry is in no depth sweep
   * at all; present, its own depth is written to the camera's Depth output, and it is still
   * in no light's sweep and no occlusion prepass.
   */
  readonly ownDepth?: true;
  /**
   * T1414b: a SHADOW-ONLY body — it draws into every light's shadow sweep (and a
   * projector's occlusion) and into nothing the camera sees: no colour, depth, normal,
   * albedo or shadow matte, no ambient occlusion.
   */
  readonly castOnly?: true;
  /**
   * T1988b: the geometry's own Cast Shadows, off — it is in no sweep that casts: no casting
   * light's shadow pass, no Light Depth output, no projector's occlusion. It is still lit and
   * still receives. Absent: it casts, as far as each light's Shadow Casters and Exclude say.
   */
  readonly castShadows?: false;
  /**
   * T2034b: the geometry's Visible, off — A VALUE of the frame, never structure. Every draw a
   * Render makes for it stays in the plan and carries `skip` (the camera's picture, the
   * mirror's, each layer, every sweep), so it draws, casts and occludes nothing this frame and
   * is whole again on the frame the value returns. Absent: visible.
   */
  readonly visible?: false;
  readonly scaleAttribute?: ScenePairRef & {
    readonly type: string;
    readonly channel?: string;
  };
  /**
   * T723 — a PER-INSTANCE ORIENTATION, as a vec4f attribute holding a unit quaternion.
   *
   * It REPLACES rather than multiplying, and that is not a departure from the size one
   * field up: `scale` multiplies because there is an authored Scale to keep live, and
   * there is no authored rotation anywhere on this node to keep. The map supplies the
   * whole turn against an identity default, and a non-identity authored value refuses
   * rather than being dropped.
   *
   * INSTANCES ONLY. A points billboard faces the camera by construction and a beam
   * takes its axis from its endpoints, so neither has a free frame; both refuse by name.
   * A vec4f, not a vec3f of Euler angles or a forward direction, because `vec3f` and
   * `vec4f` both stride 16 bytes — the choice is free, so it is made on what each
   * cannot do, and only the quaternion can compose, interpolate and carry roll.
   */
  readonly orientAttribute?: ScenePairRef;
  /**
   * T680 — BEAM mode: the other end of each segment, as a vec3f attribute pair.
   *
   * The beam is the third member of the billboard family and the one that carries a
   * DIRECTION: a quad spanning `position` → this endpoint, widened along the axis the
   * camera can see. Where `points` mode derives its whole basis from the camera, a beam
   * derives only its WIDTH from the camera and takes its length and its bearing from
   * the data — which is why it needs a second position and the billboard does not.
   *
   * Required in beam mode and refused by name when absent or mistyped (§V288): a beam
   * that silently fell back to a zero-length segment would draw nothing and teach that
   * the mode is broken.
   */
  readonly endpoint?: ScenePairRef;
  /**
   * T478: per-point colour — the geometry's `tint` in MAP mode, resolved to a vec4f
   * attribute pair. It MULTIPLIES the material's base colour per point, exactly as the
   * static tint multiplies it per object: the material stays fully live (specular,
   * roughness, maps), white = inherit holds pointwise, and no half of the material is
   * silently ignored (V349's lesson).
   */
  readonly colorAttribute?: ScenePairRef;
  /**
   * T642: the draw-time GROUP — §V471's selection idiom, in the scene path. The same
   * {expression, binds} `resolveGroupPredicate` hands `renderPoints` (§V349: one
   * resolver, one concept); the instances draw gates per instance in the vertex stage
   * and collapses excluded ones to zero area (§V219 — no discard, no indirect rewrite,
   * no fragment work). Instances (and, when it lands, points) mode only: a predicate
   * that removed points from a SURFACE would punch holes in mesh connectivity, which
   * is a different feature.
   */
  readonly group?: {
    readonly expression: string;
    readonly binds: ReadonlyArray<ScenePairRef & { readonly attribute: string; readonly type: string }>;
  };
  /**
   * T478: the GPU-resident live count, when the producer spawns and kills (T322).
   * Instances draw INDIRECTLY off it (countedDrawSupport), so a dead tail is never
   * resurrected. A counted SURFACE stays refused: grid topology addresses fixed
   * points, and a claim over points that may be dead is a lie (§V13).
   */
  readonly count?: { readonly buffer: string };
  /**
   * T1992b: POINTS (billboards) with a Group SELECT their slots once a frame in the
   * Geometry's own passes: `visible` holds the drawn slots, dense and ascending (one u32 a
   * slot), and `drawArgs` the indirect arguments (vertices, selected count, 0, 0), dead
   * slots of a counted set excluded too. A Render's billboard draws run that many instances,
   * read each point at `visible[drawn]` and carry no group gate. `group` stays on the payload
   * for what draws the cloud without a Render (the tile preview). `spreadArgs` are the
   * MIRROR draws' arguments: the same count, with a culled card's vertices after each point's
   * own (`SELECT_SPREAD` in the Geometry says why).
   */
  readonly selection?: { readonly visible: string; readonly drawArgs: string; readonly spreadArgs: string };
  /**
   * The resolved material, EMBEDDED: the geometry node composes its referenced
   * material with its own per-object overrides (T449), so the render sees one
   * finished material per object and never resolves the pairing itself.
   */
  readonly material: MaterialPayload;
}

/** T1618b: what a map reads past its edge. Hold carries the edge texel on; Repeat tiles; Mirror tiles, every other tile turned round. */
export type MapExtend = "hold" | "repeat" | "mirror";

export interface MaterialPayload {
  readonly kind: "material";
  readonly model: "unlit" | "lambert" | "phong" | "pbr" | "glass" | "hair" | "scatter";
  /**
   * T2003b — present exactly when model === "scatter": how POINTS are lit as puffs of a medium
   * (Material · Scatter, `src/nodes/definitions/material-scatter.ts`, which holds every default
   * and clamp). `baseColor` is the colour light is scattered with. All of it is values.
   */
  readonly scatter?: {
    /** Henyey-Greenstein g, -0.95..0.95: 0 even, above 0 forward. */
    readonly anisotropy: number;
    /** Multiplies the scattered light (the ambient's and every light's). */
    readonly density: number;
    /** Linear light the puff gives off itself: the Emission colour times its Strength. */
    readonly emission: readonly [number, number, number];
  };
  /**
   * T1889b — present exactly when model === "hair": how LINES are lit as fibers (Material ·
   * Hair, `src/nodes/definitions/material-hair.ts`, which holds every default and clamp).
   * `baseColor` is the fibers' colour and `roughness` the width of the highlight along one.
   * All of it is values but `shadow`, which picks how a line reads a shadow map.
   */
  readonly hair?: {
    readonly rootColor: readonly [number, number, number];
    readonly rootExtent: number;
    readonly tipColor: readonly [number, number, number];
    readonly tipFrom: number;
    readonly colorVariation: number;
    readonly roughnessVariation: number;
    /** The cuticle's tilt, in degrees. */
    readonly shift: number;
    readonly shiftVariation: number;
    readonly specular: number;
    readonly scatter: number;
    readonly wrap: number;
    readonly selfShadow: number;
    readonly rootShade: number;
    readonly shadeExtent: number;
    readonly shadow: "attenuated" | "hard";
    /** Per world unit of depth behind the shadow map's first surface. */
    readonly shadowAbsorption: number;
    /** T1889b slice 6: the lobes lit. Structure. Absent on a payload built before it: primary. */
    readonly lobes?: "primary" | "secondary" | "full";
    readonly secondary?: number;
    readonly backlit?: number;
    readonly shadeColor?: number;
  };
  /** Linear-space base/diffuse colour. */
  readonly baseColor: readonly [number, number, number, number];
  readonly specularColor: readonly [number, number, number];
  readonly shininess: number;
  readonly metallic: number;
  readonly roughness: number;
  /** Plan resource ids of map textures, when the material's map inputs are wired. */
  readonly maps: {
    readonly albedo?: string;
    readonly roughness?: string;
  };
  /**
   * T1618b: how the maps are read where the texture coordinate leaves 0 to 1, an axis at a
   * time. Absent is Hold on both: the edge texel carries on, which is what a map always did.
   * Present only when an axis is not Hold, so a material that does not tile is the payload
   * it was.
   */
  readonly mapExtend?: { readonly u: MapExtend; readonly v: MapExtend };
  /**
   * T1915b: present exactly when the material READS a Render's mirror plane (its Mirror Plane):
   * `reflection` scales the mirrored picture it adds by Fresnel, a value. Structure by its
   * presence: a material without it is the payload, and draws by the text, it always was.
   */
  readonly mirror?: { readonly reflection: number };
  /**
   * T1928b: the surface lobes the material switched on, present exactly when one is on and the
   * model is PBR (`src/nodes/definitions/material-lobes.ts` holds the defaults and clamps,
   * `docs/surface-lobes-design-2026-12-01.md` the model). Which lobes are here, and the fibre's
   * tangent, is structure (the text of the lit draw); every number is a value. Absent, the
   * material is the payload, and draws by the text, it always was.
   */
  readonly lobes?: {
    /** A grazing retro-reflective layer over everything else: linear colour, roughness. */
    readonly sheen?: { readonly color: readonly [number, number, number]; readonly roughness: number };
    /** The Hair model's highlight along a tangent, mixed with GGX by `weight`. */
    readonly fibre?: { readonly weight: number; readonly roughness: number; readonly tangent: "u" | "v" | "attribute" };
    /** The diffuse wrapped past the terminator by `amount`, 0..1. */
    readonly wrap?: { readonly amount: number };
    /** Light through the sheet from its far side: `amount` of the diffuse, tinted by `color` (linear) and the base colour. */
    readonly transmission?: { readonly amount: number; readonly color: readonly [number, number, number] };
  };
  /**
   * T725 — present exactly when model === "glass": screen-space transmission. The
   * surface SAMPLES what was already rendered behind it (§V644: sampled light, never
   * an albedo tint — baseColor is not even a glass parameter; absorption is), bent by
   * Snell refraction, dispersed per wavelength, attenuated by Beer-Lambert, and mixed
   * against a Fresnel-weighted reflection. T1983b: each of the Render's lights adds its GGX
   * lobe at `roughness` and this IOR's F0.
   */
  readonly glass?: {
    /** Index of refraction, 1–2.4. 1 is optically inert (the identity gate). */
    readonly ior: number;
    /** World-units path length assumed inside the body (v1's "simple" mode). */
    readonly thickness: number;
    /** Beer-Lambert absorption per unit path, per channel (linear). */
    readonly absorption: readonly [number, number, number];
    /** Spectral IOR spread across the visible band. 0 = no dispersion. */
    readonly dispersion: number;
  };
  /**
   * T1355b — present exactly when the material is a Material · WGSL: the author's surface
   * code, run per fragment before lighting (`model` is the lighting it feeds). `uniforms`
   * are the reflected `Params` values by field name — re-resolved like every other material
   * value, so a driven knob is a uniform write (§V5); `code` and `fields` are structural.
   */
  readonly custom?: {
    readonly code: string;
    readonly paramsDeclaration: string;
    readonly fields: ReadonlyArray<{ readonly name: string; readonly wgsl: string }>;
    readonly uniforms: Readonly<Record<string, number | readonly number[]>>;
    /**
     * T1581b: the source's `struct Instance` — what the material reads PER INSTANCE as
     * `s.instance.<name>`, in declared order. A mesh-instancing Geometry binds each to a
     * point attribute by name; on every other draw, and for a field it does not bind, the
     * value is `default` (the field's `// @default`, zero when it declares none). Absent
     * when the source declares no such struct. Structural, as `code` is.
     */
    readonly instance?: ReadonlyArray<{ readonly name: string; readonly wgsl: string; readonly default?: readonly number[] }>;
    /**
     * T1658b: the textures the source names (`// @texture lens`), in the order it names them,
     * each with the plan resource wired into the input of that place (Texture 1 is the first
     * name). The Scene node declares one binding a name and binds the resource in every draw
     * that runs the author's `surface()`. Absent when the source names none. The names are
     * structural, as `code` is; the resources are what is wired.
     */
    readonly textures?: ReadonlyArray<{ readonly name: string; readonly resourceId: string }>;
    /**
     * T1910b: the source declares `fn coverage(s: SurfaceIn, p: Params) -> f32`: the material
     * CUTS. A fragment where it returns less than 0.5 is not the surface, in the picture and
     * in every pass that asks where the surface is (shadow maps, the occlusion prepass, the
     * Depth, Light Depth, Normal, Albedo and Shadow outputs, a projector's occlusion). The
     * Scene node then sweeps the geometry through the material's own program instead of the
     * position-only depth program. Absent when the source declares none. Structural.
     */
    readonly coverage?: true;
    /**
     * T1535b: where the author's `source` sits in `code` and in `paramsDeclaration`, each
     * counted from that text's own first character, every span naming the material node.
     * The Scene node places both texts into its draw pass and moves these spans there, so a
     * device error in the material's code is said on the material, on the author's line.
     * Plain data; derived from the same text `code` carries, never structural.
     */
    readonly sourceMap?: {
      readonly code: readonly MaterialSourceSpan[];
      readonly params: readonly MaterialSourceSpan[];
    };
  };
}

/**
 * T1535b: one run of a Material · WGSL's `source` copied verbatim — the shape of
 * `runtime/backend/wgsl-source-map.ts`'s `AuthoredSpan` (the domain imports no runtime).
 */
export interface MaterialSourceSpan {
  readonly parameter: string;
  readonly at: { readonly line: number; readonly column: number };
  readonly from: { readonly line: number; readonly column: number };
  readonly lines: number;
  readonly nodeId: string;
}

/**
 * T704 — a projector: a camera pose throwing a texture INTO the scene, occlusion-aware.
 * The pose is deliberately T706's trio (eye/lookAt/roll — one orientation
 * representation everywhere); the optics are the numbers a venue lens sheet prints.
 * To the renderer it is a LIGHT with a cookie: its contribution is ADDITIVE radiance,
 * never an albedo multiply (§V644 — everything outside the beam stays lit by the rig).
 */
export interface ProjectorPayload {
  readonly kind: "projector";
  readonly eye: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly roll: number;
  readonly throwRatio: number;
  readonly aspect: number;
  readonly shiftX: number;
  readonly shiftY: number;
  readonly keystoneH: number;
  readonly keystoneV: number;
  readonly brightness: number;
  /** Linear-space tint over the cookie. */
  readonly color: readonly [number, number, number];
  /** Inverse-square about the throw distance (brightness is nominal AT lookAt). */
  readonly falloff: boolean;
  /** Depth-compare against the projector's own map — a parapet shadows the wall. */
  readonly occlusion: boolean;
  /** The projected content's resource, when the cookie input is wired. */
  readonly cookieResource?: string;
}

export type ScenePayload =
  | CameraPayload
  | LightPayload
  | GeometryPayload
  | MaterialPayload
  | ProjectorPayload;

/**
 * Every scene-payload kind, as a value (T532).
 *
 * The union above is a TYPE, so nothing could iterate it — and that is how T462 shipped
 * previews for three of four kinds and nobody noticed the fourth. `geometry` had no
 * preview variant at all, so a geometry node correctly showed nothing, for a year, with
 * every suite green: absent, not broken (§V437's shape, one kind at a time).
 *
 * The two `satisfies` below make the array and the union each other's proof. A fifth kind
 * added to `ScenePayload` fails to compile until it is listed here, and
 * `scene-preview.test.ts` iterates THIS array to assert every kind has a preview variant
 * — so the new kind then fails a test until someone writes one. Neither half can be
 * skipped, and neither is a list anyone has to remember to update.
 */
export const SCENE_PAYLOAD_KINDS = ["camera", "light", "geometry", "material", "projector"] as const;

export type ScenePayloadKind = (typeof SCENE_PAYLOAD_KINDS)[number];

/** Bidirectional: every listed kind is a real payload kind, and every kind is listed. */
const _kindsAreExhaustive: readonly ScenePayload["kind"][] = SCENE_PAYLOAD_KINDS satisfies readonly ScenePayload["kind"][];
const _kindsAreComplete: ScenePayloadKind = null as unknown as ScenePayload["kind"];
void _kindsAreExhaustive;
void _kindsAreComplete;

/** The default material: what a geometry with no material reference renders with. */
export const DEFAULT_MATERIAL: MaterialPayload = {
  kind: "material",
  model: "lambert",
  baseColor: [0.8, 0.8, 0.8, 1],
  specularColor: [1, 1, 1],
  shininess: 32,
  metallic: 0,
  roughness: 0.6,
  maps: {},
};
