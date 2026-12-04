// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NO_FLATTENING, parameterReadOptions, resolveParameters, type ChannelResolver } from "@domain/parameters/index.ts";
import { testDocument } from "@domain/project/test-support.ts";
import { frameFromClock } from "@domain/types/frame.ts";
import { authoredGraph, type GraphNode } from "@domain/types/graph.ts";
import type { StoredParameter } from "@domain/types/parameters.ts";
import { BODY_CHANNEL_NAMES, type BodyChannels } from "@devices/hmr-studio.ts";
import { encodeFakeMeshFrame, type FakePerson } from "@devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "@devices/hmr-studio-protocol.ts";
import { createTakePlayer, createTakeRecorder, readTake } from "@devices/body-take.ts";
import { installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { createAppRuntime, type AppRuntime } from "../../app/app-runtime.ts";
import { ControlValuesContext, type ControlValuesReader } from "./control-values-context.ts";
import { ControlWidget, type ControlWrite } from "./control-widget.tsx";

/**
 * T2030b — THE PERSON AND THE SPOT ON ONE FLOOR PLAN. Owner: "a grid controller ... where we
 * can move the spot and where the spot is reflected where we currently are in the space".
 *
 * The literal chain: a take of a person walking LEFT, played by the take player; a Body Mesh
 * In's `roomX` and `roomZ` read by the pad's Mark X and Mark Y through the one parameter read
 * path, as the Controls tab's reader resolves a driven widget; the pad's widget drawing the
 * mark. What is asserted is where the mark is DRAWN (a share of the pad and the CSS position
 * that puts it there), that it moves by the metres the person walked, that it does not move
 * when no channel drives it, and that a drag of the pad writes the spot and never the mark.
 */

beforeAll(installDomStubs);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const FACES = [0, 1, 2, 0, 2, 3];
const JOINTS: FakePerson["joints"] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];
/** A unit square whose middle, the anchor (no joint is named), stands at (0.5 + dx, 0.5, dz). */
const quad = (dx: number, dz: number): FakePerson["vertices"] => [[dx, 0, dz], [1 + dx, 0, dz], [1 + dx, 1, dz], [dx, 1, dz]];
const PERIOD = 31.25;
/** Halfway between samples k and k + 1, the default-free delay of two periods behind. */
const between = (k: number): number => (62.5 + (k + 0.5) * PERIOD) / 1000;

/** Eight samples, a quarter of a metre LEFT a period, half a metre toward the camera's back (+z) throughout. */
function walkingLeft() {
  const recorder = createTakeRecorder({ startedAt: 0, source: "test", ready: { faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" } });
  for (let index = 0; index < 8; index += 1) {
    const bytes = encodeFakeMeshFrame([{ trackId: 1, joints: JOINTS, vertices: quad(-index / 4, 0.5) }]);
    recorder.add({ kind: "frame", at: index * PERIOD, frame: parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer) });
  }
  return createTakePlayer(readTake(recorder.finish()), { playout: { interpolate: true, delayMs: 62.5 } });
}

const reads = (source: string): StoredParameter => ({ mode: "expression", bindings: { expression: { kind: "expression", source }, static: { kind: "static", value: 0 } } });
const node = (id: string, type: string, label: string, parameters: Record<string, StoredParameter>): GraphNode => ({
  id, type, label, definitionVersion: type === "xyPad" ? 2 : 1, position: { x: 0, y: 0 }, parameters,
});

/** A pad of ±2 m, as the show's Spot pad is, its spot half a metre right and a metre back. */
const SPOT = { channel: "spot", caption: "Spot", x: 0.5, y: -1, min: -2, max: 2 };

interface Desk {
  readonly runtime: AppRuntime;
  /** The Controls tab's reader, over the take at `clock.seconds`. */
  readonly reader: ControlValuesReader;
  readonly clock: { seconds: number };
}

function desk(pad: Record<string, StoredParameter>): Desk {
  const nodes = [node("body", "bodyMeshIn", "body_take", { source: "take" }), node("pad", "xyPad", "xypad_spot", pad)];
  const runtime = createAppRuntime({
    identityStorage: null,
    document: testDocument({ graph: { revision: 1, nodes: Object.fromEntries(nodes.map((each) => [each.id, each])), edges: {}, groups: {} } }),
  });
  const player = walkingLeft();
  const clock = { seconds: 0 };
  // The app's body resolver, for a take: `<name>:<channel>` at the frame's clock.
  const channels: ChannelResolver = (name, context) => {
    const at = name.lastIndexOf(":");
    const field = name.slice(at + 1) as keyof BodyChannels;
    if (name.slice(0, at) !== "body_take" || !BODY_CHANNEL_NAMES.includes(field)) return undefined;
    return player.channelsFor(context.frame, { speed: 1, offsetSeconds: 0, loop: false })[field];
  };
  const reader: ControlValuesReader = {
    read: (nodeId) => {
      const graph = runtime.bus.store.getGraph();
      const found = graph.nodes[nodeId]!;
      const frame = frameFromClock({ timeSeconds: clock.seconds, deltaSeconds: 1 / 60, frameIndex: 0, mode: "realtime", randomSeed: 1, fps: 60, absTimeSeconds: clock.seconds, absFrameIndex: 0 });
      return resolveParameters(found, runtime.registry.get(found.type), parameterReadOptions({ graph: authoredGraph(graph), registry: runtime.registry, channels, frame, flattening: NO_FLATTENING })).values;
    },
  };
  return { runtime, reader, clock };
}

const padOf = (runtime: AppRuntime): GraphNode => runtime.bus.store.getGraph().nodes["pad"]!;

function show(on: Desk, write: ControlWrite = () => undefined, reader: ControlValuesReader | null = on.reader) {
  const widget = () => (
    <ControlValuesContext.Provider value={reader}>
      <ControlWidget nodeId="pad" type="xyPad" parameters={padOf(on.runtime).parameters} write={write} size="panel" />
    </ControlValuesContext.Provider>
  );
  const view = render(widget());
  return { rerender: () => view.rerender(widget()) };
}

/** Where the mark is drawn: its shares of the pad (x from the left, y from the bottom), and the CSS that puts it there. */
function drawnMark(): { x: number; y: number; css: string } | null {
  const mark = document.querySelector<HTMLElement>("[data-pad-mark]");
  if (mark === null) return null;
  const [x, y] = mark.dataset["padMark"]!.split(",").map(Number) as [number, number];
  return { x, y, css: mark.style.backgroundPosition };
}

/** The take at `seconds`, and the widget's next sample of it (it samples every 100 ms). */
function at(on: Desk, seconds: number): void {
  on.clock.seconds = seconds;
  act(() => void vi.advanceTimersByTime(100));
}

describe("an XY Pad's read-only mark (T2030b)", () => {
  it("stands where the take's person stands, on the pad's own ±2 m, and moves left by the metres they walk", () => {
    vi.useFakeTimers();
    const on = desk({ ...SPOT, mark: true, markX: reads("op('body_take').chan.roomX"), markY: reads("op('body_take').chan.roomZ") });
    show(on);
    // Between samples 2 and 3 the person's middle is at x = −0.125 m, z = 0.5 m: (−0.125 + 2) / 4 and (0.5 + 2) / 4 of the pad.
    at(on, between(2));
    const first = drawnMark()!;
    expect(first).toEqual({ x: 0.46875, y: 0.625, css: "46.875% 37.5%" });
    // Two periods on they have walked half a metre left; z has not changed.
    at(on, between(4));
    const second = drawnMark()!;
    expect(second).toEqual({ x: 0.34375, y: 0.625, css: "34.375% 37.5%" });
    // The same metres on the pad's 4 m: the mark and the spot share one floor plan.
    expect((second.x - first.x) * 4).toBe(-0.5);
    on.runtime.dispose();
  });

  it("stays put when no channel drives it: the same take, the same walk, a mark at a stored place", () => {
    vi.useFakeTimers();
    const on = desk({ ...SPOT, mark: true, markX: 0.5, markY: reads("op('body_take').chan.roomZ") });
    show(on);
    at(on, between(2));
    const first = drawnMark();
    at(on, between(4));
    expect(first).toEqual({ x: 0.625, y: 0.625, css: "62.5% 37.5%" });
    expect(drawnMark()).toEqual(first);
    on.runtime.dispose();
  });

  it("is held at the pad's edge when the person is outside its range", () => {
    vi.useFakeTimers();
    // A pad of ±0.25 m: at x = −0.625 m the person is off its left edge, at z = 0.5 m off its top.
    const on = desk({ ...SPOT, min: -0.25, max: 0.25, mark: true, markX: reads("op('body_take').chan.roomX"), markY: reads("op('body_take').chan.roomZ") });
    show(on);
    at(on, between(4));
    expect(drawnMark()).toEqual({ x: 0, y: 1, css: "0% 0%" });
    on.runtime.dispose();
  });

  it("is not moved by a drag of the pad: the drag writes the spot's x and y and nothing of the mark", () => {
    vi.useFakeTimers();
    const on = desk({ ...SPOT, mark: true, markX: reads("op('body_take').chan.roomX"), markY: reads("op('body_take').chan.roomZ") });
    const written: Array<Readonly<Record<string, number | boolean>>> = [];
    const write: ControlWrite = (nodeId, entries, phase) => {
      written.push(entries);
      void on.runtime.bus.execute(
        "graph.applyPatch",
        { baseRevision: on.runtime.bus.store.getRevision(), label: "Drag", operations: [{ op: "setParameters", nodeId, parameters: { ...entries } }] },
        on.runtime.invocation,
      );
      if (phase === "commit") view.rerender();
    };
    const view = show(on, write);
    at(on, between(2));
    const before = drawnMark();
    expect(before).toEqual({ x: 0.46875, y: 0.625, css: "46.875% 37.5%" });
    const pad = screen.getByRole("group", { name: "Spot" });
    pad.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) });
    const captured = new Set<number>();
    pad.setPointerCapture = (id) => void captured.add(id);
    pad.hasPointerCapture = (id) => captured.has(id);
    pad.releasePointerCapture = (id) => void captured.delete(id);
    // Onto the mark itself (46.875% across, 62.5% up), then away to the far corner.
    fireEvent.pointerDown(pad, { button: 0, pointerId: 1, clientX: 93.75, clientY: 75 });
    fireEvent.pointerMove(pad, { pointerId: 1, clientX: 200, clientY: 0 });
    fireEvent.pointerUp(pad, { button: 0, pointerId: 1, clientX: 200, clientY: 0 });
    view.rerender();
    at(on, between(2));
    // The spot went to the corner (+2 m, +2 m) ...
    expect(written.length).toBe(3);
    for (const entries of written) expect(Object.keys(entries).sort()).toEqual(["x", "y"]);
    expect([padOf(on.runtime).parameters["x"], padOf(on.runtime).parameters["y"]]).toEqual([2, 2]);
    // ... and the mark is where the person is, and its expressions are as they were stored.
    expect(drawnMark()).toEqual(before);
    expect(padOf(on.runtime).parameters["markX"]).toEqual(reads("op('body_take').chan.roomX"));
    on.runtime.dispose();
  });

  it("draws no mark while Mark is off, and none from a driven number it has no sample of", () => {
    vi.useFakeTimers();
    // Off (the default): Mark X and Mark Y are stored and nothing is drawn.
    const off = desk({ ...SPOT, markX: 0.5, markY: 0.5 });
    show(off);
    at(off, between(2));
    expect(drawnMark()).toBeNull();
    cleanup();
    off.runtime.dispose();
    // On a surface with no reader (a node's body on the canvas) a driven mark is not drawn at the
    // 0 retained under its expression; a mark at stored numbers is.
    const driven = desk({ ...SPOT, mark: true, markX: reads("op('body_take').chan.roomX"), markY: 1 });
    show(driven, undefined, null);
    expect(drawnMark()).toBeNull();
    cleanup();
    driven.runtime.dispose();
    const stored = desk({ ...SPOT, mark: true, markX: -1, markY: 1 });
    show(stored, undefined, null);
    expect(drawnMark()).toEqual({ x: 0.25, y: 0.75, css: "25% 25%" });
    stored.runtime.dispose();
  });
});
