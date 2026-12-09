// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createTestRegistry } from "@nodes/registry/test-nodes.ts";
import { createNodeRegistry } from "@nodes/registry/registry.ts";
import { allNodeDefinitions } from "@nodes/definitions/index.ts";
import { SINK_TARGET_PORT } from "@compiler/index.ts";
import type { ResolvedOutput } from "@compiler/index.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import { createNodeRuntimeStore } from "@editor/graph-canvas/index.ts";
import { createPreviewInterestStore, createPreviewSlotBounds, createPreviewViewStore } from "@editor/viewer/index.ts";
import { DEFAULT_PREVIEW_VIEW, previewShader, previewUniforms, rectsIntersect } from "@runtime/previews/index.ts";
import type { PreviewFrameCommand, PreviewProgram, PreviewRect } from "@runtime/previews/index.ts";
import type { BackendStatus } from "@runtime/backend/index.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import { componentPreviewTarget, previewCandidates, useNodePreviews } from "./use-node-previews.ts";

/**
 * T185 — the preview system had no caller anywhere in the app, so a node body stayed an
 * empty `<div>` even once T182 stopped pruning it. This exercises the caller in
 * isolation: given a disconnected texture node with a resolved output and a measured
 * slot, one tick must classify it and publish that classification onto the runtime
 * channel `NodeView` reads (§V16).
 */

function graphWith(type: string, id = "n1"): GraphDocument {
  return {
    revision: 1,
    nodes: {
      [id]: { id, type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
    },
    edges: {},
    groups: {},
  } as GraphDocument;
}

function fakeBackend(): LoomBackend {
  const status: BackendStatus = {
    initialized: true,
    disposed: false,
    halted: false,
    deviceGeneration: 1,
    temporalResets: 0,
    resourceBuilds: 0,
    framesSubmitted: 0,
    readbacks: 0,
    stale: false,
    estimatedResourceBytes: 0,
  };
  return {
    status,
    previewHost: () => ({
      setPreviewProgram: () => {},
      presentPreviews: () => {},
      dispose: () => {},
    }),
  } as unknown as LoomBackend;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  // Before the timers: the stubs sit on top of the fake rAF, and must come off first.
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("useNodePreviews (T185)", () => {
  it.each([true, false].flatMap(connected => ["syphonOut", "ndiOut", "spoutOut"].map(type => ({ connected, type }))))("previews $type input without a sink target (connected=$connected)", ({ connected, type }) => {
    const graph = graphWith(type, "sink");
    graph.nodes["source"] = graphWith("checker", "source").nodes["source"]!;
    if (connected) graph.edges["wire"] = {
      id: "wire", source: { nodeId: "source", portId: "out" },
      target: { nodeId: "sink", portId: "input" },
    };
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("sink", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    renderHook(() => useNodePreviews({
      backend: fakeBackend(), canvasRef: { current: canvas }, bounds, graph,
      registry: createNodeRegistry(allNodeDefinitions).view(),
      compiledOutputs: [{ nodeId: "source", portId: "out", resourceId: "res:source:out",
        resourceKind: "target", size: [1920, 1080], format: "rgba8unorm", space: "linear", temporal: false }],
      nodeRuntime, getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
      getNodePosition: () => ({ x: 0, y: 0 }), getNodeBoxes: () => [],
      previewFps: 20, previewLongEdge: 192, documentIdentity: "syphon-preview",
    }));
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    const preview = nodeRuntime.get("sink").preview;
    if (connected) {
      expect(preview?.output).toEqual({ nodeId: "sink", portId: SINK_TARGET_PORT });
      expect(preview?.state.kind).toBe("live");
      expect(preview?.facts).toEqual({ width: 1920, height: 1080, format: "rgba8unorm" });
    } else {
      expect(preview?.state.kind).not.toBe("live");
    }
    nodeRuntime.dispose();
  });

  it("classifies a disconnected texture node and publishes it to the runtime channel", () => {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    // Large on-screen rect: well above §V28's `too-small` floor, well inside the surface.
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const canvasRef = { current: canvas };

    const compiledOutputs = [
      {
        nodeId: "n1",
        portId: "out",
        resourceId: "res:n1:out",
        resourceKind: "target" as const,
        size: [64, 64] as const,
        format: "rgba8unorm" as const,
        space: "linear" as const,
        temporal: false,
      },
    ];

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef,
        bounds,
        graph,
        registry,
        compiledOutputs,
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150); // let NodeRuntimeStore's coalesced flush fire (≤ 10 Hz, §V16)

    const snapshot = nodeRuntime.get("n1");
    expect(snapshot.preview).not.toBeNull();
    expect(snapshot.preview?.output).toEqual({ nodeId: "n1", portId: "out" });
    expect(snapshot.preview?.state.kind).toBe("live");
    // §V100/T197 — resolved facts travel with the classification regardless of whether
    // the tile is live, so a suspended slot never has to go blank to show something.
    expect(snapshot.preview?.facts).toEqual({ width: 64, height: 64, format: "rgba8unorm" });

    nodeRuntime.dispose();
  });

  /*
   * T1409b — with a perform window driving the show, the tiles tick on ITS frames. The
   * editor's rAF is stubbed to a request nobody ever answers: a hidden editor tab.
   */
  it("classifies on the perform window's frames while the editor's are parked", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const waiting: Array<(time: number) => void> = [];
    const performWindow = {
      requestAnimationFrame: (callback: (time: number) => void) => waiting.push(callback),
      cancelAnimationFrame: () => {},
    };
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    renderHook(() =>
      useNodePreviews({
        backend: { ...fakeBackend(), frames: performWindow } as unknown as LoomBackend,
        canvasRef: { current: canvas },
        bounds,
        graph: graphWith("test.blur"),
        registry: createTestRegistry().view(),
        compiledOutputs: [{ nodeId: "n1", portId: "out", resourceId: "res:n1:out",
          resourceKind: "target", size: [64, 64], format: "rgba8unorm", space: "linear", temporal: false }],
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    for (const callback of waiting.splice(0)) callback(0);
    vi.advanceTimersByTime(150); // NodeRuntimeStore's coalesced flush (§V16)

    expect(nodeRuntime.get("n1").preview?.state.kind).toBe("live");
    nodeRuntime.dispose();
  });

  /*
   * T1488b — T620's hidden-page step exists for a PARKED tick, and a hidden editor is no
   * longer the same thing: a perform window serves the tick. Counted in what the preview
   * host is asked to draw (one `presentPreviews` per step), with the editor hidden and its
   * own rAF answering nobody.
   */
  describe("T1488b, T1919b — a hidden editor steps once a recompile, whoever serves its frames", () => {
    let restoreVisibility: (() => void) | null = null;
    afterEach(() => {
      restoreVisibility?.();
      restoreVisibility = null;
    });
    function hideEditor(): void {
      const original = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      restoreVisibility = () => {
        if (original) Object.defineProperty(Document.prototype, "visibilityState", original);
        delete (document as { visibilityState?: unknown }).visibilityState;
      };
    }
    function mount(foreign: boolean, hidden = true) {
      if (hidden) hideEditor();
      vi.stubGlobal("requestAnimationFrame", () => 1);
      vi.stubGlobal("cancelAnimationFrame", () => {});
      const waiting: Array<(time: number) => void> = [];
      let draws = 0;
      const backend = {
        ...fakeBackend(),
        previewHost: () => ({ setPreviewProgram: () => {}, presentPreviews: () => (draws += 1), dispose: () => {} }),
        frames: {
          requestAnimationFrame: (callback: (time: number) => void) => waiting.push(callback),
          cancelAnimationFrame: () => {},
          foreign,
        },
      } as unknown as LoomBackend;
      const nodeRuntime = createNodeRuntimeStore();
      const bounds = createPreviewSlotBounds();
      bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
      const canvas = document.createElement("canvas");
      canvas.getBoundingClientRect = () =>
        ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
      const output = (size: number) => [{ nodeId: "n1", portId: "out", resourceId: "res:n1:out",
        resourceKind: "target" as const, size: [size, size] as const, format: "rgba8unorm" as const,
        space: "linear" as const, temporal: false }];
      const view = renderHook(({ compiledOutputs }) =>
        useNodePreviews({
          backend, canvasRef: { current: canvas }, bounds, graph: graphWith("test.blur"),
          registry: createTestRegistry().view(), compiledOutputs, nodeRuntime,
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }), getNodePosition: () => ({ x: 0, y: 0 }),
          getNodeBoxes: () => [], previewFps: 20, previewLongEdge: 192, documentIdentity: "document-under-test",
        }), { initialProps: { compiledOutputs: output(64) } });
      return {
        draws: () => draws,
        frame: () => { for (const callback of waiting.splice(0)) callback(0); },
        recompile: () => view.rerender({ compiledOutputs: output(128) }),
        dispose: () => nodeRuntime.dispose(),
      };
    }

    /*
     * T1919b — a hidden editor's tiles are drawn for nobody, and a perform window's frames
     * were drawing them at the show's rate (§T1409b put the tick on those frames). The
     * owner's fur network paid a third of its frame for tiles behind the perform window.
     * So the frames of a perform window step nothing in a hidden editor, and a recompile
     * steps once, as it does for an editor whose own frames are parked: one draw, never
     * two (T1488b's rule, still), and the preview program still follows the plan (T620's).
     */
    it("a perform window's frames draw no tile in a hidden editor; a recompile steps exactly once", () => {
      const h = mount(true);
      /* The mount is the first plan a hidden editor meets: one step, T620's own. */
      const mounted = h.draws();
      expect(mounted).toBe(1);
      for (let frame = 0; frame < 10; frame += 1) h.frame();
      expect(h.draws()).toBe(mounted);
      h.recompile();
      expect(h.draws()).toBe(mounted + 1);
      for (let frame = 0; frame < 10; frame += 1) h.frame();
      expect(h.draws()).toBe(mounted + 1);
      h.dispose();
    });

    it("an editor that is VISIBLE while a perform window serves the frames ticks on them (§T1409b)", () => {
      const h = mount(true, false);
      expect(h.draws()).toBe(0);
      h.frame();
      expect(h.draws()).toBe(1);
      h.dispose();
    });

    it("a recompile still steps once when the tick is parked on the hidden editor's frames", () => {
      const h = mount(false);
      const before = h.draws();
      h.recompile();
      expect(h.draws()).toBe(before + 1);
      h.dispose();
    });
  });

  it("marks a node idle when the compiler has not resolved an output for it yet", () => {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const canvasRef = { current: canvas };

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef,
        bounds,
        graph,
        registry,
        compiledOutputs: [],
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);

    expect(nodeRuntime.get("n1").preview?.state.kind).toBe("idle");
    nodeRuntime.dispose();
  });

  /**
   * T1334b — WHO CLEANS UP A SLOT BOX, now that unmounting no longer does.
   *
   * `NodePreviewSlot` used to clear its published box on unmount, which answered "the node
   * was deleted" and "React Flow culled it off screen" the same way — and for the cull the
   * answer costs a preview-program reinstall, i.e. every tile black for a frame (§V142,
   * B13). The box therefore survives unmounting, and DELETION is handled here, where the
   * document is.
   *
   * Both halves are asserted, because a prune that swallowed the legitimate case would put
   * the original bug back: a node that is merely unmounted keeps its box.
   */
  it("prunes a slot box whose node left the document, and keeps one whose node did not", () => {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    // The culled node: still in no document at all here — this is the box left behind by a
    // node that WAS deleted, which is the only case the prune may take.
    bounds.publish("gone", { x: 0, y: 0, width: 200, height: 120 });

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef: { current: canvas },
        bounds,
        graph,
        registry,
        compiledOutputs: [],
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);

    expect(bounds.get("gone")).toBeUndefined();
    // The box the schedule needs to keep a culled node as a holder rather than dropping it.
    expect(bounds.get("n1")).toEqual({ x: 0, y: 0, width: 200, height: 120 });
    nodeRuntime.dispose();
  });
});

/**
 * T336 — the LENS actually reaches the GPU program.
 *
 * This is the §V220 test, not a unit test. `PreviewRequest.view` existed from T34 and every
 * caller passed `DEFAULT_PREVIEW_VIEW`, so the channel/exposure/tonemap uniforms were a live
 * capability with nothing able to move them; a test that only checked the store, or only
 * checked `viewForLens`, would have stayed green through exactly that. So this asserts the
 * whole path: a lens set on the store lands in the uniform values of the pass the preview
 * host is asked to install.
 */
describe("useNodePreviews carries the preview lens (T336)", () => {
  function capturingBackend(): { backend: LoomBackend; programs: PreviewProgram[] } {
    const programs: PreviewProgram[] = [];
    const base = fakeBackend();
    const backend = {
      ...base,
      previewHost: () => ({
        setPreviewProgram: (program: PreviewProgram) => programs.push(program),
        presentPreviews: () => {},
        dispose: () => {},
      }),
    } as unknown as LoomBackend;
    return { backend, programs };
  }

  function renderWith(views: ReturnType<typeof createPreviewViewStore> | undefined) {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    const { backend, programs } = capturingBackend();
    renderHook(() =>
      useNodePreviews({
        backend,
        canvasRef: { current: canvas },
        bounds,
        graph,
        registry,
        compiledOutputs: [
          {
            nodeId: "n1",
            portId: "out",
            resourceId: "res:n1:out",
            resourceKind: "target" as const,
            size: [64, 64] as const,
            format: "rgba16float" as const,
            space: "linear" as const,
            temporal: false,
          },
        ],
        nodeRuntime,
        ...(views === undefined ? {} : { views }),
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    nodeRuntime.dispose();
    return programs;
  }

  it("renders the plain picture when no lens store is wired", () => {
    const programs = renderWith(undefined);
    const pass = programs.at(-1)?.passes[0];
    expect(pass).toBeDefined();
    expect(pass?.shader).toBe(previewShader("color", "linear"));
    expect(pass?.uniforms).toMatchObject(previewUniforms(DEFAULT_PREVIEW_VIEW));
  });

  it("compiles the isolating shader and its uniforms when a lens is set", () => {
    const views = createPreviewViewStore();
    views.set("n1", { lens: "g", exposureStops: 1, tonemap: true });

    const pass = renderWith(views).at(-1)?.passes[0];

    // Mode switches the PROGRAM (§V5: the shader text is in the structural key) …
    expect(pass?.shader).toBe(previewShader("channel", "linear"));
    // … while exposure, the mask and the tonemap are values in the block every mode shares.
    expect(pass?.uniforms).toMatchObject({ channel: 1, exposure: 2, tonemap: 1 });
  });

  it("keeps a lens on one node off every other node's preview", () => {
    const views = createPreviewViewStore();
    views.set("someone-else", { lens: "a" });
    const pass = renderWith(views).at(-1)?.passes[0];
    expect(pass?.shader).toBe(previewShader("color", "linear"));
  });
});

/**
 * The OUTPUT node's preview (§V25, §V117).
 *
 * An Output node declares no output port — it consumes one — so the candidate test
 * "has a texture2d output" skipped the one node whose content is the finished picture,
 * and its body was the only empty one in the graph. It does own a texture: the render
 * target the compiler materializes for every declared sink, under `SINK_TARGET_PORT`.
 *
 * The second assertion is the one that is easy to lose: a declared sink must NOT be
 * offered as a preview SINK. It is kept unconditionally already, and naming a port its
 * definition does not declare makes `resolveSinks` warn — a true, useless warning on the
 * problems surface, once per compile.
 */
describe("useNodePreviews previews the node that presents (§V25)", () => {
  const wired = (): GraphDocument => ({
    revision: 1,
    nodes: {
      src: { id: "src", type: "solid", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
      out1: { id: "out1", type: "output", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
    },
    edges: {
      e0: { id: "e0", source: { nodeId: "src", portId: "out" }, target: { nodeId: "out1", portId: "input" } },
    },
    groups: {},
  });

  function run(graph: GraphDocument, compiledOutputs: ReadonlyArray<Record<string, unknown>>) {
    const registry = createNodeRegistry(allNodeDefinitions).view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    for (const nodeId of Object.keys(graph.nodes)) {
      bounds.publish(nodeId, { x: 0, y: 0, width: 200, height: 120 });
    }
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const sinkSets: ReadonlyArray<{ nodeId: string; portId: string }>[] = [];

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef: { current: canvas },
        bounds,
        graph,
        registry,
        compiledOutputs: compiledOutputs as never,
        nodeRuntime,
        previewSinks: { set: (refs) => sinkSets.push(refs) },
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    const snapshot = nodeRuntime.get("out1");
    nodeRuntime.dispose();
    return { snapshot, sinkSets };
  }

  const sinkTarget = {
    nodeId: "out1",
    portId: SINK_TARGET_PORT,
    resourceId: `target:out1:${SINK_TARGET_PORT}`,
    resourceKind: "target" as const,
    size: [1280, 720] as const,
    format: "rgba16float" as const,
    space: "linear" as const,
    temporal: false,
  };

  it("shows the presented image on the sink itself, without sinking it", () => {
    const { snapshot, sinkSets } = run(wired(), [sinkTarget]);

    expect(snapshot.preview?.output).toEqual({ nodeId: "out1", portId: SINK_TARGET_PORT });
    expect(snapshot.preview?.state.kind).toBe("live");
    expect(snapshot.preview?.facts).toEqual({ width: 1280, height: 720, format: "rgba16float" });
    // Never asked for as a preview sink: §V25 keeps it, and `resolveSinks` would warn.
    expect(sinkSets.flat().some((ref) => ref.nodeId === "out1")).toBe(false);
  });

  it("asks for nothing when the sink has no input, because it presents nothing", () => {
    const graph = wired();
    const empty = { ...graph, edges: {} };
    const { snapshot } = run(empty, [sinkTarget]);

    // A sink with nothing connected emits no pass, so its target exists in the plan and
    // in no built program: a tile asking for it makes the preview host report an
    // unresolvable binding on every retry, forever.
    expect(snapshot.preview).toBeNull();
  });
});

/**
 * The preview SWITCH (T353, §V297).
 *
 * The owner: "there is no way to disable preview for a node right now, they are basically
 * always on and P button is without function". So the assertion that matters is not that
 * a flag was written — it is that writing it stops the WORK. A test that only checked the
 * body's label would pass just as well against a hidden tile still being rendered every
 * frame, which is precisely the thing being complained about.
 */
describe("every point-producing definition is a preview candidate (T373, §V316, §V319)", () => {
  /**
   * Derived from the REGISTRY the app really passes (§V333 — asking the wrong harness
   * reports absence as truth), never from a list this test writes: the next generator
   * someone adds is covered here by construction, or this fails naming it.
   */
  it("offers a preview for every definition with a pointset or texture output", () => {
    const registry = createNodeRegistry(allNodeDefinitions).view();
    const producers = registry
      .list()
      .filter((definition) =>
        definition.outputs.some((port) => port.type.kind === "pointset" || port.type.kind === "texture2d"),
      );
    expect(producers.length).toBeGreaterThan(10);
    const graph: GraphDocument = {
      revision: 1,
      nodes: Object.fromEntries(
        producers.map((definition, index) => [
          `n${index}`,
          {
            id: `n${index}`,
            type: definition.type,
            definitionVersion: 1,
            position: { x: 0, y: 0 },
            parameters: {},
          },
        ]),
      ),
      edges: {},
      groups: {},
    } as never;
    const candidates = previewCandidates(graph, registry);
    const covered = new Set(candidates.map((candidate) => candidate.nodeId));
    const missing = producers
      .map((definition, index) => ({ definition, id: `n${index}` }))
      .filter((entry) => !covered.has(entry.id as never))
      .map((entry) => entry.definition.type);
    expect(missing).toEqual([]);
  });
});

describe("useNodePreviews honours the preview switch (T353, §V297)", () => {
  function offGraph(preview: boolean | undefined): GraphDocument {
    return {
      revision: 1,
      nodes: {
        n1: {
          id: "n1",
          type: "test.blur",
          definitionVersion: 1,
          position: { x: 0, y: 0 },
          parameters: {},
          ...(preview === undefined ? {} : { ui: { preview } }),
        },
      },
      edges: {},
      groups: {},
    };
  }

  function run(graph: GraphDocument) {
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    const programs: PreviewProgram[] = [];
    const backend = {
      ...fakeBackend(),
      previewHost: () => ({
        setPreviewProgram: (program: PreviewProgram) => programs.push(program),
        presentPreviews: () => {},
        dispose: () => {},
      }),
    } as unknown as LoomBackend;
    const sinkSets: ReadonlyArray<{ nodeId: string; portId: string }>[] = [];

    renderHook(() =>
      useNodePreviews({
        backend,
        canvasRef: { current: canvas },
        bounds,
        graph,
        registry,
        compiledOutputs: [
          {
            nodeId: "n1",
            portId: "out",
            resourceId: "res:n1:out",
            resourceKind: "target" as const,
            size: [64, 64] as const,
            format: "rgba8unorm" as const,
            space: "linear" as const,
            temporal: false,
          },
        ],
        nodeRuntime,
        previewSinks: { set: (refs) => sinkSets.push(refs) },
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    const snapshot = nodeRuntime.get("n1");
    nodeRuntime.dispose();
    return { snapshot, sinkSets, programs };
  }

  it("costs nothing when off: no tile, no schedule, no sink", () => {
    const { snapshot, sinkSets, programs } = run(offGraph(false));

    // No GPU work: whatever the host was handed, it has nothing to draw.
    expect(programs.at(-1)?.passes ?? []).toHaveLength(0);
    expect(programs.at(-1)?.resources ?? []).toHaveLength(0);
    // Not a preview sink either, so the compiler is free to prune the node entirely —
    // "off" that still materialized a target would be the hidden-tile bug wearing a label.
    expect(sinkSets.flat()).toHaveLength(0);
    // And the body says which state it is in (§V91), with what the compiler resolved
    // still shown (§V100) because this node happens to render for something else.
    expect(snapshot.preview?.state.kind).toBe("off");
    expect(snapshot.preview?.facts).toEqual({ width: 64, height: 64, format: "rgba8unorm" });
  });

  it("is ON when the document says nothing, so an untouched node previews (§V28b)", () => {
    // NON-VACUITY for the test above: the same fixture with no flag does all the work.
    const { snapshot, sinkSets, programs } = run(offGraph(undefined));

    expect(programs.at(-1)?.passes ?? []).not.toHaveLength(0);
    expect(sinkSets.flat().map((ref) => ref.nodeId)).toContain("n1");
    expect(snapshot.preview?.state.kind).toBe("live");
  });

  it("treats an explicit true exactly like an untouched node", () => {
    expect(run(offGraph(true)).snapshot.preview?.state.kind).toBe("live");
  });
});

/**
 * T519 / B106 — a project LOAD drops every tile and every refresh clock.
 *
 * `PreviewSystem.reset()` has named its three callers since T34: "device loss, project
 * load, pane close". Two of them existed. The missing one is this bug: a tile is keyed by
 * NODE ID, two documents share node ids the moment they share node names, and every
 * shipped example has a node called `out`. So opening a second project finds the atlas
 * already holding a tile under the incoming document's key, the scheduler's refresh clock
 * says that key is not due yet, and the node shows the PREVIOUS PROJECT'S pixels — until
 * the user kicks it, which is exactly what the owner reported having to do.
 *
 * §V461 — the fixture must be able to distinguish what it asserts, so the middle step is
 * load-bearing: it proves the clock genuinely says NOT DUE at this moment. Without it, a
 * refresh after the identity change could just be the cadence coming round, and the test
 * would pass whether or not anything was reset.
 */
describe("useNodePreviews resets at a document boundary (T519, B106)", () => {
  it("refreshes a tile the refresh clock says is NOT due, because the document changed", () => {
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    const refreshes: ReadonlyArray<string>[] = [];
    const backend = {
      ...fakeBackend(),
      previewHost: () => ({
        setPreviewProgram: () => {},
        presentPreviews: (command: { refresh: ReadonlyArray<string> }) => {
          refreshes.push(command.refresh);
        },
        dispose: () => {},
      }),
    } as unknown as LoomBackend;

    // Two documents that share the node id `n1` — the whole point. Their content is
    // irrelevant here: what must not survive the boundary is the TILE.
    const graph = graphWith("test.blur");
    const { rerender } = renderHook(
      ({ documentIdentity }: { documentIdentity: string }) =>
        useNodePreviews({
          backend,
          canvasRef: { current: canvas },
          bounds,
          graph,
          registry,
          compiledOutputs: [
            {
              nodeId: "n1",
              portId: "out",
              resourceId: "res:n1:out",
              resourceKind: "target" as const,
              size: [64, 64] as const,
              format: "rgba8unorm" as const,
              space: "linear" as const,
              temporal: false,
            },
          ],
          nodeRuntime,
          getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
          getNodePosition: () => ({ x: 0, y: 0 }),
          getNodeBoxes: () => [],
          // A slow cadence, so "not due" lasts long enough to be a fact rather than a race.
          previewFps: 1,
          previewLongEdge: 192,
          documentIdentity,
        }),
      { initialProps: { documentIdentity: "project-a" } },
    );

    // 1. FIRST PAINT. A key with no refresh clock is always due, so this must draw —
    //    and if it does not, every assertion below is about an empty system.
    vi.advanceTimersToNextFrame();
    expect(refreshes.at(-1)?.length ?? 0).toBeGreaterThan(0);

    // 2. NOT DUE. The clock has barely moved and the cadence is one frame a second, so
    //    the same key must draw nothing. THIS IS THE NON-VACUITY CHECK: it establishes
    //    that a refresh in step 3 cannot be the cadence coming round on its own.
    //    T1241: nothing the tick reads has moved either (no main frame, same inputs),
    //    so the tick presents NOTHING AT ALL rather than an empty refresh list.
    const painted = refreshes.length;
    vi.advanceTimersToNextFrame();
    expect(refreshes).toHaveLength(painted);

    // 3. A DIFFERENT DOCUMENT IS OPEN. Same node id, same clock, still not due — and it
    //    must draw anyway, because the tile behind that key belongs to a project that is
    //    no longer open.
    rerender({ documentIdentity: "project-b" });
    vi.advanceTimersToNextFrame();
    expect(refreshes.at(-1)?.length ?? 0).toBeGreaterThan(0);

    // 4. ...and the boundary is crossed ONCE. Staying in the new document goes straight
    //    back to the cadence, or the fix would be a permanent full-rate repaint.
    const repainted = refreshes.length;
    vi.advanceTimersToNextFrame();
    expect(refreshes).toHaveLength(repainted);

    nodeRuntime.dispose();
  });
});

describe("componentPreviewTarget resolves an instance's preview to an inner node (T601)", () => {
  const makeSystem = async () => {
    const { createComponentSystem } = await import("@domain/components/index.ts");
    const { createNodeRegistry } = await import("@nodes/registry/registry.ts");
    const { allNodeDefinitions } = await import("@nodes/definitions/index.ts");
    const { componentNodeType } = await import("@domain/components/component-type.ts");
    const registry = createNodeRegistry(allNodeDefinitions).view();
    const definition = {
      componentId: "fan",
      version: 1,
      name: "Fan",
      graph: {
        revision: 1,
        nodes: {
          entry: { id: "entry", type: "componentIn", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {}, label: "feed" },
          blurA: { id: "blurA", type: "blur", definitionVersion: 1, position: { x: 240, y: 0 }, parameters: {} },
          exit: { id: "exit", type: "componentOut", definitionVersion: 1, position: { x: 480, y: 0 }, parameters: {}, label: "result" },
        },
        edges: {
          e0: { id: "e0", source: { nodeId: "entry", portId: "out" }, target: { nodeId: "blurA", portId: "input" } },
          e1: { id: "e1", source: { nodeId: "blurA", portId: "out" }, target: { nodeId: "exit", portId: "in" } },
        },
        groups: {},
      },
      inputs: [],
      outputs: [],
      parameters: [],
    } as never;
    const system = createComponentSystem(registry, [definition]);
    return { system, type: componentNodeType("fan", 1) };
  };

  const inputsFor = (
    system: { nodes: unknown; components: { view(): unknown } },
    type: string,
    ui?: Record<string, unknown>,
  ) =>
    ({
      graph: {
        revision: 1,
        nodes: { c1: { id: "c1", type, definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {}, ...(ui === undefined ? {} : { ui }) } },
        edges: {},
        groups: {},
      },
      registry: system.nodes,
      components: system.components.view(),
    }) as never;

  it("defaults to the node behind the FIRST output socket — the Out node (T607)", async () => {
    const { componentPreviewTarget } = await import("./use-node-previews.ts");
    const { system, type } = await makeSystem();
    const target = componentPreviewTarget(inputsFor(system, type), "c1" as never);
    // T1019/§B177: the Out node is a WIRE, and its flattened row is a bare alias —
    // for a pointset, a marker with no synthesis, so a sink aimed at it registered
    // forever and materialized never. The default therefore resolves THROUGH the
    // boundary to the node that produces the signal; the flat id is still the §V82
    // path the compiler mints, now for a row that actually draws.
    expect(target).toEqual({ nodeId: "c1/blurA", portId: "out" });
  });

  it("ui.componentPreview points the preview at ANY inner node — TD's debug view", async () => {
    const { componentPreviewTarget } = await import("./use-node-previews.ts");
    const { system, type } = await makeSystem();
    const target = componentPreviewTarget(
      inputsFor(system, type, { componentPreview: "blurA" }),
      "c1" as never,
    );
    expect(target).toEqual({ nodeId: "c1/blurA", portId: "out" });
  });

  it("an invalid choice falls back to the default rather than a dead preview", async () => {
    const { componentPreviewTarget } = await import("./use-node-previews.ts");
    const { system, type } = await makeSystem();
    const target = componentPreviewTarget(
      inputsFor(system, type, { componentPreview: "gone" }),
      "c1" as never,
    );
    // The default, which now resolves through the Out boundary (see above).
    expect(target?.nodeId).toBe("c1/blurA");
  });

  it.each(["", "outer"])("default component preview follows processed public output at prefix %s", async prefix => {
    const { system, type } = await makeSystem();
    const firstPort = system.components.get("fan", 1)!.outputs[0]!.externalId;
    const flatInstance = prefix === "" ? "c1" : `${prefix}/c1`;
    const endpoint = { nodeId: `${flatInstance}/$channels:${firstPort}`, portId: "out" };
    const inputs = {
      ...(inputsFor(system, type) as object),
      flatPrefix: prefix,
      componentOutputs: new Map([[flatInstance, new Map([[firstPort, endpoint]])]]),
      compiledOutputs: [{ nodeId: endpoint.nodeId, portId: "out", resourceKind: "target" }],
    } as unknown as Parameters<typeof componentPreviewTarget>[0];
    expect(componentPreviewTarget(inputs, "c1")).toEqual({
      nodeId: `c1/$channels:${firstPort}`, portId: "out",
    });
    expect(componentPreviewTarget({
      ...inputs, graph: { ...inputs.graph, nodes: {
        ...inputs.graph.nodes, c1: { ...inputs.graph.nodes.c1!, ui: { componentPreview: "blurA" } },
      } },
    }, "c1")).toEqual({ nodeId: "c1/blurA", portId: "out" });
  });

  it("a non-instance resolves to nothing — the ordinary path is untouched", async () => {
    const { componentPreviewTarget } = await import("./use-node-previews.ts");
    const { system } = await makeSystem();
    expect(componentPreviewTarget(inputsFor(system, "blur"), "c1" as never)).toBeUndefined();
  });
});

/**
 * T527 — WHICH output the slot binds, on a node that has more than one.
 *
 * `ResolvedOutput`'s own docblock states the rule: "Identity is port-scoped, never
 * node-scoped ... `${nodeId}:${portId}` is the only safe key", because one node can
 * materialize several outputs — a render emitting colour and depth is the shape the
 * compiler already anticipates (`depthOutputs`). The lookup here matched on nodeId ALONE
 * and then built the request from the matched row's own `portId`, so it bound whichever
 * row `find` reached first and labelled the tile with that port. Every shipped node has
 * exactly one previewable output today, which is why this stayed invisible.
 *
 * §V461 — a single-output fixture cannot distinguish "matched the right port" from
 * "matched the only port", so the fixture here declares TWO previewable texture outputs
 * and the assertions name the one `previewablePort` picks (`out`, declared first). The
 * two cases differ only in ARRAY ORDER, which is deliberate: `compiledOutputs` is a
 * `ReadonlyArray` with no ordering contract — the compiler happens to sort by
 * `${nodeId}:${portId}`, so `depth` really does arrive before `out` — and a consumer that
 * reads the right row only for one ordering is not reading the right row.
 */
describe("useNodePreviews binds the PORT it asked for, not the node's first row (T527)", () => {
  const gbufferNode = {
    type: "test.gbuffer",
    version: 1,
    title: "GBuffer",
    category: "generator",
    inputs: [],
    // `out` first: this is the port `previewablePort` picks and therefore the one the
    // slot, the sink and the tile all mean.
    outputs: [
      { id: "out", label: "Colour", type: { kind: "texture2d", sample: "float", channels: 4 } },
      { id: "depth", label: "Depth", type: { kind: "texture2d", sample: "float", channels: 1 } },
    ],
    parameters: {},
    compile: () => ({ passes: [] }),
  } as never;

  const rowFor = (portId: string, size: readonly [number, number], format: string) => ({
    nodeId: "n1",
    portId,
    resourceId: `res:n1:${portId}`,
    resourceKind: "target" as const,
    size,
    format,
    space: "linear" as const,
    temporal: false,
  });

  function run(compiledOutputs: ReadonlyArray<Record<string, unknown>>) {
    const registry = createNodeRegistry([gbufferNode]).view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef: { current: canvas },
        bounds,
        graph: graphWith("test.gbuffer"),
        registry,
        compiledOutputs: compiledOutputs as never,
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    const snapshot = nodeRuntime.get("n1");
    nodeRuntime.dispose();
    return snapshot;
  }

  it("shows the previewable port even when another row comes first", () => {
    // The compiler's own order: "n1:depth" sorts before "n1:out".
    const snapshot = run([
      rowFor("depth", [32, 32], "r32float"),
      rowFor("out", [64, 64], "rgba8unorm"),
    ]);

    expect(snapshot.preview?.state.kind).toBe("live");
    // Matching by node id alone bound `depth` here and published it as the slot's port.
    expect(snapshot.preview?.output).toEqual({ nodeId: "n1", portId: "out" });
  });

  it("states the RESOLVED FACTS of that port, not of the node's last row (§V100)", () => {
    // Same fixture, opposite order: now the tile was already right by luck and it is the
    // facts — keyed by node, so last row won — that named the wrong port's picture.
    const snapshot = run([
      rowFor("out", [64, 64], "rgba8unorm"),
      rowFor("depth", [32, 32], "r32float"),
    ]);

    expect(snapshot.preview?.output).toEqual({ nodeId: "n1", portId: "out" });
    expect(snapshot.preview?.facts).toEqual({ width: 64, height: 64, format: "rgba8unorm" });
  });
});

describe("the viewer's interest pins a hidden tile (T756)", () => {
  it("materializes a hidden, uncompiled viewer demand and withdraws it when unpinned", () => {
    const interest = createPreviewInterestStore();
    const set = vi.fn();
    const nodeRuntime = createNodeRuntimeStore();
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => ({ x: 0, y: 0, width: 400, height: 300 }) as DOMRect;
    renderHook(() => useNodePreviews({
      backend: fakeBackend(), canvasRef: { current: canvas }, bounds: createPreviewSlotBounds(),
      graph: graphWith("test.blur"), registry: createTestRegistry().view(), compiledOutputs: [],
      nodeRuntime, interest, previewSinks: { set },
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }), getNodePosition: () => undefined,
      getNodeBoxes: () => [], previewFps: 20, previewLongEdge: 192, documentIdentity: "demand",
    }));
    vi.advanceTimersToNextFrame();
    const owner = set.mock.lastCall?.[1];
    expect(owner).toEqual({});
    expect(set).toHaveBeenLastCalledWith([], owner);
    interest.set("n1");
    vi.advanceTimersToNextFrame();
    expect(set).toHaveBeenLastCalledWith([{ nodeId: "n1", portId: "out" }], owner);
    interest.set(null);
    vi.advanceTimersToNextFrame();
    expect(set).toHaveBeenLastCalledWith([], owner);
    nodeRuntime.dispose();
  });

  it("requests a node with NO measured slot when the viewer presents it — as a pin, through the one path", () => {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    // NO bounds published: the tile is hidden — exactly the stale-viewer case.
    const bounds = createPreviewSlotBounds();

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const canvasRef = { current: canvas };

    const compiledOutputs = [
      {
        nodeId: "n1",
        portId: "out",
        resourceId: "res:n1:out",
        resourceKind: "target" as const,
        size: [64, 64] as const,
        format: "rgba8unorm" as const,
        space: "linear" as const,
        temporal: false,
      },
    ];

    const interest = createPreviewInterestStore();
    interest.set("n1" as never);

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef,
        bounds,
        graph,
        registry,
        compiledOutputs,
        nodeRuntime,
        interest,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);

    // The node is LIVE — a request was assembled despite the hidden tile, so the
    // viewer's target keeps rendering. Without interest this exact setup goes idle
    // (the assertion below the withdrawal proves the gate is the interest, §V461).
    expect(nodeRuntime.get("n1").preview?.state.kind).toBe("live");
    nodeRuntime.dispose();
  });

  it("goes idle again when the interest is withdrawn — a closed viewer pins nothing", () => {
    const registry = createTestRegistry().view();
    const graph = graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const canvasRef = { current: canvas };
    const compiledOutputs = [
      {
        nodeId: "n1",
        portId: "out",
        resourceId: "res:n1:out",
        resourceKind: "target" as const,
        size: [64, 64] as const,
        format: "rgba8unorm" as const,
        space: "linear" as const,
        temporal: false,
      },
    ];
    const interest = createPreviewInterestStore();
    interest.set(null);

    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef,
        bounds,
        graph,
        registry,
        compiledOutputs,
        nodeRuntime,
        interest,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );

    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);

    expect(nodeRuntime.get("n1").preview?.state.kind ?? "idle").toBe("idle");
    nodeRuntime.dispose();
  });
});

/**
 * T1019 — INSIDE A COMPONENT, THE PLAN SPEAKS FLATTENED IDS AND THE CANVAS SPEAKS
 * INNER ONES. Every interior preview asked the plan for un-prefixed ids that resolve
 * to nothing, so every node in a dived pane read "no signal" while the component
 * demonstrably worked (the owner's report). These pin the two halves of the fix: the
 * SINK goes through the pane's flat prefix, and the STATE publishes under the canvas
 * ref — the id the node on screen actually reads (the old idle loop published under
 * the sink id, which is also §B177's instance-side miss).
 *
 * Fixtures are WIRED where wiring matters (the previous worker's caution on this exact
 * ground: an unwired instance looks like a much broader bug and is not).
 */
describe("useNodePreviews inside a component (T1019)", () => {
  function tick(): void {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
  }

  function mount(options: {
    graph: GraphDocument;
    registry: ReturnType<typeof createTestRegistry> extends { view(): infer V } ? V : never;
    compiledOutputs: readonly unknown[];
    flatPrefix?: string;
    nodeRuntime: ReturnType<typeof createNodeRuntimeStore>;
    bounds: ReturnType<typeof createPreviewSlotBounds>;
    sinks?: { set(next: readonly { nodeId: string; portId: string }[]): void };
  }): void {
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    renderHook(() =>
      useNodePreviews({
        backend: fakeBackend(),
        canvasRef: { current: canvas },
        bounds: options.bounds,
        graph: options.graph,
        registry: options.registry,
        compiledOutputs: options.compiledOutputs as never,
        nodeRuntime: options.nodeRuntime,
        ...(options.flatPrefix === undefined ? {} : { flatPrefix: options.flatPrefix }),
        ...(options.sinks === undefined ? {} : { previewSinks: options.sinks as never }),
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: () => ({ x: 0, y: 0 }),
        getNodeBoxes: () => [],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
  }

  const row = (nodeId: string, portId = "out") => ({
    nodeId,
    portId,
    resourceId: `res:${nodeId}:${portId}`,
    resourceKind: "target" as const,
    size: [64, 64] as const,
    format: "rgba8unorm" as const,
    space: "linear" as const,
    temporal: false,
  });

  it("addresses the compiled row under the pane's flat prefix, and publishes under the canvas id", () => {
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("grid", { x: 0, y: 0, width: 200, height: 120 });
    // The plan holds ONLY the flattened row — exactly the dived situation.
    mount({
      graph: graphWith("test.blur", "grid"),
      registry,
      compiledOutputs: [row("c1/grid")],
      flatPrefix: "c1",
      nodeRuntime,
      bounds,
    });
    tick();
    const snapshot = nodeRuntime.get("grid");
    expect(snapshot.preview?.state.kind).toBe("live");
    // The FACTS are the flat row's — the plan the picture actually comes from.
    expect(snapshot.preview?.facts).toEqual({ width: 64, height: 64, format: "rgba8unorm" });
    nodeRuntime.dispose();
  });

  it("an unmaterialized interior node publishes IDLE under the canvas id and sinks the FLAT id", () => {
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("grid", { x: 0, y: 0, width: 200, height: 120 });
    const sunk: Array<readonly { nodeId: string; portId: string }[]> = [];
    mount({
      graph: graphWith("test.blur", "grid"),
      registry,
      compiledOutputs: [], // nothing materialized yet: the sink triggers the recompile
      flatPrefix: "c1",
      nodeRuntime,
      bounds,
      sinks: { set: (next) => sunk.push(next) },
    });
    tick();
    // The canvas node hears about its own state (the old code published this under
    // "c1/grid", which nothing on the canvas reads — the visible "no signal").
    expect(nodeRuntime.get("grid").preview?.state.kind).toBe("idle");
    // And the compiler is asked to materialize the row it can actually mint.
    expect(sunk.at(-1)).toEqual([{ nodeId: "c1/grid", portId: "out" }]);
    nodeRuntime.dispose();
  });

  it("an Out boundary previews THROUGH to its wired producer (§B177's shape, seen from inside)", () => {
    const registry = createNodeRegistry(allNodeDefinitions).view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("exit", { x: 0, y: 0, width: 200, height: 120 });
    const graph: GraphDocument = {
      revision: 1,
      nodes: {
        src: { id: "src", type: "circle", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
        exit: { id: "exit", type: "componentOut", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
      },
      edges: {
        e1: { id: "e1", source: { nodeId: "src", portId: "out" }, target: { nodeId: "exit", portId: "in" } },
      },
      groups: {},
    } as never;
    mount({
      graph,
      registry: registry as never,
      // The boundary's own row is a bare alias the compiler never draws; the producer's
      // row is what exists — the preview must find IT.
      compiledOutputs: [row("c1/src")],
      flatPrefix: "c1",
      nodeRuntime,
      bounds,
    });
    tick();
    const snapshot = nodeRuntime.get("exit");
    expect(snapshot.preview?.state.kind).toBe("live");
    expect(snapshot.preview?.facts).toEqual({ width: 64, height: 64, format: "rgba8unorm" });
    nodeRuntime.dispose();
  });
});

/**
 * T1102 — TWO OVERLAPPING NODES, AND WHOSE PIXELS ARE ON TOP.
 *
 * The bug was not a z-index bug and this is where that shows: node chrome is DOM, ordered
 * by React Flow, while EVERY preview pixel in a pane comes from one canvas at one depth
 * (§V106). So the two stacking systems could not see each other, and a node's tile painted
 * over the node the browser had drawn in front of it.
 *
 * The consumer-visible fact is which node owns a region, so the assertion is about REGIONS
 * — no piece of the back tile is allowed to land inside the front node's box, and the back
 * tile must still paint everywhere else. Asserting a piece list, or which blit ran first,
 * would be asserting the mechanism.
 *
 * The DOM's order is an INPUT here (`getNodeBoxes`, back to front) rather than something
 * this hook derives, which is why flipping it flips the answer with nothing else changed.
 */
describe("overlapping nodes layer with the DOM (T1102)", () => {
  /** Two 200×200 nodes, the second overlapping the first's right half. */
  const NODE_BOXES = {
    n1: { nodeId: "n1" as const, x: 0, y: 0, width: 200, height: 200 },
    n2: { nodeId: "n2" as const, x: 100, y: 0, width: 200, height: 200 },
  };

  function twoNodeGraph(): GraphDocument {
    return {
      revision: 1,
      nodes: {
        n1: { id: "n1", type: "test.blur", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
        n2: { id: "n2", type: "test.blur", definitionVersion: 1, position: { x: 100, y: 0 }, parameters: {} },
      },
      edges: {},
      groups: {},
    } as unknown as GraphDocument;
  }

  function outputFor(nodeId: string) {
    return {
      nodeId,
      portId: "out",
      resourceId: `res:${nodeId}:out`,
      resourceKind: "target" as const,
      size: [64, 64] as const,
      format: "rgba8unorm" as const,
      space: "linear" as const,
      temporal: false,
    };
  }

  /** Runs one tick with `order` as the DOM's paint order, and returns the last composite. */
  function compositeWith(order: ReadonlyArray<"n1" | "n2">) {
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    // The whole node is the preview slot here, so the tile rect IS the node box and the
    // overlap in the pictures is exactly the overlap on screen — nothing to reason about
    // twice. A 64×64 source in a square slot letterboxes to the full slot.
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 200 });
    bounds.publish("n2", { x: 0, y: 0, width: 200, height: 200 });

    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;

    const commands: PreviewFrameCommand[] = [];
    const backend = {
      ...fakeBackend(),
      previewHost: () => ({
        setPreviewProgram: () => {},
        presentPreviews: (command: PreviewFrameCommand) => commands.push(command),
        dispose: () => {},
      }),
    } as unknown as LoomBackend;

    renderHook(() =>
      useNodePreviews({
        backend,
        canvasRef: { current: canvas },
        bounds,
        graph: twoNodeGraph(),
        registry,
        compiledOutputs: [outputFor("n1"), outputFor("n2")],
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: (nodeId) => NODE_BOXES[nodeId as "n1" | "n2"],
        getNodeBoxes: () => order.map((id) => NODE_BOXES[id]),
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    nodeRuntime.dispose();

    const last = commands.at(-1);
    const tileFor = (nodeId: string) => last?.composite.find((tile) => tile.ref.nodeId === nodeId);
    return { n1: tileFor("n1"), n2: tileFor("n2") };
  }

  /** Where the two tiles disagree: the 100×200 band both nodes claim. */
  const OVERLAP: PreviewRect = { x: 100, y: 0, width: 100, height: 200 };

  it("clips the BACK node's tile out of the front node's box, and leaves the front whole", () => {
    // Paint order n1 then n2: n2 is in front.
    const { n1, n2 } = compositeWith(["n1", "n2"]);
    expect(n1, "the back node still composites — clipping is not hiding").toBeDefined();
    expect(n2, "the front node composites").toBeDefined();

    // Nothing in front of n2, so it paints its whole rect — the un-clipped path.
    expect(n2?.clip).toBeUndefined();

    // n1 keeps its own half and gives up every pixel n2's box covers. That is the claim:
    // in the overlap the user sees n2, and before this fix they saw whichever tile the
    // compositor happened to walk second.
    const pieces = n1?.clip;
    expect(pieces, "the covered node must be told where it may paint").toBeDefined();
    expect(pieces?.length ?? 0).toBeGreaterThan(0);
    for (const piece of pieces ?? []) {
      expect(rectsIntersect(piece, OVERLAP), `piece ${JSON.stringify(piece)} paints into n2`).toBe(
        false,
      );
    }
    // And it still shows the half nobody covers — the exposed 100×200 strip, exactly.
    const area = (pieces ?? []).reduce((sum, piece) => sum + piece.width * piece.height, 0);
    expect(area).toBe(100 * 200);
  });

  it("flips with the DOM: the same two nodes, the other one in front", () => {
    // NON-VACUITY for the test above. Only the paint order changes; the document, the
    // positions and the slots are identical, so a fix that clipped by node id, by
    // position, or by request order would pass one of these two and fail this pair.
    const { n1, n2 } = compositeWith(["n2", "n1"]);
    expect(n1?.clip).toBeUndefined();
    const pieces = n2?.clip;
    expect(pieces?.length ?? 0).toBeGreaterThan(0);
    for (const piece of pieces ?? []) {
      expect(rectsIntersect(piece, OVERLAP)).toBe(false);
    }
  });

  it("leaves non-overlapping nodes entirely alone — no clip, no cost", () => {
    // The population every laid-out patch is in. A clip on a node nothing covers would be
    // a per-tile scissor pass bought for nothing, on every node, on every frame.
    const registry = createTestRegistry().view();
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 100, height: 100 });
    bounds.publish("n2", { x: 0, y: 0, width: 100, height: 100 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const commands: PreviewFrameCommand[] = [];
    const backend = {
      ...fakeBackend(),
      previewHost: () => ({
        setPreviewProgram: () => {},
        presentPreviews: (command: PreviewFrameCommand) => commands.push(command),
        dispose: () => {},
      }),
    } as unknown as LoomBackend;
    const apart = {
      n1: { nodeId: "n1", x: 0, y: 0, width: 100, height: 100 },
      n2: { nodeId: "n2", x: 200, y: 0, width: 100, height: 100 },
    } as const;

    renderHook(() =>
      useNodePreviews({
        backend,
        canvasRef: { current: canvas },
        bounds,
        graph: {
          revision: 1,
          nodes: {
            n1: { id: "n1", type: "test.blur", definitionVersion: 1, position: { x: 0, y: 0 }, parameters: {} },
            n2: { id: "n2", type: "test.blur", definitionVersion: 1, position: { x: 200, y: 0 }, parameters: {} },
          },
          edges: {},
          groups: {},
        } as unknown as GraphDocument,
        registry,
        compiledOutputs: [outputFor("n1"), outputFor("n2")],
        nodeRuntime,
        getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
        getNodePosition: (nodeId) => apart[nodeId as "n1" | "n2"],
        getNodeBoxes: () => [apart.n1, apart.n2],
        previewFps: 20,
        previewLongEdge: 192,
        documentIdentity: "document-under-test",
      }),
    );
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(150);
    nodeRuntime.dispose();

    for (const tile of commands.at(-1)?.composite ?? []) expect(tile.clip).toBeUndefined();
  });
});

describe("the tick skips itself when nothing it reads has moved (T1241)", () => {
  /**
   * The §T1235 profile: 450–470 ms per 5 s of preview tick on E24 while PAUSED — every
   * display frame re-assembled the requests, re-planned and re-blitted tiles whose source
   * had not changed since the transport stopped. The gate is stated as what the tick
   * reads (§V939), so each of those reads must be able to wake it on its own, and
   * nothing else may.
   */
  function mount(options: {
    readonly withLayoutSignal?: boolean;
    /** T2081b: a browser's ResizeObserver stands behind the surface (jsdom has none). */
    readonly withResizeObserver?: boolean;
    readonly isExporting?: () => boolean;
    readonly isHeld?: () => boolean;
    readonly outputs?: ReadonlyArray<ResolvedOutput>;
    readonly graph?: GraphDocument;
  } = {}) {
    const registry = createTestRegistry().view();
    const graph = options.graph ?? graphWith("test.blur");
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const views = createPreviewViewStore();
    const interest = createPreviewInterestStore();
    const canvas = document.createElement("canvas");
    const size = { width: 400, height: 300 };
    /* T2081b: how many times the tick asked layout for the surface's box. */
    let rectReads = 0;
    canvas.getBoundingClientRect = () => {
      rectReads += 1;
      return { x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, ...size } as DOMRect;
    };
    const resizeListeners: Array<() => void> = [];
    if (options.withResizeObserver === true) {
      document.body.append(canvas);
      vi.stubGlobal("ResizeObserver", class {
        readonly #notify: () => void;
        constructor(notify: () => void) { this.#notify = notify; }
        observe(): void { resizeListeners.push(this.#notify); }
        disconnect(): void { resizeListeners.splice(0); }
      });
    }

    const status = { ...fakeBackend().status } as { framesSubmitted: number; resourceBuilds: number };
    const presents: PreviewFrameCommand[] = [];
    const setPreviewProgram = vi.fn(), releaseHost = vi.fn(), createHost = vi.fn();
    const previewSinks = {set:vi.fn()};
    const backend = {
      status,
      previewHost: () => {
        createHost();
        return {setPreviewProgram, presentPreviews: (command: PreviewFrameCommand) => presents.push(command), dispose: releaseHost};
      },
    } as unknown as LoomBackend;

    const viewport = { x: 0, y: 0, zoom: 1 };
    let boxes: Array<{ nodeId: never; x: number; y: number; width: number; height: number }> = [];
    /* T1248: how many times the tick asked the DOM. The saving IS this number. */
    let boxReads = 0;
    let revision = 0;
    const compiledOutputs = options.outputs ?? [
      {
        nodeId: "n1",
        portId: "out",
        resourceId: "res:n1:out",
        resourceKind: "target" as const,
        size: [64, 64] as const,
        format: "rgba8unorm" as const,
        space: "linear" as const,
        temporal: false,
      },
    ];
    const initialProps: { identity: string; outputs?: ReadonlyArray<ResolvedOutput> } = { identity: "document-under-test" };
    const { rerender } = renderHook(
      ({ identity, outputs }: { identity: string; outputs?: ReadonlyArray<ResolvedOutput> | undefined }) =>
        useNodePreviews({
          backend,
          canvasRef: { current: canvas },
          bounds,
          graph,
          registry,
          compiledOutputs: outputs ?? compiledOutputs,
          nodeRuntime,
          views,
          interest,
          getViewport: () => ({ ...viewport }),
          getNodePosition: () => ({ x: 0, y: 0 }),
          getNodeBoxes: () => {
            boxReads += 1;
            return boxes;
          },
          ...(options.withLayoutSignal === true ? { nodeLayoutRevision: () => revision } : {}),
          ...(options.isExporting === undefined ? {} : {isExporting: options.isExporting}),
          ...(options.isHeld === undefined ? {} : { isHeld: options.isHeld }),
          previewSinks,
          previewFps: 60,
          previewLongEdge: 192,
          documentIdentity: identity,
        }),
      { initialProps },
    );
    const ticks = (count: number) => {
      for (let index = 0; index < count; index += 1) vi.advanceTimersToNextFrame();
    };
    return {
      presents, setPreviewProgram, releaseHost, createHost, previewSinks,
      status,
      viewport,
      size,
      views,
      interest,
      bounds,
      setBoxes: (next: typeof boxes) => {
        boxes = next;
      },
      bumpLayout: () => {
        revision += 1;
      },
      boxReads: () => boxReads,
      rectReads: () => rectReads,
      /** The browser's report that the surface's box changed, as it delivers it: after layout. */
      resizeTo: (width: number, height: number) => {
        size.width = width;
        size.height = height;
        for (const notify of [...resizeListeners]) notify();
      },
      rerender,
      ticks,
      dispose: () => {
        nodeRuntime.dispose();
        if (options.withResizeObserver === true) {
          vi.unstubAllGlobals();
          canvas.remove();
        }
      },
    };
  }

  it("pauses export submissions live despite advancing frames, retaining tiles and sinks until the next tick resumes", () => {
    let exporting=false;
    const t=mount({isExporting:()=>exporting});
    t.ticks(1);
    const builds=t.setPreviewProgram.mock.calls.length,sinks=t.previewSinks.set.mock.calls.length;
    expect(t.presents).toHaveLength(1);
    exporting=true;
    for(let i=0;i<5;i++){t.status.framesSubmitted++;t.ticks(1);}
    expect(t.presents).toHaveLength(1);
    expect(t.setPreviewProgram).toHaveBeenCalledTimes(builds);
    expect(t.previewSinks.set).toHaveBeenCalledTimes(sinks);
    expect(t.releaseHost).not.toHaveBeenCalled();
    exporting=false;t.ticks(1);
    expect(t.presents).toHaveLength(2);
    expect(t.setPreviewProgram).toHaveBeenCalledTimes(builds);
    expect(t.createHost).toHaveBeenCalledOnce();
    t.dispose();
  });

  /*
   * T1919b — PERFORM. The owner's fur network spent more than half its frame on tiles;
   * held, a playing network must cost the tiles nothing, and the graph under them is
   * still being edited, so a tile has to follow its node.
   */
  it("Perform: a playing network draws no tile; a pan places the held tiles once; leaving refreshes them", () => {
    let held = false;
    const t = mount({ isHeld: () => held });
    t.status.framesSubmitted += 1;
    t.ticks(1);
    expect(t.presents).toHaveLength(1);
    expect(t.presents[0]?.refresh.length).toBeGreaterThan(0);

    /* Turning it on is itself one tick: the tiles are placed, nothing is refreshed. */
    held = true;
    t.status.framesSubmitted += 1;
    t.ticks(1);
    expect(t.presents).toHaveLength(2);
    expect(t.presents[1]?.refresh).toEqual([]);
    /* A hundred cooked frames: nothing is presented at all. Without the hold this is a hundred. */
    for (let frame = 0; frame < 100; frame += 1) {
      t.status.framesSubmitted += 1;
      t.ticks(1);
    }
    expect(t.presents).toHaveLength(2);

    /* The graph is still edited under them: a pan composites the tile at its new place, and draws nothing into it. */
    t.viewport.x = 40;
    t.ticks(1);
    expect(t.presents).toHaveLength(3);
    expect(t.presents[2]?.refresh).toEqual([]);
    expect(t.presents[2]?.composite).toHaveLength(1);
    expect(t.presents[2]?.composite[0]?.dest.x).toBe((t.presents[1]?.composite[0]?.dest.x ?? 0) + 40);

    /* Off again: the next tick refreshes. */
    held = false;
    t.status.framesSubmitted += 1;
    t.ticks(1);
    expect(t.presents).toHaveLength(4);
    expect(t.presents[3]?.refresh.length).toBeGreaterThan(0);
    t.dispose();
  });

  it("paused and untouched: the first tick presents, the next hundred present nothing", () => {
    const t = mount();
    t.ticks(1);
    expect(t.presents).toHaveLength(1);
    t.ticks(100);
    expect(t.presents).toHaveLength(1);
    t.dispose();
  });

  it("a main frame is what 'playing' means to a tile: one cook, one tick", () => {
    const t = mount();
    t.ticks(1);
    t.status.framesSubmitted += 1;
    t.ticks(1);
    expect(t.presents).toHaveLength(2);
    // The cook was consumed; a display frame with no new cook presents nothing.
    t.ticks(3);
    expect(t.presents).toHaveLength(2);
    t.dispose();
  });

  it("indexes output rows once across sixty cooked frames and rebuilds on plan replacement", () => {
    const row = {
      nodeId: "n1", portId: "out", resourceId: "res:n1:out", resourceKind: "target",
      size: [64, 64], format: "rgba8unorm", space: "linear", temporal: false,
    } as ResolvedOutput;
    const iterate = vi.fn(function* () { yield row; return undefined; });
    const outputs = [row];
    outputs[Symbol.iterator] = iterate;
    const ownKeys = vi.fn(Reflect.ownKeys);
    const graph = graphWith("test.blur");
    graph.nodes = new Proxy<GraphDocument["nodes"]>(graph.nodes, { ownKeys });
    const t = mount({ outputs, graph });
    t.status.framesSubmitted++;
    t.ticks(1);
    const initialScans = ownKeys.mock.calls.length;
    expect(initialScans).toBeGreaterThan(0);
    for (let frame = 1; frame < 60; frame++) {
      t.status.framesSubmitted++;
      t.ticks(1);
    }
    expect(t.presents).toHaveLength(60);
    expect(iterate).toHaveBeenCalledOnce();
    expect(ownKeys).toHaveBeenCalledTimes(initialScans);
    expect(t.presents[59]?.composite).toHaveLength(1);

    const replacement = { ...row, resourceId: "res:n1:new", size: [128, 64] as const };
    const iterateReplacement = vi.fn(function* () { yield replacement; return undefined; });
    const nextOutputs = [replacement];
    nextOutputs[Symbol.iterator] = iterateReplacement;
    t.rerender({ identity: "document-under-test", outputs: nextOutputs });
    t.ticks(1);
    expect(iterateReplacement).toHaveBeenCalledOnce();
    expect(t.presents).toHaveLength(61);
    expect(t.setPreviewProgram.mock.lastCall?.[0].passes.some((pass: { textures?: Array<{ resourceId: string }> }) =>
      pass.textures?.some(binding => binding.resourceId === replacement.resourceId))).toBe(true);
    t.ticks(10);
    expect(iterateReplacement).toHaveBeenCalledOnce();
    t.dispose();
  });

  it("each thing the tick reads wakes it on its own, and only once", () => {
    const t = mount();
    t.ticks(1);
    const wake = (label: string, move: () => void) => {
      const before = t.presents.length;
      move();
      t.ticks(1);
      expect([label, t.presents.length]).toEqual([label, before + 1]);
      t.ticks(2);
      expect([label, t.presents.length]).toEqual([label, before + 1]);
    };
    // A pan: the tile's destination moves without a pixel inside it changing.
    wake("camera", () => {
      t.viewport.x += 25;
    });
    wake("surface resize", () => {
      t.size.width = 500;
    });
    // B118: an exposure nudge while paused must not read as a dead control.
    wake("lens value", () => {
      t.views.set("n1" as never, { exposureStops: 1 });
    });
    // T756: the viewer looking at a node pins its tile.
    wake("viewer interest", () => {
      t.interest.set("n1" as never);
    });
    // T892: a slot re-measured.
    wake("slot bounds", () => {
      t.bounds.publish("n1", { x: 0, y: 0, width: 220, height: 120 });
    });
    // T1102: a node moved or was elevated — the stacking boxes.
    wake("node boxes", () => {
      t.setBoxes([{ nodeId: "n1" as never, x: 10, y: 0, width: 200, height: 160 }]);
    });
    // A re-render of the pane: every prop the tick reads may have changed.
    wake("pane render", () => {
      t.rerender({ identity: "document-under-test" });
    });
    // A plan install.
    wake("resource build", () => {
      t.status.resourceBuilds += 1;
    });
    t.dispose();
  });

  /**
   * T1248 — THE QUIET TICK'S RESIDUAL WAS THE QUESTION, NOT THE ANSWER.
   *
   * §T1241's gate compared node boxes by READING them: a `querySelectorAll` plus a walk of
   * every node, every rAF, to discover that nothing had moved. Profiled at 37 of the 48 ms a
   * paused five seconds spent in this tick, and 31 ms playing. The boxes are genuinely needed
   * when the tick runs — they are what stops a tile painting over the node in front — so the
   * fix is not to read less, it is to ask the canvas whether the answer could have changed.
   *
   * These assert the SAVING itself: how many times the DOM was asked. A test that only
   * checked "still presents once" would pass with the read left in.
   */
  describe("the layout read happens when the canvas says so, not every frame (T1248)", () => {
    it("asks the DOM once and then not at all while the canvas reports no movement", () => {
      const t = mount({ withLayoutSignal: true });
      t.ticks(1);
      expect(t.presents).toHaveLength(1);
      const afterFirst = t.boxReads();
      // The first tick runs, so it reads once. Every quiet frame after it reads NOTHING.
      expect(afterFirst).toBe(1);
      t.ticks(100);
      expect(t.presents).toHaveLength(1);
      expect(t.boxReads()).toBe(afterFirst);
      t.dispose();
    });

    it("without the signal it keeps §T1241's behaviour exactly: a read per frame", () => {
      // The seam is optional, and its absence is not a degraded mode — it is the old code.
      // A host with no canvas to ask (the first-paint harness, every other test here) must
      // still skip its quiet ticks, and the only way it can know they are quiet is to look.
      const t = mount();
      t.ticks(1);
      expect(t.presents).toHaveLength(1);
      const afterFirst = t.boxReads();
      t.ticks(10);
      expect(t.presents).toHaveLength(1);
      expect(t.boxReads()).toBe(afterFirst + 10);
      t.dispose();
    });

    it("a bumped counter wakes the tick and re-reads the boxes", () => {
      const t = mount({ withLayoutSignal: true });
      t.ticks(1);
      const before = t.boxReads();
      // What the canvas raises on a drag, a resize, a node appearing, or a selection that
      // elevates one node over another.
      t.setBoxes([{ nodeId: "n1" as never, x: 40, y: 0, width: 200, height: 160 }]);
      t.bumpLayout();
      t.ticks(1);
      expect(t.presents).toHaveLength(2);
      expect(t.boxReads()).toBe(before + 1);
      // And it is consumed: the frames after it are quiet again.
      t.ticks(5);
      expect(t.presents).toHaveLength(2);
      expect(t.boxReads()).toBe(before + 1);
      t.dispose();
    });

    /*
     * T2052b — T1248 saved the read on the QUIET ticks, and a playing document has none:
     * every cooked frame is a tick that runs. On the live show that was a
     * `querySelectorAll` and a walk of every node per frame, for boxes that had not moved.
     */
    it("a PLAYING document reads the boxes once, not once per cooked frame", () => {
      const t = mount({ withLayoutSignal: true });
      t.ticks(1);
      const before = t.boxReads();
      for (let frame = 0; frame < 100; frame += 1) {
        t.status.framesSubmitted += 1;
        t.ticks(1);
      }
      // It did tick a hundred times: a tick that stopped running would also read nothing.
      expect(t.presents).toHaveLength(101);
      expect(t.boxReads()).toBe(before);
      t.dispose();
    });

    it("while it plays, a moved node and a re-rendered pane are each read once, and the tile follows the new stack", () => {
      const front = { nodeId: "front" as never, x: 100, y: 0, width: 400, height: 400 };
      const n1 = { nodeId: "n1" as never, x: 0, y: 0, width: 200, height: 160 };
      const t = mount({ withLayoutSignal: true });
      t.setBoxes([n1]);
      t.bumpLayout();
      const play = (count: number): void => {
        for (let frame = 0; frame < count; frame += 1) {
          t.status.framesSubmitted += 1;
          t.ticks(1);
        }
      };
      play(3);
      /** Where the last frame let n1's tile paint: undefined is everywhere. */
      const clip = () => t.presents.at(-1)?.composite.find((tile) => tile.ref.nodeId === "n1")?.clip;
      expect(t.presents.at(-1)?.composite).toHaveLength(1);
      expect(clip()).toBeUndefined();
      const before = t.boxReads();

      // A node dropped in front of the tile: the canvas says so, the boxes are read once
      // more, and the tile gives up the part the node covers.
      t.setBoxes([n1, front]);
      t.bumpLayout();
      play(5);
      expect(t.boxReads()).toBe(before + 1);
      expect(clip()?.length ?? 0).toBeGreaterThan(0);

      // The document moved it away again (an undo re-renders the pane and raises no node
      // change): a render of the pane is the other thing that invalidates the boxes.
      t.setBoxes([n1]);
      t.rerender({ identity: "document-under-test" });
      play(5);
      expect(t.boxReads()).toBe(before + 2);
      expect(clip()).toBeUndefined();
      t.dispose();
    });

    /*
     * T2081b — the same question about the surface's own box: `getBoundingClientRect` once
     * per frame, 24 ms of the live show's 12.3 s profile under this tick, for a size that
     * had not moved. The browser says when it does.
     */
    it("a PLAYING document asks layout for the surface's box once, and again when the browser says it resized", () => {
      const t = mount({ withLayoutSignal: true, withResizeObserver: true });
      const play = (count: number): void => {
        for (let frame = 0; frame < count; frame += 1) {
          t.status.framesSubmitted += 1;
          t.ticks(1);
        }
      };
      play(1);
      const before = t.rectReads();
      play(100);
      expect(t.presents).toHaveLength(101);
      expect(t.rectReads()).toBe(before);

      // A pane's edge dragged: the frame presented after it is for the new size.
      t.resizeTo(100, 300);
      play(3);
      expect(t.rectReads()).toBe(before + 1);
      expect(t.presents.at(-1)?.surface).toMatchObject({ size: [100, 300] });
      t.dispose();
    });

    it("PAUSED, a resize alone wakes the tick; and without a ResizeObserver the box is read every tick, as before", () => {
      const t = mount({ withLayoutSignal: true, withResizeObserver: true });
      t.ticks(3);
      expect(t.presents).toHaveLength(1);
      t.resizeTo(250, 300);
      t.ticks(3);
      expect(t.presents).toHaveLength(2);
      expect(t.presents.at(-1)?.surface).toMatchObject({ size: [250, 300] });
      t.dispose();

      const plain = mount({ withLayoutSignal: true });
      plain.ticks(1);
      const before = plain.rectReads();
      plain.ticks(10);
      expect(plain.rectReads()).toBe(before + 10);
      plain.dispose();
    });

    it("moving a box WITHOUT the signal changes nothing — the canvas is the source of truth", () => {
      /*
       * The trade this row makes, stated as a test rather than left implicit. With the signal
       * wired, the tick believes the canvas: boxes that move without a change event are
       * invisible to it. That is safe because React Flow raises one for every way a node can
       * move, and it is the assertion that FAILS if someone starts moving nodes by another
       * route (a direct DOM write, a transform applied outside the node change pipeline)
       * without telling the canvas.
       */
      const t = mount({ withLayoutSignal: true });
      t.ticks(1);
      const before = t.boxReads();
      t.setBoxes([{ nodeId: "n1" as never, x: 999, y: 999, width: 200, height: 160 }]);
      t.ticks(5);
      expect(t.presents).toHaveLength(1);
      expect(t.boxReads()).toBe(before);
      t.dispose();
    });
  });
});

/**
 * B230 — a preview the scheduler will suspend as too small must not ask for a sink.
 *
 * The idle path used to admit any on-screen slot; the scheduler then suspended the
 * materialized tile ("too-small"), its sink aged out, the recompile dropped the target, the
 * node fell back to the idle path and was re-added — a full recompile every ~1.45 s on an
 * idle, playing document (E32 at fit zoom), each a 50–130 ms frame. Asserted on the sink
 * set the compiler is handed, which is what decides whether it recompiles.
 */
describe("B230 — no sink for a tile the scheduler will not keep", () => {
  function mount(zoom: number, compiledOutputs: readonly unknown[]) {
    const nodeRuntime = createNodeRuntimeStore();
    const bounds = createPreviewSlotBounds();
    bounds.publish("n1", { x: 0, y: 0, width: 200, height: 120 });
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () =>
      ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
    const sinkSets: ReadonlyArray<{ nodeId: string; portId: string }>[] = [];
    const hook = renderHook(
      ({ outputs }: { outputs: readonly unknown[] }) =>
        useNodePreviews({
          backend: fakeBackend(),
          canvasRef: { current: canvas },
          bounds,
          graph: graphWith("test.blur"),
          registry: createTestRegistry().view(),
          compiledOutputs: outputs as never,
          nodeRuntime,
          previewSinks: { set: (refs) => sinkSets.push(refs) },
          getViewport: () => ({ x: 0, y: 0, zoom }),
          getNodePosition: () => ({ x: 0, y: 0 }),
          getNodeBoxes: () => [],
          previewFps: 20,
          previewLongEdge: 192,
          documentIdentity: "b230",
        }),
      { initialProps: { outputs: compiledOutputs } },
    );
    const tick = () => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(150);
    };
    return { hook, tick, sinkSets, dispose: () => nodeRuntime.dispose() };
  }
  const materialized = [
    {
      nodeId: "n1", portId: "out", resourceId: "res:n1:out", resourceKind: "target" as const,
      size: [64, 64] as const, format: "rgba8unorm" as const, space: "linear" as const, temporal: false,
    },
  ];
  const named = (sets: ReadonlyArray<ReadonlyArray<{ nodeId: string }>>) => sets.some((set) => set.some((ref) => ref.nodeId === "n1"));

  it("does not request a sink for a slot too small to draw, and does at a readable zoom", () => {
    // 200×120 at 0.1 zoom is 20×12 on screen: under the scheduler's 24 px floor.
    const small = mount(0.1, []);
    small.tick();
    small.tick();
    expect(named(small.sinkSets)).toBe(false);
    small.dispose();
    cleanup();
    // The control: the same slot at full zoom asks for its sink.
    const readable = mount(1, []);
    readable.tick();
    expect(named(readable.sinkSets)).toBe(true);
    readable.dispose();
  });

  it("does not re-add a suspended tile's sink after the recompile drops it — the cycle", () => {
    const small = mount(0.1, materialized);
    small.tick();
    small.tick();
    // The plan dropped the target (as the recompile after the sink aged out does).
    act(() => small.hook.rerender({ outputs: [] }));
    const before = small.sinkSets.length;
    small.tick();
    small.tick();
    expect(named(small.sinkSets.slice(before))).toBe(false);
    small.dispose();
  });
});
