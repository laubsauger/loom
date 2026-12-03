import { flattenComponents } from "../compiler/flatten.ts";
import type { ReferenceCycleValidator } from "../domain/commands/bus.ts";
import { isComponentInstance, readComponentInstance } from "../domain/components/instance.ts";
import { isWithinInstance, toInstance } from "../domain/components/addressing.ts";
import type { ComponentRegistryView } from "../domain/components/registry.ts";
import { keyReads } from "../domain/graph/parameter-dependencies.ts";
import { channelDependenciesOf, referenceCyclesThroughAny, referenceGraphWithPages } from "../domain/graph/reference-cycles.ts";
import type { GraphDocument } from "../domain/types/graph.ts";
import type { NodeRegistryView } from "../nodes/registry/registry.ts";

/** Validates hypothetical edits with the compiler's projection, without changing the catalogue. */
export function createReferenceCycleValidator(input: {
  readonly registry: NodeRegistryView;
  readonly components: () => ComponentRegistryView;
  readonly root: () => GraphDocument;
}): ReferenceCycleValidator {
  const channels = (node: GraphDocument["nodes"][string]) => channelDependenciesOf(input.registry.get(node.type));
  return (draft, nodeId, host) => {
    if (nodeId === null && host === undefined) throw new Error("Whole-definition reference validation requires its component identity");
    // T2008b: the nodes one patch wrote are asked together, so a recall flattens once.
    let asked: string[] = [];
    if (nodeId !== null) {
      asked = (typeof nodeId === "string" ? [nodeId] : [...nodeId]).filter((id) => draft.nodes[id] !== undefined);
      if (asked.length === 0) return [];
      const authoredCycles = referenceCyclesThroughAny(draft, asked, channels);
      if (authoredCycles.length > 0) return authoredCycles;
      if (host === undefined && !Object.values(draft.nodes).some(isComponentInstance)) return [];
      if (host === undefined) {
        asked = asked.filter((id) => isComponentInstance(draft.nodes[id]!) || keyReads(draft.nodes[id]!.parameters).some(read => read.node !== null));
        if (asked.length === 0) return [];
      }
    }
    const components = input.components();
    let graph = draft;
    let projected = components;
    if (host !== undefined) {
      const definition = host.definition ?? components.get(host.componentId, host.version);
      if (definition === undefined) throw new Error(`Reference validation cannot find component ${host.componentId}@${host.version}`);
      const replacement = { ...definition, graph: draft };
      projected = { ...components,
        get: (id, version) => id === host.componentId && version === host.version ? replacement : components.get(id, version),
        graphOf: (id, version) => id === host.componentId && version === host.version ? draft : components.graphOf(id, version),
      };
      graph = input.root();
    }
    let flat = flattenComponents({ graph, registry: input.registry, components: projected });
    const focuses: string[] = [];
    if (host === undefined && nodeId !== null) focuses.push(...asked);
    else if (host !== undefined) for (const [id, node] of flat.instanceNodes) {
      const instance = readComponentInstance(node);
      if (instance?.componentId === host.componentId && instance.version === host.version) {
        if (nodeId === null) focuses.push(id);
        else for (const inner of asked) focuses.push(toInstance([id], inner));
      }
    }
    // A library definition with no live instances is validated as its own authored graph.
    if (host !== undefined && focuses.length === 0) {
      flat = flattenComponents({ graph: draft, registry: input.registry, components: projected });
      if (nodeId === null) focuses.push(...Object.keys(draft.nodes));
      else focuses.push(...asked);
    }
    const referenceGraph = referenceGraphWithPages(flat.graph, [...flat.instancePages.values()].map(page => page.node));
    const within = Object.keys(referenceGraph.nodes).filter((id) => focuses.some(focus => isWithinInstance(id, focus)));
    return referenceCyclesThroughAny(referenceGraph, within, channels);
  };
}
