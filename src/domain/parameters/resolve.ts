import type { RuntimeDiagnostic } from "../types/diagnostics.ts";
import { ZERO_FRAME } from "../types/frame.ts";
import type { FrameEvaluationInput } from "../types/frame.ts";
import type { GraphNode } from "../types/graph.ts";
import type { NodeDefinition } from "../types/node-definition.ts";
import type {
  ParameterDefinition,
  ParameterMode,
  ParameterSchema,
  ParameterSlot,
  ParameterValue,
  StoredParameter,
} from "../types/parameters.ts";
import {
  evaluateExpression,
  nearestSpelling,
  scopeFromFrame,
  type ExpressionFailure,
  type ExpressionFailureKind,
  type ExpressionScope,
  type NodeReferenceReader,
} from "../expressions/index.ts";
import {
  componentDefinition,
  componentKey,
  componentNamesFor,
  isParameterSlot,
  parseComponentKey,
  staticBindingValue,
} from "./slots.ts";
import { completeParameterValue, defaultParameterValue, validateParameterValue } from "./validate.ts";
import { numericRangeOf, rangeRemedy } from "./expression-range.ts";

/**
 * THE parameter read path (doc §8.2, §V61, §V109).
 *
 * Nothing reads `node.parameters[key]` to work out what a parameter is worth. Every
 * effective value — for a control, for a diagnostic, and for evaluation — comes through
 * `resolveParameters`. Since T203 that is no longer a passthrough: a stored parameter
 * may be a bare value (static) or a `ParameterSlot` whose active mode is an expression
 * (§V71 grammar), a bind (a sibling parameter or `parent.<key>`, §V81) or a driven
 * channel (reserved for Phase 2 audio/MIDI). This module is the single place any of
 * those become a value (§V109); a second evaluator anywhere is B8 wearing a new hat.
 *
 * Compound parameters (§V113): the manifest declares `color` once, but storage may
 * carry a slot PER COMPONENT (`color.r`, `t.x`) so each channel has its own mode. The
 * resolver reassembles components into the compound value the shader wants — the OUTPUT
 * stays compound-keyed (`values.color` is a vec4, never four scalars). Component
 * addressing is a storage and binding concern; node authors and the compiler never see
 * component keys in `values`.
 *
 * Failure never hangs and never invents: an active mode that cannot produce a value
 * falls back to the slot's retained static payload (§V108), else the manifest default,
 * and says why in a diagnostic. Bind cycles are caught at authoring time
 * (`bind-cycles.ts`, §V110); the visited-set guard here is the runtime backstop.
 *
 * ## Why this module is in `src/domain/`, and headless (T168, B8)
 *
 * It used to live in `src/editor/inspector/`, with the compiler keeping a second copy
 * that resolved values its own way. The two drifted — the display→linear colour decode
 * landed in the editor's copy only, so the inspector showed the fix and the GPU did not
 * (B8). §V61 exists precisely to stop that, and one read path only holds if the path is
 * somewhere BOTH callers can reach: the compiler runs in Node (and must stay
 * worker-ready, §V63), the inspector runs in a browser. So: no React, no DOM, no
 * `src/ui` and no `src/editor` imports from this file, ever.
 */

export type ParameterSource =
  /** The document holds a usable value. */
  | "static"
  /** The document has no value (or one the manifest rejects); the default is in effect. */
  | "default"
  /** A driver, expression, bind or channel supplied the value this resolution. */
  | "driven";

/** One component of a compound parameter, resolved (§V113). For the UI's per-channel rows. */
export interface ResolvedComponent {
  name: string;
  mode: ParameterMode;
  value: number;
  /** The stored per-component slot, when one exists. Undefined = follows the compound. */
  slot: ParameterSlot | undefined;
  diagnostic: RuntimeDiagnostic | null;
}

export interface ResolvedParameter {
  key: string;
  definition: ParameterDefinition;
  /**
   * The value in effect: what a control shows and edits. For most parameter types this
   * is also what evaluation should consume — but a `color` declared `space: "display"`
   * stays display-encoded here (T148): decoding it would make the picker appear to
   * drift its own number every round trip. Evaluation reads the decoded number from
   * `ResolvedParameters.values` instead.
   */
  value: ParameterValue;
  /** What the document stores at the bare key — bare value or slot — for write-back. */
  stored: StoredParameter | undefined;
  source: ParameterSource;
  /** The active mode. Bare values are `static`; fallbacks still report the ACTIVE mode. */
  mode: ParameterMode;
  /** The stored envelope at the bare key, when there is one. What a mode UI renders. */
  slot: ParameterSlot | undefined;
  /** Convenience for the "this parameter is being driven" affordance. */
  driven: boolean;
  /** Per-component resolutions for compound parameters (§V113); undefined for scalars. */
  components?: readonly ResolvedComponent[] | undefined;
  /**
   * Why the value in effect is not the one the document (or the driver) supplied — the
   * manifest refused it, an expression failed, a bind broke — and what stood in. Null
   * when nothing was rejected. Per-component problems live on `components[].diagnostic`
   * and are all forwarded through `ResolvedParameters.diagnostics`.
   */
  diagnostic: RuntimeDiagnostic | null;
}

/**
 * A parameter driver — the pre-slot injection seam (`parent.<key>` fan-out from
 * flattening arrives this way, §V80/§V81). A driver outranks the stored slot: it is the
 * outer, per-instance statement.
 */
export interface ParameterDriverContext {
  node: GraphNode;
  key: string;
  definition: ParameterDefinition;
  /** Absent when resolving for display outside a frame (§V44: never a wall clock). */
  frame?: FrameEvaluationInput | undefined;
}

export type ParameterDriver = (context: ParameterDriverContext) => ParameterValue | undefined;

/**
 * T1497b (§T1398b S2) — ONE STEP OF A PRESET MORPH on one stored key: the slot the key held
 * before a recall, the slot that recall wrote, and how far along its fade is at the frame.
 */
export interface ParameterMorphStep {
  /** The stored form BEFORE the recall. Resolved live, so an expression keeps moving. */
  readonly from: StoredParameter;
  /** The stored form the recall WROTE. */
  readonly to: StoredParameter;
  /** Progress at the frame, 0..1, with the record's curve already applied. */
  readonly progress: number;
  /**
   * T1508b: a TIMELINE CUE's step. Its `to` is the cue's end, which the document does NOT
   * store (a timed cue applies as a driver and writes nothing), so the fold resolves it
   * rather than taking the settled value for the newest step.
   */
  readonly timed?: true;
}

/**
 * T1497b — the MORPHS a document's preset banks have in flight, as the resolver asks about
 * them. The second of the two things that outrank a stored slot, after `drivers`.
 *
 * ## Why the resolver, and why a function of the frame (the design doc §5.3)
 *
 * A recall with a morph commits its END state at once: the document, the inspector, a
 * save and undo all hold the destination. The fade exists only in what is RENDERED, so it
 * cannot be a second write path — it has to be the one read path (§V61, §V109) answering
 * differently while a frame is in hand. Hence: no `frame`, no morph, and a control, a
 * validate or a structural compile reads the destination exactly as before.
 *
 * Declared here structurally, like `ParentBindResolver`, so this module never imports the
 * presets layer: `src/domain/presets/morph-index.ts` builds one per document revision.
 * Which keys may fade at all (numbers, vectors, colours; never a structural key) is the
 * INDEX's decision — it holds the definitions — so `keysOf` and `stepsAt` cannot disagree
 * about it, and the frame compiler's "what animates" is the same set the fold moves.
 */
export interface ParameterMorphs {
  /**
   * The stored keys of one node that some record covers. CANDIDATES: whether any of them
   * still moves is a question about a frame. What the values-only compile re-resolves.
   */
  keysOf(nodeId: string): ReadonlySet<string> | undefined;
  /**
   * The steps still running on one stored key at `frame`, oldest first, or `undefined` when
   * nothing fades — no record, every record finished, another epoch, or the key was edited
   * since. The NEWEST step's `to` is the slot the key stores now.
   */
  stepsAt(nodeId: string, key: string, frame: FrameEvaluationInput): readonly ParameterMorphStep[] | undefined;
  /** Is any key at all still fading at `frame`? What lets a still document stop redrawing. */
  activeAt(frame: FrameEvaluationInput): boolean;
}

/**
 * The index of a document with nothing fading. One object, so "none" is an identity check.
 * It lives here, beside the interface, and not in the presets layer that builds the real
 * ones: this layer's own "no flattening" read names it, and importing it from
 * `presets/morph-index.ts` (which imports this module) closed a cycle that left it
 * uninitialised whenever the presets layer happened to load first.
 */
export const NO_MORPHS: ParameterMorphs = {
  keysOf: () => undefined,
  stepsAt: () => undefined,
  activeAt: () => false,
};

/**
 * T897/T901: what a chan read's no-resolver failure SAYS. Its INFO tier (the one the old
 * driven mode gave that state) comes from the failure's kind since §T1641b, not from a
 * search for this text. Lives here (the leaf both sides import) so the reader's wording and
 * the driven mode's cannot drift — `node-references.ts` already imports this module.
 */
export const CHANNEL_RESOLVER_MISSING = "this context has no channel resolver";

/** §V152's code: the whole-document check's (`reference-cycles.ts`) and the resolver's own. */
export const REFERENCE_CYCLE_CODE = "parameter.referenceCycle";

/** §V338's code: this caller has no channel resolver. Said of the caller, never of the document. */
export const CHANNELS_UNAVAILABLE_CODE = "parameter.channels.unavailable";

/**
 * §T1641b — ONE FAILURE KIND, ONE CODE, and through the code one class
 * (`src/domain/diagnostics/classes.ts`).
 *
 * All of these were `parameter.expression` at WARNING: a function the grammar does not have
 * (§B262) beside a channel that is not published yet. So a guard could only stop on every
 * one of them or on none, and a render script that stopped on none shipped three lamps at
 * their stored values. The kinds that can NEVER read as written are errors (`syntax`,
 * `name`, an `unreadable` or `ambiguous` reference, a `cycle`); the retained value still
 * stands in (§V108), and the table marks all but the loop `local`, so the plan stays whole
 * (a loop withdrew the plan before this, through the whole-document check, and still
 * does). The kinds that read once something else arrives, or at another frame, stay
 * warnings; the caller with no channel resolver stays the INFO it was (§V338).
 */
const EXPRESSION_FAILURES: Readonly<
  Record<ExpressionFailureKind, { readonly severity: RuntimeDiagnostic["severity"]; readonly code: string }>
> = {
  syntax: { severity: "error", code: "parameter.expression.syntax" },
  name: { severity: "error", code: "parameter.expression.name" },
  value: { severity: "warning", code: "parameter.expression.value" },
  "reference.unreadable": { severity: "error", code: "parameter.reference.unreadable" },
  "reference.ambiguous": { severity: "error", code: "parameter.reference.ambiguous" },
  "reference.cycle": { severity: "error", code: REFERENCE_CYCLE_CODE },
  "reference.node": { severity: "warning", code: "parameter.reference.node" },
  "reference.channel": { severity: "warning", code: "parameter.reference.channel" },
  "reference.upstream": { severity: "warning", code: "parameter.reference.upstream" },
  "reference.unknownType": { severity: "warning", code: "parameter.reference.unknownType" },
  "reference.noResolver": { severity: "info", code: CHANNELS_UNAVAILABLE_CODE },
  "reference.noGraph": { severity: "warning", code: "parameter.reference.unavailable" },
};

/**
 * §T1641b slice 1b — WHY a bind did not read, as slice 1 did for an expression. They were
 * all `parameter.bind` at warning: a ref that names nothing this node has beside a value
 * that is past a limit at the moment.
 *
 *  - `unreadable`  the ref can never read: it names no parameter of this node, a component
 *                  the parameter does not have, the parameter itself, or a parent key no
 *                  component around the node publishes.
 *  - `cycle`       the chain of binds returns to itself (§V110). The guard fires one hop
 *                  inside the loop, and a bind reads what its sibling is IN EFFECT, fallback
 *                  included, so this kind does not reach the parameter at the top: the loop
 *                  is reported for the whole node by `bindCycleDiagnostics`, under this code.
 *  - `unavailable` THIS resolution was handed no parent scope, or no sibling schema. A state
 *                  of the caller, never of the document.
 */
export type BindFailureKind = "unreadable" | "cycle" | "unavailable";

/**
 * A supplied `parent.*` resolver may leave `kind` out; its refusal is then read as
 * `unreadable`, like a hand-built node reader's (slice 1).
 */
export type BindLookupResult =
  | { ok: true; value: ParameterValue }
  | { ok: false; kind?: BindFailureKind; message: string; suggestion?: string };

/** The resolver's own lookups always say why: a failure site here cannot leave its kind out. */
type KindedBindLookup =
  | { ok: true; value: ParameterValue }
  | { ok: false; kind: BindFailureKind; message: string; suggestion?: string };

/** One bind failure kind, one code (see `EXPRESSION_FAILURES`). The loop keeps §V110's code. */
const BIND_FAILURES: Readonly<
  Record<BindFailureKind, { readonly severity: RuntimeDiagnostic["severity"]; readonly code: string }>
> = {
  unreadable: { severity: "error", code: "parameter.bind.unreadable" },
  cycle: { severity: "error", code: "parameter.bindCycle" },
  unavailable: { severity: "warning", code: "parameter.bind.unavailable" },
};

/**
 * Resolves a `parent.*` bind ref. The components track supplies one
 * (`parentBindResolver` in `src/domain/components/parent-scope.ts`) — declared here
 * structurally so this module never imports the components layer (§V81 stays one-way).
 */
export type ParentBindResolver = (ref: string) => BindLookupResult;

/** Reads a `driven` channel. Absent or returning undefined = channel not attached. */
export type ChannelResolver = (
  channel: string,
  context: ParameterDriverContext,
) => ParameterValue | undefined;

export interface ResolveParametersOptions {
  /** Per-node driver lookup, keyed by parameter. Outranks the stored slot. */
  drivers?: Readonly<Record<string, ParameterDriver>> | undefined;
  frame?: FrameEvaluationInput | undefined;
  /** Resolves `parent.*` bind refs (§V81). Absent = such binds report and fall back. */
  parentBind?: ParentBindResolver | undefined;
  /** Resolves `driven` channels. Absent = driven parameters retain their static value. */
  channels?: ChannelResolver | undefined;
  /**
   * The sibling schema, for same-node bind refs. `resolveParameterSchema` supplies it;
   * a caller resolving one parameter in isolation may omit it, and same-node binds then
   * report "sibling schema unavailable" rather than guessing.
   */
  schema?: ParameterSchema | undefined;
  /**
   * Reads `op('name').par.key` — another node's parameter (T316, §V148, §V127).
   *
   * Absent, a cross-node reference reports and falls back to §V108's retained value, as
   * it did for the whole time the read path did not exist. THAT is the state to be
   * careful about: a caller that omits this while another supplies it makes the same
   * document resolve to two different numbers, which is B8's exact shape. The compiler
   * builds one from the graph it is compiling and the inspector builds one from the graph
   * it is showing, so the two agree by construction rather than by discipline.
   */
  nodes?: NodeReferenceReader | undefined;
  /**
   * T1497b: the preset morphs in flight (see `ParameterMorphs`). Read only when `frame` is
   * present; absent, every key resolves to what the document stores — the destination.
   */
  morphs?: ParameterMorphs | undefined;
}

/** §T1557b: the brand. Declared, never defined, so no module can spell a value carrying it. */
declare const PARAMETER_READ: unique symbol;

/**
 * §T1557b — WHAT AN EVALUATION READ IS RESOLVED WITH: the frame, the channels, the
 * cross-node reader and the morphs, as ONE value produced by `parameterReadOptions`
 * (`node-references.ts`) and nowhere else.
 *
 * Branded, so an object literal cannot stand in for it. Every recurrence of §B8's shape
 * (§T593, §T1000, §T1001, §B46, §B181) was a call site that wrote its own options from
 * whatever it held — `{ channels }` with no reader — and still compiled. The brand makes
 * that a type error: the only ways to hold one are the factory, which takes a
 * `ParameterReadContext` whose every field is required, and `STORED_READ`, which says by
 * name that this read is of the document and not of a moment.
 */
export type ParameterReadOptions = Readonly<Pick<ResolveParametersOptions, "frame" | "channels" | "nodes" | "morphs">> & {
  readonly [PARAMETER_READ]: true;
};

/**
 * What a call site may add to a read: the per-node inputs no factory can know — the
 * `parent.*` scope (§V81), the drivers a component scope supplies, the sibling schema.
 */
export type ResolveExtras = Pick<ResolveParametersOptions, "drivers" | "parentBind" | "schema">;

/** A read plus its extras: what `resolveParameters` and its siblings take. */
export type ParameterRead = ParameterReadOptions & ResolveExtras;

/**
 * §T1557b — THE STORAGE READ: no frame, no channels, no cross-node reader, no morphs. What
 * the document says, with an expression at the zero frame and a driven value at its
 * retained static (§V108). For a command locating a slot, a structural classification
 * memoized per document revision, a detach or a flattening that bakes values back into
 * storage. Named, so "this read is not of a moment" is a decision a reviewer can see, and
 * never the silent result of leaving an input out. `resolveStored` is the spelled-out form.
 */
export const STORED_READ: ParameterReadOptions = Object.freeze({}) as ParameterReadOptions;

export interface ResolvedParameters {
  entries: readonly ResolvedParameter[];
  get: (key: string) => ResolvedParameter | undefined;
  /**
   * T286 (§V287): parameters whose ACTIVE mode is `map`, keyed exactly like `values`
   * (compound-component keys included). `values` still carries the retained static
   * for each — this record is the side channel a POINT consumer compiles from.
   */
  maps: Readonly<Record<string, ParameterMapBinding>>;
  /**
   * Effective values only — the shape evaluation wants, compound-keyed. Unlike
   * `entries[].value`, a `color` parameter here is decoded to linear when its manifest
   * says `space: "display"` (T148, §V56): this is the read path evaluation is meant to
   * use, so the decode belongs here rather than in each shader that would otherwise
   * redo it.
   */
  values: Readonly<Record<string, ParameterValue>>;
  /** Every rejected value, in manifest order. Empty when the document is clean. */
  diagnostics: readonly RuntimeDiagnostic[];
}

const clamp01 = (channel: number): number =>
  Number.isFinite(channel) ? Math.min(1, Math.max(0, channel)) : 0;

/**
 * sRGB electro-optical transfer function: a display-encoded channel → linear light.
 *
 * The same curve `src/ui/controls/color.ts` uses for the swatch, but this is the
 * evaluation side and it may not import from the UI layer (see the module note above).
 */
export function srgbToLinear(channel: number): number {
  const c = clamp01(channel);
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * The value evaluation should consume (T148, §V56, §V61, B8).
 *
 * A `color` parameter declared `space: "display"` holds a number that came straight out
 * of a colour picker — sRGB-encoded — while the project's working space is linear
 * (§V56). `resolveParameters` is the sole eval read path, so this is the one place that
 * decode belongs: fixed here, every picker-driven node (solid, ramp, checker, circle,
 * ...) is correct in the inspector AND in the plan, instead of each in-shader curve
 * doing its own slightly different conversion. A `space: "linear"` colour is already in
 * the working space and passes through untouched, and alpha is never touched either way
 * — it is coverage, not light, and encoding it would make 50% opacity read as a
 * different value than the one composed.
 *
 * This is deliberately NOT applied to `ResolvedParameter.value`: that value is what a
 * control displays and edits, and it must stay in the space the user picked (display),
 * or the colour picker would appear to drift its own number every time it round-trips
 * through the document. `values` is the separate "what evaluation wants" shape, so the
 * boundary is: decode happens only when values leaves the resolver as bulk evaluation
 * input, never on the per-entry value the inspector renders.
 */
function decodeRgba(value: readonly unknown[]): readonly number[] {
  const channel = (index: number, fallback: number): number => {
    const entry: unknown = value[index];
    return typeof entry === "number" && Number.isFinite(entry) ? entry : fallback;
  };
  return [
    srgbToLinear(channel(0, 0)),
    srgbToLinear(channel(1, 0)),
    srgbToLinear(channel(2, 0)),
    channel(3, 1),
  ];
}

function evaluationValue(definition: ParameterDefinition, value: ParameterValue): ParameterValue {
  /**
   * §V196 — a CONTAINER carrying colour declares its space like `color` does, and the
   * decode happens PER ENTRY. Decoding the container as a unit is not a thing that means
   * anything, and skipping it entirely reproduces B8 one gradient stop at a time: the
   * swatches in the inspector would be right and the pixels would not. A list makes that
   * N times harder to catch, because the eye checks one swatch and assumes the rest.
   */
  if (definition.type === "stops") {
    if (definition.space !== "display" || !Array.isArray(value)) return value;
    return value.map((stop) => {
      const entry = stop as { position?: unknown; color?: unknown };
      if (!Array.isArray(entry.color)) return stop as { position: number; color: readonly [number, number, number, number] };
      const [r = 0, g = 0, b = 0, a = 1] = decodeRgba(entry.color);
      return {
        position: typeof entry.position === "number" ? entry.position : 0,
        color: [r, g, b, a] as readonly [number, number, number, number],
      };
    });
  }
  if (definition.type !== "color" || definition.space !== "display") return value;
  if (!Array.isArray(value) || value.length !== 4) return value;
  const [r = 0, g = 0, b = 0, a = 1] = decodeRgba(value);
  return [r, g, b, a];
}

interface Checked {
  value: ParameterValue;
  diagnostic: RuntimeDiagnostic | null;
}

/**
 * A candidate value checked against the manifest. The document can legitimately
 * disagree with it — an older project, an unknown-node placeholder (§V10), an agent
 * patch built against a stale schema — and the answer is always the default plus a
 * report, never a silent coercion of the value the user can see.
 */
function checkAgainstManifest(
  key: string,
  definition: ParameterDefinition,
  value: ParameterValue,
  node: GraphNode,
): Checked {
  const diagnostic = validateParameterValue(key, definition, value, node.id);
  if (diagnostic === null) return { value: completeParameterValue(definition, value), diagnostic: null };
  return { value: defaultParameterValue(definition), diagnostic };
}

/**
 * The zero frame, DERIVED rather than retyped (T489, §V150, §V316).
 *
 * This used to be a hand-written `{ time: 0, delta: 0, frame: 0 }`, and the hand list had
 * fallen five names behind `scopeFromFrame`: `walltime`, `walldelta`, `abstime` and
 * `absframe` were all absent. That is not a cosmetic gap, because `evaluateExpression`
 * treats an unknown name as a HARD FAILURE — so on the frameless paths (a Text node's
 * raster, a component instance's published values) `time * 2` resolved to `0` while
 * `abstime * 2` failed outright and fell back to the manifest default. A clock the rest of
 * the app offers, refused in one corner.
 *
 * Deriving it from `scopeFromFrame` of the zero frame means scope name #N+1 arrives here by
 * construction, the way `frameVariableNames` already does for the completion menu — and,
 * since T1554b, that zero frame is the domain's one `ZERO_FRAME`, not a fifth copy of it.
 */
const ZERO_FRAME_SCOPE: ExpressionScope = scopeFromFrame(ZERO_FRAME);

/** No frame = the deterministic zero frame (§V44), so a compile-time resolve of `time*2` is 0, not an error. */
function expressionScope(options: ResolveParametersOptions): ExpressionScope {
  return options.frame === undefined ? ZERO_FRAME_SCOPE : scopeFromFrame(options.frame);
}

type Coerced =
  | {
      ok: true;
      value: ParameterValue;
      /**
       * T368: the expression overshot the declared range and the value in effect is the
       * LIMIT, not the number the expression produced. Null when nothing was pinned.
       */
      clamped: { produced: number; limit: number } | null;
    }
  | { ok: false; message: string };

/**
 * Pins into the CLAMPING ends of the declared range, reporting whether it had to (T368).
 *
 * §B111/T537: it takes the DEFINITION rather than a loose min/max pair, because which of
 * those two numbers is a limit and which is only slider travel is a property of the
 * parameter and nothing else here can know it. `numericRangeOf` is the one reader of that
 * declaration; a rotation answers `null` and reaches the early return, so it climbs.
 */
function clampToDeclared(
  result: number,
  definition: ParameterDefinition,
): { value: number; clamped: { produced: number; limit: number } | null } {
  const range = numericRangeOf(definition);
  if (range === null) return { value: result, clamped: null };
  const { min, max } = range;
  if (min !== null && result < min) return { value: min, clamped: { produced: result, limit: min } };
  if (max !== null && result > max) return { value: max, clamped: { produced: result, limit: max } };
  return { value: result, clamped: null };
}

/**
 * An expression evaluates to a NUMBER (§V71); this is the documented bridge to every
 * parameter type (§V107). Number clamps into its declared range (an expression grazing
 * a limit should pin, not snap to default); boolean is ≠0; enum is a menu INDEX, the TD
 * convention for driving menus; string renders the number; a compound at its BARE key
 * broadcasts (per-channel expressions belong on component slots, §V113 — colour
 * broadcasts rgb and leaves alpha opaque, because a brightness expression should not
 * fade the layer out). Curve and asset stay out of reach on purpose: §V107 names
 * number, vector, colour, bool, enum, string — a curve from a scalar is not a thing.
 */
function coerceExpressionResult(definition: ParameterDefinition, result: number): Coerced {
  if (!Number.isFinite(result)) return { ok: false, message: "the expression is not finite" };
  switch (definition.type) {
    case "number": {
      const pinned = clampToDeclared(result, definition);
      return { ok: true, value: pinned.value, clamped: pinned.clamped };
    }
    case "boolean":
      return { ok: true, value: result !== 0, clamped: null };
    // §V125: a pulse driven by an expression is ARMED while the expression is non-zero.
    // The rising EDGE is what fires it (`createPulseWatcher`); a level here would make
    // `time > 4` reset the buffer on every frame after the fourth.
    case "pulse":
      return { ok: true, value: result !== 0, clamped: null };
    case "enum": {
      const index = Math.min(definition.options.length - 1, Math.max(0, Math.floor(result)));
      const option = definition.options[index];
      if (option === undefined) return { ok: false, message: "the enum has no options" };
      return { ok: true, value: option.value, clamped: null };
    }
    case "string":
      return { ok: true, value: String(result), clamped: null };
    case "vector": {
      const pinned = clampToDeclared(result, definition);
      return {
        ok: true,
        value: Array.from({ length: definition.size }, () => pinned.value),
        clamped: pinned.clamped,
      };
    }
    case "color":
      return { ok: true, value: [result, result, result, 1], clamped: null };
    default:
      return {
        ok: false,
        message: `a "${definition.type}" parameter cannot take an expression (§V107)`,
      };
  }
}

/** What one stored parameter (bare key OR component key) resolved to. */
interface StoredResolution {
  value: ParameterValue;
  mode: ParameterMode;
  source: ParameterSource;
  driven: boolean;
  diagnostic: RuntimeDiagnostic | null;
}

/** Enough digits to recognise the number, few enough to read in one line. */
const round4 = (value: number): number => Math.round(value * 1e4) / 1e4;

/** The bounds as the manifest declares them — a range named is a range a user can check. */
function describeBounds(definition: ParameterDefinition): string {
  const range = numericRangeOf(definition);
  if (range === null) return "";
  if (range.min !== null && range.max !== null) return `${range.min}…${range.max}`;
  return range.max !== null ? `up to ${range.max}` : `from ${range.min}`;
}

function diag(
  severity: RuntimeDiagnostic["severity"],
  code: string,
  message: string,
  nodeId: string,
  suggestion?: string,
): RuntimeDiagnostic {
  return { severity, code, message, nodeId, ...(suggestion === undefined ? {} : { suggestion }) };
}

/**
 * §V108's fallback ladder: the active mode failed, so the slot's retained static value
 * stands in when the manifest accepts it, else the default. The ACTIVE mode is still
 * reported — the UI must show the expression square lit even while its value is broken.
 */
function fallback(
  node: GraphNode,
  key: string,
  definition: ParameterDefinition,
  slot: ParameterSlot,
  diagnostic: RuntimeDiagnostic,
): StoredResolution {
  const retained = staticBindingValue(slot);
  if (retained !== undefined && validateParameterValue(key, definition, retained, node.id) === null) {
    return { value: completeParameterValue(definition, retained), mode: slot.mode, source: "static", driven: false, diagnostic };
  }
  return {
    value: defaultParameterValue(definition),
    mode: slot.mode,
    source: "default",
    driven: false,
    diagnostic,
  };
}

/**
 * §T1641b — what to do about a bare name nothing supplies: whether a clock, a parameter of
 * this node, a node or a published channel is spelled like it, and the form that reads each.
 * A refusal that lists nine clocks does not help the author who meant a node.
 */
function unknownNameRemedy(context: ResolveContext, name: string | undefined): string {
  const forms = "An expression reads the clocks and other nodes: op('name').par.key, op('name').chan.channel.";
  if (name === undefined) return forms;
  const hints: string[] = [];
  const clock = nearestSpelling(name, Object.keys(ZERO_FRAME_SCOPE).sort());
  if (clock !== null) hints.push(`Nearest clock: ${clock}.`);
  const schema = context.options.schema;
  if (schema !== undefined && Object.hasOwn(schema, name)) {
    hints.push(`"${name}" is a parameter of this node: read it in Bind mode.`);
  }
  const like = context.options.nodes?.spelledLike?.(name);
  for (const node of (like?.nodes ?? []).slice(0, 3)) {
    hints.push(`A node is named "${node}": write op('${node}').par.<parameter> or op('${node}').chan.<channel>.`);
  }
  for (const publisher of (like?.publishers ?? []).slice(0, 3)) {
    hints.push(`"${publisher}" publishes a channel "${name}": write op('${publisher}').chan.${name}.`);
  }
  if (hints.length > 0) return hints.join(" ");
  // Only a reader that looked may say nothing is spelled like it.
  return like === undefined ? forms : `No node, channel or parameter of this node is spelled "${name}". ${forms}`;
}

/** What a failed expression's diagnostic suggests. A NEVER kind always says something. */
function expressionRemedy(context: ResolveContext, failure: ExpressionFailure): string | undefined {
  switch (failure.kind) {
    case "reference.noResolver":
      return "Channels are published by the running app; a headless caller has none, so the retained value is in effect.";
    case "name":
      return unknownNameRemedy(context, failure.subject);
    case "reference.cycle":
      return "Break the loop: one of these expressions must stop reading the other (§V152).";
    default:
      if (failure.suggestion !== undefined) return failure.suggestion;
      return EXPRESSION_FAILURES[failure.kind].severity === "error"
        ? "The parameter holds its stored value until the expression reads."
        : undefined;
  }
}

/** Per-resolution state: the visited set is the runtime bind-cycle backstop (§V110). */
/** One mapped parameter, as data (T286/§V287): the consumer's compile reads this. */
export interface ParameterMapBinding {
  readonly attribute: string;
  readonly channel?: string;
  readonly port?: string;
}

interface ResolveContext {
  node: GraphNode;
  options: ResolveParametersOptions;
  visited: Set<string>;
  /** Collector for map-mode bindings; absent on nested bind-ref resolution. */
  maps?: Map<string, ParameterMapBinding>;
}

function resolveSlot(
  context: ResolveContext,
  key: string,
  definition: ParameterDefinition,
  stored: StoredParameter | undefined,
): StoredResolution {
  const { node } = context;
  if (stored === undefined) {
    return {
      value: defaultParameterValue(definition),
      mode: "static",
      source: "default",
      driven: false,
      diagnostic: null,
    };
  }

  if (!isParameterSlot(stored)) {
    const checked = checkAgainstManifest(key, definition, stored, node);
    return {
      value: checked.value,
      mode: "static",
      source: checked.diagnostic === null ? "static" : "default",
      driven: false,
      diagnostic: checked.diagnostic,
    };
  }

  const slot = stored;
  const binding = slot.bindings[slot.mode];
  if (binding === undefined || binding.kind !== slot.mode) {
    return fallback(
      node,
      key,
      definition,
      slot,
      diag(
        "warning",
        "parameter.slot.empty",
        `Parameter "${key}" is in ${slot.mode} mode but carries no ${slot.mode} payload.`,
        node.id,
        "Author the payload, or switch the mode back (§V108 keeps the old one).",
      ),
    );
  }

  switch (binding.kind) {
    case "static": {
      const checked = checkAgainstManifest(key, definition, binding.value, node);
      return {
        value: checked.value,
        mode: "static",
        source: checked.diagnostic === null ? "static" : "default",
        driven: false,
        diagnostic: checked.diagnostic,
      };
    }

    case "expression": {
      const evaluated = evaluateExpression(
        binding.source,
        expressionScope(context.options),
        // §B293: the reader is told which parameter is asking, so a ring through it is seen here.
        context.options.nodes?.readingFrom?.(context.node.id, key) ?? context.options.nodes,
      );
      if (!evaluated.ok) {
        /**
         * §T1641b: the failure's KIND picks the code and the severity (`EXPRESSION_FAILURES`).
         *
         * T897: a chan read failing ONLY because this context has no channel resolver is
         * the state the old driven mode called normal — a structural compile, a headless
         * validate — and reported at INFO (§V338). The expression that carries the read
         * inherits that tier, or the driven→expression migration would turn every clean
         * example compile into a wall of warnings the driven form never produced.
         */
        const failure = EXPRESSION_FAILURES[evaluated.kind];
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            failure.severity,
            failure.code,
            `Parameter "${key}" expression "${binding.source}" failed: ${evaluated.reason}`,
            node.id,
            expressionRemedy(context, evaluated),
          ),
        );
      }
      const coerced = coerceExpressionResult(definition, evaluated.value);
      if (!coerced.ok) {
        // §T1641b: NEVER. No expression can drive a parameter of this type (§V107).
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            "error",
            "parameter.expression.type",
            `Parameter "${key}" expression "${binding.source}": ${coerced.message}.`,
            node.id,
            `Switch "${key}" back to Constant: its stored value is in effect.`,
          ),
        );
      }
      const checked = checkAgainstManifest(key, definition, coerced.value, node);
      if (checked.diagnostic !== null) return fallback(node, key, definition, slot, checked.diagnostic);
      return {
        value: checked.value,
        mode: "expression",
        source: "driven",
        driven: true,
        /**
         * T368 — the clamp is no longer mute. The value in effect IS the limit (pinning
         * beats snapping to a default for an expression grazing a bound), and that is
         * precisely why it needs saying: `time * 7` on a ±360 rotate is right at t=0 and
         * a stopped rotation from t≈51, and before this it produced no diagnostic at all.
         * The remedy is named, in this parameter's own numbers (§V288).
         */
        diagnostic:
          coerced.clamped === null
            ? null
            : diag(
                "warning",
                "parameter.expression.clamped",
                `Parameter "${key}" expression "${binding.source}" produced ${round4(coerced.clamped.produced)}, outside its range ${describeBounds(definition)}; the value in effect is clamped to ${coerced.clamped.limit}.`,
                node.id,
                rangeRemedy(binding.source, numericRangeOf(definition) ?? { min: null, max: null }) ??
                  undefined,
              ),
      };
    }

    case "bind": {
      const lookup = resolveBindRef(context, key, definition, binding.ref);
      if (!lookup.ok) {
        // §T1641b slice 1b: the failure's KIND picks the code and the severity.
        const failure = BIND_FAILURES[lookup.kind];
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            failure.severity,
            failure.code,
            `Parameter "${key}" is bound to "${binding.ref}": ${lookup.message}`,
            node.id,
            lookup.suggestion ??
              (failure.severity === "error" ? "The parameter holds its stored value until the bind reads." : undefined),
          ),
        );
      }
      const checked = checkAgainstManifest(key, definition, lookup.value, node);
      if (checked.diagnostic !== null) {
        /*
         * §T1641b slice 1b: a value of another TYPE never fits, whatever the bound
         * parameter holds: NEVER. One past this parameter's limit, or not among its
         * options, fits at another value of what is bound: DEGRADED, and a warning.
         */
        const never = checked.diagnostic.code === "parameter.type";
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            never ? "error" : "warning",
            never ? "parameter.bind.type" : "parameter.bind.value",
            `Parameter "${key}" is bound to "${binding.ref}", which does not fit it: ${checked.diagnostic.message}`,
            node.id,
            never
              ? `Bind "${key}" to a parameter of its own type, or switch it back to Constant: its stored value is in effect.`
              : undefined,
          ),
        );
      }
      return { value: checked.value, mode: "bind", source: "driven", driven: true, diagnostic: null };
    }

    case "driven": {
      const resolver = context.options.channels;
      if (resolver === undefined) {
        /**
         * NO RESOLVER AT ALL is not "the channel is not attached" (T593, B121, §V338).
         *
         * The message below is a claim about the DOCUMENT: this parameter names a channel
         * and nothing in the project publishes it. Emitting it when the CALLER simply
         * brought no resolver states that claim about every driven parameter in every
         * document, which is exactly what `project.validate` did in every tab — an LFO
         * visibly driving a parameter was reported unattached, because the reader had no
         * way to look. An absence has to name what would make it present (§V338), so this
         * one names the missing reader instead of accusing the graph.
         */
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            "info",
            "parameter.channels.unavailable",
            `Parameter "${key}" is driven by channel "${binding.channel}", but this context has no channel resolver, so nothing could be looked up and the retained value is in effect.`,
            node.id,
            "Channels are published by the running app. Resolve through the app's resolver (`CommandContext.channels`, `ResolveParametersOptions.channels`) to see the driven value; a headless caller has none.",
          ),
        );
      }
      const supplied = resolver(binding.channel, {
        node,
        key,
        definition,
        frame: context.options.frame,
      });
      if (supplied === undefined) {
        // Reserved, not broken (T203): the mode is declared now, its consumers are
        // Phase 2. Info severity — a project full of driven parameters with no device
        // attached is a normal state, not a wall of warnings.
        return fallback(
          node,
          key,
          definition,
          slot,
          diag(
            "info",
            "parameter.driven",
            `Parameter "${key}" is driven by channel "${binding.channel}", which is not attached; the retained value is in effect.`,
            node.id,
          ),
        );
      }
      /*
       * T628 (§V109, §V125): a channel delivers NUMBERS (an LFO, an audio feature), and
       * a pulse or boolean armed by one follows the SAME ≠0 rule an expression result
       * does — `coerceExpressionResult` is that rule's one home. Without this, a driven
       * pulse hit the boolean-trigger manifest check, fell back to its retained static
       * (always disarmed, §V124) and NEVER fired: an LFO wired to a reset was a wire
       * that did nothing, every unit suite green.
       */
      const armedKinds = definition.type === "pulse" || definition.type === "boolean";
      const value =
        armedKinds && typeof supplied === "number" && Number.isFinite(supplied)
          ? supplied !== 0
          : supplied;
      /*
       * B155 — a driven number PINS into its declared range, exactly as an expression
       * result does (T368), and for a harder reason: an expression's overshoot is
       * authored text the author can amend, but a channel's overshoot is a LIVE SIGNAL
       * (an audio band grazing its bound at a peak is the signal working, not a wrong
       * document). Before this, the overshoot went to `checkAgainstManifest` raw and
       * came back an ERROR — which snapped the value to the retained fallback, and,
       * because a structural compile resolves with the app's live channel resolver,
       * turned `plan.ok` false and blacked out the whole document whenever the compile
       * happened to land on a peak (E43: `gd1:high` at 1.06 on a 0…1 `amount`).
       * Validation of a document must not depend on what the audio was doing at the
       * instant of the compile.
       */
      const pinned =
        definition.type === "number" && typeof value === "number" && Number.isFinite(value)
          ? clampToDeclared(value, definition)
          : { value, clamped: null };
      const checked = checkAgainstManifest(key, definition, pinned.value, node);
      if (checked.diagnostic !== null) return fallback(node, key, definition, slot, checked.diagnostic);
      return {
        value: checked.value,
        mode: "driven",
        source: "driven",
        driven: true,
        diagnostic:
          pinned.clamped === null
            ? null
            : diag(
                "warning",
                "parameter.driven.clamped",
                `Parameter "${key}" is driven by channel "${binding.channel}", which produced ${round4(pinned.clamped.produced)}, outside its range ${describeBounds(definition)}; the value in effect is clamped to ${pinned.clamped.limit}.`,
                node.id,
                "Scale or offset the channel upstream if the clamp is not the intent.",
              ),
      };
    }

    case "map": {
      // T286 (§V287): a map has NO CPU value — it changes what the CONSUMER compiles.
      // Evaluation gets the retained static (§V108's corner-square, so the inspector,
      // the zero-frame compile and every non-point consumer keep working), the mapping
      // travels as DATA in `ResolvedParameters.maps`, and there is NO diagnostic here:
      // a mapped parameter is a normal state, and the consumer that cannot honour it
      // is the one that says so, by name, at compile (§V288).
      const retained = staticBindingValue(slot) ?? defaultParameterValue(definition);
      const checked = checkAgainstManifest(key, definition, retained, node);
      context.maps?.set(key, {
        attribute: binding.attribute,
        ...(binding.channel === undefined ? {} : { channel: binding.channel }),
        ...(binding.port === undefined ? {} : { port: binding.port }),
      });
      return { value: checked.value, mode: "map", source: "static", driven: false, diagnostic: null };
    }

    default: {
      const never: never = binding;
      void never;
      return fallback(
        node,
        key,
        definition,
        slot,
        diag("warning", "parameter.slot.unknown", `Parameter "${key}" uses an unknown mode.`, node.id),
      );
    }
  }
}

/** The inverse of `srgbToLinear`: linear light → a display-encoded channel. */
function linearToSrgb(channel: number): number {
  const c = clamp01(channel);
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}

/** `a` at 0, `b` at 1 — written so both ends are EXACT, which `a + (b - a) * t` is not. */
const mix = (a: number, b: number, t: number): number => a * (1 - t) + b * t;

const isNumberTuple = (value: unknown): value is readonly number[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "number" && Number.isFinite(entry));

/**
 * T1497b — one step of the fold: `a` blended toward `b` by `t`, or `undefined` when this
 * parameter type has no in-between and the change is a CUT (the design doc §5.3).
 *
 * Numbers, vectors and colours blend. A `space: "display"` colour blends in LINEAR light —
 * the working space evaluation decodes to (§V56) — and is handed back display-encoded,
 * because everything below this point is in stored space and `evaluationValue` decodes
 * exactly once on the way out; blending the picker's numbers instead would put a dark
 * band through the middle of every colour fade. Alpha is coverage and is never encoded.
 */
function blendValues(
  definition: ParameterDefinition,
  a: ParameterValue,
  b: ParameterValue,
  t: number,
): ParameterValue | undefined {
  if (definition.type === "number") {
    return typeof a === "number" && typeof b === "number" ? mix(a, b, t) : undefined;
  }
  if (definition.type === "vector") {
    if (!isNumberTuple(a) || !isNumberTuple(b) || a.length !== b.length) return undefined;
    return a.map((entry, index) => mix(entry, b[index] as number, t));
  }
  if (definition.type === "color") {
    if (!isNumberTuple(a) || !isNumberTuple(b) || a.length !== 4 || b.length !== 4) return undefined;
    if (definition.space !== "display") return a.map((entry, index) => mix(entry, b[index] as number, t));
    const light = (index: number): number =>
      linearToSrgb(mix(srgbToLinear(a[index] as number), srgbToLinear(b[index] as number), t));
    return [light(0), light(1), light(2), mix(a[3] as number, b[3] as number, t)];
  }
  return undefined;
}

/**
 * T1497b — WHAT ONE STORED KEY IS WORTH AT A FRAME, preset morphs included.
 *
 * Every read of a stored key comes through here rather than through `resolveSlot`
 * directly — the bare key, a compound's base, each of its component slots, and a sibling
 * read by a bind — so a morphing value is the same number to all of them (§V109).
 *
 * The fold is the design doc's §5.3, verbatim: start from the OLDEST running record's
 * `from` slot and blend through the records in order,
 * `V = blend(V, resolve(to_i), progress_i)`. Both ends are RESOLVED, at this frame, by the
 * same `resolveSlot` everything else uses — so an end that is an expression keeps
 * moving through the fade, and a second recall mid-fade starts from the value the first
 * had reached on screen, with no jump. The newest step's `to` is the slot the document
 * stores, so its resolution is the settled one and is not computed twice.
 *
 * A step that cannot blend (a type with no in-between, an end that did not resolve to the
 * shape the parameter wants, a blend the manifest refuses) leaves the settled value in
 * effect: the document already holds the destination, so falling back IS the cut.
 */
function resolveStoredAt(
  context: ResolveContext,
  key: string,
  definition: ParameterDefinition,
  stored: StoredParameter | undefined,
): StoredResolution {
  const settled = resolveSlot(context, key, definition, stored);
  const { frame, morphs } = context.options;
  if (frame === undefined || morphs === undefined) return settled;
  const steps = morphs.stepsAt(context.node.id, key, frame);
  if (steps === undefined || steps.length === 0) return settled;

  // The ends are resolved for their VALUE only: a `from` slot in map mode must not file a
  // mapping for a parameter that is no longer mapped.
  const ends: ResolveContext = { node: context.node, options: context.options, visited: context.visited };
  let value: ParameterValue | undefined = resolveSlot(ends, key, definition, (steps[0] as ParameterMorphStep).from).value;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as ParameterMorphStep;
    // T1508b: a timed step's end is the CUE's, never the stored slot, so it is resolved; and
    // a timed step that has arrived IS its end — exactly, with no `mix(a, b, 1)` rounding —
    // which is also how a type with no in-between (an enum, a string) cuts at its cue.
    const target =
      index === steps.length - 1 && step.timed !== true ? settled.value : resolveSlot(ends, key, definition, step.to).value;
    value = step.timed === true && step.progress >= 1 ? target : blendValues(definition, value, target, step.progress);
    if (value === undefined) return settled;
  }
  if (validateParameterValue(key, definition, value, context.node.id) !== null) return settled;
  return { ...settled, value, source: "driven", driven: true };
}

/**
 * A bind ref, resolved. `parent.*` goes through the injected resolver (§V81); anything
 * else is a sibling parameter on the same node — bare (`radius`, `color`) or a
 * component (`color.r`) — resolved through the SAME effective-value path, so a bind
 * reads what the inspector shows, expression siblings included.
 */
function resolveBindRef(
  context: ResolveContext,
  key: string,
  definition: ParameterDefinition,
  ref: string,
): KindedBindLookup {
  void definition;
  if (ref.startsWith("parent.")) {
    const resolver = context.options.parentBind;
    if (resolver === undefined) {
      return { ok: false, kind: "unavailable", message: "no parent scope is attached to this resolution (§V81)." };
    }
    const found = resolver(ref);
    return found.ok ? found : { ...found, kind: found.kind ?? "unreadable" };
  }

  const schema = context.options.schema;
  if (schema === undefined) {
    return { ok: false, kind: "unavailable", message: "the sibling schema is unavailable in this resolution." };
  }

  if (Object.hasOwn(schema, ref)) {
    if (ref === key) return { ok: false, kind: "unreadable", message: "a parameter cannot bind to itself." };
    const target = resolveEffective(context, ref, schema[ref] as ParameterDefinition);
    if (!target.ok) return target;
    return target;
  }

  const parsed = parseComponentKey(ref);
  if (parsed !== null && Object.hasOwn(schema, parsed.base)) {
    const baseDefinition = schema[parsed.base] as ParameterDefinition;
    const names = componentNamesFor(baseDefinition);
    const index = names?.indexOf(parsed.component) ?? -1;
    if (names === null || index < 0) {
      return {
        ok: false,
        kind: "unreadable",
        message: `"${parsed.base}" has no component "${parsed.component}"${
          names === null ? "" : ` (it has ${names.join(", ")})`
        }.`,
      };
    }
    const target = resolveEffective(context, parsed.base, baseDefinition);
    if (!target.ok) return target;
    const tuple = target.value;
    const component = Array.isArray(tuple) ? tuple[index] : undefined;
    if (typeof component !== "number") {
      return { ok: false, kind: "unreadable", message: `"${parsed.base}" did not resolve to a numeric tuple.` };
    }
    return { ok: true, value: component };
  }

  const known = Object.keys(schema).sort();
  const crossNode = crossNodeRemedy(context, schema, ref);
  const near = nearestSpelling(ref, known);
  return {
    ok: false,
    kind: "unreadable",
    message: `it names no parameter on this node${
      known.length === 0 ? "" : ` (it has ${known.join(", ")})`
    }.${crossNode === null ? "" : ` ${crossNode}`}`,
    ...(near === null ? {} : { suggestion: `Nearest: "${near}".` }),
  };
}

/**
 * T1207 — the mode whose name reads like "connect to a source" and means the opposite.
 *
 * `bind` names another parameter IN SCOPE: a sibling on this node, or `parent.blur`
 * (§V81). A CROSS-NODE reference is `expression` mode, `op('constant1').par.value`. An
 * agent handed a dotted `node.param` pair picks `bind` on the name alone — the owner
 * watched one do it — and the message it got back said only what the node HAS, which
 * answers "what did I get wrong" and not "what do I write instead".
 *
 * So a ref SHAPED like a node reference names the exact replacement, in the caller's own
 * text. This beats a document on reach: it arrives at the moment of the mistake, to every
 * agent (MCP, WebMCP, the next one) and to the human reading the same string in the
 * inspector's mode panel, which rendered `diagnostic.message` and nothing else when this was
 * written (it shows the suggestion beside it since §T1641b).
 *
 * WHICH namespace is PROBED, never guessed. `par` and `chan` are both real (T316, T901)
 * and neither is right for every node: `constant1.value` is a parameter AND a published
 * channel, while `lfo1.value` is only a channel. The reader is the same one the
 * expression would use, so a form named here is a form that resolves. Without a reader
 * (a caller that omits `nodes`) the general answer stands — every node has parameters,
 * only value nodes publish channels.
 */
function crossNodeRemedy(
  context: ResolveContext,
  schema: ParameterSchema,
  ref: string,
): string | null {
  const dot = ref.indexOf(".");
  if (dot <= 0 || dot === ref.length - 1) return null;
  const name = ref.slice(0, dot);
  const path = ref.slice(dot + 1);
  // A leading segment this node DECLARES is a component path (`color.r.x`), not a node
  // name, and the two must not be confused: `parent.*` never reaches here at all.
  if (Object.hasOwn(schema, name)) return null;
  if (!/^[A-Za-z_][\w-]*$/.test(name)) return null;
  if (!/^[A-Za-z_][\w.]*$/.test(path)) return null;

  const segments = path.split(".");
  const reader = context.options.nodes;
  const namespace =
    reader === undefined || reader(name, ["par", ...segments]).ok
      ? "par"
      : reader(name, ["chan", ...segments]).ok
        ? "chan"
        : "par";
  return `That is a NODE reference — use expression mode: op('${name}').${namespace}.${path}`;
}

/** Full effective value of a sibling, compound assembly included, cycle-guarded. */
function resolveEffective(
  context: ResolveContext,
  key: string,
  definition: ParameterDefinition,
): KindedBindLookup {
  if (context.visited.has(key)) {
    return {
      ok: false,
      kind: "cycle",
      message: `the bind chain is circular (through "${key}"); authoring should have refused it (§V110).`,
      suggestion: "Break the loop: one of these binds must become a static value or an expression (§V110).",
    };
  }
  context.visited.add(key);
  try {
    const names = componentNamesFor(definition);
    if (names === null) {
      const resolved = resolveStoredAt(context, key, definition, context.node.parameters[key]);
      return { ok: true, value: resolved.value };
    }
    const compound = resolveCompound(context, key, definition, names);
    return { ok: true, value: compound.value };
  } finally {
    context.visited.delete(key);
  }
}

interface CompoundResolution extends StoredResolution {
  components: readonly ResolvedComponent[];
}

/**
 * Compound assembly (§V113): the bare key supplies the base tuple, then every stored
 * component slot overrides its channel. `color.g` carrying an expression while r, b, a
 * stay put is exactly this loop.
 */
function resolveCompound(
  context: ResolveContext,
  key: string,
  definition: ParameterDefinition,
  names: readonly string[],
): CompoundResolution {
  const base = resolveStoredAt(context, key, definition, context.node.parameters[key]);
  const assembled: number[] = Array.isArray(base.value)
    ? [...(base.value as readonly number[])]
    : (defaultParameterValue(definition) as readonly number[]).slice();

  const components: ResolvedComponent[] = [];
  let driven = base.driven;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index] as string;
    const storedComponent = context.node.parameters[componentKey(key, name)];
    if (storedComponent === undefined) {
      /*
       * T1524b — A CHANNEL WITH NO SLOT OF ITS OWN CAN STILL BE FADING. Inside a component
       * a compound published per component (`tint.r` on the instance) arrives ASSEMBLED on
       * the internal parameter (§V80), so the channel a recall moved has no slot here to
       * ask about — and its morph is indexed under this component key all the same
       * (`morph-index.ts`). The channel the base holds is its settled value, and the fade
       * is the same fold every stored key goes through; with no step it is not entered.
       */
      const held = assembled[index] ?? 0;
      const { frame, morphs } = context.options;
      const faded =
        frame !== undefined && morphs?.stepsAt(context.node.id, componentKey(key, name), frame) !== undefined
          ? resolveStoredAt(context, componentKey(key, name), componentDefinition(definition, name, index), held)
          : null;
      const value = faded !== null && typeof faded.value === "number" ? faded.value : held;
      assembled[index] = value;
      driven = driven || faded?.driven === true;
      components.push({
        name,
        mode: base.mode,
        value,
        slot: undefined,
        diagnostic: null,
      });
      continue;
    }
    const resolved = resolveStoredAt(
      context,
      componentKey(key, name),
      componentDefinition(definition, name, index),
      storedComponent,
    );
    const value = typeof resolved.value === "number" ? resolved.value : (assembled[index] ?? 0);
    assembled[index] = value;
    driven = driven || resolved.driven;
    components.push({
      name,
      mode: resolved.mode,
      value,
      slot: isParameterSlot(storedComponent) ? storedComponent : undefined,
      diagnostic: resolved.diagnostic,
    });
  }

  return { ...base, value: assembled, driven, components };
}

/**
 * One parameter, through the one read path (§V61). §T1557b: `read` is required and comes from
 * `parameterReadOptions` (or is `STORED_READ`, spread with the sibling schema).
 */
export function resolveParameter(
  node: GraphNode,
  key: string,
  definition: ParameterDefinition,
  read: ParameterRead,
): ResolvedParameter {
  return resolveOne(node, key, definition, read);
}

function resolveOne(
  node: GraphNode,
  key: string,
  definition: ParameterDefinition,
  options: ResolveParametersOptions,
  /** T286: shared collector for map-mode bindings, threaded by resolveParameterSchema. */
  maps?: Map<string, ParameterMapBinding>,
): ResolvedParameter {
  const stored = node.parameters[key];
  const driver = options.drivers?.[key];

  if (driver !== undefined) {
    const driven = driver({
      node,
      key,
      definition,
      frame: options.frame,
    });
    if (driven !== undefined) {
      // A driver's output is still checked against the manifest: a bad driver must not
      // put a value in the graph the schema would have refused.
      const checked = checkAgainstManifest(key, definition, driven, node);
      return {
        key,
        definition,
        value: checked.value,
        stored,
        source: "driven",
        mode: "static",
        slot: isParameterSlot(stored) ? stored : undefined,
        driven: true,
        diagnostic: checked.diagnostic,
      };
    }
  }

  const context: ResolveContext = { node, options, visited: new Set([key]), ...(maps === undefined ? {} : { maps }) };
  const names = componentNamesFor(definition);

  if (names === null) {
    const resolved = resolveStoredAt(context, key, definition, stored);
    return {
      key,
      definition,
      value: resolved.value,
      stored,
      source: resolved.source,
      mode: resolved.mode,
      slot: isParameterSlot(stored) ? stored : undefined,
      driven: resolved.driven,
      diagnostic: resolved.diagnostic,
    };
  }

  const compound = resolveCompound(context, key, definition, names);
  return {
    key,
    definition,
    value: compound.value,
    stored,
    source: compound.source,
    mode: compound.mode,
    slot: isParameterSlot(stored) ? stored : undefined,
    driven: compound.driven,
    components: compound.components,
    diagnostic: compound.diagnostic,
  };
}

/**
 * Effective parameters for a bare schema, in manifest order.
 *
 * Takes a `ParameterSchema` rather than a `NodeDefinition` because a component
 * instance's parameter page is the component's PUBLISHED definitions, which exist
 * before any node manifest does (§V80) — and one resolver is the point.
 */
export function resolveParameterSchema(node: GraphNode, schema: ParameterSchema, read: ParameterRead): ResolvedParameters {
  return resolveSchemaWith(node, schema, read);
}

/**
 * §T1557b — the storage read of a bare schema (`STORED_READ`): a component's published page
 * as the document holds it, for a detach that writes it back.
 */
export function resolveStoredSchema(node: GraphNode, schema: ParameterSchema, extras: ResolveExtras = {}): ResolvedParameters {
  return resolveSchemaWith(node, schema, { ...STORED_READ, ...extras });
}

function resolveSchemaWith(
  node: GraphNode,
  schema: ParameterSchema,
  options: ResolveParametersOptions,
): ResolvedParameters {
  const entries: ResolvedParameter[] = [];
  const values: Record<string, ParameterValue> = {};
  const diagnostics: RuntimeDiagnostic[] = [];
  const maps = new Map<string, ParameterMapBinding>();
  const withSchema: ResolveParametersOptions =
    options.schema === undefined ? { ...options, schema } : options;

  for (const [key, parameter] of Object.entries(schema)) {
    const resolved = resolveOne(node, key, parameter, withSchema, maps);
    entries.push(resolved);
    values[key] = evaluationValue(parameter, resolved.value);
    if (resolved.diagnostic !== null) diagnostics.push(resolved.diagnostic);
    for (const component of resolved.components ?? []) {
      if (component.diagnostic !== null) diagnostics.push(component.diagnostic);
    }
  }

  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  return {
    entries,
    get: (key: string) => byKey.get(key),
    values,
    maps: Object.fromEntries(maps),
    diagnostics,
  };
}

/**
 * Anything that can answer "what parameters does this node type have" — a `NodeDefinition`,
 * or one of the duck-typed registries a module declares when all it needs is the schema
 * (`pulse.ts`'s `SchemaSource`). Structural on purpose: §T903's funnel is only closed if the
 * consumers that never named `NodeDefinition` can reach it too, and one of them (`pulse.ts`)
 * was invisible to the first census FOR EXACTLY THAT REASON.
 */
/** T2008b: `effectiveParameterSchema`'s answer per frozen stored record and definition. */
const SCHEMA_OF_FROZEN = new WeakMap<Readonly<Record<string, unknown>>, WeakMap<ParameterSchemaSource, ParameterSchema>>();

export interface ParameterSchemaSource {
  readonly parameters: ParameterSchema;
  parametersFor?(stored: Readonly<Record<string, unknown>>): ParameterSchema;
  /** §T1674b: what the parameters compose to, read as `op('name').chan.<c>` by the one reader. */
  readonly parameterChannels?: NodeDefinition["parameterChannels"];
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════════
 * THE ONE WAY TO A NODE'S PARAMETER SCHEMA (§T903, §V814)
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * The schema THIS node instance carries (T880). For almost every node it is the type's
 * static `parameters`; a `customWgsl` derives it from its own stored `source` (its shader's
 * `struct Params`), so a node's controls follow its shader. The static schema is the fallback
 * for every node without the hook and for the type-only contexts (palette, a fresh drop).
 *
 * WHY THIS IS A FUNNEL AND NOT A CONVENIENCE. §T880 threaded the reflected schema into the
 * paths it thought of (resolution). §B166 found the WRITE paths, still on the static schema,
 * and every reflected control rendered correctly and refused every edit. §B167 found the
 * ENUMERATING ones — the authorability gate and the agent's node description — and E46's
 * seven knobs were reported as unknown parameters by the very test that certifies an example
 * is reproducible. Three rounds, each one a list someone happened to think of.
 *
 * So the rule is now mechanical rather than remembered: **if you have a node in hand, its
 * schema comes from here.** `src/tests/guardrails/effective-schema-closure.test.ts` reads the
 * whole repo through the TypeScript checker and fails on any other read, so a fourth surface
 * cannot be discovered by a user. A reader that legitimately wants the DECLARED schema (the
 * catalogue, the palette, a manifest audit — contexts with no instance to reflect from) is
 * named in that test's ledger with its reason.
 */
export function effectiveParameterSchema(
  definition: ParameterSchemaSource | undefined,
  stored: Readonly<Record<string, unknown>>,
): ParameterSchema {
  const declared = definition?.parameters ?? {};
  const reflect = definition?.parametersFor;
  if (definition === undefined || reflect === undefined) return declared;
  // T2008b: a FROZEN record (every node the store hands out) cannot change, and a schema is
  // the definition's pure function of it, so it is reflected once. A point kernel's reflects
  // its WGSL, and a flattening asked it of every node of every revision: 2.8 ms of a 3.6 ms
  // flattening on the pom-pom show (2026-12-03). A record that may still change (an immer
  // draft, a copy being built) is asked every time, as before.
  if (!Object.isFrozen(stored)) return reflect.call(definition, stored) ?? declared;
  let byDefinition = SCHEMA_OF_FROZEN.get(stored);
  if (byDefinition === undefined) {
    byDefinition = new WeakMap();
    SCHEMA_OF_FROZEN.set(stored, byDefinition);
  }
  let schema = byDefinition.get(definition);
  if (schema === undefined) {
    schema = reflect.call(definition, stored) ?? declared;
    byDefinition.set(definition, schema);
  }
  return schema;
}

/**
 * Effective parameters of a node, in manifest order. An unknown node type (§V10
 * placeholder) resolves to nothing rather than guessing a schema.
 */
export function resolveParameters(node: GraphNode, definition: NodeDefinition | undefined, read: ParameterRead): ResolvedParameters {
  return resolveSchemaWith(node, effectiveParameterSchema(definition, node.parameters), read);
}

/**
 * §T1557b — THE STORAGE READ of a node (`STORED_READ`): what the document says, with no
 * frame, no channels, no cross-node reader and no morphs. For the reads that want the
 * document on purpose — a command locating a slot, a classification memoized per document
 * revision, a detach. An EVALUATION read (what is on screen, what the plan renders) goes
 * through `parameterReadOptions` instead; the design doc's table records which is which.
 */
export function resolveStored(node: GraphNode, definition: NodeDefinition | undefined, extras: ResolveExtras = {}): ResolvedParameters {
  return resolveSchemaWith(node, effectiveParameterSchema(definition, node.parameters), { ...STORED_READ, ...extras });
}
