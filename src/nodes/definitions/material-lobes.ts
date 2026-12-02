import type { ParameterSchema } from "../../domain/types/parameters.ts";
import type { MaterialPayload } from "../../domain/types/scene.ts";
import { readColor, readNumber } from "./parameter-readers.ts";
import type { Params } from "./parameter-readers.ts";

/**
 * T1928b — THE SURFACE LOBES' PARAMETERS: Sheen, Fibre, Wrap and Transmission on Material ·
 * PBR and Material · WGSL (`docs/surface-lobes-design-2026-12-01.md`). One schema and one
 * reader for both nodes, as the Hair rows are, so the two cannot disagree about a default or
 * a clamp.
 *
 * Each lobe is a switch (structure: the lit draw's text) and values (uniform writes). A switch
 * off is the program the material had, byte for byte. The keys carry the lobe's name, and on
 * Material · WGSL they YIELD to a field of the author's `struct Params` of the same name
 * (T1915b's rule: the leaves have a field named `sheen`).
 */

type Lobes = NonNullable<MaterialPayload["lobes"]>;

/** What an unset parameter is. One table: the schema's defaults and the reader's fallbacks. */
export const LOBE_DEFAULTS = {
  sheenColor: [1, 1, 1, 1],
  sheenRoughness: 0.5,
  fibreTangent: "v",
  fibreWeight: 1,
  fibreRoughness: 0.3,
  wrapAmount: 0.5,
  transmissionAmount: 0.5,
  transmissionColor: [1, 1, 1, 1],
} as const;

/** The switches, by lobe. */
const SWITCHES = { sheen: "sheenLobe", fibre: "fibreLobe", wrap: "wrapLobe", transmission: "transmissionLobe" } as const;

/**
 * The lobes' parameters. `host` is Material · WGSL's: the sentence shown on every one of them
 * while its Model is not PBR (the lobes are terms of the PBR model's light).
 */
export function lobeParameters(host?: { readonly inactive: (values: Readonly<Record<string, unknown>>) => string | null }): ParameterSchema {
  const unit = { min: 0, max: 1, range: "bounded" as const };
  const under = (lobe: keyof typeof SWITCHES, label: string) => ({
    inactiveWhen: (values: Readonly<Record<string, unknown>>) => host?.inactive(values) ?? (values[SWITCHES[lobe]] === true ? null : `${label} is off.`),
  });
  const toggle = (description: string) => ({ type: "boolean" as const, default: false, compileTime: true, description, ...(host === undefined ? {} : { inactiveWhen: host.inactive }) });
  return {
    sheenLobe: {
      ...toggle(
        "A grazing layer over the whole material, as cloth and velvet have: bright where the surface turns away from the eye and lit from behind it, nothing head-on (the Charlie sheen of glTF's KHR_materials_sheen). It takes its energy from what is under it, so the material is never brighter than its base could be. Surface geometry and mesh instances.",
      ),
      label: "Sheen",
    },
    sheenLobeColor: {
      type: "color",
      label: "Sheen Color",
      default: [...LOBE_DEFAULTS.sheenColor],
      space: "display",
      ...under("sheen", "Sheen"),
      description: "The sheen's colour and strength: white is a full sheen, black none. Silk's is often a lighter or shifted hue of its base.",
    },
    sheenLobeRoughness: {
      type: "number",
      label: "Sheen Roughness",
      default: LOBE_DEFAULTS.sheenRoughness,
      ...unit,
      ...under("sheen", "Sheen"),
      description: "How far from the silhouette the sheen reaches: low is a thin bright rim (satin, short velvet), high a broad soft glow (felt, peach skin). Held at 0.125 and above.",
    },
    fibreLobe: {
      ...toggle(
        "A highlight that runs ACROSS fibres lying along the surface (satin, silk, brushed fibres): the Hair model's highlight on the surface's tangent, a band that travels along the weave as the surface or the light turns. Fibre Weight mixes the specular from the ordinary highlight toward it. Surface geometry and mesh instances.",
      ),
      label: "Fibre",
    },
    fibreLobeTangent: {
      type: "enum",
      label: "Fibre Tangent",
      default: LOBE_DEFAULTS.fibreTangent,
      compileTime: true,
      // §V831: APPEND only.
      options: [
        { value: "u", label: "U (along a row)" },
        { value: "v", label: "V (down a column)" },
        { value: "attribute", label: "Attribute" },
      ],
      ...under("fibre", "Fibre"),
      description:
        "Which way the fibres run. U: along each row of a grid (across its columns), or on a mesh the way its uv's u grows. V: down each column of a grid (from row to row: along a ribbon or a Sweep's path), or the way a mesh's v grows. Attribute: the points' `tangent` (vec3f), on a grid. A Material · WGSL reads the tangent as s.tangent and may return its own in SurfaceOut.tangent.",
    },
    fibreLobeWeight: {
      type: "number",
      label: "Fibre Weight",
      default: LOBE_DEFAULTS.fibreWeight,
      ...unit,
      ...under("fibre", "Fibre"),
      description: "How much of the specular is the fibre highlight: 0 is the ordinary highlight, 1 the fibre one alone.",
    },
    fibreLobeRoughness: {
      type: "number",
      label: "Fibre Roughness",
      default: LOBE_DEFAULTS.fibreRoughness,
      ...unit,
      ...under("fibre", "Fibre"),
      description: "The width of the band across the fibres: 0.15 is glossy satin, 0.5 dull.",
    },
    wrapLobe: {
      ...toggle(
        "Light wraps past the terminator, as in soft matter (marshmallow, wax, skin seen far off). It moves light round the shape and adds none. A surface that wraps is lit from the side the camera sees: a light behind a sheet does not light its front. Surface geometry and mesh instances.",
      ),
      label: "Wrap",
    },
    wrapLobeAmount: {
      type: "number",
      label: "Wrap Amount",
      default: LOBE_DEFAULTS.wrapAmount,
      ...unit,
      ...under("wrap", "Wrap"),
      description: "How far the light reaches round: 0 ends at the terminator, 1 lights all the way round. Under a light that casts, the surface past its terminator is in its own shadow.",
    },
    transmissionLobe: {
      ...toggle(
        "Light through a thin sheet from its far side (a leaf, paper, a balloon's skin, thin silk): each light behind the sheet lights the face the camera sees, through that light's own shadow, so a leaf glows where a lamp is behind it and not where a body stands between them. The sheet is lit from the side the camera sees, and a light behind it no longer reflects off that side. Surface geometry and mesh instances.",
      ),
      label: "Transmission",
    },
    transmissionLobeAmount: {
      type: "number",
      label: "Transmission Amount",
      default: LOBE_DEFAULTS.transmissionAmount,
      ...unit,
      ...under("transmission", "Transmission"),
      description: "The share of the diffuse light that goes through rather than back: 0 is an opaque sheet, 1 one that sends all of it through. Under a light all round it the sheet keeps its brightness.",
    },
    transmissionLobeColor: {
      type: "color",
      label: "Transmission Color",
      default: [...LOBE_DEFAULTS.transmissionColor],
      space: "display",
      ...under("transmission", "Transmission"),
      description: "Tints the light through the sheet, over the base colour: a leaf's is yellower and brighter than its face.",
    },
  };
}

/** Every key of the lobes' schema, for a host whose own keys yield (Material · WGSL). */
export const LOBE_KEYS: readonly string[] = Object.keys(lobeParameters());

/**
 * The `lobes` block of a material payload from resolved values; undefined when no lobe is on or
 * the model is not PBR. `yielded`: keys a Material · WGSL's own `struct Params` took; a lobe
 * any of whose keys was taken is off (its values are the author's numbers now).
 */
export function readLobes(values: Params, model: MaterialPayload["model"], yielded: ReadonlySet<string> = new Set()): MaterialPayload["lobes"] {
  if (model !== "pbr") return undefined;
  const on = (lobe: keyof typeof SWITCHES): boolean => values[SWITCHES[lobe]] === true && !LOBE_KEYS.some((key) => key.startsWith(lobe) && yielded.has(key));
  const unit = (key: string, fallback: number): number => Math.min(1, Math.max(0, readNumber(values, key, fallback)));
  const rgb = (key: string, fallback: readonly [number, number, number, number]): readonly [number, number, number] => {
    const colour = readColor(values, key, fallback);
    return [colour[0] ?? 1, colour[1] ?? 1, colour[2] ?? 1];
  };
  const tangent = values["fibreLobeTangent"];
  const lobes: Lobes = {
    ...(on("sheen") ? { sheen: { color: rgb("sheenLobeColor", LOBE_DEFAULTS.sheenColor), roughness: unit("sheenLobeRoughness", LOBE_DEFAULTS.sheenRoughness) } } : {}),
    ...(on("fibre")
      ? {
          fibre: {
            weight: unit("fibreLobeWeight", LOBE_DEFAULTS.fibreWeight),
            roughness: unit("fibreLobeRoughness", LOBE_DEFAULTS.fibreRoughness),
            tangent: tangent === "u" || tangent === "attribute" ? tangent : "v",
          },
        }
      : {}),
    ...(on("wrap") ? { wrap: { amount: unit("wrapLobeAmount", LOBE_DEFAULTS.wrapAmount) } } : {}),
    ...(on("transmission") ? { transmission: { amount: unit("transmissionLobeAmount", LOBE_DEFAULTS.transmissionAmount), color: rgb("transmissionLobeColor", LOBE_DEFAULTS.transmissionColor) } } : {}),
  };
  return Object.keys(lobes).length === 0 ? undefined : lobes;
}

/** The names of the lobes a material switched on, whatever its model: for saying a switch is not read. */
export function lobesSwitchedOn(values: Params): readonly string[] {
  return (Object.keys(SWITCHES) as Array<keyof typeof SWITCHES>).filter((lobe) => values[SWITCHES[lobe]] === true);
}

/** The lobes' rows of a lit pass's uniform block (`LOBE_FIELDS` in the generator), for the lobes the material has. */
export function lobeUniforms(lobes: MaterialPayload["lobes"]): Record<string, number[]> {
  if (lobes === undefined) return {};
  return {
    ...(lobes.sheen === undefined ? {} : { lobeSheen: [...lobes.sheen.color, lobes.sheen.roughness] }),
    ...(lobes.fibre === undefined ? {} : { lobeFibre: [lobes.fibre.weight, lobes.fibre.roughness, 0, 0] }),
    ...(lobes.wrap === undefined ? {} : { lobeWrap: [lobes.wrap.amount, 0, 0, 0] }),
    ...(lobes.transmission === undefined ? {} : { lobeTransmission: [...lobes.transmission.color, lobes.transmission.amount] }),
  };
}
