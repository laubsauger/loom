import type { NodeDefinition } from "../types/node-definition.ts";
import type { ColorSpace, PortType } from "../types/ports.ts";
import { colorSpaceOf, declaredColorSpace, describePortType } from "./port-compat.ts";

/**
 * The space a texture wire CARRIES (§V13, §V57, T1905b).
 *
 * `arePortsCompatible` compares two declared port types. That is the whole answer while a
 * node's output space is a constant, and it stopped being one with the SPACE-PRESERVING
 * nodes (`spacePolicy: inherit`): a Blur takes a matte and its output is that matte, so
 * what its `out` carries depends on what is wired into it. This module answers that, and
 * the two refusals §V13 keeps once stock filters take data:
 *
 *  - data into an input that reads colour, however many space-preserving nodes it came
 *    through (shadow → blur → hsv);
 *  - two different spaces meeting on one space-preserving node (a Switch between a
 *    picture and a matte). The first wired input leads; an edge that disagrees is refused.
 *
 * It is the rule the compiler's own propagation has always followed for the plan rows (an
 * output inherits the space of the input its format comes from); the gate now reads the
 * same thing instead of a constant.
 *
 * Asked AFTER `arePortsCompatible` has passed. Pure, and the graph arrives as two
 * functions so the compiler (validated nodes, sorted edges) and the patch (the draft)
 * ask the same question of their own structures.
 */
export interface SpaceGraphView {
  /** The definition of a node, or undefined for one the catalogue does not know. */
  definitionOf(nodeId: string): Pick<NodeDefinition, "type" | "inputs" | "outputs" | "spacePolicy"> | undefined;
  /** The outputs wired into one input, in the graph's own edge order. */
  sourcesOf(nodeId: string, portId: string): ReadonlyArray<SpaceEndpoint>;
}

export interface SpaceEndpoint {
  readonly nodeId: string;
  readonly portId: string;
}

export interface SpaceRefusal {
  /** Appended to the sentence that names the two port types. */
  readonly message: string;
  readonly suggestion: string;
}

type TexturePort = Extract<PortType, { kind: "texture2d" }>;

/**
 * What an author does about data arriving at a colour input. Level is the bridge: it takes
 * any numbers (§V57d) and its output is a port every colour input accepts.
 */
export const DATA_INTO_COLOUR_SUGGESTION =
  "This input reads colour and the texture is data (a matte, depth, a field). Put a Level between them: Level takes any numbers and hands on a picture, unchanged at its defaults. To keep working on it as data, use a node that takes any texture (Blur, Transform, Crop, Fit, Resolution, Reorder, Switch, Null) or a data input such as Mask's mask (§V13).";

const MIXED_SUGGESTION =
  "One node does not mix colour and data without a decision. Put a Level on the data input to treat it as colour, or wire every input of this node from the same kind of texture (§V13).";

/** The suggestion for an edge `arePortsCompatible` refused: the bridge by name where one exists. */
export function incompatibilitySuggestion(source: PortType, target: PortType): string {
  if (
    source.kind === "texture2d" &&
    target.kind === "texture2d" &&
    source.sample === target.sample &&
    source.channels === target.channels &&
    colorSpaceOf(source) === "data"
  ) {
    return DATA_INTO_COLOUR_SUGGESTION;
  }
  return "Insert an explicit conversion node; there is no implicit conversion (§V13).";
}

function texturePort(ports: NodeDefinition["inputs"], portId: string): TexturePort | undefined {
  const type = ports.find((port) => port.id === portId)?.type;
  return type?.kind === "texture2d" ? type : undefined;
}

/**
 * The space one texture output carries: what its port declares, else what the node's
 * `spacePolicy` inputs carry, else `linear`. Undefined for a port that is not a texture
 * output. A loop is cut where it closes: an output met a second time makes no claim, so
 * the rest of the node's inputs (or the default) decide.
 */
export function carriedSpace(view: SpaceGraphView, output: SpaceEndpoint): ColorSpace | undefined {
  const space = carried(view, output, new Set());
  // Every way into the node ran back into the loop being walked: nothing claims a space,
  // and an output that declares none carries the working space.
  return space === CUT ? "linear" : space;
}

/** A loop closed before any input made a claim. */
const CUT = "cut";

function carried(view: SpaceGraphView, output: SpaceEndpoint, visiting: Set<string>): ColorSpace | typeof CUT | undefined {
  const definition = view.definitionOf(output.nodeId);
  if (definition === undefined) return undefined;
  const port = texturePort(definition.outputs, output.portId);
  if (port === undefined) return undefined;
  const declared = declaredColorSpace(port);
  if (declared !== undefined) return declared;
  const policy = definition.spacePolicy;
  if (policy === undefined) return colorSpaceOf(port);
  const key = `${output.nodeId}\u0000${output.portId}`;
  if (visiting.has(key)) return CUT;
  visiting.add(key);
  let cut = false;
  try {
    for (const inputId of policy.inputs) {
      for (const source of view.sourcesOf(output.nodeId, inputId)) {
        const inherited = carried(view, source, visiting);
        if (inherited === CUT) cut = true;
        else if (inherited !== undefined) return inherited;
      }
    }
  } finally {
    visiting.delete(key);
  }
  return cut ? CUT : colorSpaceOf(port);
}

/**
 * Why an edge the declared types allow is still refused, or undefined when it stands.
 *
 * `view` may or may not hold the edge itself already (the compiler's does, a patch's
 * draft does not): the edge that LEADS a node is the first one the view lists on the
 * policy's inputs, and it is never the one refused.
 */
export function spaceRefusal(view: SpaceGraphView, source: SpaceEndpoint, target: SpaceEndpoint): SpaceRefusal | undefined {
  const targetDefinition = view.definitionOf(target.nodeId);
  const sourceDefinition = view.definitionOf(source.nodeId);
  if (targetDefinition === undefined || sourceDefinition === undefined) return undefined;
  const targetPort = texturePort(targetDefinition.inputs, target.portId);
  if (targetPort === undefined) return undefined;
  // A data input reads whatever arrives as data (§V57c): nothing to refuse.
  if (declaredColorSpace(targetPort) === "data") return undefined;

  const policy = targetDefinition.spacePolicy;
  const preserving = policy?.inputs.includes(target.portId) === true;
  // Nothing upstream or here depends on a wire: the declared types were the whole answer.
  if (sourceDefinition.spacePolicy === undefined && !preserving) return undefined;

  const space = carriedSpace(view, source);
  if (space === undefined) return undefined;

  if (preserving && policy !== undefined) {
    for (const inputId of policy.inputs) {
      for (const lead of view.sourcesOf(target.nodeId, inputId)) {
        if (lead.nodeId === source.nodeId && lead.portId === source.portId && inputId === target.portId) return undefined;
        const leadSpace = carriedSpace(view, lead);
        if (leadSpace === undefined) continue;
        if (leadSpace === space) return undefined;
        return {
          message: `It carries ${space} into "${targetDefinition.type}", whose input "${inputId}" already carries ${leadSpace}.`,
          suggestion: MIXED_SUGGESTION,
        };
      }
    }
    return undefined;
  }

  // An `acceptsData` input with no policy is a §V57d bridge (Level, Limit, Threshold, Fit,
  // Resolution): it takes data and its output is a port every colour input accepts.
  if (targetPort.acceptsData === true) return undefined;
  if (space !== "data") return undefined;
  return {
    message: `"${sourceDefinition.type}" hands on the space of its input, and that is data; ${describePortType(targetPort)} reads colour.`,
    suggestion: DATA_INTO_COLOUR_SUGGESTION,
  };
}
