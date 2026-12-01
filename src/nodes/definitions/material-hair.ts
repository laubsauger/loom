import type { CompiledNodeDescription, NodeDefinition } from "../../domain/types/node-definition.ts";
import type { ParameterSchema } from "../../domain/types/parameters.ts";
import type { MaterialPayload } from "../../domain/types/scene.ts";
import { readCompileInputs } from "./compile-context.ts";
import { readColor, readNumber } from "./parameter-readers.ts";
import type { Params } from "./parameter-readers.ts";

/**
 * T1889b — MATERIAL · HAIR: how lines are lit as fibers
 * (docs/strands-hair-design-2026-12-01.md, D11, D14, D16).
 *
 * A lighting model beside pbr, phong, lambert and unlit, and the only place in the engine
 * the word hair appears: the Geometry's Lines mode draws lines and knows nothing of what
 * they are. The model lights LINES only, because it is lit by the direction a line runs,
 * and a surface has none; the Render refuses it on any other geometry by name.
 *
 * Its parameters are one schema, shared by this node and by Material · WGSL with Model:
 * Hair, and one reader, so the two cannot disagree about a default or a clamp.
 *
 * On Material · WGSL every one of them is PREFIXED (`hairShift`, `hairRootColor`): that
 * node's other controls are the fields of the author's own `struct Params`, a field may not
 * have the name of a parameter the node already has, and saved networks hold fields named
 * `shift` and `scatter` (the gate `never-effective.test.ts` found one the day these were
 * added bare).
 */

/** The key a Hair parameter has on a host that prefixes it. */
const keyOf = (key: string, prefixed: boolean): string => (prefixed ? `hair${key.charAt(0).toUpperCase()}${key.slice(1)}` : key);

type Hair = NonNullable<MaterialPayload["hair"]>;

/** What an unset parameter is. One table: the schema's defaults and the reader's fallbacks. */
export const HAIR_DEFAULTS = {
  rootColor: [0.35, 0.35, 0.35, 1],
  rootExtent: 0.3,
  tipColor: [1, 1, 1, 1],
  tipFrom: 0.8,
  colorVariation: 0.1,
  roughnessVariation: 0.2,
  shift: 3,
  shiftVariation: 0.3,
  specular: 1,
  scatter: 1,
  wrap: 0.5,
  selfShadow: 1,
  rootShade: 0.4,
  shadeExtent: 0.5,
  shadow: "attenuated",
  shadowAbsorption: 40,
  lobes: "primary",
  secondary: 1,
  backlit: 1,
  shadeColor: 1,
} as const;

/**
 * The Hair model's own parameters. `host` is Material · WGSL's: the sentence shown on every
 * one of them while its model is another, and the prefix on their keys. The Hair node passes
 * none.
 */
export function hairParameters(host?: { readonly inactive: (values: Readonly<Record<string, unknown>>) => string | null }): Record<string, ParameterSchema[string]> {
  const when = host === undefined ? {} : { inactiveWhen: host.inactive };
  const unit = { min: 0, max: 1, range: "bounded" as const };
  const bare: Record<string, ParameterSchema[string]> = {
    rootColor: {
      type: "color",
      label: "Root Color",
      default: [...HAIR_DEFAULTS.rootColor],
      space: "display",
      ...when,
      description: "Multiplies the colour at a line's first point and fades out over Root Extent: darker roots give a coat depth. White is no change.",
    },
    rootExtent: { type: "number", label: "Root Extent", default: HAIR_DEFAULTS.rootExtent, ...unit, ...when, description: "The share of a line, from its first point, over which Root Color fades to the line's own colour." },
    tipColor: { type: "color", label: "Tip Color", default: [...HAIR_DEFAULTS.tipColor], space: "display", ...when, description: "Multiplies the colour toward a line's last point, from Tip From on. White is no change." },
    tipFrom: { type: "number", label: "Tip From", default: HAIR_DEFAULTS.tipFrom, ...unit, ...when, description: "Where along a line (0 its first point, 1 its last) Tip Color begins." },
    colorVariation: { type: "number", label: "Color Variation", default: HAIR_DEFAULTS.colorVariation, ...unit, ...when, description: "How much each line's brightness differs from the next, by the line's own number: the same on every frame. 0 is one colour." },
    roughnessVariation: { type: "number", label: "Roughness Variation", default: HAIR_DEFAULTS.roughnessVariation, ...unit, ...when, description: "How much each line's Roughness differs from the next: some fibers keep a tight highlight, some a broad one." },
    shift: {
      type: "number",
      label: "Shift",
      default: HAIR_DEFAULTS.shift,
      min: -20,
      max: 20,
      range: "bounded",
      ...when,
      description: "The tilt of a fiber's scales, in degrees: it moves the highlight along the line, toward its first point for a positive value. Real hair is about 3.",
    },
    shiftVariation: { type: "number", label: "Shift Variation", default: HAIR_DEFAULTS.shiftVariation, ...unit, ...when, description: "How much each line's Shift differs from the next, which breaks one band of highlight into many." },
    specular: { type: "number", label: "Specular", default: HAIR_DEFAULTS.specular, min: 0, range: "floor", ...when, description: "The strength of the highlight that runs across the fibers. It is weak when the light is behind the camera and strong at grazing angles, as a hair's is." },
    scatter: { type: "number", label: "Scatter", default: HAIR_DEFAULTS.scatter, min: 0, range: "floor", ...when, description: "The strength of the coat's own soft colour under a light: light that has bounced among the fibers." },
    wrap: {
      type: "number",
      label: "Wrap",
      default: HAIR_DEFAULTS.wrap,
      ...unit,
      ...when,
      description: "How far a light reaches round the body the coat grows on. 0 ends at the body's own terminator; 1 lights it all the way round. Read against the Geometry's Shade Normal (the body's normal at each root); without one, against each line's own roundness.",
    },
    selfShadow: { type: "number", label: "Self Shadow", default: HAIR_DEFAULTS.selfShadow, ...unit, ...when, description: "How much of Root Shade is applied. 0 lights a line the same from root to tip." },
    rootShade: { type: "number", label: "Root Shade", default: HAIR_DEFAULTS.rootShade, ...unit, ...when, description: "The share of the light a line keeps at its first point, deep in the coat. It rises to all of it over Shade Extent." },
    shadeExtent: { type: "number", label: "Shade Extent", default: HAIR_DEFAULTS.shadeExtent, ...unit, ...when, description: "The share of a line, from its first point, over which Root Shade rises to full light." },
    lobes: {
      type: "enum",
      label: "Lobes",
      default: HAIR_DEFAULTS.lobes,
      compileTime: true,
      options: [
        { value: "primary", label: "Primary" },
        { value: "secondary", label: "Primary + Secondary" },
        { value: "full", label: "Full" },
      ],
      ...when,
      description:
        "Which paths of light through a fiber are lit; a path that is not chosen costs nothing. Primary: the white highlight off the fiber's surface, and the coat's soft colour. Primary + Secondary: also the COLOURED glint of light that went into the fiber and came back (wider, on the other side of the white one), and Shade Color, which keeps a light coat's colour in its own shadow. Full: also light THROUGH the fibers, which makes a fringe glow against a light behind it (a rim). A light, bright coat wants Full; a dark one loses little with Primary.",
    },
    secondary: { type: "number", label: "Secondary", default: HAIR_DEFAULTS.secondary, min: 0, range: "floor", ...when, description: "Lobes: Secondary or Full. The strength of the coloured glint." },
    backlit: { type: "number", label: "Backlit", default: HAIR_DEFAULTS.backlit, min: 0, range: "floor", ...when, description: "Lobes: Full. The strength of light through the fibers. It reaches a fiber only where the body it grows on is not between it and the light (read off the Geometry's Shade Normal), so a rim lights the fringe and not the chest." },
    shadeColor: {
      type: "number",
      label: "Shade Color",
      default: HAIR_DEFAULTS.shadeColor,
      ...unit,
      ...when,
      description: "Lobes: Secondary or Full. How much a fiber in shade (in a light's shadow, or deep in the coat by the Geometry's Occlusion) takes its neighbours' colour: at 1 the shaded side of a pink coat is deep pink; at 0 it is the same pink, darker, which reads grey beside the lit side.",
    },
    shadow: {
      type: "enum",
      label: "Shadow",
      default: HAIR_DEFAULTS.shadow,
      compileTime: true,
      options: [
        { value: "attenuated", label: "Attenuated" },
        { value: "hard", label: "Hard" },
      ],
      ...when,
      description:
        "How a line takes a directional or spot light's shadow map. Attenuated: by how deep it sits behind what the light saw first, so a fiber just under the coat's surface is nearly lit and one deep inside is dark; a body in front of the coat shadows it as before. Hard: in or out, as every other surface.  ",
    },
    shadowAbsorption: {
      type: "number",
      label: "Shadow Absorption",
      default: HAIR_DEFAULTS.shadowAbsorption,
      min: 0,
      range: "floor",
      ...when,
      description: "Shadow: Attenuated. How fast light dies inside the coat, per scene unit of depth behind its lit surface: the light left is exp(-absorption × depth). 40 leaves a third of it 2.7 cm in (at 1 unit a metre). Raise it for a dense coat.",
    },
  };
  return Object.fromEntries(Object.entries(bare).map(([key, schema]) => [keyOf(key, host !== undefined), schema]));
}

/**
 * The Hair block of a material payload, from resolved values: this compile's and its value
 * function's. `prefixed`: the values are Material · WGSL's, under the prefixed keys.
 */
export function readHair(values: Params, prefixed = false): Hair {
  const rgb = (key: "rootColor" | "tipColor"): [number, number, number] => {
    const colour = readColor(values, keyOf(key, prefixed), [...HAIR_DEFAULTS[key]] as [number, number, number, number]);
    return [colour[0] ?? 1, colour[1] ?? 1, colour[2] ?? 1];
  };
  const number = (key: Exclude<keyof typeof HAIR_DEFAULTS, "rootColor" | "tipColor" | "shadow" | "lobes">, low: number, high: number): number =>
    Math.min(high, Math.max(low, readNumber(values, keyOf(key, prefixed), HAIR_DEFAULTS[key])));
  return {
    rootColor: rgb("rootColor"),
    rootExtent: number("rootExtent", 0, 1),
    tipColor: rgb("tipColor"),
    tipFrom: number("tipFrom", 0, 1),
    colorVariation: number("colorVariation", 0, 1),
    roughnessVariation: number("roughnessVariation", 0, 1),
    shift: number("shift", -20, 20),
    shiftVariation: number("shiftVariation", 0, 1),
    specular: number("specular", 0, Number.MAX_VALUE),
    scatter: number("scatter", 0, Number.MAX_VALUE),
    wrap: number("wrap", 0, 1),
    selfShadow: number("selfShadow", 0, 1),
    rootShade: number("rootShade", 0, 1),
    shadeExtent: number("shadeExtent", 0, 1),
    shadow: values[keyOf("shadow", prefixed)] === "hard" ? "hard" : "attenuated",
    lobes: values[keyOf("lobes", prefixed)] === "secondary" ? "secondary" : values[keyOf("lobes", prefixed)] === "full" ? "full" : "primary",
    secondary: number("secondary", 0, Number.MAX_VALUE),
    backlit: number("backlit", 0, Number.MAX_VALUE),
    shadeColor: number("shadeColor", 0, 1),
    shadowAbsorption: number("shadowAbsorption", 0, Number.MAX_VALUE),
  };
}

/** The Hair model's rows of a lit pass's uniform block (`HAIR_PARAM_FIELDS`), from a material that carries the block. */
export function hairUniforms(material: MaterialPayload): Record<string, number[]> {
  const hair = material.hair ?? readHair({});
  return {
    hairRoot: [...hair.rootColor, hair.rootExtent],
    hairTip: [...hair.tipColor, hair.tipFrom],
    hairLobe: [0, (hair.shift * Math.PI) / 180, hair.specular, hair.scatter],
    hairVary: [hair.colorVariation, hair.roughnessVariation, hair.shiftVariation, hair.wrap],
    hairShade: [hair.selfShadow, hair.rootShade, hair.shadeExtent, hair.shadowAbsorption],
    /* The row the lobes beyond the primary declare, and only they. */
    ...(hair.lobes === "secondary" || hair.lobes === "full" ? { hairMore: [hair.secondary ?? 1, hair.backlit ?? 1, hair.shadeColor ?? 1, 0] } : {}),
  };
}

export const materialHairNode: NodeDefinition = {
  type: "materialHair",
  version: 1,
  title: "Material · Hair",
  category: "render",
  description:
    "Lights LINES as fibers: hair, fur, grass, thread. Worn by a Geometry in Mode: Lines (it is refused on any other geometry: the model is lit by the direction a line runs). A highlight runs ACROSS the fibers and travels along them as they or the light move (Roughness is its width, Shift where it sits, Specular its strength); the coat's own colour is soft light on the body the lines grow from, darker at the roots (Root Color, Root Shade). Each line differs a little from the next by its own number, the same on every frame (the three Variations). What the points must carry is on the Geometry, in Map mode: Shade Normal (the body's normal at each root, so the coat turns from a light as the body does), Occlusion (how deep a point sits in the coat), Tint. Under a key that casts, Shadow: Attenuated lets light die gradually inside the coat (a directional, a point or a casting spot alike). Lobes adds the coloured secondary glint, colour kept in shade, and light through the fringe against a rim: a light, bright coat wants Full.",
  tags: ["3d", "material", "hair", "fur", "fiber", "strands", "lines", "scene"],
  /* Its own tile shows its Color on the stock solid: there is no line there to light. The look is on the tile of a Geometry in Lines mode that wears it. */
  inputs: [],
  outputs: [{ id: "out", label: "Out", type: { kind: "material", model: "custom" } }],
  parameters: {
    color: { type: "color", label: "Color", default: [0.55, 0.55, 0.55, 1], space: "display", description: "The fibers' colour. A Geometry's Tint multiplies it, per line or per point in Map mode." },
    roughness: { type: "number", label: "Roughness", default: 0.3, min: 0, max: 1, range: "bounded", description: "The width of the highlight along a fiber: 0.15 is glossy, 0.5 is dull." },
    ...hairParameters(),
  },
  compile(context): CompiledNodeDescription {
    const { parameters } = readCompileInputs(context);
    const base = readColor(parameters, "color", [0.55, 0.55, 0.55, 1]);
    const payload: MaterialPayload = {
      kind: "material",
      model: "hair",
      baseColor: [base[0] ?? 0.55, base[1] ?? 0.55, base[2] ?? 0.55, base[3] ?? 1],
      specularColor: [1, 1, 1],
      shininess: 32,
      metallic: 0,
      roughness: readNumber(parameters, "roughness", 0.3),
      maps: {},
      hair: readHair(parameters),
    };
    return { passes: [], scene: { out: payload } } as CompiledNodeDescription;
  },
};

/**
 * T1915b — a lit material READS THE RENDER'S MIRROR PLANE (Material · Phong, PBR and WGSL;
 * here because all three import this file). The keys carry the feature's name, so they take
 * no plausible name out of a Material · WGSL's own `struct Params` (`mirror` was one, and a
 * saved component had it). `mirrorPlane` is structure (the mirror
 * picture's bindings and the text that reads them); the strength is a value.
 */
export const MIRROR_PARAMETERS: ParameterSchema = {
  mirrorPlane: {
    type: "boolean",
    label: "Mirror Plane",
    default: false,
    compileTime: true,
    description:
      "This surface lies in its Render's Mirror Plane and shows the mirror picture: the scene reflected in the plane, added by this material's Fresnel (a dielectric returns about 4 % seen from above and nearly all at a glancing angle; Metallic 1 returns it all, tinted by the colour) and blurred by Roughness with the reflected thing's distance from the plane. It stands in for the environment's reflection there. Needs Mirror Plane on in the Render; a surface off the plane (beyond the Render's Mirror Tolerance) reads none. A geometry wearing this is the mirror and is not drawn in the mirror picture. Surface geometry and mesh instances.",
  },
  mirrorPlaneReflection: {
    type: "number",
    label: "Mirror Plane Reflection",
    default: 1,
    min: 0,
    range: "floor",
    description: "Scales the mirror picture this surface adds, on top of its Fresnel. 1 is the physical amount; a value, drivable. At 0 the mirror picture is still drawn: turn Mirror Plane off to stop paying for it.",
    inactiveWhen: (values) => (values["mirrorPlane"] === true ? null : "Mirror Plane is off."),
  },
};

