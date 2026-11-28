import type { GraphPatchOperation, TempId } from "@domain/types/patch.ts";
import type { StoredParameter } from "@domain/types/parameters.ts";
import type { Revision } from "@domain/types/ids.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import { effectiveParameterSchema } from "@domain/parameters/resolve.ts";
import { incomingEdgesInOrder } from "@domain/graph/edge-order.ts";
import { placeFree, placeRelative } from "@domain/graph/layout.ts";
import { previewAspectOf } from "@domain/graph/node-box.ts";
import { presetCatalogueHolderFor } from "@domain/presets/bank-view.ts";
import { SHADER_SOURCE_PARAMETER } from "@domain/commands/apply-patch.ts";
import { applyTextEdits, textIdentity, type TextIdentity } from "@domain/graph/text-edits.ts";

import {
  addNodeInput,
  applyGraphPatchInput,
  connectPortsInput,
  disconnectPortsInput,
  historyInput,
  removeNodesInput,
  resetFeedbackInput,
  setOutputInput,
  setParametersInput,
  setShaderSourceInput,
  layoutGraphInput,
attachAssetInput,
  renameNodeInput,
} from "../schemas.ts";
import type {
  AttachAssetInput,
  AddNodeInput,
  ApplyGraphPatchInput,
  ConnectPortsInput,
  DisconnectPortsInput,
  HistoryInput,
  RemoveNodesInput,
  ResetFeedbackInput,
  SetOutputInput,
  SetParametersInput,
  SetShaderSourceInput,
  LayoutGraphInput,
  RenameNodeInput,
} from "../schemas.ts";
import { conformingFormOf, conventionalName, type KindSource } from "@domain/graph/node-kinds.ts";
import { diagnostic, dispatchOperations, dispatchPatchCommand, failed, result, type InputOrderView, type PatchToolData } from "../tool-support.ts";
import type { AgentTool, ShaderCheckData, ToolResult, ToolRuntime, ToolStatus } from "../types.ts";

/**
 * Mutation tools (T55, T56 — §V29, §V30, §V32, §V33, §V34, §V35).
 *
 * Every one of them dispatches a bus command. Nothing here writes to the store, the
 * React Flow arrays or a GPU resource (§V29), and nothing here decides what an operation
 * means — `graph.applyPatch` owns atomicity, conflict detection, temp-id resolution, undo
 * grouping and the audit entry, so the adapter has exactly one thing to do: turn a tool
 * call into an operation list (§V39).
 *
 * ## The single-edit tools are patches
 *
 * `add_node`, `connect_ports`, `set_parameters` … are one-operation patches rather than
 * their own commands. That is deliberate: a second mutation route would be a second place
 * to forget dryRun, the undo group or the audit entry, and `src/domain/commands` already
 * makes the same argument for the editor commands.
 *
 * ## baseRevision
 *
 * `apply_graph_patch` REQUIRES one — a patch is work built against a snapshot, and
 * filling one in on the caller's behalf is the silent rebase §V33 forbids. The
 * single-edit tools accept an optional one and default to the current revision, because
 * "add a node" was not built against a snapshot; a human clicking the same button carries
 * no base revision either. Pass one when the edit depends on what you read.
 *
 * ## One tool with nothing behind it
 *
 * `set_output` is declared and reports itself UNAVAILABLE on every surface: there is no
 * `graph.setOutput` command, because the document has no port-scoped output designation
 * to write (§V59). A tool that appears to work and silently does nothing is worse than
 * one that says it is not there. (`reset_feedback` used to sit beside it; T292 registered
 * `runtime.resetFeedback` in the app and T597 registered the same body headless.)
 */

const tempRef = (name: string): TempId => `$${name}`;

/** One explicit label in a patch that does not carry its node's kind, with the name that would. */
export interface UnconformingLabel {
  /** Index into the patch's `operations`. */
  readonly operation: number;
  /** The label as the patch wrote it, and as it was stored. */
  readonly label: string;
  /** The same name with its kind: what `rename_node` would have stored. */
  readonly conforming: string;
}

export interface GraphPatchToolData extends PatchToolData {
  /** Present only when a label in the patch does not conform. Document text, so it is here and not in a diagnostic (§V37). */
  readonly unconformingLabels?: readonly UnconformingLabel[];
}

/**
 * T1593b (ruled 2026-10-05): A PATCH WARNS ABOUT A LABEL WITHOUT ITS KIND. It does not
 * refuse it and it does not change it.
 *
 * A patch stores a label exactly as written (§V324: it is replayable, and the references
 * beside the label in the same patch were written against that exact string). So the one
 * door that cannot apply `kind_role` is also the door an agent building a whole graph uses
 * most, and until now it took `lamp` on a slider in silence. The warning is how the
 * convention reaches that door: stored as written, and told what it should have been.
 *
 * WHY HERE, AND NOT IN `graph.applyPatch`. The command is also what paste, duplicate and
 * every editor gesture run, over names a person chose or a saved file holds. A warning
 * there would fire on every paste of a document written before the rule. This is advice
 * to the author of a NEW label, and the author of a new label through this door is an
 * agent.
 *
 * The node an operation names is resolved the way the patch will resolve it: an `addNode`
 * by its own type, a `setNodeLabel` by a `$temp` ref made earlier in the same patch or by
 * a node already in the document. One whose type is not installed has no kind to hold it
 * to and is skipped, as is a component's In or Out.
 */
function unconformingLabels(
  operations: readonly GraphPatchOperation[],
  runtime: ToolRuntime,
): UnconformingLabel[] {
  const graph = runtime.bus.store.getGraph();
  const added = new Map<string, string>();
  const found: UnconformingLabel[] = [];
  operations.forEach((operation, index) => {
    let type: string | undefined;
    let label: string | null | undefined;
    if (operation.op === "addNode") {
      added.set(operation.ref, operation.type);
      type = operation.type;
      label = operation.label;
    } else if (operation.op === "setNodeLabel") {
      type = added.get(operation.nodeId) ?? graph.nodes[operation.nodeId]?.type;
      label = operation.label;
    }
    if (type === undefined || label === undefined || label === null) return;
    const definition = runtime.bus.registry.get(type);
    if (definition === undefined) return;
    const conforming = conformingFormOf(label, definition);
    if (conforming !== null) found.push({ operation: index, label: label.trim(), conforming });
  });
  return found;
}

/**
 * T1863b — A PATCH THAT REWIRES SAYS WHAT ORDER IT LEFT. Run around the dispatch of any
 * patch that connects, disconnects, reorders or replaces an input.
 *
 * `connect {order: N}` INSERTS at N and shifts the rest, a disconnect closes the gap, and
 * neither says where anything ended up: an agent that replaced "the third input" by
 * arithmetic put its node in the mask slot and read back `applied`. So the result of such
 * a patch lists each input port it touched that takes several wires, with its edges in
 * the order the node now consumes them and the name of each source. A port that takes one
 * wire has no order to report and is left out.
 *
 * The ports a `disconnect` or a `replaceInput` touches are only knowable BEFORE the patch
 * (the edge is gone after), so they are read first; a `connect` on a node the patch
 * itself adds is resolved through `createdIds` after. A patch that did not apply reports
 * nothing: the document is as it was.
 */
async function withInputOrders<D extends PatchToolData>(
  operations: readonly GraphPatchOperation[],
  runtime: ToolRuntime,
  dispatch: () => Promise<ToolResult<D>>,
): Promise<ToolResult<D>> {
  const before = runtime.bus.store.getGraph();
  const touched: Array<{ nodeId: string; portId: string }> = [];
  for (const operation of operations) {
    if (operation.op === "connect") touched.push(operation.target);
    else if (operation.op === "reorderEdges") touched.push({ nodeId: operation.nodeId, portId: operation.portId });
    else if (operation.op === "replaceInput" || operation.op === "disconnect") {
      for (const edgeId of operation.op === "disconnect" ? operation.edgeIds : [operation.edgeId]) {
        const edge = before.edges[edgeId];
        if (edge !== undefined) touched.push(edge.target);
      }
    }
  }
  const patched = await dispatch();
  if (touched.length === 0 || patched.data === null || patched.data.status !== "applied") return patched;

  const after = runtime.bus.store.getGraph();
  const createdIds = patched.data.createdIds;
  const seen = new Set<string>();
  const inputOrders: InputOrderView[] = [];
  for (const port of touched) {
    const nodeId = createdIds[port.nodeId] ?? port.nodeId;
    const node = after.nodes[nodeId];
    const key = `${nodeId}\u0000${port.portId}`;
    if (node === undefined || seen.has(key)) continue;
    seen.add(key);
    if (runtime.bus.registry.port(node.type, port.portId, "input")?.variadic !== true) continue;
    inputOrders.push({
      nodeId,
      portId: port.portId,
      edges: incomingEdgesInOrder(after, nodeId, port.portId).map((edge, order) => ({
        edgeId: edge.id,
        order,
        source: { nodeId: edge.source.nodeId, portId: edge.source.portId, label: after.nodes[edge.source.nodeId]?.label ?? null },
      })),
    });
  }
  return inputOrders.length === 0 ? patched : { ...patched, data: { ...patched.data, inputOrders } };
}

export const applyGraphPatch: AgentTool<ApplyGraphPatchInput, GraphPatchToolData> = {
  name: "apply_graph_patch",
  title: "Apply graph patch",
  description:
    "Apply an ordered batch of graph operations atomically: all of them apply or none do. Refer to nodes created in the same patch by a $temp ref and read the stable ids back from createdIds. WIRING AN INPUT THAT TAKES SEVERAL WIRES (a Switch, Over, a Custom WGSL · Multi): get_node lists its edges in input order, each with its 0-based order. connect {order: N} INSERTS at N and shifts the edges at and after it up one; without order it appends. To put another source in an existing slot use replaceInput {edgeId, source}: that edge is removed and the new one takes its slot, the others keep theirs. reorderEdges {nodeId, portId, edgeIds} states the port's complete new order, and may name an edge connected earlier in this patch by the $ref its connect carried. The result's inputOrders lists every such port the patch touched, in its resulting order with each source's name: read it instead of assuming. TO SWITCH A NODE OFF OR ON use setNodeUi {nodeId, ui: {bypassed: true | false}}: it is the switch a preset's on row writes (off is bypassed: a source goes silent, a Layer's branch leaves the plan), and it is one undo step with the rest of the patch. A baseRevision older than the document is reported as a conflict and never rebased. A node label in a patch (addNode.label, setNodeLabel) is stored exactly as written and never prefixed, so write names in full as kind_role (slider_lamp, blur_diffuse); list_node_definitions gives each type's kind. A label without its kind is still stored, with a warning: data.unconformingLabels lists each one beside its conforming form.",
  kind: "mutate",
  inputSchema: applyGraphPatchInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  // The zod-inferred operation union and `GraphPatchOperation` are the same shape; they
  // differ only where TypeScript cannot see a runtime guarantee — a `$temp` ref is a
  // template-literal type that the schema enforces with a regex. The review gate wants
  // the domain type, so the conversion happens once, here.
  preview: (input) => input.operations as unknown as readonly GraphPatchOperation[],
  async run(input, runtime) {
    // Read BEFORE the patch applies: a `setNodeLabel` names a node by the type it has now.
    const unconforming = unconformingLabels(input.operations as unknown as readonly GraphPatchOperation[], runtime);
    const patched = await withInputOrders(input.operations as unknown as readonly GraphPatchOperation[], runtime, () =>
      dispatchPatchCommand("apply_graph_patch", "graph.applyPatch", {
        baseRevision: input.baseRevision,
        operations: input.operations,
        ...(input.label === undefined ? {} : { label: input.label }),
      }, runtime),
    );
    // A refused patch stored nothing, so there is no stored label to warn about.
    if (unconforming.length === 0 || patched.data === null || (patched.status !== "ok" && patched.status !== "validated")) {
      return patched;
    }
    return {
      ...patched,
      data: { ...patched.data, unconformingLabels: unconforming },
      diagnostics: [
        ...patched.diagnostics,
        diagnostic(
          "warning",
          "node.name.kindMissing",
          `${unconforming.length} node label(s) in this patch do not carry their node's kind (kind_role). They were stored exactly as written; data.unconformingLabels lists each with its conforming form.`,
          { suggestion: "Write a label in full as kind_role, or name the node with rename_node or add_node, which add the kind." },
        ),
      ],
    };
  },
};

/**
 * What a tool that NAMES a node returns (T1593b): the patch result, and the name the node
 * holds afterwards.
 *
 * The name is in `data` and nowhere else, because it is document text (§V37). It is the
 * whole reason these tools report it at all: a name is `kind_role`, so the label an agent
 * asked for and the name that was stored can differ (`lamp` → `slider_lamp`), and an
 * `op('lamp')` written from the request rather than from this field reads nothing.
 */
export interface NamedPatchToolData extends PatchToolData {
  /** The stored name; on a dry run the name it would store, when that is known. Null when refused or unnamed. */
  readonly name: string | null;
}

/** Authored here, so it carries no document text: the name itself is `data.name`. */
const KIND_ADDED = diagnostic(
  "info",
  "node.name.kind",
  "The label did not carry the node's kind, so the kind was put in front of it (kind_role). The stored name is data.name.",
  { suggestion: "Read data.name before writing op('…') against this node. exactLabel: true stores a label exactly as written." },
);

/**
 * The label an add stores: the caller's own, with the kind in front unless it is there or
 * `exactLabel` says otherwise.
 *
 * `definition` is what the kind is read from: the registry's own, in the run AND in the
 * review preview, so a held edit shows the reviewer the name it will store (a component
 * instance's kind is its component's name, which only the registry knows). It is
 * `undefined` only for a type that is not installed, and that add is refused anyway.
 */
function labelForAdd(
  input: { label?: string | undefined; exactLabel?: boolean | undefined },
  definition: KindSource | undefined,
): string | undefined {
  if (input.label === undefined) return undefined;
  return input.exactLabel === true || definition === undefined
    ? input.label.trim()
    : conventionalName(input.label, definition).name;
}

export const addNode: AgentTool<AddNodeInput, NamedPatchToolData> = {
  name: "add_node",
  title: "Add node",
  description:
    "Add one node of a registered type. The stable id comes back in createdIds under the ref $node. Prefer placement {relativeTo, direction} over inventing coordinates: name the node you are about to wire this one to and it lands beside that node in reading order, so a chain built this way needs no tidy afterwards. With neither position nor placement the node cascades to a free spot instead of stacking at the origin. Pass position only to pin an exact coordinate. A node's name is kind_role: with no label it is auto-named kind plus a number (blur1); a label without the node's kind gets the kind in front (label lamp on a slider is stored slider_lamp). Either way data.name is the name that was stored, and that is the name op('…') reads. exactLabel: true stores the label exactly as written.",
  kind: "mutate",
  inputSchema: addNodeInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  preview: (input, registry) => [
    operationsForAdd(input, input.position ?? { x: 0, y: 0 }, labelForAdd(input, registry.get(input.type))),
  ],
  async run(input, runtime) {
    // T280: placement resolves against the CURRENT document, so an agent building a
    // chain never computes a coordinate — "right of the blur" is the whole statement.
    let at = input.position;
    if (at === undefined) {
      const graph = await runtime.query<GraphDocument>("graph.get", {});
      // T612: with NEITHER position nor placement, cascade instead of stacking — an
      // agent that adds twenty nodes bare used to leave twenty nodes at (0,0).
      at =
        input.placement !== undefined
          ? placeRelative(
              graph,
              runtime.bus.registry,
              input.placement.relativeTo,
              input.placement.direction ?? "right",
              previewAspectOf(runtime.bus.store.getSettings()),
              presetCatalogueHolderFor(runtime.bus).current?.components,
            )
          : placeFree(graph, runtime.bus.registry, input.type, previewAspectOf(runtime.bus.store.getSettings()), presetCatalogueHolderFor(runtime.bus).current?.components);
    }
    const label = labelForAdd(input, runtime.bus.registry.get(input.type));
    const patched = await dispatchOperations("add_node", runtime, [operationsForAdd(input, at, label)], {
      label: "Add node",
      baseRevision: input.baseRevision,
    });
    const created = patched.data?.createdIds[tempRef("node")];
    // Applied: what the document holds (the auto-name included). Dry run: the label it
    // would store, which is known; an auto-name is not, because nothing was minted.
    const name =
      patched.status === "ok" && created !== undefined
        ? (runtime.bus.store.getGraph().nodes[created]?.label ?? null)
        : patched.status === "validated"
          ? (label ?? null)
          : null;
    const prefixed =
      label !== undefined && label !== input.label?.trim() && (patched.status === "ok" || patched.status === "validated");
    return {
      ...patched,
      data: patched.data === null ? null : { ...patched.data, name },
      diagnostics: prefixed ? [...patched.diagnostics, KIND_ADDED] : patched.diagnostics,
    };
  },
};

function operationsForAdd(
  input: {
    type: string;
    // T314: `StoredParameter`, so an agent can create a node with a parameter already in
    // expression|bind|driven mode — the same envelope the document stores (§V107).
    parameters?: Record<string, StoredParameter> | undefined;
  },
  position: { x: number; y: number },
  label?: string,
): GraphPatchOperation {
  return {
    op: "addNode",
    ref: tempRef("node"),
    type: input.type,
    position,
    ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
    ...(label === undefined ? {} : { label }),
  };
}

/**
 * `rename_node` (T1593b): the SAME `node.rename` command a person's title editor runs.
 *
 * It exists because the convention needs a door that applies it. Until now an agent could
 * rename only by writing a `setNodeLabel` operation into a patch, and a patch stores a
 * label exactly as written (§V324: a patch is replayable, so it must not rewrite what it
 * carries). That is the right rule for a patch and the wrong place for "keep the kind":
 * so the rule lives in the command (§V78), and this tool is the adapter onto it, with no
 * naming logic of its own (§V39).
 */
export const renameNode: AgentTool<RenameNodeInput, NamedPatchToolData> = {
  name: "rename_node",
  title: "Rename node",
  description:
    "Rename a node, or clear its name with label null. Every stored reference to the old name (expressions, name lists, preset targets, cue lists, panel boards) is rewritten in the same step. A node's name is kind_role: a label without the node's kind gets the kind in front (label lamp on a slider is stored slider_lamp), and data.name is the name that was stored — use that in op('…'). exact: true stores the label exactly as written. A name already in use is refused, and the refusal names a free one.",
  kind: "mutate",
  inputSchema: renameNodeInput,
  requires: { commands: ["node.rename"] },
  capabilities: [],
  mutates: true,
  async run(input, runtime) {
    const patched = await dispatchPatchCommand(
      "rename_node",
      "node.rename",
      { nodeId: input.nodeId, label: input.label, ...(input.exact === true ? { exact: true } : {}) },
      runtime,
    );
    const name = patched.status === "ok" ? (runtime.bus.store.getGraph().nodes[input.nodeId]?.label ?? null) : null;
    return { ...patched, data: patched.data === null ? null : { ...patched.data, name } };
  },
};

/**
 * `layout_graph` (T279, B84, §V78, §V191): the deterministic tidy — the SAME bus command
 * the canvas menu's "Layout" row and the `L`/`l` keys run. One `moveNodes` operation, one
 * undo group.
 *
 * It dispatches `graph.layout`/`graph.layoutAll` rather than calling `layoutGraph`, and
 * that is the whole point of B84. This tool used to call the layout function directly
 * while no command existed at all, so the algorithm shipped to agents and not to users —
 * and the day the button arrived there would have been two call sites to keep in step.
 * §V191 says one implementation reached by BOTH; "both" is only structural if the agent
 * goes through the same door a keypress does.
 *
 * An empty graph, an empty selection and an already-tidy graph come back as the command's
 * own named refusals (§V288) instead of a fabricated `applied` with zero operations, which
 * is what this tool used to answer for the empty case.
 *
 * ## T971 — the DESCRIPTION says WHEN, because that is the only thing an agent reads
 *
 * The tool existed and nothing reached for it. A model never reads this comment, never
 * reads §V389's gate, and never sees the failure until a gate rejects a graph it already
 * built — the only text in its context is the description string below. So the string
 * carries the trigger ("after a batch of adds and wires"), the subset form (`nodeIds`,
 * which tidies just those nodes into the positions a whole-graph tidy would give them),
 * and the one prohibition that matters: NOT after every mutation, because that fights
 * explicit control and would move nodes a human placed by hand.
 */
export const layoutGraphTool: AgentTool<LayoutGraphInput, PatchToolData> = {
  name: "layout_graph",
  title: "Layout graph",
  description:
    "Auto-arrange nodes in reading order: data flows left to right, ranks by depth from the sources, deterministic. Call it once after a batch of adds and wires — that is when a graph drifts into overlaps, and it is the same tidy the canvas Layout row and the L key run. Restrict with nodeIds to move only those nodes, into the positions a whole-graph tidy would give them; omit nodeIds for the whole document. Do not call it after every single edit: it moves nodes a user placed by hand. One undo step.",
  kind: "mutate",
  inputSchema: layoutGraphInput,
  requires: { commands: ["graph.layoutAll"] },
  capabilities: [],
  mutates: true,
  async run(input, runtime) {
    return input.nodeIds === undefined
      ? dispatchPatchCommand("layout_graph", "graph.layoutAll", {}, runtime)
      : dispatchPatchCommand("layout_graph", "graph.layout", { nodeIds: input.nodeIds }, runtime);
  },
};

export const removeNodes: AgentTool<RemoveNodesInput, PatchToolData> = {
  name: "remove_nodes",
  title: "Remove nodes",
  description: "Delete nodes and every edge incident to them. Undoable as one group.",
  kind: "mutate",
  inputSchema: removeNodesInput,
  requires: { commands: ["graph.removeNodes"] },
  capabilities: [],
  mutates: true,
  preview: (input) => [{ op: "removeNodes", nodeIds: [...input.nodeIds] }],
  run: (input, runtime) =>
    dispatchPatchCommand("remove_nodes", "graph.removeNodes", { nodeIds: input.nodeIds }, runtime),
};

export const connectPorts: AgentTool<ConnectPortsInput, PatchToolData> = {
  name: "connect_ports",
  title: "Connect ports",
  description:
    "Connect an output port to an input port. Port types must match exactly; a conversion is a node, never an implicit cast. A value wire carries the source's whole bag; pick channels with a Select node (valueSelect). On an input that takes several wires the new edge is APPENDED as the last input, and the result's inputOrders lists that port's edges in their resulting order; to place or replace an input use apply_graph_patch (connect {order}, replaceInput, reorderEdges).",
  kind: "mutate",
  inputSchema: connectPortsInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  preview: (input) => [{ op: "connect", source: input.source, target: input.target }],
  run: (input, runtime) => {
    const operations: GraphPatchOperation[] = [{ op: "connect", ref: tempRef("edge"), source: input.source, target: input.target }];
    return withInputOrders(operations, runtime, () =>
      dispatchOperations("connect_ports", runtime, operations, { label: "Connect", baseRevision: input.baseRevision }),
    );
  },
};

export const disconnectPorts: AgentTool<DisconnectPortsInput, PatchToolData> = {
  name: "disconnect_ports",
  title: "Disconnect ports",
  description: "Remove edges by id. Read the ids from get_graph. On an input that takes several wires the remaining edges close up; the result's inputOrders lists their resulting order.",
  kind: "mutate",
  inputSchema: disconnectPortsInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  preview: (input) => [{ op: "disconnect", edgeIds: [...input.edgeIds] }],
  run: (input, runtime) => {
    const operations: GraphPatchOperation[] = [{ op: "disconnect", edgeIds: [...input.edgeIds] }];
    return withInputOrders(operations, runtime, () =>
      dispatchOperations("disconnect_ports", runtime, operations, { label: "Disconnect", baseRevision: input.baseRevision }),
    );
  },
};

export const setParameters: AgentTool<SetParametersInput, PatchToolData> = {
  name: "set_parameters",
  title: "Set parameters",
  description: "Set one or more parameters on a node. Values are validated against the node's schema.",
  kind: "mutate",
  inputSchema: setParametersInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  preview: (input) => [{ op: "setParameters", nodeId: input.nodeId, parameters: input.parameters }],
  run: (input, runtime) =>
    dispatchOperations(
      "set_parameters",
      runtime,
      [{ op: "setParameters", nodeId: input.nodeId, parameters: input.parameters }],
      { label: "Set parameters", baseRevision: input.baseRevision },
    ),
};

/**
 * T542 — the asset hole. An agent could add `audioFileIn`, wire it, drive every
 * parameter through the full mode envelope — and never hand it a FILE, which made
 * "audio can't be connected from my side" literal. This tool closes it: bytes in,
 * a session object URL out, bound exactly the way the file picker binds one (the
 * name rides the URL fragment, so the inspector shows which file was attached, and
 * the patch is audited under the agent's own actor — §V338 twice over).
 *
 * NO EXPORT GRANT REQUIRED, on purpose (§V38's asymmetry, stated so nobody assumes
 * otherwise): --grant-export gates pixels LEAVING the process; putting a file INTO
 * the page is a write the bus's ordinary grant model already governs.
 */
export const attachAsset: AgentTool<AttachAssetInput, PatchToolData> = {
  name: "attach_asset",
  title: "Attach asset",
  description:
    "Bind a media file (as base64 bytes) to a node's asset parameter — the agent-side twin of the file picker. Session-scoped, like a picked file. Needs no export grant: this writes INTO the page.",
  kind: "mutate",
  inputSchema: attachAssetInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  run: (input, runtime) => {
    const graph = runtime.bus.store.getGraph();
    const node = graph.nodes[input.nodeId];
    if (node === undefined) {
      return Promise.resolve(
        failed<PatchToolData>("attach_asset", "node.unknown", `No node with id "${input.nodeId}".`),
      );
    }
    const definition = runtime.bus.registry.get(node.type);
    // T903: the funnel, because this reads the schema of a PLACED node — an agent attaching
    // an asset must see the same parameters the inspector shows for it.
    const assetParameters = Object.entries(effectiveParameterSchema(definition, node.parameters)).filter(
      (entry) => entry[1].type === "asset",
    );
    const chosen =
      input.parameter !== undefined
        ? assetParameters.find(([key]) => key === input.parameter)
        : assetParameters.length === 1
          ? assetParameters[0]
          : undefined;
    if (chosen === undefined) {
      const names = assetParameters.map(([key]) => key);
      return Promise.resolve(
        failed<PatchToolData>(
          "attach_asset",
          "asset.parameterUnresolved",
          names.length === 0
            ? `Node "${input.nodeId}" (${node.type}) has no asset parameter.`
            : `Node "${input.nodeId}" has ${names.length} asset parameters (${names.join(", ")}); name one with "parameter".`,
        ),
      );
    }
    let url: string;
    try {
      const bytes = Uint8Array.from(atob(input.dataBase64), (char) => char.charCodeAt(0));
      const blob = new Blob([bytes], { type: input.mimeType });
      // The same shape the picker writes: object URL + the human name in the fragment,
      // which is what the inspector row displays (§V338 — the page SHOWS what arrived).
      url = `${URL.createObjectURL(blob)}#${encodeURIComponent(input.name)}`;
    } catch {
      return Promise.resolve(
        failed<PatchToolData>("attach_asset", "asset.badData", "dataBase64 is not valid base64."),
      );
    }
    return dispatchOperations(
      "attach_asset",
      runtime,
      [{ op: "setParameters", nodeId: input.nodeId, parameters: { [chosen[0]]: url } }],
      { label: `Attach ${input.name}`, baseRevision: input.baseRevision },
    );
  },
};

/** What `set_shader_source` returns (T1860b): the patch result, the stored text's identity, and whether it compiles. */
export interface ShaderSourceToolData extends PatchToolData {
  /** The code parameter that was written. */
  readonly parameter: string;
  /** The stored text's length and short hash, never the text. Null when nothing was stored. */
  readonly source: TextIdentity | null;
  /**
   * Whether THIS node's shaders compile at the new revision, asked of the device's compiler
   * after the edit applied (T1859b). Null when the edit did not apply, or on a surface with
   * no device to ask.
   */
  readonly compile: ShaderCheckData | null;
}

/**
 * `set_shader_source` (T1860b): the whole text, or exact replacements in the text the
 * node holds.
 *
 * The replacements are resolved HERE against the document this call reads, by the domain's
 * one rule (`applyTextEdits`), and the patch is pinned to that document's revision: a text
 * that moved in between is a conflict, never an edit applied to a different text (§V33).
 * What is dispatched is the same one `setShaderSource` operation the whole-text form sends,
 * so there is one mutation route, one undo step and one audit entry either way.
 *
 * THE RESULT NEVER CARRIES THE TEXT. It carries its length and hash, and the answer an
 * agent would otherwise go and read `get_diagnostics` for: whether this node compiles now.
 * That verdict is a fresh compile of the document at the new revision (the `shaders` port),
 * so an error that was just fixed is not in it, whatever the Problems list still retains.
 */
export const setShaderSource: AgentTool<SetShaderSourceInput, ShaderSourceToolData> = {
  name: "set_shader_source",
  title: "Set shader source",
  description:
    "Change the WGSL of a shader-authorable node. Give EITHER source (the whole text) OR edits: [{old, new}], exact replacements applied in order to the text the node holds, all or nothing. Each old must occur exactly once in the text when its edit is reached; one that is missing or occurs more than once refuses the whole call and names the edit by index, so include enough surrounding text to make old unique. parameter names another code parameter (a point kernel's kernel, group or spawn); omitted, it is source. The result never returns the text: data.source is its length and hash, and data.compile says whether THIS node's shaders compile at the new revision (ok, or errors with the parameter, line and column in your text), so there is no need to read get_diagnostics after an edit. compile.checked false means no compiler was asked, and reason says why (notInPlan: the node reaches no output).",
  kind: "mutate",
  inputSchema: setShaderSourceInput,
  requires: { commands: ["graph.applyPatch"] },
  capabilities: [],
  mutates: true,
  // The review row shows a node and a size, never text (`describe-operation.ts`). For
  // `edits` the size is the replacement text's: the resulting text needs the document.
  preview: (input) => [
    {
      op: "setShaderSource",
      nodeId: input.nodeId,
      source: input.source ?? (input.edits ?? []).map((edit) => edit.new).join(""),
    },
  ],
  async run(input, runtime) {
    const refuse = (code: string, message: string, suggestion?: string) =>
      failed<ShaderSourceToolData>("set_shader_source", code, message, {
        revision: runtime.bus.store.getGraph().revision,
        ...(suggestion === undefined ? {} : { suggestion }),
      });
    if ((input.source === undefined) === (input.edits === undefined)) {
      return refuse("shader.input", "Give exactly one of source (the whole text) or edits (replacements).");
    }
    const graph = runtime.bus.store.getGraph();
    const parameter = input.parameter ?? SHADER_SOURCE_PARAMETER;
    let text = input.source;
    if (input.edits !== undefined) {
      const node = graph.nodes[input.nodeId];
      if (node === undefined) return refuse("node.unknown", `No node with id "${input.nodeId}".`);
      const held = node.parameters[parameter];
      if (typeof held !== "string") {
        return refuse(
          "shader.noText",
          `Node "${input.nodeId}" holds no text in "${parameter}" to edit.`,
          "Send the whole text as source, or name the code parameter with parameter.",
        );
      }
      const edited = applyTextEdits(held, input.edits);
      if (!edited.ok) {
        return refuse(
          edited.reason === "ambiguous" ? "shader.edit.ambiguous" : "shader.edit.missing",
          edited.reason === "ambiguous"
            ? `edits[${edited.edit}]: its old text occurs ${edited.occurrences} times in "${parameter}". Nothing was changed.`
            : `edits[${edited.edit}]: its old text does not occur in "${parameter}"${edited.edit > 0 ? ` after edits 0..${edited.edit - 1} were applied` : ""}. Nothing was changed.`,
          edited.reason === "ambiguous"
            ? "Add surrounding text to old until it names one place."
            : "Read the place with get_shader_source {nodeId, grep} and copy old exactly, whitespace included.",
        );
      }
      text = edited.text;
    }
    const stored = text as string;
    const patched = await dispatchOperations(
      "set_shader_source",
      runtime,
      [
        parameter === SHADER_SOURCE_PARAMETER
          ? { op: "setShaderSource", nodeId: input.nodeId, source: stored }
          : { op: "setParameters", nodeId: input.nodeId, parameters: { [parameter]: stored } },
      ],
      // Edits were resolved against `graph`: pin the patch to it unless the caller pinned one.
      { label: "Set shader source", baseRevision: input.baseRevision ?? (input.edits === undefined ? undefined : graph.revision) },
    );
    if (patched.data === null) return { ...patched, data: null };
    const applied = patched.status === "ok";
    const landed = applied || patched.status === "validated";
    return {
      ...patched,
      data: {
        ...patched.data,
        parameter,
        source: landed ? textIdentity(stored) : null,
        compile: applied && runtime.ports.shaders !== undefined ? await runtime.ports.shaders.check(input.nodeId) : null,
      },
    };
  },
};

/**
 * §V59: an output is `{nodeId, portId}`, defaulting to port "out". The tool is shaped
 * that way even though it cannot run, so that whoever adds `graph.setOutput` inherits the
 * port-scoped contract instead of re-deriving `outputId === nodeId`.
 */
export const setOutput: AgentTool<SetOutputInput, never> = {
  name: "set_output",
  title: "Set output",
  description:
    "Designate a port-scoped output as the project's active output. Requires a graph.setOutput command, which is not registered.",
  kind: "mutate",
  inputSchema: setOutputInput,
  requires: { commands: ["graph.setOutput"] },
  capabilities: [],
  mutates: true,
  run: () => result<never>("set_output", "unavailable", null),
};

export interface ResetFeedbackData {
  readonly cleared: number;
}

/** TD's reset-with-a-pulse (§V126), live since T215 gave the backend per-pair resets. */
export const resetFeedback: AgentTool<ResetFeedbackInput, ResetFeedbackData> = {
  name: "reset_feedback",
  title: "Reset feedback",
  description:
    "Clear the history held by temporal (feedback) nodes: the named nodes' pairs, or every pair when unscoped.",
  kind: "mutate",
  inputSchema: resetFeedbackInput,
  requires: { commands: ["runtime.resetFeedback"] },
  capabilities: [],
  mutates: true,
  async run(input, runtime) {
    const dispatched = await runtime.execute<ResetFeedbackData>(
      "runtime.resetFeedback",
      input.nodeIds === undefined ? {} : { nodeIds: input.nodeIds },
    );
    return result<ResetFeedbackData>(
      "reset_feedback",
      dispatched.status === "applied" ? "ok" : "error",
      dispatched.output ?? null,
      { diagnostics: [...dispatched.diagnostics], revision: dispatched.revision },
    );
  },
};

export interface HistoryToolData {
  readonly undoGroupId: string | null;
  readonly label: string | null;
  readonly revision: Revision;
}

function historyTool(
  name: "undo" | "redo",
  command: "graph.undo" | "graph.redo",
  title: string,
  description: string,
): AgentTool<HistoryInput, HistoryToolData> {
  return {
    name,
    title,
    description,
    kind: "mutate",
    inputSchema: historyInput,
    requires: { commands: [command] },
    capabilities: [],
    mutates: true,
    async run(_input, runtime) {
      const dispatched = await runtime.execute<Partial<HistoryToolData> | undefined>(command, {});
      const data: HistoryToolData = {
        undoGroupId: dispatched.output?.undoGroupId ?? null,
        label: dispatched.output?.label ?? null,
        revision: dispatched.revision,
      };
      const status: ToolStatus =
        dispatched.status === "applied" ? (runtime.dryRun ? "validated" : "ok") : dispatched.status;
      return result(name, status, data, {
        diagnostics: dispatched.diagnostics,
        revision: dispatched.revision,
        ...(dispatched.undoGroupId === undefined ? {} : { undoGroupId: dispatched.undoGroupId }),
      });
    },
  };
}

/**
 * §V41: undo is ACTOR-LOCAL. This undoes the agent's own most recent group and can never
 * erase a human's work — which is also why an agent that wants its whole session reverted
 * calls this repeatedly rather than asking for a global rollback.
 */
export const undo = historyTool(
  "undo",
  "graph.undo",
  "Undo",
  "Undo this actor's most recent edit group. Never touches another actor's work.",
);

export const redo = historyTool(
  "redo",
  "graph.redo",
  "Redo",
  "Redo this actor's most recently undone group.",
);

export const mutationTools: readonly AgentTool[] = [
  applyGraphPatch,
  addNode,
  renameNode,
  layoutGraphTool,
  removeNodes,
  connectPorts,
  disconnectPorts,
  attachAsset,
  setParameters,
  setShaderSource,
  setOutput,
  resetFeedback,
  undo,
  redo,
] as readonly AgentTool[];
