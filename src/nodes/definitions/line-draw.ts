import type { BufferBindingDescriptor } from "../../runtime/backend/plan.ts";
import type { GeometryPayload, ScenePairRef } from "../../domain/types/scene.ts";
import { parseTopology, stripsOf, type StripSet } from "../../points/topology.ts";
import { INSTANCED_BINDING_PREFIX } from "../shaders/scene-render.wgsl.ts";
import { lineStationCount, type SceneLinesOption } from "../shaders/scene-lines.wgsl.ts";
import { isPackedType, packedGroups } from "./instance-records.ts";

/**
 * T1889b — WHAT A LINES DRAW READS, lit or depth, in every pass of every Render and in the
 * node's own preview tile: the producer's buffers bound whole and read by offset (one
 * storage binding a producer, §V588), and the claim. The ONE answer, so a sweep and a tile
 * draw the line the picture has.
 *
 * `half` pins the half a pass reads when the caller knows better than the edge: a preview
 * runs between main frames, after the swap (T563). `shading` false is a depth sweep: it
 * reads what places a line (its points, its width, where along and which line) and none of
 * what a material reads. `fromLight` is a light's own sweep, drawn at the Geometry's Shadow
 * Subdivisions; every other pass is drawn at its Subdivisions, so the camera's depth is the
 * depth of the curve the picture has.
 *
 * `vertexCount` is the draw's: two vertices a station, an instance a line. `subdivisions`
 * is the count the pass draws at, which its uniform rows carry (`lineUniforms`).
 */
export function lineStorage(
  payload: GeometryPayload,
  half?: "read" | "write",
  shading = true,
  fromLight = false,
  /** T1915b: the draw is in a Render's mirror picture, which has its own count of pieces. */
  mirrored = false,
): { readonly option: SceneLinesOption; readonly buffers: BufferBindingDescriptor[]; readonly strips: StripSet; readonly vertexCount: number; readonly subdivisions: number } | undefined {
  if (payload.mode !== "lines" || payload.lines === undefined) return undefined;
  const strips = stripsOf(typeof payload.topology === "string" ? parseTopology(payload.topology) : (payload.topology ?? null));
  const position = payload.pairs["position"];
  if (strips === undefined || position === undefined) return undefined;
  const groups = packedGroups();
  const at = <T extends { readonly half?: "read" | "write" }>(ref: T): T => (half === undefined ? ref : { ...ref, half });
  const width = payload.scaleAttribute;
  /** An f32, or one channel of a float vector. */
  const scalar = (ref: (ScenePairRef & { readonly type: string; readonly channel?: string }) | undefined) =>
    ref === undefined || !isPackedType(ref.type) ? undefined : { ...groups.read(at(ref), ref.type), ...(ref.channel === undefined ? {} : { channel: ref.channel }) };
  const widthRead = scalar(width);
  const alongRead = scalar(payload.lines.along);
  const idRead = scalar(payload.lines.id);
  const occlusionRead = shading ? scalar(payload.lines.occlusionMap) : undefined;
  const bound = !shading
    ? []
    : (payload.lines.fields ?? []).flatMap((field) => (isPackedType(field.type) ? [[field.name, { ...groups.read(at(field.source), field.type), ...(field.channel === undefined ? {} : { channel: field.channel }) }] as const] : []));
  const subdivisions = Math.max(1, Math.min(4, Math.round((fromLight ? payload.lines.shadowSubdivisions : mirrored ? payload.lines.mirrorSubdivisions : payload.lines.subdivisions) ?? 1)));
  const option = {
    position: groups.read(at(position), "vec3f"),
    ...(widthRead === undefined ? {} : { width: widthRead }),
    ...(alongRead === undefined ? {} : { along: alongRead }),
    ...(idRead === undefined ? {} : { id: idRead }),
    ...(!shading || payload.colorAttribute === undefined ? {} : { tint: groups.read(at(payload.colorAttribute), "vec4f") }),
    ...(!shading || payload.lines.tangent === undefined ? {} : { tangent: groups.read(at(payload.lines.tangent), "vec3f") }),
    ...(!shading || payload.lines.shadeNormal === undefined ? {} : { shadeNormal: groups.read(at(payload.lines.shadeNormal), "vec3f") }),
    ...(occlusionRead === undefined ? {} : { occlusion: occlusionRead }),
    ...(!shading || bound.length === 0 ? {} : { fields: Object.fromEntries(bound) }),
    ...(subdivisions === 1 ? {} : { spline: true }),
  };
  return { option: { ...option, groups: groups.count }, buffers: groups.bindings(INSTANCED_BINDING_PREFIX), strips, vertexCount: lineStationCount(strips.cols, subdivisions) * 2, subdivisions };
}

/**
 * T1889b — a Lines draw's own uniform rows for one pass: the claim, and the values of the
 * Geometry's line parameters. `height` is the height in pixels of the target the pass draws
 * into; the shader turns it into a pixel with the pass's own clip matrix.
 *
 * KEEP COVERAGE: with fewer lines drawn (Density under 1) each is drawn wider by 1 ÷ Density,
 * so the area the coat covers, and with it how solid it reads and how dark its shadow is,
 * stays what it was at full count. Held at ten times: below a tenth the lines are few enough
 * to be seen one by one, and ropes of them are not a thinner coat.
 */
export function lineUniforms(payload: GeometryPayload, strips: StripSet, height: number, subdivisions = 1): Record<string, number[]> {
  const lines = payload.lines ?? { radius: 0.05, tipWidth: 0.15, taperFrom: 0.6, minPixelWidth: 1, soft: 0, density: 1, shadowDensity: 1, occlusion: 1 };
  const widened = lines.keepCoverage === true ? 1 / Math.max(lines.density, 0.1) : 1;
  return {
    /* z: the pieces a segment is drawn with (the pass's own: a light's sweep has its own count). */
    grid: [strips.cols, strips.rows, subdivisions === 1 ? 0 : subdivisions, 0],
    line: [lines.radius * widened, lines.minPixelWidth, height / 2, lines.density],
    lineShape: [lines.tipWidth, lines.taperFrom, lines.soft, lines.occlusion],
  };
}
