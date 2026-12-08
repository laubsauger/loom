import type { FlatGraph, GraphNode } from "../types/graph.ts";
import type { FrameEvaluationInput } from "../types/frame.ts";
import type { NodeId } from "../types/ids.ts";
import type {
  ParameterSchema,
  ParameterValue,
  PulseParameter,
} from "../types/parameters.ts";
import { isParameterSlot } from "./slots.ts";
import { effectiveParameterSchema, resolveParameter } from "./resolve.ts";
import { parameterReadOptions, type FlatteningReads } from "./node-references.ts";
import type { ChannelResolver, ParameterSchemaSource } from "./resolve.ts";

/**
 * Pulse mechanics (T214, §V123, §V124, §V125).
 *
 * A pulse is momentary: it FIRES and it does not hold. Everything downstream of that one
 * sentence lives here, in the domain, because the two things that fire a pulse — a click
 * in the inspector and an expression crossing zero during a frame — must agree about what
 * firing means. Two answers would be a trigger that behaves differently depending on who
 * pulled it.
 *
 * Nothing in this module mutates anything. Firing is a bus command (§V29); this decides
 * WHICH command, with WHAT input, and WHEN an expression has just fired.
 */

/** Stands in for the firing node's id inside a pulse's declared command input. */
export const PULSE_NODE_TOKEN = "$node";

/**
 * The input the pulse's command is invoked with.
 *
 * `"$node"` is replaced with the firing node's id — as a bare value, or as an element of
 * an array value, which is the shape `runtime.resetFeedback` wants (`{nodeIds: ["$node"]}`).
 * Substitution is deliberately shallow: a node definition declaring a deeply nested
 * template is describing something the pulse contract does not promise, and a recursive
 * walk would make it look like it does.
 */
export function pulseCommandInput(
  definition: PulseParameter,
  nodeId: NodeId,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(definition.input ?? {})) {
    if (value === PULSE_NODE_TOKEN) {
      input[key] = nodeId;
    } else if (Array.isArray(value)) {
      input[key] = value.map((entry) => (entry === PULSE_NODE_TOKEN ? nodeId : entry));
    } else {
      input[key] = value;
    }
  }
  return input;
}

/**
 * Is a resolved pulse value ARMED this frame?
 *
 * `true`, or a non-zero number from an expression. `false` is the only value a pulse may
 * ever be stored as (§V124), so a document read never arms one — only a live expression
 * result can.
 */
export function isPulseArmed(value: ParameterValue): boolean {
  if (typeof value === "boolean") return value;
  return typeof value === "number" && Number.isFinite(value) && value !== 0;
}

/** Every pulse a schema declares, in manifest order. */
export function pulseParametersOf(
  schema: ParameterSchema,
): ReadonlyArray<{ key: string; definition: PulseParameter }> {
  const found: Array<{ key: string; definition: PulseParameter }> = [];
  for (const [key, definition] of Object.entries(schema)) {
    if (definition.type === "pulse") found.push({ key, definition });
  }
  return found;
}

/**
 * A pulse that is armed by something other than a click — an expression, a bind, a
 * driven channel — and therefore has to be WATCHED rather than waited on.
 */
function isWatchable(node: GraphNode, key: string): boolean {
  const stored = node.parameters[key];
  return isParameterSlot(stored) && stored.mode !== "static";
}

/** Does the node store ANY slot a watched pulse could be? Asked before its schema is. */
function storesWatchable(node: GraphNode): boolean {
  for (const key of Object.keys(node.parameters)) if (isWatchable(node, key)) return true;
  return false;
}

export interface PulseFire {
  nodeId: NodeId;
  key: string;
  definition: PulseParameter;
}

export interface PulseWatcher {
  /**
   * Pulses that went from disarmed to ARMED since the last step.
   *
   * Edge-triggered, not level-triggered: `frame % 60 == 0` is true for one frame at a
   * time, but `time > 4` stays true forever, and a level-triggered reset would clear the
   * buffer on every frame after the fourth — a feedback loop that never accumulates, with
   * an expression that reads correct. The rising edge is the trigger.
   *
   * The first step of a pulse's life never fires: a project opened with an expression
   * that is already true must not reset on load (§V124's "would wipe your work every
   * open", reached by the other road).
   */
  step: (
    /** §T1552b: the FLAT graph (`runtime.flattened.current().graph`) — a pulse inside a component exists only there (T615). */
    graph: FlatGraph,
    frame: FrameEvaluationInput,
    /** T628: the §V61 channel resolver — `undefined`, a DRIVEN pulse reads its retained static and never fires. */
    channels: ChannelResolver | undefined,
    /**
     * The flattening `graph` came from, whole (`runtime.flattened.current()`), or
     * `NO_FLATTENING`. T1525b: its morphs — a pulse never fades itself, but
     * `op('level1').par.brightness > 0.6` reads a parameter a bank may be fading, and
     * without the index that read is the destination from the frame of the recall.
     * §T1551b: its instances — `op('beat1').chan.kick > 0.5` on an instance `beat1`, which
     * the flattening deleted, reads the inner node its exposed output publishes from.
     */
    flattening: FlatteningReads,
  ) => readonly PulseFire[];
  /** Forget every armed state. Used when the document is replaced. */
  reset: () => void;
}

/**
 * Just enough registry to answer "what parameters does this type have". Duck-typed so a test
 * can hand over a literal; §T903 pins the return to `ParameterSchemaSource` so this reads a
 * node's schema through the SAME funnel every other consumer does — a reflected pulse
 * (§T880) fires like a declared one, and a structural type stops being a way around the rule.
 */
interface SchemaSource {
  get: (type: string) => ParameterSchemaSource | undefined;
}

/*
 * The separator is an ESCAPE, not a raw NUL byte: the byte makes the whole FILE read as
 * binary to `grep` and `rg`, so every repo-wide search silently SKIPS this module — and a
 * search that finds no caller is how this project has concluded 'never wired' before.
 */
const armedKey = (nodeId: NodeId, key: string): string => `${nodeId}\u0000${key}`;

/** One pulse to watch: a non-static slot whose key the node's schema says is a pulse. */
interface WatchedPulse {
  readonly nodeId: NodeId;
  readonly node: GraphNode;
  readonly key: string;
  readonly definition: PulseParameter;
  readonly schema: ParameterSchema;
}

/** What one node contributes to the watch, and the two things that answer is a function of. */
interface NodeWatch {
  readonly source: ParameterSchemaSource;
  readonly parameters: GraphNode["parameters"];
  readonly watched: ReadonlyArray<{ key: string; definition: PulseParameter; schema: ParameterSchema }>;
}

const NOTHING_WATCHED: NodeWatch["watched"] = [];

/** The same stored record, key for key: every value the same value or the same object. */
function sameStored(a: GraphNode["parameters"], b: GraphNode["parameters"]): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (!(key in b) || a[key] !== b[key]) return false;
  return true;
}

/**
 * Watches every non-static pulse in a document and reports rising edges (§V125).
 *
 * Stateful by necessity — an edge is a comparison with the previous frame — and
 * deterministic given the same frame sequence, because every value it compares comes from
 * the one parameter read path (§V61) driven by `FrameEvaluationInput` (§V44). Replay the
 * frames, get the same fires.
 *
 * §B332, §V1047 — WHICH pulses to watch is a function of the document, so it is worked out
 * once per document and not once per frame. A step used to walk every node and ask for its
 * schema to learn whether it had a pulse to watch; a point kernel's schema is reflected
 * out of its WGSL, and on the pom-pom show (466 flat nodes, 289 of them reflecting, no pulse
 * watched at all) that was 2 ms of every frame with every reflection remembered, and 33 ms
 * with the reflection memo past its cap (2026-12-08). Now:
 *
 *  - THE SAME GRAPH OBJECT is the same watch list. The runtime's flattening is one object
 *    per (document revision, catalogue revision) and nothing writes to it (the argument
 *    `graph-channels.ts` makes for its name index), so a step on it resolves the watched
 *    pulses and reads nothing else: its cost follows the pulses watched, often none.
 *  - ANOTHER GRAPH OBJECT (an edit, a knob turned) asks each node again, and a node that
 *    stores the same values under the same definition as before answers from last time. A
 *    flattening copies each stored record, so the records are compared key by key; the
 *    values are the store's own objects, shared between revisions.
 *  - A node that stores no non-static slot is never asked for its schema: a watched pulse
 *    IS such a slot, so there is nothing for its schema to say.
 */
export function createPulseWatcher(registry: SchemaSource): PulseWatcher {
  /** Key → armed last step. A key absent from the map has never been seen. */
  let armed = new Map<string, boolean>();
  let plan: { readonly graph: FlatGraph; readonly watched: readonly WatchedPulse[]; readonly byNode: ReadonlyMap<NodeId, NodeWatch> } | undefined;

  const planFor = (graph: FlatGraph): readonly WatchedPulse[] => {
    if (plan !== undefined && plan.graph === graph) return plan.watched;
    const before = plan?.byNode;
    const byNode = new Map<NodeId, NodeWatch>();
    const watched: WatchedPulse[] = [];
    for (const nodeId of Object.keys(graph.nodes).sort()) {
      const node = graph.nodes[nodeId];
      if (node === undefined) continue;
      const source = registry.get(node.type);
      if (source === undefined) continue;
      const known = before?.get(nodeId);
      let entry: NodeWatch;
      if (known !== undefined && known.source === source && sameStored(known.parameters, node.parameters)) {
        entry = known;
      } else if (!storesWatchable(node)) {
        entry = { source, parameters: node.parameters, watched: NOTHING_WATCHED };
      } else {
        const schema = effectiveParameterSchema(source, node.parameters);
        entry = {
          source,
          parameters: node.parameters,
          watched: pulseParametersOf(schema)
            .filter(({ key }) => isWatchable(node, key))
            .map(({ key, definition }) => ({ key, definition, schema })),
        };
      }
      byNode.set(nodeId, entry);
      for (const { key, definition, schema } of entry.watched) watched.push({ nodeId, node, key, definition, schema });
    }
    plan = { graph, watched, byNode };
    return watched;
  };

  return {
    reset() {
      armed = new Map();
      plan = undefined;
    },
    step(graph, frame, channels, flattening) {
      const fires: PulseFire[] = [];
      const next = new Map<string, boolean>();
      /*
       * T1500b — THE NODE-REFERENCE READER rides along too, or a pulse on
       * `op('midi1').chan.pad` never fires. §T628 handed the watcher the channel resolver
       * when a channel read was the `driven` MODE; §T897 then made a channel read an
       * EXPRESSION term, read INSIDE the reader — and this resolve never had one, so every
       * pulse naming another node (a MIDI pad, a beat, a Button) fell back to its retained
       * `false` and stayed there. §B8's shape a fifth time, and closed the way §T1129
       * closes it: the reader and the frame and channels it reads through come from the
       * ONE factory, together. Built once per step and only when a pulse is actually
       * watched, so a document with none pays nothing and several share one name index.
       */
      let read: ReturnType<typeof parameterReadOptions> | undefined;
      const readOptions = (): ReturnType<typeof parameterReadOptions> =>
        (read ??= parameterReadOptions({ graph, registry, frame, channels, flattening }));

      for (const { nodeId, node, key, definition, schema } of planFor(graph)) {
        /*
         * T628 (T593's class, fourth instance): the CHANNEL RESOLVER rides along, or
         * a DRIVEN pulse silently resolves to its retained static and never fires —
         * an LFO wired to a reset pulse was a wire that did nothing, with every unit
         * suite green because each was handed the resolver it was testing.
         */
        const resolved = resolveParameter(node, key, definition, { ...readOptions(), schema });
        const isArmed = isPulseArmed(resolved.value);
        const mapKey = armedKey(nodeId, key);
        next.set(mapKey, isArmed);
        const was = armed.get(mapKey);
        // `was === undefined` is the first sighting: record the level, fire nothing.
        if (was === false && isArmed) fires.push({ nodeId, key, definition });
      }

      armed = next;
      return fires;
    },
  };
}
