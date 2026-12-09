// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { graphOf, node } from "@domain/components/test-support.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import { testDocument, testSettings } from "@domain/project/test-support.ts";
import type { CompiledExecutionPlan, FrameInputs } from "@domain/types/backend.ts";
import type { LoomBackend, MediaSource } from "@runtime/backend/index.ts";
import { createFrameDriver } from "@runtime/execution/frame-driver.ts";
import { offlineTransport } from "@runtime/execution/offline-transport.ts";
import { createPointerSource } from "@runtime/execution/pointer.ts";
import { BODY_HEADER, bodySourceIdsFor } from "@/points/body-stream.ts";
import { encodeFakeMeshFrame, type FakePerson } from "@devices/hmr-studio.fixture.ts";
import { parseHmrMeshFrame } from "@devices/hmr-studio-protocol.ts";
import { TIER_B_CAPABILITIES } from "@/examples/runner.ts";
import { createAppRuntime } from "./app-runtime.ts";
import { bodyMeshSessionsFor } from "./body-mesh-sessions.ts";
import { useBodyMeshSources } from "./use-body-mesh-sources.ts";
import { useGraphCompile } from "./use-graph-compile.ts";
import { useValueGraph } from "./use-value-graph.ts";

/**
 * T1943b — A LIVE BODY'S CHANNELS AND ITS PICTURE ARE ONE FRAME, through the app's own pieces in
 * the app's own order: the Body Mesh In hook and the session its client opens, the value graph
 * reading `body_live`'s Info port through an Expression node (the looks' reset patch reads
 * generation that way), and a frame driver whose backend asks every body buffer for the frame
 * being rendered, as `uploadExternalBuffers` does. The driver runs `onBeforeFrame` (the value
 * graph, `use-frame-loop`'s advanceChannels) before `backend.render`, so the value graph asks
 * first. What the frame draws is read from the bytes the backend was handed: the selector's
 * `to` slot and that sample's generation word.
 *
 * The bridge's frames are handed to the client's session as its socket handler hands them
 * (`session.frame(frame, at)`, the bytes `encodeFakeMeshFrame` writes for the fake bridge): this
 * environment's WebSocket cannot run under jsdom's events, so the socket is a stand-in that
 * never opens.
 */

const FACES = [0, 1, 2, 0, 2, 3];
const JOINTS: FakePerson["joints"] = [[0.5, 0.5, 0.25], [0, 2, 0], [1, 2, 0]];
const quad = (dx: number, dy: number): FakePerson["vertices"] => [[dx, dy, 0], [1 + dx, dy, 0], [1 + dx, 1 + dy, 0], [dx, 1 + dy, 0]];

/** A socket that never opens: the session is fed by the test. */
class SilentSocket {
  readonly OPEN = 1;
  readyState = 0;
  binaryType = "";
  onopen: unknown = null;
  onmessage: unknown = null;
  onerror: unknown = null;
  onclose: unknown = null;
  send(): void {}
  close(): void {}
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a live Body Mesh In's channels in the app (T1943b)", () => {
  it("describe the pose the same frame draws: generation and playout change on the frame the picture does", async () => {
    vi.stubGlobal("WebSocket", SilentSocket);
    const clock = { t: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.t);
    const graph = graphOf(
      [
        node(
          "body",
          "bodyMeshIn",
          {
            vertices: 4, triangles: 2, joints: "0:joint0 1:joint1 2:joint2", recenter: "off", delay: 0.0625,
            // T2030b: Stage Point's x is DRIVEN (the show's XY Pad drives it so): stored 0, read 2.
            stagePoint: [0, 0, 0],
            "stagePoint.x": { mode: "expression", bindings: { expression: { kind: "expression", source: "op('constant_spot').chan.value" }, static: { kind: "static", value: 0 } } } as never,
          },
          { label: "body_live" },
        ),
        node("spot", "constant", { value: 2 }, { label: "constant_spot" }),
        node("geo", "geometry", { mode: "surface" }, { label: "geometry_body" }),
        node("cam", "camera", { eye: [0, 0, 6], lookAt: [0, 0, 0] }, { label: "camera_front" }),
        node("shot", "render", { scenes: "geometry_body", camera: "camera_front" }, { label: "render_shot" }),
        node("out", "output", {}, { label: "output_main" }),
        node("expr", "valueExpression", { defaults: "generation = -1; playout = -1; roomX = -9; x = -9", expressions: "generation = generation; playout = playout; roomX = roomX; x = x" }, { label: "expression_generation" }),
      ],
      {
        e1: { id: "e1", source: { nodeId: "body", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
        e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
        e3: { id: "e3", source: { nodeId: "body", portId: "info" }, target: { nodeId: "expr", portId: "in" } },
      },
    );
    const runtime = createAppRuntime({ identityStorage: null, document: testDocument({ name: "body-live", graph, settings: testSettings({ outputResolution: { width: 4, height: 4 } }) }) });

    // The backend: every body buffer asked for the frame being rendered, as uploadExternalBuffers asks.
    const sources = new Map<string, MediaSource>();
    const ids = bodySourceIdsFor("body");
    const drawn: number[] = [];
    const backend = {
      registerMediaSource: (id: string, source: MediaSource) => {
        sources.set(id, source);
        return () => sources.delete(id);
      },
      render: (_plan: CompiledExecutionPlan, inputs: FrameInputs) => {
        const answers = Object.fromEntries((Object.keys(ids) as Array<keyof typeof ids>).map((key) => [key, sources.get(ids[key])?.currentFrame(inputs.frame)]));
        const selector = new DataView(answers["selector"]!.bytes!.buffer, answers["selector"]!.bytes!.byteOffset);
        const to = selector.getUint32(4, true) === 0 ? answers["slot0"] : answers["slot1"];
        drawn.push(new DataView(to!.bytes!.buffer, to!.bytes!.byteOffset).getUint32(BODY_HEADER.generation * 4, true));
      },
    } as unknown as LoomBackend;

    const valuesRef: { resolver: ChannelResolver | undefined } = { resolver: undefined };
    try {
      const hook = renderHook(() => {
        useSyncExternalStore(runtime.bus.store.subscribe, runtime.bus.store.getGraph);
        const compile = useGraphCompile(runtime, TIER_B_CAPABILITIES);
        // T2030b: the app's `liveReads`: the value graph's channels (the compile's chain carries them) and the flattening.
        const bodies = useBodyMeshSources(runtime, backend, compile.flatGraph, compile.compiled, {
          channels: () => valuesRef.resolver,
          flattening: () => runtime.flattened.current(),
        });
        const values = useValueGraph(runtime, bodies.resolver);
        valuesRef.resolver = values.resolver;
        return { bodies, values };
      });
      await waitFor(() => expect(sources.size).toBe(6));
      const session = bodyMeshSessionsFor(runtime.bus).clients.get("body")!.session;
      session.ready({ faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" });

      // Track 1 rising a 16th of a metre a period (31.25 ms), then a stall (depth-empty) and the
      // person 3 m on at 125 ms: a cut. (A new track id there is no longer taken while track 1 is
      // followed, T1949b; a stall is always a cut.)
      const send = (at: number, persons: FakePerson[]): void => {
        clock.t = at;
        const bytes = encodeFakeMeshFrame(persons);
        session.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), at);
      };
      for (const [index, at] of [0, 31.25, 62.5, 93.75].entries()) send(at, [{ trackId: 1, joints: JOINTS, vertices: quad(0, index / 16) }]);
      session.empty();
      send(125, [{ trackId: 1, joints: JOINTS, vertices: quad(3, 0) }]);

      const driver = createFrameDriver({
        backend,
        transport: offlineTransport({ fps: 60, seed: 1, mode: "fixed-step" }),
        pointer: createPointerSource(),
        resolution: () => [4, 4],
        onBeforeFrame: (inputs) => hook.result.current.values.evaluate(inputs),
      });
      driver.setPlan({} as CompiledExecutionPlan);
      const read: Array<{ generation: number | undefined; playout: number | undefined; shown: number; roomX: number | undefined; x: number | undefined; drawnX: number }> = [];
      // Presented at 150 and 170 the body is the first run's (shown at 87.5, 107.5); from 187.5 the
      // body shown is the sample after the cut (at 125), held: generation 2, playout 3 (holding).
      for (const at of [150, 170, 187.5, 200]) {
        clock.t = at;
        driver.step();
        const bag = hook.result.current.values.channels().get("expr");
        read.push({ generation: bag?.["generation"], playout: bag?.["playout"], shown: hook.result.current.bodies.resolver("body_live:playout", {} as never) as number, roomX: bag?.["roomX"], x: bag?.["x"], drawnX: hook.result.current.bodies.resolver("body_live:x", {} as never) as number });
      }
      expect(drawn).toEqual([1, 1, 2, 2]);
      // What the value graph read on each frame is the generation that frame drew, and the
      // playout mode the frame's own presentation chose (read back after it, with no frame).
      expect(read.map((entry) => entry.generation)).toEqual(drawn);
      expect(read.map((entry) => entry.playout)).toEqual(read.map((entry) => entry.shown));
      expect(read.map((entry) => entry.playout)).toEqual([1, 1, 3, 3]);
      // T2030b: where the person stands (the quad's middle: 0.5, then 3 m on after the cut), on the
      // frame the body moves there; and where it is drawn, with the Stage Point the constant drives
      // (Recenter Off: an offset of 2), not the 0 the document stores.
      expect(read.map((entry) => entry.roomX)).toEqual([0.5, 0.5, 3.5, 3.5]);
      expect(read.map((entry) => entry.drawnX)).toEqual([2.5, 2.5, 5.5, 5.5]);
      // Through Info and a value node the same, from the second frame: a value node is evaluated
      // before its frame's value channels exist, so it places with the Stage Point of the frame
      // before (the channel's help says so), and the first frame has none.
      expect(read.slice(1).map((entry) => entry.x)).toEqual([2.5, 5.5, 5.5]);
      hook.unmount();
    } finally {
      runtime.dispose();
    }
  });
});

/**
 * T2073b — A SLIDER WIRED TO ABSENT AFTER DRIVES IT, live, through the same pieces. The bug: the
 * node's playout was read from the document's stored value, so `absentAfter` set to
 * `op('slider_absent').chan.absent` stayed on its default and the slider did nothing, in silence.
 *
 * The stream: two people for four samples (31.25 ms apart), then the second (track 2, the one
 * the node follows) missing from every sample up to 625 ms: gone 531.25 ms. With the slider at
 * 2 s they are still here (`present` 1); at 0.2 s they are not (0). The slot's static value is
 * 0.75 s, under which they would be here: what the old code showed wherever the slider stood.
 */
describe("a live Body Mesh In's playout driven by a slider (T2073b)", () => {
  it("Absent After follows the slider while playing: present falls when it is moved under the time the person has been gone, and rises when it is moved back, on the session that was open", async () => {
    vi.stubGlobal("WebSocket", SilentSocket);
    const clock = { t: 0 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.t);
    const graph = graphOf(
      [
        node(
          "body",
          "bodyMeshIn",
          {
            vertices: 4, triangles: 2, joints: "0:joint0 1:joint1 2:joint2", recenter: "off", delay: 0.0625, person: "track", trackId: 2,
            absentAfter: { mode: "expression", bindings: { expression: { kind: "expression", source: "op('slider_absent').chan.absent" }, static: { kind: "static", value: 0.75 } } } as never,
          },
          { label: "body_live" },
        ),
        node("absent", "slider", { channel: "absent", value: 2, min: 0, max: 5 }, { label: "slider_absent" }),
        node("geo", "geometry", { mode: "surface" }, { label: "geometry_body" }),
        node("cam", "camera", { eye: [0, 0, 6], lookAt: [0, 0, 0] }, { label: "camera_front" }),
        node("shot", "render", { scenes: "geometry_body", camera: "camera_front" }, { label: "render_shot" }),
        node("out", "output", {}, { label: "output_main" }),
        node("expr", "valueExpression", { defaults: "present = -1", expressions: "present = present" }, { label: "expression_present" }),
      ],
      {
        e1: { id: "e1", source: { nodeId: "body", portId: "out" }, target: { nodeId: "geo", portId: "points" } },
        e2: { id: "e2", source: { nodeId: "shot", portId: "out" }, target: { nodeId: "out", portId: "input" } },
        e3: { id: "e3", source: { nodeId: "body", portId: "info" }, target: { nodeId: "expr", portId: "in" } },
      },
    );
    const runtime = createAppRuntime({ identityStorage: null, document: testDocument({ name: "body-absent", graph, settings: testSettings({ outputResolution: { width: 4, height: 4 } }) }) });
    const sources = new Map<string, MediaSource>();
    const ids = bodySourceIdsFor("body");
    const backend = {
      registerMediaSource: (id: string, source: MediaSource) => {
        sources.set(id, source);
        return () => sources.delete(id);
      },
      // Fifty parameters read `present` for the frame (a show's Geometries, each Visible on it, in
      // the frame's compile), then every body buffer is asked for it, as uploadExternalBuffers asks.
      render: (_plan: CompiledExecutionPlan, inputs: FrameInputs) => {
        for (let reader = 0; reader < 50; reader += 1) bodiesRef.resolver?.("body_live:present", { frame: inputs.frame } as never);
        for (const key of Object.keys(ids) as Array<keyof typeof ids>) sources.get(ids[key])?.currentFrame(inputs.frame);
      },
    } as unknown as LoomBackend;
    const bodiesRef: { resolver: ChannelResolver | undefined } = { resolver: undefined };
    /** How often the frame's read of the body's own parameters was built (it asks for the flattening once each time). */
    let readsBuilt = 0;

    const valuesRef: { resolver: ChannelResolver | undefined } = { resolver: undefined };
    try {
      const hook = renderHook(() => {
        useSyncExternalStore(runtime.bus.store.subscribe, runtime.bus.store.getGraph);
        const compile = useGraphCompile(runtime, TIER_B_CAPABILITIES);
        const bodies = useBodyMeshSources(runtime, backend, compile.flatGraph, compile.compiled, {
          channels: () => valuesRef.resolver,
          flattening: () => ((readsBuilt += 1), runtime.flattened.current()),
        });
        const values = useValueGraph(runtime, bodies.resolver);
        valuesRef.resolver = values.resolver;
        bodiesRef.resolver = bodies.resolver;
        return { bodies, values };
      });
      await waitFor(() => expect(sources.size).toBe(6));
      const client = bodyMeshSessionsFor(runtime.bus).clients.get("body")!;
      const session = client.session;
      session.ready({ faces: new Uint32Array(FACES), family: "test", coordinates: "studio-y-up" });
      for (let index = 0; index <= 20; index += 1) {
        clock.t = index * 31.25;
        const persons: FakePerson[] = [{ trackId: 1, joints: JOINTS, vertices: quad(0, 0) }];
        if (index <= 3) persons.push({ trackId: 2, joints: JOINTS, vertices: quad(3, 0) });
        const bytes = encodeFakeMeshFrame(persons, { frameId: 100 + index });
        session.frame(parseHmrMeshFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer), clock.t);
      }

      const driver = createFrameDriver({
        backend,
        transport: offlineTransport({ fps: 60, seed: 1, mode: "fixed-step" }),
        pointer: createPointerSource(),
        resolution: () => [4, 4],
        onBeforeFrame: (inputs) => hook.result.current.values.evaluate(inputs),
      });
      driver.setPlan({} as CompiledExecutionPlan);
      /** One frame at `at`: what the frame left `present` at (a picture parameter's read), and what the value node read through Info. */
      const step = (at: number): { shown: unknown; wired: number | undefined; resolved: number } => {
        clock.t = at;
        const before = readsBuilt;
        driver.step();
        return { shown: hook.result.current.bodies.resolver("body_live:present", {} as never), wired: hook.result.current.values.channels().get("expr")?.["present"], resolved: readsBuilt - before };
      };
      const move = async (value: number): Promise<void> => {
        await act(async () => {
          const result = await runtime.bus.execute(
            "graph.applyPatch",
            { baseRevision: runtime.bus.store.getRevision(), label: "Move slider", operations: [{ op: "setParameters", nodeId: "absent", parameters: { value } }] },
            runtime.invocation,
          );
          expect(result.status).toBe("applied");
        });
      };

      // The slider at 2 s: gone 531 ms is still here.
      const long = [step(700), step(716)];
      expect(long.map((entry) => entry.shown)).toEqual([1, 1]);
      // Moved to 0.2 s while playing: absent, on the first frame after the move.
      await move(0.2);
      const short = [step(733), step(750)];
      expect(short.map((entry) => entry.shown)).toEqual([0, 0]);
      // What it costs: the playout is resolved once a frame, and once more in the frame whose value
      // graph moved the slider under it (the first frame's publishes it for the first time),
      // whatever number of buffers and parameters ask (57 here). Resolved on every ask it was 30 ms
      // a frame on the show. Three more reads a frame are not the playout's: the Expression node
      // takes x, y and z off Info, and each reads the node's placement (T2030b).
      const PLACED = 3;
      expect([...long, ...short].map((entry) => entry.resolved - PLACED)).toEqual([2, 1, 2, 1]);
      // A value node asks before its frame's value channels exist, so it reads the slider of the
      // frame before: one frame late, as it reads a driven Stage Point (T2030b).
      expect(short.map((entry) => entry.wired)).toEqual([1, 0]);
      // And back: nothing latched.
      await move(2);
      expect([step(766), step(783)].map((entry) => entry.shown)).toEqual([1, 1]);
      // On the client and the session that were open: no socket was dialled again for any of it.
      expect(bodyMeshSessionsFor(runtime.bus).clients.get("body")).toBe(client);
      expect(bodyMeshSessionsFor(runtime.bus).clients.get("body")!.session).toBe(session);
      hook.unmount();
    } finally {
      runtime.dispose();
    }
  });
});
