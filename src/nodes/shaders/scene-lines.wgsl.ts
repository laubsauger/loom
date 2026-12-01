import { packedAccessorWgsl, packedBindingsWgsl, type PackedRead } from "./instance-resolve.wgsl.ts";

/**
 * T1889b — LINES: strips of a pointset drawn as ribbons that face whoever looks
 * (docs/strands-hair-design-2026-12-01.md, D0 to D8, D17, D20).
 *
 * A Geometry in Lines mode draws every strip of its pointset's claim as ONE instanced
 * triangle strip: the instance is the line, the vertex index is a station along it and a
 * side. Nothing is swept into a second pointset; the vertex stage pulls the line's points
 * out of the producer's packed buffer, bound whole and read by offset (the mesh-instance
 * draw's addressing, §V588: one storage binding a producer whatever is mapped).
 *
 * THREE TEXTS, so the rasteriser can change without the node's inputs changing (D20):
 *
 *   REPRESENTATION  `lineStation(line, station)`: where the line is, which way it runs, how
 *                   thick it is there, how far along, and what its points carry for a
 *                   material to read. It knows the claim, the maps, the taper and Density.
 *                   It knows no camera, no pixel and no light.
 *   VISIBILITY      `lineVertex(line, vertex)`: the station pushed out across the one axis
 *                   the pass's VIEWER can see, and held to a floor in pixels. It knows the
 *                   target. It knows no material.
 *   SHADING         the Render's own fragment stage (`scene-render.wgsl.ts`), fed the
 *                   varyings below. It does not know how the fragment was found.
 *
 * `src/points/lines.ts` is the CPU reference of the first two, and the tests' oracle.
 *
 * A LINE IS A STAND-IN FOR A CYLINDER, which has the same silhouette from every side. So the
 * ribbon faces the pass's viewer whoever that is: the camera in the lit draw and the
 * camera's depth sweeps, the light in a shadow sweep. The lit draw's viewer is its `eye`
 * row (so whatever moves the camera of a pass moves its lines' faces with it: a preview's
 * orbit writes the eye). A depth sweep has a `viewer` row: a point (w = 1) or a direction
 * (w = 0).
 *
 * WHAT A LINE'S POINTS CARRY arrives by name, in Map mode on the Geometry, and has a
 * default when nothing is mapped (D0): the renderer invents none of it.
 */

/** Where a Lines draw reads from: the producer's buffers, bound whole. */
export interface SceneLinesOption {
  /** How many buffers are bound, as `<prefix>0..`. */
  readonly groups: number;
  readonly position: PackedRead;
  /** Size in Map mode: an f32, or one channel of a float vector, multiplying the radius per point. */
  readonly width?: PackedRead & { readonly channel?: string };
  /** Tint in Map mode: a vec4f per point. */
  readonly tint?: PackedRead;
  /** Along in Map mode: where a point is along its line, 0 to 1 (Curve Frames' `curveU`). Absent: by its place in the strip. */
  readonly along?: PackedRead & { readonly channel?: string };
  /** Id in Map mode: the line's own number, read at its first point (an f32, or a channel of a float vector). Absent: its row in the claim. */
  readonly id?: PackedRead & { readonly channel?: string };
  /** Tangent in Map mode: the direction a material shades by, a vec3f per point. Absent: the drawn line's own. Lit draws only. */
  readonly tangent?: PackedRead;
  /** Shade Normal in Map mode: the normal a lit model shades by, a vec3f per point. Absent: the tube's. Lit draws only. */
  readonly shadeNormal?: PackedRead;
  /** Occlusion in Map mode: an f32 per point multiplying the light a lit model receives. Lit draws only. */
  readonly occlusion?: PackedRead & { readonly channel?: string };
  /**
   * The material's `struct Instance` fields this Geometry bound to an attribute of its
   * points, by field name: read AT THE LINE'S FIRST POINT, one value a line, as a mesh
   * instance has one an instance. Lit draws only.
   */
  readonly fields?: Readonly<Record<string, PackedRead & { readonly channel?: string }>>;
  /**
   * T1889b slice 5: the line is SUBDIVIDED: a segment between two points is drawn with
   * several stations (`grid.z` of the pass's block says how many, 2 to 4: a value, one text
   * for all of them, §V1029), which lie on the Catmull-Rom spline through the line's points,
   * so eight points read as a curve and not as seven straight pieces with elbows. Absent: a
   * station a point, and the text a line had (§V309).
   */
  readonly spline?: boolean;
  /**
   * T1919b: the draw is of EVERY N-TH LINE: instance i is line i x `grid.w` (a value, 1 or
   * more). A node's own preview tile, where the set has more lines than the tile has
   * pixels for. Absent: instance i is line i, and the text a draw had.
   */
  readonly stride?: boolean;
}

/** The stations a line of `cols` points is drawn with at this subdivision: two vertices each. */
export const lineStationCount = (cols: number, subdivisions = 1): number => (Math.max(cols, 1) - 1) * Math.max(1, Math.min(4, Math.round(subdivisions))) + 1;

/**
 * The rows a Lines draw adds to its pass's uniform block, lit or depth. `grid` is the
 * surface block's own row and holds the claim: x = points a line, y = lines.
 */
export const LINES_PARAM_FIELDS = `  line: vec4f,              // T1889b: x = radius, y = min pixel width, z = half the target's height in pixels, w = density
  lineShape: vec4f,         // x = tip width, y = taper from, z = soft, w = occlusion (the constant; a map multiplies it)
`;
/** A depth sweep's extra row: who looks. xyz the eye, or the way to a light; w = 1 a point, 0 a direction. */
export const LINES_VIEWER_FIELD = `  viewer: vec4f,            // T1889b: who the ribbon faces
`;
/** A light's sweep's extra row (`casters`): x = the Geometry's Shadow Density. */
export const LINES_CASTERS_FIELD = `  lineShadow: vec4f,        // T1889b: x = shadow density
`;

/**
 * THE REPRESENTATION: the bindings, an accessor per attribute read, and `lineStation`.
 *
 * `lineHash` is a PCG step on the line's number, 24 bits of it as a float in [0, 1): exact
 * in f32, so the CPU reference keeps the same lines at the same Density to the line. The
 * number is the line's row in the claim, or its mapped Id, which stays the line's when the
 * pointset is re-ordered or thinned.
 *
 * A PADDED line (the curve family's D2: a line shorter than the claim repeats its last
 * point) has segments of no length. The tangent there is the last one the line had, found
 * by walking back; the ribbon has no area there whatever the tangent is.
 *
 * `normalMatrix` is the expression of the object's normal matrix in the pass's block, or
 * absent where the pass has none (a depth sweep reads no Shade Normal).
 *
 * SUBDIVIDED (`spline`), a station is a place ON THE SPLINE through the points:
 * uniform Catmull-Rom over the point before the segment, its two ends and the point after,
 * the line's ends mirrored (the missing neighbour of the first point is the first point
 * reflected through the second, so the curve leaves and arrives along its end segments). Its
 * tangent is the spline's own derivative there, which is what a material shades by: the
 * highlight runs round a bend and does not step at a point. At a point the spline's place
 * and tangent are the unsubdivided line's, so a subdivided line passes through every point
 * its solver wrote. What the points carry (width, tint, along, the maps) is linear between
 * the segment's two ends.
 */
export function linesStorageWgsl(lines: SceneLinesOption, binding: { readonly prefix: string; readonly base: number }, normalMatrix?: string): string {
  const read = (name: string, attribute: PackedRead | undefined): string =>
    attribute === undefined ? "" : `${packedAccessorWgsl(name, binding.prefix, { group: attribute.group, offset: attribute.offset, type: attribute.type })}\n`;
  const channel = (attribute: { readonly channel?: string } | undefined): string => (attribute?.channel === undefined ? "" : `.${attribute.channel}`);
  const width = lines.width === undefined ? "1.0" : `linePointWidth(slot)${channel(lines.width)}`;
  const id = lines.id === undefined ? "line" : `u32(max(linePointId(line * cols)${channel(lines.id)}, 0.0))`;
  const shadeNormalAt = (slot: string): string => (lines.shadeNormal === undefined || normalMatrix === undefined ? "vec3f(0.0)" : `(${normalMatrix} * vec4f(linePointShadeNormal(${slot}), 0.0)).xyz`);
  const shadeNormal = shadeNormalAt("slot");
  /* What a point carries, at a slot: the spline variant reads each at a segment's two ends. */
  const widthAt = (slot: string): string => (lines.width === undefined ? "1.0" : `linePointWidth(${slot})${channel(lines.width)}`);
  const alongAt = (slot: string, index: string): string => (lines.along === undefined ? `f32(${index}) / max(f32(cols - 1u), 1.0)` : `clamp(linePointAlong(${slot})${channel(lines.along)}, 0.0, 1.0)`);
  const occlusionAt = (slot: string): string => (lines.occlusion === undefined ? "1.0" : `linePointOcclusion(${slot})${channel(lines.occlusion)}`);
  /* A station a point: the text a line had before it could be subdivided, to the byte. */
  const pointStation = `fn lineStation(line: u32, station: u32) -> LineStation {
  let cols = max(u32(params.grid.x), 1u);
  let k = min(station, cols - 1u);
  let base = line * cols;
  let slot = base + k;
  let ahead = linePointWorld(base + min(k + 1u, cols - 1u));
  var back = max(k, 1u) - 1u;
  var along = ahead - linePointWorld(base + back);
  /* A run of points in one place: the last direction the line had. */
  for (var steps = 0u; steps < cols && dot(along, along) < 1e-20 && back > 0u; steps = steps + 1u) {
    back = back - 1u;
    along = ahead - linePointWorld(base + back);
  }
  let length2 = dot(along, along);
  var out: LineStation;
  out.id = ${id};
  out.local = linePointPosition(slot);
  out.position = (params.model * vec4f(out.local, 1.0)).xyz;
  out.tangent = select(vec3f(0.0, 0.0, 1.0), along / sqrt(max(length2, 1e-30)), length2 >= 1e-20);
  out.along = ${lines.along === undefined ? "f32(k) / max(f32(cols - 1u), 1.0)" : `clamp(linePointAlong(slot)${channel(lines.along)}, 0.0, 1.0)`};
  let taper = mix(1.0, params.lineShape.x, smoothstep(params.lineShape.y, 1.0, out.along));
  let kept = lineHash(out.id) < params.line.w;
  out.radius = select(0.0, max(params.line.x * ${width} * taper, 0.0), kept);
  out.tint = ${lines.tint === undefined ? "vec4f(1.0)" : "linePointTint(slot)"};
  out.flow = ${lines.tangent === undefined ? "out.tangent" : "(params.model * vec4f(linePointTangent(slot), 0.0)).xyz"};
  out.shade = vec4f(${shadeNormal}, params.lineShape.w${lines.occlusion === undefined ? "" : ` * linePointOcclusion(slot)${channel(lines.occlusion)}`});
  return out;
}
`;
  const splineStation = `fn lineStation(line: u32, station: u32) -> LineStation {
  let cols = max(u32(params.grid.x), 1u);
  let last = cols - 1u;
  /* The segment the station is in and how far through it; the last station is the last point. */
  let pieces = max(u32(params.grid.z), 1u);
  let k = min(station / pieces, last);
  let f = select(f32(station % pieces) / f32(pieces), 0.0, station / pieces >= last);
  let base = line * cols;
  let slot = base + k;
  let next = base + min(k + 1u, last);
  let p1 = linePointPosition(slot);
  let p2 = linePointPosition(next);
  /* The neighbours, mirrored at the line's ends. */
  let p0 = select(linePointPosition(base + max(k, 1u) - 1u), 2.0 * p1 - p2, k == 0u);
  let p3 = select(linePointPosition(base + min(k + 2u, last)), 2.0 * p2 - p1, k + 2u > last);
  let a = 2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3;
  let b = -p0 + 3.0 * p1 - 3.0 * p2 + p3;
  var out: LineStation;
  out.id = ${id};
  out.local = 0.5 * (2.0 * p1 + (p2 - p0) * f + a * (f * f) + b * (f * f * f));
  out.position = (params.model * vec4f(out.local, 1.0)).xyz;
  var along = (params.model * vec4f(0.5 * ((p2 - p0) + 2.0 * a * f + 3.0 * b * (f * f)), 0.0)).xyz;
  /* A run of points in one place (a padded line): the last direction the line had. */
  var back = max(k, 1u) - 1u;
  for (var steps = 0u; steps < cols && dot(along, along) < 1e-20 && back > 0u; steps = steps + 1u) {
    back = back - 1u;
    along = linePointWorld(next) - linePointWorld(base + back);
  }
  let length2 = dot(along, along);
  out.tangent = select(vec3f(0.0, 0.0, 1.0), along / sqrt(max(length2, 1e-30)), length2 >= 1e-20);
  out.along = mix(${alongAt("slot", "k")}, ${alongAt("next", "min(k + 1u, last)")}, f);
  let taper = mix(1.0, params.lineShape.x, smoothstep(params.lineShape.y, 1.0, out.along));
  let kept = lineHash(out.id) < params.line.w;
  out.radius = select(0.0, max(params.line.x * mix(${widthAt("slot")}, ${widthAt("next")}, f) * taper, 0.0), kept);
  out.tint = ${lines.tint === undefined ? "vec4f(1.0)" : "mix(linePointTint(slot), linePointTint(next), f)"};
  out.flow = ${lines.tangent === undefined ? "out.tangent" : "(params.model * vec4f(mix(linePointTangent(slot), linePointTangent(next), f), 0.0)).xyz"};
  out.shade = vec4f(mix(${shadeNormalAt("slot")}, ${shadeNormalAt("next")}, f), params.lineShape.w * mix(${occlusionAt("slot")}, ${occlusionAt("next")}, f));
  return out;
}
`;
  return `${packedBindingsWgsl(binding.prefix, lines.groups, binding.base)}${read("linePointPosition", lines.position)}${read("linePointWidth", lines.width)}${read("linePointTint", lines.tint)}${read("linePointAlong", lines.along)}${read("linePointId", lines.id)}${read("linePointTangent", lines.tangent)}${normalMatrix === undefined ? "" : read("linePointShadeNormal", lines.shadeNormal)}${read("linePointOcclusion", lines.occlusion)}
struct LineStation {
  position: vec3f,   // world
  local: vec3f,      // the pointset's own frame, before the object transform
  tangent: vec3f,    // unit, first point to last: the drawn line's own
  radius: f32,       // world units; 0 where the line is not drawn
  along: f32,        // 0 at the first point, 1 at the last
  tint: vec4f,
  flow: vec3f,       // the direction a material shades by: the mapped Tangent, or the line's own
  shade: vec4f,      // xyz = the mapped Shade Normal (zero: none), w = occlusion
  id: u32,           // the line's own number
};

fn lineHash(line: u32) -> f32 {
  var x = line * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  return f32(x >> 8u) / 16777216.0;
}

/* The line an instance of the draw is (T1919b: a strided draw's is every grid.w-th). */
fn lineRow(drawn: u32) -> u32 {
  return ${lines.stride === true ? "drawn * max(u32(params.grid.w), 1u)" : "drawn"};
}

fn linePointWorld(slot: u32) -> vec3f {
  return (params.model * vec4f(linePointPosition(slot), 1.0)).xyz;
}

${lines.spline === true ? splineStation : pointStation}`;
}

/**
 * THE VISIBILITY: a station pushed out to one side, toward the pass's viewer.
 *
 * `side` is the one direction across the line the viewer can see, cross(tangent, toViewer).
 * It has no length when the line points at the viewer. A fixed fallback below a threshold
 * (Beam's, `scene-render.wgsl.ts`) pops; this turns continuously into a direction
 * perpendicular to the view over the last seven degrees, where the segment's projected
 * length is next to nothing, so the area in which the direction is arbitrary is bounded by
 * a width squared.
 *
 * THE FLOOR: a ribbon narrower than `line.y` pixels is drawn that wide, and `thin` (its true
 * width over its drawn width) goes to the fragment stage as its coverage. A pixel is read
 * off the pass's own clip matrix: the length of its second row is projection[1][1] (a view
 * matrix turns and moves and scales nothing), and `line.z` is half the target's height, so
 * a world unit at clip w is that many pixels over w. A supersampled scratch and a shadow
 * map each floor in their own pixels, and a camera that zooms needs no second uniform.
 *
 * `matrix` is the pass's clip matrix and `viewer` who looks (a vec4f: xyz, w = 1 a point,
 * 0 a direction), each by the expression its uniform block gives it.
 *
 * `casters` (a light's sweep): A DEPTH MAP HOLDS NO PART OF A TEXEL. A line thinner than a
 * texel of the light's map, floored to one, would cast a whole texel of shadow: a coat of
 * lines a third of a texel wide would cast three times its shadow. So a station of such a
 * line is drawn into the sweep only when the line's own number is under `thin` (its true
 * width over the floor) times Shadow Density: of a coat of lines a third of a texel wide a
 * third cast, and the receiver's filter averages them to the coat's own density. The number
 * is the line's and the same on every frame, so the shadow does not boil; and it is another
 * number than Density's, so the lines that cast are not the lines that are drawn first. A
 * line at least a texel wide always casts.
 */
export function linesVisibilityWgsl(matrix: string, viewer: string, casters = false): string {
  return `struct LineVertex {
  world: vec3f,
  side: vec3f,       // across the line, as long as the ribbon is wide there
  coord: vec4f,      // x = across (-1..1), y = along (0..1), z = thin (true ÷ drawn width), w = drawn half-width in pixels
  station: LineStation,
};

fn lineSide(tangent: vec3f, position: vec3f) -> vec3f {
  let viewer = ${viewer};
  let toViewer = select(viewer.xyz, viewer.xyz - position, viewer.w > 0.5);
  let view = toViewer / max(length(toViewer), 1e-6);
  let seen = cross(tangent, view);
  let sine = length(seen);
  let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(view.y) > 0.9);
  var fallback = normalize(cross(view, helper));
  fallback = select(fallback, -fallback, dot(fallback, seen) < 0.0);
  return normalize(mix(fallback, seen / max(sine, 1e-6), smoothstep(0.0, 0.12, sine)));
}

fn lineVertex(line: u32, vertex: u32) -> LineVertex {
  let station = lineStation(line, vertex / 2u);
  let across = f32(vertex & 1u) * 2.0 - 1.0;
  let side = lineSide(station.tangent, station.position);
  let depth = max(abs((${matrix} * vec4f(station.position, 1.0)).w), 1e-6);
  let rowY = vec3f(${matrix}[0].y, ${matrix}[1].y, ${matrix}[2].y);
  let pixelsPerUnit = max(length(rowY) * params.line.z, 1e-6) / depth;
  let floorRadius = 0.5 * params.line.y / pixelsPerUnit;
  let floored = select(0.0, max(station.radius, floorRadius), station.radius > 0.0);
${
    casters
      ? `  let casts = lineHash(station.id + 2654435769u) < (station.radius / max(floored, 1e-30)) * params.lineShadow.x;
  let drawn = select(0.0, floored, casts);`
      : "  let drawn = floored;"
  }
  var out: LineVertex;
  out.world = station.position + side * (across * drawn);
  /* The side, as long as the ribbon is wide: the fragment stage reads the radius off it. */
  out.side = side * drawn;
  out.station = station;
  out.coord = vec4f(across, station.along, select(0.0, station.radius / max(drawn, 1e-30), drawn > 0.0), drawn * pixelsPerUnit);
  return out;
}
`;
}

/**
 * The lit draw's vertex stage: the surface's own `VertexOut` fields (so the fragment stage is
 * the surface's), and what a line adds. `normal` carries the direction the ribbon faces; the
 * fragment stage builds the normal it shades by from `lineSide`, `lineTangent` and the
 * across coordinate, because two normals that oppose each other across the width interpolate
 * through nothing.
 */
export function linesVertexWgsl(carriesLocal: boolean, invariant = false): string {
  return `struct VertexOut {
  ${invariant ? "@invariant " : ""}@builtin(position) position: vec4f,
  @location(0) normal: vec3f,
  @location(1) world: vec3f,
  @location(2) uv: vec2f,
  @location(3) tint: vec4f,
  @location(4) lineCoord: vec4f,
  @location(5) lineSide: vec3f,
${carriesLocal ? "  @location(6) local: vec3f,\n  @location(7) localNormal: vec3f,\n" : ""}  @location(8) @interpolate(flat) slot: u32,
  @location(9) lineTangent: vec3f,
  @location(10) lineFlow: vec3f,
  @location(11) lineShade: vec4f,
  @location(12) @interpolate(flat) lineId: u32,
};

${linesVisibilityWgsl("params.viewProjection", "vec4f(params.eye.xyz, 1.0)")}
@vertex
fn vs(@builtin(vertex_index) vertex: u32, @builtin(instance_index) drawn: u32) -> VertexOut {
  let line = lineRow(drawn);
  let placed = lineVertex(line, vertex);
  var out: VertexOut;
  out.position = params.viewProjection * vec4f(placed.world, 1.0);
  out.normal = normalize(cross(placed.side, placed.station.tangent) + vec3f(0.0, 0.0, 1e-30));
  out.world = placed.world;
  out.uv = vec2f(placed.coord.x * 0.5 + 0.5, placed.coord.y);
  out.tint = placed.station.tint;
  out.lineCoord = placed.coord;
  out.lineSide = placed.side;${carriesLocal ? "\n  out.local = placed.station.local;\n  out.localNormal = out.normal;" : ""}
  out.slot = line;
  out.lineTangent = placed.station.tangent;
  out.lineFlow = placed.station.flow;
  out.lineShade = placed.station.shade;
  out.lineId = placed.station.id;
  return out;
}`;
}

/**
 * The fragment stage's reading of a line, in front of the surface's own head.
 *
 * THE TUBE NORMAL. Across the width it runs from one side, over the direction the ribbon
 * faces, to the other, as a cylinder's does, so pbr, phong and lambert light a line as a
 * round cable. `lineNormal` then stands where the surface reads `input.normal`: the mapped
 * Shade Normal where the points carry one (the body a coat grows on, so the coat turns from
 * a light as the body does), the tube's otherwise. The soft edge below reads the across
 * coordinate itself, never this one.
 *
 * `lineWorld` is THE PLACE ON THE TUBE the fragment shows: the ribbon's own point lifted
 * toward the viewer by the tube's height there, and it stands where the surface reads
 * `input.world`. Lighting is then a cylinder's (a point light's direction, the view vector),
 * and so is a shadow received: the ribbon the camera is shown and the ribbon the light is
 * shown cross each other through the axis, and a fragment placed on the camera's flat
 * ribbon would lie BEHIND the light's across half the line's width and shadow itself there.
 * On the tube, a point the light can reach is in front of the light's ribbon by the radius
 * times its own lambert term, and a point it cannot reach is dark already.
 *
 * `lineLight` is the Geometry's Occlusion at this point: it multiplies the light a lit
 * model receives, a light's and the ambient's.
 *
 * SOFT (`lineShape.z`): the edge falls off over that share of the half-width, for lines
 * that are light (Blend: Additive). 0 is a hard edge and coverage 1.
 */
export const LINES_FRAGMENT_HEAD_WGSL = `  let lineT = normalize(input.lineTangent);
  /* A ribbon a pixel wide or less is one sample of its whole width: its normal there is the
     width's mean, the direction it faces, and not whichever side the pixel's centre fell on
     (a coat of such lines would sparkle, each a different shade). The round normal comes in
     between one pixel of width and two. */
  let lineAcross = clamp(input.lineCoord.x, -1.0, 1.0) * clamp(2.0 * input.lineCoord.w - 1.0, 0.0, 1.0);
  let lineRadius = length(input.lineSide);
  let lineS = (input.lineSide - lineT * dot(lineT, input.lineSide)) / max(lineRadius, 1e-30);
  let lineHeight = sqrt(max(1.0 - lineAcross * lineAcross, 0.0));
  let lineTube = cross(lineS, lineT) * lineHeight + lineS * lineAcross;
  let lineShaded = dot(input.lineShade.xyz, input.lineShade.xyz);
  let lineNormal = select(lineTube, input.lineShade.xyz / sqrt(max(lineShaded, 1e-30)), lineShaded > 1e-12);
  let lineWorld = input.world + cross(lineS, lineT) * (lineHeight * lineRadius);
  let lineLight = input.lineShade.w;
`;
export const LINES_COVER_WGSL = `  let lineSoft = params.lineShape.z;
  let cover = select(1.0, clamp((1.0 - abs(input.lineCoord.x)) / max(lineSoft, 1e-4), 0.0, 1.0), lineSoft > 0.0);
`;

/**
 * T1889b slice 4 — HOW MUCH OF ITS DRAWN RIBBON A LINE COVERS: `thin` (its true width over
 * the width the floor drew it at) times a fade over the last twentieth of the line, so a
 * line ends and is not cut. 1 for a line wider than the floor, away from its tip.
 */
export const LINES_ALPHA_WGSL = "clamp(input.lineCoord.z, 0.0, 1.0) * (1.0 - smoothstep(0.95, 1.0, input.lineCoord.y))";
/** The same, for lines that are LIGHT (Blend: Additive): their colour carries the coverage, and light sums. */
export const LINES_FADE_COVER_WGSL = `  let lineSoft = params.lineShape.z;
  let cover = select(1.0, clamp((1.0 - abs(input.lineCoord.x)) / max(lineSoft, 1e-4), 0.0, 1.0), lineSoft > 0.0) * ${LINES_ALPHA_WGSL};
`;

/**
 * THE COVERAGE MASK, the fragment stage of a line's depth prepass (`linesCoverageWgsl` in
 * `scene-render.wgsl.ts`). A line thinner than a pixel is drawn a pixel wide (the floor) and
 * covers only its share of it. That share is written as a SAMPLE MASK: of the target's
 * `samples` samples, `floor(alpha × samples + d)` are kept; which samples, by a turn of the
 * line's own. Opaque: the kept samples write depth and the rest are whoever is behind, so a
 * coat of thin lines is soft and overlaps need no order.
 *
 * d IS THE LINE'S OWN NUMBER AND THE SAME IN EVERY PIXEL OF IT, so a line keeps one count of
 * samples for as long as its width holds: a line three tenths of a pixel wide is one sample
 * in four from end to end (in a fifth of such lines, two), a thin line that is CONTINUOUS.
 * The share alpha is met over the lines of a coat and not over the pixels of one line. Where
 * a line tapers, its count steps down, and it ENDS where alpha × samples + d falls under 1:
 * a tip thinner than a sample is drawn shorter, each line by its own number, and never as
 * dots. (d was the line's and the pixel's until 2026-12-01: every pixel of a line then drew
 * its own count, a line a tenth of a pixel wide was one sample in some pixels and none in the
 * next, and a coat's fringe was sand with single pixels standing off it.)
 *
 * The numbers are the line's and never the frame's or the pixel's: a still line has a still
 * mask, and a line that moves carries its mask with it. At one sample (no antialiasing, or each sample of a supersampled scratch) the mask is
 * one bit and the ribbon's own edge is worked out (`across` and the drawn half-width, in
 * pixels) where the rasteriser's samples would have given it.
 *
 * `src/points/lines.ts` (`lineMask`) is the same arithmetic.
 */
export function linesMaskWgsl(samples: number): string {
  const count = samples > 1 ? 4 : 1;
  const edge = count > 1 ? "" : " * clamp((1.0 - abs(input.lineCoord.x)) * input.lineCoord.w + 0.5, 0.0, 1.0)";
  return `struct CoverageOut {
  @location(0) color: vec4f,
  @builtin(sample_mask) mask: u32,
};

@fragment
fn fs(input: VertexOut) -> CoverageOut {
  let alpha = ${LINES_ALPHA_WGSL}${edge};
  let dither = lineHash(input.lineId + 26699u);
  let kept = min(u32(floor(alpha * ${count}.0 + dither)), ${count}u);
  let turn = min(u32(lineHash(input.lineId + 15485863u) * ${count}.0), ${count - 1}u);
  let run = (1u << kept) - 1u;
  let mask = ((run << turn) | (run >> (${count}u - turn))) & ${(1 << count) - 1}u;
  /* The colour is the lit draw's to write, at exactly these samples (its depth test is EQUAL). */
  return CoverageOut(vec4f(0.0, 0.0, 0.0, 1.0), mask);
}`;
}
