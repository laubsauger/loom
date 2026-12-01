import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { MAX_POINT_COUNT, POINT_COUNT_SLIDER_TRAVEL } from "../../points/packing.ts";

/**
 * §T1894b — THE POINT CEILING IS WRITTEN ONCE.
 *
 * `max: 1_000_000` was the Capacity range of the first two point nodes. Nine more copied it,
 * three of them under a comment calling it "the engine's pointset ceiling", and from then on
 * it was one: 150,000 hairs of 8 points were refused by a number nobody had derived. What a
 * pointset is bounded by is now the device's byte budget (`compiler/bindings.ts`), the
 * dispatch width it grants, and one sanity ceiling, `MAX_POINT_COUNT` in
 * `src/points/packing.ts`. This gate keeps the next point node from writing a number of its
 * own beside them.
 *
 * ## How a copy is found
 *
 * Every non-test `.ts` file under `src/nodes/definitions` and `src/points`, where a
 * producer states its count and its parameters, is read for a numeric
 * literal equal to `MAX_POINT_COUNT` or to `POINT_COUNT_SLIDER_TRAVEL` (the old million,
 * kept as how far a count slider travels), in any spelling: `1_000_000`, `1000000`, `1e6`.
 * The values come from the constants, so changing one moves the gate with it. A file with
 * such a literal is `THE_HOME` or is in `NOT_A_POINT_COUNT`, by name, with what the number
 * is there. A new file fails by name.
 *
 * ## What it cannot see
 *
 * A ceiling of another value (`max: 500_000`), a count built by arithmetic, and a number in
 * shader text (`src/nodes/shaders` parks a point at z = -1e6, a coordinate). The first is
 * held from the registry instead: `point-budget.test.ts` fails a count parameter whose
 * slider travels the shared distance and clamps there. It reads the tree rather than
 * importing what it checks, so no dependency selector finds it: it is on `test:gates` (§V957).
 */

const ROOT = resolve(import.meta.dirname, "../../..");
const TREES = ["src/nodes/definitions", "src/points"];
const THE_HOME = "src/points/packing.ts";

/** Files where the same number is something else. The value is what it is there. */
const NOT_A_POINT_COUNT: Readonly<Record<string, string>> = {
  "src/nodes/definitions/depth.ts": "bytes in a megabyte, for a model's size in its label",
};

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.(test|fixture)\.ts$/.test(name) && !/test-support\.ts$/.test(name) ? [path] : [];
  });
}

/** Every numeric literal in a line, as its value: `1_000_000`, `1000000`, `1e6`, `1.0e6`. */
function numbersIn(line: string): number[] {
  return [...line.matchAll(/(?<![\w.])\d[\d_]*(?:\.\d+)?(?:e\d+)?(?![\w.])/gi)].map((match) => Number(match[0].replaceAll("_", "")));
}

const WATCHED = new Set([MAX_POINT_COUNT, POINT_COUNT_SLIDER_TRAVEL]);

function findings(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const tree of TREES) {
    for (const path of sources(join(ROOT, tree))) {
      const lines = readFileSync(path, "utf8").split("\n").filter((line) => numbersIn(line).some((value) => WATCHED.has(value)));
      if (lines.length > 0) found[relative(ROOT, path)] = lines.length;
    }
  }
  return found;
}

describe("the point ceiling is written once (T1894b)", () => {
  const found = findings();

  it("only its home spells the ceiling or the slider's travel as a number", () => {
    const strays = Object.keys(found).filter((file) => file !== THE_HOME && !(file in NOT_A_POINT_COUNT));
    expect(strays, "a point count of its own: read MAX_POINT_COUNT, or spread POINT_COUNT_RANGE (src/nodes/definitions/point-storage.ts) on the parameter").toEqual([]);
  });

  it("the home declares each exactly once, and the two are different numbers", () => {
    const home = readFileSync(join(ROOT, THE_HOME), "utf8").split("\n");
    const declares = (value: number) => home.filter((line) => /^export const \w+ = /.test(line) && numbersIn(line).includes(value));
    expect(declares(MAX_POINT_COUNT)).toEqual([`export const MAX_POINT_COUNT = ${MAX_POINT_COUNT.toLocaleString("en-US").replaceAll(",", "_")};`]);
    expect(declares(POINT_COUNT_SLIDER_TRAVEL)).toEqual([`export const POINT_COUNT_SLIDER_TRAVEL = ${POINT_COUNT_SLIDER_TRAVEL.toLocaleString("en-US").replaceAll(",", "_")};`]);
    expect(MAX_POINT_COUNT).toBeGreaterThan(POINT_COUNT_SLIDER_TRAVEL);
  });

  it("every exemption still holds the number: a file that lost it leaves the list", () => {
    expect(Object.keys(NOT_A_POINT_COUNT).filter((file) => !(file in found))).toEqual([]);
  });

  it("the detector reads every spelling the number has been written in", () => {
    expect(numbersIn("max: 1_000_000,")).toEqual([1_000_000]);
    expect(numbersIn("const MAX_POINTS = 1000000;")).toEqual([1_000_000]);
    expect(numbersIn("capacity > 1e6 || n > 1.0e6")).toEqual([1_000_000, 1_000_000]);
    expect(numbersIn("16_000_000 points, not v16000000 or 0x16")).toEqual([16_000_000]);
  });
});
