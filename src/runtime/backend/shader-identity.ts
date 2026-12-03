/**
 * T2011b — A SHADER'S TEXT, NAMED IN 128 BITS, for the per-pass structure keys (`plan.ts`).
 * It computes no key itself, so it owes §B176's ledger nothing: the key that names a shader
 * by this is the one that names it by its text before, and gates what it gated.
 *
 * A pass's structure key used to carry its WGSL verbatim, escaped by `JSON.stringify`, and
 * the whole-plan signature joined those keys again: a plan held its shader text three times
 * (the passes, `passSignatures`, `signature`). WGSL with one character outside Latin-1 (an
 * em dash in a comment) is a two-byte string, so on the pom-pom show that was 2 MB a copy and
 * about 6.5 MB a held compile; the look warm-up holds one per look (T2007b).
 *
 * Every consumer of a structure key asks one question of it, "is this the same", by string
 * equality (the backend's carry-over and program signature, `classifyRecompile`, the frame
 * loop, the previews). A key that names the text by a digest of it answers that question
 * the same way, and its plan carries the text once, in the pass.
 *
 * The digest is MurmurHash3 x86_128 (Austin Appleby, public domain; `shader-identity.test.ts`
 * holds it to SMHasher's verification value) over the text's UTF-8 bytes, with the byte count
 * beside it: deterministic, the same in every process, browser and worker, no table to grow
 * or evict. Two different texts share a name with probability about n² / 2¹²⁹ for n texts ever
 * compared, which for a million shaders is 10⁻²⁷. The bytes are what `TextEncoder` writes,
 * which is what the device is handed (WebGPU takes WGSL as a USVString, so a lone surrogate
 * reaches it as U+FFFD either way). It costs about what the `JSON.stringify` of the text it
 * replaces cost: a millisecond per million characters.
 */

const encoder = new TextEncoder();
/** Reused between calls; grows to the largest text met (three bytes a UTF-16 unit at most). */
let scratch = new Uint8Array(1 << 16);

const C1 = 0x239b961b;
const C2 = 0xab0e9789;
const C3 = 0x38b34ae5;
const C4 = 0xa1e38b93;

function rotl(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

function fmix(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return h ^ (h >>> 16);
}

/** MurmurHash3 x86_128 of the first `length` bytes, as its four 32-bit words (unsigned). */
export function murmurHash3x86_128(bytes: Uint8Array, length: number, seed: number): [number, number, number, number] {
  let h1 = seed | 0;
  let h2 = seed | 0;
  let h3 = seed | 0;
  let h4 = seed | 0;
  const blocks = length >>> 4;
  // Little-endian words, as the reference reads them, on any machine and at any offset.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let block = 0; block < blocks; block += 1) {
    const at = block << 4;
    h1 ^= Math.imul(rotl(Math.imul(view.getUint32(at, true), C1), 15), C2);
    h1 = (Math.imul(rotl(h1, 19) + h2, 5) + 0x561ccd1b) | 0;
    h2 ^= Math.imul(rotl(Math.imul(view.getUint32(at + 4, true), C2), 16), C3);
    h2 = (Math.imul(rotl(h2, 17) + h3, 5) + 0x0bcaa747) | 0;
    h3 ^= Math.imul(rotl(Math.imul(view.getUint32(at + 8, true), C3), 17), C4);
    h3 = (Math.imul(rotl(h3, 15) + h4, 5) + 0x96cd1c35) | 0;
    h4 ^= Math.imul(rotl(Math.imul(view.getUint32(at + 12, true), C4), 18), C1);
    h4 = (Math.imul(rotl(h4, 13) + h1, 5) + 0x32ac3b17) | 0;
  }
  // The last 0 to 15 bytes, little-endian into the four lanes.
  const tail = blocks << 4;
  let k1 = 0;
  let k2 = 0;
  let k3 = 0;
  let k4 = 0;
  for (let index = length - 1; index >= tail; index -= 1) {
    const offset = index - tail;
    const byte = bytes[index] as number;
    if (offset >= 12) k4 |= byte << ((offset - 12) * 8);
    else if (offset >= 8) k3 |= byte << ((offset - 8) * 8);
    else if (offset >= 4) k2 |= byte << ((offset - 4) * 8);
    else k1 |= byte << (offset * 8);
  }
  const rest = length - tail;
  if (rest > 12) h4 ^= Math.imul(rotl(Math.imul(k4, C4), 18), C1);
  if (rest > 8) h3 ^= Math.imul(rotl(Math.imul(k3, C3), 17), C4);
  if (rest > 4) h2 ^= Math.imul(rotl(Math.imul(k2, C2), 16), C3);
  if (rest > 0) h1 ^= Math.imul(rotl(Math.imul(k1, C1), 15), C2);
  h1 ^= length;
  h2 ^= length;
  h3 ^= length;
  h4 ^= length;
  h1 = (h1 + h2 + h3 + h4) | 0;
  h2 = (h2 + h1) | 0;
  h3 = (h3 + h1) | 0;
  h4 = (h4 + h1) | 0;
  h1 = fmix(h1);
  h2 = fmix(h2);
  h3 = fmix(h3);
  h4 = fmix(h4);
  h1 = (h1 + h2 + h3 + h4) | 0;
  h2 = (h2 + h1) | 0;
  h3 = (h3 + h1) | 0;
  h4 = (h4 + h1) | 0;
  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}

const hex = (h: number): string => h.toString(16).padStart(8, "0");

/** `wgsl:<bytes>:<32 hex digits>`: the same for the same text, and for no other text met in practice. */
export function shaderIdentity(text: string): string {
  if (scratch.length < text.length * 3) scratch = new Uint8Array(Math.max(scratch.length * 2, text.length * 3));
  const length = encoder.encodeInto(text, scratch).written;
  const [h1, h2, h3, h4] = murmurHash3x86_128(scratch, length, 0);
  return `wgsl:${String(length)}:${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
}
