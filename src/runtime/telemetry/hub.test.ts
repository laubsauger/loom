import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeId } from "../../domain/types/ids.ts";
import { TELEMETRY_TICK_MS, createTelemetryHub, telemetryPlan } from "./hub.ts";
import type { NodeMetricSink, PlanLike } from "./hub.ts";
import type { FrameSpanExtent, PassSpanResults, PassTimingSource, TelemetryPlan } from "./types.ts";

/**
 * The metrics pipe (T41, T42, §V16, §V86).
 *
 * These tests encode WHY the pipe exists, not merely that a number moves: that a 60 Hz
 * producer cannot make the UI repaint at 60 Hz, that nothing telemetry-shaped can reach
 * the document store, and that an absent timestamp-query feature produces "unavailable"
 * rather than a confident zero.
 */

/** A controllable stand-in for the backend's vgpu timer surface. */
function fakeTimingSource(timestampQuery: boolean): PassTimingSource & {
  emit(spans: PassSpanResults, frame?: FrameSpanExtent): void;
  drop(): void;
  listenerCount(): number;
} {
  const listeners = new Set<(spans: PassSpanResults, frame?: FrameSpanExtent) => void>();
  const dropListeners = new Set<() => void>();
  return {
    timestampQuery,
    onPassTimings(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onTimingsDropped(listener) {
      const once = () => listener({ submit: null, reason: "staging-busy", spans: 1 });
      dropListeners.add(once);
      return () => dropListeners.delete(once);
    },
    emit(spans, frame) {
      for (const listener of [...listeners]) listener(spans, frame);
    },
    drop() {
      for (const listener of [...dropListeners]) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function planOf(
  passes: ReadonlyArray<{ id: string; nodeId?: string; kind?: string }>,
  extra: Partial<PlanLike> = {},
): PlanLike {
  const nodeIds = [...new Set(passes.flatMap((p) => (p.nodeId === undefined ? [] : [p.nodeId])))];
  return {
    passes: passes.map((p) => ({
      id: p.id,
      kind: p.kind ?? "effect",
      ...(p.nodeId === undefined ? {} : { nodeId: p.nodeId }),
    })),
    resources: [
      { id: "target:a:out", kind: "target" },
      { id: "target:b:out", kind: "target" },
    ],
    order: nodeIds,
    pruned: [],
    sources: [],
    estimatedResourceBytes: 1024,
    ...extra,
  };
}

let clock = 0;
const now = () => clock;

beforeEach(() => {
  clock = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** Advances the injected clock and the fake timer queue together. */
function advance(ms: number): void {
  clock += ms;
  vi.advanceTimersByTime(ms);
}

function metadataPlan(): TelemetryPlan {
  const nodeId = "blur" as NodeId;
  return telemetryPlan(planOf([], {
    passes: [{ id: "p1", kind: "effect", nodeId, label: "Blur pass" }],
    order: [nodeId], pruned: ["pruned" as NodeId],
    sources: [{ nodeId, path: ["instance" as NodeId], sourcePath: "Main / Blur" }],
    resources: [{ id: "input", kind: "buffer", stride: 4, capacity: 4 }],
  }), {
    categories: new Map([[nodeId, "filter"]]), memoryBudgetBytes: 4096,
    readbacks: [{ nodeId, resourceId: "input", reason: "Analyze channel blur" }],
  });
}

describe("equivalent compile metadata preserves telemetry structure", () => {
  it("keeps the plan and measurements across sixty fresh projections while publishing compile marks", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    const first = metadataPlan();
    hub.setPlan(first);
    timing.emit({ p1: 3 }, { gpuMs: 2, submit: 1 });
    timing.drop();
    advance(TELEMETRY_TICK_MS);
    const notify = vi.fn();
    hub.subscribe(notify);
    for (let revision = 0; revision < 60; revision += 1) {
      hub.setPlan(metadataPlan());
      advance(TELEMETRY_TICK_MS);
      expect(hub.snapshot().plan).toBe(first);
      expect(hub.snapshot().frame.gpuMs).toBe(2);
      expect(hub.snapshot().frame.droppedFrames).toBe(1);
    }
    if (hub.timeline === undefined) throw new Error("The telemetry hub must provide a timeline.");
    expect(hub.timeline(10_000).marks.filter(mark => mark.kind === "compile")).toHaveLength(61);
    expect(notify).toHaveBeenCalledTimes(60);
    hub.dispose();
  });

  const changes: Array<[string, (plan: TelemetryPlan) => TelemetryPlan]> = [
    ...(["id", "kind", "nodeId", "label"] as const).map(key => [
      `pass ${key}`, (plan: TelemetryPlan) => ({ ...plan, passes: plan.passes.map(pass => ({ ...pass, [key]: "changed" })) }),
    ] as [string, (plan: TelemetryPlan) => TelemetryPlan]),
    ["pass membership", plan => ({ ...plan, passes: [] })],
    ...(["nodeId", "sourcePath"] as const).map(key => [
      `source ${key}`, (plan: TelemetryPlan) => ({ ...plan, sources: plan.sources.map(source => ({ ...source, [key]: "changed" })) }),
    ] as [string, (plan: TelemetryPlan) => TelemetryPlan]),
    ["source hierarchy", plan => ({ ...plan, sources: plan.sources.map(source => ({ ...source, path: [] })) })],
    ["source membership", plan => ({ ...plan, sources: [] })],
    ["category value", plan => ({ ...plan, categories: new Map([["blur" as NodeId, "other"]]) })],
    ["category key", plan => ({ ...plan, categories: new Map([["other" as NodeId, "filter"]]) })],
    ["category membership", plan => ({ ...plan, categories: new Map() })],
    ...(["nodeId", "sourcePath", "reason", "resourceId", "bytes"] as const).map(key => [
      `readback row ${key}`, (plan: TelemetryPlan) => ({ ...plan, readback: { ...plan.readback,
        rows: plan.readback.rows.map(row => ({ ...row, [key]: key === "bytes" ? null : "changed" })),
      } }),
    ] as [string, (plan: TelemetryPlan) => TelemetryPlan]),
    ["readback membership", plan => ({ ...plan, readback: { ...plan.readback, rows: [] } })],
    ...(["count", "bytes"] as const).map(key => [
      `readback ${key}`, (plan: TelemetryPlan) => ({ ...plan, readback: { ...plan.readback, [key]: plan.readback[key] + 1 } }),
    ] as [string, (plan: TelemetryPlan) => TelemetryPlan]),
    ["readback incomplete", plan => ({ ...plan, readback: { ...plan.readback, incomplete: true } })],
    ...(["resourceCount", "estimatedResourceBytes", "nodeCount", "prunedCount"] as const).map(key => [
      key, (plan: TelemetryPlan) => ({ ...plan, [key]: plan[key] + 1 }),
    ] as [string, (plan: TelemetryPlan) => TelemetryPlan]),
    ["memory budget", plan => ({ ...plan, memoryBudgetBytes: null })],
  ];
  it.each(changes)("publishes changed %s", (_name, change) => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(metadataPlan());
    advance(TELEMETRY_TICK_MS);
    const next = change(metadataPlan());
    const notify = vi.fn();
    hub.subscribe(notify);
    hub.setPlan(next);
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().plan).toBe(next);
    expect(notify).toHaveBeenCalledOnce();
    hub.dispose();
  });

  it("handles null transitions and clears measurements when the timing source is replaced", () => {
    const hub = createTelemetryHub({ now });
    const first = metadataPlan();
    hub.setPlan(first);
    const old = fakeTimingSource(true);
    hub.attachTimingSource(old);
    old.emit({ p1: 3 }, { gpuMs: 2, submit: 1 });
    old.drop();
    advance(TELEMETRY_TICK_MS);
    hub.attachTimingSource(fakeTimingSource(true));
    hub.setPlan(metadataPlan());
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().plan).toBe(first);
    expect(hub.snapshot().frame.availability).toBe("pending");
    expect(hub.snapshot().frame.gpuMs).toBeNull();
    expect(hub.snapshot().frame.droppedFrames).toBe(0);
    expect(old.listenerCount()).toBe(0);
    hub.setPlan(null);
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().plan).toBeNull();
    const notify = vi.fn();
    hub.subscribe(notify);
    hub.setPlan(null);
    advance(TELEMETRY_TICK_MS);
    expect(notify).not.toHaveBeenCalled();
    const restored = metadataPlan();
    hub.setPlan(restored);
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().plan).toBe(restored);
    hub.dispose();
  });
});

describe("§V16 — the UI is notified at most 10 times a second", () => {
  it("coalesces a 60 Hz frame burst into <= 10 notifications per second", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));

    let notifications = 0;
    hub.subscribe(() => {
      notifications += 1;
    });

    // One second of 60 fps: 60 producer pushes, each advancing the clock ~16.67 ms.
    for (let frame = 0; frame < 60; frame += 1) {
      hub.noteFrame(frame);
      advance(1000 / 60);
    }

    // <= 10 Hz is the cap, so at most 11 flushes can land inside a 1000 ms window
    // (the leading one plus one per 100 ms). Anything more is a §V16 violation.
    expect(notifications).toBeGreaterThan(0);
    expect(notifications).toBeLessThanOrEqual(11);
    hub.dispose();
  });

  it("never notifies twice inside one tick interval", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));

    const at: number[] = [];
    hub.subscribe(() => at.push(clock));

    for (let frame = 0; frame < 200; frame += 1) {
      hub.noteFrame(frame);
      advance(5);
    }

    expect(at.length).toBeGreaterThan(1);
    for (let index = 1; index < at.length; index += 1) {
      const previous = at[index - 1] ?? 0;
      const current = at[index] ?? 0;
      expect(current - previous).toBeGreaterThanOrEqual(TELEMETRY_TICK_MS);
    }
    hub.dispose();
  });

  it("does not notify when nothing changed", () => {
    const hub = createTelemetryHub({ now });
    let notifications = 0;
    hub.subscribe(() => {
      notifications += 1;
    });
    advance(1000);
    expect(notifications).toBe(0);
    hub.dispose();
  });

  it("keeps a snapshot stable between ticks so useSyncExternalStore cannot loop", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    advance(TELEMETRY_TICK_MS);

    const first = hub.snapshot();
    expect(hub.snapshot()).toBe(first);

    hub.noteFrame(1);
    // Still the same object until the tick lands: a consumer polling in between must not
    // see a new identity, or React would re-render at producer rate.
    expect(hub.snapshot()).toBe(first);

    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot()).not.toBe(first);
    hub.dispose();
  });
});

describe("T1295 — a lost frame is counted on the frame figure, not left as an absence", () => {
  it("counts drops beside a measured frame, and forgets them with the plan they belong to", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    timing.emit({ p1: 2.5 }, { gpuMs: 2.5, submit: 1 });
    advance(TELEMETRY_TICK_MS);
    // Nothing lost: the figure is whole and says so with a zero, not an absent field.
    expect(hub.snapshot().frame.droppedFrames).toBe(0);

    timing.drop();
    timing.drop();
    advance(TELEMETRY_TICK_MS);
    const partial = hub.snapshot().frame;
    // The measured figure is still shown — it is a real duration (§V86) — but it now
    // carries how many frames it is NOT describing.
    expect(partial.availability).toBe("measured");
    expect(partial.gpuMs).toBe(2.5);
    expect(partial.droppedFrames).toBe(2);

    // A new plan's figure owes nothing to the old plan's losses.
    hub.setPlan(telemetryPlan(planOf([{ id: "p2", nodeId: "blur" }])));
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.droppedFrames).toBe(0);
    hub.dispose();
  });

  it("stops counting once the source is detached", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    const detach = hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    detach();
    timing.drop();
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.droppedFrames).toBe(0);
    hub.dispose();
  });
});

describe("§V16 — telemetry never reaches the document store", () => {
  it("publishes only to the injected per-node sink, and only gpuMs", () => {
    const published: Array<[NodeId, { gpuMs?: number | null }]> = [];
    const sink: NodeMetricSink = {
      publish: (nodeId, patch) => published.push([nodeId, patch]),
    };
    const hub = createTelemetryHub({ now, sink });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    timing.emit({ p1: 2.5 });
    advance(TELEMETRY_TICK_MS);

    expect(published).toEqual([["blur", { gpuMs: 2.5 }]]);
    // The patch shape is the whole guarantee: it can carry a metric and structurally
    // cannot carry a document mutation. There is no bus, no store and no patch here.
    for (const [, patch] of published) expect(Object.keys(patch)).toEqual(["gpuMs"]);
    hub.dispose();
  });

  it("sums a substepped pass's per-iteration spans onto the pass (T387, §V86)", () => {
    // T387: a pass inside a substep loop is encoded once per iteration and reports one
    // span per iteration, because vgpu refuses a duplicate span NAME inside a frame. The
    // node's row has to show what the loop actually cost — keeping only the first span
    // would report a 20-substep reaction-diffusion as costing one step, which is a node
    // that reads cheap and is not, and the exact reason someone would raise Substeps
    // without ever seeing the frame time they bought.
    const published: Array<[NodeId, { gpuMs?: number | null }]> = [];
    const sink: NodeMetricSink = { publish: (nodeId, patch) => published.push([nodeId, patch]) };
    const hub = createTelemetryHub({ now, sink });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "rd:custom", nodeId: "rd" }])));
    timing.emit({ "rd:custom": 0.5, "rd:custom~1": 0.5, "rd:custom~2": 0.5, "rd:custom~3": 0.5 });
    advance(TELEMETRY_TICK_MS);

    expect(published).toEqual([["rd", { gpuMs: 2 }]]);
    hub.dispose();
  });

  it("imports nothing from the domain command bus or graph store", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("./hub.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/domain\/commands/);
    expect(source).not.toMatch(/domain\/graph/);
    expect(source).not.toMatch(/applyPatch|execute\(/);
  });
});

describe("§V86 — timing comes from GPU spans or reads unavailable", () => {
  it("reports 'unavailable', not 0, when the device has no timestamp query", () => {
    const hub = createTelemetryHub({ now });
    hub.attachTimingSource(fakeTimingSource(false));
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    advance(TELEMETRY_TICK_MS);

    const snapshot = hub.snapshot();
    expect(snapshot.timingAvailable).toBe(false);
    expect(snapshot.frame.availability).toBe("unavailable");
    expect(snapshot.frame.gpuMs).toBeNull();
    // The counts are still real; it is only the duration that does not exist.
    expect(snapshot.frame.passCount).toBe(1);
    expect(snapshot.passes[0]?.availability).toBe("unavailable");
    expect(snapshot.passes[0]?.gpuMs).toBeNull();
    expect(hub.nodeTelemetry("blur").own.gpuMs).toBeNull();
    expect(hub.nodeTelemetry("blur").own.availability).toBe("unavailable");
    hub.dispose();
  });

  it("distinguishes 'pending' (supported, nothing measured yet) from 'unavailable'", () => {
    const hub = createTelemetryHub({ now });
    hub.attachTimingSource(fakeTimingSource(true));
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    advance(TELEMETRY_TICK_MS);

    expect(hub.snapshot().passes[0]?.availability).toBe("pending");
    expect(hub.snapshot().passes[0]?.gpuMs).toBeNull();
    hub.dispose();
  });

  it("never invents a duration from frame counting", () => {
    const hub = createTelemetryHub({ now });
    hub.attachTimingSource(fakeTimingSource(true));
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    for (let frame = 0; frame < 30; frame += 1) {
      hub.noteFrame(frame);
      advance(16);
    }
    // 30 frames of wall clock have gone by and no span has landed: still no number.
    expect(hub.snapshot().frame.gpuMs).toBeNull();
    expect(hub.snapshot().framesRendered).toBe(30);
    hub.dispose();
  });
});

describe("per-pass spans map to the node that owns the pass", () => {
  it("attributes each span to its own node and sums a node's passes", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(
      telemetryPlan(
        planOf([
          { id: "blur:pass0", nodeId: "blur" },
          { id: "blur:pass1", nodeId: "blur" },
          { id: "solid:pass0", nodeId: "solid" },
          { id: "swap:0", kind: "swap" },
        ]),
      ),
    );
    timing.emit({ "blur:pass0": 1.5, "blur:pass1": 0.5, "solid:pass0": 4 });
    advance(TELEMETRY_TICK_MS);

    expect(hub.nodeTelemetry("blur").own.gpuMs).toBeCloseTo(2);
    expect(hub.nodeTelemetry("blur").own.passCount).toBe(2);
    expect(hub.nodeTelemetry("solid").own.gpuMs).toBeCloseTo(4);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(6);

    // A swap pass belongs to no node and must not be attributed to one.
    const swap = hub.snapshot().passes.find((row) => row.passId === "swap:0");
    expect(swap?.nodeId).toBeNull();
  });

  it("drops spans belonging to a plan that no longer exists", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "blur:pass0", nodeId: "blur" }])));
    timing.emit({ "blur:pass0": 3 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.nodeTelemetry("blur").own.gpuMs).toBeCloseTo(3);

    // Recompile: the blur pass is gone. Its old cost must not be reported against the
    // new plan, and must not resurface if a pass id is later reused.
    hub.setPlan(telemetryPlan(planOf([{ id: "solid:pass0", nodeId: "solid" }])));
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().passes.map((row) => row.passId)).toEqual(["solid:pass0"]);
    expect(hub.snapshot().frame.availability).toBe("pending");
    hub.dispose();
  });
});

describe("frame counters (TD Info CHOP analogues)", () => {
  it("counts frames per node and reports cooked-this-frame", () => {
    const hub = createTelemetryHub({ now });
    hub.attachTimingSource(fakeTimingSource(true));
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));

    hub.noteFrame(10);
    hub.noteFrame(11);
    advance(TELEMETRY_TICK_MS);

    const node = hub.nodeTelemetry("blur");
    expect(node.framesRendered).toBe(2);
    expect(node.lastRenderedFrame).toBe(11);
    expect(node.renderedThisFrame).toBe(true);

    // A node with no pass in the plan is not rendering, and says so with 0/null.
    const absent = hub.nodeTelemetry("not-in-plan");
    expect(absent.framesRendered).toBe(0);
    expect(absent.lastRenderedFrame).toBeNull();
    expect(absent.renderedThisFrame).toBe(false);
    hub.dispose();
  });
});

describe("plan facts (T41)", () => {
  it("surfaces resource count, estimated bytes and the memory budget verdict", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(
      telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }], { estimatedResourceBytes: 2048 }), {
        memoryBudgetBytes: 1024,
      }),
    );
    advance(TELEMETRY_TICK_MS);

    const snapshot = hub.snapshot();
    expect(snapshot.plan?.resourceCount).toBe(2);
    expect(snapshot.plan?.estimatedResourceBytes).toBe(2048);
    expect(snapshot.overBudget).toBe(true);
    hub.dispose();
  });

  it("carries BackendStatus.lastBuild reuse accounting", () => {
    const hub = createTelemetryHub({ now });
    hub.setBuild({ resourcesCreated: 1, resourcesReused: 3, effectsBuilt: 2, effectsReused: 5 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().build).toEqual({
      resourcesCreated: 1,
      resourcesReused: 3,
      effectsBuilt: 2,
      effectsReused: 5,
    });
    hub.dispose();
  });

  it("§T1544b: counts held ticks (coalesced, one notification per tick window) and carries a build's warmed Effects", () => {
    const hub = createTelemetryHub({ now });
    let notified = 0;
    hub.subscribe(() => {
      notified += 1;
    });
    expect(hub.snapshot().heldTicks).toBe(0);
    hub.noteHeldTick();
    hub.noteHeldTick();
    hub.noteHeldTick();
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().heldTicks).toBe(3);
    expect(notified).toBe(1);
    hub.setBuild({ resourcesCreated: 0, resourcesReused: 4, effectsBuilt: 0, effectsReused: 3, effectsWarmed: 2 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().build?.effectsWarmed).toBe(2);
    hub.dispose();
  });
});

describe("lifecycle", () => {
  it("detaching a timing source unsubscribes and stops reporting durations", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    const detach = hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    timing.emit({ p1: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(1);

    detach();
    advance(TELEMETRY_TICK_MS);
    expect(timing.listenerCount()).toBe(0);
    expect(hub.snapshot().timingAvailable).toBe(false);
    expect(hub.snapshot().frame.gpuMs).toBeNull();
    hub.dispose();
  });

  it("dispose stops the tick and drops listeners", () => {
    const hub = createTelemetryHub({ now });
    let notifications = 0;
    hub.subscribe(() => {
      notifications += 1;
    });
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    hub.dispose();
    advance(1000);
    expect(notifications).toBe(0);
  });
});

describe("noteFrame's ran set (T255, §V85)", () => {
  it("marks ONLY the nodes that actually ran; absent means the whole plan did", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(
      telemetryPlan(
        planOf([
          { id: "a#p", nodeId: "a" },
          { id: "b#p", nodeId: "b" },
        ]),
      ),
    );

    hub.noteFrame(1, new Set(["a"]));
    expect(hub.nodeTelemetry("a").renderedThisFrame).toBe(true);
    // The gated node is NOT lied about — this is the seam T254's cook gate feeds.
    expect(hub.nodeTelemetry("b").renderedThisFrame).toBe(false);

    hub.noteFrame(2);
    expect(hub.nodeTelemetry("b").renderedThisFrame).toBe(true); // absent = all ran
  });
});

describe("T304 — the hub remembers when frames happened", () => {
  it("noteFrame accumulates recent timestamps and prunes old ones", () => {
    const hub = createTelemetryHub();
    expect(hub.recentFrameTimes()).toEqual([]);
    hub.noteFrame(0);
    hub.noteFrame(1);
    const times = hub.recentFrameTimes();
    expect(times).toHaveLength(2);
    // Monotonic and recent — the verdict's window can trust them.
    expect(times[1]).toBeGreaterThanOrEqual(times[0] ?? 0);
    const now = typeof performance === "undefined" ? Date.now() : performance.now();
    for (const at of times) expect(now - at).toBeLessThan(1000);
  });
});

/**
 * T1243 — THE FRAME FIGURE IS THE FRAME'S EXTENT, NOT THE SUM OF ITS PASSES.
 *
 * On Dawn/Metal the per-pass spans nest (every pass begins near the command buffer's
 * start), so their sum read ~10× the presented frame. The backend now delivers the
 * frame's extent beside the spans; this pins the bucket arithmetic on a hand-driven
 * source, where the numbers can be chosen so that the two figures are unmistakably
 * different — a sum that happened to equal the extent would pass the old code too.
 */
describe("T1243 — the frame bucket is the submitted frame's extent", () => {
  const passes = [
    { id: "a:p0", nodeId: "a" },
    { id: "b:p0", nodeId: "b" },
    { id: "c:p0", nodeId: "c" },
  ];

  it("reports the extent as gpuMs, labelled, and keeps the per-pass sum beside it", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf(passes)));
    // Nested spans as Apple reports them: 1, 2, 3 ms from a common start = a 3 ms frame.
    timing.emit({ "a:p0": 1, "b:p0": 2, "c:p0": 3 }, { gpuMs: 3, submit: 7 });
    advance(TELEMETRY_TICK_MS);

    const frame = hub.snapshot().frame;
    expect(frame.availability).toBe("measured");
    expect(frame.basis).toBe("frame");
    expect(frame.gpuMs).toBeCloseTo(3);
    expect(frame.passSumMs).toBeCloseTo(6);
    // The per-pass column is untouched: every span is still its own duration.
    expect(hub.snapshot().passes.map((row) => row.gpuMs)).toEqual([1, 2, 3]);
    expect(hub.nodeTelemetry("c").own.gpuMs).toBeCloseTo(3);
    hub.dispose();
  });

  it("adds the halves of one segmented render (same submit) and replaces on the next", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf(passes)));
    // The direct path splits a render around a compute dispatch: two vgpu frames, one
    // submit number. Their extents add; their spans land on different passes.
    timing.emit({ "a:p0": 1 }, { gpuMs: 1.25, submit: 3 });
    timing.emit({ "b:p0": 2, "c:p0": 0.5 }, { gpuMs: 2, submit: 3 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(3.25);
    expect(hub.snapshot().frame.passSumMs).toBeCloseTo(3.5);

    // The next submit is a new frame — nothing carries over from the last one.
    timing.emit({ "a:p0": 1, "b:p0": 2, "c:p0": 0.5 }, { gpuMs: 2.5, submit: 4 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(2.5);

    // A frame the source could not tie to a submit stands alone, twice.
    timing.emit({ "a:p0": 1 }, { gpuMs: 0.75, submit: null });
    timing.emit({ "a:p0": 1 }, { gpuMs: 0.5, submit: null });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(0.5);
    hub.dispose();
  });

  it("falls back to the labelled per-pass sum when the source delivers no extent", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf(passes)));
    timing.emit({ "a:p0": 1, "b:p0": 2, "c:p0": 3 });
    advance(TELEMETRY_TICK_MS);
    const frame = hub.snapshot().frame;
    expect(frame.basis).toBe("passes");
    expect(frame.gpuMs).toBeCloseTo(6);
    expect(frame.passSumMs).toBeCloseTo(6);
    hub.dispose();
  });

  it("drops the extent with the plan it was measured under", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(telemetryPlan(planOf(passes)));
    timing.emit({ "a:p0": 1, "b:p0": 2, "c:p0": 3 }, { gpuMs: 3, submit: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frame.gpuMs).toBeCloseTo(3);

    hub.setPlan(telemetryPlan(planOf([{ id: "d:p0", nodeId: "d" }])));
    advance(TELEMETRY_TICK_MS);
    // No span and no extent for the new plan yet: pending, not the old frame's number.
    expect(hub.snapshot().frame.availability).toBe("pending");
    expect(hub.snapshot().frame.gpuMs).toBeNull();
    hub.dispose();
  });
});

describe("T1254 — the per-frame compile's reason reaches the snapshot", () => {
  it("carries the compiler's sentence, null by default, and a repeat notifies nobody", () => {
    const hub = createTelemetryHub({ now });
    let notified = 0;
    hub.subscribe(() => {
      notified += 1;
    });
    expect(hub.snapshot().frameCompileReason).toBeNull();

    hub.setFrameCompileReason('Node "cache1" (cache) animates "frames"');
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frameCompileReason).toBe('Node "cache1" (cache) animates "frames"');
    const after = notified;

    // The hook publishes on every prepared compiler — one per revision during a knob
    // drag — and the same sentence again must not wake the pane (§V16).
    hub.setFrameCompileReason('Node "cache1" (cache) animates "frames"');
    advance(TELEMETRY_TICK_MS * 2);
    expect(notified).toBe(after);

    hub.setFrameCompileReason(null);
    advance(TELEMETRY_TICK_MS);
    expect(hub.snapshot().frameCompileReason).toBeNull();
    expect(notified).toBe(after + 1);
  });
});

describe("§T1392b — the hub feeds the perf timeline", () => {
  it("records every noted frame and a compile mark, readable through the source", () => {
    const hub = createTelemetryHub({ now });
    hub.setPlan(telemetryPlan(planOf([{ id: "p1", nodeId: "blur" }])));
    for (let frame = 0; frame < 3; frame += 1) {
      hub.noteFrame(frame);
      advance(16);
    }
    const window = hub.timeline?.(60_000);
    expect(window?.frameAt).toHaveLength(3);
    expect(window?.marks.map((mark) => mark.kind)).toEqual(["compile"]);
    hub.dispose();
  });
});

/*
 * T1604b: a run of a node's draws is one device render pass, so it has ONE GPU span. The
 * span's name says how many passes share it (`backdrop+2`). What must hold:
 *
 *  - the node's total is still a measurement (a run is one node's draws, so the span is its);
 *  - no pass is given a share of it — the others say they share, with no number;
 *  - a pass's OWN span from a moment ago (one pass per draw, while the panel was open) is
 *    not added on top of the run's, which would bill the node twice.
 */
describe("T1604b — a run's span is one measurement", () => {
  const scenePlan = (): TelemetryPlan =>
    telemetryPlan(
      planOf([
        { id: "backdrop", nodeId: "render", kind: "draw" },
        { id: "lit:0", nodeId: "render", kind: "draw" },
        { id: "lit:1", nodeId: "render", kind: "draw" },
        { id: "grade", nodeId: "grade", kind: "effect" },
      ]),
    );
  const rowsOf = (hub: ReturnType<typeof createTelemetryHub>) =>
    hub.snapshot().passes.map((row) => [row.passId, row.gpuMs, row.run === undefined ? null : `${row.run.head}:${String(row.run.passes)}`]);

  it("is billed to the run's head and to its node, and the other passes say they share it", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(scenePlan());
    timing.emit({ "backdrop+2": 6, grade: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(rowsOf(hub)).toEqual([
      ["backdrop", 6, "backdrop:3"],
      ["lit:0", null, "backdrop:3"],
      ["lit:1", null, "backdrop:3"],
      ["grade", 1, null],
    ]);
    // Exact for the node: every draw of the run is its own.
    expect(hub.nodeTelemetry("render" as NodeId).own.gpuMs).toBe(6);
    expect(hub.nodeTelemetry("grade" as NodeId).own.gpuMs).toBe(1);
    hub.dispose();
  });

  it("follows the device both ways: own spans replace the shared one, and a shared one drops the own spans it covers", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(scenePlan());

    // One pass per draw (someone is looking): every pass has its own figure.
    timing.emit({ backdrop: 1, "lit:0": 2, "lit:1": 3, grade: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(rowsOf(hub)).toEqual([["backdrop", 1, null], ["lit:0", 2, null], ["lit:1", 3, null], ["grade", 1, null]]);
    expect(hub.nodeTelemetry("render" as NodeId).own.gpuMs).toBe(6);

    // The panel closes: one pass for the run. 5 ms, not 5 + 2 + 3 with the old figures still standing.
    timing.emit({ "backdrop+2": 5, grade: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(hub.nodeTelemetry("render" as NodeId).own.gpuMs).toBe(5);
    expect(hub.snapshot().frame.passSumMs).toBe(6);
    expect(rowsOf(hub)).toEqual([["backdrop", 5, "backdrop:3"], ["lit:0", null, "backdrop:3"], ["lit:1", null, "backdrop:3"], ["grade", 1, null]]);

    // And open again.
    timing.emit({ backdrop: 1, "lit:0": 2, "lit:1": 2, grade: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(rowsOf(hub)).toEqual([["backdrop", 1, null], ["lit:0", 2, null], ["lit:1", 2, null], ["grade", 1, null]]);
    hub.dispose();
  });

  it("sums a looped run's iterations onto its head like any looped pass", () => {
    const hub = createTelemetryHub({ now });
    const timing = fakeTimingSource(true);
    hub.attachTimingSource(timing);
    hub.setPlan(scenePlan());
    timing.emit({ "backdrop+2": 2, "backdrop+2~1": 3, grade: 1 });
    advance(TELEMETRY_TICK_MS);
    expect(rowsOf(hub)[0]).toEqual(["backdrop", 5, "backdrop:3"]);
    hub.dispose();
  });
});

describe("T1604b — whoever looks at per-pass figures asks for them", () => {
  it("switches the backend to one pass per draw while any demand is held, and back when the last is released", () => {
    const hub = createTelemetryHub({ now });
    const applied: boolean[] = [];
    hub.attachPassDetailSwitch((exact) => applied.push(exact));
    // Nobody is looking when the backend arrives.
    expect(applied).toEqual([false]);

    const panel = hub.demandPassDetail?.();
    const inspector = hub.demandPassDetail?.();
    expect(applied).toEqual([false, true]);
    panel?.();
    // One reader left: still exact.
    expect(applied).toEqual([false, true]);
    // Releasing twice is releasing once.
    panel?.();
    expect(applied).toEqual([false, true]);
    inspector?.();
    expect(applied).toEqual([false, true, false]);
    hub.dispose();
  });

  it("tells a backend that arrives while someone is already looking", () => {
    const hub = createTelemetryHub({ now });
    const release = hub.demandPassDetail?.();
    const applied: boolean[] = [];
    const detach = hub.attachPassDetailSwitch((exact) => applied.push(exact));
    expect(applied).toEqual([true]);
    // Detached, the old backend hears nothing more.
    detach();
    release?.();
    expect(applied).toEqual([true]);
    hub.dispose();
  });
});

describe("T1882b gap 8 — a hitch is measurable from outside the frame", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports the longest wait between two frames since it was last asked, then starts again", () => {
    // Frames at 30 fps, with one of 120 ms where a scene switch installed its plan: that one
    // frame is what an operator sees as a stutter, and an average over a second hides it.
    const times = [1000, 1033, 1066, 1186, 1219, 1252, 1285];
    let index = 0;
    vi.spyOn(performance, "now").mockImplementation(() => times[Math.min(index, times.length - 1)] as number);
    const hub = createTelemetryHub({ now: () => 0 });
    // Nothing rendered yet: no gap to report, and that is not a gap of zero.
    expect(hub.takeLongestFrameGap()).toBeNull();
    for (index = 0; index < 5; index += 1) hub.noteFrame(index);
    expect(hub.takeLongestFrameGap()).toBe(120);
    // Asked again with only even frames since: the hitch belongs to the reading before.
    for (index = 5; index < 7; index += 1) hub.noteFrame(index);
    expect(hub.takeLongestFrameGap()).toBe(33);
    expect(hub.takeLongestFrameGap()).toBeNull();
  });
});
