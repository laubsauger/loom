import { z } from "zod";

import {
  graphPatchOperationSchema as domainGraphPatchOperationSchema,
  graphPatchSchema,
  storedParameterSchema,
} from "@domain/types/schemas.ts";
import { channelExpression } from "@domain/parameters/slots.ts";
import { componentExportInputSchema, componentImportInputSchema } from "@domain/components/component-file.ts";
import { presetRecallInputSchema, presetStoreInputSchema } from "@domain/presets/commands.ts";
import { presetDeleteInputSchema } from "@domain/presets/delete-command.ts";
import {
  presetCopyInputSchema,
  presetRenameInputSchema,
  presetReorderInputSchema,
  presetSetTargetsInputSchema,
  presetUpdateInputSchema,
} from "@domain/presets/edit-commands.ts";
import { cueNamedInputSchema, cueStepInputSchema } from "@domain/presets/cue-commands.ts";
import { setSettingsInputSchema } from "@domain/commands/settings-commands.ts";

/**
 * Tool input schemas — the "schema" half of "transport plus schema" (§V39, §V66).
 *
 * Everything an agent sends is untrusted input at a process boundary, so it is validated
 * structurally BEFORE it reaches the bus: a malformed patch comes back as a diagnostic,
 * never as a raw throw or an unhandled rejection (§V66).
 *
 * The patch-operation SHAPE is no longer this boundary's own. It used to be — with a
 * comment saying it "mirrors `@domain/types/patch.ts` exactly and must be updated with
 * it" — and it did not: six operations from four separate tasks landed in the domain
 * union and never arrived here, so `setNodeSize`, `reorderEdges` and the whole group and
 * viewport family existed in the document and were unreachable for an agent. A mirror
 * maintained by remembering is a mirror that drifts, and nothing failed when it did.
 * `graphPatchOperationSchema` in `src/domain/types/schemas.ts` is now the one shape, and
 * `patch-ops.test.ts` proves it covers the TypeScript union exactly.
 *
 * What stays here is POLICY, which is a different thing from shape and is the reason
 * this file still has an opinion at all — see the refinement below.
 *
 * Every object is `.strict()`. An unknown key is a caller mistake worth reporting — and
 * it is also how a fabricated `capabilities` field gets refused instead of ignored
 * (§V38).
 */

const finite = z.number().finite();

/** §V66: a non-finite position serializes to `null` and makes the document unloadable. */
const position = z.object({ x: finite, y: finite }).strict();

const nodeRef = z.string().min(1);
const portId = z.string().min(1);

const portRef = z.object({ nodeId: nodeRef, portId }).strict();

/**
 * What a parameter may be SET to, through the single-edit tools (T314, §V107, §V215).
 *
 * `StoredParameter`, not `ParameterValue`: a parameter is a mode envelope as well as a
 * value, and it has been since T202. This took a bare value until now, so an agent could
 * write a NUMBER and could not write the EXPRESSION that produces one — through the tool
 * named for setting parameters, while `apply_graph_patch` (which shares the document's
 * own operation schema) accepted both. A mode V107 promises every parameter has was
 * reachable by one agent route and not the other, which is a difference nobody chose.
 *
 * T1207 — AND THE MODES ARE NAMED HERE, because five bare enum values were all an agent
 * ever got. One picked `bind` for a cross-node reference (it is the one name that sounds
 * like "connect to a source" and it means the opposite), and nothing in this surface
 * could have told it otherwise. What each mode REACHES is the whole distinction, so that
 * is what the sentence carries — one clause each, paid on every `tools/list`.
 */
export const PARAMETER_MODES =
  "A parameter is either a bare value or a mode envelope {mode, bindings}. " +
  "What each mode can reach: `static` a literal; " +
  "`expression` any node, in Loom's own grammar (`op('constant1').par.value` for a parameter, " +
  "`op('lfo1').chan.value` for a published channel) plus `time`, `abstime`, the project tempo (`bpm`, `beat`, `beatphase`, `beatpulse`, `bar`, `barphase`), maths; " +
  "`bind` a parameter ALREADY IN SCOPE — a sibling on this same node (`radius`, `color.r`) " +
  "or `parent.<key>` inside a component — and NOTHING on another node; " +
  "`map` a per-point attribute on a points input; " +
  "`driven` is RETIRED and refused here — a channel read is an expression, `op('lfo1').chan.value`.";

/** Default authoring scope, shared by MCP initialization and every transport's catalogue. */
export const NETWORK_AUTHORING =
  "For a visual, scene, effect, composition or project request, author a Loom network through " +
  "the published tools and deliver a saved `.loom.json` file with its components and required assets. " +
  "Use existing nodes, expressions and components; custom WGSL and point kernels belong inside " +
  "the network. Do not create project-specific TypeScript builders, render scripts, custom node " +
  "registrations or engine changes unless the user explicitly requests Loom development. " +
  "If a tool or capability is missing, report the blocker and ask before changing Loom's implementation. " +
  "Validate, compile, inspect diagnostics, preview when available, save and reopen the network. " +
  "Anything that can be OFF (a scene, a look, a layer of the picture) is a `layer` node or a node its bank " +
  "switches (`node.@on` in the preset), never an amount at 0: an opacity or gain of 0 still renders its whole " +
  "branch, and a `switch` renders every input unless its index is a fixed number with crossfade off; " +
  "`compile_project` reports `passCount`, so compare it per mode. " +
  "An input that takes several wires has an ORDER: `get_node` lists its edges in input order, each with its " +
  "0-based `order`; swap one input with the `replaceInput` patch operation and read `inputOrders` in the " +
  "result of a patch that rewires. " +
  "`set_project_settings` sets the output size and frame rate; `serialize_project` returns the " +
  "`.loom.json` text for you to write to the destination, and `open_project` loads a file's text back. " +
  "A code diff (`.patch`) is a separate artefact from a Loom network (`.loom.json`).";

/**
 * T1593b — HOW A NODE IS NAMED, in the one place an agent reads it.
 *
 * A model over stdio has the `instructions` and the tool descriptions and nothing else, so
 * the naming convention lives here as a sentence and is imported by both, the way
 * `PARAMETER_MODES` is: one string, so the tool that prefixes a label and the instructions
 * that explain why cannot drift apart.
 *
 * What it has to carry is what an agent gets WRONG without it: it writes `op('lamp')`
 * against a node it asked to be called `lamp`, and the node is `slider_lamp`. So the
 * sentence says which doors add the kind, that they report the name they stored, and that
 * a label inside a patch is stored exactly as written.
 */
export const NODE_NAMES =
  "A node's name is `kind_role`: its kind word, an underscore, then what the node is for " +
  "(`slider_lamp`, `blur_diffuse`, `lfo_pathx`), and `op('slider_lamp')` reads it by that name. " +
  "The kind is per node type and `list_node_definitions` gives it (`pointKernel` is `kernel`). " +
  "An instance of a component is named for the component: one of Bloom is `bloom1`, then `bloom_glow`; " +
  "`get_node` gives its kind. A new node with no label is auto-named kind plus a number " +
  "(`blur1`), which already conforms. `add_node` with a `label`, and `rename_node`, put the kind " +
  "in front of a label that lacks it and report the name they stored: read it from the result " +
  "before writing an `op('…')` against it. A `label` inside `apply_graph_patch` is stored exactly " +
  "as written, so write it in full there; one without its kind is still stored, with a warning and " +
  "its conforming form in `data.unconformingLabels`. A component's In and Out are the exception: " +
  "their name is the socket's label and takes no kind.";

/**
 * T1208 — `driven` IS REFUSED AT THIS BOUNDARY, and the owner's question is why it needed
 * to be: *"we should have absolutely and totally removed that. How can the agent still do
 * that?"*
 *
 * §T897 retired the mode and put three guards on it — it is off the mode buttons
 * (`AUTHORABLE_PARAMETER_MODES`), `parameter.setMode` refuses switching into it, and a
 * loaded document is upgraded (`upgradeDrivenSlot`, one mapping, parse forever emit never).
 * Every one of those sits on a route that changes ONE mode. A patch writes the WHOLE SLOT
 * in a single operation and asks none of them, so the surface that publishes the mode enum
 * was also the one surface that would still take it.
 *
 * ⚠ WHY HERE AND NOT IN THE DOMAIN VALIDATOR, WHICH WOULD COVER EVERY ENTRANCE. Measured
 * before choosing: `driven` slots are still authored through `graph.applyPatch` by ~10 test
 * files across four tracks, because the RESOLVER still reads the mode (`resolve.ts` case
 * "driven"), as do liveness, parameter-dependencies, names and the reference lines.
 * Refusing the write while nine other files still speak the mode is half a removal, and it
 * breaks its own suite. The total removal the owner asked for is a real piece of work with
 * a versioned-load decision in it; this closes the AGENT hole he actually reported, and the
 * residual is named rather than implied.
 *
 * The refusal carries the replacement, built from the caller's own channel through the same
 * mapping the load-time upgrade uses (T1207: a refusal with no next move is a dead end).
 */
function drivenRefusal(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const slot = value as { mode?: unknown; bindings?: Record<string, unknown> };
  if (slot.mode !== "driven") return null;
  const binding = slot.bindings?.["driven"] as { channel?: unknown } | undefined;
  const channel = typeof binding?.channel === "string" ? binding.channel : null;
  const replacement = channel === null ? "op('name').chan.value" : channelExpression(channel);
  return `The "driven" mode is retired (§T897). Use expression mode with source ${replacement}.`;
}

function refuseDrivenSlots(
  values: Record<string, unknown>,
  context: z.RefinementCtx,
  path: readonly (string | number)[] = [],
): void {
  for (const key of Object.keys(values).sort()) {
    const message = drivenRefusal(values[key]);
    if (message !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, message, path: [...path, key] });
    }
  }
}

// `.describe` INSIDE the refinement: `zodToJsonSchema` unwraps a `ZodEffects` to its inner
// schema without carrying the wrapper's description, so a description on the outside would
// publish as nothing at all — the exact silence T1207 is about.
const parameters = z
  .record(storedParameterSchema)
  .describe(PARAMETER_MODES)
  .superRefine((values, context) => {
    refuseDrivenSlots(values, context);
  });

/**
 * The domain's operation shape, plus the one rule that is specific to an AGENT.
 *
 * §V35: a `$temp` ref is minted by `applyGraphPatch` and handed back in `createdIds`. A
 * bare ref means "create this exact id", which the domain permits — a migration or a
 * fixture legitimately restores known ids. An agent must not: choosing its own ids lets
 * it collide with, or impersonate, entities it did not create. The domain schema is the
 * shape; this refinement is the boundary's policy, stated once and testable, rather than
 * a divergence hidden inside a second copy of seventeen operations.
 */
export const graphPatchOperationSchema = domainGraphPatchOperationSchema
  .refine(
    (operation) =>
      (operation.op !== "addNode" && operation.op !== "addGroup" && operation.op !== "addTie") || operation.ref.startsWith("$"),
    { message: "A patch-local ref must start with `$`.", path: ["ref"] },
  )
  // T1208: the same refusal on the OTHER agent route. `apply_graph_patch` carries the
  // document's own operation schema, so a rule stated only on the convenience tools' record
  // above would be a rule with a door beside it — which is how `driven` survived §T897.
  .superRefine((operation, context) => {
    const carrying = operation as { parameters?: Record<string, unknown> };
    if (carrying.parameters === undefined) return;
    refuseDrivenSlots(carrying.parameters, context, ["parameters"]);
  });

/**
 * `baseRevision` is REQUIRED here, unlike on the single-edit convenience tools.
 *
 * A patch is work built against a snapshot the agent read; filling in "whatever the
 * revision is now" on its behalf is precisely the silent rebase §V33 forbids. The
 * convenience tools (`add_node`, `connect_ports`, …) describe a single edit that was not
 * built against a snapshot at all, so there they may default — a human clicking "add
 * node" does not carry a base revision either.
 */
export const applyGraphPatchInput = graphPatchSchema
  // §T1556b: the command's own schema (`graph.applyPatch` parses it on the bus), with this
  // boundary's policy on each operation and an empty patch refused. The cap is the command's
  // (`graphPatchSchema`), which the bus applies to this input anyway.
  .extend({
    operations: z.array(graphPatchOperationSchema).min(1).max(10_000),
    /** §V36: validate and report, mutate nothing. */
    dryRun: z.boolean().optional(),
  })
  .strict();

const baseRevision = z.number().int().nonnegative().optional();
const dryRun = z.boolean().optional();

export const emptyInput = z.object({}).strict();

/** T1882b: how many of the costliest nodes `get_runtime_metrics` lists. */
export const RUNTIME_METRICS_DEFAULT_NODES = 8;
export const getRuntimeMetricsInput = z
  .object({
    nodes: z
      .number()
      .int()
      .min(0)
      .max(500)
      .optional()
      .describe(
        `How many nodes to list, costliest by GPU time first. Default ${String(RUNTIME_METRICS_DEFAULT_NODES)}; 0 for none; a large number for every node that owns a pass.`,
      ),
  })
  .strict();

/**
 * T1867b: what a read of parameters returns. By default a LONG value (a shader's WGSL, a
 * preset bank's JSON, a Panel board) is withheld and named by its length and hash.
 * `include: ["source"]` returns WGSL code parameters whole; `parameters: [keys]` returns
 * exactly the named parameters, whole, and nothing else.
 */
const parameterRead = {
  include: z.array(z.enum(["source"])).optional(),
  parameters: z.array(z.string().min(1)).optional(),
};

export const getGraphInput = z
  .object({
    /** Compact by default (doc §30.4): parameters only when asked for. */
    includeParameters: z.boolean().optional(),
    nodeIds: z.array(z.string().min(1)).optional(),
    ...parameterRead,
  })
  .strict();

export const getNodeInput = z
  .object({ nodeId: z.string().min(1), includeParameters: z.boolean().optional(), ...parameterRead })
  .strict();

/** T1867b: `include: ["outputs"]` lists every texture output; without it only their count. */
export const getProjectSummaryInput = z.object({ include: z.array(z.enum(["outputs"])).optional() }).strict();

/** T1867b: what drives what. Omitted `nodeIds`: every node that has a parameter not in static mode. */
export const getBindingsInput = z.object({ nodeIds: z.array(z.string().min(1)).optional() }).strict();

/** T1299: a node by id or by name — the name is what `op()` and the canvas show. */
export const getChannelsInput = z.object({ node: z.string().min(1) }).strict();

export const listNodeDefinitionsInput = z.object({ category: z.string().optional() }).strict();

export const getNodeDefinitionInput = z.object({ type: z.string().min(1) }).strict();

/**
 * T1211 — the shipped corpus. `tag` is §T1162's DERIVED vocabulary, not a free-text search:
 * the listing publishes every tag with its meaning, so the filter is enumerable rather than
 * guessed. Left open as a string rather than pinned to a `z.enum` here because the tag set is
 * derived from the node registry one module away, and a second copy of it in this file is the
 * "two lists that agree until someone edits one" §T1162 exists to refuse.
 */
export const listExamplesInput = z
  .object({
    tag: z.string().min(1).optional(),
    /** §V93: an example is OPENED, a component is INSTANTIATED. Different verbs. */
    kind: z.enum(["example", "component"]).optional(),
  })
  .strict();

export const getExampleInput = z
  .object({
    /** A `fileName` from `list_examples`, e.g. `E13-Prism.loom.json`. */
    fileName: z.string().min(1),
    includeParameters: z.boolean().optional(),
  })
  .strict();

export const getDiagnosticsInput = z
  .object({ severity: z.enum(["info", "warning", "error"]).optional(), limit: z.number().int().positive().max(500).optional() })
  .strict();

export const describeOutputInput = z
  .object({
    nodeId: z.string().min(1),
    portId: z.string().min(1).optional(),
  })
  .strict();

/** T1869b: most samples one `measure_output` call takes. The export module holds the same bound. */
export const MEASURE_OUTPUT_MAX_FRAMES = 120;

export const measureOutputInput = z
  .object({
    nodeId: z.string().min(1),
    /** §V59: output identity is port-scoped. A single-output node defaults to "out". */
    portId: z.string().min(1).optional(),
    frames: z.number().int().min(1).max(MEASURE_OUTPUT_MAX_FRAMES),
    every: z.number().int().min(1).max(600).optional(),
    region: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        w: z.number().gt(0).max(1),
        h: z.number().gt(0).max(1),
      })
      .strict()
      .optional(),
    level: z.number().optional(),
  })
  .strict();

/** T1871b: the transport's frame to jump to, and how many frames to render from where it stands. */
export const seekInput = z
  .object({
    frame: z.number().int().min(0).optional(),
    /** §T1871b part e: seconds on the timeline; the nearest frame at the project's rate. */
    time: z.number().min(0).optional(),
  })
  .strict()
  .refine((input) => (input.frame === undefined) !== (input.time === undefined), {
    message: "Give exactly one of frame or time.",
  });
export const stepInput = z.object({ frames: z.number().int().min(1).max(600).optional() }).strict();
/** T1871b (§T1857b part 5): the node whose picture the viewer is pointed at. */
export const showInViewerInput = z.object({ nodeId: z.string().min(1) }).strict();
/** §T1871b part d: one viewer, by the key `get_viewers` lists, and the output to show in it. */
export const setViewerOutputInput = z
  .object({ viewer: z.string().min(1), nodeId: z.string().min(1), portId: z.string().min(1).optional() })
  .strict();
/**
 * §T1871b part d: the panes an agent may bring to the front. Not `terminal`: showing that
 * tab starts a shell as the person at the keyboard, which is theirs to open.
 */
export const SHOW_PANE_ROLES = [
  "graph",
  "viewer",
  "inspector",
  "controls",
  "timeline",
  "problems",
  "performance",
  "shader",
  "library",
  "components",
  "examples",
  "agent",
] as const;
export const showPaneInput = z.object({ role: z.enum(SHOW_PANE_ROLES) }).strict();
/** T1919b: `on` is required: an agent cannot see the button, so it says which state it wants. */
export const setPerformModeInput = z.object({ on: z.boolean() }).strict();

/** T1871b: most frames one contact sheet holds, and most outputs one sheet lays side by side. */
export const PREVIEW_MAX_FRAMES = 12;
export const PREVIEW_MAX_NODES = 8;

const unitRegion = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().gt(0).max(1),
    h: z.number().gt(0).max(1),
  })
  .strict();

export const renderPreviewInput = z
  .object({
    nodeId: z.string().min(1),
    /** §V59: output identity is port-scoped. A single-output node defaults to "out". */
    portId: z.string().min(1).optional(),
    /** T1871b: thumb (at most 128 px, the default), view (512) or full (the output's own size, at most 2048). */
    quality: z.enum(["thumb", "view", "full"]).optional(),
    /** Longest edge of one picture, over the quality's own. */
    maxSize: z.number().int().min(16).max(2048).optional(),
    /** A rectangle in 0..1 of the output, from the top-left, cropped before scaling. */
    region: unitRegion.optional(),
    /** A contact sheet of this many successive rendered frames. */
    frames: z.number().int().min(1).max(PREVIEW_MAX_FRAMES).optional(),
    every: z.number().int().min(1).max(600).optional(),
    /** Further node ids, laid beside nodeId at the same frame. */
    nodes: z.array(z.string().min(1)).min(1).max(PREVIEW_MAX_NODES - 1).optional(),
    /** The absolute difference of two pictures (frames: 2, or one entry in nodes), amplified. */
    difference: z.boolean().optional(),
  })
  .strict();

export const addNodeInput = z
  .object({
    type: z.string().min(1),
    position: position.optional(),
    /**
     * T280: place next to an existing node instead of inventing coordinates — the
     * agent-ergonomic default for building a chain left to right. Ignored when an
     * explicit position is given.
     */
    placement: z
      .object({
        relativeTo: z.string().min(1),
        direction: z.enum(["right", "below", "left", "above"]).optional(),
      })
      .strict()
      .optional(),
    parameters: parameters.optional(),
    /**
     * T1593b: the node's name. Absent, it is auto-named kind plus a number. Given without
     * the kind, the kind goes in front (`lamp` on a slider is stored `slider_lamp`) and the
     * result names what was stored.
     */
    label: z.string().min(1).max(120).optional(),
    /** Store `label` exactly as written, kind or no kind. */
    exactLabel: z.boolean().optional(),
    baseRevision,
    dryRun,
  })
  .strict();

/**
 * T1593b: rename by the same door a person's title editor uses (`node.rename`), so an
 * agent's rename keeps the kind for the same reason and by the same rule. `label: null`
 * clears the name.
 */
export const renameNodeInput = z
  .object({
    nodeId: z.string().min(1),
    label: z.string().min(1).max(120).nullable(),
    /** Store `label` exactly as written, kind or no kind. */
    exact: z.boolean().optional(),
    dryRun,
  })
  .strict();

export const layoutGraphInput = z
  .object({
    /** Restrict the tidy to these nodes; absent = the whole document. */
    nodeIds: z.array(z.string().min(1)).optional(),
    baseRevision,
    dryRun,
  })
  .strict();

export const removeNodesInput = z
  .object({ nodeIds: z.array(z.string().min(1)).min(1), dryRun })
  .strict();

export const connectPortsInput = z
  .object({
    source: portRef,
    target: portRef,
    baseRevision,
    dryRun,
  })
  .strict();

export const disconnectPortsInput = z
  .object({ edgeIds: z.array(z.string().min(1)).min(1), baseRevision, dryRun })
  .strict();

export const setParametersInput = z
  .object({ nodeId: z.string().min(1), parameters, baseRevision, dryRun })
  .strict();

/**
 * T1860b: the whole text (`source`) or a list of exact replacements (`edits`), one of the
 * two. An edit's `old` must occur exactly once in the text as it stands when that edit is
 * reached (`applyTextEdits`). `parameter` names another code parameter of the node (a
 * point kernel's `kernel`, `group`, `spawn`); omitted, it is the shader `source`.
 */
export const setShaderSourceInput = z
  .object({
    nodeId: z.string().min(1),
    source: z.string().optional(),
    edits: z.array(z.object({ old: z.string().min(1), new: z.string() }).strict()).min(1).max(64).optional(),
    parameter: z.string().min(1).optional(),
    baseRevision,
    dryRun,
  })
  .strict();

/**
 * T1860b: part of a node's code. `range` is 1-based and inclusive; `grep` is a plain
 * substring (no pattern syntax), matched per line, with `context` lines around each hit.
 * With neither, the whole text. `parameter` as in `set_shader_source`.
 */
export const getShaderSourceInput = z
  .object({
    nodeId: z.string().min(1),
    parameter: z.string().min(1).optional(),
    range: z.object({ from: z.number().int().min(1), to: z.number().int().min(1) }).strict().optional(),
    grep: z.string().min(1).optional(),
    context: z.number().int().min(0).max(20).optional(),
  })
  .strict();

/**
 * T542: the file itself, as bytes. A PATH would only be readable on the headless stdio
 * twin — the page cannot open one — and a tool that works on one transport is the split
 * V39 exists to prevent. Base64 travels every transport; the tool turns it into a
 * session object URL exactly the way the file picker does.
 */
export const attachAssetInput = z
  .object({
    nodeId: z.string().min(1),
    /** The asset parameter to bind. Omitted: the node's ONE asset parameter, refused by name when ambiguous. */
    parameter: z.string().min(1).optional(),
    name: z.string().min(1),
    mimeType: z.string().min(1),
    dataBase64: z.string().min(1),
    baseRevision,
    dryRun,
  })
  .strict();

export const setOutputInput = z
  .object({ nodeId: z.string().min(1), portId: z.string().min(1).optional(), enabled: z.boolean().optional() })
  .strict();

export const resetFeedbackInput = z
  .object({ nodeIds: z.array(z.string().min(1)).optional() })
  .strict();

export const historyInput = z.object({ dryRun }).strict();

export const saveProjectInput = z.object({ saveAs: z.boolean().optional() }).strict();

/**
 * T1858b: `project.setSettings`' own schema (§T1556b) with `dryRun`, minus `label` — the
 * undo entry is named by the tool, as every other edit tool names its own.
 */
export const setProjectSettingsInput = setSettingsInputSchema.omit({ label: true }).extend({ dryRun }).strict();

/**
 * T1856b: a project crosses as TEXT, never as a path, for the reason a component file does
 * (T1494b): the page cannot open a path. There is deliberately no `discard` field — whether
 * unsaved work may be thrown away is the person's answer, not the caller's.
 */
export const openProjectInput = z
  .object({
    /** The whole `.loom.json` file, as `serialize_project` returns it. */
    text: z.string().min(1),
    /** The name the app shows and the next save offers. Untrusted text (§V37). */
    fileName: z.string().min(1).optional(),
  })
  .strict();

/**
 * T1494b: a component file crosses as TEXT, never as a path — the page cannot open a path,
 * and a tool that works on one transport is the split §V39 exists to prevent (§V485).
 */
export const importComponentInput = componentImportInputSchema
  // §T1556b: the command's own schema, with the one thing that differs at this door: an
  // agent has no file picker, so the text is required here.
  .extend({ text: z.string().min(1), dryRun })
  .strict();

/** §T1556b: the command's schema; the tool itself picks `destination` (text). */
export const exportComponentInput = componentExportInputSchema.omit({ destination: true }).strict();

/**
 * T1502b: preset banks and the cue list. Every field is one the COMMAND reads
 * (`preset.store`, `preset.recall`, `preset.delete`, `cue.go` / `cue.back` / `cue.fire` /
 * `cue.setStandby`) — nothing here is a tool-side option, because a field the command does
 * not take would have to be implemented in the adapter (§V39).
 *
 * §T1556b: and so each tool's schema IS the command's (`presetRecallInputSchema` and the
 * rest, which the bus parses), extended with `dryRun` — one definition, not a mirror.
 */

export const listPresetsInput = z
  .object({
    /** One bank. Omitted: every Presets bank in the document. */
    nodeId: z.string().min(1).optional(),
    /** T1868b: with `nodeId`, the one preset whose stored values are returned. */
    preset: z.string().min(1).optional(),
  })
  .strict();

export const storePresetInput = presetStoreInputSchema.extend({ dryRun }).strict();

/**
 * T1867b: `verbose` is the one field here that is the tool's and not the command's. It
 * changes what the RESULT lists (every applied key instead of their count) and nothing
 * about what the command does.
 */
const verbose = z.boolean().optional();

export const recallPresetInput = presetRecallInputSchema.extend({ dryRun, verbose }).strict();

export const deletePresetInput = presetDeleteInputSchema.extend({ dryRun }).strict();

// T1868b: a bank edited by its parts. Each schema IS its command's, plus `dryRun`.
export const updatePresetInput = presetUpdateInputSchema.extend({ dryRun }).strict();
export const renamePresetInput = presetRenameInputSchema.extend({ dryRun }).strict();
export const reorderPresetsInput = presetReorderInputSchema.extend({ dryRun }).strict();
export const copyPresetInput = presetCopyInputSchema.extend({ dryRun }).strict();
export const setPresetTargetsInput = presetSetTargetsInputSchema.extend({ dryRun }).strict();

export const listCuesInput = z
  .object({
    /** One cue list. Omitted: every Cue List in the document. */
    nodeId: z.string().min(1).optional(),
  })
  .strict();

/** Omitted `nodeId`: the one cue list whose Keys switch is on — refused, naming them, when none or several are. */
export const cueStepInput = cueStepInputSchema.extend({ dryRun, verbose }).strict();

export const cueNamedInput = cueNamedInputSchema.extend({ dryRun, verbose }).strict();

/**
 * Tool input types are INFERRED from the schemas above, never hand-written beside them.
 * Two declarations of the same shape drift, and the one that drifts silently is always
 * the type — the schema is what actually runs.
 */
export type ApplyGraphPatchInput = z.infer<typeof applyGraphPatchInput>;
export const readPointsInput = z
  .object({
    nodeId: z.string().min(1),
    /** Attribute to read; defaults to "position". */
    attribute: z.string().min(1).optional(),
    start: z.number().int().min(0).optional(),
    /** A window, not a dump (§V16): the export path also caps at 256. */
    count: z.number().int().min(1).max(256).optional(),
  })
  .strict();

export type RenderPreviewInput = z.infer<typeof renderPreviewInput>;
export type SeekInput = z.infer<typeof seekInput>;
export type StepInput = z.infer<typeof stepInput>;
export type ShowInViewerInput = z.infer<typeof showInViewerInput>;
export type SetViewerOutputInput = z.infer<typeof setViewerOutputInput>;
export type ShowPaneInput = z.infer<typeof showPaneInput>;
export type SetPerformModeInput = z.infer<typeof setPerformModeInput>;
export type MeasureOutputInput = z.infer<typeof measureOutputInput>;
export type ReadPointsInput = z.infer<typeof readPointsInput>;
export type EmptyInput = z.infer<typeof emptyInput>;
export type GetRuntimeMetricsInput = z.infer<typeof getRuntimeMetricsInput>;
export type GetGraphInput = z.infer<typeof getGraphInput>;
export type GetNodeInput = z.infer<typeof getNodeInput>;
export type GetProjectSummaryInput = z.infer<typeof getProjectSummaryInput>;
export type GetBindingsInput = z.infer<typeof getBindingsInput>;
export type GetChannelsInput = z.infer<typeof getChannelsInput>;
export type ListNodeDefinitionsInput = z.infer<typeof listNodeDefinitionsInput>;
export type GetNodeDefinitionInput = z.infer<typeof getNodeDefinitionInput>;
export type ListExamplesInput = z.infer<typeof listExamplesInput>;
export type GetExampleInput = z.infer<typeof getExampleInput>;
export type GetDiagnosticsInput = z.infer<typeof getDiagnosticsInput>;
export type AddNodeInput = z.infer<typeof addNodeInput>;
export type RenameNodeInput = z.infer<typeof renameNodeInput>;
export type DescribeOutputInput = z.infer<typeof describeOutputInput>;
export type LayoutGraphInput = z.infer<typeof layoutGraphInput>;
export type RemoveNodesInput = z.infer<typeof removeNodesInput>;
export type ConnectPortsInput = z.infer<typeof connectPortsInput>;
export type DisconnectPortsInput = z.infer<typeof disconnectPortsInput>;
export type SetParametersInput = z.infer<typeof setParametersInput>;
export type SetShaderSourceInput = z.infer<typeof setShaderSourceInput>;
export type GetShaderSourceInput = z.infer<typeof getShaderSourceInput>;
export type AttachAssetInput = z.infer<typeof attachAssetInput>;
export type SetOutputInput = z.infer<typeof setOutputInput>;
export type ResetFeedbackInput = z.infer<typeof resetFeedbackInput>;
export type HistoryInput = z.infer<typeof historyInput>;
export type SaveProjectInput = z.infer<typeof saveProjectInput>;
export type SetProjectSettingsInput = z.infer<typeof setProjectSettingsInput>;
export type OpenProjectInput = z.infer<typeof openProjectInput>;
export type ImportComponentInput = z.infer<typeof importComponentInput>;
export type ExportComponentInput = z.infer<typeof exportComponentInput>;
export type ListPresetsInput = z.infer<typeof listPresetsInput>;
export type StorePresetInput = z.infer<typeof storePresetInput>;
export type RecallPresetInput = z.infer<typeof recallPresetInput>;
export type DeletePresetInput = z.infer<typeof deletePresetInput>;
export type UpdatePresetInput = z.infer<typeof updatePresetInput>;
export type RenamePresetInput = z.infer<typeof renamePresetInput>;
export type ReorderPresetsInput = z.infer<typeof reorderPresetsInput>;
export type CopyPresetInput = z.infer<typeof copyPresetInput>;
export type SetPresetTargetsInput = z.infer<typeof setPresetTargetsInput>;
export type ListCuesInput = z.infer<typeof listCuesInput>;
export type CueStepInput = z.infer<typeof cueStepInput>;
export type CueNamedInput = z.infer<typeof cueNamedInput>;
