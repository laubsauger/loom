import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { compileGraph } from "../../compiler/index.ts";
import type { GraphDocument, GraphNode } from "../../domain/types/graph.ts";
import { TIER_B_CAPABILITIES } from "../../examples/runner.ts";
import { SHEEN_ALBEDO, SHEEN_ALBEDO_COLUMNS, SHEEN_ALBEDO_ROWS, SHEEN_ROUGHNESS_FLOOR, sheenAlbedoAt, sheenAlbedoIntegral } from "../shaders/surface-lobes.wgsl.ts";
import { authoredPoints, curveEdge, curveGraph, curveNode, CURVE_TEST_REGISTRY } from "./curve-test-support.ts";
import { shadowMeshScene } from "./shadow-mesh.fixture.ts";

const settings = {
  outputResolution: { width: 64, height: 64 },
  workingFormat: "rgba16float",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

/** The leaves' own Params idiom: a field named `sheen`, which is the author's. */
const LEAF_LIKE = `struct Params {
  sheen: f32, // @default 0.6  Roughness of the upper face.
};
fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.roughness = p.sheen;
  return o;
}`;

/** A card under a casting sun and a lamp that does not cast (a row of the light table). */
function cardScene(material: { readonly type: string; readonly parameters: Record<string, unknown> }): GraphDocument {
  const nodes: GraphNode[] = [
    authoredPoints("kernel_card", [[-1, -1, 0], [1, -1, 0], [-1, 1, 0], [1, 1, 0]]).node,
    curveNode("topology_card", "pointTopology", { connectivity: "grid", cols: 2, rows: 2 }),
    curveNode("material_card", material.type, material.parameters),
    curveNode("geometry_card", "geometry", { mode: "surface", material: "material_card" }),
    curveNode("camera_shot", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0], ortho: true, orthoHeight: 4, near: 0.1, far: 10 }),
    curveNode("light_key", "light", { kind: "directional", direction: [0.3, -0.2, -1], intensity: 1, shadows: true, shadowExtent: 3 }),
    curveNode("light_fill", "light", { kind: "point", position: [1, 1, 2], intensity: 2 }),
    curveNode("render_shot", "render", { shading: "loom", scenes: "geometry_card", camera: "camera_shot", lights: "light_key light_fill", background: [0, 0, 0, 1] }),
    curveNode("output_probe", "output"),
  ];
  return curveGraph(nodes, [
    curveEdge(["kernel_card", "out"], ["topology_card", "points"]),
    curveEdge(["topology_card", "out"], ["geometry_card", "points"]),
    curveEdge(["render_shot", "out"], ["output_probe", "input"]),
  ]);
}

/** The shadow-mesh rings as mesh instances, wearing the material. */
function ringScene(material: { readonly type: string; readonly parameters: Record<string, unknown> }): GraphDocument {
  const graph = shadowMeshScene({ geometry: { material: "material_rings" }, render: { shading: "loom" } }) as unknown as { nodes: Record<string, GraphNode> } & GraphDocument;
  return { ...graph, nodes: { ...graph.nodes, material_rings: curveNode("material_rings", material.type, material.parameters) } } as GraphDocument;
}

/** Every program a compiled scene draws with, in pass order, as one digest. */
function programs(graph: GraphDocument): string {
  const plan = compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities: TIER_B_CAPABILITIES } as never);
  const refused = plan.diagnostics.filter((entry) => entry.severity === "error").map((entry) => entry.message);
  if (refused.length > 0) throw new Error(refused.join(" | "));
  const texts = plan.passes.flatMap((pass) => ("shader" in pass && pass.shader !== undefined ? [`${pass.id}\u0001${String(pass.shader)}`] : []));
  return createHash("sha256").update(texts.join("\u0000")).digest("hex").slice(0, 16);
}

/**
 * The four scenes' programs as main compiled them at 587126e4, the commit T1928b started from,
 * each one SHA-256 over every pass's id and text. A material with every lobe off is the
 * material it was: if one of these moves, a lobe leaked into a program that did not ask for it.
 */
/*
 * T1961b (2026-12-02) re-took all four: under the casting light the lit draw reads its shadow on
 * the triangle's smooth patch (three rows of the tangent plane from the vertex stage, the lookup
 * moved in the light's block). Before: pbrCard 9d45139f9c166dc8, wgslCard e899280c4d7eae92,
 * pbrRings 8aa385e395904451, wgslRings d260c01161fe47c4.
 *
 * T1967b and B313 (2026-12-02) re-took all four: the shadow kernel is the box centred where the fragment falls in the map, its outer ring weighted by the sub-texel fraction, and a lamp's (and a coarse sun's) bias covers a plane's own depth over the kernel's reach. Before: pbrCard
 * 3356fb5f263c7d2c, wgslCard b1335f5e344a184d, pbrRings 74df83e32ba0b9ca, wgslRings
 * be43826de8c79c57.
 *
 * B311 (2026-12-02) re-took the two rings (mesh instances): a roughness or metallic below 0 (a
 * file object with no material) reads the material's. Before: pbrRings d935a6a67f4e6799,
 * wgslRings 99ce690905cd4a8c.
 */
const BEFORE_THE_LOBES = { pbrCard: "b8b76aaca72297ca", wgslCard: "aefb8146d4884e9f", pbrRings: "a08b58ad53dcff6a", wgslRings: "2c303958ff3e05af" };

const PBR = { type: "materialPbr", parameters: { color: [0.6, 0.3, 0.2, 1], roughness: 0.4 } };
const WGSL = { type: "materialWgsl", parameters: { model: "pbr", source: LEAF_LIKE } };

describe("T1928b: with every lobe off, a material draws with the programs it drew with before the lobes", () => {
  it("the same programs, pass by pass, as main before T1928b", () => {
    expect({
      pbrCard: programs(cardScene(PBR)),
      wgslCard: programs(cardScene(WGSL)),
      pbrRings: programs(ringScene(PBR)),
      wgslRings: programs(ringScene(WGSL)),
    }).toEqual(BEFORE_THE_LOBES);
  });

  it("a lobe that is on is in the lit program, and only the lobes that are on", () => {
    const litText = (graph: GraphDocument): string => {
      const plan = compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities: TIER_B_CAPABILITIES } as never);
      return plan.passes.flatMap((pass) => ("shader" in pass && pass.shader !== undefined && String(pass.shader).includes("fn fs(") && String(pass.shader).includes("lightMeta") ? [String(pass.shader)] : [])).join("\n");
    };
    const sheenOnly = litText(cardScene({ type: "materialPbr", parameters: { ...PBR.parameters, sheenLobe: true } }));
    expect([sheenOnly.includes("sheenLit"), sheenOnly.includes("fibreMix"), sheenOnly.includes("wrapLambert"), sheenOnly.includes("transmission")]).toEqual([true, false, false, false]);
    const all = litText(cardScene({ type: "materialPbr", parameters: { ...PBR.parameters, sheenLobe: true, fibreLobe: true, wrapLobe: true, transmissionLobe: true } }));
    expect([all.includes("sheenLit"), all.includes("fibreMix"), all.includes("wrapLambert"), all.includes("lit += transmission * radiance")]).toEqual([true, true, true, true]);
  });
});

describe("T1928b: the sheen's albedo table is the lobe's own integral", () => {
  /* The table the shader reads (surface-lobes.wgsl.ts) against the lobe integrated again here,
     entry by entry: the base gives up exactly what the sheen takes only if these agree. */
  it("every entry, to a thousandth", () => {
    const wrong: string[] = [];
    for (let row = 0; row < SHEEN_ALBEDO_ROWS; row += 1) {
      for (let column = 0; column < SHEEN_ALBEDO_COLUMNS; column += 1) {
        const roughness = SHEEN_ROUGHNESS_FLOOR + row / 16;
        const x = column / (SHEEN_ALBEDO_COLUMNS - 1);
        /* 192 × 192 directions: the lobe at grazing and low roughness is narrow (96 is 0.3 % short there). */
        const integral = sheenAlbedoIntegral(Math.max(x * x, 1e-4), roughness, 192);
        const stored = SHEEN_ALBEDO[row * SHEEN_ALBEDO_COLUMNS + column] as number;
        if (Math.abs(integral - stored) > 1e-3) wrong.push(`r ${roughness} x ${x}: ${stored} vs ${integral}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("read between its entries, within 0.02 of the integral (the energy test's tolerance class)", () => {
    let worst = 0;
    for (let row = 0; row < SHEEN_ALBEDO_ROWS - 1; row += 1) {
      for (let column = 0; column < SHEEN_ALBEDO_COLUMNS - 1; column += 1) {
        const roughness = SHEEN_ROUGHNESS_FLOOR + (row + 0.5) / 16;
        const x = (column + 0.5) / (SHEEN_ALBEDO_COLUMNS - 1);
        const mu = x * x;
        worst = Math.max(worst, Math.abs(Math.min(sheenAlbedoAt(mu, roughness), 1) - Math.min(sheenAlbedoIntegral(mu, roughness, 96), 1)));
      }
    }
    expect(worst).toBeLessThan(0.02);
  });
});

describe("T1928b: what a material says about its lobes", () => {
  const codes = (graph: GraphDocument) =>
    compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities: TIER_B_CAPABILITIES } as never).diagnostics.filter((entry) => entry.code === "node.scene.lobes" || entry.code === "node.materialWgsl.params").map((entry) => entry.message);

  it("a Fibre Tangent: Attribute on mesh instances is said, by the Render, once (a mesh has no `tangent` points)", () => {
    const said = codes(ringScene({ type: "materialPbr", parameters: { fibreLobe: true, fibreLobeTangent: "attribute" } }));
    expect([said.length, said[0]?.includes("a mesh carries no `tangent` points")]).toEqual([1, true]);
    /* U and V read the mesh's uv, which a Mesh File In always publishes: nothing to say. */
    expect(codes(ringScene({ type: "materialPbr", parameters: { fibreLobe: true, fibreLobeTangent: "u" } }))).toEqual([]);
  });

  it("a Fibre Tangent: Attribute on a grid with no `tangent` points is said", () => {
    const said = codes(cardScene({ type: "materialPbr", parameters: { fibreLobe: true, fibreLobeTangent: "attribute" } }));
    expect([said.length, said[0]?.includes("tangent")]).toEqual([1, true]);
  });

  it("a lobe under a Material · WGSL whose model is not PBR is said, and not drawn", () => {
    const said = codes(cardScene({ type: "materialWgsl", parameters: { model: "lambert", source: LEAF_LIKE, sheenLobe: true } }));
    expect(said.some((message) => message.includes("Sheen") && message.includes("lambert"))).toBe(true);
  });

  it("a field of the author's struct Params named like a lobe key is the author's, and the lobe is off", () => {
    const source = `struct Params {
  sheenLobeRoughness: f32, // @default 0.2
};
fn surface(s: SurfaceIn, p: Params) -> SurfaceOut {
  var o = surfaceDefaults(s);
  o.roughness = p.sheenLobeRoughness;
  return o;
}`;
    const graph = cardScene({ type: "materialWgsl", parameters: { model: "pbr", source, sheenLobe: true } });
    const said = codes(graph);
    expect(said.some((message) => message.includes("sheenLobeRoughness") && message.includes("Sheen lobe"))).toBe(true);
    /* And the program is the one with no sheen in it. */
    const plan = compileGraph({ graph, settings, registry: CURVE_TEST_REGISTRY, capabilities: TIER_B_CAPABILITIES } as never);
    expect(plan.passes.some((pass) => "shader" in pass && String(pass.shader).includes("sheenLit"))).toBe(false);
  });
});
