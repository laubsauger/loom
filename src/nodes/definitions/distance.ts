import type { NodeDefinition, CompiledNodeDescription } from "../../domain/types/node-definition.ts";
import type { EffectPassDescriptor } from "../../runtime/backend/plan.ts";
import { scratchResourceId } from "../../compiler/resources.ts";
import { ANY_SPACE_TEXTURE, DATA_TEXTURE } from "./common-ports.ts";
import { missingCompileResource, readCompileInputs } from "./compile-context.ts";
import { CHANNEL_OPTIONS, readEnumIndex, readFlag, readNumber } from "./parameter-readers.ts";
import { DISTANCE_FLOOD_WGSL, DISTANCE_RESOLVE_WGSL, DISTANCE_SEED_WGSL } from "../shaders/distance.wgsl.ts";

/**
 * Distance (T1997b): how far every pixel is from the contour of a shape, signed.
 *
 * GENERAL ON PURPOSE (owner, 2026-12-02: "pluggable enough to not be tied to one specific
 * usecase"). The shape is one channel of ANY texture against a threshold: a matte, a
 * person mask, an alpha, a luminance key, a depth map cut at one depth. The answer is
 * plain data in the conventions the rest of the catalogue already reads:
 *
 *  - `out` is the signed distance, negative inside, in every colour channel. In the
 *    default unit it is the Circle and Rectangle "Signed Distance" field, so whatever
 *    reads one reads the other. Rings, an inset or outset matte (Threshold), a falloff
 *    (Level, Lookup) and a glow ramp are all one node after it.
 *  - `vector` is off until Vectors asks for it (`outputWhen`: no target, no pass), and an
 *    output nothing reads costs no pass either way. Normal
 *    is the direction away from the shape, for pushing particles or a flow. Offset is the
 *    way to the nearest contour point in uv, red x and green y, which is what Displace
 *    reads: Displace with Offset 0 and Weight 1 pulls every pixel's colour from the
 *    nearest point of the contour.
 *
 * COST. Jump flooding: one seed pass, ceil(log2(Reach)) flood passes, one more at step 1,
 * and one resolve per output; nine texel reads per flood pixel. Reach 256 is 11 passes.
 * The Common page's resolution is the other lever: a glow reads the same from a field at
 * a quarter of the size.
 *
 * REACH AND VECTORS ARE STRUCTURAL (`compileTime`): they decide which passes exist, so
 * changing one recompiles. That is why Reach is not something to animate, and its
 * description says so. Everything else (channel, threshold, invert, unit) is a uniform.
 *
 * ACCURACY. Jump flooding is an approximation: a pixel can miss its true nearest point
 * when no neighbour on the way holds it. The extra step-1 pass removes most such cases;
 * what remains is a fraction of a pixel on concave shapes. Each pixel keeps ONE crossing,
 * the nearest of its four, so a convex corner is rounded by up to half a pixel.
 */

const DISTANCE_UNIT_OPTIONS = [
  { value: "uv", label: "Image Height" },
  { value: "pixels", label: "Pixels" },
  { value: "reach", label: "Reach" },
] as const;

const DISTANCE_VECTOR_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "normal", label: "Normal" },
  { value: "offset", label: "Offset to Edge" },
] as const;

/** Node-local names of the two halves the flood alternates between; the compiler namespaces them. */
export const DISTANCE_SCRATCH_KEYS = ["a", "b"] as const;

const DISTANCE_MAX_REACH = 4096;

/**
 * The flood's steps for a reach, largest first, and the repeat of step 1.
 *
 * A point travels at most the sum of the steps, 2^n - 1 pixels, so n = ceil(log2(reach))
 * covers every pixel within Reach of the contour (and Reach 1 still floods once).
 */
export function distanceFloodSteps(reach: number): readonly number[] {
  const clamped = Math.min(Math.max(Math.ceil(reach), 1), DISTANCE_MAX_REACH);
  const count = Math.max(Math.ceil(Math.log2(clamped)), 1);
  const steps: number[] = [];
  for (let k = count - 1; k >= 0; k -= 1) steps.push(2 ** k);
  steps.push(1);
  return steps;
}

export const distanceNode: NodeDefinition = {
  type: "distance",
  version: 1,
  title: "Distance",
  category: "filter",
  description:
    "Signed distance from every pixel to the contour of a shape: one channel of any texture (a matte, an alpha, a key, a depth map) against a threshold. Negative inside. Optional second output: the direction away from the shape, or the offset to the nearest contour point for Displace. Jump flooding; Reach sets the pass count.",
  inputs: [
    {
      id: "input",
      label: "Input",
      type: ANY_SPACE_TEXTURE,
      description: "Read through one channel as a shape, never colour-converted and never filtered.",
    },
  ],
  outputs: [
    {
      id: "out",
      label: "Out",
      type: DATA_TEXTURE,
      description: "DATA: the signed distance in red, green and blue, negative inside. Alpha 1.",
    },
    {
      id: "vector",
      label: "Vector",
      type: DATA_TEXTURE,
      description:
        "DATA, signed, red x and green y. Exists only when Vectors is not Off. Normal: unit length, pointing away from the shape. Offset to Edge: the way to the nearest contour point in uv (Displace with Offset 0, Weight 1).",
    },
  ],
  parameters: {
    channel: {
      type: "enum",
      label: "Source",
      default: "luminance",
      options: [...CHANNEL_OPTIONS],
      description: "Which channel holds the shape.",
    },
    threshold: {
      type: "number",
      label: "Threshold",
      default: 0.5,
      min: 0,
      max: 1,
      range: "soft",
      description:
        "The shape is where the channel is above this. On a soft edge the contour sits where the channel crosses it, to a fraction of a pixel.",
    },
    invert: {
      type: "boolean",
      label: "Invert",
      default: false,
      description: "The shape is where the channel is below the threshold instead.",
    },
    reach: {
      type: "number",
      label: "Reach",
      default: 256,
      min: 1,
      max: DISTANCE_MAX_REACH,
      range: "bounded",
      unit: "px",
      scalesWithOutput: true,
      compileTime: true,
      description:
        "How far from the contour the distance is measured, in pixels; farther pixels read exactly Reach. Sets the number of passes (about log2 of it, plus 3), so a change recompiles: set it, do not animate it.",
    },
    unit: {
      type: "enum",
      label: "Unit",
      default: "uv",
      options: [...DISTANCE_UNIT_OPTIONS],
      description:
        "Image Height: 1 is the picture's height, the same unit as Circle's and Rectangle's signed distance, and the same at any resolution. Pixels: of this node's output. Reach: -1 to 1 across the reach.",
    },
    vectors: {
      type: "enum",
      label: "Vectors",
      default: "off",
      options: [...DISTANCE_VECTOR_OPTIONS],
      compileTime: true,
      description: "What the Vector output carries. Off costs nothing; the others add one pass.",
    },
  },
  resolutionPolicy: { kind: "inherit", input: "input" },
  // Signed, and far above 1 in pixels: never an 8-bit target, whatever the input is.
  formatPolicy: { kind: "fixed", format: "rgba16float" },
  outputWhen: { vector: (parameters) => parameters["vectors"] === "normal" || parameters["vectors"] === "offset" },
  compile(context): CompiledNodeDescription {
    const { nodeId, outputs, inputs, parameters, resolution } = readCompileInputs(context);
    // An output nothing reads has no target, so either may be absent: a graph that wires
    // only Vector pays for no distance resolve, and the other way round.
    const target = outputs["out"];
    const vectorTarget = outputs["vector"];
    const source = inputs["input"];
    if ((target === undefined && vectorTarget === undefined) || source === undefined) {
      const what = source === undefined ? 'input port "input"' : 'output port "out"';
      return { passes: [], diagnostics: [missingCompileResource(nodeId, what)] };
    }

    const reach = Math.min(Math.max(readNumber(parameters, "reach", 256), 1), DISTANCE_MAX_REACH);
    const halves = DISTANCE_SCRATCH_KEYS.map((key) => scratchResourceId(nodeId, key));
    const half = (index: number): string => halves[index % 2] as string;

    const passes: EffectPassDescriptor[] = [
      {
        kind: "effect",
        id: `${nodeId}:distance-seed`,
        shader: DISTANCE_SEED_WGSL,
        target: half(0),
        textures: [{ binding: "inputTexture", resourceId: source.resource, sampled: "unfiltered" }],
        uniformBinding: "params",
        // Key order matches the WGSL struct's field order, as everywhere else in the catalogue.
        uniforms: {
          size: [resolution[0], resolution[1]],
          channel: readEnumIndex(parameters, "channel", CHANNEL_OPTIONS, "luminance"),
          threshold: readNumber(parameters, "threshold", 0.5),
          invert: readFlag(parameters, "invert", false),
        },
        nodeId,
        label: "Distance Seed",
      },
    ];
    const steps = distanceFloodSteps(reach);
    steps.forEach((step, index) => {
      passes.push({
        kind: "effect",
        id: `${nodeId}:distance-flood-${index}`,
        shader: DISTANCE_FLOOD_WGSL,
        target: half(index + 1),
        textures: [{ binding: "fieldTexture", resourceId: half(index), sampled: "unfiltered" }],
        uniformBinding: "params",
        uniforms: { step },
        nodeId,
        label: `Distance Flood ${step}`,
      });
    });

    const field = half(steps.length);
    const resolve = (key: string, into: string, output: number, label: string): EffectPassDescriptor => ({
      kind: "effect",
      id: `${nodeId}:distance-${key}`,
      shader: DISTANCE_RESOLVE_WGSL,
      target: into,
      textures: [{ binding: "fieldTexture", resourceId: field, sampled: "unfiltered" }],
      uniformBinding: "params",
      uniforms: {
        size: [resolution[0], resolution[1]],
        reach,
        unit: readEnumIndex(parameters, "unit", DISTANCE_UNIT_OPTIONS, "uv"),
        output,
      },
      nodeId,
      label,
    });
    if (target !== undefined) passes.push(resolve("out", target, 0, "Distance"));
    const vectors = readEnumIndex(parameters, "vectors", DISTANCE_VECTOR_OPTIONS, "off");
    if (vectors > 0 && vectorTarget !== undefined) {
      passes.push(resolve("vector", vectorTarget, vectors, "Distance Vector"));
    }

    return {
      passes,
      scratch: DISTANCE_SCRATCH_KEYS.map((key) => ({ key, format: "rgba16float" as const })),
    };
  },
};

export const distanceNodes: readonly NodeDefinition[] = [distanceNode];
