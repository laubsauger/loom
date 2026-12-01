import type { CompiledGraph } from "../../compiler/types.ts";
import type { FlatGraph, GraphNode } from "../../domain/types/graph.ts";
import type { NodeRegistryView } from "../../nodes/registry/registry.ts";
import type { PassDescriptor } from "../backend/plan.ts";
import { analyzeChannelEntries } from "./analyze-channels.ts";

const nameOf = (node: GraphNode): string => (node.label !== undefined && node.label !== "" ? node.label : node.id);

/**
 * T1745b — WHAT CARRIES STATE FROM ONE FRAME TO THE NEXT, read off the compiled plan (and the
 * value graph's own declarations), one line per carrier naming its node. A frame of such a
 * render depends on every frame stepped before it; with none, each frame is a function of its
 * own time and a render can start anywhere.
 *
 *  - a feedback pair (`pingPong`): a Feedback, or any node whose output is temporal;
 *  - a history ring (`ring`): a Cache, an Echo, a Slit Scan;
 *  - a simulation's buffer pair (`bufferPair`): points that read last frame's points;
 *  - a target whose first draw of the frame does not clear: the trails pattern (`plan.ts`);
 *  - an Analyze node, whose reduction the NEXT frame reads (§V144);
 *  - a value node that declares `stateful` (a Lag, a Trigger: §V181).
 *
 * Read from the plan, so a carrier no sink reaches (pruned) carries nothing into the picture.
 */
export function temporalStateOf(plan: CompiledGraph, graph: FlatGraph, nodes: NodeRegistryView): string[] {
  const carriers = new Set<string>();
  const named = (nodeId: string | undefined, fallback: string): string => {
    const node = nodeId === undefined ? undefined : graph.nodes[nodeId];
    return node === undefined ? fallback : `"${nameOf(node)}"`;
  };
  /** The node that writes a resource, else the first that reads it. */
  const ownerOf = (resourceId: string): string | undefined => {
    const writes = plan.passes.find((pass) =>
      ((pass.kind === "effect" || pass.kind === "draw") && pass.target === resourceId) ||
      ((pass.kind === "dispatch" || pass.kind === "draw") && pass.buffers?.some((binding) => binding.resourceId === resourceId)));
    const reads = plan.passes.find((pass) =>
      (pass.kind === "effect" || pass.kind === "draw" || pass.kind === "dispatch") && pass.textures?.some((binding) => binding.resourceId === resourceId));
    const pass = writes ?? reads;
    return pass !== undefined && "nodeId" in pass ? pass.nodeId : undefined;
  };
  for (const resource of plan.resources) {
    if (resource.kind === "pingPong") carriers.add(`feedback ${named(ownerOf(resource.id), resource.id)}`);
    else if (resource.kind === "ring") carriers.add(`history ${named(ownerOf(resource.id), resource.id)}`);
    else if (resource.kind === "bufferPair") carriers.add(`simulation ${named(ownerOf(resource.id), resource.id)}`);
  }
  const firstWrite = new Map<string, PassDescriptor>();
  for (const pass of plan.passes) {
    if ((pass.kind === "effect" || pass.kind === "draw") && !firstWrite.has(pass.target)) firstWrite.set(pass.target, pass);
  }
  for (const [target, pass] of firstWrite) {
    // `clear: false` keeps last frame's pixels under the draw. An indirect draw clears whatever it says (`plan.ts`).
    if (pass.kind === "draw" && pass.clear === false && typeof pass.instances === "number") carriers.add(`trails ${named(pass.nodeId, target)}`);
  }
  const allocated = new Set(plan.resources.map((resource) => resource.id));
  for (const entry of analyzeChannelEntries(graph, nodes)) {
    if (allocated.has(entry.resourceId)) carriers.add(`analyze ${named(entry.nodeId, entry.channel)}`);
  }
  for (const node of Object.values(graph.nodes)) {
    const definition = nodes.get(node.type);
    if (definition?.stateful !== undefined && definition.valueEvaluate !== undefined) carriers.add(`value ${named(node.id, node.id)}`);
  }
  return [...carriers];
}

/**
 * T1745b, T1900b — HOW MANY FRAMES ARE STEPPED UNSEEN BEFORE FRAME `first`, when nobody says
 * otherwise: all of them from the timeline's frame 0 when the plan carries state, so the frame
 * shown is the frame a render from 0 makes; none when it carries none, because that frame is a
 * function of its own time. ONE decision, read by `pnpm render --at` and by the headless
 * helper's `seek`, so a still and a preview at one time are one picture.
 */
export function defaultWarmupFrames(first: number, state: readonly string[]): number {
  return state.length === 0 ? 0 : first;
}
