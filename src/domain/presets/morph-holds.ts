import type { GraphDocument } from "../types/graph.ts";
import type { NodeId } from "../types/ids.ts";
import { nodeNames } from "../graph/names.ts";
import { isComponentNodeType } from "../components/component-type.ts";
import { bankMorphRecords } from "./morph-index.ts";
import { morphProgress, type MorphRecord } from "./morph.ts";
import { DOCUMENT_STRUCTURE, type TimelineStructureState } from "./timeline-cues.ts";

/**
 * T1885b — A NODE A FADING RECALL SWITCHED OFF STAYS IN THE PLAN UNTIL THE FADE ENDS.
 *
 * ## The fault this answers
 *
 * A recall commits its END state in one patch: values, and `bypassed` on every node its
 * `on` row names. The values then fade on screen through the morph index. The switch did
 * not: an off node left the plan on the first frame, so a look that was asked to fade out
 * over two seconds was cut, and its fading values had nothing left to be seen on. The
 * owner's fire `off` did exactly that.
 *
 * ## The rule
 *
 * The document keeps holding the end state (undo, export, a reopened file and the headless
 * server all read it, and none of them has a fade to show). What changes is the graph that
 * COMPILES: while a record that names a node in `off` is still running on the absolute
 * clock, that node compiles as ON. This is the structure override the timeline already has
 * (`TimelineStructureState.bypassed`, `applyTimelineStructure`), read off the absolute clock
 * instead of the playhead. When the record ends the override is gone, the key changes, and
 * the frame loop installs the document's own plan, as it does at a timeline crossing.
 *
 * On at the START needs nothing: the document is already on from the first frame.
 *
 * ## What is held, and what is not
 *
 *  - Only a node the document holds OFF now. Switched on again since (a later recall, a
 *    person's click): the document is right and nothing is held.
 *  - Only a record of the CURRENT epoch that has not finished. An export and a reopened
 *    file are another epoch, so they render the end state.
 *  - Not a component instance: one that is off was not inlined by the flattening this
 *    override is applied after, so there is nothing to switch back on. It cuts, as before.
 */

/** The clock a hold is judged on: a frame's, or the bus's last frame. */
export interface HoldClock {
  readonly epoch?: string | undefined;
  readonly absTimeSeconds?: number | undefined;
}

export interface MorphHolds {
  /** The override at this clock. `DOCUMENT_STRUCTURE` when nothing is held. Same object for the same key. */
  at(clock: HoldClock | null | undefined): TimelineStructureState;
}

interface Hold {
  readonly nodeId: NodeId;
  readonly record: MorphRecord;
}

/**
 * The holds this document's records can ask for, or null when none can: no record names a
 * node that is off. Null is the common case and costs one walk over the banks.
 */
export function buildMorphHolds(document: GraphDocument): MorphHolds | null {
  const holds: Hold[] = [];
  let names: Map<string, NodeId> | null = null;
  for (const { records } of bankMorphRecords(document)) {
    for (const record of records) {
      for (const name of record.off ?? []) {
        names ??= nodeNames(document);
        const nodeId = names.get(name);
        const node = nodeId === undefined ? undefined : document.nodes[nodeId];
        if (node === undefined || node.ui?.bypassed !== true || isComponentNodeType(node.type)) continue;
        holds.push({ nodeId: node.id, record });
      }
    }
  }
  if (holds.length === 0) return null;

  const states = new Map<string, TimelineStructureState>();
  return {
    at(clock) {
      if (clock == null || clock.epoch === undefined || clock.absTimeSeconds === undefined) return DOCUMENT_STRUCTURE;
      const held = new Set<NodeId>();
      for (const { nodeId, record } of holds) {
        if (record.epoch === clock.epoch && morphProgress(record, clock.absTimeSeconds) < 1) held.add(nodeId);
      }
      if (held.size === 0) return DOCUMENT_STRUCTURE;
      const ids = [...held].sort();
      const key = `hold:${ids.join(",")}`;
      let state = states.get(key);
      if (state === undefined) {
        state = { key, bypassed: new Map(ids.map((nodeId) => [nodeId, false])), parameters: new Map() };
        states.set(key, state);
      }
      return state;
    },
  };
}

/**
 * The timeline's override and a hold, as one state. The timeline's word on a node wins: a
 * cue that holds a layer off at this playhead is a later, explicit instruction.
 */
export function mergeStructureStates(timeline: TimelineStructureState, hold: TimelineStructureState): TimelineStructureState {
  if (hold.key === "") return timeline;
  if (timeline.key === "") return hold;
  return {
    key: `${timeline.key}|${hold.key}`,
    bypassed: new Map([...hold.bypassed, ...timeline.bypassed]),
    parameters: timeline.parameters,
  };
}

/**
 * A structure key with its hold taken off: what a frame must WAIT for.
 *
 * A timeline crossing is exact: the frame that reaches a cue renders in the cue's structure
 * or is held until it can (T1537b). A hold is not: the plan before it and the plan after it
 * differ only in a node that is fading to nothing, so a frame rendered on the neighbouring
 * plan is right to the eye, and holding frames for it froze the picture for the length of a
 * compile at every faded switch (measured: six ticks, 200 ms). The hold's plan is still
 * asked for and installed; frames just do not stop for it.
 */
export function withoutHold(key: string): string {
  if (key.startsWith("hold:")) return "";
  const at = key.indexOf("|hold:");
  return at < 0 ? key : key.slice(0, at);
}
