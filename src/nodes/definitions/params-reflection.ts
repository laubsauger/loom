import type { RuntimeDiagnostic } from "../../domain/types/diagnostics.ts";
import type { ParameterDefinition, ParameterSchema, ParameterValue } from "../../domain/types/parameters.ts";
import { readColor, readNumber, readVector } from "./parameter-readers.ts";

/**
 * `struct Params` reflection — ONE reflector, shared by every node whose controls are its
 * own shader's uniform struct (T880 built it for `customWgsl`; T900 brought the point
 * kernels onto it rather than forking it).
 *
 * WHY IT LIVES HERE AND NOT IN `custom-wgsl.ts`. Nothing below knows what kind of node it
 * is reading for: it takes WGSL text and returns fields, controls and uniform values. The
 * moment a second node needed the same behaviour, keeping it inside the first node's file
 * would have meant copying it — and a copied reflector is two answers to "what does
 * `lightColor: vec4f` mean?" that drift the first time one of them learns a new type
 * (§V349). `customWgsl` re-exports `declaresUniformBlock` and `reflectParamsStruct` so its
 * own tests still read them off the node they document.
 *
 * WHAT IS *NOT* HERE: the compile-time/uniform SPLIT. This module answers "what fields did
 * the author declare and what control does each become"; whether a given key rebuilds a
 * pipeline or writes a uniform is the node manifest's business, because the two node
 * families answer it differently (a customWgsl's `source` and a kernel's `kernel` are
 * `compileTime`; every control reflected out of them is not — §V5).
 */

/** One field of a shader's `struct Params`: its name, its WGSL type, and what it is FOR. */
export interface ReflectedField {
  readonly name: string;
  readonly wgsl: string;
  /**
   * T1053 — THE AUTHOR'S OWN SENTENCE ABOUT THE KNOB, taken from the trailing `//` comment on
   * the field's line.
   *
   * A name reflects into a label (`sweepRate` → *Sweep Rate*), and a label says WHAT a control
   * is called and nothing about what turning it does. Promoting a shader's magic numbers into
   * `Params` is only half the owner's ask — *"we should at least expose artistic direction as
   * params"* — if every one of them arrives documented as "reaches the kernel as
   * `ctx.params.sweepRate`", which the user could already see by reading the struct.
   *
   * The comment is where the explanation ALREADY IS in every shader anybody writes, so this
   * reads what is there rather than inventing a second place to put it: no annotation syntax,
   * no key that has to agree with the field name, nothing to keep in step. It is strictly
   * opt-in — a field with no trailing comment reflects exactly as it did before — and it costs
   * the generated module nothing, because `extractParamsStruct` already hoists the author's
   * own bytes, comments included.
   *
   * §V852 applies: this becomes the parameter's description, so it is ONE SENTENCE.
   */
  readonly note?: string;
  /**
   * T1184 — THE AUTHOR'S OWN DEFAULT, written `@default <literal>` at the head of that same
   * trailing comment. `undefined` means the source declared none.
   *
   * WHY IT EXISTS. "Reset to default" on a reflected knob used to hand back a default nobody
   * authored: `paramForField` synthesised one from the WGSL TYPE alone — `f32 → 0`, `vec4f →
   * [1,1,1,1]` — because the shader had NOWHERE TO SAY OTHERWISE. Every ordinary node
   * definition carries a real authored default in its param schema; only the reflected surface
   * (a `customWgsl`'s `source`, a point kernel's `kernel`, and every component parameter
   * published off one of them) had to invent one. Reset therefore meant "make it 0", which is
   * not what the word means, and on a 39-knob shader like E57's it meant "black frame".
   *
   * WHY IT RIDES THE NOTE AND IS NOT A SECOND ANNOTATION BLOCK. The trailing `//` is already
   * the one place a shader author writes about a field (§T1053), it already survives into the
   * hoisted declaration, and it already reaches the inspector. A `@default` at its head is
   * read by the same scan, on the same line, in the same pass — and what follows it is still
   * the help text, so documenting a knob and defaulting it are one gesture rather than two
   * that can disagree.
   *
   * WHY IT IS DECLARED RATHER THAN REMEMBERED. The owner ruled on the fork: reset returns the
   * SHADER's default, never the value this document happens to store. So resetting `octaves`
   * in E59 Vault gives `alembic.wgsl.ts`'s 6, the same in all five files of that family — and
   * a node dropped in fresh, which has no stored value to return to, gets the same 6.
   *
   * ⚠ A MALFORMED ANNOTATION IS NOT A DECLARATION, AND STAYS VISIBLE. `@default six`, or a
   * three-number literal on a `vec2f`, leaves this `undefined` AND leaves the raw text in
   * `note` — so it shows up in the control's own help rather than being swallowed into a
   * silent type default. Refusing the compile instead was rejected: the shader editor
   * recompiles on every keystroke, so it would black out the node while `// @default 6` is
   * being typed. `src/tests/guardrails/declared-defaults.test.ts` is what makes silence
   * impossible on the SHIPPED shaders, where it would otherwise be discovered by a user.
   */
  readonly declaredDefault?: number | readonly number[];
  /**
   * T1862b — THE FIELD IS A CHOICE, NOT AN AMOUNT: the author wrote `@choice` at the head of
   * the trailing comment, after the `@default` when there is one
   * (`kind: f32, // @default 4 @choice  Which scene is drawn.`).
   *
   * A field that picks one of N pictures is a number like any other, so a preset morph faded
   * it and going from scene 4 to scene 12 showed scenes 5 to 11 on the way. The shader is the
   * only thing that knows `kind` is a selector and `gain` is not, so it says so here, in the
   * one place it already writes about the field (the `@default` argument above). The control
   * it reflects to carries `choice: true` and a morph or a timed cue then cuts it.
   *
   * An `i32` or `u32` field needs no annotation: a shader integer has no in-between, so
   * `paramForField` declares it by the type. On a vector the word means nothing and is NOT
   * consumed: it stays in the note, visible, like a malformed `@default`.
   */
  readonly choice?: true;
}

/**
 * `@default <literal>` split off the head of a note (T1184), or nothing.
 *
 * The literal is a bare number (`6`, `-0.15`, `2.0944`, `1e-3`) or a bracketed list
 * (`[0.34, 0.86, 0.38]`). Both spellings are how the value is already written in the document
 * source it is being lifted out of, which is the point: an author moving a magic number out of
 * `documents/*.ts` and into the struct types the same characters.
 *
 * Anchored at the START of the note on purpose. Unanchored, a field whose prose happens to
 * mention `@default` — a note explaining what the default means, say — would have a chunk cut
 * out of the middle of its own sentence. The declaration comes first and the sentence follows,
 * which is also how it reads.
 */
const DECLARED_DEFAULT = /^@default\s+(\[[^\]]*\]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(?:\s+|$)/;

/** `@choice` at the head of a note (T1862b). Anchored for `DECLARED_DEFAULT`'s reason. */
const DECLARED_CHOICE = /^@choice(?:\s+|$)/;

/**
 * The annotations at the head of a note, split off it: `@default <literal>` (T1184) and
 * `@choice` (T1862b), in either order, then the sentence. `@choice` is a declaration only on
 * a scalar field; anywhere else nothing is stripped and the author reads it back in the help.
 */
function splitAnnotations(note: string, wgsl: string): Pick<ReflectedField, "declaredDefault" | "choice" | "note"> {
  const scalar = componentsOf(wgsl) === 1;
  let choice = false;
  const takeChoice = (text: string | undefined): string | undefined => {
    if (!scalar || text === undefined) return text;
    const match = DECLARED_CHOICE.exec(text);
    if (match === null) return text;
    choice = true;
    const rest = text.slice(match[0].length).trim();
    return rest === "" ? undefined : rest;
  };
  const head = takeChoice(note);
  const split = head === undefined ? {} : splitDeclaredDefault(head, wgsl);
  const rest = split.declaredDefault === undefined ? split.note : takeChoice(split.note);
  return {
    ...(split.declaredDefault === undefined ? {} : { declaredDefault: split.declaredDefault }),
    ...(choice ? { choice: true as const } : {}),
    ...(rest === undefined ? {} : { note: rest }),
  };
}

/** How many numbers a WGSL type holds. Anything else reflects to no control at all. */
function componentsOf(wgsl: string): number {
  return wgsl === "vec2f" ? 2 : wgsl === "vec3f" ? 3 : wgsl === "vec4f" ? 4 : 1;
}

/**
 * ⚠ THE ARITY CHECK BELONGS HERE, WITH THE STRIP, and that is not an implementation detail:
 * whether the annotation is CONSUMED and whether it is USED have to be one decision. Split
 * across two functions, a `// @default [1, 0]` on a `vec3f` was cut out of the note by the
 * parser and then refused by the shaper, so it vanished from the help text AND from the
 * default — a typo that erased its own evidence, which is the exact silence this whole task
 * is about. So a literal that cannot mean anything for the declared type is NOT a
 * declaration: nothing is stripped, and the author reads their own `@default [1, 0]` in the
 * control's help.
 *
 * A BARE NUMBER on a vector splats, exactly as `vec3f(0.5)` does in WGSL — the common "all
 * components the same" case needs no brackets. A list must match the WGSL type's own
 * component count; a wrong length is refused rather than padded or truncated, because a
 * guessed third component is a value the author never wrote.
 */
function splitDeclaredDefault(
  note: string,
  wgsl: string,
): { declaredDefault?: number | readonly number[]; note?: string } {
  const match = DECLARED_DEFAULT.exec(note);
  const literal = match?.[1];
  if (match === null || literal === undefined) return { note };
  const components = componentsOf(wgsl);
  const rest = note.slice(match[0].length).trim();
  const kept = rest === "" ? {} : { note: rest };
  if (!literal.startsWith("[")) {
    const value = Number(literal);
    if (!Number.isFinite(value)) return { note };
    return {
      declaredDefault: components === 1 ? value : new Array<number>(components).fill(value),
      ...kept,
    };
  }
  const inner = literal.slice(1, -1).trim();
  const parts = inner === "" ? [] : inner.split(",").map((part) => Number(part.trim()));
  if (parts.length !== components || parts.some((value) => !Number.isFinite(value))) return { note };
  const only = parts[0];
  if (components === 1) return only === undefined ? { note } : { declaredDefault: only, ...kept };
  return { declaredDefault: parts, ...kept };
}

/**
 * ═══════════════════════════════════════════════════════════════════════════════════
 * THE REFLECTION MEMO (T1172) — KEYED BY THE SOURCE ITSELF, SO IT CANNOT GO STALE
 * ═══════════════════════════════════════════════════════════════════════════════════
 *
 * Every function below is a PURE function of the WGSL text, and every one of them scans
 * that text end to end — `maskComments` rewrites all 41 KB of E55's `reactor1`, then a
 * regex runs over the copy. §T1172 measured **22 reflections per frame for two
 * `customWgsl` nodes**, from FIVE per-frame call sites (`validate.ts`, `value-graph.ts`,
 * `pulse.ts`, `graph-channels.ts`, `node-references.ts`), because by design (§V163) an
 * animated document recompiles every frame and NOTHING on that path was memoised. Twenty
 * of the twenty-two came from `op('reactor1').par.*` reads: a reference resolves the
 * target's whole schema, and a `customWgsl`'s schema is this scan.
 *
 * ⚠ WHY THE KEY IS THE SOURCE STRING AND NOT A NODE, A REVISION OR A FRAME. A memo that
 * outlives an edit is a stale-value bug, and a stale SCHEMA is the worst shape of it — the
 * user adds a field, the control does not appear, and the shader binds a uniform nothing
 * writes. Keying on the input makes that unspellable rather than merely unlikely: an edited
 * source IS a different key, so a hit can only ever be an answer about the very bytes asked
 * about. There is no invalidation path to forget to call, because there is no invalidation.
 *
 * ⚠ THE BOUND FOLLOWS THE WORKING SET; IT IS NOT A COUNT (§B332, §V1047). This was a FIFO of
 * 64, on the argument that the working set is "the distinct sources in one document (a
 * handful)". The pom-pom show holds 61 distinct kernels and their group texts, 66 keys in
 * `strippedBySource`: two past the cap. From there every lookup of the oldest entry missed
 * and evicted the next one the frame was about to ask for, so each frame stripped the
 * comments of a megabyte of WGSL again: 33 ms of a 35 ms frame (2026-12-08). One document
 * with 64 sources ran at full rate and one with 66 did not.
 *
 * What the bound is FOR is the shader editor: every keystroke mints a key that nothing will
 * ask for again, and a memo that kept them all is a leak. So the memo keeps what is asked
 * for and lets go of what is not:
 *
 *  - a hit moves its entry to the young end (`recall`), so the oldest entry is the one
 *    nothing has asked for the longest: a dead keystroke, never a source a frame reads;
 *  - an evicted key leaves a FINGERPRINT (two 32-bit hashes of its text, never the text);
 *  - a miss whose fingerprint is there is a REFAULT, the proof that the limit let go of
 *    something still wanted, and it raises that memo's limit by one, for good.
 *
 * A steady working set of any size therefore misses for one pass at most after the pass
 * that filled the memo, and never again; `params-reflection.test.ts` holds that at 100 and
 * at 5,000 sources, and `points.test.ts` with 100 kernels through the pulse watcher. A memo
 * holds at most its limit: {@link SLACK} entries, or as many as it was shown to need. A
 * source a frame stops reading (a look switched off) can be let go of under typing and is
 * computed once when it is read again, which raises the limit to hold it.
 *
 * {@link SLACK} is not a limit on a document: it is where a memo's limit starts, i.e. how
 * many texts are kept before anything has been proven about the working set. The one count
 * that does bound a document is {@link FINGERPRINT_LIMIT}, the evictions a memo can
 * recognise coming back: a pass over more distinct sources than that PLUS the limit
 * refaults unseen for the excess. A fingerprint is one number, so 65,536 of them is about
 * 2 MB a memo in a session that long; a pass over that many shader sources is over a
 * gigabyte of WGSL at this show's 17.8 KB a kernel.
 */
const SLACK = 64;
const FINGERPRINT_LIMIT = 65_536;

interface MemoState {
  /** Entries kept. Starts at {@link SLACK} and grows by one per refault. */
  limit: number;
  /** Fingerprints of evicted keys, oldest first. */
  readonly evicted: Set<number>;
}

const memoStates = new WeakMap<Map<string, unknown>, MemoState>();

/** How many values `remember` has been handed, which is how many were COMPUTED. */
let remembered = 0;

/**
 * §V1047's instrument: every value a source memo was handed since the process started, i.e.
 * every reflection that actually ran. A frame of an unchanged document must not move it.
 */
export function sourceMemoComputations(): number {
  return remembered;
}

/** 53 bits of the text: FNV-1a in the high 32, a second multiplicative hash in the low 21. */
function fingerprintOf(text: string): number {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b + code, 0x85ebca6b) ^ (b >>> 15);
  }
  return (a >>> 0) * 0x200000 + (b >>> 11);
}

/**
 * The value remembered under `source`, and the mark that it is still asked for.
 *
 * Every read of a source memo goes through here: a read that went to the `Map` directly
 * would leave a live entry looking as old as the day it was computed, and the next
 * keystroke would evict it.
 */
export function recall<T>(cache: Map<string, T>, source: string): T | undefined {
  const hit = cache.get(source);
  if (hit === undefined) return undefined;
  // Below its limit nothing is evicted, so the order is not read and need not be kept.
  const state = memoStates.get(cache);
  if (state !== undefined && cache.size >= state.limit) {
    cache.delete(source);
    cache.set(source, hit);
  }
  return hit;
}

/**
 * Remember `value` under `source`; past the memo's limit the entry asked for longest ago
 * goes (see the docblock above for why that is never one a frame reads twice).
 *
 * T1177 exported it: `customWgsl`'s ASSEMBLED schema wants the same cache under the same
 * key for the same reason, and a second copy of this eviction rule is how the two would
 * drift apart. Every caller must obey the docblock above — the key is the source string,
 * the value is a pure function of it, it is read back with `recall`, and what comes back is
 * SHARED, so nothing may mutate a remembered value.
 */
export function remember<T>(cache: Map<string, T>, source: string, value: T): T {
  remembered += 1;
  let state = memoStates.get(cache);
  if (state === undefined) {
    state = { limit: SLACK, evicted: new Set() };
    memoStates.set(cache, state);
  }
  // A key this memo let go of, asked for again: the limit was below the working set.
  if (state.evicted.size > 0 && state.evicted.delete(fingerprintOf(source))) state.limit += 1;
  cache.set(source, value);
  while (cache.size > state.limit) {
    const oldest = cache.keys().next();
    if (oldest.done === true) break;
    cache.delete(oldest.value);
    state.evicted.add(fingerprintOf(oldest.value));
    if (state.evicted.size > FINGERPRINT_LIMIT) {
      const first = state.evicted.values().next();
      if (first.done !== true) state.evicted.delete(first.value);
    }
  }
  return value;
}

/**
 * Comments blanked to SPACES OF THE SAME LENGTH, so a mention of `params` in prose is not a
 * declaration and index arithmetic on the masked text still addresses the original (which is
 * what lets `extractParamsStruct` slice a declaration back out of the author's own bytes).
 *
 * A block comment loses its newlines exactly as the collapse-to-one-space version it replaces
 * did — a struct body interrupted by a multi-line `/* … *\/` parses identically before and
 * after this change. A line comment never contained its own newline to begin with.
 */
function maskComments(source: string): string {
  return maskBlockComments(source).replace(/\/\/[^\n]*/g, (match) => " ".repeat(match.length));
}

/**
 * T1053 — BLOCK comments alone, blanked the same way: the copy a `//` is looked for in.
 *
 * `maskComments` blanks both kinds, so it cannot be used to FIND a line comment. The raw
 * source cannot either: `/* holds // slashes *\/` contains a slash pair that was never a
 * comment, and reading it as one turns the tail of somebody's prose into a control's
 * description. Blanking only the block form leaves exactly the real line comments visible,
 * at their original indices.
 */
function maskBlockComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => " ".repeat(match.length));
}

/**
 * True when the source really declares `var<uniform> <name>`. Exported for the nodes' own
 * tests: the claim "the default source declares nothing that is not bound" is only worth
 * making if it is checked with the same reader the compile path uses.
 */
export function declaresUniformBlock(source: string, name: string): boolean {
  /*
   * T1172: one cache PER BINDING NAME, so the key stays the bare source and no 41 KB
   * string has to be concatenated to look an answer up. The name set is bounded by the
   * binding constants the two node families declare, so this outer map cannot grow.
   * The pattern is hoisted for the same reason: it was a `new RegExp` per call, on a
   * path that ran twenty-two times a frame.
   */
  let cache = uniformBlockAnswers.get(name);
  if (cache === undefined) {
    cache = new Map<string, boolean>();
    uniformBlockAnswers.set(name, cache);
  }
  const hit = recall(cache, source);
  if (hit !== undefined) return hit;
  let pattern = uniformBlockPatterns.get(name);
  if (pattern === undefined) {
    // No `g` flag: `test` is stateless, so one pattern is safe to share across calls.
    pattern = new RegExp(`var\\s*<\\s*uniform\\s*>\\s*${name}\\s*:`);
    uniformBlockPatterns.set(name, pattern);
  }
  return remember(cache, source, pattern.test(maskComments(source)));
}

const uniformBlockPatterns = new Map<string, RegExp>();
const uniformBlockAnswers = new Map<string, Map<string, boolean>>();

const PARAMS_STRUCT = /struct\s+Params\s*\{([^}]*)\}/;

/**
 * The fields a `struct Params { … }` declares (T880, code-first reflection). A deterministic
 * scan, not a WGSL parser — enough to turn a shader's own uniform struct into node controls,
 * so a node's parameters ARE its shader's parameters (the owner's ask; §V805). A shader with
 * no `Params` block, or one listing only `amount` (E43/E45, whose §V147 identity depends on
 * it), reflects to exactly that and no more.
 */
export function reflectParamsStruct(source: string): readonly ReflectedField[] {
  const hit = recall(reflectedFieldsBySource, source);
  if (hit !== undefined) return hit;
  return remember(reflectedFieldsBySource, source, scanParamsStruct(source));
}

/** The fields are `readonly`, so a cached array is safe to hand to every caller. */
const reflectedFieldsBySource = new Map<string, readonly ReflectedField[]>();

const INSTANCE_STRUCT = /struct\s+Instance\s*\{([^}]*)\}/;

/**
 * T1581b: the fields a Material · WGSL's `struct Instance { … }` declares — what the
 * material asks of each INSTANCE it is drawn on. The same scan as `struct Params`, so a
 * field's `// @default` and its sentence are read the same way (§V349); what differs is
 * where the value comes from: a point attribute per instance, not a control.
 */
export function reflectInstanceStruct(source: string): readonly ReflectedField[] {
  const hit = recall(instanceFieldsBySource, source);
  if (hit !== undefined) return hit;
  return remember(instanceFieldsBySource, source, scanStruct(source, INSTANCE_STRUCT));
}

const instanceFieldsBySource = new Map<string, readonly ReflectedField[]>();

const LOOKUP_STRUCT = /struct\s+Lookup\s*\{([^}]*)\}/;

/**
 * T1582b: the fields a point kernel's `struct Lookup { … }` declares — what the kernel
 * asks of each point of its LOOKUP input, by attribute name and type. The same scan as
 * `struct Instance` (§V349); each field is an attribute of the other pointset.
 */
export function reflectLookupStruct(source: string): readonly ReflectedField[] {
  const hit = recall(lookupFieldsBySource, source);
  if (hit !== undefined) return hit;
  return remember(lookupFieldsBySource, source, scanStruct(source, LOOKUP_STRUCT));
}

const lookupFieldsBySource = new Map<string, readonly ReflectedField[]>();

function scanParamsStruct(source: string): readonly ReflectedField[] {
  return scanStruct(source, PARAMS_STRUCT);
}

function scanStruct(source: string, pattern: RegExp): readonly ReflectedField[] {
  const masked = maskComments(source);
  const match = pattern.exec(masked);
  if (match === null) return [];
  const body = match[1] ?? "";
  /*
   * Where the body starts in the ORIGINAL bytes. The mask is character-for-character the same
   * length as the source (that is the whole reason it blanks rather than deletes), so an index
   * into one is an index into the other — which is what lets the field be FOUND in the masked
   * text, where a `//` cannot lie about a declaration, and its note READ from the original,
   * where the comment still exists. `match[0]` is `struct <Name> {` + body + `}`, so the body
   * ends exactly one character before the match does.
   */
  const bodyStart = match.index + match[0].length - 1 - body.length;
  const visible = maskBlockComments(source);
  const fields: ReflectedField[] = [];
  let offset = 0;
  for (const line of body.split(/[,;\n]/)) {
    const field = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z0-9_]+)/.exec(line);
    if (field?.[1] !== undefined && field[2] !== undefined) {
      // The note is looked for after the DECLARATION ENDS, not from the segment's start: the
      // masked split puts a preceding block comment inside this segment, and a note is by
      // definition something written after the `name: type` it is about.
      const note = noteAt(source, visible, bodyStart + offset + field[0].length, bodyStart + body.length);
      // T1184: the note carries BOTH the sentence and the author's default, so it is split
      // here — one scan, one line, one reading of what the author wrote about this field.
      fields.push({ name: field[1], wgsl: field[2], ...(note === undefined ? {} : splitAnnotations(note, field[2])) });
    }
    // Every delimiter this splits on is one character wide, so the running offset stays exact.
    offset += line.length + 1;
  }
  return fields;
}

/**
 * The trailing `//` note on the PHYSICAL line a field was declared on, or nothing.
 *
 * `from` is where the DECLARATION ENDED, and the scan runs to the next newline in the
 * ORIGINAL — so a block comment that opens after a field and runs on to the next line ENDS
 * that field's line, and whatever note follows the comment belongs to what is declared after
 * it rather than to this one. The `//` is then located in the BLOCK-MASKED copy, where a
 * `/* holds // slashes *\/` no longer offers a slash pair that was never a comment. Both
 * copies are exactly as long as the source, so one index addresses all three.
 *
 * Two fields written on one line share that line's note, which is the honest reading of one
 * comment about two things — write one field a line to say two things.
 */
function noteAt(source: string, visible: string, from: number, bodyEnd: number): string | undefined {
  const newline = source.indexOf("\n", from);
  const end = newline < 0 ? bodyEnd : Math.min(newline, bodyEnd);
  const comment = visible.slice(from, end).indexOf("//");
  if (comment < 0) return undefined;
  const note = source.slice(from + comment + 2, end).trim();
  return note === "" ? undefined : note;
}

/**
 * The author's `struct Params { … }` lifted OUT of their text, verbatim, plus what is left.
 *
 * A `customWgsl` never needs this: its shader is one module and the struct is already in the
 * right place. A point KERNEL is a fragment pasted into a generated module, and WGSL requires
 * declaration before use — the generated `PointCtx` carries a `params: Params` member, so
 * `Params` has to be declared ABOVE it, which is above where the kernel text is pasted.
 * Hoisting the author's own bytes (rather than re-emitting the struct from the reflected
 * fields) is deliberate: their comments and field order survive, and there is exactly one
 * declaration in the module instead of a generated one racing a pasted duplicate.
 *
 * The slice indices come from the MASKED text, whose length matches the original character
 * for character, so a `struct Params` written inside a comment is neither reflected nor cut.
 */
export function extractParamsStruct(source: string): { declaration: string; rest: string; start: number } {
  const hit = recall(extractedBySource, source);
  // T1172: a FRESH object over the cached strings. The declared return type is mutable, so
  // handing the same object to every caller would let one of them poison the cache; the
  // two strings — which are the whole cost — are shared, and the wrapper is two words.
  if (hit !== undefined) return { ...hit };
  const match = PARAMS_STRUCT.exec(maskComments(source));
  if (match === null) {
    return { ...remember(extractedBySource, source, { declaration: "", rest: source, start: source.length }) };
  }
  const start = match.index;
  const end = start + match[0].length;
  return {
    ...remember(extractedBySource, source, {
      declaration: source.slice(start, end),
      rest: `${source.slice(0, start)}${source.slice(end)}`,
      // T1523b: where the cut was, so a device position in the pasted remainder or in the
      // hoisted declaration can be put back on the author's own line.
      start,
    }),
  };
}

const extractedBySource = new Map<
  string,
  { readonly declaration: string; readonly rest: string; readonly start: number }
>();

/**
 * A colour default as the FOUR-TUPLE the parameter type is (T1184). `vector` hands back a plain
 * array; a `ColorParameter["default"]` is `[r, g, b, a]`, and the components are already known
 * to be four — this is the shape, not a re-check.
 */
function colourDefault(rgba: readonly number[]): [number, number, number, number] {
  return [rgba[0] ?? 1, rgba[1] ?? 1, rgba[2] ?? 1, rgba[3] ?? 1];
}

/**
 * What a field's name must contain for a `vec3f` or `vec4f` to be a COLOUR. One list:
 * `looksLikeColour` tests it and `REFLECTED_PARAMETER_KEYS_NOTE` quotes it, so the refusal
 * of `eyeColor.x` states the rule that made `eyeColor` a colour (§B264 (2)) and cannot state
 * another.
 */
const COLOUR_NAME_PARTS = ["colour", "color", "tint", "rgb", "albedo", "emissi"] as const;
const COLOUR_NAME = new RegExp(COLOUR_NAME_PARTS.join("|"), "i");

/** A field whose NAME reads as colour intent gets an RGBA picker; every other vector stays one. */
function looksLikeColour(name: string): boolean {
  return COLOUR_NAME.test(name);
}

/**
 * §T1641b slice 2: the naming rule above, as a reflecting node's `parameterKeysNote`.
 * Nothing in `struct Params { eyeColor: vec3f }` says its parts are r, g, b, so the refusal
 * of a key that got them wrong has to.
 */
export const REFLECTED_PARAMETER_KEYS_NOTE =
  `Its parameters are the fields of the struct Params its code declares: a vec3f or vec4f whose name contains ` +
  `${COLOUR_NAME_PARTS.slice(0, -1).join(", ")} or ${COLOUR_NAME_PARTS[COLOUR_NAME_PARTS.length - 1]} ` +
  `is a colour, with parts r, g, b, a; any other vector has parts x, y, z, w.`;

/** A readable label from a camelCase / snake_case field name. */
function labelOf(name: string): string {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** WGSL types this reflector can turn into a control AND into a uniform value. */
export const REFLECTABLE_WGSL_TYPES = ["f32", "i32", "u32", "vec2f", "vec3f", "vec4f"] as const;

/**
 * The node control a struct field maps to (T880). f32 → a number; vec2/3/4 → a vector, or an
 * RGBA picker when the NAME reads as a colour (the vec3f/vec4f fork the orchestrator flagged —
 * resolved by the author's own naming, never a guess from the bare type). Matrices, arrays and
 * textures are not v1 controls and reflect to nothing.
 */
export function paramForField(field: ReflectedField, description?: string): ParameterDefinition | undefined {
  const label = labelOf(field.name);
  /*
   * T1184: the author's `@default` if the source declared one, the TYPE's otherwise — the
   * fallbacks below are exactly what every reflected knob used to get unconditionally, and
   * what "Reset to default" then handed back. `defaultParameterValue` reads `definition.default`
   * and nothing else, so declaring it here is the whole of the fix: reset, a fresh drop, a
   * published component parameter (`internalParameterOf` resolves through this schema) and the
   * uniform mirror below all move together, because they were never separate answers.
   */
  const declared = field.declaredDefault;
  const scalar = (fallback: number): number => (typeof declared === "number" ? declared : fallback);
  const vector = (fallback: readonly number[]): number[] =>
    Array.isArray(declared) ? [...(declared as readonly number[])] : [...fallback];
  /*
   * T1053: the AUTHOR'S sentence wins over the caller's generic one. The caller's text says
   * where the value lands and how it invalidates — true for every field, and therefore worth
   * nothing to somebody who wants to know what this particular knob does.
   */
  const help = field.note ?? description ?? `Reaches the kernel as \`params.${field.name}\` (${field.wgsl}).`;
  // `amount` keeps its historical 0..1 slider so E43/E45 read exactly as they always have. Its
  // 1 is the DEFAULT half of that, and T1184 lets a source override it the same way as any
  // other field — the slider is what §V147 pins, not the number under it.
  if (field.name === "amount" && field.wgsl === "f32") {
    return { type: "number", label: "Amount", default: scalar(1), min: 0, max: 1, range: "bounded", ...(field.choice === true ? { choice: true as const } : {}), description: "Reaches the kernel as `params.amount`. Whatever your shader makes of it." };
  }
  switch (field.wgsl) {
    case "f32":
      // T1862b: an amount unless the author declared it a choice with `@choice`.
      return { type: "number", label, default: scalar(0), ...(field.choice === true ? { choice: true as const } : {}), description: help };
    case "i32":
    case "u32":
      // T1862b: a shader integer has no in-between, so it is a choice by its type: a preset
      // morph cuts it. A count that should fade through its values is declared `f32`.
      return { type: "number", label, default: scalar(0), step: 1, choice: true, description: help };
    case "vec2f":
      return { type: "vector", size: 2, label, default: vector([0, 0]), description: help };
    case "vec3f":
      return looksLikeColour(field.name)
        ? { type: "color", label, default: colourDefault(vector([1, 1, 1, 1])), space: "display", description: help }
        : { type: "vector", size: 3, label, default: vector([0, 0, 0]), description: help };
    case "vec4f":
      return looksLikeColour(field.name)
        ? { type: "color", label, default: colourDefault(vector([1, 1, 1, 1])), space: "display", description: help }
        : { type: "vector", size: 4, label, default: vector([0, 0, 0, 0]), description: help };
    default:
      return undefined;
  }
}

/**
 * THE COLLISION PAIR (T900, generalised by T1059) — a reflected field may not take a name the
 * NODE already owns.
 *
 * Reflection turns a shader's `struct Params` into node controls, so a field named after one of
 * the node's own parameters would overwrite that parameter's DEFINITION while keeping its key.
 * The key survives and its meaning does not, which is the worst shape a bug can take: for a
 * point kernel it replaced `Capacity` with a knob of the same name; for a `customWgsl` a field
 * named `source` replaced the CODE parameter, and the shader editor vanished off the node with
 * no error and no way back short of editing the file by hand (§T1059).
 *
 * The node's own parameter wins and the reflected one is dropped from the schema — so the
 * editor is always still there to fix the shader in — and the compiler refuses BY NAME rather
 * than rendering something that quietly means less than it says (§V288). Both halves take the
 * same `ownKeys`, so what is dropped and what is reported cannot come apart.
 *
 * THIS PAIR LIVES HERE, not in `points.ts` where T900 first wrote it, for the reason the whole
 * module exists: `customWgsl` needed the identical guard, and the alternative was a second copy
 * of "is this name already taken" that would drift the first time one of them learned a new case
 * (§V349). Only two things differ per caller and both are arguments: the per-field help text and
 * the diagnostic code the node reports under.
 */
export function reflectedParamSchema(
  fields: ReadonlyArray<ReflectedField>,
  ownKeys: ReadonlySet<string>,
  describe?: (field: ReflectedField) => string,
): ParameterSchema {
  const schema: ParameterSchema = {};
  for (const field of fields) {
    if (ownKeys.has(field.name)) continue;
    const definition = paramForField(field, describe?.(field));
    if (definition !== undefined) schema[field.name] = definition;
  }
  return schema;
}

/** The refusal half of the pair above: reflected names this node cannot give away. */
export function reflectedParamCollisions(
  nodeId: string,
  fields: ReadonlyArray<ReflectedField>,
  ownKeys: ReadonlySet<string>,
  code: string,
): RuntimeDiagnostic[] {
  return fields
    .filter((field) => ownKeys.has(field.name))
    .map((field) => ({
      severity: "error" as const,
      code,
      message:
        `Node "${nodeId}": struct Params declares "${field.name}", which is already a parameter of this ` +
        `node — the reflected control would have no name of its own.`,
      nodeId,
      suggestion: `Rename the field, e.g. "${field.name}Param".`,
    }));
}

/**
 * The uniform mirror of the reflected controls, shaped to each field's declared WGSL type.
 *
 * Shared for the reason the schema is: vgpu writes uniform members BY NAME into the reflected
 * layout, so a value shaped differently from its control is a silent zero or a silent drop
 * (§V288). One function means the schema above and the values here cannot come to disagree
 * about what a `vec3f` colour is (rgb, not rgba). `prefix` exists because a point kernel folds
 * these into the ONE uniform block it is allowed (`kernelFrame`), where a bare field name could
 * collide with a member the generator owns; a `customWgsl` passes no prefix and binds by the
 * author's own names.
 */
/**
 * T1719b: `paramForField(field)` per field object. A value function asks for the uniforms of
 * the same reflected fields on every frame (a compiled kernel's, a Custom WGSL's), and the
 * control a field maps to is a pure function of the field: its label, help text and default
 * were rebuilt sixty times a second to read two of their members.
 */
const controlsByField = new WeakMap<ReflectedField, ParameterDefinition | null>();
function controlOf(field: ReflectedField): ParameterDefinition | undefined {
  let control = controlsByField.get(field);
  if (control === undefined) {
    control = paramForField(field) ?? null;
    controlsByField.set(field, control);
  }
  return control ?? undefined;
}

export function reflectedUniforms(
  fields: readonly ReflectedField[],
  parameters: Readonly<Record<string, ParameterValue>>,
  prefix = "",
): Record<string, number | readonly number[]> {
  const uniforms: Record<string, number | readonly number[]> = {};
  for (const field of fields) {
    const param = controlOf(field);
    if (param === undefined) continue;
    const key = `${prefix}${field.name}`;
    if (param.type === "number") {
      uniforms[key] = readNumber(parameters, field.name, typeof param.default === "number" ? param.default : 0);
    } else if (param.type === "color") {
      // T1184: the fallback is the DEFINITION's default, which is the author's `@default` when
      // the source declared one. It used to be a bare `[1,1,1,1]` here and a `[1,1,1,1]` there,
      // two spellings of the same guess — so an unset colour bound white however the shader
      // described itself, and the control above it showed something else the moment a default
      // was declared. One answer, read off the schema this same function built.
      const rgba = readColor(parameters, field.name, param.default);
      // vec3f colour takes rgb; vec4f takes rgba — matched to the declared type.
      uniforms[key] = field.wgsl === "vec3f" ? [rgba[0] ?? 0, rgba[1] ?? 0, rgba[2] ?? 0] : rgba;
    } else if (param.type === "vector") {
      // Same reason as the colour above, and the size is not re-derived here: `vector`
      // built this default at the WGSL type's own component count, so the schema's default
      // IS the right shape by construction rather than by a second agreeing calculation.
      uniforms[key] = readVector(parameters, field.name, param.default);
    }
  }
  return uniforms;
}
