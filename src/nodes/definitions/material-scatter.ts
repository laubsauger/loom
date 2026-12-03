import type { CompiledNodeDescription, NodeDefinition } from "../../domain/types/node-definition.ts";
import type { MaterialPayload } from "../../domain/types/scene.ts";
import { readCompileInputs } from "./compile-context.ts";
import { readColor, readNumber } from "./parameter-readers.ts";
import type { Params } from "./parameter-readers.ts";

/**
 * T2003b — MATERIAL · SCATTER: how POINTS are lit as puffs of a medium (fog, haze, smoke, dust).
 *
 * A camera-facing card in a surface material is lit by |N·L| of a normal that faces the camera,
 * which is no puff's: a lamp behind the fog lights it least. A puff scatters the light that
 * reaches it, more of it onward the way the light was going: the Render's lights are evaluated
 * once at each splat's CENTRE (in a pass before the draw, once a point, not across the card),
 * through each casting light's shadow map at that place (so a body shadows the fog by the
 * engine's own shadow path), and through a Henyey-Greenstein phase of anisotropy g.
 *
 * Named and exposed as the renderers that light a volume do: Blender's Principled Volume and
 * Arnold's standard_volume call g Anisotropy (Unreal's height fog, Scattering Distribution) and
 * pair it with Color, Density and Emission; Unreal lights particles at their vertices, without
 * a normal, in its Volumetric PerVertex translucency modes. Notch's Volume Renderer takes
 * Light nodes and casts shadows but exposes no phase. TouchDesigner has no such MAT.
 *
 * The phase is the one Henyey-Greenstein normalised so that its average over every direction
 * is 1: (1 − g²) ÷ (1 + g² − 2g cos θ)^1.5, θ the angle between the way the light travels and
 * the way to the eye. So a puff at Anisotropy 0 takes Color × the light from every side, as a
 * matte card facing the lamp does, and under the Render's Physical shading it takes the ÷ π
 * that card takes (T1940b). The ambient is scattered evenly (the phase's average) and takes none.
 */

type Scatter = NonNullable<MaterialPayload["scatter"]>;

/** What an unset parameter is. One table: the schema's defaults and the reader's fallbacks. */
export const SCATTER_DEFAULTS = {
  color: [0.8, 0.8, 0.8, 1],
  density: 1,
  anisotropy: 0,
  emission: [1, 1, 1, 1],
  emissionStrength: 0,
} as const;

/** |g| below 1: at 1 the phase is a delta, all of the light in one direction. */
export const SCATTER_ANISOTROPY_LIMIT = 0.95;

/** The Scatter block of a material payload, from resolved values. */
export function readScatter(values: Params): Scatter {
  const emission = readColor(values, "emission", SCATTER_DEFAULTS.emission);
  const strength = Math.max(0, readNumber(values, "emissionStrength", SCATTER_DEFAULTS.emissionStrength));
  return {
    anisotropy: Math.min(SCATTER_ANISOTROPY_LIMIT, Math.max(-SCATTER_ANISOTROPY_LIMIT, readNumber(values, "anisotropy", SCATTER_DEFAULTS.anisotropy))),
    density: Math.max(0, readNumber(values, "density", SCATTER_DEFAULTS.density)),
    emission: [(emission[0] ?? 1) * strength, (emission[1] ?? 1) * strength, (emission[2] ?? 1) * strength],
  };
}

/** The Scatter model's rows of a points draw's uniform block, from a material that carries the block. */
export function scatterUniforms(material: MaterialPayload): Record<string, number[]> {
  const scatter = material.scatter ?? readScatter({});
  return {
    scatter: [scatter.anisotropy, scatter.density, 0, 0],
    emission: [...scatter.emission, 0],
  };
}

export const materialScatterNode: NodeDefinition = {
  type: "materialScatter",
  version: 1,
  title: "Material · Scatter",
  category: "render",
  description:
    "Lights POINTS as puffs of a medium: fog, haze, smoke, dust in a beam. Worn by a Geometry in Mode: Points (it is refused on any other geometry), with Blend Additive or Transparent. Each of the Render's lights in Single mode is evaluated once at a splat's centre, not across its card: through each casting light's shadow map at that place (a body shadows the fog), and through a phase that sends more light onward the way it was going (Anisotropy). So fog glows with a lamp behind it and dims in a body's shadow, whatever lamps the stage has and however they change. Color is the colour light is scattered with and Density how much of it; Emission is light a puff gives off itself, which no lamp is needed for. Per point, in the Geometry's Map mode: Tint multiplies Color and Emission, Opacity (Blend Transparent) is how much of what is behind a puff it hides, Size its size. The ambient is scattered evenly. A Light in Points mode and a Projector do not light it. With Spherical a splat is a round mote lit on the side its lights arrive from at its centre (as the screen sees it), not from a tint's alpha, and evenly where they arrive along the view; with the Geometry's Shade: Even it is lit evenly on every side. Its own tile shows its Color on the stock solid: there is no puff there to light.",
  tags: ["3d", "material", "scatter", "volume", "fog", "haze", "smoke", "dust", "particles", "anisotropy", "henyey-greenstein", "scene"],
  inputs: [],
  outputs: [{ id: "out", label: "Out", type: { kind: "material", model: "custom" } }],
  parameters: {
    color: {
      type: "color",
      label: "Color",
      default: [...SCATTER_DEFAULTS.color],
      space: "display",
      description: "The colour light is scattered with: white fog returns the light's own colour. A Geometry's Tint multiplies it, per point in Map mode.",
    },
    density: {
      type: "number",
      label: "Density",
      default: SCATTER_DEFAULTS.density,
      min: 0,
      range: "floor",
      description: "How much of the light that reaches a puff it scatters toward the eye: it multiplies Color times the light (the ambient's too), not Emission. A thin haze of many puffs wants a small value. How much of what is behind a puff it hides is the Geometry's Opacity (Blend Transparent).",
    },
    anisotropy: {
      type: "number",
      label: "Anisotropy",
      default: SCATTER_DEFAULTS.anisotropy,
      min: -SCATTER_ANISOTROPY_LIMIT,
      max: SCATTER_ANISOTROPY_LIMIT,
      range: "bounded",
      description:
        "Which way the light goes on after it meets a puff: the Henyey-Greenstein g, as Blender's and Arnold's Anisotropy and Unreal's Scattering Distribution. 0 scatters it the same way in every direction. Above 0 it goes on forward, so fog is brightest with a lamp behind it, toward the eye (stage haze is about 0.5 to 0.7; at 0.6 a lamp straight behind gives ten times what one to the side does). Below 0 it comes back toward the lamp. The light seen at an angle θ from the way the light travels is (1 − g²) ÷ (1 + g² − 2g cos θ)^1.5 of what 0 gives, which averages 1 over every direction.",
    },
    emission: {
      type: "color",
      label: "Emission",
      default: [...SCATTER_DEFAULTS.emission],
      space: "display",
      description: "The colour of the light a puff gives off itself, lit or not (embers, a glow). Times Emission Strength; a Geometry's Tint multiplies it per point.",
    },
    emissionStrength: {
      type: "number",
      label: "Emission Strength",
      default: SCATTER_DEFAULTS.emissionStrength,
      min: 0,
      range: "floor",
      description: "Multiplies Emission. 0 gives off nothing: the puff shows only the light it scatters.",
    },
  },
  compile(context): CompiledNodeDescription {
    const { parameters } = readCompileInputs(context);
    const base = readColor(parameters, "color", SCATTER_DEFAULTS.color);
    const payload: MaterialPayload = {
      kind: "material",
      model: "scatter",
      baseColor: [base[0] ?? 0.8, base[1] ?? 0.8, base[2] ?? 0.8, base[3] ?? 1],
      specularColor: [1, 1, 1],
      shininess: 32,
      metallic: 0,
      roughness: 1,
      maps: {},
      scatter: readScatter(parameters),
    };
    return { passes: [], scene: { out: payload } } as CompiledNodeDescription;
  },
};
