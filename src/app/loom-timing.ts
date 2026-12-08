import { sharedForBus } from "@domain/commands/command-holder.ts";
import type { RuntimeTimingSnapshot, TimingSpreadSnapshot } from "@domain/commands/state-queries.ts";
import { projectFps } from "@domain/types/graph.ts";
import { CHANNEL_TIMING_ARRIVALS } from "@devices/hmr-studio.ts";
import { framePacing } from "@runtime/telemetry/pacing.ts";
import type { TimelineWindow } from "@runtime/telemetry/timeline.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { bodyMeshSessionsFor } from "./body-mesh-sessions.ts";
import type { WhipState, WhipTiming } from "./whip-publisher.ts";

/**
 * T2032b — WHERE THE PICTURE LOSES TIME, IN ONE READ. The owner, with a show stuttering
 * (camera → HMR Studio → Loom → WHIP → MediaMTX → projector): *"make sure to instrument
 * stuff so we know where we may lose stuff. different hmr stack parts, loom and the
 * inbetweens"*.
 *
 * Each link measures itself where it happens, always on and for a few array writes:
 * the body stream on arrival (`devices/stream-timing.ts`), the render loop in the
 * telemetry hub's timeline (`runtime/telemetry/pacing.ts`), a WHIP session in its
 * once-a-second statistics (`whip-publisher.ts`). This module reads the three into one
 * object, on demand, for the two places that show it: the `runtime.metrics` query
 * (`get_runtime_metrics`) and the desktop app's `LOOM_TIMING` line (`use-desktop-timing.ts`).
 * Nothing here runs per frame.
 */

/** The window a report covers, and the period of the desktop app's line. */
export const TIMING_WINDOW_MS = 5000;

/** One open WHIP session, as its pump reports it. */
export interface WhipTimingReport {
  readonly nodeId: string;
  readonly state: WhipState;
  readonly timing: WhipTiming | null;
  readonly kbps: number | null;
}

/** What the pumps that own a link write here for the report to read (`sharedForBus`: one per app). */
export interface LoomTimingHolder {
  /** The open WHIP sessions (`use-whip-outputs.ts`). */
  whip?: () => readonly WhipTimingReport[];
}

export function loomTimingFor(bus: object): LoomTimingHolder {
  return sharedForBus<LoomTimingHolder>(bus, "loom.timing", () => ({}));
}

/** What a report is read from: the app's runtime, or a test's stand-in for it. */
export interface LoomTimingHost {
  readonly bus: object;
  readonly telemetry: { timeline?(spanMs: number): TimelineWindow };
  readonly fps: () => number;
  /** A node's name, for a reader. */
  readonly label: (nodeId: string) => string;
}

export function timingHostOf(runtime: AppRuntime): LoomTimingHost {
  return {
    bus: runtime.bus,
    telemetry: runtime.telemetry,
    fps: () => projectFps(runtime.settings),
    label: (nodeId) => {
      const nodes = runtime.flattened.current().graph.nodes as Readonly<Record<string, { readonly label?: string } | undefined>>;
      return nodes[nodeId]?.label ?? nodeId;
    },
  };
}

const NO_FRAMES: TimelineWindow = { start: 0, end: 0, frameAt: [], intervalMs: [], cpuMs: [], gpu: [], marks: [] };

const jitter = (spread: TimingSpreadSnapshot | null): number | null => (spread === null ? null : spread.p95 - spread.p50);

export function readLoomTiming(host: LoomTimingHost, windowMs = TIMING_WINDOW_MS): RuntimeTimingSnapshot {
  const pacing = framePacing(host.telemetry.timeline?.(windowMs) ?? NO_FRAMES, host.fps());
  const bodies = bodyMeshSessionsFor(host.bus);
  return {
    windowSeconds: windowMs / 1000,
    render: {
      fps: pacing.frames / (windowMs / 1000),
      targetMs: pacing.targetMs,
      intervalMs: pacing.intervalMs,
      jitterMs: jitter(pacing.intervalMs),
      overBudget: pacing.overBudget,
      refreshMs: pacing.refreshMs,
      refreshes: pacing.refreshes,
      cpuMs: pacing.cpuMs,
      gpuMs: pacing.gpuMs,
      gpuTimingLost: pacing.gpuTimingLost,
      topPasses: pacing.topPasses,
    },
    bodies: (bodies.streams?.list() ?? []).map((stream) => {
      // The arrivals the window holds, by the stream's own median interval.
      const period = stream.timing(CHANNEL_TIMING_ARRIVALS).arrivalMs?.p50;
      const read = stream.timing(period === undefined || period <= 0 ? undefined : Math.max(1, Math.round(windowMs / period)));
      const wall = read.senderClock === "wall";
      return {
        url: stream.url,
        connected: stream.state() === "open",
        frames: read.frames,
        empties: read.empties,
        skipped: read.skipped,
        skippedPerSec: read.skippedPerSec,
        repeated: read.repeated,
        restarts: read.restarts,
        arrivalMs: read.arrivalMs,
        arrivalJitterMs: jitter(read.arrivalMs),
        pullMs: read.pullMs,
        decodeMs: read.decodeMs,
        senderClock: read.senderClock,
        transitMs: read.transitMs,
        transportMs: read.transportMs,
        queueMs: read.queueMs,
        cameraMs: read.cameraMs,
        senderMs: read.senderMs,
        computeMs: read.computeMs,
        nodes: [...bodies.clients]
          .filter(([, client]) => client.stream === stream)
          .map(([nodeId, client]) => {
            const channels = client.session.channels();
            const counts = client.session.playoutCounts();
            return {
              nodeId,
              label: host.label(nodeId),
              tracked: channels.tracked === 1,
              playout: channels.playout,
              delayMs: channels.delayMs,
              playedMs: channels.playedMs,
              bodyAgeMs: wall ? channels.bodyAgeMs : null,
              heldFrames: channels.heldFrames,
              extrapolatedFrames: counts.extrapolated,
              stalledFrames: counts.stalled,
              jumpedFrames: counts.jumped,
              heldPerSec: channels.heldPerSec,
            };
          }),
      };
    }),
    whip: (loomTimingFor(host.bus).whip?.() ?? []).map(({ nodeId, state, timing, kbps }) => ({
      nodeId,
      label: host.label(nodeId),
      state,
      drawnFps: timing?.drawnFps ?? null,
      requestedFps: timing?.requestedFps ?? null,
      sourceFps: timing?.sourceFps ?? null,
      encodedFps: timing?.encodedFps ?? null,
      sentFps: timing?.sentFps ?? null,
      droppedFps: timing?.droppedFps ?? null,
      encodeMs: timing?.encodeMs ?? null,
      limitation: timing?.limitation ?? null,
      rttMs: timing?.rttMs ?? null,
      kbps,
      keyFrames: timing?.keyFrames ?? null,
    })),
  };
}

/** One decimal: a tenth of a millisecond is finer than anything here is measured. */
const tenth = (value: number): number => Math.round(value * 10) / 10;
const tenthOrNull = (value: number | null): number | null => (value === null ? null : tenth(value));
/** Two decimals: 59.94 Hz is not 60, and the difference is what a frame's length beats against. */
const hundredth = (value: number): number => Math.round(value * 100) / 100;
/** A spread as the line writes it: `[median, 95th percentile, largest]`. */
const triple = (spread: TimingSpreadSnapshot | null): [number, number, number] | null =>
  spread === null ? null : [tenth(spread.p50), tenth(spread.p95), tenth(spread.max)];

/** The `v` of the desktop app's timing line: see {@link createTimingLine}. */
export const TIMING_LINE_VERSION = 2;

/**
 * T2032b — THE DESKTOP APP'S TIMING LINE, as the JSON it prints after `LOOM_TIMING `
 * (`src/desktop/timing-line.cjs` adds the prefix): one line every {@link TIMING_WINDOW_MS},
 * compact, its keys ALWAYS in the order written here, so a manager's log of it can be read
 * down a column and parsed without a schema. `docs` of every key: `src/desktop/README.md`.
 *
 * `v` IS THE FORMAT'S VERSION and goes up by one whenever a key is added, removed, moved or
 * changes what it means; a reader checks it before reading a column. 2 (B333, T2060b,
 * T2061b): `render` gained `hz` and `ref`, a body's node `ext`, `stall` and `jump`, a WHIP
 * session `drawn`; `req` became one request per frame drawn instead of a clock of its own.
 *
 * The returned function is one log's writer: it remembers the counters of its last line, so
 * `skip`, `rep`, `empty`, `restart`, `held`, `ext`, `stall` and `jump` are what happened
 * SINCE that line (since the stream opened, on a stream's first line).
 */
export function createTimingLine(): (timing: RuntimeTimingSnapshot, wallMs: number) => string {
  let lastWallMs: number | undefined;
  const seen = new Map<string, number>();
  /** How far a counter moved since the last line; a counter that went down belongs to a new stream. */
  const since = (key: string, value: number): number => {
    const before = seen.get(key) ?? 0;
    seen.set(key, value);
    return value >= before ? value - before : value;
  };
  return (timing, wallMs) => {
    const seconds = lastWallMs === undefined ? timing.windowSeconds : (wallMs - lastWallMs) / 1000;
    lastWallMs = wallMs;
    const { render } = timing;
    return JSON.stringify({
      v: TIMING_LINE_VERSION,
      t: Math.round(wallMs),
      s: tenth(seconds),
      render: {
        fps: tenth(render.fps),
        target: tenth(1000 / render.targetMs),
        int: triple(render.intervalMs),
        over: render.overBudget,
        hz: render.refreshMs === null || render.refreshMs <= 0 ? null : hundredth(1000 / render.refreshMs),
        ref: render.refreshes,
        cpu: triple(render.cpuMs),
        gpu: triple(render.gpuMs),
        gpuLost: render.gpuTimingLost,
        top: render.topPasses.map(({ passId, ms }) => [passId, tenth(ms)]),
      },
      body: timing.bodies.map((body) => ({
        url: body.url,
        open: body.connected ? 1 : 0,
        fps: tenth(since(`${body.url}|frames`, body.frames) / seconds),
        int: triple(body.arrivalMs),
        pull: triple(body.pullMs),
        dec: triple(body.decodeMs),
        skip: since(`${body.url}|skipped`, body.skipped),
        rep: since(`${body.url}|repeated`, body.repeated),
        empty: since(`${body.url}|empties`, body.empties),
        restart: since(`${body.url}|restarts`, body.restarts),
        clock: body.senderClock,
        age: triple(body.transitMs),
        transport: triple(body.transportMs),
        queue: triple(body.queueMs),
        camera: triple(body.cameraMs),
        hmr: triple(body.senderMs),
        compute: triple(body.computeMs),
        nodes: body.nodes.map((node) => ({
          n: node.label,
          trk: node.tracked ? 1 : 0,
          mode: node.playout,
          held: since(`${body.url}|${node.nodeId}|held`, node.heldFrames),
          ext: since(`${body.url}|${node.nodeId}|ext`, node.extrapolatedFrames),
          stall: since(`${body.url}|${node.nodeId}|stall`, node.stalledFrames),
          jump: since(`${body.url}|${node.nodeId}|jump`, node.jumpedFrames),
          delay: tenth(node.delayMs),
          play: tenth(node.playedMs),
          age: tenthOrNull(node.bodyAgeMs),
        })),
      })),
      whip: timing.whip.map((out) => ({
        n: out.label,
        state: out.state,
        drawn: tenthOrNull(out.drawnFps),
        req: tenthOrNull(out.requestedFps),
        src: tenthOrNull(out.sourceFps),
        enc: tenthOrNull(out.encodedFps),
        sent: tenthOrNull(out.sentFps),
        drop: tenthOrNull(out.droppedFps),
        encMs: tenthOrNull(out.encodeMs),
        lim: out.limitation,
        rtt: tenthOrNull(out.rttMs),
        kbps: out.kbps,
        key: out.keyFrames,
      })),
    });
  };
}
