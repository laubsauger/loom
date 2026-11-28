import { SHARED_UNIFORMS_WGSL } from "../../runtime/backend/shared-uniforms.ts";
import { wgsl } from "../../runtime/backend/wgsl.ts";

/**
 * The default `source` a new CustomWGSL node ships with, and what the shader editor (T20)
 * shows on first open (T15, T166).
 *
 * WHAT CHANGED AND WHY (B7). This used to be SPEC §I's contract block copied verbatim,
 * which declared `struct Params { time: f32, amount: f32 }` at `@binding(2)` — and
 * `customWgsl.compile()` emitted neither `uniformBinding` nor `sharedBinding`, so nothing
 * was ever written to it. The first person to type `params.amount` into the body got a
 * zero, with no diagnostic and nothing to blame. A default that lies is worse than a
 * default that is minimal, so the choice was between deleting the block and WIRING it.
 *
 * It is wired, because deleting it would have removed the only place the ABI is written
 * down: `inputSampler`, `inputTexture`, `frameU` and `params` are binding NAMES the
 * runtime matches on, and none of them is guessable from an empty passthrough. Both
 * blocks below are bound for real by `custom-wgsl.ts`, and the body READS both, so a
 * value that arrives here can be seen arriving.
 *
 * `Params.time` is gone, and its absence is the point. A per-pass uniform block is
 * written at compile time and on parameter change (§V5, §V21) — it structurally cannot
 * carry a per-frame clock. Time has exactly one home, the shared frame block the runtime
 * fills from `FrameEvaluationInput` (§V44), and that is `frameU` here. Leaving a `time`
 * field in `Params` would have re-created the same trap one struct over.
 *
 * WHICH CLOCK THE STARTER DEMONSTRATES (§V436, T497). The pulse reads `frameU.absTime`,
 * not `frameU.time`, and that is a teaching decision rather than a detail. This is the
 * source every user opens the first time they make a shader, so whatever it does is what
 * gets copied — and it used to demonstrate the TIMELINE clock, which wraps at the out point
 * once a piece is bounded (T455). Every shader written by imitating it inherited a seam at
 * the loop, which is §V437's shape exactly: the property was delivered to the surfaces and
 * never to the thing that teaches the surfaces. The block still carries both clocks and the
 * comment beside the binding names both, so a shader whose motion IS the position in the
 * piece — a wipe, a scrubbed envelope — reaches for `frameU.time` deliberately.
 *
 * The body is a PASSTHROUGH by arithmetic, not by omission: `amount` defaults to 1 and
 * `PULSE_DEPTH` is 0, so a freshly-created node shows its input unchanged while both
 * uniforms are genuinely read. Raising `PULSE_DEPTH` is the intended first edit, and it is
 * also the cheapest possible check that time is arriving.
 *
 * Both blocks are READ, not merely declared, on purpose: the runtime binds by NAME, and a
 * binding a shader declares but never uses can be optimised out of the pipeline layout.
 * Keeping the reads makes the default's promise true at every layer.
 *
 * ⚑ WHY `tint` IS IN THE STRUCT (T1210). The `Params` block was already here — this node has
 * never had the point kernels' empty-start problem — but it declared ONE field whose control
 * is hand-written in `paramForField` (`amount` keeps a 0..1 slider that cannot be spelled in a
 * comment, and is ledgered as such in `declared-defaults.test.ts`). So the source anybody
 * copies demonstrated the block and NOT the two conventions that make a block worth writing:
 * `// @default <literal>` (T1184, what "Reset to default" hands back) and the trailing
 * sentence that becomes the control's own help (T1053). `tint` demonstrates both, and it
 * demonstrates the third thing that is invisible from an f32: the control's TYPE comes from
 * the field's — a `vec3f` whose NAME reads as colour becomes a display-space picker, so
 * dropping the node and dragging a swatch is the whole of §T880's *"the colour term is a
 * node"*. That is the point of putting it in the default rather than in a sentence an agent
 * may or may not read: it serves the user and the agent identically.
 *
 * WHITE, AND THEREFORE STILL A PASSTHROUGH. The starter's promise above — input unchanged,
 * both uniforms genuinely read — survives: `@default 1` splats to `[1, 1, 1]`, sRGB decode
 * of 1.0 is exactly 1.0, and multiplying by white is the identity. A knob that had to move a
 * pixel to prove it exists would have made the first thing anybody sees a picture they did
 * not ask for.
 *
 * ONE ANNOTATION THE STARTER DOES NOT DEMONSTRATE (T1862b): `@choice`, written after the
 * `@default` (`kind: f32, // @default 0 @choice  Which scene.`). It declares that the field
 * picks one of N and has no in-between, so a preset morph or a timed cue cuts it instead of
 * fading through the values between; an `i32`/`u32` field is one by its type. Neither field
 * here is a selector, and the text is stored on every node made from it, so it is described
 * in the `source` parameter's own description (`custom-wgsl.ts`) and not added to the bytes.
 *
 * ⚠ NOTHING RE-DERIVES THIS. `addNode` spreads `defaultParameters` into the document, so the
 * text is STORED on the node from the moment it is created; a user who deletes the struct is
 * editing their own bytes and reflection then honestly reports no fields. The default is a
 * starting point, not an enforcement, and there is deliberately no validation refusing a
 * shader that lacks a `Params` block (§V940: the editor recompiles per keystroke, so a hard
 * refusal blacks the node out mid-typing).
 */
export const CUSTOM_WGSL_DEFAULT_SOURCE = wgsl`${SHARED_UNIFORMS_WGSL}
struct Params {
  amount: f32,
  tint: vec3f, // @default 1  Multiplies the image — white leaves it alone, anything else colours it.
};

@group(0) @binding(0) var inputSampler: sampler;
@group(0) @binding(1) var inputTexture: texture_2d<f32>;
// Filled by the runtime from FrameEvaluationInput every frame: time, deltaTime,
// frameIndex, randomSeed, wallTime, wallDelta, absTime, absFrame, resolution, pointer.
// time laps with the timeline; absTime keeps growing (T461/T468). No other clock here.
// Every member of this block is f32, absFrame included. A POINT KERNEL's ctx.absFrame is
// u32 instead (it matches the frameIndex beside it there), so arithmetic moved between a
// shader and a kernel needs the conversion, not a paste (B119).
@group(0) @binding(2) var<uniform> frameU: SharedFrame;
// This node's own parameters, updated when you change them on the node.
@group(0) @binding(3) var<uniform> params: Params;

/** Raise this above 0 to see the shared frame block actually arriving. */
const PULSE_DEPTH: f32 = 0.0;

@fragment
fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  let color = textureSampleLevel(inputTexture, inputSampler, uv, 0.0);
  // FREE-RUNNING: absTime keeps counting across a timeline loop, so this pulse has no seam
  // at the out point. Swap it for frameU.time when the motion IS the position in the piece.
  let pulse = 1.0 + (PULSE_DEPTH * sin(frameU.absTime));
  return vec4f(color.rgb * params.amount * params.tint * pulse, color.a);
}`;

/**
 * The binding names the node wires up. Exported so `custom-wgsl.ts` and its tests agree
 * about the ABI without either of them re-typing a string literal that has to match WGSL.
 */
export const CUSTOM_WGSL_SHARED_BINDING = "frameU";
export const CUSTOM_WGSL_UNIFORM_BINDING = "params";
export const CUSTOM_WGSL_TEXTURE_BINDING = "inputTexture";
export const CUSTOM_WGSL_SAMPLER_BINDING = "inputSampler";
