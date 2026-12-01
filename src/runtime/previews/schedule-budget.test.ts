import { describe, expect, it } from "vitest";

import type { FrameEvaluationInput } from "../../domain/types/frame.ts";
import { createPreviewScheduler } from "./schedule.ts";
import type { ScheduleInput } from "./schedule.ts";
import { createPreviewSystem } from "./system.ts";
import { previewPassId } from "./program.ts";
import { DEFAULT_PREVIEW_VIEW, previewKey } from "./types.ts";
import type { PreviewFrameCommand, PreviewProgram, PreviewRequest, PreviewSchedule } from "./types.ts";

/**
 * T1919b — WHAT A FRAME THAT RUNS BEHIND PAYS FOR, AND WHAT PERFORM HOLDS.
 *
 * The preview tick ran on its own clock and knew nothing of the frame: on the owner's fur
 * network the frame took 55 ms and the tiles still redrew three synthesized pictures
 * twenty times a second. So while the frame clock says running-behind, synthesized tiles
 * take turns, one an interval. A healthy frame must be untouched by this (every tile at
 * its own rate), and a texture tile must never be rationed (it is one blit).
 */

const SURFACE = { x: 0, y: 0, width: 800, height: 600 };
const FPS = 15;
const INTERVAL = 1 / FPS;

const frame = (timeSeconds: number): FrameEvaluationInput => ({ timeSeconds, deltaSeconds: 1 / 60, frameIndex: 0, mode: "realtime", randomSeed: 1 });
const input = (timeSeconds: number, overrides: Partial<ScheduleInput> = {}): ScheduleInput => ({
  frame: frame(timeSeconds),
  surface: SURFACE,
  devicePixelRatio: 2,
  previewFps: FPS,
  previewLongEdge: 192,
  ...overrides,
});

function request(id: string, overrides: Partial<PreviewRequest> = {}): PreviewRequest {
  return {
    ref: { nodeId: id, portId: "out" },
    source: { resourceId: `target/${id}`, size: [1280, 720], format: "rgba16float", space: "linear" },
    rect: { x: 10, y: 10, width: 192, height: 108 },
    area: { width: 192, height: 108 },
    visible: true,
    pinned: false,
    collapsed: false,
    occluded: false,
    view: DEFAULT_PREVIEW_VIEW,
    ...overrides,
  };
}
/** A synthesized preview: the scheduler reads that the descriptor is there, not what is in it. */
const synthesized = (id: string): PreviewRequest => request(id, { synthesis: { passes: [], depth: false } });

const due = (schedule: PreviewSchedule): string[] =>
  schedule.active.filter((entry) => entry.due).map((entry) => entry.ref.nodeId).sort();

/** Two tiles of a texture and three synthesized ones: the fur network's kinds, in small. */
const REQUESTS = [request("tex_a"), request("tex_b"), synthesized("hairs"), synthesized("strands"), synthesized("coat")];

describe("T1919b: synthesized previews take turns while the frame runs behind", () => {
  it("a healthy frame refreshes every tile at the preview rate, synthesized ones too", () => {
    const scheduler = createPreviewScheduler({ capacity: 16 });
    expect(due(scheduler.select(REQUESTS, input(0)))).toEqual(["coat", "hairs", "strands", "tex_a", "tex_b"]);
    /* Between two intervals nothing is due; at each interval everything is. */
    expect(due(scheduler.select(REQUESTS, input(INTERVAL / 2)))).toEqual([]);
    for (const step of [1, 2, 3, 4]) {
      expect(due(scheduler.select(REQUESTS, input(step * INTERVAL))), `interval ${String(step)}`).toEqual(["coat", "hairs", "strands", "tex_a", "tex_b"]);
    }
  });

  it("behind: one synthesized tile an interval, the one that waited longest; texture tiles at their own rate", () => {
    const scheduler = createPreviewScheduler({ capacity: 16 });
    const behind = (time: number) => due(scheduler.select(REQUESTS, input(time, { runningBehind: true })));
    /* A tile that has never drawn does not wait for a turn: an empty tile is not a slow one. */
    expect(behind(0)).toEqual(["coat", "hairs", "strands", "tex_a", "tex_b"]);
    /* Then the three take turns, in an order a person could predict (all waited equally: by key). */
    expect(behind(1 * INTERVAL)).toEqual(["coat", "tex_a", "tex_b"]);
    expect(behind(2 * INTERVAL)).toEqual(["hairs", "tex_a", "tex_b"]);
    expect(behind(3 * INTERVAL)).toEqual(["strands", "tex_a", "tex_b"]);
    expect(behind(4 * INTERVAL)).toEqual(["coat", "tex_a", "tex_b"]);
    /* Display frames between two intervals do not hand out more turns. */
    expect(behind(4 * INTERVAL + 1 / 60)).toEqual([]);
    expect(behind(4 * INTERVAL + 2 / 60)).toEqual([]);
  });

  it("over a second behind, three synthesized tiles cost fifteen refreshes, not forty-five", () => {
    const count = (runningBehind: boolean): number => {
      const scheduler = createPreviewScheduler({ capacity: 16 });
      scheduler.select(REQUESTS, input(0, { runningBehind }));
      let refreshes = 0;
      /* A display at 60 a second, for one second after the first paint. */
      for (let tick = 1; tick <= 60; tick += 1) {
        const schedule = scheduler.select(REQUESTS, input(tick / 60, { runningBehind }));
        refreshes += schedule.active.filter((entry) => entry.due && entry.request.synthesis !== undefined).length;
      }
      return refreshes;
    };
    expect(count(false)).toBe(45);
    expect(count(true)).toBe(15);
  });

  it("the frame recovers: every synthesized tile that is due refreshes at once", () => {
    const scheduler = createPreviewScheduler({ capacity: 16 });
    scheduler.select(REQUESTS, input(0, { runningBehind: true }));
    scheduler.select(REQUESTS, input(INTERVAL, { runningBehind: true }));
    expect(due(scheduler.select(REQUESTS, input(2 * INTERVAL)))).toEqual(["coat", "hairs", "strands", "tex_a", "tex_b"]);
  });
});

describe("T1919b: Perform holds every tile", () => {
  it("nothing is due while held, and everything is on the first tick after", () => {
    const scheduler = createPreviewScheduler({ capacity: 16 });
    scheduler.select(REQUESTS, input(0));
    for (const step of [1, 2, 3]) expect(due(scheduler.select(REQUESTS, input(step * INTERVAL, { hold: true })))).toEqual([]);
    expect(due(scheduler.select(REQUESTS, input(3 * INTERVAL + 1 / 60)))).toEqual(["coat", "hairs", "strands", "tex_a", "tex_b"]);
  });

  it("a held tile is still placed (a pan moves it with its node) and draws nothing; a reinstalled program paints once", () => {
    const programs: PreviewProgram[] = [];
    const commands: PreviewFrameCommand[] = [];
    const system = createPreviewSystem({
      host: { setPreviewProgram: (program) => void programs.push(program), presentPreviews: (command) => void commands.push(command) },
      capacity: 8,
    });
    const tick = (requests: ReadonlyArray<PreviewRequest>, time: number, hold: boolean) =>
      system.update({ requests, frame: frame(time), surface: SURFACE, devicePixelRatio: 2, previewFps: FPS, previewLongEdge: 192, ...(hold ? { hold: true } : {}) });
    const a = request("a");
    tick([a], 0, false);
    expect(commands[0]?.refresh).toEqual([previewPassId(previewKey(a.ref))]);

    /* Held, and panned: the tile is composited at its new place, and no pass is encoded for it. */
    const panned = { ...a, rect: { ...a.rect, x: a.rect.x + 40 } };
    for (const step of [1, 2, 3]) tick([panned], step * INTERVAL, true);
    for (const command of commands.slice(1)) {
      expect(command.refresh).toEqual([]);
      expect(command.composite.map((tile) => tile.dest.x)).toEqual([50]);
    }
    expect(programs).toHaveLength(1);

    /* A node added while held: the program is reinstalled, its tiles are new and empty, so they paint once. */
    const b = request("b");
    tick([panned, b], 4 * INTERVAL, true);
    expect(programs).toHaveLength(2);
    expect([...(commands.at(-1)?.refresh ?? [])].sort()).toEqual([previewPassId(previewKey(a.ref)), previewPassId(previewKey(b.ref))].sort());
    tick([panned, b], 5 * INTERVAL, true);
    expect(commands.at(-1)?.refresh).toEqual([]);
  });
});
