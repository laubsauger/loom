import { prepareShader } from "@vgpu/wgsl/prepare";
import type { ShaderSource } from "vgpu";

/**
 * T1705b: vgpu 0.6.0 takes a PREPARED shader, never a WGSL string. Its `draw`, `effect` and
 * `compute` throw `VGPU-SHADER-SOURCE-UNPREPARED` on a raw string, because reflection moved
 * out of the constructors and into the build. Loom has no build step for shaders: every
 * pass's WGSL is emitted at compile time from the graph, so each one is prepared here, at
 * the moment its consumer is built.
 *
 * A prepared shader is deeply frozen data tied to no device, and vgpu validates a frozen
 * artifact once and reuses the snapshot for every later consumer of that same object. So
 * one artifact is kept per source text: passes of one node type mostly emit identical WGSL
 * (across the shipped examples, 1,800 passes carry 1,113 distinct sources per file), and a
 * recompile rebuilds every pass whose structure changed even when its shader did not.
 *
 * A refusal is never kept: every pass with a broken source throws from its own build, and
 * the backend reports it on that pass's node. The label is the path `prepareShader` hashes
 * into the artifact's mangled names; a kept artifact carries its first caller's, which
 * Loom never reads.
 */
const KEPT = 128;
const kept = new Map<string, ShaderSource>();

/**
 * T2005b — A PASS KEEPS THE ARTIFACT IT LAST BUILT, so a look switched back on reflects nothing.
 *
 * vgpu keeps every shader module and pipeline it built for the life of its device, so a
 * structural switch back to a branch seen before creates nothing on the device. What it
 * still did was REFLECT: the pom-pom show switches 243 distinct sources over its 18 looks,
 * past the {@link KEPT} sources above, and after a round of the looks every switch back
 * prepared its passes again (60-135 ms on the calling thread, measured on Dawn, 2026-12-03;
 * `docs/switch-in-cost-2026-12-03.md`).
 *
 * So a pass's artifact is held under its pass id for as long as that pass builds those
 * bytes: the bound is the documents' own passes, not a count. A pass that builds other
 * bytes (an edit of a Custom WGSL node) lets the old ones go to the bounded list above,
 * so a session of edits keeps one artifact per pass and not one per keystroke.
 */
const held = new Map<string, { readonly prepared: ShaderSource; holders: number }>();
/** The source each pass id last built. */
const heldBy = new Map<string, string>();

function remember(source: string, prepared: ShaderSource): void {
  kept.set(source, prepared);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
}

/**
 * T2007b — ARTIFACTS PREPARED AHEAD, for the passes a look switched on would build: the
 * warm-up (`prime-passes.ts`) prepares every look's shaders after a document loads, so the
 * first switch to a look reflects nothing. Held by source until a later warm-up of another
 * document state lets them go (`keepWarmShaders`); bounded by the document's own looks.
 */
const warmed = new Map<string, ShaderSource>();

/** The artifact of `source`, prepared now if it is not held, and held as a warm one. */
export function warmPreparedShader(source: string, passId: string): ShaderSource {
  const known = warmed.get(source);
  if (known !== undefined) return known;
  const prepared = preparedShader(source, passId);
  warmed.set(source, prepared);
  return prepared;
}

/** Lets every warm artifact go whose source is not in `keep`. */
export function keepWarmShaders(keep: ReadonlySet<string>): void {
  for (const source of [...warmed.keys()]) if (!keep.has(source)) warmed.delete(source);
}

/** How many warm artifacts are held, and the WGSL bytes they were prepared from. */
export function warmShaderStats(): { readonly count: number; readonly sourceBytes: number } {
  let sourceBytes = 0;
  for (const source of warmed.keys()) sourceBytes += source.length;
  return { count: warmed.size, sourceBytes };
}

export function preparedShader(source: string, label: string): ShaderSource {
  const holding = held.get(source);
  if (holding !== undefined) return holding.prepared;
  const early = warmed.get(source);
  if (early !== undefined) return early;
  const known = kept.get(source);
  if (known !== undefined) {
    // Most recently used goes last, so the eviction below drops the least recent.
    kept.delete(source);
    kept.set(source, known);
    return known;
  }
  const prepared = prepareShader(source, `${label}.wgsl`);
  remember(source, prepared);
  return prepared;
}

/**
 * The artifact of a PASS's shader, held under its id until the pass builds other bytes. The
 * pass builders call this (`buildResources`, the warm-up); a fixed shader of the backend's
 * own (a blit, a copy) is no pass and takes {@link preparedShader}.
 */
export function preparedPassShader(source: string, passId: string): ShaderSource {
  const prepared = preparedShader(source, passId);
  const previous = heldBy.get(passId);
  if (previous === source) return prepared;
  heldBy.set(passId, source);
  const holding = held.get(source);
  if (holding !== undefined) holding.holders += 1;
  else {
    held.set(source, { prepared, holders: 1 });
    kept.delete(source);
  }
  if (previous !== undefined) {
    const before = held.get(previous);
    if (before !== undefined && (before.holders -= 1) === 0) {
      held.delete(previous);
      remember(previous, before.prepared);
    }
  }
  return prepared;
}
