import type { GraphDocument } from "../types/graph.ts";
import type { NodeDefinition } from "../types/node-definition.ts";
import type { NodeRegistryView } from "../../nodes/registry/registry.ts";
import { isComponentNodeType } from "../components/component-type.ts";
import { NODE_REPRODUCIBILITY } from "./reproducibility.ts";

/**
 * §T1871b part c — "IS THIS PICTURE MADE FROM A LIVE CAPTURE?", over the whole catalogue.
 *
 * A picture handed to an agent can be a camera frame, a screen, or another program's video.
 * §T1220 looked at refusing those and declined, because the only way then on the table was a
 * list of node types kept by hand, which goes stale the day somebody adds a capture node.
 * This is not that list. A LIVE CAPTURE SOURCE is derived from the ledger the registry
 * already forces every node into (`NODE_REPRODUCIBILITY`, gated by `reproducibility.test.ts`:
 * a node type missing from it fails the build): a node classified `external-live` that
 * declares a texture output. Today: `webcam` (a phone's camera arrives as one), `screenIn`,
 * `syphonIn`, `ndiIn`, `spoutIn`. A microphone, a pointer, MIDI and OSC are live devices
 * too and have no picture to give; a movie file is part of the document and is not live.
 */
export function isLiveCaptureSource(definition: NodeDefinition | undefined): boolean {
  if (definition === undefined) return false;
  return (
    NODE_REPRODUCIBILITY[definition.type] === "external-live" &&
    definition.outputs.some((output) => output.type.kind === "texture2d")
  );
}

/**
 * Does the output of `nodeId` depend on a live capture source?
 *
 * Asked of the FLATTENED graph where there is one, so a camera inside a component is a
 * node like any other. The walk follows every edge upstream. It errs toward YES wherever it
 * cannot see: a document that holds a capture source at all answers yes for a node the
 * graph does not contain (an instance that was dissolved), for a walk that meets a node
 * which takes its input by NAME (`sourceReferences`: a feedback, a Layer, a scene's
 * assembly), because that input is not an edge here, and for a walk that meets a component
 * instance (a graph that was not flattened: what is inside it is not in view, so an
 * instance also counts as "may hold a capture source"). A document with neither a capture
 * source nor an instance answers no without walking.
 */
export function dependsOnLiveCapture(
  graph: Pick<GraphDocument, "nodes" | "edges">,
  registry: Pick<NodeRegistryView, "get">,
  nodeId: string,
): boolean {
  const definitionOf = (id: string): NodeDefinition | undefined => {
    const node = graph.nodes[id];
    return node === undefined ? undefined : registry.get(node.type);
  };
  const mayCapture = Object.values(graph.nodes).some(
    (node) => isComponentNodeType(node.type) || isLiveCaptureSource(registry.get(node.type)),
  );
  if (!mayCapture) return false;
  if (graph.nodes[nodeId] === undefined) return true;

  const producers = new Map<string, string[]>();
  for (const edge of Object.values(graph.edges)) {
    const list = producers.get(edge.target.nodeId);
    if (list === undefined) producers.set(edge.target.nodeId, [edge.source.nodeId]);
    else list.push(edge.source.nodeId);
  }
  const seen = new Set<string>();
  const queue = [nodeId];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    const definition = definitionOf(current);
    if (isLiveCaptureSource(definition) || isComponentNodeType(graph.nodes[current]?.type ?? "")) return true;
    // An input taken by name is not an edge: it could be the camera.
    if (definition === undefined || (definition.sourceReferences?.length ?? 0) > 0) return true;
    for (const upstream of producers.get(current) ?? []) queue.push(upstream);
  }
  return false;
}
