import { SELECTABLE_COLOR_FORMATS } from "../types/node-definition.ts";
import { current } from "immer";
import { channelMaskSchema, graphPatchSchema, nodeFormatOverrideSchema, nodeResolutionOverrideSchema } from "../types/schemas.ts";
import type { CapabilityClass } from "../types/commands.ts";
import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import type { EdgeId, GroupId, NodeId, PortId, TieId } from "../types/ids.ts";
import { isDefaultChannelMask, MIN_NODE_SIZE } from "../types/graph.ts";
import { supportsChannelMask } from "../graph/channel-mask.ts";
import { COMPONENT_OVERRIDES_STATE_KEY, internalParameterPath, isComponentInstance, parseDescendantParameterPath, readComponentInstance } from "../components/instance.ts";
import { isNodePath, toInstance } from "../components/addressing.ts";
import { INTERNAL_CHANNEL_MASKS_KEY, internalChannelMasks } from "../components/internal-channel-masks.ts";
import type { FlatGraph, GraphDocument, GraphEdge, GraphNode } from "../types/graph.ts";
import type { StoredParameter } from "../types/parameters.ts";
import type {
  GraphPatch,
  GraphPatchOperation,
  GraphPatchResult,
  NodeRef,
  TempId,
} from "../types/patch.ts";
import type { NodeRegistryView } from "../../nodes/registry/registry.ts";
import { arePortsCompatible, describePortType } from "../graph/port-compat.ts";
import { incompatibilitySuggestion, spaceRefusal } from "../graph/port-space.ts";
import { compareEdgeOrder } from "../graph/edge-order.ts";
import {
  countNodeNameReferences,
  nodeNames,
  resolveRename,
  rewriteNodeNameReferences,
  uniqueNodeName,
} from "../graph/names.ts";
import { kindOf, roleFromText } from "../graph/node-kinds.ts";
import { sourceReferenceForInput } from "../graph/source-references.ts";
import { defaultParameters, undeclaredKeys, validateParameters } from "../parameters/validate.ts";
import { bindCycleDiagnostics } from "../parameters/bind-cycles.ts";
import { effectiveParameterSchema } from "../parameters/resolve.ts";
import { isParameterSlot, withBinding } from "../parameters/slots.ts";
import type { ParameterValue } from "../types/parameters.ts";
import type { CommandContext, CommandOutcome } from "./bus.ts";
import { isValueOnlyPatch, overlappingEntities } from "./patch-scope.ts";

/**
 * `graph.applyPatch` — the atomic graph mutation (§I.patch, T55).
 *
 * One patch is one transaction and one undo group (§V32, §V34). Operations are executed
 * in order against an immer draft; the first error throws, immer discards the draft, and
 * the document is left byte-identical to what it was (§V32). Patch-local `$temp` ids are
 * minted into stable ids and handed back in `createdIds`, which is what lets an agent add
 * three nodes and wire them together in a single request (§V35).
 *
 * Three rules that are easy to get subtly wrong live here:
 *
 *  - **Input is untrusted (§V66, §V37).** The patch is parsed with zod BEFORE anything
 *    reads a field off it. Compile-time types say nothing about what an agent, an MCP
 *    server or a replayed file actually sent, and `{op:"addNode"}` with no position used
 *    to throw a raw TypeError out of the handler: no diagnostic, no audit entry, an
 *    unhandled rejection at the caller. A malformed patch is now a rejection like any
 *    other, which means the bus writes its audit entry (§V31).
 *  - **A stale base is a conflict only on real overlap (§V33, T107).** See `patch-scope.ts`.
 *  - **A dry run mints nothing (§V36, T102).** It answers `"validated"`, not `"applied"`,
 *    and hands back no ids — ids minted by a validation pass are ids nobody created.
 *
 * ## Groups and the viewport (T104)
 *
 * Group operations are fully undoable: `UndoGroup` records per-entity before/after for
 * `groups` exactly as it does for nodes and edges, so creating, editing and deleting a
 * group round-trips through undo/redo like any other edit.
 *
 * `setViewport` does NOT. `GraphDocument.viewport` is document state — it is serialized,
 * so a project reopens where it was left — but it has no entity identity, so the store's
 * undo group has nowhere to record it and undoing a viewport-only patch restores no
 * framing. Making that work needs a `viewport` change record in `GraphStore` (owned by
 * the store's track), and it is a deliberate open question whether it SHOULD: in most
 * editors panning is not an undo step. Until then the honest statement is the one above.
 */

/** Parameter key a shader-authorable node exposes its WGSL through. */
export const SHADER_SOURCE_PARAMETER = "source";

const UI_KEYS = new Set([
  "collapsed",
  "preview",
  "previewPinned",
  "bypassed",
  "muted",
  "background",
  "color",
  "componentPreview",
  // T1102: stacking order among overlapping nodes. A NUMBER, unlike every flag above.
  "z",
  // Bar or curve in the node body. A STRING from a closed set, unlike either.
  "valuePlotMode",
]);

/** The only two values `ui.valuePlotMode` takes; null clears it back to the default. */
const VALUE_PLOT_MODES = new Set(["bar", "trail"]);

class PatchAbort extends Error {
  constructor() {
    super("patch aborted");
    this.name = "PatchAbort";
  }
}

function isTempId(ref: NodeRef): ref is TempId {
  return ref.startsWith("$");
}

interface PatchRun {
  diagnostics: RuntimeDiagnostic[];
  createdIds: Record<string, string>;
  /** A dry run resolves temp refs against provisional ids it never hands back (§V36). */
  dryRun: boolean;
  /**
   * Whether the invoking actor holds a capability (T315, §V38). Bound to the caller, so
   * an operation can check an authorization and can never mint one.
   */
  holds: (capability: CapabilityClass) => boolean;
  readonly internalGraph: FlatGraph | undefined;
  readonly authoredGraph: GraphDocument;
  readonly referenceCycles: (graph: GraphDocument, nodeIds: readonly NodeId[]) => RuntimeDiagnostic[];
  /**
   * T2008b: the nodes this patch's operations asked the reference-cycle gate about, in the
   * order asked, checked ONCE when every operation has run (`refuseReferenceCycles`).
   */
  readonly cycleChecks: Set<NodeId>;
  /** T1821b: ties this patch created, so one it leaves unused is reported rather than vanishing. */
  readonly createdTies: Set<TieId>;
}

export function applyGraphPatch(
  patch: GraphPatch,
  context: CommandContext,
  internalGraph?: FlatGraph,
): CommandOutcome<GraphPatchResult> {
  const current = context.store.getRevision();

  // §V66: structural validation first, before any field is read. Everything below this
  // point may assume the shape it declares; nothing above it may assume anything.
  const parsed = graphPatchSchema.safeParse(patch);
  if (!parsed.success) {
    return rejected(current, malformedDiagnostics(parsed.error.issues));
  }

  const staleness = staleBaseOutcome(patch, context, current);
  if (staleness.kind === "conflict") {
    return {
      status: "conflict",
      revision: current,
      diagnostics: staleness.diagnostics,
      output: {
        status: "conflict",
        revision: current,
        appliedOperations: 0,
        diagnostics: staleness.diagnostics,
        createdIds: {},
      },
    };
  }

  const run: PatchRun = {
    diagnostics: [...staleness.diagnostics],
    createdIds: {},
    dryRun: context.dryRun,
    holds: context.holds,
    internalGraph,
    authoredGraph: context.graph,
    referenceCycles: (graph, nodeIds) => context.referenceCycles(graph, nodeIds),
    cycleChecks: new Set(),
    createdTies: new Set(),
  };

  let applied;
  try {
    applied = context.apply({
      label: patch.label ?? "Apply patch",
      recipe: (draft) => {
        for (const [index, operation] of patch.operations.entries()) {
          executeOperation(operation, index, draft, context.registry, context.ids, run);
        }
        refuseReferenceCycles(draft, run);
        // §V1040: a tie exists only while a wire passes it. Only a patch that can take a
        // wire off a tie pays for the walk; a parameter drag never does.
        if (draft.ties !== undefined && patch.operations.some((operation) => UNROUTING_OPERATIONS.has(operation.op))) {
          releaseUnusedTies(draft, run);
        }
      },
    });
  } catch (thrown) {
    if (!(thrown instanceof PatchAbort)) throw thrown;
    // Nothing was written: immer discarded the draft (§V32).
    return rejected(current, run.diagnostics);
  }

  if (context.dryRun) {
    // §V36/T102: validated — NOT "applied", and no ids. The provisional ids the run used
    // to resolve `$temp` refs against its scratch draft die with the draft; handing them
    // back would let a caller cache references to nodes nobody ever created, and the
    // real apply would mint different ones.
    const diagnostics: RuntimeDiagnostic[] = [
      ...run.diagnostics,
      {
        severity: "info",
        code: "patch.dryRun",
        message: `Dry run: ${patch.operations.length} operation(s) validated, nothing was applied and no ids were minted.`,
        suggestion: "Call again without dryRun to apply; read the stable ids from that result.",
      },
    ];
    return {
      status: "validated",
      revision: current,
      diagnostics,
      output: {
        status: "validated",
        revision: current,
        appliedOperations: patch.operations.length,
        diagnostics,
        createdIds: {},
      },
    };
  }

  const output: GraphPatchResult = {
    status: "applied",
    revision: applied.revision,
    appliedOperations: patch.operations.length,
    diagnostics: run.diagnostics,
    createdIds: run.createdIds,
    ...(applied.undoGroupId === undefined ? {} : { undoGroupId: applied.undoGroupId }),
  };

  return {
    status: "applied",
    revision: applied.revision,
    diagnostics: run.diagnostics,
    output,
    ...(applied.undoGroupId === undefined ? {} : { undoGroupId: applied.undoGroupId }),
  };
}

/**
 * Zod issues as diagnostics (§V66, §V37).
 *
 * The path is reported — `operations.2.position.x` is the only thing that makes a
 * rejected batch fixable — and the issue's own message is used only for the small set of
 * checks this schema authors. Nothing quotes the offending VALUE: patch content is
 * untrusted document text and a diagnostic is read by a model (§V37).
 */
function malformedDiagnostics(issues: readonly { path: (string | number)[]; message: string; code: string }[]): RuntimeDiagnostic[] {
  const capped = issues.slice(0, 10);
  const diagnostics = capped.map<RuntimeDiagnostic>((issue) => ({
    severity: "error",
    code: "patch.malformed",
    message: `Patch is structurally invalid at ${issue.path.join(".") || "(root)"}: ${issue.code}.`,
    suggestion: issue.message,
  }));
  if (issues.length > capped.length) {
    diagnostics.push({
      severity: "error",
      code: "patch.malformed",
      message: `${issues.length - capped.length} further structural problem(s) were not listed.`,
    });
  }
  return diagnostics;
}

type StalenessOutcome =
  | { kind: "conflict"; diagnostics: RuntimeDiagnostic[] }
  | { kind: "proceed"; diagnostics: RuntimeDiagnostic[] };

/**
 * §V33 / T107: decides whether a base revision that is not the current one is a conflict.
 *
 * A patch built against a LATER revision than the document has is always refused — it was
 * built against a document this store has never seen, so there is nothing to compare.
 * A patch built against an earlier one is refused only when it touches an entity that has
 * changed since. Nothing is rebased either way: an applied patch is applied verbatim
 * against the current document, and every precondition is re-checked below.
 */
function staleBaseOutcome(
  patch: GraphPatch,
  context: CommandContext,
  current: number,
): StalenessOutcome {
  if (patch.baseRevision === current) return { kind: "proceed", diagnostics: [] };

  if (patch.baseRevision > current) {
    return {
      kind: "conflict",
      diagnostics: [
        {
          severity: "error",
          code: "patch.conflict",
          message: `Patch was built against revision ${patch.baseRevision}, which is ahead of this document at ${current}.`,
          suggestion: "Read the current revision with the graph.get query and rebuild the patch.",
        },
      ],
    };
  }

  const overlapping = overlappingEntities(
    patch.operations,
    context.graph,
    context.store.getState().owners,
    patch.baseRevision,
  );

  if (overlapping.length > 0) {
    return {
      kind: "conflict",
      diagnostics: [
        {
          severity: "error",
          code: "patch.conflict",
          message: `Patch was built against revision ${patch.baseRevision}, the document is at ${current}, and ${overlapping.length} entity it touches changed in between: ${overlapping.join(", ")}.`,
          suggestion: "Re-read those entities and rebuild the patch; nothing is rebased for you (§V33).",
        },
      ],
    };
  }

  return {
    kind: "proceed",
    diagnostics: [
      {
        severity: "info",
        code: "patch.staleBase",
        message: `Patch was built against revision ${patch.baseRevision} and the document is at ${current}, but no entity it touches changed in between, so it was applied as written (${isValueOnlyPatch(patch.operations) ? "value-only" : "structural"} patch).`,
      },
    ],
  };
}

/**
 * §T1556b: a patch-shaped command's `rejectionOutput` — the answer it gives when the bus
 * refuses its input (or a grant) before the handler runs, in the shape its own refusals have.
 */
export function patchRejectionOutput(_input: unknown, diagnostics: RuntimeDiagnostic[], revision: number): GraphPatchResult {
  return rejected(revision, diagnostics).output;
}

function rejected(revision: number, diagnostics: RuntimeDiagnostic[]): CommandOutcome<GraphPatchResult> {
  return {
    status: "rejected",
    revision,
    diagnostics,
    output: {
      status: "rejected",
      revision,
      appliedOperations: 0,
      diagnostics,
      createdIds: {},
    },
  };
}

/**
 * T1821b — the operations after which a tie may have no wire left through it (§V1040):
 * every way a wire goes or is re-routed, and a tie made by this patch that no operation
 * routed anything through.
 */
const UNROUTING_OPERATIONS: ReadonlySet<GraphPatchOperation["op"]> = new Set([
  "addTie",
  "removeTies",
  "setEdgeVia",
  "disconnect",
  "replaceInput",
  "removeNodes",
]);

/**
 * §V1040 — removes every tie no wire passes through, the rule Houdini applies to an
 * unpinned network dot. One place, after the last operation, so it covers every way a wire
 * can leave a tie (a disconnect, a deleted node, a replace drop, a re-route) and the undo of
 * the patch restores the tie with the wire. A tie this same patch created is reported: a
 * caller that adds a tie and routes nothing through it has made nothing.
 */
function releaseUnusedTies(draft: GraphDocument, run: PatchRun): void {
  for (const tieId of dropUnusedTies(draft)) {
    if (run.createdTies.has(tieId)) {
      run.diagnostics.push({
        severity: "info",
        code: "tie.unused",
        message: `Tie "${tieId}" has no wire through it, so it was not kept (§V1040).`,
        suggestion: "Route a wire through it in the same patch: setEdgeVia, or connect with via.",
      });
    }
  }
}

/**
 * §V1040's sweep itself: deletes from `draft` every tie no wire passes, and names them. A
 * command that edits a draft directly rather than through operations (`component.saveSelection`
 * takes wires out of the parent) runs it too, so the rule stays in this one place.
 */
export function dropUnusedTies(draft: GraphDocument): TieId[] {
  const ties = draft.ties;
  if (ties === undefined) return [];
  const used = new Set<TieId>();
  for (const edge of Object.values(draft.edges)) for (const tieId of edge.via ?? []) used.add(tieId);
  const dropped: TieId[] = [];
  for (const tieId of Object.keys(ties).sort()) {
    if (used.has(tieId)) continue;
    delete ties[tieId];
    dropped.push(tieId);
  }
  if (Object.keys(ties).length === 0) delete draft.ties;
  return dropped;
}

/**
 * §V152/§V244, T2008b: the reference-cycle gate, asked ONCE per patch about every node its
 * operations named (`run.cycleChecks`), on the draft as the patch leaves it. Every ring
 * through one of them refuses the patch, a ring the patch closed and a ring already in the
 * document alike (§V264: editing a node inside the loop is refused); a ring through none of
 * them is not this patch's. One draft copy and, with component instances, one flattening per
 * patch: asked per node, a look recall writing forty nodes paid both forty times (10 ms of a
 * 13 ms recall on the pom-pom show, 2026-12-03). A ring that one operation closes and a
 * later one opens again never reaches the document, so it is not refused.
 */
function refuseReferenceCycles(draft: GraphDocument, run: PatchRun): void {
  if (run.cycleChecks.size === 0) return;
  const cycles = run.referenceCycles(current(draft), [...run.cycleChecks]);
  if (cycles.length > 0) {
    run.diagnostics.push(...cycles);
    throw new PatchAbort();
  }
}

function executeOperation(
  operation: GraphPatchOperation,
  index: number,
  draft: GraphDocument,
  registry: NodeRegistryView,
  ids: { node: () => string; edge: () => string; group: () => string; next: (prefix: string) => string },
  run: PatchRun,
): void {
  /**
   * §V36/T102: a dry run resolves its own temp refs against provisional ids so the rest
   * of the patch can be validated, but it never draws from the real id factory — a
   * validation pass that consumes ids makes the subsequent real apply produce a
   * different id set, which is the phantom-id hazard in the first place.
   */
  const mint = (kind: "node" | "edge" | "group", key: string): string =>
    run.dryRun ? `pending-${kind}-${key}` : ids[kind]();

  const fail = (code: string, message: string, extra?: Partial<RuntimeDiagnostic>): never => {
    run.diagnostics.push({
      severity: "error",
      code,
      message: `Operation ${index} (${operation.op}): ${message}`,
      ...extra,
    });
    throw new PatchAbort();
  };

  /*
   * VN35: `/` separates the names of a path (`projector_left/projector_beam`), so a name may
   * not hold one: `op('a/b')` would mean two things. Refused, not converted, at the doors that
   * store a label exactly (§V324): a caller carrying a name has references written against it.
   * The suggestion is TD's `tdu.validName` of the label, which is `roleFromText`.
   */
  const refuseSeparator = (label: string, nodeId: NodeId): void => {
    const valid = roleFromText(label);
    fail("node.label.separator", `the name "${label}" holds "/", which separates the names in a path.`, {
      nodeId,
      ...(valid === "" ? {} : { suggestion: `"${valid}" is a name.` }),
    });
  };

  const resolveNodeId = (ref: NodeRef): NodeId => {
    if (isTempId(ref)) {
      const resolved = run.createdIds[ref];
      if (resolved === undefined) {
        fail("patch.unresolvedRef", `temp id "${ref}" was never created by an earlier operation.`);
      }
      return resolved as NodeId;
    }
    return ref;
  };

  const requireNode = (ref: NodeRef): GraphNode => {
    const nodeId = resolveNodeId(ref);
    const node = draft.nodes[nodeId];
    if (node === undefined) fail("node.missing", `node "${nodeId}" does not exist.`, { nodeId });
    return node as GraphNode;
  };

  /**
   * T1821b — a wire's route, resolved and checked: every tie exists, and none is passed
   * twice (a wire through the same point twice draws a loop of zero length and says
   * nothing). `$temp` refs resolve like a node's (§V35).
   */
  const resolveRoute = (via: readonly string[]): TieId[] => {
    const route: TieId[] = [];
    for (const ref of via) {
      const tieId = resolveNodeId(ref);
      if (draft.ties?.[tieId] === undefined) fail("tie.missing", `tie "${tieId}" does not exist.`);
      if (route.includes(tieId)) fail("tie.repeated", `the route passes tie "${tieId}" twice.`);
      route.push(tieId);
    }
    return route;
  };

  /**
   * §V152/§V244: refuse a patch that leaves an `op()` reference cycle through `nodeId`.
   *
   * Called by every operation that can ADD an edge to the reference graph, which is not
   * only the obvious one. A reference is `op('<name>') → node`, so an edge appears either
   * when the reference is written (`setParameters`) or when a NAME starts resolving —
   * `op('foo')` sitting dangling in some other node's expression becomes a live edge the
   * moment anything is called `foo`. That happens on a rename, and it happens on
   * `addNode`, whose auto-name RECLAIMS a name a deleted node used to hold (§V129's
   * numbering has no memory of what references still point at it).
   *
   * Removing a name only ever removes edges, so clearing a label and deleting a node need
   * no check — they are already reported as stranded references, which is the right shape
   * for them.
   *
   * Scoped to the nodes written, per §V264: a document that arrives holding a cycle must
   * stay repairable, and refusing every unrelated edit is a gate that blocks its own fix.
   * T2008b: asked once per patch, when every operation has run (`refuseReferenceCycles`).
   */
  const refuseReferenceCycle = (nodeId: NodeId): void => {
    run.cycleChecks.add(nodeId);
  };

  switch (operation.op) {
    case "addNode": {
      const definition = registry.get(operation.type);
      if (definition === undefined) {
        fail("node.unknownType", `unknown node type "${operation.type}".`, {
          suggestion: "Call the list_node_definitions query for the registered types.",
        });
        return;
      }

      let nodeId: NodeId;
      if (isTempId(operation.ref)) {
        if (run.createdIds[operation.ref] !== undefined) {
          fail("patch.duplicateRef", `temp id "${operation.ref}" was already used in this patch.`);
        }
        nodeId = mint("node", operation.ref);
        run.createdIds[operation.ref] = nodeId;
      } else {
        nodeId = operation.ref;
      }

      if (draft.nodes[nodeId] !== undefined) {
        fail("node.duplicate", `node "${nodeId}" already exists.`, { nodeId });
      }

      const provided = operation.parameters ?? {};
      // T880: reflect from the params being provided (a customWgsl created with a shader gets
      // that shader's controls), so creating a node with a reflected value does not abort.
      const creationSchema = effectiveParameterSchema(definition, provided);
      const invalid = validateParameters(creationSchema, provided, nodeId, definition.parameterKeysNote);
      if (invalid.length > 0) {
        run.diagnostics.push(...invalid);
        throw new PatchAbort();
      }

      // §V324 (T371): an explicit label makes the op replayable — the auto-name below is
      // minted from mutable graph state (it RECLAIMS names deleted nodes held), so a
      // replayed paste could mint different labels and dangle every reference written
      // against the first set. Refused, not suffixed, on a collision: a caller that
      // carries a name has references written against exactly that name.
      const requested = operation.label?.trim();
      if (operation.label !== undefined && (requested === undefined || requested.length === 0)) {
        fail("node.emptyLabel", `an explicit label may not be empty.`, { nodeId });
        return;
      }
      if (requested !== undefined && isNodePath(requested)) {
        refuseSeparator(requested, nodeId);
        return;
      }
      if (requested !== undefined && nodeNames(draft).has(requested)) {
        fail("node.nameTaken", `the name "${requested}" is already in use.`, { nodeId });
        return;
      }

      draft.nodes[nodeId] = {
        id: nodeId,
        type: definition.type,
        definitionVersion: definition.version,
        position: { x: operation.position.x, y: operation.position.y },
        // T1619b: `bornWith` between the two — what this type stores at birth beside its
        // manifest defaults (a control's default is the value it is made with), under
        // whatever the creator provided.
        parameters: { ...defaultParameters(creationSchema), ...(definition.bornWith?.(provided) ?? {}), ...provided },
        // §V129: the label is the NAME — unique per graph, auto-numbered at creation
        // (`noise1`, `noise2`), which is what makes `op('name')` references resolvable.
        // T1593b: numbered under the type's KIND, so an unrenamed node already carries it
        // (`kernel1` for a Point Kernel; `bloom1` for an instance of the component Bloom,
        // whose kind is the component's own name). An explicit label is stored exactly as given.
        label: requested ?? uniqueNodeName(draft, kindOf(definition)),
      };
      // The new node arrives with a name and, optionally, expressions of its own — both
      // halves a loop needs. The name is the surprising half: numbering reuses a name a
      // deleted node held, so references still pointing at it go live on this node.
      refuseReferenceCycle(nodeId as NodeId);
      return;
    }

    case "removeNodes": {
      const targets = [...new Set(operation.nodeIds)].sort();
      for (const nodeId of targets) {
        if (draft.nodes[nodeId] === undefined) {
          fail("node.missing", `node "${nodeId}" does not exist.`, { nodeId });
        }
      }
      const doomed = new Set(targets);
      // §V40: incident edges go with the node, in sorted id order, so every actor
      // computes exactly the same resulting document.
      const orphanedPorts: Array<{ nodeId: NodeId; portId: PortId }> = [];
      for (const edgeId of Object.keys(draft.edges).sort()) {
        const edge = draft.edges[edgeId];
        if (edge === undefined) continue;
        if (doomed.has(edge.source.nodeId) || doomed.has(edge.target.nodeId)) {
          // The target survives when only the SOURCE died, and its variadic port is now
          // missing a position (T225). Collected before the delete, compacted after.
          if (!doomed.has(edge.target.nodeId) && edge.order !== undefined) {
            orphanedPorts.push({ nodeId: edge.target.nodeId, portId: edge.target.portId });
          }
          delete draft.edges[edgeId];
        }
      }
      for (const port of orphanedPorts) compactPortOrder(draft, port.nodeId, port.portId);
      for (const groupId of Object.keys(draft.groups).sort()) {
        const group = draft.groups[groupId];
        if (group === undefined) continue;
        const members = group.members.filter((member) => !doomed.has(member));
        if (members.length !== group.members.length) group.members = members;
      }
      for (const nodeId of targets) delete draft.nodes[nodeId];
      return;
    }

    case "connect": {
      const sourceNode = requireNode(operation.source.nodeId);
      const targetNode = requireNode(operation.target.nodeId);

      const sourcePort = registry.port(sourceNode.type, operation.source.portId, "output");
      if (sourcePort === undefined) {
        fail(
          "port.missing",
          `"${sourceNode.type}" has no output port "${operation.source.portId}".`,
          { nodeId: sourceNode.id, portId: operation.source.portId },
        );
        return;
      }
      const targetPort = registry.port(targetNode.type, operation.target.portId, "input");
      if (targetPort === undefined) {
        fail(
          "port.missing",
          `"${targetNode.type}" has no input port "${operation.target.portId}".`,
          { nodeId: targetNode.id, portId: operation.target.portId },
        );
        return;
      }

      // T350 (§V285): the editor never CREATES a wired loop into a source-reference
      // input — the loop is a NAME, and the dashed line shows it. Legacy documents
      // that arrive wired still load and compile; they just cannot grow new wires
      // here, or the confusing shape survives forever and the migration never ends.
      // B233: an input that declares `wire: true` (a Layer's picture, a Window Out's
      // input) takes the wire — it carries a texture, and its name is the convenience.
      const sourceSpec = sourceReferenceForInput(targetNode.type, operation.target.portId);
      if (sourceSpec !== undefined && sourceSpec.wire !== true) {
        fail(
          "port.sourceReference",
          `"${targetNode.type}" takes its source by NAME, not a wire — set its "${sourceSpec.parameter}" parameter to the source node's name instead.`,
          { nodeId: targetNode.id, portId: operation.target.portId },
        );
        return;
      }

      // §V13: exact type match. A near miss is a missing conversion node, not a cast.
      if (!arePortsCompatible(sourcePort.type, targetPort.type)) {
        fail(
          "port.incompatible",
          `cannot connect ${describePortType(sourcePort.type)} to ${describePortType(targetPort.type)}.`,
          {
            nodeId: targetNode.id,
            portId: targetPort.id,
            suggestion: incompatibilitySuggestion(sourcePort.type, targetPort.type),
          },
        );
      } else {
        // T1905b: the declared types allow it; what the wire CARRIES may still not
        // belong here (data through a Blur into colour maths, two spaces on one Switch).
        const refusal = spaceRefusal(
          {
            definitionOf: (nodeId) => {
              const type = draft.nodes[nodeId]?.type;
              return type === undefined ? undefined : registry.get(type);
            },
            sourcesOf: (nodeId, portId) => incomingEdges(draft, nodeId, portId).map((edge) => edge.source),
          },
          { nodeId: sourceNode.id, portId: sourcePort.id },
          { nodeId: targetNode.id, portId: targetPort.id },
        );
        if (refusal !== undefined) {
          fail(
            "port.incompatible",
            `cannot connect "${sourceNode.id}" to "${targetNode.id}". ${refusal.message}`,
            { nodeId: targetNode.id, portId: targetPort.id, suggestion: refusal.suggestion },
          );
        }
      }

      const incoming = incomingEdges(draft, targetNode.id, targetPort.id);
      // §V14: one edge per input unless the port declares itself variadic.
      if (targetPort.variadic !== true && incoming.length > 0) {
        fail(
          "port.occupied",
          `input "${targetPort.id}" on "${targetNode.id}" already has an incoming edge.`,
          {
            nodeId: targetNode.id,
            portId: targetPort.id,
            suggestion: "Disconnect the existing edge first, or use a variadic input.",
          },
        );
      }
      const duplicate = incoming.some(
        (edge) =>
          edge.source.nodeId === sourceNode.id && edge.source.portId === operation.source.portId,
      );
      if (duplicate) {
        fail("edge.duplicate", `that exact connection already exists.`, {
          nodeId: targetNode.id,
          portId: targetPort.id,
        });
      }

      let edgeId: EdgeId;
      if (operation.ref !== undefined) {
        if (run.createdIds[operation.ref] !== undefined) {
          fail("patch.duplicateRef", `temp id "${operation.ref}" was already used in this patch.`);
        }
        edgeId = mint("edge", operation.ref);
        run.createdIds[operation.ref] = edgeId;
      } else {
        edgeId = mint("edge", `op${index}`);
      }

      draft.edges[edgeId] = {
        id: edgeId,
        source: { nodeId: sourceNode.id, portId: operation.source.portId },
        target: { nodeId: targetNode.id, portId: operation.target.portId },
        // §V131: a new layer goes on the END of a variadic port, which is the only
        // placement that does not reinterpret the layers already there. An ordinary port
        // has no position to carry, and giving it one would put a number in every
        // document that means nothing (T225).
        //
        // T695: unless the caller named a position — a connection dropped ON an occupied
        // socket, which has to land where the wire it replaced was. The insertion pushes
        // the edges at and after it up one, and the compaction below restamps the whole
        // port so the orders stay dense whatever the caller asked for.
        ...(targetPort.variadic === true
          ? { order: placementFor(operation.order, incoming.length) }
          : {}),
      };
      if (targetPort.variadic === true) {
        compactPortOrder(draft, targetNode.id, targetPort.id);
      }
      // T1821b: born routed — how a splice keeps each half of the route it cut.
      if (operation.via !== undefined && operation.via.length > 0) {
        const route = resolveRoute(operation.via);
        const edge = draft.edges[edgeId];
        if (edge !== undefined) edge.via = route;
      }
      return;
    }

    case "disconnect": {
      const emptiedPorts: Array<{ nodeId: NodeId; portId: PortId }> = [];
      for (const edgeId of [...new Set(operation.edgeIds)].sort()) {
        const edge = draft.edges[edgeId];
        if (edge === undefined) {
          fail("edge.missing", `edge "${edgeId}" does not exist.`);
          continue;
        }
        if (edge.order !== undefined) {
          emptiedPorts.push({ nodeId: edge.target.nodeId, portId: edge.target.portId });
        }
        delete draft.edges[edgeId];
      }
      // Orders stay DENSE (T225): a gap would show in the UI as a missing input index and
      // would make the next `connect` — which appends at `count` — collide with a
      // position that is still in use.
      for (const port of emptiedPorts) compactPortOrder(draft, port.nodeId, port.portId);
      return;
    }

    case "addTie": {
      let tieId: TieId;
      if (isTempId(operation.ref)) {
        if (run.createdIds[operation.ref] !== undefined) {
          fail("patch.duplicateRef", `temp id "${operation.ref}" was already used in this patch.`);
        }
        // §V36: a dry run mints nothing from the real factory (see `mint` above).
        tieId = run.dryRun ? `pending-tie-${operation.ref}` : ids.next("ti");
        run.createdIds[operation.ref] = tieId;
      } else {
        tieId = operation.ref;
      }
      if (draft.ties?.[tieId] !== undefined) fail("tie.exists", `tie "${tieId}" already exists.`);
      (draft.ties ??= {})[tieId] = { id: tieId, position: { x: operation.position.x, y: operation.position.y } };
      run.createdTies.add(tieId);
      return;
    }

    case "removeTies": {
      const doomed = new Set<TieId>();
      for (const tieId of [...new Set(operation.tieIds)].sort()) {
        if (draft.ties?.[tieId] === undefined) fail("tie.missing", `tie "${tieId}" does not exist.`);
        doomed.add(tieId);
      }
      // Every wire through a removed tie is released from it, and runs as it would without it.
      for (const edgeId of Object.keys(draft.edges).sort()) {
        const edge = draft.edges[edgeId];
        if (edge?.via === undefined || !edge.via.some((tieId) => doomed.has(tieId))) continue;
        const kept = edge.via.filter((tieId) => !doomed.has(tieId));
        if (kept.length === 0) delete edge.via;
        else edge.via = kept;
      }
      for (const tieId of doomed) delete draft.ties?.[tieId];
      return;
    }

    case "moveTies": {
      for (const tieId of Object.keys(operation.positions).sort()) {
        const position = operation.positions[tieId];
        if (position === undefined) continue;
        const tie = draft.ties?.[tieId];
        if (tie === undefined) {
          fail("tie.missing", `tie "${tieId}" does not exist.`);
          return;
        }
        tie.position = { x: position.x, y: position.y };
      }
      return;
    }

    case "setEdgeVia": {
      const edgeId = resolveNodeId(operation.edgeId);
      const edge = draft.edges[edgeId];
      if (edge === undefined) {
        fail("edge.missing", `edge "${edgeId}" does not exist.`);
        return;
      }
      const route = resolveRoute(operation.via);
      if (route.length === 0) delete edge.via;
      else edge.via = route;
      return;
    }

    case "reorderEdges": {
      const node = requireNode(operation.nodeId);
      const port = registry.port(node.type, operation.portId, "input");
      if (port === undefined) {
        fail("port.missing", `"${node.type}" has no input port "${operation.portId}".`, {
          nodeId: node.id,
          portId: operation.portId,
        });
        return;
      }
      if (port.variadic !== true) {
        fail(
          "port.notVariadic",
          `input "${operation.portId}" on "${node.id}" takes one edge, so its inputs have no order.`,
          {
            nodeId: node.id,
            portId: operation.portId,
            suggestion: "Only a variadic port carries an input order (§V131).",
          },
        );
        return;
      }

      // The operation states the port's COMPLETE resulting order, so anything other than a
      // permutation of what is actually there is a caller working from a stale reading —
      // refused rather than reconciled, because filling in the edges it forgot would
      // produce an order nobody asked for.
      const present = incomingEdges(draft, node.id, operation.portId).map((edge) => edge.id);
      // T1863b: an edge this patch connected is named by its `$temp` ref (§V35), so a new
      // wire can be connected and placed in one patch.
      const requested = operation.edgeIds.map((edgeRef) => resolveNodeId(edgeRef));
      const sameSet =
        requested.length === present.length &&
        new Set(requested).size === requested.length &&
        requested.every((edgeId) => present.includes(edgeId));
      if (!sameSet) {
        fail(
          "edge.orderMismatch",
          `reorder must list exactly the ${present.length} edge(s) on "${node.id}:${operation.portId}".`,
          {
            nodeId: node.id,
            portId: operation.portId,
            suggestion: "Re-read the port's edges and send the full order (§V131).",
          },
        );
        return;
      }

      requested.forEach((edgeId, position) => {
        const edge = draft.edges[edgeId];
        if (edge !== undefined) edge.order = position;
      });
      return;
    }

    case "replaceInput": {
      const replacedId = resolveNodeId(operation.edgeId);
      const replaced = draft.edges[replacedId];
      if (replaced === undefined) {
        fail("edge.missing", `edge "${replacedId}" does not exist.`);
        return;
      }
      const target = { nodeId: replaced.target.nodeId, portId: replaced.target.portId };
      const targetNode = draft.nodes[target.nodeId];
      const variadic = targetNode !== undefined && registry.port(targetNode.type, target.portId, "input")?.variadic === true;
      // A port whose edges predate §V131 carries no orders: made explicit first, so the
      // slot below is a position among stamped edges and the insert cannot jump the queue.
      if (variadic) compactPortOrder(draft, target.nodeId, target.portId);
      const slot = incomingEdges(draft, target.nodeId, target.portId).findIndex((edge) => edge.id === replacedId);
      // The two operations it is, run as themselves: one rule for port types, duplicates,
      // the source-reference refusal and the dense order (their diagnostics name them).
      executeOperation({ op: "disconnect", edgeIds: [replacedId] }, index, draft, registry, ids, run);
      executeOperation(
        {
          op: "connect",
          ...(operation.ref === undefined ? {} : { ref: operation.ref }),
          source: operation.source,
          target,
          ...(variadic ? { order: slot } : {}),
        },
        index,
        draft,
        registry,
        ids,
        run,
      );
      return;
    }

    case "setParameters": {
      const owner = requireNode(operation.nodeId);
      let node = owner;
      const relativeId = operation.internalNodeId;
      if (relativeId !== undefined) {
        if (!isComponentInstance(owner)) fail("node.parameters.notComponent", "Internal parameters require a component instance.", { nodeId: owner.id });
        if (run.internalGraph === undefined) fail("node.parameters.noFlattening", "Internal parameters require the current flattened graph.", { nodeId: owner.id });
        const before = run.authoredGraph.nodes[owner.id];
        if (run.internalGraph!.revision !== run.authoredGraph.revision || before === undefined ||
          before.type !== owner.type || JSON.stringify(before.parameters) !== JSON.stringify(owner.parameters)) {
          fail("node.parameters.staleFlattening", "The instance changed after its internal parameters were read. Apply the instance edit first, then re-read its flattened graph.", { nodeId: owner.id });
        }
        const flatId = toInstance([owner.id], relativeId);
        const target = run.internalGraph!.nodes[flatId];
        if (target === undefined) fail("node.missing", `internal node "${relativeId}" does not exist in instance "${owner.id}".`, { nodeId: flatId });
        const parameters = { ...target!.parameters };
        for (const [path, value] of Object.entries(readComponentInstance(owner)!.overrides ?? {})) {
          const addressed = parseDescendantParameterPath(path);
          if (addressed?.nodeId === relativeId) parameters[addressed.key] = value;
        }
        node = { ...target!, parameters };
      }
      const definition = registry.get(node.type);
      if (definition === undefined) {
        fail(
          "node.unknownType",
          `node "${node.id}" has unknown type "${node.type}" and is a placeholder.`,
          {
            nodeId: node.id,
            suggestion: "Install the node package that defines this type before editing it (§V10).",
          },
        );
        return;
      }
      // T880: validate a value edit against the node's EFFECTIVE schema — a customWgsl's
      // reflected controls (orbitSpeed, lightColor) are real parameters, so an edit to one
      // must not be refused as "unknown" and the patch aborted (the owner's fixed sliders).
      // T1532b: parameters coupled to this edit (Grid Warp's points when its size changes)
      // join it HERE, so every write path gets them and this one operation's undo step takes
      // them back. The edit's own entries win, and the whole write is validated against the
      // schema AFTER it, because a coupled edit may bring keys the old schema lacks.
      const coupled = definition.coupledParameters?.(node.parameters, operation.parameters) ?? null;
      const writes = coupled === null ? operation.parameters : { ...coupled.set, ...operation.parameters };
      const removed = (coupled?.remove ?? []).filter((key) => !(key in writes));
      if (relativeId !== undefined && Object.values(writes).some(isParameterSlot)) {
        fail("node.parameters.internalSlot", "Internal instance overrides accept plain values, not parameter mode slots.", { nodeId: node.id });
      }
      if (relativeId !== undefined && removed.length > 0) {
        fail("node.parameters.internalRemoval", "This edit removes inherited parameters, which a plain instance override cannot represent.", { nodeId: node.id });
      }
      const schema = effectiveParameterSchema(
        definition,
        coupled === null
          ? node.parameters
          : { ...Object.fromEntries(Object.entries(node.parameters).filter(([key]) => !removed.includes(key))), ...writes },
      );
      const invalid = validateParameters(schema, writes, node.id, definition.parameterKeysNote);
      if (invalid.length > 0) {
        run.diagnostics.push(...invalid);
        throw new PatchAbort();
      }
      for (const key of removed) delete node.parameters[key];
      for (const [key, value] of Object.entries(writes)) {
        const existing = node.parameters[key];
        // §V108/§B166: a BARE value written over a SLOT is a value edit — the slider in
        // Constant mode, a typed number — and it must update the retained STATIC binding
        // WITHOUT erasing the inactive expression/bind payloads. Storing the bare value in
        // place of the whole envelope dropped them, so switching Constant→Expression came
        // back to a seeded default instead of the reference the user had. A slot-shaped write
        // (a mode switch, a paste) still replaces wholesale.
        node.parameters[key] =
          relativeId === undefined && isParameterSlot(existing) && !isParameterSlot(value)
            ? withBinding(existing, { kind: "static", value: value as ParameterValue })
            : (value as StoredParameter);
      }
      // §V110: a bind cycle is refused at the moment it is written — checked on the
      // MERGED result, because the loop may close through a parameter this patch never
      // touched. The draft is discarded whole, so the document can never hold one.
      const cycles = bindCycleDiagnostics(node, schema);
      if (cycles.length > 0) {
        run.diagnostics.push(...cycles);
        throw new PatchAbort();
      }
      // §V152/§V244: the same rule for a CROSS-NODE reference. `op('a').par.x` closes a
      // loop no bind check and no texture topo sort can see, and the runtime guard that
      // names it is a mitigation, not the gate — a document should never hold the cycle
      // in the first place.
      if (relativeId === undefined) refuseReferenceCycle(node.id);
      else {
        // Plain replacements cannot add parameter-slot expression/bind edges (§B293).
        // Keep the definition untouched; flattening and detach project these same overrides.
        const overrides = { ...readComponentInstance(owner)!.overrides };
        for (const key of Object.keys(writes)) overrides[internalParameterPath(relativeId, key)] = node.parameters[key] as ParameterValue;
        owner.state = { ...owner.state, [COMPONENT_OVERRIDES_STATE_KEY]: overrides };
      }
      return;
    }

    case "removeParameters": {
      // §T1641b slice 2: the way a key nothing reads LEAVES a document (see the op's type).
      const node = requireNode(operation.nodeId);
      const definition = registry.get(node.type);
      if (definition === undefined) {
        fail("node.unknownType", `node "${node.id}" has unknown type "${node.type}" and is a placeholder.`, {
          nodeId: node.id,
          // What this build cannot name it cannot call undeclared (§V10).
          suggestion: "Install the node package that defines this type before editing it (§V10).",
        });
        return;
      }
      const undeclared = undeclaredKeys(
        effectiveParameterSchema(definition, node.parameters),
        node.parameters,
        definition.retainedParameterKeys,
      );
      for (const key of operation.keys) {
        if (!Object.hasOwn(node.parameters, key)) {
          fail("parameter.remove.absent", `node "${node.id}" stores nothing under "${key}".`, { nodeId: node.id });
        }
        if (!undeclared.includes(key)) {
          fail("parameter.remove.declared", `"${key}" is a parameter "${node.type}" declares, so something reads it.`, {
            nodeId: node.id,
            suggestion: "This removes only what nothing reads. `parameter.reset` returns a declared parameter to its default.",
          });
        }
      }
      for (const key of operation.keys) delete node.parameters[key];
      return;
    }

    case "setShaderSource": {
      const node = requireNode(operation.nodeId);
      const definition = registry.get(node.type);
      // T903: the funnel here too. A reflecting node's schema is derived FROM this very
      // parameter, so it always carries it — reading the static schema instead would work
      // today and break the first time a node reflects its own code parameter's declaration.
      const parameter = effectiveParameterSchema(definition, node.parameters)[SHADER_SOURCE_PARAMETER];
      // T492: the source parameter is declared as CODE now; "string" stays accepted so
      // an out-of-tree definition predating the kind keeps its op.
      if (
        definition === undefined ||
        parameter === undefined ||
        (parameter.type !== "code" && parameter.type !== "string")
      ) {
        fail(
          "node.notShaderAuthorable",
          `node type "${node.type}" has no "${SHADER_SOURCE_PARAMETER}" code parameter.`,
          { nodeId: node.id },
        );
      }
      node.parameters[SHADER_SOURCE_PARAMETER] = operation.source;
      return;
    }

    case "moveNodes": {
      for (const nodeId of Object.keys(operation.positions).sort()) {
        const position = operation.positions[nodeId];
        if (position === undefined) continue;
        const node = draft.nodes[nodeId];
        if (node === undefined) {
          fail("node.missing", `node "${nodeId}" does not exist.`, { nodeId });
          return;
        }
        if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
          fail("node.position", `position for "${nodeId}" is not finite.`, { nodeId });
        }
        node.position = { x: position.x, y: position.y };
      }
      return;
    }

    case "setNodeSize": {
      const node = requireNode(operation.nodeId);
      // null clears it: absence IS "size yourself from your content", so a cleared node
      // goes back to the default box rather than being stuck at whatever it was dragged
      // to once.
      if (operation.size === null) {
        delete node.size;
        return;
      }
      const { width, height } = operation.size;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        fail("node.size.invalid", `size for "${node.id}" must be positive and finite.`, {
          nodeId: node.id,
        });
      }
      // §V116's floor, clamped rather than rejected: the gesture's intent is "smaller",
      // and refusing the whole patch because the user overshot by a pixel would also
      // throw away the position half of the same drag (§V32).
      node.size = {
        width: Math.max(MIN_NODE_SIZE.width, Math.round(width)),
        height: Math.max(MIN_NODE_SIZE.height, Math.round(height)),
      };
      return;
    }

    case "setNodeUi": {
      const node = requireNode(operation.nodeId);
      const ui: Record<string, unknown> = { ...(node.ui ?? {}) };
      for (const [key, value] of Object.entries(operation.ui)) {
        if (!UI_KEYS.has(key)) {
          fail("node.ui.unknown", `unknown ui key "${key}".`, {
            nodeId: node.id,
            suggestion: `Known keys: ${[...UI_KEYS].sort().join(", ")}.`,
          });
        }
        if (key === "color") {
          if (typeof value !== "string") fail("node.ui.type", `ui.color must be a string.`, { nodeId: node.id });
        } else if (key === "componentPreview") {
          // T601: an inner node id, or null to return to the default (the Out node).
          if (value !== null && typeof value !== "string") {
            fail("node.ui.type", `ui.componentPreview must be a string or null.`, { nodeId: node.id });
          }
        } else if (key === "valuePlotMode") {
          /*
           * A closed set, checked here rather than trusted from the caller, because this
           * value reaches a `switch` in the renderer and an unrecognised string would
           * fall through it to whatever the default arm draws — a node silently showing
           * the wrong picture, with a document that validates. Null CLEARS, the same
           * affordance `componentPreview` offers: "back to the default for this kind of
           * node" has to be reachable, and it is not the same request as "draw a trail".
           */
          if (value !== null && (typeof value !== "string" || !VALUE_PLOT_MODES.has(value))) {
            fail("node.ui.type", `ui.valuePlotMode must be "bar", "trail" or null.`, {
              nodeId: node.id,
            });
          }
        } else if (key === "z") {
          /*
           * T1102 — an INTEGER, and finite, because this number leaves the document.
           *
           * It is projected straight onto React Flow's `zIndex`, which becomes a CSS
           * `z-index`, and it is compared against React Flow's own elevation of the
           * selected node. A float renders as one (browsers floor it) and would then
           * disagree with any comparison made here; a NaN or an Infinity from a
           * hand-written patch or an agent would make the whole stacking order
           * incomparable, silently, with no bad pixel to point at.
           */
          if (typeof value !== "number" || !Number.isInteger(value)) {
            fail("node.ui.type", `ui.z must be an integer.`, { nodeId: node.id });
          }
        } else if (typeof value !== "boolean") {
          fail("node.ui.type", `ui.${key} must be a boolean.`, { nodeId: node.id });
        }
        if ((key === "componentPreview" || key === "valuePlotMode") && value === null) {
          delete ui[key];
          continue;
        }
        ui[key] = value;
      }
      node.ui = ui as NonNullable<GraphNode["ui"]>;
      return;
    }

    case "setNodeLabel": {
      const node = requireNode(operation.nodeId);
      // null clears it: absence IS "follow the definition's title", so a cleared node
      // keeps tracking the definition if that is later retitled. Clearing also makes
      // the node unaddressable by name — references it had are reported, not rewritten.
      if (operation.label === null) {
        const cleared = node.label;
        delete node.label;
        if (cleared !== undefined) {
          const stranded = countNodeNameReferences(draft, cleared);
          if (stranded > 0) {
            run.diagnostics.push({
              severity: "warning",
              code: "node.name.stranded",
              message: `Clearing the name "${cleared}" strands ${stranded} expression reference(s) to it.`,
              nodeId: node.id,
              suggestion: "Rename instead of clearing, or update the expressions.",
            });
          }
        }
        return;
      }
      const label = operation.label.trim();
      if (label === "") {
        fail("node.label.empty", "a node label may not be blank.", {
          nodeId: node.id,
          suggestion: "Pass null to clear the label and fall back to the definition title.",
        });
      }
      if (isNodePath(label)) {
        refuseSeparator(label, node.id);
        return;
      }
      if (label.length > 120) {
        fail("node.label.tooLong", `label is ${label.length} characters; the limit is 120.`, {
          nodeId: node.id,
        });
      }
      // §V325: a collision on an EXPLICIT name REFUSES; it is never suffixed.
      //
      // This used to mint `over1_2` and report it as info, which is the dangle §V324
      // exists to kill wearing a diagnostic: a caller carrying a label — the user typing
      // in the node header, an agent replaying a patch — has `op('over1_2')`, a driven
      // channel or a feedback `source` written against EXACTLY the name it asked for, so
      // a name it did not choose hands it a node nothing points at. `addNode`'s explicit
      // `label` already refuses (T371); this was the other half of the same rule and was
      // still suffixing. `resolveRename` stays: it names the free neighbour, which is the
      // fix the refusal can suggest rather than perform (§V288).
      //
      // §V128: the rename rewrites every stored reference to the old name IN THIS SAME
      // PATCH, so a rename never silently breaks a bind; that is reported, never silent.
      const previous = node.label;
      const holder = nodeNames(draft).get(label);
      if (holder !== undefined && holder !== node.id) {
        fail("node.nameTaken", `the name "${label}" is already in use.`, {
          nodeId: node.id,
          suggestion: `"${resolveRename(draft, label, node.id)}" is free.`,
        });
        return;
      }
      const resolved = label;
      node.label = resolved;
      if (previous !== undefined && previous !== resolved) {
        const rewritten = rewriteNodeNameReferences(draft, previous, resolved);
        if (rewritten > 0) {
          run.diagnostics.push({
            severity: "info",
            code: "node.name.referencesRewritten",
            message: `Renamed "${previous}" to "${resolved}"; ${rewritten} expression reference(s) updated.`,
            nodeId: node.id,
          });
        }
      }
      // AFTER the rewrite, deliberately: §V128 has just repointed every reference to the
      // old name, so this sees the reference graph the document will actually hold. The
      // new edges are the ones that were DANGLING — `op('foo')` written before anything
      // was called `foo` — and taking the name makes them resolve, which is how a rename
      // closes a loop nobody typed as one.
      refuseReferenceCycle(node.id);
      return;
    }

    case "setNodeChannelMask": {
      const node = requireNode(operation.nodeId);
      const mask = operation.channelMask === null ? undefined : channelMaskSchema.parse(operation.channelMask);
      if (operation.internalNodeId !== undefined) {
        if (!isComponentInstance(node)) fail("node.channelMask.notComponent", "Internal channel masks require a component instance.", { nodeId: node.id });
        const masks = { ...internalChannelMasks(node) };
        if (isDefaultChannelMask(mask)) delete masks[operation.internalNodeId];
        else masks[operation.internalNodeId] = mask!;
        node.state = { ...node.state, [INTERNAL_CHANNEL_MASKS_KEY]: masks };
        return;
      }
      if (isDefaultChannelMask(mask)) {
        delete node.channelMask;
        return;
      }
      const definition = registry.get(node.type);
      if (definition === undefined || !supportsChannelMask(definition)) {
        fail("node.channelMask.unsupported", "Channel processing requires a texture-producing node.", { nodeId: node.id });
      }
      node.channelMask = mask!;
      return;
    }

    case "setNodeResolution": {
      const node = requireNode(operation.nodeId);
      // null clears the override, returning the node to its definition's policy (§V50).
      if (operation.resolution === null) {
        delete node.resolution;
        return;
      }
      const parsed = nodeResolutionOverrideSchema.safeParse(operation.resolution);
      if (!parsed.success) {
        fail("node.resolution.invalid", `invalid resolution override: ${parsed.error.issues[0]?.message ?? "bad shape"}.`, {
          nodeId: node.id,
          suggestion: 'Use {mode:"auto"|"project"|"input"|"scale"|"fixed"}; scale needs a positive factor, fixed needs positive integer width/height.',
        });
      }
      node.resolution = operation.resolution;
      return;
    }

    case "setNodeFormat": {
      const node = requireNode(operation.nodeId);
      if (operation.format === null) {
        delete node.format;
        return;
      }
      const parsed = nodeFormatOverrideSchema.safeParse(operation.format);
      if (!parsed.success) {
        fail("node.format.invalid", `invalid format override: ${parsed.error.issues[0]?.message ?? "bad shape"}.`, {
          nodeId: node.id,
          suggestion: `Selectable colour formats: ${SELECTABLE_COLOR_FORMATS.join(", ")}. Depth is not a colour output (§V51).`,
        });
      }
      node.format = operation.format;
      return;
    }

    case "addGroup": {
      let groupId: GroupId;
      if (isTempId(operation.ref)) {
        if (run.createdIds[operation.ref] !== undefined) {
          fail("patch.duplicateRef", `temp id "${operation.ref}" was already used in this patch.`);
        }
        groupId = mint("group", operation.ref);
        run.createdIds[operation.ref] = groupId;
      } else {
        groupId = operation.ref;
      }
      if (draft.groups[groupId] !== undefined) {
        fail("group.duplicate", `group "${groupId}" already exists.`);
      }
      draft.groups[groupId] = {
        id: groupId,
        label: operation.label,
        bounds: { ...operation.bounds },
        members: resolveMembers(operation.members ?? [], draft, resolveNodeId, fail),
        ...(operation.color === undefined ? {} : { color: operation.color }),
      };
      return;
    }

    case "removeGroups": {
      // Sorted and de-duplicated, like every other multi-target operation: two actors
      // replaying the same patch must produce the same document (§V40).
      for (const groupId of [...new Set(operation.groupIds)].sort()) {
        if (draft.groups[groupId] === undefined) {
          fail("group.missing", `group "${groupId}" does not exist.`);
        }
        delete draft.groups[groupId];
      }
      // Deleting a group deletes the grouping, never the nodes inside it: a group is a
      // label over members, and TD's equivalent behaves the same way.
      return;
    }

    case "setGroup": {
      const group = draft.groups[operation.groupId];
      if (group === undefined) {
        fail("group.missing", `group "${operation.groupId}" does not exist.`);
        return;
      }
      if (operation.label !== undefined) group.label = operation.label;
      if (operation.bounds !== undefined) group.bounds = { ...operation.bounds };
      if (operation.color !== undefined) {
        // null clears the colour back to the canvas default, mirroring setNodeLabel.
        if (operation.color === null) delete group.color;
        else group.color = operation.color;
      }
      if (operation.members !== undefined) {
        group.members = resolveMembers(operation.members, draft, resolveNodeId, fail);
      }
      return;
    }

    case "setViewport": {
      /**
       * §V38, T315 — moving the camera someone else is looking through needs a grant.
       *
       * The only operation in this union that is gated, and the reason is that it is the
       * only one that is not an edit to the artefact. Every other operation changes the
       * document: undoable, audited, actor-stamped, and deliberately UNGATED, because
       * gating ordinary edits trains a user to approve by reflex and then approve the
       * file write with the same reflex. This one changes nothing a user can lose and
       * instead seizes the viewport of the person at the keyboard, mid-gesture.
       *
       * Checked HERE rather than in the agent tool because this is the single mutation
       * door (§V29): a WebMCP call, an out-of-process MCP server and a future transport
       * all arrive through it, and a rule enforced at one adapter is a rule the next
       * adapter has to remember (§V215 — the divergence this project has already paid
       * for once).
       *
       * The whole patch is refused, not just this operation (§V32). An agent that
       * bundled a camera move with real edits is told which capability it lacks and can
       * resend without it; silently applying the rest would make "all or none" a lie in
       * exactly the case where the caller most needs to know what happened.
       */
      if (!run.holds("viewportControl")) {
        fail(
          "capability.denied",
          "setting the viewport requires the viewportControl capability.",
          {
            suggestion:
              "The person at the keyboard controls their own camera; another actor has to be granted it, and calling a tool never grants it (§V38).",
          },
        );
      }
      // View framing IS document state (`GraphDocument.viewport`), so a project reopens
      // where it was left. It is not entity state: the store records node, edge and
      // group changes in an undo group, so undoing a viewport-only patch does not
      // restore the previous framing — see the note in the module header.
      if (operation.viewport === null) delete draft.viewport;
      else draft.viewport = { ...operation.viewport };
      return;
    }

    default: {
      const never: never = operation;
      void never;
    }
  }
}

/**
 * Group members, resolved through the same `$temp` machinery as everything else (§V35),
 * de-duplicated and sorted so the stored membership is deterministic (§V40). A member
 * that does not exist is a failed patch, not a silently dropped id: a group quietly
 * missing half its nodes is the kind of thing nobody notices until a layout breaks.
 */
function resolveMembers(
  members: readonly NodeRef[],
  draft: GraphDocument,
  resolveNodeId: (ref: NodeRef) => NodeId,
  fail: (code: string, message: string, extra?: Partial<RuntimeDiagnostic>) => never,
): NodeId[] {
  const resolved = new Set<NodeId>();
  for (const ref of members) {
    const nodeId = resolveNodeId(ref);
    if (draft.nodes[nodeId] === undefined) {
      fail("node.missing", `group member "${nodeId}" does not exist.`, { nodeId });
    }
    resolved.add(nodeId);
  }
  return [...resolved].sort();
}

/**
 * Every edge on one input port, in the order the consuming node sees them (T225).
 *
 * Sorted by `compareEdgeOrder` rather than by id: the document layer and the compiler
 * answer "which layer is first" with the same function, so a reorder cannot mean one
 * thing in the inspector and another on the GPU.
 */
function incomingEdges(draft: GraphDocument, nodeId: NodeId, portId: PortId): GraphEdge[] {
  const edges: GraphEdge[] = [];
  for (const edgeId of Object.keys(draft.edges).sort()) {
    const edge = draft.edges[edgeId];
    if (edge === undefined) continue;
    if (edge.target.nodeId === nodeId && edge.target.portId === portId) edges.push(edge);
  }
  return edges.sort(compareEdgeOrder);
}

/**
 * The `order` a newly connected edge takes on a variadic port (T695).
 *
 * A HALF STEP below the slot the caller asked for, so `compareEdgeOrder` places it in
 * FRONT of the edge already sitting there without this having to renumber the siblings it
 * displaced. `compactPortOrder` restamps the port to 0..n-1 immediately afterwards, so the
 * fraction lives for the length of one sort and never reaches the document.
 *
 * An absent request appends, and so does one past the end: a caller naming a slot that no
 * longer exists has described a graph that has moved on, and the end is where a new layer
 * belongs (§V131). Clamping rather than rejecting because the alternative is refusing a
 * drop the user has already made, over an off-by-one they cannot see.
 */
function placementFor(requested: number | undefined, count: number): number {
  if (requested === undefined || requested >= count) return count;
  return requested <= 0 ? -0.5 : requested - 0.5;
}

/**
 * Renumbers a variadic port's surviving edges to 0..n-1, preserving their relative order.
 *
 * Also run after a `connect` since T695, which is what makes the half-step placement above
 * disappear. It has a second effect worth naming: a port whose edges predate §V131 carries
 * no orders at all, and connecting to it used to stamp `0` on the newcomer while the older
 * edges kept sorting LAST — putting a new layer in front of every existing one. Restamping
 * the whole port on the way through settles that in the direction §V68 promises: the
 * document's existing order is preserved and made explicit.
 */
function compactPortOrder(draft: GraphDocument, nodeId: NodeId, portId: PortId): void {
  incomingEdges(draft, nodeId, portId).forEach((edge, position) => {
    if (edge.order !== position) edge.order = position;
  });
}
