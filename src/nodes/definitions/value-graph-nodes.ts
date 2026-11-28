import type {
  CompiledNodeDescription,
  NodeDefinition,
  StatefulDeclaration,
  ValueChannels,
  ValueEvaluateContext,
} from "../../domain/types/node-definition.ts";
import type { NumberParameter, ParameterSchema, ParameterValue } from "../../domain/types/parameters.ts";
import { parseChannelPatterns, selectChannels } from "../../domain/channels/channel-patterns.ts";
import { VALUE_PORT } from "./common-ports.ts";
import { resolveSwitchBlend, resolveSwitchIndex, switchParametersFor } from "./switch.ts";
import { cycleHash } from "./values.ts";

/**
 * The CHOP set (T275-T277, §V179): value-graph stages, wired `mouse1 → lag1 → param`.
 *
 * All CPU-side, all per frame, all deterministic (§V143): frame + inputs + params +
 * state in, numbers out. The stateful ones (Slope, Trigger, Lag, Filter) declare
 * `stateful` (§V181): unskippable under §V155 — a skipped smoothing stage does not go
 * stale, it DIVERGES — and their state ties them to §V170's seek rules; it clears on
 * transport reset. Channel bags flow through per channel, so a Lag on a Mouse smooths
 * x and y independently with nothing configured.
 */

export { VALUE_PORT } from "./common-ports.ts";

const noPasses = (): CompiledNodeDescription => ({ passes: [] });

/** §V181: value-graph state resets with the transport, replays deterministically. */
const VALUE_STATEFUL: StatefulDeclaration = {
  reset: true,
  deterministicReplay: true,
  checkpoint: false,
  randomAccess: false,
};

const num = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

/** Applies `map` to every channel of `bag` — the per-channel convention of the set. */
function mapChannels(bag: ValueChannels, map: (value: number, name: string) => number): ValueChannels {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(bag)) out[name] = map(value, name);
  return out;
}

/**
 * §V146 for T991's range bounds: they are live controls in every operation and mean
 * something in exactly one, and a control that silently does nothing is worse than one
 * that is not there. Inactive is not disabled — the value stays editable, so setting a
 * range before switching the operation on stays a normal way to work.
 */
const rangeOnly = (values: Readonly<Record<string, ParameterValue>>): string | null =>
  values["operation"] === "range" ? null : "Only the Range operation reads this.";

/** T275 — Mouse (§V182): the SAME pointer the shaders read, never a second listener. */
export const mouseNode: NodeDefinition = {
  type: "mouse",
  version: 1,
  title: "Mouse",
  category: "value",
  description: "The pointer as channels: x, y (0..1, the shared-frame convention) and buttons. Wire it, lag it, drive with it. CLOCKLESS (§V436): it reports where the cursor is, so a timeline loop passes straight through it.",
  tags: ["value", "input", "pointer", "mouse"],
  inputs: [],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {},
  valueEvaluate: ({ pointer }) => ({
    x: pointer?.x ?? 0,
    y: pointer?.y ?? 0,
    buttons: pointer?.buttons ?? 0,
  }),
  /*
   * x and y only. `buttons` is a BITMASK (PointerEvent's, unchanged), so it is neither a
   * boolean nor a range with a top — declaring it either way would put a confident scale
   * under a number that does not have one, and the observed lane says what it is instead.
   */
  valueChannelMeta: {
    x: { kind: "bounded", low: 0, high: 1 },
    y: { kind: "bounded", low: 0, high: 1 },
  },
  compile: noPasses,
};

/**
 * T1348b — the five bounds of a re-range, ONE definition for Math's Range operation and
 * the Range node (§V316: one vocabulary). `outside` defaults differently on the two, and
 * that is the one deliberate difference: Math extrapolates because a map is arithmetic and
 * a clip would be a second operation hiding in the first (T991); Range CLAMPS because it is
 * the calibration node — its job is to put the sliver of range a signal actually occupies
 * onto 0..1, and what it drives has walls. `inactiveWhen` is Math's "only Range reads
 * this"; the Range node has no other operation, so it passes none.
 */
function rangeParameters(options: {
  readonly outside: "extrapolate" | "clamp";
  readonly inactiveWhen?: (values: Readonly<Record<string, ParameterValue>>) => string | null;
}): ParameterSchema {
  const inactive = options.inactiveWhen === undefined ? {} : { inactiveWhen: options.inactiveWhen };
  return {
    /*
     * §V107: every one of these is a full parameter and therefore takes every mode. That
     * is the point rather than a side effect — `From High` bound to `op('audio1').chan.peak`
     * is auto-gain, and a static-only bound could not express it.
     */
    fromLow: { type: "number", label: "From Low", group: "Range", default: 0, description: "The input value that maps onto To Low.", ...inactive },
    fromHigh: {
      type: "number",
      label: "From High",
      group: "Range",
      default: 1,
      description: "The input value that maps onto To High; equal to From Low, every input maps to To Low.",
      ...inactive,
    },
    toLow: { type: "number", label: "To Low", group: "Range", default: 0, description: "What From Low becomes.", ...inactive },
    toHigh: { type: "number", label: "To High", group: "Range", default: 1, description: "What From High becomes.", ...inactive },
    outside: {
      type: "enum",
      label: "Outside",
      group: "Range",
      default: options.outside,
      options: [
        { value: "extrapolate", label: "Extrapolate" },
        { value: "clamp", label: "Clamp" },
      ],
      description: "Extrapolate carries a value from outside the input range on past the output range; Clamp pins it to the output range.",
      ...inactive,
    },
  };
}

/** The re-range itself, per channel — Math's Range operation and the Range node share it (T1348b). */
function rerange(bag: ValueChannels, values: Readonly<Record<string, ParameterValue>>): ValueChannels {
  const fromLow = num(values["fromLow"], 0);
  const span = num(values["fromHigh"], 1) - fromLow;
  const toLow = num(values["toLow"], 0);
  const reach = num(values["toHigh"], 1) - toLow;
  // The degenerate span, decided once and above the loop: no input distinguishes
  // itself from any other, so there is nothing per channel left to compute.
  if (span === 0) return mapChannels(bag, () => toLow);
  const clamps = values["outside"] === "clamp";
  return mapChannels(bag, (value) => {
    const position = (value - fromLow) / span;
    // Clamped on the 0..1 POSITION rather than on the output: an inverted range
    // (From Low above From High, or To Low above To High) is a legitimate way to
    // write a reversal, and clamping the output would need to know which end was
    // which. The position always runs low-to-high whichever way the bounds do.
    const held = clamps ? Math.min(1, Math.max(0, position)) : position;
    return toLow + held * reach;
  });
}

/**
 * T991 — RE-RANGE, the join between an external signal and a manifest.
 *
 * A MIDI CC arrives 0..1, an OSC value arrives in whatever the sender chose, a Lag's
 * output is in whatever unit its input was — and every one of them lands on a parameter
 * with its own declared bounds. Written with the operations that already existed, that
 * is `(x - inLow) / (inHigh - inLow) * (outHigh - outLow) + outLow`: four chained nodes
 * for the single most reached-for value operation there is. TD's Math CHOP has it as a
 * section of the same node, and so does this one.
 *
 * ## Outside the input range is a CHOICE, never a guess
 *
 * A value past `From High` is a real case, not a hypothetical: that is exactly what an
 * external signal does the first time someone turns the knob past where they turned it
 * while calibrating. Clamping loses it silently; extrapolating amplifies it silently.
 * Both are defensible and neither is safe to assume, so `outside` names which is
 * happening and the parameter's own description says it in the panel.
 *
 * EXTRAPOLATE is the default, for three reasons and not for symmetry: it is TD's Math
 * CHOP behaviour, so the idiom carries over unaltered; it is the only one of the two
 * that loses nothing, and `valueLimit` already exists to clamp AFTER a re-range whereas
 * nothing can un-clamp; and a clamping default would make this node quietly do
 * `valueLimit`'s job, which is the two-nodes-one-behaviour shape §V316 warns about.
 *
 * ## A degenerate input range
 *
 * `From Low == From High` is a divide by zero, and it is a REAL input — it is what an
 * un-calibrated range looks like before the user has touched it, and it is what
 * `From High` passes through on its way from 1 to 0 while being dragged. An input span
 * of zero carries NO information: every possible input maps to the same output, so the
 * only question is which one. It answers `To Low` — a finite, deterministic number at
 * the named end of the declared output range — rather than `Infinity`, `NaN`, or the
 * input passed through unchanged. The last is the tempting one and it is the worst: it
 * would make a mis-set range look like a working wire.
 */
export const valueMathNode: NodeDefinition = {
  type: "valueMath",
  version: 1,
  title: "Math",
  category: "value",
  description: "Per-channel arithmetic: input (op) operand, or Range to re-map each channel from one span onto another. The operand is the b input's matching channel, else its value, else the constant. CLOCKLESS (§V436): it reads no clock, so whatever its inputs do across a timeline loop, it does.",
  tags: ["value", "math", "chop", "range", "remap"],
  inputs: [
    { id: "a", label: "A", type: VALUE_PORT },
    { id: "b", label: "B", type: VALUE_PORT, optional: true },
  ],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    operation: {
      type: "enum",
      label: "Operation",
      default: "add",
      options: [
        { value: "add", label: "Add" },
        { value: "subtract", label: "Subtract" },
        { value: "multiply", label: "Multiply" },
        { value: "divide", label: "Divide" },
        { value: "minimum", label: "Minimum" },
        { value: "maximum", label: "Maximum" },
        // T991. APPENDED, never inserted, and `default` is untouched (§V831): an option
        // added to the end of a list cannot change what any stored document resolves to.
        { value: "range", label: "Range" },
      ],
    },
    operand: {
      type: "number",
      label: "Operand",
      default: 1,
      inactiveWhen: (values) =>
        values["operation"] === "range" ? "Range reads the four bounds, not the operand." : null,
    },
    /*
     * §V107: every one of these is a full parameter and therefore takes every mode. That
     * is the point rather than a side effect — `From High` bound to `op('audio1').chan.peak`
     * is auto-gain, and a static-only bound could not express it.
     */
    ...rangeParameters({ outside: "extrapolate", inactiveWhen: rangeOnly }),
  },
  valueEvaluate: ({ inputs, values }) => {
    const a = inputs["a"] ?? {};
    const b = inputs["b"];

    if (values["operation"] === "range") return rerange(a, values);

    const fallback = num(values["operand"], 1);
    const operate = (left: number, right: number): number => {
      switch (values["operation"]) {
        case "subtract":
          return left - right;
        case "multiply":
          return left * right;
        case "divide":
          return right === 0 ? 0 : left / right;
        case "minimum":
          return Math.min(left, right);
        case "maximum":
          return Math.max(left, right);
        default:
          return left + right;
      }
    };
    return mapChannels(a, (value, name) => operate(value, b?.[name] ?? b?.["value"] ?? fallback));
  },
  /**
   * T735: arithmetic against a constant does not change how often the signal repeats, so
   * a Math fed by an LFO has the LFO's period and can draw its whole cycle. These were
   * exactly the nodes the owner watched jank — the history plot's 2 s window over a 16-91 s
   * cycle refit its axis ~200 times a minute while the signal did nothing.
   *
   * Honest where it is not: with BOTH inputs wired to different periods the output repeats
   * on their common multiple, not on either. The chain resolver refuses that case rather
   * than drawing one period's worth of a curve that does not close, and such a node keeps
   * the history plot.
   */
  plotPeriodFollowsInputs: true,
  compile: noPasses,
};

/** T276 — Limit: clamp every channel. (The TOP of the same name clamps pixels; this is its CHOP twin.) */
export const valueLimitNode: NodeDefinition = {
  type: "valueLimit",
  version: 1,
  title: "Limit",
  category: "value",
  description: "Clamps every channel between minimum and maximum. CLOCKLESS (§V436): it reads no clock, so whatever its input does across a timeline loop, it does.",
  tags: ["value", "clamp", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    minimum: { type: "number", label: "Minimum", default: 0 },
    maximum: { type: "number", label: "Maximum", default: 1 },
  },
  valueEvaluate: ({ inputs, values }) => {
    const lo = num(values["minimum"], 0);
    const hi = num(values["maximum"], 1);
    return mapChannels(inputs["in"] ?? {}, (value) => Math.min(hi, Math.max(lo, value)));
  },
  /** T735: clamping is per-sample and stateless, so the period passes straight through. */
  plotPeriodFollowsInputs: true,
  compile: noPasses,
};

/**
 * T276 — Slope: per-channel derivative, per second. Stateful (previous frame's bag).
 *
 * Prefixed under §V194 like Math, Limit and Filter: the image catalogue has its own Slope
 * (T284, the derivative of an IMAGE) and type strings are one flat namespace across
 * families. This one shipped first and unprefixed only because the collision had not
 * arrived yet; TD tells the two apart by the CHOP/TOP suffix, and we have no such thing.
 */
export const valueSlopeNode: NodeDefinition = {
  type: "valueSlope",
  version: 1,
  title: "Slope",
  category: "value",
  description:
    "Rate of change per second, per channel. Zero on the first frame and when time stands still. DELTA-DRIVEN (§V436): it reads the frame STEP, never a clock position, so a timeline loop passes through it without a discontinuity — the step across a lap is a real one (T464).",
  tags: ["value", "derivative", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {},
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, frame, state }) => {
    const bag = inputs["in"] ?? {};
    const previous = (state["previous"] ?? {}) as Record<string, number>;
    const out = mapChannels(bag, (value, name) => {
      const before = previous[name];
      return before === undefined || frame.deltaSeconds <= 0 ? 0 : (value - before) / frame.deltaSeconds;
    });
    state["previous"] = { ...bag };
    return out;
  },
  compile: noPasses,
};

/** T276 — Trigger: 1 for the single frame a channel crosses the threshold upward. */
export const valueTriggerNode: NodeDefinition = {
  type: "valueTrigger",
  version: 1,
  title: "Trigger",
  category: "value",
  description:
    "Emits 1 on the frame a channel rises past the threshold, 0 otherwise. A pulse, not a level. CLOCKLESS (§V436): it compares this frame's value to last frame's and reads no clock at all, so a timeline loop cannot make it fire or miss.",
  tags: ["value", "pulse", "threshold", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    threshold: { type: "number", label: "Threshold", default: 0.5 },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, values, state }) => {
    const threshold = num(values["threshold"], 0.5);
    const above = (state["above"] ?? {}) as Record<string, boolean>;
    const out = mapChannels(inputs["in"] ?? {}, (value, name) => {
      const wasAbove = above[name] === true;
      const isAbove = value >= threshold;
      above[name] = isAbove;
      return isAbove && !wasAbove ? 1 : 0;
    });
    state["above"] = above;
    return out;
  },
  // "Emits 1 on the frame a channel rises past the threshold, 0 otherwise" — the
  // description's own words, declared so the body draws a pulse as a pulse. A curve of
  // this is a vertical smear and an auto-ranged bar of it is permanently full.
  valueChannelMeta: { "*": { kind: "boolean" } },
  compile: noPasses,
};

/**
 * The shared one-pole smoother of Lag and Filter: the state eases toward the input
 * with a per-frame coefficient derived from the time constant — frame-rate independent
 * BY DERIVATION, not by tuning, so 30fps offline and 60fps live converge identically.
 *
 * ── T814 — RELEASE RATIO, the asymmetry knob, and it is deliberately UNIT-FREE ──
 *
 * Lag and Filter are ONE smoother parameterised two ways, and the family only stays one
 * family if the second knob is the same knob on both. A pair of absolute times could not
 * be: Lag would grow an "attack seconds / release seconds" pair and Filter an "attack hz /
 * release hz" pair, which is two different parameters wearing one name, and the second one
 * would need a sentinel default ("0 means follow the other") that steals a meaningful
 * value. A RATIO multiplies whichever time constant the node already computed, so it means
 * exactly the same thing in both — and its neutral value is a real number rather than a
 * sentinel.
 *
 * 1 is symmetric (today, exactly). Above 1 the fall is slower than the rise: fast attack,
 * slow release, TD's Lag CHOP with Lag Up below Lag Down, and the envelope shape every
 * audio chain in this project hand-builds. Below 1 is the mirror — snap down, ease up.
 *
 * NO SECOND CLOCK (§V436/§V453). Direction is decided by comparing THIS frame's input to
 * the state the smoother already holds; nothing here reads a clock position, and the only
 * time this function has ever read stays `frame.deltaSeconds`. So both nodes remain
 * DELTA-DRIVEN with the ratio at any setting: a timeline lap carries a real step (T464)
 * and the held value crosses it untouched. Stated rather than assumed, because "it
 * obviously reads nothing" is how the LFO landed on the wrong clock (B98).
 *
 * IDENTITY AT THE DEFAULT IS EXACT, NOT APPROXIMATE. At ratio 1, `attack * 1 === attack`
 * in IEEE-754, so `release` is the same double as `attack`, `kFall` is the same double as
 * `kRise`, and the per-channel select below can only return the single `k` this function
 * computed before T814. A document that never sets the parameter is not merely close to
 * its old output, it is bit-for-bit that output (§V147: measured, in the report).
 */
function smooth(
  context: ValueEvaluateContext,
  secondsFor: (values: ValueEvaluateContext["values"]) => number,
): ValueChannels {
  const bag = context.inputs["in"] ?? {};
  const held = (context.state["held"] ?? {}) as Record<string, number>;
  const attack = Math.max(1e-6, secondsFor(context.values));
  const release = Math.max(1e-6, attack * Math.max(0, num(context.values["releaseRatio"], 1)));
  const kRise = 1 - Math.exp(-context.frame.deltaSeconds / attack);
  const kFall = 1 - Math.exp(-context.frame.deltaSeconds / release);
  const out = mapChannels(bag, (value, name) => {
    const current = held[name] ?? value; // first sight: start ON the input, no swoop-in
    const k = value > current ? kRise : kFall;
    const next = context.frame.deltaSeconds <= 0 ? current : current + (value - current) * k;
    held[name] = next;
    return next;
  });
  context.state["held"] = held;
  return out;
}

/**
 * T814 — the asymmetry knob, identical on both twins (see `smooth` for why it is a ratio).
 *
 * `step` is declared rather than derived, and that is B80/T648 rather than taste: a numeric
 * parameter that declares only a range hands one derived number to the drag rate, the
 * display decimals AND the commit grid at once, and this range would derive a grid that
 * cannot hold its own default.
 */
const RELEASE_RATIO_PARAMETER: NumberParameter = {
  type: "number",
  label: "Release Ratio",
  description:
    "Multiplies the smoothing time while a channel is FALLING. 1 smooths both directions alike, which is what this node has always done. Above 1 the fall is slower than the rise — fast attack, slow release, the envelope shape. Below 1 snaps down and eases up. Unitless on purpose: it means the same thing on Lag and on Filter.",
  default: 1,
  min: 0,
  // T823: the drag travel reaches 100, not 10. A peak-follower (5 ms attack, 500 ms
  // release) is ratio 100, and the depth is not cosmetic — the transient sag it removes is
  // 15.8% at 100 against 26.8% at 10 (T814's own measurement). `range: "floor"` always let
  // a typed or driven value go higher, but a component that PUBLISHES this parameter for the
  // user to drag needs the useful setting inside the travel, not past its end.
  // T1230: 1000, for the same reason one order up. A count channel is 1 for one frame, so
  // the pulse follower AudioAnalysis ships is a 1 ms attack — and its release is then the
  // ratio in milliseconds: 250 for a quarter-second tail, 1000 for a one-second swell.
  max: 1000,
  step: 0.01,
  range: "floor",
};

/** T277 — Lag: eases toward the input over `lag` seconds. T814 gave it the release ratio. */
export const valueLagNode: NodeDefinition = {
  type: "valueLag",
  version: 1,
  title: "Lag",
  category: "value",
  description:
    "Smooths every channel toward its input over the lag time. The classic mouse-follow feel. Release Ratio makes the fall slower than the rise (T814): at 1 both directions ease alike, above 1 it chases upward and settles back slowly — fast attack, slow release. DELTA-DRIVEN (§V436): the ease reads the frame STEP, not a clock position, so its held value survives a timeline loop intact rather than restarting, and the ratio adds no clock of its own — it compares this frame's input to the value already held.",
  tags: ["value", "smooth", "ease", "attack", "release", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    lag: {
      type: "number",
      label: "Lag",
      description: "The time a channel takes to ease toward its input. With Release Ratio above 1, this is the RISE time.",
      default: 0.25,
      min: 0,
      range: "floor",
      unit: "seconds",
    },
    releaseRatio: RELEASE_RATIO_PARAMETER,
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: (context) => smooth(context, (values) => num(values["lag"], 0.25)),
  compile: noPasses,
};

/**
 * T277 — Filter: the same smoother parameterised as a cutoff, for signal-shaped uses.
 *
 * T814 — MODE, and it is on THIS twin only, which is a judgement rather than an oversight.
 *
 * The high-pass is the residual of the low-pass this node already computes: `input − held`,
 * one subtraction, no second state and no second coefficient. What it gives you is
 * TRANSIENTS ONLY — the part of a signal the smoother could not keep up with, which is a
 * band's attack with its level removed, and there is no other way to say that in the value
 * graph today.
 *
 * WHY LAG DOES NOT GET IT. The release ratio is a property of the SMOOTHER, so it belongs
 * to both parameterisations of it or the family splits. A mode is a choice of what you TAP
 * OFF the smoother, and "Lag" names the tap: a Lag whose output is the residual is not
 * lagging anything, and the node's own title would stop describing it. Low-pass and
 * high-pass are filter words on a node parameterised in Hz, and a user who wants the
 * residual of a Lag can still take it — `in` to Lag, then Math in subtract mode with the
 * raw signal on B — which is exactly the wiring this mode saves on the Filter.
 *
 * The mode does not change the CLOCK: the subtraction is per-sample and reads nothing.
 * Both branches leave the node DELTA-DRIVEN (§V436).
 */
export const valueFilterNode: NodeDefinition = {
  type: "valueFilter",
  version: 1,
  title: "Filter",
  category: "value",
  description:
    "One-pole filter per channel, parameterised as a cutoff frequency. LOW-PASS keeps what changes slower than the cutoff; HIGH-PASS keeps what changes faster — the transients, with the level subtracted out. Release Ratio makes the fall slower than the rise (T814), the fast-attack/slow-release envelope shape. DELTA-DRIVEN (§V436), like Lag: the frame STEP sets the coefficient, so a timeline loop does not reset the filter state, and neither the mode nor the ratio reads a clock of its own.",
  tags: ["value", "lowpass", "highpass", "filter", "transient", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    cutoff: {
      type: "number",
      label: "Cutoff",
      description: "The corner frequency. Low-pass keeps what is slower than this; high-pass keeps what is faster.",
      default: 2,
      min: 0.01,
      max: 100,
      range: "floor",
      unit: "hz",
    },
    releaseRatio: RELEASE_RATIO_PARAMETER,
    mode: {
      type: "enum",
      label: "Mode",
      description:
        "Low-pass passes the smoothed signal. High-pass passes what is left over — the part the smoother could not follow, which sits at zero while a signal is steady and spikes on every transient.",
      default: "lowpass",
      options: [
        { value: "lowpass", label: "Low-pass" },
        { value: "highpass", label: "High-pass" },
      ],
    },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: (context) => {
    const lowpass = smooth(context, (values) => 1 / (2 * Math.PI * Math.max(0.01, num(values["cutoff"], 2))));
    if (context.values["mode"] !== "highpass") return lowpass;
    // The residual, per channel. First sight holds the input, so a high-pass opens at 0
    // rather than at the signal's level — the transient reading, from the first frame.
    const bag = context.inputs["in"] ?? {};
    return mapChannels(lowpass, (held, name) => (bag[name] ?? held) - held);
  },
  compile: noPasses,
};

/**
 * T508 — Switch: ONE source, chosen by index. TD's Switch CHOP, and the value-graph twin
 * of the texture Switch (T235).
 *
 * WHY IT HAS TO EXIST AS A NODE. `value-graph.ts` merges every edge landing on one value
 * port — `{...prior, ...next}` over sorted edge ids (§V457) — so two sources wired to the
 * same port do not blend, they CLOBBER: the later edge's `level` wins outright and the
 * other source vanishes with no diagnostic. That merge is deliberate (it lets a multi-wire
 * input compose bags of DIFFERENT channels), which is exactly why exclusivity cannot come
 * from wiring and has to come from a node. T504's owner ask was "switch around between the
 * two without mixing them together"; without this node the honest answers were a
 * multiply-and-add crossfade (a blend wearing a switch's hat) or nothing.
 *
 * FOUR NAMED PORTS, NOT A VARIADIC ONE, and that is forced rather than chosen. The
 * evaluator keys `inputs` by PORT and merges within a port, so a variadic value port could
 * not present its edges separately without changing the merge §V457 pins. Four rather than
 * the two E24 needs, because the node is public catalogue surface: `in1`/`in2` matches the
 * composite family's naming, and going from two to three later would change a shipped
 * node's shape in front of users for no gain today.
 *
 * THE INDEX COUNTS CONNECTED INPUTS, in port order, and it WRAPS — `resolveSwitchIndex` is
 * imported from the texture Switch rather than reimplemented, so "what does index 9 of 3
 * mean" has exactly one definition in the repo. A gap (in1 and in3 wired, in2 empty) is
 * two inputs, not three: an unconnected port is not a branch you can cut to.
 *
 * EXCLUSIVE BY CONSTRUCTION: the chosen bag is returned as its own copy and no other input
 * is read into the result at all. There is no merge step to get wrong.
 *
 * CLOCKLESS (§V436/§V453): it selects. It reads no clock, holds no state and has no phase,
 * so a timeline lap cannot reach it — whatever the selected input does across a loop, this
 * does. Stated here because §V453 makes the classification a decision the author owes,
 * and "it obviously reads nothing" is how `lfo` ended up on the wrong clock (B98).
 *
 * ## CROSSFADE (T1054): a lerp per channel, and what happens when the bags differ
 *
 * With the toggle on, a fractional index LERPS the two neighbouring bags instead of cutting
 * — the same rule as the texture Switch, over the same wrap, so a ramp off the end fades
 * LAST→FIRST. A number blend is the least ambiguous crossfade there is, and a driven index
 * sweeping a parameter between two sources is the case a fractional index is most obviously
 * for.
 *
 * PER CHANNEL, over the UNION of the two bags, because §T982 made a value input carry a BAG
 * and not a scalar. A channel present on both sides is `a*(1-t) + b*t`. A channel present on
 * only ONE side is that side's value scaled by its own weight — it fades out as the other
 * source takes over, which is what a crossfader does with a channel the other input does not
 * have. The alternative, passing an orphan channel through unweighted, was rejected because
 * it breaks the endpoints: at `t = 0` the output must be source A's bag EXACTLY, and a
 * union that carried B's orphans at full strength would not be. Both endpoints are exact —
 * the fraction is 0 at every integer index, and the code returns the chosen bag itself
 * there — so crossfade at an integer and a hard select are the same bag, not merely close.
 *
 * ⚠ COST: NONE, and this corrects the record rather than restating it. §T1014/§T1022 wrote
 * that "`valueSwitch` IS exclusive" and read that as an unselected branch not cooking. What
 * is exclusive is the OUTPUT BAG. `value-graph.ts` evaluates EVERY value node in the
 * document in topological order with no reachability filter, so all four branches already
 * cook at every index — measured directly by counting evaluations of three constants feeding
 * one switch: `{11:1, 22:1, 33:1}` at index 0, 1 and 2 alike. So crossfade here buys nothing
 * and costs nothing, and the parameter's description does not claim a price that a profiler
 * would not find. What IS true, and is a fact about MEANING rather than about today's
 * scheduler: crossfade makes both neighbours genuinely live, so if the pull-based cooking
 * §T1014 left unruled ever lands, these two branches are the ones it must not prune.
 */
/** Hoisted for the same reason the texture Switch's is (T1054): `parametersFor` rebuilds it. */
const VALUE_SWITCH_PARAMETERS: ParameterSchema = {
  index: {
    type: "number",
    label: "Index",
    // T1054: conditional on crossfade, see `switchParametersFor`.
    step: 1,
    // T1862b: a choice of input while it counts; a preset morph cuts it.
    choice: true,
    default: 0,
    // No min/max, for the texture Switch's reason (T235): out of range is the NORMAL
    // case for a driven index, and the node's answer is to wrap it. A declared range
    // would make §V66 reject a static 3 while an expression producing 3 wrapped happily.
    description: "Which connected input to pass, 0-based. Out of range wraps, so -1 is the last.",
  },
  crossfade: {
    type: "boolean",
    label: "Crossfade",
    // §V831: OFF, so a document written before T1054 evaluates to the same numbers.
    default: false,
    description: "Blend the two inputs the index sits between, channel by channel, instead of cutting.",
  },
};

export const valueSwitchNode: NodeDefinition = {
  type: "valueSwitch",
  version: 1,
  title: "Switch",
  category: "value",
  description:
    "Passes ONE of its inputs through, chosen by index — the others contribute nothing. Drive the index to cut between sources. The index counts the CONNECTED inputs in port order and wraps, so -1 is the last. CLOCKLESS (§V436): it selects and reads no clock, so a timeline loop passes straight through it.",
  tags: ["value", "switch", "select", "route", "chop"],
  inputs: [
    { id: "in1", label: "In 1", type: VALUE_PORT, optional: true },
    { id: "in2", label: "In 2", type: VALUE_PORT, optional: true },
    { id: "in3", label: "In 3", type: VALUE_PORT, optional: true },
    { id: "in4", label: "In 4", type: VALUE_PORT, optional: true },
  ],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: VALUE_SWITCH_PARAMETERS,
  /** Crossfade frees the index's step, exactly as on the texture Switch (T1054). */
  parametersFor(stored) {
    return switchParametersFor(VALUE_SWITCH_PARAMETERS, stored);
  },
  valueEvaluate: ({ inputs, values }) => {
    // Port order is the branch order, and only CONNECTED ports are branches: an absent
    // input is not a black frame to cut to, it is not a branch at all.
    const connected = (["in1", "in2", "in3", "in4"] as const)
      .map((port) => inputs[port])
      .filter((bag): bag is ValueChannels => bag !== undefined);
    const raw = num(values["index"], 0);

    if (values["crossfade"] !== true) {
      const chosen = connected[resolveSwitchIndex(raw, connected.length)];
      // A copy, never the input object: the evaluator caches bags by node id and a shared
      // reference would let a downstream stage's mutation reach back into its source.
      return chosen === undefined ? {} : { ...chosen };
    }

    // T1054. Same wrap as the hard select, so the two agree at every integer index.
    const { index, next, fraction } = resolveSwitchBlend(raw, connected.length);
    const from = connected[index];
    if (from === undefined) return {};
    // Sitting exactly on an input: the bag ITSELF, not a lerp weighted to nothing. That is
    // what makes "crossfade at an integer index" and "hard select" the same bag rather than
    // the same number, which is what `toEqual` on the whole bag can actually check.
    if (fraction <= 0) return { ...from };
    const to = connected[next] ?? {};
    const blended: Record<string, number> = {};
    // The UNION: a channel only one side publishes fades with its own side's weight rather
    // than being carried at full strength, which is what keeps t=0 and t→1 honest.
    for (const name of new Set([...Object.keys(from), ...Object.keys(to)])) {
      blended[name] = (from[name] ?? 0) * (1 - fraction) + (to[name] ?? 0) * fraction;
    }
    return blended;
  },
  compile: noPasses,
};


/**
 * T548 — Step: hold one pseudo-random value for every N counts of the input, then move on.
 *
 * ## The gap it fills, and what was tried first
 *
 * The owner asked for "some higher level deformation that keeps active for a couple of
 * bars or something and then lerps to the next one" — a PHRASE-length timescale, between
 * the per-frame bands and the per-piece LFO. Two things already existed and neither one
 * closes it:
 *
 *  - **the LFO's `noise` shape IS a sample-and-hold**, one held value per cycle, and would
 *    be exactly this — except that it is FREE-RUNNING by design (B98), so its steps cannot
 *    line up with bars. A held value that drifts against the music it is scoring is worse
 *    than either choice made consistently;
 *  - **an expression could do the arithmetic** — `floor`, `fract` and `sin` are all in the
 *    grammar, so the classic `fract(sin(floor(bar / 4) * 12.9898) * 43758.5453)` parses.
 *    But an expression's scope is `scopeFromFrame` — clocks and frame numbers — and a
 *    CHANNEL is only reachable through `driven` mode, which reads a channel raw with no
 *    arithmetic around it. So the expression cannot see `bar`, and this cannot be written
 *    where it is read.
 *
 * `valueMath` cannot close the gap either: add/subtract/multiply/divide/min/max, and a
 * quantiser needs a floor.
 *
 * ## What it deliberately is NOT
 *
 *  - **not a second smoother.** "Lerps to the next one" is `valueLag` after this, which
 *    already eases every channel of its input. A step through a lag IS the ask; a node
 *    that both picks and smooths would be two nodes wearing one hat.
 *  - **not a stateful RNG and not an accumulator.** The pick is a pure function of the
 *    quantised input, so an offline render reproduces it and a SCRUB lands on the same
 *    value it had the first time through (§V44/§V47). A held value that depends on how you
 *    ARRIVED at a frame is the class of bug T493 spent itself on.
 *  - **not a hash of its own.** `cycleHash` is the LFO's, imported rather than rewritten,
 *    so "the stable random for index n" has one definition in the repo (§V109).
 *
 * ## Clock (§V453/§V436): CLOCKLESS, and that is the interesting part
 *
 * It reads no clock at all — it reads a COUNT that arrives on its input — so it inherits
 * whatever clock its source owns. Fed `bar` from Audio Pattern it is timeline-anchored,
 * because that node is; fed a count from something free-running it is free-running. That
 * is the answer to the swapped-source case: when the source's clock changes, the structure
 * follows it automatically, because the structure IS the source's channels.
 *
 * PER CHANNEL, like the rest of the set: feed it the whole audio bag and every channel is
 * quantised and held independently, and `step1:bar` is the one you wire. That is what lets
 * one node serve a bag rather than needing a channel-picker that does not exist.
 */
export const valueStepNode: NodeDefinition = {
  type: "valueStep",
  version: 1,
  title: "Step",
  category: "value",
  description:
    "Holds a pseudo-random value for every N counts of its input, then steps to the next one — a phrase-length timescale. Wire bar from Audio Pattern into it and a Lag after it to get \"hold for four bars, then lerp to the next\". The pick is a pure function of the count, so a scrub and an offline render land on the same value. CLOCKLESS (§V436): it reads no clock, only a count, so it inherits whatever clock its source owns.",
  tags: ["value", "hold", "step", "sample", "random", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    every: {
      type: "number",
      label: "Every",
      default: 4,
      min: 1,
      step: 1,
      range: "floor",
      description: "Counts per held value. Fed bar, this is bars per step; 4 is a phrase.",
    },
    minimum: { type: "number", label: "Minimum", default: 0 },
    maximum: { type: "number", label: "Maximum", default: 1 },
    seed: {
      type: "number",
      label: "Seed",
      default: 0,
      step: 1,
      description: "Picks a different sequence of held values from the same counts.",
    },
  },
  valueEvaluate: ({ inputs, values, frame }) => {
    const every = Math.max(1, Math.floor(num(values["every"], 4)));
    const minimum = num(values["minimum"], 0);
    const maximum = num(values["maximum"], 1);
    // The PROJECT seed is folded in alongside the node's own, exactly as the LFO's noise
    // shape does it, so re-seeding a project re-rolls every held value with it.
    const seed = Math.floor(num(values["seed"], 0)) + frame.randomSeed;
    return mapChannels(inputs["in"] ?? {}, (value) => {
      const index = Math.floor(value / every);
      return minimum + (maximum - minimum) * cycleHash(index, seed);
    });
  },
  compile: noPasses,
};

/**
 * T1190 — NORMALIZE: map a signal through ITS OWN DISTRIBUTION, not through its raw range.
 *
 * ## The problem, in the owner's words
 *
 * *"maybe we make up an interesting ranging system that doesn't just make it linear on the
 * frequency or loudness spectrum — it gives more resolution to where there's more
 * interesting changes, instead of wasting most of the resolution on the first 20 decibels
 * that will almost always be used up and never give us anything."*
 *
 * That is a real and well-known problem and it is not a tuning failure. A level signal is
 * distributed extremely unevenly: it occupies a narrow band around its own median almost
 * all the time and visits its extremes almost never. Map that band LINEARLY onto a
 * destination and the destination barely moves for 80% of the run and then lurches — so
 * the fix people reach for is a hand-set floor and gain, which has to be re-tuned for
 * every track and is wrong again the moment the mix changes.
 *
 * ## The mapping: RANK, not range
 *
 * The output of a channel is the fraction of its own recent history it currently sits
 * ABOVE — its percentile. Equal amounts of TIME then map to equal amounts of RANGE, which
 * is histogram equalisation, and it puts the resolution exactly where the signal spends
 * its time rather than where its endpoints happen to be. There is no floor and no gain,
 * and nothing to re-tune per track: the signal supplies its own calibration.
 *
 * ⚑ WHAT IT ALLOCATES BY, said plainly, because it is not quite what the ask said. It
 * allocates by OCCUPANCY — where the signal spends its time — not by rate of change. The
 * two coincide in practice for the case that motivated this (a level whose common band is
 * both where it lives and where it moves), and occupancy is the standard, parameter-free
 * transform. Allocating by |derivative| instead is a different and much less well-behaved
 * animal: it is dominated by noise, and it makes a signal that is loud and steady rank the
 * same as one that is quiet and steady. Wire `valueFilter` in high-pass mode ahead of this
 * node and you get that reading anyway, on purpose rather than by accident.
 *
 * ## ⚠ THE TRADE, DESIGNED AROUND RATHER THAN DISCOVERED
 *
 * A distribution measured over history ADAPTS, so the same input maps to different outputs
 * at different times. That is the price of needing no calibration, and it is the thing
 * that can feel drifty. The knob is deliberately the ONE thing that decides it:
 *
 *   `window` — how many SECONDS of history define "typical".
 *
 * A FIXED SLIDING WINDOW was chosen over the alternatives (a warm-up gate, a slow
 * adaptation rate, a one-shot measured distribution) because it is the only one whose
 * drift is legible as a single number the user can reason about: everything older than
 * `window` has no vote, everything newer has one vote, and there is no half-life to
 * convert in your head. A one-shot distribution would be stabler and cannot work here —
 * it needs a representative pass over the material BEFORE the first frame, which a live
 * input does not have.
 *
 * ⚑ THE RULE THAT MAKES IT USABLE, and it follows from the mapping rather than from
 * taste: THE WINDOW MUST BE LONGER THAN THE CYCLE YOU WANT TO SEE. A window shorter than
 * the phrase normalises the phrase AWAY — every bar becomes "typical" as it arrives, the
 * rank hovers near the middle, and the destination stops sweeping. Set it to a few times
 * the longest structure you want the output to traverse.
 *
 * ## Warm-up needs no knob, and the reason is the MID-RANK convention
 *
 * The rank counts values strictly below plus HALF the ties, over the whole window
 * INCLUDING the current sample. Three consequences, all of them load-bearing and all of
 * them exact rather than approximate:
 *
 *  - the FIRST frame has one sample, itself, and reports 0.5 — the middle. So a fresh
 *    session opens in the middle of the destination's range and converges from there,
 *    rather than opening pinned at an end while the window fills. That is the warm-up
 *    behaviour, and it costs no parameter;
 *  - a CONSTANT input reports 0.5 forever, which is the honest answer for a signal that
 *    carries no information — not 0, not 1, and not a division by zero;
 *  - ⚑ THE OUTPUT CAN NEVER REACH 0 OR 1. With N samples in the window the extremes are
 *    exactly `0.5/N` and `1 - 0.5/N`. **This is what answers the "don't max out" half of
 *    the ask structurally rather than by clamping**: a destination fed from here cannot be
 *    driven into its wall, because the drive has no wall to hand it.
 *
 * ## Clock (§V453/§V436): DELTA-DRIVEN, like Lag and Filter
 *
 * It reads `frame.deltaSeconds` and nothing else — only to size the window in samples —
 * and never a clock POSITION. So a timeline lap carries a real step and the history
 * crosses it intact. §V44 holds trivially: no wall clock, no timer, no rAF.
 *
 * A frame with no elapsed time (a paused frame, and the first frame in some harnesses)
 * contributes no sample — there is no interval for it to occupy — but the current value is
 * still RANKED against the history that exists, so a paused frame reports the same number
 * as the frame before it rather than a hole.
 *
 * ⚠ FRAME-RATE INDEPENDENCE IS STATISTICAL, NOT BIT-EXACT. The window holds the same
 * SECONDS at 30fps offline and 60fps live, so the distribution and therefore the output
 * agree to within sampling noise — but the sample COUNT differs, so the ranks are not the
 * same doubles. Stated rather than implied, because `valueLag`'s independence IS exact by
 * derivation and a reader who knows that would assume the same here.
 *
 * ## Cost
 *
 * One ring buffer and one linear scan per channel per frame: `window / deltaSeconds`
 * comparisons. The default is 960 samples at 60fps. It is linear in the window, so a
 * minute of history over an eight-channel bag is ~29k comparisons a frame — still nothing,
 * and worth knowing before someone drives `window` from a channel.
 */
export const valueNormalizeNode: NodeDefinition = {
  type: "valueNormalize",
  version: 1,
  title: "Normalize",
  category: "value",
  description:
    "Maps every channel onto 0..1 by its RANK within its own recent history — the fraction of the window it currently sits above. Equal amounts of time map to equal amounts of range, so the resolution lands where the signal actually spends it: an audio level that lives in a narrow band sweeps the whole output instead of a sliver of it, with no floor and no gain to tune per track. The output NEVER reaches 0 or 1, so what it drives cannot be driven into its wall. It has NO SILENCE: a signal that does not change ranks 0.5, so it cannot tell that a track is playing — for a gate or a threshold compare the level with a lagged copy of itself instead. Window is the drift knob, and it must be LONGER than the cycle you want to see — shorter and it normalises that cycle away. DELTA-DRIVEN (§V436): it reads the frame STEP to size the window, never a clock position.",
  tags: ["value", "normalize", "percentile", "rank", "histogram", "equalise", "autogain", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    window: {
      type: "number",
      label: "Window",
      description:
        "How many seconds of history define 'typical'. THIS IS THE DRIFT KNOB: short reacts fast and re-calibrates under you, long is stable and slow to adapt. MATCH IT TO THE TIMESCALE OF THE THING YOU ARE DRIVING. It must be longer than the cycle you want the output to traverse — a window shorter than the phrase normalises the phrase away and the output stops sweeping. 16 s is about two four-bar phrases at club tempo and is tuned for PHRASE-SCALE lanes: a beat, a fill, a drop. A lane that should move over MINUTES — a slow morph, a colour that drifts with the arrangement — wants 45-90 s instead, and the difference is not subtle: measured on a 4:32 track, a 60 s window carries about TWICE the slow movement a 16 s one does (2.0x / 2.2x / 1.9x / 2.1x on the four bands, as the spread of a 30 s moving average). Past that it turns over: 180 s is WORSE than 60, because the window approaches the length of the material and there is less history left to rank against.",
      // 16 s rather than 8: a four-bar phrase at 120 bpm IS 8 s, so a default of 8 would sit
      // exactly on the boundary of the one way to hold this node wrong. Two phrases is the
      // first setting that cannot silently normalise away the structure it was reached for.
      /* ⚑ AND THE DEFAULT IS FOR PHRASE-SCALE LANES, WHICH IS NOT THE ONLY KIND (T1323b).
         This docblock warned about ONE end of the knob — a window SHORTER than the phrase —
         and that warning is true. Its existence is also what made the opposite end
         invisible: a one-sided warning reads as a complete map, so a lane that wants to move
         over MINUTES was left on a default half the size it wanted, and nothing anywhere
         said so. An owner asked for "the shape shifting to be more audio reactive" and the
         whole answer turned out to be this number, at half its right value for that lane.
         ⚑ THE MEASUREMENT ALSO CONTRADICTS THE OBVIOUS PREDICTION, which is why it is quoted
         in the description rather than summarised. I expected a short window to DESTROY slow
         structure. It AMPLIFIES it: ranking expands a squashed range, and a band that lives
         in 0.891..0.970 has slow movement that is real but tiny in absolute terms until the
         rank opens it out. Longer windows amplify more, up to the point where the window
         runs out of material to rank against. */
      default: 16,
      min: 0.25,
      max: 60,
      step: 0.01,
      range: "floor",
      unit: "seconds",
    },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, values, frame, state }) => {
    // The schema's `range: "floor"` already clamps at 0.25; this floor is for the bare
    // record a headless caller may hand in, the same tolerance `mediaTransportFrom` keeps.
    const seconds = Math.max(0.001, num(values["window"], 16));
    const history = (state["history"] ?? {}) as Record<string, number[]>;
    // A frame with no elapsed time occupies no interval, so it contributes no sample —
    // but it is still ranked below, which is what makes a paused frame report the value
    // it had rather than a gap.
    const capacity = frame.deltaSeconds > 0 ? Math.max(2, Math.round(seconds / frame.deltaSeconds)) : 0;
    const out = mapChannels(inputs["in"] ?? {}, (value, name) => {
      const samples = history[name] ?? [];
      if (capacity > 0) {
        samples.push(value);
        if (samples.length > capacity) samples.splice(0, samples.length - capacity);
      }
      history[name] = samples;
      // MID-RANK, over a window that includes this sample: strictly-below plus half the
      // ties. See the docblock — this is what makes the first frame 0.5, a constant
      // signal 0.5, and the extremes 0.5/N and 1-0.5/N rather than 0 and 1.
      if (samples.length === 0) return 0.5;
      let below = 0;
      let ties = 0;
      for (const sample of samples) {
        if (sample < value) below += 1;
        else if (sample === value) ties += 1;
      }
      return (below + ties * 0.5) / samples.length;
    });
    state["history"] = history;
    return out;
  },
  /*
   * 0..1 BY CONSTRUCTION, and the bound is strict at both ends — mid-rank never returns 0
   * or 1, which the description already promises ("the output NEVER reaches 0 or 1, so
   * what it drives cannot be driven into its wall"). Declaring it is what makes a bar of
   * this node readable as a POSITION IN ITS RANGE rather than as a position in whatever
   * this session happened to see; observing it would re-derive a 0..1 scale from a signal
   * that is already 0..1, and get a tighter, wronger one.
   */
  valueChannelMeta: { "*": { kind: "bounded", low: 0, high: 1 } },
  compile: noPasses,
};

const SPEED_LIMIT_OPTIONS = [
  { value: "loop", label: "Loop" },
  { value: "hold", label: "Hold" },
  { value: "mirror", label: "Mirror" },
] as const;

/**
 * T1190 — SPEED: integrate a RATE into a POSITION. TD's Speed CHOP.
 *
 * ## The gap, and it is the one E56 fell into
 *
 * The value family could shape a signal every way except ONE: it had no accumulator. Every
 * node in it is a function of the current sample (Math, Limit, Switch, Step) or of a
 * bounded amount of recent history (Slope, Lag, Filter, Normalize). Nothing turned a level
 * into MOTION, and the value graph is acyclic, so nobody could build one out of the parts.
 *
 * ⚑⚑ THE OWNER FOUND THE CONSEQUENCE BEFORE ANYONE FOUND THE GAP. E56 mapped an audio
 * envelope onto a video playhead as an ABSOLUTE POSITION, and he reported the picture
 * *"freezing a lot"* and *"navigating itself into a corner"*. He diagnosed it himself:
 * *"maybe we're lagging/enveloping/normalizing it to a flat line and nothing moves until
 * something shuffles."* He is right, and it is STRUCTURAL rather than a tuning failure:
 *
 *   UNDER A POSITION MAP, A CONSTANT INPUT IS A FROZEN PICTURE.
 *
 * Every stage that makes a control signal usable — an envelope follower, a lag, this
 * project's own Normalize — makes it FLATTER, and flatness is exactly what a position map
 * renders as stillness. Tuning trades a freeze for jitter and cannot escape the trade.
 *
 * ## What integrating changes
 *
 * Under `position += rate * dt`, a constant input is CONSTANT MOTION. The signal decides
 * how FAST you travel rather than WHERE you are, so:
 *
 *  - it cannot freeze while the rate has a floor, and a floor is one number;
 *  - it cannot corner itself, because there is no absolute target to sit on;
 *  - REVERSE falls out — a negative rate runs backwards, and under `mirror` the bound
 *    supplies the sign for free, so a strictly positive rate still travels both ways.
 *
 * MEASURED on E56's own chain, over 2400 steady-state frames, as the longest run of frames
 * showing the SAME source frame — the honest reading of "it freezes", and the one a duty
 * or a range cannot give:
 *
 *   position map, the owner's own settings    109 frames still (1.82 s), 20.3% pinned
 *   position map, as this file first shipped   14 frames still (0.23 s), 0% pinned
 *   RATE DRIVE through this node                5 frames still (0.08 s)
 *
 * ## The cost, stated: THIS NODE GIVES UP RANDOM ACCESS
 *
 * An integrator's output depends on how you ARRIVED at a frame, so a scrub does not find
 * the same value and an offline render reproduces only from the transport's own start.
 * That is not new ground — `stateful` with `randomAccess: false` is what Lag, Filter,
 * Slope and Trigger already declare (§V181), the state clears on transport reset, and the
 * replay from a reset is deterministic. But it IS the trade against the position map, and
 * E56's round one chose position precisely to keep it. The owner used both and chose this.
 *
 * ## At the limit (§V316: one vocabulary, not two)
 *
 * The words are the MEDIA TRANSPORT's own — Loop, Hold, Mirror — deliberately, because
 * they name the same three ideas and a user who learns one should not have to learn the
 * other. (`black` has no meaning for a number, so this list is the transport's minus one.)
 * MIRROR is the default and the others are not: hold stops, which is the failure this node
 * exists to remove, and loop is a jump cut. Mirror is the only one that stays continuous
 * AND stays alive.
 *
 * The fold is a pure function of ONE accumulator, not of a stored direction bit — the same
 * arithmetic `mediaPlayhead` uses for its own mirror, so "which way is it going" has one
 * definition in the repo and cannot get out of step with the position. `hold` clamps the
 * ACCUMULATOR rather than the output, which is anti-windup: without it a signal that ran
 * past the top would have to unwind all the way back before the picture moved again, which
 * is a freeze wearing a different hat.
 *
 * ## Where it starts, and why that needs no parameter
 *
 * The MIDPOINT of the bounds, on first sight. Same argument as Normalize's mid-rank 0.5: a
 * fresh session opens in the middle of the range and travels out of it, rather than pinned
 * at an end. Starting at `minimum` would make the first thing every user sees the one state
 * this node is built to avoid.
 *
 * ## Clock (§V453/§V436): DELTA-DRIVEN
 *
 * It reads `frame.deltaSeconds` and nothing else, so the distance travelled across a
 * timeline lap is the real step and the accumulator crosses it intact. §V44 holds
 * trivially: no wall clock, no timer. Frame-rate independence is EXACT here rather than
 * statistical — the integral of a rate over the same seconds is the same distance at any
 * step size, up to floating-point summation order.
 *
 * ⚠ THE NAME COLLIDES WITH `movieFileIn`'s OWN `speed`, AND THAT IS ON PURPOSE. This is
 * TD's Speed CHOP, which is what a TD user reaches for by name when they want a rate
 * turned into a position, and the catalogue mirrors the CHOP set deliberately (Lag, Limit,
 * Math, Switch, Trigger, Slope, Filter). E56 labels its instance `travel1` rather than
 * `speed1` so the two never read as the same control in one graph.
 */
export const valueSpeedNode: NodeDefinition = {
  type: "valueSpeed",
  version: 1,
  title: "Speed",
  category: "value",
  description:
    "Integrates its input as a RATE (units per second) and outputs a POSITION. This is what turns a level into MOTION: under a position map a constant input is a frozen picture, and under this a constant input is constant travel, so a drive built on it cannot stall or corner itself. At Limit uses the media transport's own words — Loop cycles, Hold stops, MIRROR bounces (the default: the only one that stays both continuous and alive), and a bounce makes a positive rate travel both ways, which is reverse for free. Starts at the MIDPOINT of the bounds. DELTA-DRIVEN (§V436), and it gives up random access: an integral depends on how you reached the frame, so a scrub does not find it (§V181).",
  tags: ["value", "speed", "integrate", "accumulate", "ramp", "motion", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    minimum: {
      type: "number",
      label: "Minimum",
      default: 0,
      // `soft`, like every other bound in the family that is a POSITION rather than an
      // amount: any finite value is legal and the range is a suggestion.
      range: "soft",
      min: -1000,
      max: 1000,
      // B80: declared rather than derived. A range this wide with no step derives a grid of
      // 10 and a field showing zero decimals, so E56's own 0.4 would render as "0" — the
      // guardrail caught exactly that. Matched to `cuePoint`'s step, because seconds into a
      // clip is what this bound most often is.
      step: 0.01,
      description: "The low bound of the travel, and half of where it starts.",
    },
    maximum: {
      type: "number",
      label: "Maximum",
      default: 1,
      range: "soft",
      min: -1000,
      max: 1000,
      step: 0.01,
      description: "The high bound of the travel. Equal to Minimum, the output is that value and nothing moves.",
    },
    limit: {
      type: "enum",
      label: "At Limit",
      // Mirror, not Hold: this node exists because a drive that stops is the bug. The
      // transport's `extend` spells the same three ideas the same way (§V316).
      default: "mirror",
      options: [...SPEED_LIMIT_OPTIONS],
      description:
        "What happens at the bounds — the same three words the media transport's At End uses. Loop cycles and jump-cuts; Hold stops there; Mirror bounces and reverses, which is the only one that keeps travelling.",
    },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, values, frame, state }) => {
    const low = num(values["minimum"], 0);
    const high = num(values["maximum"], 1);
    const span = high - low;
    const limit = values["limit"];
    const travelled = (state["travelled"] ?? {}) as Record<string, number>;
    const delta = frame.deltaSeconds > 0 ? frame.deltaSeconds : 0;
    const out = mapChannels(inputs["in"] ?? {}, (rate, name) => {
      // A collapsed range is a decision, not a gap: hold the one value asked for.
      if (!(span > 0)) return low;
      // First sight starts at the MIDPOINT — see the docblock; a fresh session opens in
      // the middle of the travel rather than pinned at the end it is meant to leave.
      let accumulated = travelled[name] ?? low + span / 2;
      accumulated += rate * delta;
      if (limit === "hold") {
        // Anti-windup: the ACCUMULATOR clamps, not just the output. Without this a rate
        // that ran past the top would have to unwind before the picture moved again.
        accumulated = accumulated < low ? low : accumulated > high ? high : accumulated;
        travelled[name] = accumulated;
        return accumulated;
      }
      travelled[name] = accumulated;
      if (limit === "loop") return low + wrapPositive(accumulated - low, span);
      // MIRROR: the triangle fold, and it is `mediaPlayhead`'s own arithmetic — one period
      // is TWO spans and the second half runs backwards, so the direction is a pure
      // function of the accumulator rather than a bit that can disagree with it.
      const phase = wrapPositive(accumulated - low, span * 2);
      return low + (phase > span ? span * 2 - phase : phase);
    });
    state["travelled"] = travelled;
    return out;
  },
  compile: noPasses,
};

/** Positive modulo. `-1 % 10` is `-1` in JS and a negative rate needs `9`. */
function wrapPositive(value: number, span: number): number {
  return ((value % span) + span) % span;
}

/**
 * T654 — Channel In: a named channel as a value source. TD's Select CHOP shape.
 *
 * §V615's door-opener: §V144 promised image → parameter → image and the catalogue could
 * not close it processed — analyze publishes a CHANNEL, not a port, so nothing could
 * wire from it; the driven envelope is unity-gain; expressions cannot see channels. This
 * node is the one crossing: it reads any published channel BY NAME through the resolver
 * the composition already holds (the app's analyze half, handed into the session's
 * extras — the same seam `audio` came through), and from here the whole value family
 * applies: gain it, clamp it, lag it, trigger on it. A controller becomes buildable.
 *
 * It reads EXTERNAL channels only — the value graph's own chains are edges; wire them.
 * A name nobody publishes (or a session with no resolver — a bare headless caller)
 * yields the Fallback, loudly stated here: stale-or-fallback beats stalled (§V144), and
 * the same document renders the same file twice (§V45).
 */
export const channelInNode: NodeDefinition = {
  type: "channelIn",
  version: 1,
  title: "Channel In",
  category: "value",
  description:
    "Reads a published channel by name — an Analyze node's measurement, or anything else the app publishes — as a value-graph source. Unpublished name = the Fallback value. CLOCKLESS (§V436).",
  tags: ["value", "channel", "select", "measure", "reactive"],
  inputs: [],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    channel: {
      type: "string",
      label: "Channel",
      default: "",
      description: "The published name to read — an Analyze node's own name, e.g. meter1.",
    },
    fallback: {
      type: "number",
      label: "Fallback",
      default: 0,
      step: 0.001,
      description: "Published when the named channel is absent — before the first measurement lands, or with no name set.",
    },
  },
  valueEvaluate: ({ values, channels }) => {
    const name = typeof values["channel"] === "string" ? (values["channel"] as string).trim() : "";
    const fallback = typeof values["fallback"] === "number" ? (values["fallback"] as number) : 0;
    const measured = name === "" ? undefined : channels?.(name);
    return { value: measured ?? fallback };
  },
  compile: noPasses,
};

/**
 * T1298 — Select: the channels whose names match a pattern, in PATTERN order. TD's Select CHOP.
 *
 * Thin on purpose: every rule about which names match, and in what order, lives in
 * `domain/channels/channel-patterns.ts`, which a later Rename node and the inspector's
 * channel filter will call too (the owner: "a select node … and carry the same code core").
 * So this node is a projection and nothing else.
 *
 * It is also the value lane's missing NULL. At its default `*` it passes a bag through
 * unchanged — values, names and order — and gives it a name an expression can reach. E66
 * names its component's bags with a `valueLimit` for want of one, and a Limit CLAMPS: a
 * level that ever leaves 0..1 is silently cut on that tap.
 */
export const valueSelectNode: NodeDefinition = {
  type: "valueSelect",
  version: 1,
  title: "Select",
  category: "value",
  description:
    "Passes only the channels whose names match Channels, in the order the patterns are written: `high low` puts high first. Patterns are separated by spaces: * matches any run of characters, ? one character, [abc] or [a-z] one character from a set, [1-4] a number range (chan[1-12] matches chan10), and ^ in front removes what it matches. `*` passes the whole input through unchanged, which is how to give a bag a name without altering it. CLOCKLESS (§V436): it reads no clock, so whatever its input does across a timeline loop, it does.",
  tags: ["value", "select", "filter", "rename", "null", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    channels: {
      type: "string",
      label: "Channels",
      default: "*",
      description: "Channel-name patterns, space-separated. * any run, ? one character, [a-z] a set, [1-4] a number range, ^ removes. The output follows this order.",
      channelsFrom: "in",
    },
  },
  valueEvaluate: ({ inputs, values }) => {
    const bag = inputs["in"] ?? {};
    const source = typeof values["channels"] === "string" ? values["channels"] : "*";
    const out: Record<string, number> = {};
    for (const name of selectChannels(Object.keys(bag), parseChannelPatterns(source))) out[name] = bag[name]!;
    return out;
  },
  /** A projection keeps each channel's own samples, so each channel's period passes through. */
  plotPeriodFollowsInputs: true,
  compile: noPasses,
};

/**
 * T1348b — RANGE as its own node: Math's Range operation with nothing else on the page.
 *
 * The owner's reference chain (an Unreal audio graph) is `band → Normalize(min, max,
 * clamp) → Tail` and `band → Normalize → Beat`, and that "Normalize" is exactly this: put
 * the sliver a band occupies (0.35..0.45 on one row, 0.55..0.9 on another) onto 0..1 and
 * clip. `valueMath` could already do it behind an Operation picker with four inactive
 * controls, and a picker is where a person building that chain stops to think. This node
 * is the same map (`rerange`, one function) with the bounds as its whole face, and Clamp on
 * by default because calibration is what it is for. NOT `valueNormalize`, which ranks
 * against history and needs no bounds: that one adapts, this one is set.
 */
export const valueRangeNode: NodeDefinition = {
  type: "valueRange",
  version: 1,
  title: "Range",
  category: "value",
  description:
    "Re-maps every channel from one span onto another: From Low..From High becomes To Low..To High, per channel. Clamp (the default) pins what falls outside; Extrapolate carries it on. The calibration node — put the 0.35..0.45 a band actually occupies onto 0..1 and drive with that. Same map as Math's Range, with nothing else on the page. Normalize is the other kind: it ranks against history and needs no bounds. CLOCKLESS (§V436): it reads no clock, so whatever its input does across a timeline loop, it does.",
  tags: ["value", "range", "remap", "calibrate", "normalize", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: rangeParameters({ outside: "clamp" }),
  valueEvaluate: ({ inputs, values }) => rerange(inputs["in"] ?? {}, values),
  /** A map against constants keeps the input's period, exactly as Math's Range does (T735). */
  plotPeriodFollowsInputs: true,
  compile: noPasses,
};

/**
 * T1348b — the DECAY the Tail and Beat nodes share: how a held value falls once nothing
 * holds it up. LINEAR falls at a constant rate and reaches 0 exactly `tail` seconds after
 * the peak it fell from — a fade with an end. EXPONENTIAL is one-pole toward 0 with time
 * constant `tail` — 37% left after one tail, never quite 0, the shape a struck string has.
 * A tail of 0 is no tail: the value is gone the frame after it was held. DELTA-DRIVEN
 * (§V436): the step is `deltaSeconds`, never a clock position, so a timeline lap carries a
 * real step and a tail crosses it intact; a frame with no elapsed time leaves it where it is.
 */
const DECAY_OPTIONS = [
  { value: "linear", label: "Linear" },
  { value: "exponential", label: "Exponential" },
] as const;
function decay(held: number, peak: number, deltaSeconds: number, tail: number, mode: unknown): number {
  if (deltaSeconds <= 0) return held;
  if (tail <= 0) return 0;
  if (mode === "exponential") return held * Math.exp(-deltaSeconds / tail);
  return Math.max(0, held - (deltaSeconds * peak) / tail);
}
const TAIL_PARAMETER: NumberParameter = {
  type: "number",
  label: "Tail",
  description: "How long the fall takes. Linear reaches 0 in exactly this long; Exponential has 37% left after it. 0 is no tail at all.",
  default: 0.25,
  min: 0,
  step: 0.01,
  range: "floor",
  unit: "seconds",
};

/**
 * T1348b — TAIL: instant attack, a shaped release. A peak follower whose fall is a choice.
 *
 * Lag eases BOTH ways and its release is exponential by construction; a fast-attack Lag
 * (Release Ratio high) is the nearest thing the set had, and it cannot fall in a straight
 * line to a definite end. This node holds the input the moment it rises above what is held,
 * and lets it down through `decay` — so a band's strike lands at full height on its own
 * frame and fades over a tail you can read off the knob. The value the fall started from is
 * what the linear rate is measured against, so "0.25 s" means 0.25 s from THAT peak.
 */
export const valueTailNode: NodeDefinition = {
  type: "valueTail",
  version: 1,
  title: "Tail",
  category: "value",
  description:
    "Holds each channel's peak and lets it fall: the output jumps UP to the input the moment the input is higher, and falls through the chosen decay when it is not. Linear reaches 0 exactly Tail seconds after the peak; Exponential has 37% left after Tail and keeps going. Lag eases both ways; this eases only down. DELTA-DRIVEN (§V436): the fall reads the frame STEP, not a clock position, so a timeline loop does not restart it.",
  tags: ["value", "tail", "release", "decay", "envelope", "peak", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    tail: TAIL_PARAMETER,
    decay: { type: "enum", label: "Decay", default: "linear", options: DECAY_OPTIONS, description: "Linear falls at a constant rate to 0; Exponential falls fast then slow, like a struck string." },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, values, frame, state }) => {
    const tail = num(values["tail"], 0.25);
    const held = (state["held"] ?? {}) as Record<string, number>;
    const peak = (state["peak"] ?? {}) as Record<string, number>;
    const out = mapChannels(inputs["in"] ?? {}, (value, name) => {
      const current = held[name] ?? value; // first sight: start ON the input, no swoop-in
      let next: number;
      if (value >= current) {
        next = value;
        peak[name] = value;
      } else {
        next = decay(current, peak[name] ?? current, frame.deltaSeconds, tail, values["decay"]);
      }
      held[name] = next;
      return next;
    });
    state["held"] = held;
    state["peak"] = peak;
    return out;
  },
  compile: noPasses,
};

/**
 * T1348b — BEAT: a hit detector with a hold-off and a tail.
 *
 * Trigger fires on every upward crossing and that is what makes it a Trigger; on a band
 * that flutters around the threshold it fires every other frame. Beat is Trigger with the
 * two things a person means by "a beat": it will not fire again inside `retrigger` seconds
 * of the last hit, and each hit is a whole event — 1 on its frame, then the chosen decay
 * over `tail` — rather than a single-frame spike. With Tail at 0 it IS a hold-off Trigger.
 * The hold-off is measured in seconds elapsed (delta-driven, §V436), so a slow frame
 * cannot let two hits through that a fast one would have separated.
 */
export const valueBeatNode: NodeDefinition = {
  type: "valueBeat",
  version: 1,
  title: "Beat",
  category: "value",
  description:
    "Fires when a channel rises past Threshold, and not again until Retrigger seconds have passed: 1 on the hit's frame, then the chosen decay over Tail (Linear reaches 0 exactly Tail seconds after the hit; Exponential has 37% left). Tail 0 is a bare pulse with a hold-off. Trigger is the version with no hold-off and no tail. DELTA-DRIVEN (§V436): the hold-off and the fall count elapsed frame steps, never a clock position, so a timeline loop neither fires it nor resets it.",
  tags: ["value", "beat", "hit", "onset", "trigger", "retrigger", "envelope", "chop"],
  inputs: [{ id: "in", label: "In", type: VALUE_PORT }],
  outputs: [{ id: "out", label: "Out", type: VALUE_PORT }],
  parameters: {
    threshold: { type: "number", label: "Threshold", default: 0.5, description: "A channel rising past this is a hit." },
    retrigger: {
      type: "number",
      label: "Retrigger",
      description: "The shortest gap between two hits. A crossing inside it is ignored.",
      default: 0.1,
      min: 0,
      step: 0.01,
      range: "floor",
      unit: "seconds",
    },
    tail: TAIL_PARAMETER,
    decay: { type: "enum", label: "Decay", default: "linear", options: DECAY_OPTIONS, description: "Linear falls at a constant rate to 0; Exponential falls fast then slow." },
  },
  stateful: VALUE_STATEFUL,
  valueEvaluate: ({ inputs, values, frame, state }) => {
    const threshold = num(values["threshold"], 0.5);
    const retrigger = Math.max(0, num(values["retrigger"], 0.1));
    const tail = num(values["tail"], 0.25);
    const above = (state["above"] ?? {}) as Record<string, boolean>;
    const since = (state["since"] ?? {}) as Record<string, number>;
    const envelope = (state["envelope"] ?? {}) as Record<string, number>;
    const out = mapChannels(inputs["in"] ?? {}, (value, name) => {
      const wasAbove = above[name] === true;
      const isAbove = value >= threshold;
      above[name] = isAbove;
      // Seconds since the last hit; a channel that has never hit is infinitely ready.
      const elapsed = (since[name] ?? Number.POSITIVE_INFINITY) + Math.max(0, frame.deltaSeconds);
      const current = envelope[name] ?? 0;
      let next: number;
      if (isAbove && !wasAbove && elapsed >= retrigger) {
        next = 1;
        since[name] = 0;
      } else {
        next = decay(current, 1, frame.deltaSeconds, tail, values["decay"]);
        since[name] = elapsed;
      }
      envelope[name] = next;
      return next;
    });
    state["above"] = above;
    state["since"] = since;
    state["envelope"] = envelope;
    return out;
  },
  /** 1 on the hit, falling to 0: declared so a bar of it reads as a position in 0..1, not an auto-fitted guess. */
  valueChannelMeta: { "*": { kind: "bounded", low: 0, high: 1 } },
  compile: noPasses,
};

export const valueGraphNodeDefinitions: readonly NodeDefinition[] = [
  mouseNode,
  channelInNode,
  valueMathNode,
  valueLimitNode,
  valueSelectNode,
  valueSlopeNode,
  valueTriggerNode,
  valueLagNode,
  valueFilterNode,
  valueSwitchNode,
  valueStepNode,
  valueNormalizeNode,
  valueSpeedNode,
  valueRangeNode,
  valueTailNode,
  valueBeatNode,
];
