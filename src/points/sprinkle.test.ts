import { describe, expect, it } from "vitest";

import { SPRINKLE_STEPS, sprinkleDraws, sprinkleRand, sprinkleReference, sprinkleTable, sprinkleTriangle, sprinkleWeights } from "./sprinkle.ts";

/**
 * T1888b (a) — the arithmetic of a Sprinkle, on the CPU. The Dawn test
 * (`nodes/definitions/point-sprinkle.gpu.test.ts`) holds a device to these functions; this
 * file holds the functions to what a seed table is FOR: a place on a topology that does not
 * move when the count does, with shares that follow area.
 */

/** A (twice its area: 12), a triangle with no area between, B (4): 3 to 1. */
const THREE_TO_ONE = {
  positions: [-2, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 4, 2, 0, 4, 0, 2, 4],
  indices: [0, 1, 2, 0, 1, 1, 3, 4, 5],
};

describe("Sprinkle arithmetic (T1888b)", () => {
  it("steps are 2^32 over the golden ratio, then over the plastic number and its square", () => {
    const golden = (1 + Math.sqrt(5)) / 2;
    const plastic = 1.324717957244746;
    expect(plastic ** 3).toBeCloseTo(plastic + 1, 12);
    // Odd, and within one of the exact multiple: a wrong constant would still scatter, badly.
    [golden, plastic, plastic ** 2].forEach((ratio, d) => {
      expect((SPRINKLE_STEPS[d] as number) % 2).toBe(1);
      expect(Math.abs((SPRINKLE_STEPS[d] as number) - 2 ** 32 / ratio)).toBeLessThanOrEqual(1);
    });
  });

  it("the weights of a point are multiples of 2^-24 that sum to one exactly, for every fold", () => {
    for (let index = 0; index < 4096; index += 1) {
      const [, k1, k2] = sprinkleDraws(9, index);
      const w = sprinkleWeights(k1, k2);
      // Exact in f32 (so the device publishes these very numbers) and exact as a sum.
      w.forEach((value) => {
        expect(Math.fround(value)).toBe(value);
        expect(value).toBeGreaterThanOrEqual(0);
      });
      expect(w[0] + w[1] + w[2]).toBe(1);
    }
    // The diagonal itself and the far corner fold onto the triangle, never outside it.
    expect(sprinkleWeights(2 ** 23, 2 ** 23)).toEqual([0, 0.5, 0.5]);
    expect(sprinkleWeights(2 ** 24 - 1, 2 ** 24 - 1)).toEqual([1 - 2 ** -23, 2 ** -24, 2 ** -24]);
  });

  it("the first K points of 2K are the K points of K: a downstream prefix is a density knob", () => {
    const short = sprinkleReference(THREE_TO_ONE, 5, 500);
    const long = sprinkleReference(THREE_TO_ONE, 5, 1000);
    expect(long?.slice(0, 500)).toEqual(short);
    // And the seed is what moves them: same count, another seed, another table.
    expect(sprinkleReference(THREE_TO_ONE, 6, 500)).not.toEqual(short);
  });

  it("a triangle without area is never picked, wherever it sits in the list, and neither is a draw at the very top lost", () => {
    const table = sprinkleTable(THREE_TO_ONE);
    expect(Array.from(table.cumulative)).toEqual([12, 12, 16]);
    expect(table.last).toBe(2);
    // The boundary: 12/16 of the range is the first draw that belongs to B.
    expect(sprinkleTriangle(table, 0)).toBe(0);
    expect(sprinkleTriangle(table, 0.75 * 2 ** 24 - 1)).toBe(0);
    expect(sprinkleTriangle(table, 0.75 * 2 ** 24)).toBe(2);
    expect(sprinkleTriangle(table, 2 ** 24 - 1)).toBe(2);
    // Degenerate triangles AFTER the last one with area: the top draw still lands on area.
    const trailing = sprinkleTable({ positions: THREE_TO_ONE.positions, indices: [0, 1, 2, 3, 4, 5, 0, 1, 1, 2, 2, 2] });
    expect(trailing.last).toBe(1);
    expect(sprinkleTriangle(trailing, 2 ** 24 - 1)).toBe(1);
  });

  it("shares follow area: 3 to 1 holds within 5 points at every prefix up to 65,536, where independent draws would wander by a hundred", () => {
    /* MEASURED on the whole-number sequence, not proved: over seeds 1..200 and five shares the
       worst prefix is off its exact share by 4.5 points. One standard deviation of
       independent draws at 65,536 points is sqrt(65536 × 3/4 × 1/4) = 110.9. The bound below
       fails the moment the triangle draw stops being a golden-ratio sequence (an R3 step
       measured 9). */
    for (let seed = 1; seed <= 8; seed += 1) {
      const points = sprinkleReference(THREE_TO_ONE, seed, 65536) ?? [];
      let onA = 0;
      let worst = 0;
      points.forEach((point, index) => {
        if (point.triangle === 1) throw new Error(`point ${index} landed on the triangle without area`);
        if (point.triangle === 0) onA += 1;
        worst = Math.max(worst, Math.abs(onA - 0.75 * (index + 1)));
      });
      expect(worst).toBeLessThan(5);
    }
  });

  it("density weights a triangle by its corners: zero at all three empties it, and the shares move with the weights", () => {
    // B's corners at 0: everything lands on A.
    const onlyA = sprinkleReference({ ...THREE_TO_ONE, density: [1, 1, 1, 0, 0, 0] }, 3, 256) ?? [];
    expect(onlyA.every((point) => point.triangle === 0)).toBe(true);
    // B's corners at 3: 12×3 against 4×9, so half each (within the same 5 points).
    const even = sprinkleReference({ ...THREE_TO_ONE, density: [1, 1, 1, 3, 3, 3] }, 3, 256) ?? [];
    expect(Math.abs(even.filter((point) => point.triangle === 0).length - 128)).toBeLessThan(5);
    // Nothing to scatter on is said, not guessed.
    expect(sprinkleReference({ ...THREE_TO_ONE, density: [0, 0, 0, 0, 0, 0] }, 3, 8)).toBeNull();
  });

  it("the per-point random number belongs to the point and the seed, below one", () => {
    const values = Array.from({ length: 1000 }, (_, index) => sprinkleRand(4, index));
    expect(values.every((value) => value >= 0 && value < 1 && Math.fround(value) === value)).toBe(true);
    expect(new Set(values).size).toBeGreaterThan(990);
    expect(sprinkleRand(4, 17)).toBe(values[17]);
    expect(sprinkleRand(5, 17)).not.toBe(values[17]);
  });
});
