import { hashString } from "../rng/rng.ts";

/**
 * T1860b — A TEXT EDITED BY ITS PARTS.
 *
 * A shader is kilobytes and an edit to it is usually one line. Sending the whole text to
 * change one line costs the whole text every time, so an edit names the run it replaces
 * (`old`) and what goes there (`new`).
 *
 * THE RULE: each `old` must occur EXACTLY ONCE in the text as it stands when that edit is
 * reached. The edits run in order, each on the result of the one before, and the list is
 * all or nothing: the first edit that misses, or that matches more than one place, stops
 * the list and is named by its index. An edit that matches twice is refused and never
 * applied to the first match, because which place the author meant is not in the text.
 */
export interface TextEdit {
  readonly old: string;
  readonly new: string;
}

export type TextEditOutcome =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      /** Index into the edit list of the edit that stopped it. */
      readonly edit: number;
      /** `missing`: `old` is not in the text. `ambiguous`: it is there more than once. `empty`: `old` is "". */
      readonly reason: "missing" | "ambiguous" | "empty";
      /** How many times `old` occurs (0 when missing or empty). */
      readonly occurrences: number;
    };

function occurrencesOf(text: string, needle: string): number {
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) count += 1;
  return count;
}

export function applyTextEdits(text: string, edits: readonly TextEdit[]): TextEditOutcome {
  let current = text;
  for (const [edit, { old, new: replacement }] of edits.entries()) {
    if (old.length === 0) return { ok: false, edit, reason: "empty", occurrences: 0 };
    const occurrences = occurrencesOf(current, old);
    if (occurrences !== 1) {
      return { ok: false, edit, reason: occurrences === 0 ? "missing" : "ambiguous", occurrences };
    }
    const at = current.indexOf(old);
    current = current.slice(0, at) + replacement + current.slice(at + old.length);
  }
  return { ok: true, text: current };
}

/**
 * A text named without being sent: its length and a short hash (FNV-1a, 8 hex digits).
 * Two reads with the same answer hold the same text for every purpose an agent has; it is
 * an identity for "did this change", never a security digest.
 */
export interface TextIdentity {
  readonly length: number;
  readonly hash: string;
}

export function textIdentity(text: string): TextIdentity {
  return { length: text.length, hash: hashString(text).toString(16).padStart(8, "0") };
}
