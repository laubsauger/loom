import { describe, expect, it } from "vitest";

import { passStructureKey, samePassStructure } from "./plan.ts";
import type { PassDescriptor } from "./plan.ts";
import { murmurHash3x86_128, shaderIdentity } from "./shader-identity.ts";

/**
 * T2011b — A STRUCTURE KEY NAMES ITS SHADER BY A DIGEST, AND STILL TELLS EVERY CHANGE OF IT.
 *
 * The keys decide what the backend rebuilds and whether a revision may only push uniforms
 * (§V5): a key that called two different shaders the same would keep a stale pipeline on
 * screen, silently. So the digest is held to the reference algorithm's own verification
 * value, and the key to "one character anywhere is another key", "the same text is the same
 * key", and "the text itself is not in it" (the memory the row was about).
 */

/** SMHasher's `VerificationTest`: keys 0..255 bytes long, seeded 256 - n, hashed, and the hashes hashed. */
function verificationValue(): number {
  const key = new Uint8Array(256);
  const hashes = new Uint8Array(16 * 256);
  for (let length = 0; length < 256; length += 1) {
    key[length] = length;
    murmurHash3x86_128(key, length, 256 - length).forEach((word, lane) => {
      for (let byte = 0; byte < 4; byte += 1) hashes[length * 16 + lane * 4 + byte] = (word >>> (8 * byte)) & 0xff;
    });
  }
  return murmurHash3x86_128(hashes, hashes.length, 0)[0];
}

const SHADER = `// a stage — with an em dash, so the string is two-byte as the shipped ones are
@group(0) @binding(0) var<uniform> params: vec4f;
@fragment fn main() -> @location(0) vec4f { return params * ${"1.0 * ".repeat(4000)}1.0; }
`;

const effect = (shader: string): PassDescriptor =>
  ({ kind: "effect", id: "nd_a#fill", shader, target: "nd_a.out", uniforms: { gain: 1 }, uniformBinding: "params" }) as unknown as PassDescriptor;

describe("T2011b — the shader in a structure key", () => {
  it("the digest is MurmurHash3 x86_128: SMHasher's verification value", () => {
    expect(verificationValue().toString(16).toUpperCase()).toBe("B3ECE62A");
  });

  it("a key does not carry the shader's text, and is the same for the same text in another string", () => {
    const key = passStructureKey(effect(SHADER));
    expect(SHADER.length).toBeGreaterThan(20_000);
    expect(key.length).toBeLessThan(400);
    expect(key.includes("fn main")).toBe(false);
    expect(key).toContain(shaderIdentity(SHADER));
    const copy = [...SHADER].join("");
    expect(passStructureKey(effect(copy))).toBe(key);
  });

  it("one character changed anywhere, or one added, is another key, and the verifier says so too", () => {
    const at = [0, 1, 15, 16, 17, SHADER.length >> 1, SHADER.length - 2, SHADER.length - 1];
    const variants = [
      ...at.map((index) => SHADER.slice(0, index) + (SHADER[index] === "x" ? "y" : "x") + SHADER.slice(index + 1)),
      SHADER.replace("—", "-"),
      `${SHADER} `,
      SHADER.slice(1),
    ];
    const keys = new Set([passStructureKey(effect(SHADER)), ...variants.map((variant) => passStructureKey(effect(variant)))]);
    expect(keys.size).toBe(variants.length + 1);
    for (const variant of variants) expect(samePassStructure(effect(variant), effect(SHADER))).toBe(false);
    expect(samePassStructure(effect([...SHADER].join("")), effect(SHADER))).toBe(true);
  });
});
