import type { BufferBindingDescriptor } from "../../runtime/backend/plan.ts";
import type { GeometryPayload } from "../../domain/types/scene.ts";
import { parseTopology, stripsOf, type StripSet } from "../../points/topology.ts";
import { INSTANCED_BINDING_PREFIX } from "../shaders/scene-render.wgsl.ts";
import type { SceneLinesOption } from "../shaders/scene-lines.wgsl.ts";
import { isPackedType, packedGroups } from "./instance-records.ts";

/**
 * T1889b — WHAT A LINES DRAW READS, lit or depth, in every pass of every Render and in the
 * node's own preview tile: the producer's buffers bound whole and read by offset (one
 * storage binding a producer, §V588), and the claim. The ONE answer, so a sweep and a tile
 * draw the line the picture has.
 *
 * `half` pins the half a pass reads when the caller knows better than the edge: a preview
 * runs between main frames, after the swap (T563).
 */
export function lineStorage(
  payload: GeometryPayload,
  half?: "read" | "write",
): { readonly option: SceneLinesOption; readonly buffers: BufferBindingDescriptor[]; readonly strips: StripSet } | undefined {
  if (payload.mode !== "lines" || payload.lines === undefined) return undefined;
  const strips = stripsOf(typeof payload.topology === "string" ? parseTopology(payload.topology) : (payload.topology ?? null));
  const position = payload.pairs["position"];
  if (strips === undefined || position === undefined) return undefined;
  const groups = packedGroups();
  const at = <T extends { readonly half?: "read" | "write" }>(ref: T): T => (half === undefined ? ref : { ...ref, half });
  const width = payload.scaleAttribute;
  const option = {
    position: groups.read(at(position), "vec3f"),
    ...(width === undefined || !isPackedType(width.type) ? {} : { width: { ...groups.read(at(width), width.type), ...(width.channel === undefined ? {} : { channel: width.channel }) } }),
    ...(payload.colorAttribute === undefined ? {} : { tint: groups.read(at(payload.colorAttribute), "vec4f") }),
  };
  return { option: { ...option, groups: groups.count }, buffers: groups.bindings(INSTANCED_BINDING_PREFIX), strips };
}

/**
 * T1889b — a Lines draw's own uniform rows for one pass: the claim, and the values of the
 * Geometry's line parameters. `height` is the height in pixels of the target the pass draws
 * into; the shader turns it into a pixel with the pass's own clip matrix.
 */
export function lineUniforms(payload: GeometryPayload, strips: StripSet, height: number): Record<string, number[]> {
  const lines = payload.lines ?? { radius: 0.05, tipWidth: 0.15, taperFrom: 0.6, minPixelWidth: 1, soft: 0, density: 1, shadowDensity: 1 };
  return {
    grid: [strips.cols, strips.rows, 0, 0],
    line: [lines.radius, lines.minPixelWidth, height / 2, lines.density],
    lineShape: [lines.tipWidth, lines.taperFrom, lines.soft, 0],
  };
}
