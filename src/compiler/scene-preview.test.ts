import { describe, expect, it } from "vitest";

import { compileGraph } from "./index.ts";
import { createNodeRegistry } from "../nodes/registry/registry.ts";
import { allNodeDefinitions } from "../nodes/definitions/index.ts";
import { cameraPayloadMatrix } from "../domain/geometry/camera.ts";
import { sceneSurfaceWgsl } from "../nodes/shaders/scene-render.wgsl.ts";
import { scenePreviewBallWgsl } from "../nodes/shaders/scene-preview.wgsl.ts";
import { DEFAULT_MATERIAL, SCENE_PAYLOAD_KINDS } from "../domain/types/scene.ts";
import type { ScenePayloadKind } from "../domain/types/scene.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { DrawPassDescriptor } from "../runtime/backend/plan.ts";
import type { ResolvedOutput } from "./types.ts";

/**
 * T462 (§V85): a scene payload previews as ITSELF in a stock scene — never a borrowed
 * downstream image. What these tests pin is the contract, not the picture (the picture
 * is the GPU test's and the look pass's job):
 *
 *  - §V309: no preview sink, no pass, no target, no bytes — the synthesis rides the
 *    same sink set as every other preview.
 *  - The payload reaches the pass as VALUES with the render's own field names, so the
 *    animate path drives an orbiting light's preview as a uniform write (§V5).
 *  - Keyed on the payload KIND (§V316/§V319): every camera/light/geometry/material —
 *    present and future — is covered by construction.
 *
 * T532 replaced the last clause of that list. It used to read "and geometry deliberately
 * is not", and the reasoning was that a geometry's shape is its upstream splat and its
 * look is the material node's ball. True of the PARTS; false of the THING — the pairing,
 * the instance shape and scale, and the material overrides the node composes are visible
 * nowhere else, so the node showed nothing and read as broken. Absent, not broken, for as
 * long as three of four kinds looked like a finished feature.
 *
 * The kind sweep at the bottom is the part that matters: it iterates
 * `SCENE_PAYLOAD_KINDS`, which the type system keeps exhaustive, so kind N+1 fails HERE
 * until someone writes its variant (§V437).
 */

const registry = createNodeRegistry(allNodeDefinitions).view();

const SETTINGS = {
  outputResolution: { width: 64, height: 64 },
  workingFormat: "rgba8unorm",
  randomSeed: 7,
  previewLongEdge: 192,
  previewFps: 20,
  limits: { maxResolution: 4096, maxDispatch: 65535, maxBufferBytes: 268_435_456, memoryBudgetBytes: 1_073_741_824 },
} as never;

const CAPABILITIES = {
  tier: "B",
  features: [],
  formats: ["rgba8unorm", "rgba8unorm-srgb", "rgba16float", "r32float"],
  timestampQuery: false,
  limits: { maxTextureDimension2D: 8192 },
} as never;

function node(id: string, type: string, parameters: Record<string, unknown> = {}, label?: string): GraphNode {
  return {
    id,
    type,
    definitionVersion: 1,
    position: { x: 0, y: 0 },
    parameters,
    ...(label === undefined ? {} : { label }),
  } as never;
}

function graphOf(nodes: GraphNode[], edges: Record<string, unknown> = {}): GraphDocument {
  return {
    revision: 1,
    nodes: Object.fromEntries(nodes.map((entry) => [entry.id, entry])),
    edges,
    groups: {},
  } as never;
}

const compile = (graph: GraphDocument, sinks: Array<{ nodeId: string; portId: string }>) =>
  compileGraph({
    graph,
    settings: SETTINGS,
    registry,
    capabilities: CAPABILITIES,
    sinks: sinks.map((sink) => ({ ...sink, kind: "preview" as const })),
  } as never);

/** A geometry wearing whatever the case under test wants to see reach the picture. */
function geometryGraph(parameters: Record<string, unknown>): GraphDocument {
  return graphOf(
    [
      node("grid", "pointGrid", { cols: 8, rows: 8 }, "grid1"),
      node("geo", "geometry", parameters, "geo1"),
    ],
    {
      e1: { id: "e1", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
    },
  );
}

/**
 * T563: the synthesis rides the OUTPUT ROW — the preview program owns the target and
 * runs the draws on the preview cadence. The main plan carries neither, and
 * `mainPlanIsClean` pins that absence in every test below.
 */
const previewPasses = (compiled: { outputs: ReadonlyArray<ResolvedOutput> }) =>
  compiled.outputs.flatMap((output) =>
    (output.synthesis?.passes ?? []).filter((pass) => pass.id.includes("#scenePreview")),
  ) as DrawPassDescriptor[];

const mainPlanIsClean = (compiled: {
  passes: ReadonlyArray<unknown>;
  resources: ReadonlyArray<{ id: string }>;
}): boolean =>
  !compiled.passes.some((pass) => String((pass as { id: string }).id).includes("#scenePreview")) &&
  !compiled.resources.some((resource) => resource.id.startsWith("preview:scene:"));

const rowById = (compiled: { outputs: ReadonlyArray<ResolvedOutput> }, resourceId: string) =>
  compiled.outputs.find((output) => output.resourceId === resourceId);

describe("scene payload previews are sink-gated (T462, §V309)", () => {
  it("no sink means no pass, no target, no output row", () => {
    const compiled = compile(graphOf([node("cam", "camera", {}, "cam1")]), []);
    expect(previewPasses(compiled)).toEqual([]);
    expect(compiled.resources.some((resource) => resource.id.startsWith("preview:scene:"))).toBe(false);
    expect(compiled.outputs.some((output) => output.resourceId.startsWith("preview:scene:"))).toBe(false);
  });

  it("a watched camera renders the stock scene through ITS OWN matrix", () => {
    const compiled = compile(
      graphOf([node("cam", "camera", { eye: [4, 2, 7], fov: 30 }, "cam1")]),
      [{ nodeId: "cam", portId: "out" }],
    );
    const pass = previewPasses(compiled)[0];
    expect(pass).toBeDefined();
    // The payload's exact matrix, square aspect — a borrowed render would frame at the
    // project aspect and go blank with nothing connected (§V85, both refuted here).
    const expected = cameraPayloadMatrix(
      { eye: [4, 2, 7], lookAt: [0, 0, 0], fovDeg: 30, near: 0.1, far: 100, ortho: false, orthoHeight: 2 },
      1,
    );
    expect(pass?.uniforms?.["viewProjection"]).toEqual(Array.from(expected));
    // T563: the target is the PREVIEW PROGRAM's (depth-tested, sized to the granted
    // tile) — the row carries the synthesis and the plan carries nothing.
    const row = rowById(compiled, "preview:scene:cam:out");
    expect(row?.synthesis?.depth).toBe(true);
    // T561: a CAMERA payload is deliberately NOT orbitable — the tile draws through the
    // payload's own matrix, and an inspection override would falsify the one thing it
    // shows. Every other payload kind carries a basis (asserted in the kind sweep).
    expect(row?.synthesis?.orbit).toBeUndefined();
    // The nominal size the request path reads (T502's base-tile rule). Square because
    // this fixture's project is square; T663 makes the short edge the project's.
    expect(row?.size).toEqual([384, 384]);
    expect(mainPlanIsClean(compiled)).toBe(true);
  });

  it("a watched light lights the default ball with ONLY itself — zero ambient", () => {
    const compiled = compile(
      graphOf([node("sun", "light", { kind: "point", intensity: 2, position: [1, 2, 3] }, "sun1")]),
      [{ nodeId: "sun", portId: "out" }],
    );
    const pass = previewPasses(compiled)[0];
    expect(pass?.uniforms?.["ambientColor"]).toEqual([0, 0, 0, 0]);
    expect(pass?.uniforms?.["baseColor"]).toEqual([...DEFAULT_MATERIAL.baseColor]);
    expect(pass?.uniforms?.["light0Meta"]).toEqual([1, 2, 0, 0]);
    expect(pass?.uniforms?.["light0Vector"]).toEqual([1, 2, 3, 0]);
  });

  it("a watched material wears its own values and binds its own maps", () => {
    const graph = graphOf(
      [
        node("plate", "checker", {}, "plate1"),
        node("skin", "materialPhong", { color: [1, 0, 0, 1], shininess: 24 }, "skin1"),
      ],
      {
        m1: { id: "m1", source: { nodeId: "plate", portId: "out" }, target: { nodeId: "skin", portId: "albedo" } },
      },
    );
    const compiled = compile(graph, [{ nodeId: "skin", portId: "out" }]);
    const pass = previewPasses(compiled)[0];
    expect(pass).toBeDefined();
    // Display-space red decodes to linear red exactly (0/1 fixed points, §V56).
    expect(pass?.uniforms?.["baseColor"]).toEqual([1, 0, 0, 1]);
    expect((pass?.uniforms?.["specular"] as number[])[3]).toBe(24);
    // Two stock lights: warm key plus a fill whose z-lambert is zero at the centre.
    expect(pass?.uniforms?.["light1Meta"]).toBeDefined();
    // The map is the material's OWN wired texture, bound by its plan resource id.
    const albedo = pass?.textures?.find((texture) => texture.binding === "albedoMap");
    expect(albedo?.resourceId).toBe("target:plate:out");
  });

  it("a watched geometry draws its OWN object, backdrop first (T532, §V384)", () => {
    const compiled = compile(geometryGraph({ mode: "surface" }), [{ nodeId: "geo", portId: "out" }]);
    const passes = (rowById(compiled, "preview:scene:geo:out")?.synthesis?.passes ??
      []) as DrawPassDescriptor[];
    // Backdrop then object, and only the backdrop clears: an unlit object on unpainted
    // black is not a preview (§V384, E25's invisible screen).
    expect(passes.map((pass) => pass.id)).toEqual([
      "geo#scenePreviewBackdrop:out",
      "geo#scenePreview:out",
    ]);
    expect(passes.map((pass) => pass.clear)).toEqual([true, false]);
    // It binds the geometry's OWN points — a geometry with none is not a geometry.
    const object = passes[1];
    expect(object?.buffers?.[0]?.binding).toBe("positions");
    // The 8×8 grid the pointset declares: 7×7 cells, two triangles each.
    expect(object?.vertexCount).toBe(7 * 7 * 6);
    expect(object?.uniforms?.["grid"]).toEqual([8, 8, 0, 0]);
  });

  it("a watched MESH surface draws its triangles, not only the backdrop (B247)", () => {
    // A Mesh File In wired to a Surface geometry: the tile used to fall through the grid
    // parse and show the backdrop alone — a loaded hull that read as an empty node.
    const compiled = compile(
      graphOf(
        [
          node("mesh", "meshFileIn", { vertices: 24, triangles: 12 }, "mesh_hull"),
          node("geo", "geometry", { mode: "surface" }, "geometry_hull"),
        ],
        { e1: { id: "e1", source: { nodeId: "mesh", portId: "out" }, target: { nodeId: "geo", portId: "points" } } },
      ),
      [{ nodeId: "geo", portId: "out" }],
    );
    const passes = (rowById(compiled, "preview:scene:geo:out")?.synthesis?.passes ?? []) as DrawPassDescriptor[];
    expect(passes.map((pass) => pass.id)).toEqual(["geo#scenePreviewBackdrop:out", "geo#scenePreview:out"]);
    const object = passes[1];
    // The file's own connectivity and normals, exactly what the Render binds for it.
    expect(object?.vertexCount).toBe(12 * 3);
    expect(object?.buffers?.map((buffer) => buffer.binding)).toEqual(
      expect.arrayContaining(["positions", "meshIndices", "meshNormals"]),
    );
    // Drawn where it is: the tile frames the object, it does not move it (identity model).
    expect(object?.uniforms?.["model"]).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    // B250's legitimate case: now that the object IS drawn, the orbit is handed it.
    expect(rowById(compiled, "preview:scene:geo:out")?.synthesis?.orbit?.passIds).toEqual(["geo#scenePreview:out"]);
  });

  it("a watched MESH-INSTANCE geometry shows the backdrop alone, and is offered no orbit (T1581b, B250, T1655b)", () => {
    // The tile's instanced draw is slice D of T1581b. Until then the tile is an honest
    // empty frame — never the box a primitive would draw in the mesh's place. B250 handed
    // the orbit an empty pass list so it would not throw; T1655b: an orbit that moves no
    // pass put a camera toggle on a tile where no drag changes a pixel, so there is none,
    // and the row says why in its place.
    const compiled = compile(
      graphOf(
        [
          node("mesh", "meshFileIn", { vertices: 24, triangles: 12 }, "mesh_shape"),
          node("grid", "pointGrid", { cols: 4, rows: 4 }, "grid_places"),
          node("geo", "geometry", { mode: "instances", shape: "mesh" }, "geometry_instances"),
        ],
        {
          e1: { id: "e1", source: { nodeId: "mesh", portId: "out" }, target: { nodeId: "geo", portId: "mesh" } },
          e2: { id: "e2", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
        },
      ),
      [{ nodeId: "geo", portId: "out" }],
    );
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const synthesis = rowById(compiled, "preview:scene:geo:out")?.synthesis;
    expect(synthesis?.passes.map((pass) => pass.id)).toEqual(["geo#scenePreviewBackdrop:out"]);
    expect(synthesis?.orbit).toBeUndefined();
    expect(rowById(compiled, "preview:scene:geo:out")?.previewCamera).toEqual({
      kind: "none",
      reason: { because: "nothing-drawn" },
    });
  });

  it("INSTANCING is visible: the worn primitive and its scale reach the picture (T532)", () => {
    const compiled = compile(
      geometryGraph({ mode: "instances", shape: "octahedron", scale: 0.25 }),
      [{ nodeId: "geo", portId: "out" }],
    );
    const object = rowById(compiled, "preview:scene:geo:out")?.synthesis?.passes.find(
      (pass) => pass.id === "geo#scenePreview:out",
    ) as DrawPassDescriptor;
    // shape 2 = octahedron in the Render's own encoding, and the node's own scale — the
    // two things a geometry node uniquely decides, neither visible anywhere upstream.
    expect(object?.uniforms?.["instance"]).toEqual([0.25, 2, 0, 0]);
    expect(object?.vertexCount).toBe(36);
    // One instance per capacity slot, exactly as the Render draws it.
    expect(object?.instances).toBe(4096);
  });

  it("MATERIAL OVERRIDES are visible: the composed material, not the referenced one (T532)", () => {
    const compiled = compile(
      // 0/1 fixed points of the display decode (§V56): the tint arrives exactly.
      geometryGraph({ mode: "surface", tint: [1, 0, 0, 1] }),
      [{ nodeId: "geo", portId: "out" }],
    );
    const object = rowById(compiled, "preview:scene:geo:out")?.synthesis?.passes.find(
      (pass) => pass.id === "geo#scenePreview:out",
    ) as DrawPassDescriptor;
    // The COMPOSED material: the default material's 0.8 grey multiplied by the node's own
    // red tint. The referenced material alone would read [0.8, 0.8, 0.8, 1] — which is
    // exactly the thing that was invisible before this preview existed.
    expect(object?.uniforms?.["baseColor"]).toEqual([0.8, 0, 0, 1]);
    // The material preview's own key and fill, so two geometries read against one rig.
    expect(object?.uniforms?.["light0Meta"]).toBeDefined();
    expect(object?.uniforms?.["light1Meta"]).toBeDefined();
  });
});

/**
 * THE GATE (T532, §V437).
 *
 * Three of four payload kinds had a preview and the fourth had none, for as long as
 * nobody counted. `SCENE_PAYLOAD_KINDS` is kept exhaustive by the type system (a fifth
 * kind added to the `ScenePayload` union does not compile until it is listed), and this
 * iterates it — so a kind that exists and has no variant fails HERE rather than shipping
 * as a node that quietly shows nothing.
 */
describe("every scene payload kind has a preview variant (T532, §V437)", () => {
  /** One graph per kind, watched at its own output. No list of "kinds that preview". */
  const fixtures: Readonly<Record<ScenePayloadKind, () => GraphDocument>> = {
    camera: () => graphOf([node("subject", "camera", {}, "subject1")]),
    light: () => graphOf([node("subject", "light", {}, "subject1")]),
    projector: () => graphOf([node("subject", "projector", {}, "subject1")]),
    material: () => graphOf([node("subject", "materialPhong", {}, "subject1")]),
    geometry: () =>
      graphOf(
        [
          node("grid", "pointGrid", { cols: 8, rows: 8 }, "grid1"),
          node("subject", "geometry", {}, "subject1"),
        ],
        {
          e1: { id: "e1", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "subject", portId: "points" } },
        },
      ),
  };

  it.each(SCENE_PAYLOAD_KINDS)("%s synthesizes a preview row with a draw into its target", (kind) => {
    const compiled = compile(fixtures[kind](), [{ nodeId: "subject", portId: "out" }]);
    expect(compiled.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
    // T563: the row carries everything — the target id the preview program creates
    // (nominal size for the request path; square only because this project is) and the draws.
    const row = rowById(compiled, "preview:scene:subject:out");
    expect([kind, row?.size]).toEqual([kind, [384, 384]]);
    const draws = (row?.synthesis?.passes ?? []).filter(
      (pass) => pass.target === "preview:scene:subject:out",
    );
    expect([kind, draws.length > 0]).toEqual([kind, true]);
    expect([kind, mainPlanIsClean(compiled)]).toEqual([kind, true]);
    // T561: every kind is orbitable EXCEPT the ones whose tile shows the payload's own
    // matrix — camera, and the projector's throw (T704). An orbitable kind's passIds
    // name only the object pass — a geometry's backdrop has no camera to move.
    const orbit = row?.synthesis?.orbit;
    if (kind === "camera" || kind === "projector") {
      expect([kind, orbit]).toEqual([kind, undefined]);
    } else {
      expect([kind, orbit?.passIds]).toEqual([kind, ["subject#scenePreview:out"]]);
    }
  });
});

/**
 * T546 — a camera previews WHAT THE RENDERER SEES.
 *
 * The owner's report was a screenshot: `cam1` showing T462's checker-and-box stock scene
 * beside `shot1` — which NAMES cam1 — drawing three copper cubes. The link already
 * existed (§V372/§V373 synthesize the camera edge from the name); the preview simply did
 * not follow it.
 *
 * §V461 — these fixtures can DISTINGUISH what they assert. The alias case is pinned by
 * resource IDENTITY against the renderer's own output row, which is a value the stock
 * scene can never produce (it always synthesizes `preview:scene:...`), and the fallback
 * cases are pinned by the presence of the synthesized target the alias case must NOT
 * create. A test that only counted passes would pass for either behaviour.
 */
describe("T546 — the camera preview follows the renderer that names it", () => {
  const framedGraph = (renderers: Array<{ id: string; label: string }>): GraphDocument =>
    graphOf(
      [
        node("grid", "pointGrid", { cols: 8, rows: 8 }, "grid1"),
        node("geo", "geometry", { mode: "surface" }, "geo1"),
        node("cam", "camera", {}, "cam1"),
        node("sun", "light", {}, "sun1"),
        ...renderers.map((entry) =>
          node(entry.id, "render", { shading: "loom", scenes: "geo1", camera: "cam1", lights: "sun1" }, entry.label),
        ),
      ],
      {
        e1: { id: "e1", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
      },
    );

  const rowFor = (compiled: { outputs: ReadonlyArray<ResolvedOutput> }, nodeId: string) =>
    compiled.outputs.find((output) => output.nodeId === nodeId && output.portId === "out");

  it("EXACTLY ONE renderer: the camera's preview row IS that renderer's picture, at zero cost", () => {
    const compiled = compile(framedGraph([{ id: "shot", label: "shot1" }]), [
      { nodeId: "cam", portId: "out" },
      { nodeId: "shot", portId: "out" },
    ]);
    expect(compiled.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);

    const shotRow = rowFor(compiled, "shot");
    const camRow = rowFor(compiled, "cam");
    expect(shotRow).toBeDefined();
    // §V130's mechanism: same id, same pixels. This is the assertion the owner's report
    // is about — the camera tile samples the render's own target, not a stock scene.
    expect(camRow?.resourceId).toBe(shotRow?.resourceId);

    // ZERO COST is half the claim: no synthesis at all — the aliased row is the
    // renderer's own, and a synthesized row would carry draw passes here (T563 moved
    // the discriminator onto the row itself).
    expect(camRow?.synthesis).toBeUndefined();
  });

  it("ZERO renderers: the stock reference scene stands — T462's real case, untouched", () => {
    const compiled = compile(graphOf([node("cam", "camera", {}, "cam1")]), [
      { nodeId: "cam", portId: "out" },
    ]);
    // T563: "the stock scene stands" now means the row CARRIES its synthesis — the
    // preview program owns the target, so the plan holds no preview:scene resource.
    expect(rowById(compiled, "preview:scene:cam:out")?.synthesis?.passes.length).toBeGreaterThan(0);
    expect(rowFor(compiled, "cam")?.resourceId).toBe("preview:scene:cam:out");
    expect(
      compiled.diagnostics.some((entry) => entry.code === "compiler/camera-preview-ambiguous"),
    ).toBe(false);
  });

  it("MORE THAN ONE renderer: the stock scene, and the preview SAYS why — never a silent first", () => {
    const compiled = compile(
      framedGraph([
        { id: "shotB", label: "shotB1" },
        { id: "shotA", label: "shotA1" },
      ]),
      [
        { nodeId: "cam", portId: "out" },
        { nodeId: "shotA", portId: "out" },
        { nodeId: "shotB", portId: "out" },
      ],
    );
    // Not either renderer's target: the stock scene, because there is no single answer.
    expect(rowFor(compiled, "cam")?.resourceId).toBe("preview:scene:cam:out");
    expect(rowFor(compiled, "cam")?.resourceId).not.toBe(rowFor(compiled, "shotA")?.resourceId);
    expect(rowFor(compiled, "cam")?.resourceId).not.toBe(rowFor(compiled, "shotB")?.resourceId);

    const said = compiled.diagnostics.find(
      (entry) => entry.code === "compiler/camera-preview-ambiguous",
    );
    expect(said).toBeDefined();
    expect(said?.severity).toBe("info");
    // It names EVERY renderer, so the reader can go and preview the one they meant.
    expect(said?.message).toContain("shotA");
    expect(said?.message).toContain("shotB");
  });

  it("a renderer the PRUNE dropped is not an answer — black pixels must not pass as the render (§V147)", () => {
    // The camera is watched; the renderer is not, and nothing else keeps it. Its target
    // would exist with nothing ever drawn into it, so the alias must NOT be taken.
    const compiled = compile(framedGraph([{ id: "shot", label: "shot1" }]), [
      { nodeId: "cam", portId: "out" },
    ]);
    expect(compiled.pruned).toContain("shot");
    expect(rowFor(compiled, "cam")?.resourceId).toBe("preview:scene:cam:out");
  });
});

/**
 * T1020 — EVERY GEOMETRY MODE SYNTHESIZES (OR REFUSES WITH A FRAME), swept from the
 * definition's own enum so mode N+1 fails here the way payload kind N+1 fails the kind
 * sweep above (§V437/§V316's shape, applied to the axis it missed). The gap this
 * closes: T532 shipped points/instances/surface and `beam` (T680) fell into the
 * surface `else`, failed the grid parse and `continue`d — so E13's shaft, fan and
 * core, cooking and visibly rendering in the shot, showed NO SIGNAL on their own
 * tiles. The owner reasoned "they're still cooking obviously"; they were, and the
 * preview machinery was the half that lied.
 */
describe("every geometry mode previews (T1020)", () => {
  const geometryDefinition = allNodeDefinitions.find((definition) => definition.type === "geometry");
  const modeParameter = geometryDefinition?.parameters["mode"];
  const modes =
    modeParameter?.type === "enum" ? modeParameter.options.map((option) => option.value) : [];

  /** A pointset with position+tip+tint (proximity's links), enough for every mode. */
  function modeGraph(mode: string): GraphDocument {
    return graphOf(
      [
        node("grid", "pointGrid", { cols: 8, rows: 8 }),
        node("links", "pointProximity", { neighbors: 2, radius: 10 }),
        node("subject", "geometry", {
          mode,
          scale: 0.05,
          ...(mode === "beam" ? { endpoint: "tip", taper: 0.5, soft: 0.5, blend: "additive" } : {}),
        }, "subject1"),
      ],
      {
        e1: { id: "e1", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "links", portId: "points" } },
        e2: { id: "e2", source: { nodeId: "links", portId: "out" }, target: { nodeId: "subject", portId: "points" } },
      },
    );
  }

  it("derives the sweep from the manifest, and the manifest has the four modes", () => {
    // The floor that keeps the sweep from asserting over an empty list (§T985's rule).
    expect(modes).toContain("beam");
    expect(modes.length).toBeGreaterThanOrEqual(4);
  });

  it.each([...new Set(["beam", "points", "instances"])])(
    "mode %s produces a preview row WITH an object draw",
    (mode) => {
      const compiled = compile(modeGraph(mode), [{ nodeId: "subject", portId: "out" }]);
      expect(compiled.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
      const row = rowById(compiled, "preview:scene:subject:out");
      expect(row?.synthesis).toBeDefined();
      // Backdrop plus at least one OBJECT pass: a backdrop-only frame here would be the
      // refusal case wearing a working mode's name.
      const draws = row?.synthesis?.passes ?? [];
      expect([mode, draws.length]).toEqual([mode, 2]);
    },
  );

  it("a surface whose topology is not a grid gets the HONEST EMPTY FRAME — a row with the backdrop", () => {
    // Proximity's links claim `points` topology, which surface mode refuses by name at
    // the Render. The old code `continue`d past the row entirely, so the promised
    // "honest empty frame" was actually NO SIGNAL — indistinguishable from the beam
    // hole this task closed.
    const compiled = compile(modeGraph("surface"), [{ nodeId: "subject", portId: "out" }]);
    const row = rowById(compiled, "preview:scene:subject:out");
    expect(row?.synthesis).toBeDefined();
    const draws = row?.synthesis?.passes ?? [];
    expect(draws.length).toBe(1); // the backdrop, and only the backdrop
  });

  /**
   * B250 — THE ORBIT NAMES ONLY PASSES THE TILE HAS. The inspection orbit pushes its camera
   * onto the passes its basis names, and the preview system refuses, by throwing, a named
   * pass with no viewProjection. The basis used to name the object pass whether or not the
   * mode had emitted one, so the honest empty frame above — and every Surface geometry fed
   * an imported mesh, whose topology is not a grid either — threw on every tick of the app.
   * Swept over every mode, the refusal included, so a mode that learns to draw nothing
   * cannot name a pass it did not draw.
   */
  it.each(["surface", "beam", "points", "instances"])("mode %s: the orbit names no pass the tile lacks", (mode) => {
    const compiled = compile(modeGraph(mode), [{ nodeId: "subject", portId: "out" }]);
    const synthesis = rowById(compiled, "preview:scene:subject:out")?.synthesis;
    if (synthesis === undefined) throw new Error(`mode ${mode} has no preview row`);
    const drawn = new Set(synthesis.passes.map((pass) => pass.id));
    for (const passId of synthesis.orbit?.passIds ?? []) expect([mode, drawn.has(passId)]).toEqual([mode, true]);
    // The legitimate case the guard could swallow: a mode that DOES draw its object still hands it to the orbit.
    if (mode !== "surface") expect(synthesis.orbit?.passIds).toEqual(["subject#scenePreview:out"]);
  });

  it("the beam preview mirrors the Render's own draw: endpoints bound, additive kept", () => {
    const compiled = compile(modeGraph("beam"), [{ nodeId: "subject", portId: "out" }]);
    const row = rowById(compiled, "preview:scene:subject:out");
    const object = (row?.synthesis?.passes ?? []).find((pass) =>
      pass.id.includes("#scenePreview:"),
    ) as { buffers?: Array<{ binding: string }>; blend?: string; depthWrite?: boolean } | undefined;
    expect(object?.buffers?.some((buffer) => buffer.binding === "endpoints")).toBe(true);
    // T917 exactly as the Render: additive light sums and stops writing depth.
    expect(object?.blend).toBe("additive");
    expect(object?.depthWrite).toBe(false);
  });
});

/**
 * T1292 — THE TWO SURFACES OF ONE NODE, AND THE BOUND IS ZERO.
 *
 * The defect: T1284 gave `materialPbr` a GGX/Smith lobe in the Render and left these two
 * lines in `compile.ts` mapping `pbr → phong` for the PREVIEW paths, deliberately and on
 * the record. So a `materialPbr` node's TILE shaded Blinn-Phong while its RENDER shaded
 * GGX — both working as built, and the first person to compare them would think one was
 * broken.
 *
 * MEASURED BEFORE FIXED, because the row's alternative was to declare the tile an
 * approximation and say so in the UI. At a 192 px tile (the shipped `previewLongEdge`,
 * and the same numbers at 384) the two shadings disagree over essentially the WHOLE
 * object, not in a highlight a thumbnail could hide: base [0.8, 0.6, 0.3], metallic 0,
 * roughness 1 → 100 % of object texels differ, mean |Δ| 144.9 of 255; the mildest case
 * measured (metallic 0, roughness 0.1) is still mean 9.7 with a 178-level worst channel;
 * metallic 1 runs 100–177 mean across the roughness range. A "small tile hides it"
 * argument dies on those numbers, so the tile was widened rather than disclaimed.
 *
 * This gate is the AGREEMENT itself, and it is exact because the GEOMETRY preview draws
 * with the Render's OWN generators (`sceneSurfaceWgsl` / `sceneInstancesWgsl`, which have
 * carried a pbr branch since T1284) — so the mapping line was the entire disagreement on
 * this path, and with it gone the two passes compiled to the SAME WGSL, byte for byte.
 * Comparing two GENERATED strings would prove nothing if both came from one call; these
 * come from two independent compiles of two different sinks in one graph, so a mapping
 * that sends one of them to `phong` fails here.
 *
 * T1623b slice 3: the two are still the one generator at the one material, and are no longer
 * one string: a Render's lit draw walks its light table and a tile unrolls its two stock
 * lights (the previews follow in a later slice). The gate names each text by the generator
 * call it must equal, and holds one light's shading to the same characters in both.
 *
 * The MATERIAL tile (the torus) cannot be byte-compared this way — it is its own
 * generator with its own geometry — so its claim is pixels, in
 * `scene-preview.gpu.test.ts`, plus the fact that its lobe IS `ggxSpecularWgsl`, the
 * Render's own exported string (§V349): the third caller, not a third copy.
 */
describe("a pbr material's preview and its render agree (T1292)", () => {
  const pbrScene = (): GraphDocument =>
    graphOf(
      [
        node("grid", "pointGrid", { cols: 8, rows: 8 }, "grid1"),
        node("skin", "materialPbr", { color: [0.8, 0.6, 0.3, 1], metallic: 1, roughness: 0.4 }, "skin1"),
        node("geo", "geometry", { mode: "surface", material: "skin1" }, "geo1"),
        node("cam", "camera", { eye: [0, 0, 4], lookAt: [0, 0, 0] }, "cam1"),
        // TWO lights, as the preview rig has two. When this was written a Render unrolled
        // a block a light, so its text depended on the count; since T1623b slice 3 its
        // Lights are rows of a table and its text is the same under any number of them.
        node("key", "light", { kind: "directional", direction: [0, 0, -1] }, "key1"),
        node("fill", "light", { kind: "directional", direction: [1, -0.4, 0] }, "fill1"),
        node("shot", "render", { shading: "loom", scenes: "geo1", camera: "cam1", lights: "key1 fill1" }, "shot1"),
        node("out", "output", {}, "out1"),
      ],
      {
        e1: { id: "e1", source: { nodeId: "grid", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
        e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
      },
    );

  it("the geometry tile and the Render draw the SAME generator's shader, the same material and the same light block — not a look-alike", () => {
    const compiled = compileGraph({
      graph: pbrScene(),
      settings: SETTINGS,
      registry,
      capabilities: CAPABILITIES,
      sinks: [{ nodeId: "geo", portId: "out", kind: "preview" as const }],
    } as never) as unknown as {
      passes: ReadonlyArray<{ id: string; shader?: string }>;
      outputs: ReadonlyArray<ResolvedOutput>;
    };
    const tile = (rowById(compiled, "preview:scene:geo:out")?.synthesis?.passes ?? []).find((pass) =>
      pass.id.includes("#scenePreview:"),
    ) as DrawPassDescriptor | undefined;
    const render = compiled.passes.find((pass) => pass.id.endsWith("shot:scene:0"));
    expect([tile === undefined, render === undefined]).toEqual([false, false]);
    // The bound the row asked for, and it is ZERO: same generator, same material options.
    // Before this task the tile's was `sceneSurfaceWgsl({ model: "phong" })`.
    //
    // T1623b slice 3 moved WHERE THE LIGHTS COME FROM in one of the two, and nothing else. A
    // Render's Lights that do not cast are rows of its light table, which its lit draw
    // walks; a tile keeps its two stock lights as two unrolled blocks until the previews
    // follow. So the two texts are no longer one string, and what is exact is this:
    //  - each is the Render's generator at the same material, the tile with two blocks and
    //    no table, the Render with the table and no block;
    expect(tile?.shader).toBe(String(sceneSurfaceWgsl({ model: "pbr", lightCount: 2 })));
    expect(render?.shader).toBe(String(sceneSurfaceWgsl({ model: "pbr", lightCount: 0, lightGrid: true })));
    //  - and the SHADING of one light is the same characters in both: a block's, from its
    //    falloff to its last sum, and a row's of the walk, its indentation taken off.
    const shadingOf = (text: string | undefined): string => {
      const from = (text ?? "").indexOf("var toLight: vec3f;");
      const until = "lit += albedo.rgb * radiance * lambert * (vec3f(1.0) - fresnel) * (1.0 - params.material.x);";
      const to = (text ?? "").indexOf(until, from);
      expect([from > 0, to > from]).toEqual([true, true]);
      return (text ?? "").slice(from, to + until.length).split("\n").map((line) => line.trim()).join("\n");
    };
    expect(shadingOf(render?.shader)).toBe(shadingOf(tile?.shader));
    expect(render?.shader).toContain("lightTable");
    expect(tile?.shader).not.toContain("lightTable");
    // And it is the GGX text that is shared, not an empty agreement between two phongs:
    // `distribution` appears only in `ggxSpecularWgsl`.
    expect(tile?.shader?.includes("let distribution = alpha2 /")).toBe(true);
    expect(tile?.shader?.includes("let gloss = max(2.0,")).toBe(false);
  });

  it("the material tile's lobe IS the Render's, character for character (§V349)", () => {
    // The torus tile is a different generator with different geometry, so the claim it
    // can make is that the ARITHMETIC is one string. Sliced out of the Render's own
    // shader rather than retyped here, so a fork in either generator fails this.
    const rendered = sceneSurfaceWgsl({ model: "pbr", lightCount: 2 });
    const start = rendered.indexOf("    let halfway = normalize(toLight + viewDir);");
    const end = rendered.indexOf("\n", rendered.indexOf("lit += radiance * distribution"));
    expect(start).toBeGreaterThan(-1);
    const lobe = rendered.slice(start, end + 1);
    expect(scenePreviewBallWgsl({ stock: "torus", model: "pbr", lightCount: 2 }).includes(lobe)).toBe(true);
    // The diffuse scaling rides with it — a lobe shared but a diffuse forked would make
    // `metallic` mean one thing in the tile and another in the render.
    const diffuse = "    lit += albedo.rgb * radiance * lambert * (vec3f(1.0) - fresnel) * (1.0 - params.material.x);";
    expect([rendered.includes(diffuse), scenePreviewBallWgsl({ stock: "torus", model: "pbr", lightCount: 2 }).includes(diffuse)]).toEqual([true, true]);
  });
});
