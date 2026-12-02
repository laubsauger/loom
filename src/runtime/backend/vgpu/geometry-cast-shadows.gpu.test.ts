import { describe, expect, it } from "vitest";

import type { CompiledGraph } from "../../../compiler/index.ts";
import { cameraPayloadMatrix, transformPoint } from "../../../domain/geometry/camera.ts";
import type { ProjectSettings } from "../../../domain/types/graph.ts";
import { CASTER_MESHES, CASTERS_EYE, CASTERS_LOOK_AT, castersScene, type CastersScene } from "../../../nodes/definitions/shadow-casters.fixture.ts";
import { renderHeadless } from "../../../tests/headless/render-harness.ts";
import { nodeGpuHost, probeDawn } from "./node-gpu-host.ts";

/**
 * T1988b on a REAL device, to the byte (§V147): a Geometry's own Cast Shadows, off.
 *
 * Why it matters: a body whose shadow nobody sees (the pom-pom suit's pins, a fur coat's nap)
 * was drawn by every casting light's shadow pass, and the one way out was a list on every
 * light naming it. The switch must take the body out of the shadow and out of NOTHING else:
 * the body is still lit and still receives the shadows of others.
 *
 * The scene is `shadow-casters.fixture.ts` with one casting light above the box, as a sun, a
 * spot and a point light: the box shadows the floor, and the lid hanging over the box
 * shadows the box's top. Every claim is one picture against another.
 */

const SIZE = 128;
const SETTINGS: ProjectSettings = {
  outputResolution: { width: SIZE, height: SIZE },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
};

const matrix = cameraPayloadMatrix({ eye: CASTERS_EYE, lookAt: CASTERS_LOOK_AT, fovDeg: 55, near: 0.1, far: 100, ortho: false, orthoHeight: 2 }, 1);
function texel(bytes: Uint8Array, world: readonly [number, number, number]): number[] {
  const clip = transformPoint(matrix, world);
  const x = Math.floor(((clip[0] / clip[3]) * 0.5 + 0.5) * SIZE);
  const y = Math.floor((0.5 - (clip[1] / clip[3]) * 0.5) * SIZE);
  const at = (y * SIZE + x) * 4;
  return [bytes[at] ?? -1, bytes[at + 1] ?? -1, bytes[at + 2] ?? -1];
}

async function render(options: CastersScene): Promise<{ bytes: Uint8Array; plan: CompiledGraph }> {
  const probe = await probeDawn();
  if (!probe.available) throw new Error(`Dawn unavailable: ${probe.error}`);
  const result = await renderHeadless({ host: nodeGpuHost(), graph: castersScene(options), settings: SETTINGS, frames: 2, fps: 60, outputNodeId: "render_shot", outputPortId: "out", meshes: CASTER_MESHES });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const frame = result.frames[result.frames.length - 1];
  if (frame === undefined) throw new Error("no frame captured");
  return { bytes: frame.bytes, plan: result.plan };
}

/** The box's draws in the top light's sweep (one sweep for a sun and a spot, six faces for a point light). */
const boxSweepDraws = (plan: CompiledGraph): number => plan.passes.filter((pass) => pass.kind === "draw" && /:shadow:0(?::face\d)?:1$/.test(pass.id)).length;

/**
 * Per light kind: the light, a floor place in the box's shadow, a place on the box's top in
 * the lid's shadow, and one on the box's top in no shadow. A sun slanted toward +X throws the
 * lid's shadow 0.45 m along X onto the box (1.5 m below it) and the box's onto the floor up to
 * x = 1.45; a spot and a point light straight above throw the lid's 2.5 times its size (±0.5 m)
 * onto the box's top and the box's 1.6 times its size onto the floor.
 */
const KINDS = [
  { kind: "sun", light: { kind: "directional", direction: [0.3, -1, 0] }, floor: [1.25, 0, 0.5], shaded: [0.45, 1.5, 0], lit: [-0.6, 1.5, 0.6] },
  { kind: "spot", light: { kind: "spot", direction: [0, -1, 0], cone: 100 }, floor: [-1.35, 0, 0.9], shaded: [0, 1.5, 0], lit: [0.75, 1.5, 0.75] },
  { kind: "point", light: {}, floor: [-1.35, 0, 0.9], shaded: [0, 1.5, 0], lit: [0.75, 1.5, 0.75] },
] as const;

describe("a Geometry's Cast Shadows, off, on Dawn (T1988b, §V147)", () => {
  for (const { kind, light, floor, shaded, lit } of KINDS) {
    it(`under a ${kind}: casts nothing, is still lit, still receives, and its sweep draws are gone`, async () => {
      const scene = (top: Record<string, unknown>, geometry: CastersScene["geometry"] = {}): CastersScene => ({ top: { ...light, ...top }, side: null, geometry });
      const casting = await render(scene({}));
      const off = await render(scene({}, { box: { castShadows: false } }));

      // Pixel-exact against the scene that leaves it out of the light's shadow pass by the list.
      const listed = await render(scene({ shadowExclude: "geometry_box" }));
      expect(Array.from(off.bytes)).toEqual(Array.from(listed.bytes));

      // Its shadow on the floor is gone: there the floor is as lit as with no shadow at all.
      const unshadowed = await render(scene({ shadows: false }));
      expect(texel(casting.bytes, floor)).not.toEqual(texel(unshadowed.bytes, floor));
      expect(texel(off.bytes, floor)).toEqual(texel(unshadowed.bytes, floor));

      // It still RECEIVES: the lid's shadow lies on its top as before, and is the lid's.
      const lidOff = await render(scene({}, { box: { castShadows: false }, lid: { castShadows: false } }));
      expect(texel(off.bytes, shaded)).toEqual(texel(casting.bytes, shaded));
      expect(texel(off.bytes, shaded)).not.toEqual(texel(lidOff.bytes, shaded));

      // It is still LIT: its top in the light is what it was, and is the light's.
      const dark = await render(scene({ intensity: 0 }, { box: { castShadows: false } }));
      expect(texel(off.bytes, lit)).toEqual(texel(casting.bytes, lit));
      expect(texel(off.bytes, lit)).not.toEqual(texel(dark.bytes, lit));

      // And the pass list says why: the box has draws in the light's sweep only when it casts.
      expect(boxSweepDraws(casting.plan)).toBe(kind === "point" ? 6 : 1);
      expect(boxSweepDraws(off.plan)).toBe(0);
    }, 240_000);
  }
});
