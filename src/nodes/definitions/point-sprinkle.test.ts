import { MAX_POINT_COUNT } from "../../points/packing.ts";
import { describe, expect, it } from "vitest";

import { scratchResourceId } from "../../compiler/resources.ts";
import { meshFileInNode } from "./mesh-file-in.ts";
import { pointSprinkleNode, SPRINKLE_CUMULATIVE_KEY, SPRINKLE_STATE_KEY } from "./point-sprinkle.ts";
import { pointStorageId } from "./point-storage.ts";
import { compileContext, fixturePairs } from "./test-support.ts";

/**
 * Sprinkle at the fixture level (T1888b a): what it publishes on the edge, which pose it
 * binds to, and every sentence it refuses with. Where the points land is asserted on Dawn
 * in `point-sprinkle.gpu.test.ts`; this file is the contract around them.
 */

const MESH = "mesh:12@mesh_body:meshIndices";
const PAIRS = fixturePairs(
  "mesh_body",
  [
    { name: "position", type: "vec3f", half: "read" },
    { name: "normal", type: "vec3f", half: "read" },
    { name: "uv", type: "vec2f", half: "read" },
    { name: "surface", type: "vec4f", half: "read" },
    { name: "tag", type: "u32", half: "read" },
  ],
  20,
);

const compile = (
  parameters: Record<string, unknown> = {},
  options: { topology?: string | null; pairs?: typeof PAIRS; maps?: Record<string, { attribute: string; channel?: string }> } = {},
) =>
  pointSprinkleNode.compile(
    compileContext({
      nodeId: "sprinkle_roots",
      inputs: ["points"],
      outputs: ["out"],
      pointsets: {
        points: { pairs: options.pairs ?? PAIRS, capacity: 20, ...(options.topology === null ? {} : { topology: options.topology ?? MESH }) },
      },
      parameters: parameters as never,
      ...(options.maps === undefined ? {} : { parameterMaps: options.maps }),
    }),
  );

type Pass = { id: string; shader: string; workgroups: number[]; buffers: Array<{ binding: string; resourceId: string; half?: string }>; uniforms: Record<string, number> };
const passesOf = (result: ReturnType<typeof compile>): Pass[] => result.passes as unknown as Pass[];
const errorOf = (result: ReturnType<typeof compile>) => ({
  code: result.diagnostics?.[0]?.code,
  message: result.diagnostics?.[0]?.message ?? "",
  suggestion: result.diagnostics?.[0]?.suggestion ?? "",
});

describe("Sprinkle — what it publishes (T1888b)", () => {
  it("publishes plain points that carry the binding, typed so a kernel can read it through its lookup", () => {
    const result = compile({ count: 300, blend: "uv", corner: "surface tag" });
    expect(result.diagnostics ?? []).toEqual([]);
    const out = result.pointsets?.["out"];
    expect(out?.capacity).toBe(300);
    // No topology on the edge: the triangles belong to the mesh, the points are points.
    expect(out?.topology).toBeUndefined();
    const types = Object.fromEntries(Object.entries(out?.pairs ?? {}).map(([name, ref]) => [name, ref.type]));
    expect(types).toEqual({
      position: "vec3f",
      normal: "vec3f",
      prim: "vec4u",
      primuv: "vec3f",
      id: "u32",
      seed: "f32",
      uv: "vec2f",
      surface: "vec4f",
      tag: "u32",
    });
    // Every pair is the node's own buffer, on the one half it writes and never swaps.
    for (const ref of Object.values(out?.pairs ?? {})) {
      expect(ref.buffer).toBe(pointStorageId("sprinkle_roots"));
      expect(ref.half).toBe("read");
    }
    expect(result.scratch?.find((entry) => entry.key === "@points")).toMatchObject({ kind: "bufferPair", swap: false });
  });

  it("reaches the triangles through the buffer the mesh claim names, in both passes, and walks them in ONE invocation", () => {
    const [bind, sample] = passesOf(compile({ count: 300 }));
    for (const pass of [bind, sample]) {
      expect(pass?.buffers.find((entry) => entry.binding === "meshIndices")?.resourceId).toBe("mesh_body:meshIndices");
    }
    expect(bind?.workgroups).toEqual([1, 1, 1]);
    expect(bind?.uniforms["triangles"]).toBe(12);
    // firstRun is declared, so the backend writes it: without it a rebuilt mesh would not bind again.
    expect(bind?.uniforms).toHaveProperty("firstRun");
    expect(sample?.workgroups).toEqual([Math.ceil(300 / 64), 1, 1]);
    expect(scratchSizes(compile({ count: 300 }))).toEqual({ [SPRINKLE_CUMULATIVE_KEY]: 12, [SPRINKLE_STATE_KEY]: 8 });
    expect(bind?.buffers.map((entry) => entry.resourceId)).toContain(scratchResourceId("sprinkle_roots", SPRINKLE_STATE_KEY));
  });

  it("the stamp moves with everything the binding depends on, and with nothing else", () => {
    const stamp = (parameters: Record<string, unknown>, options: Parameters<typeof compile>[1] = {}): number =>
      passesOf(compile(parameters, options))[0]?.uniforms["stamp"] as number;
    const base = stamp({ count: 300, seed: 4 });
    expect(stamp({ count: 300, seed: 4 })).toBe(base);
    expect(stamp({ count: 301, seed: 4 })).not.toBe(base);
    expect(stamp({ count: 300, seed: 5 })).not.toBe(base);
    expect(stamp({ count: 300, seed: 4 }, { topology: "mesh:11@mesh_body:meshIndices" })).not.toBe(base);
    expect(stamp({ count: 300, seed: 4 }, { maps: { density: { attribute: "uv", channel: "x" } } })).not.toBe(base);
    expect(stamp({ count: 300, seed: 4, blend: "uv" })).not.toBe(base);
    // Density as a constant fixes nothing (Count fixes the total), so it is not part of it.
    expect(stamp({ count: 300, seed: 4, density: 7 })).toBe(base);
  });
});

function scratchSizes(result: ReturnType<typeof compile>): Record<string, number> {
  return Object.fromEntries((result.scratch ?? []).filter((entry) => entry.kind === "buffer").map((entry) => [entry.key, (entry as { capacity: number }).capacity]));
}

describe("Sprinkle — the reference pose (T1888b)", () => {
  it("binds to rest and restNormal when the mesh carries them, else to position and normal", () => {
    const region = (pass: Pass | undefined, name: string, pairs: typeof PAIRS): boolean =>
      (pass?.shader ?? "").includes(`pk_0[${(pairs[name]?.offset ?? -4) / 4}u + a * 4u]`);
    const plain = passesOf(compile({ count: 64 }));
    expect(region(plain[0], "position", PAIRS)).toBe(true);

    const posed = fixturePairs(
      "mesh_body",
      [
        { name: "position", type: "vec3f", half: "read" },
        { name: "normal", type: "vec3f", half: "read" },
        { name: "rest", type: "vec3f", half: "read" },
        { name: "restNormal", type: "vec3f", half: "read" },
      ],
      20,
    );
    const bound = passesOf(compile({ count: 64 }, { pairs: posed }));
    for (const pass of bound) {
      expect(region(pass, "rest", posed)).toBe(true);
      expect(region(pass, "position", posed)).toBe(false);
    }
    expect(region(bound[1], "restNormal", posed)).toBe(true);
    expect(region(bound[1], "normal", posed)).toBe(false);
  });

  it("Mesh File In keeps the unposed vertices on the edge while a clip poses position", () => {
    const meshEdge = (parameters: Record<string, unknown>) =>
      meshFileInNode.compile(compileContext({ nodeId: "mesh_body", inputs: [], outputs: ["out"], parameters: { vertices: 20, triangles: 12, ...parameters } as never })).pointsets?.["out"];
    const still = meshEdge({});
    expect(still?.pairs["rest"]).toBeUndefined();

    const playing = meshEdge({ joints: "0:root@0,0,0 1:tip<0@0,1,0", clip: "wave", clipFrames: 30 });
    // position is the clip pass's own storage; rest is the fed buffer's position region, by reference.
    expect(playing?.pairs["position"]?.buffer).toBe(pointStorageId("mesh_body"));
    expect(playing?.pairs["rest"]).toEqual({ ...still?.pairs["position"] });
    expect(playing?.pairs["restNormal"]).toEqual({ ...still?.pairs["normal"] });
    // The joints-carrying layout puts position where the plain one does (T1401b), which is what the line above leans on.
    expect(playing?.topology).toBe(still?.topology);
  });
});

describe("Sprinkle — what it refuses, by name (T1888b)", () => {
  it("a pointset that is not a mesh", () => {
    for (const [topology, said] of [
      [null, "no topology (plain points)"],
      ["strips:5x4", "strips topology"],
      ["grid:5x4", "grid topology"],
    ] as const) {
      const error = errorOf(compile({}, { topology }));
      expect(error.code).toBe("node.points.sprinkle");
      expect(error.message).toBe(`Node "sprinkle_roots": Sprinkle scatters on triangles, and the incoming pointset claims ${said}, not a mesh.`);
      expect(error.suggestion).toContain("Mesh File In");
    }
  });

  it("a map on anything but Density, and a Density map the mesh cannot answer", () => {
    expect(errorOf(compile({}, { maps: { count: { attribute: "uv" } } }))).toMatchObject({
      code: "node.parameter.map",
      message: 'Node "sprinkle_roots": count is in map mode, but a Sprinkle maps only "density".',
    });
    const missing = errorOf(compile({}, { maps: { density: { attribute: "mask" } } }));
    expect(missing.code).toBe("node.parameter.map");
    expect(missing.message).toContain('Density maps attribute "mask", which the incoming pointset does not carry.');
    expect(missing.suggestion).toContain("normal, position, surface, tag, uv");
    // A vector needs its channel said; an f32 or a named channel compiles.
    expect(errorOf(compile({}, { maps: { density: { attribute: "uv" } } })).code).toBe("node.parameter.map");
    expect(compile({}, { maps: { density: { attribute: "uv", channel: "y" } } }).diagnostics ?? []).toEqual([]);
  });

  it("carried attributes it cannot carry", () => {
    expect(errorOf(compile({ blend: "heat" })).message).toBe('Node "sprinkle_roots": Blend names "heat", which the incoming mesh does not carry.');
    expect(errorOf(compile({ blend: "heat" })).suggestion).toBe("It provides: normal, position, surface, tag, uv.");
    expect(errorOf(compile({ blend: "tag" })).message).toBe('Node "sprinkle_roots": Blend names "tag", which is u32: a blend of whole numbers is not one of them.');
    expect(errorOf(compile({ blend: "tag" })).suggestion).toBe("Name it in From Corner instead.");
    // Two classes, two codes (T1641b): a name the mesh may yet carry is not the same finding as one no mesh can.
    expect(errorOf(compile({ blend: "heat" })).code).toBe("node.points.sprinkle");
    expect(errorOf(compile({ blend: "tag" })).code).toBe("node.points.sprinkle.carry");
    expect(errorOf(compile({ corner: "prim" })).message).toBe('Node "sprinkle_roots": From Corner names "prim", which a Sprinkle publishes itself.');
    expect(errorOf(compile({ blend: "uv", corner: "uv" })).message).toBe('Node "sprinkle_roots": "uv" is named twice in Blend and From Corner; an attribute is carried one way.');
  });

  it("a Count no pointset holds", () => {
    // T1894b: the bound is the engine's one sanity ceiling, not a number of this node's own.
    // Above the old million it compiles; one past the ceiling it is refused by name.
    expect(compile({ count: 1_000_001 }).diagnostics ?? []).toEqual([]);
    expect(errorOf(compile({ count: MAX_POINT_COUNT + 1 }))).toMatchObject({
      code: "node.points.capacity",
      message: `Node "sprinkle_roots": Count is ${MAX_POINT_COUNT + 1}; a pointset holds 1 to ${MAX_POINT_COUNT} points.`,
    });
  });
});
