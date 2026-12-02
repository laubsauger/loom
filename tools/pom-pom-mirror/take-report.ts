import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { TAKE_CLOSED, TAKE_EMPTY, TAKE_FRAME, TAKE_OPEN, createTakePlayer, readTake, type BodyTake, type TakeTiming } from "../../src/devices/body-take.ts";
import { DEFAULT_PLAYOUT, GAP_PERIODS, PLAYOUT_EXTRAPOLATE, PLAYOUT_HOLD, type PlayoutSample } from "../../src/devices/body-playout.ts";
import { hmrJointNames } from "../../src/devices/hmr-studio-protocol.ts";
import { RETURN_GAP_PERIODS, RETURN_REACH_M, createHmrBodySession, returnReach, type BodySelection } from "../../src/devices/hmr-studio.ts";
import { BODY_HEADER, BODY_HEADER_BYTES } from "../../src/points/body-stream.ts";

/**
 * What happened in a recorded take (`.loomtake`, `src/devices/body-take.ts`), second by second.
 *
 * Two replays, both through Loom's own code:
 *
 *  - ARRIVALS: every event is fed to a body session (`createHmrBodySession`, the session the
 *    socket feeds live and a take feeds in playback) at its recorded arrival time, Person Index 0
 *    as `body_live` asks. Which person is shown, when `generation` rises, which frames hold a
 *    stale pose: the session's answers. The CAUSE printed beside a rise is this report's reading
 *    of the rule that fired (T1942b dropout bound, T1949b following), from the facts around it;
 *    the session does not say which rule it applied.
 *  - RENDERED FRAMES: the take played at `--fps` through `createTakePlayer`, as `pnpm render`
 *    and Body Mesh In's Source: Take play it: per frame the playout's mode (between two samples,
 *    extrapolating, holding) and the root it shows.
 *
 * Body motion is measured on the samples the session took (the shown person), against what the
 * previous two samples' velocity predicts: a residual above the bounds below is flagged.
 */

const USAGE = `node --import ./src/tooling/alias-hooks.ts tools/pom-pom-mirror/take-report.ts <file.loomtake> [options]

  --csv FILE        one row per arrived frame, for plotting
  --fps N           rendered frames a second for the playout replay (default 30, the show's rate)
  --top N           suspicious moments in the VERDICT (default 10)
  --root-dv V       flag a root (hips) velocity change in one sample above V m/s (default 0.5)
  --teleport M      flag a vertex more than M metres from where its velocity put it (default 0.10)
  --floor-jump M    flag the lowest vertex more than M metres from where its velocity put it (default 0.03)`;

function fail(message: string): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help")) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const file = args[0]!.startsWith("--") ? fail("The first argument is the take to read.") : resolve(args[0]!);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const number = (name: string, fallback: number): number => {
  const text = flag(name);
  if (text === undefined) return fallback;
  const value = Number(text);
  return value > 0 ? value : fail(`--${name} takes a number above 0, not ${text}.`);
};
const csvPath = flag("csv");
const FPS = number("fps", 30);
const TOP = number("top", 10);
const ROOT_DV = number("root-dv", 0.5);
const TELEPORT = number("teleport", 0.1);
const FLOOR_JUMP = number("floor-jump", 0.03);
const SELECTION: BodySelection = { by: "index", index: 0 };

// readFileSync's Buffer slices as a view; the reader copies with `slice`, so hand it a plain Uint8Array.
const raw = readFileSync(file);
const take: BodyTake = readTake(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
const { header } = take;
const J = header.joints;
const V = header.vertices;
const COUNT = (J + V) * 3;
const jointNames = hmrJointNames(header.family, J) ?? Array.from({ length: J }, (_, index) => `joint ${index}`);

// ---------------------------------------------------------------------------------------------
// Small helpers

const quantile = (sorted: ArrayLike<number>, p: number): number =>
  sorted.length === 0 ? Number.NaN : (sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] as number);
const sortedOf = (values: readonly number[]): number[] => values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
const max = (values: readonly (number | undefined)[]): number => {
  let most = Number.NaN;
  for (const value of values) if (value !== undefined && Number.isFinite(value) && !(value <= most)) most = value;
  return most;
};
const median = (values: readonly number[]): number => quantile(sortedOf(values), 0.5);
const fmt = (value: number | undefined, digits = 1): string => (value === undefined || !Number.isFinite(value) ? "-" : value.toFixed(digits));
const cm = (metres: number | undefined): string => fmt(metres === undefined ? undefined : metres * 100, 1);
const pad = (text: string, width: number): string => (text.length >= width ? text : " ".repeat(width - text.length) + text);
const padEnd = (text: string, width: number): string => (text.length >= width ? text : text + " ".repeat(width - text.length));
const dist3 = (a: readonly number[], b: readonly number[]): number => Math.hypot((a[0] as number) - (b[0] as number), (a[1] as number) - (b[1] as number), (a[2] as number) - (b[2] as number));

/** The farthest any joint or vertex of `a` lies from `b`: the session's reach rule (T1942b, T1949b). */
function reach(a: Float32Array, b: Float32Array): number {
  let most = 0;
  for (let at = 0; at < COUNT; at += 3) {
    const dx = (a[at] as number) - (b[at] as number);
    const dy = (a[at + 1] as number) - (b[at + 1] as number);
    const dz = (a[at + 2] as number) - (b[at + 2] as number);
    most = Math.max(most, dx * dx + dy * dy + dz * dz);
  }
  return Math.sqrt(most);
}

interface SampleHeader {
  readonly seq: number;
  readonly motion: number;
  readonly generation: number;
  readonly anchor: [number, number, number];
}
function sampleHeader(bytes: Uint8Array): SampleHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, BODY_HEADER_BYTES);
  const word = (index: number): number => view.getUint32(index * 4, true);
  const float = (index: number): number => view.getFloat32(index * 4, true);
  return {
    seq: word(BODY_HEADER.seq),
    motion: word(BODY_HEADER.motion),
    generation: word(BODY_HEADER.generation),
    anchor: [float(BODY_HEADER.anchor), float(BODY_HEADER.anchor + 1), float(BODY_HEADER.anchor + 2)],
  };
}

// ---------------------------------------------------------------------------------------------
// The source's period: HMR's clock over its frame numbers, else the arrivals.

const frameEvents = take.events.map((event, index) => ({ event, index })).filter(({ event }) => event.kind === TAKE_FRAME);
const periodMs = ((): { readonly ms: number; readonly basis: string } => {
  const steps: number[] = [];
  for (let k = 1; k < frameEvents.length; k += 1) {
    const a = frameEvents[k - 1]!.event;
    const b = frameEvents[k]!.event;
    if (a.frameId === undefined || b.frameId === undefined || a.sourceTs === undefined || b.sourceTs === undefined) continue;
    const step = b.frameId - a.frameId;
    const dt = (b.sourceTs - a.sourceTs) * 1000;
    if (step >= 1 && step <= GAP_PERIODS && dt > 0) steps.push(dt / step);
  }
  if (steps.length >= 10) return { ms: median(steps), basis: "HMR's clock over its frame numbers" };
  const gaps = frameEvents.slice(1).map(({ event }, k) => event.at - frameEvents[k]!.event.at);
  return { ms: median(gaps), basis: "median arrival interval (no frame numbers)" };
})();

// ---------------------------------------------------------------------------------------------
// Replay 1: arrivals through the body session.

interface Row {
  readonly event: number;
  readonly t: number;
  gapMs?: number;
  frameId?: number;
  fidStep?: number;
  sourceTs?: number;
  intervalJitterMs?: number;
  transitMs?: number;
  run: number;
  relDelayMs?: number;
  persons: number;
  trackIds: string;
  personsNote?: string;
  accepted: boolean;
  tracked: boolean;
  shownTrack: number;
  generation?: number;
  genRise: boolean;
  cause?: string;
  note?: string;
  reachM?: number;
  root?: [number, number, number];
  rootStepM?: number;
  rootSpeed?: number;
  rootDv?: number;
  vtxStepMax?: number;
  vtxResidMax?: number;
  vtxResidP99?: number;
  worstJoint?: string;
  jointResidMax?: number;
  floorY?: number;
  floorResid?: number;
  flags: string[];
}

interface Kept {
  readonly row: Row;
  readonly posed: Float32Array;
  readonly frameId: number | undefined;
  readonly at: number;
  readonly trackId: number;
  readonly generation: number;
}

let clock = 0;
const session = createHmrBodySession({ now: () => clock, selection: SELECTION, playout: DEFAULT_PLAYOUT });
session.ready(take.ready);

const rows: Row[] = [];
const streamEvents: Array<{ readonly t: number; readonly kind: string }> = [];
let previousFrame: { readonly at: number; readonly frameId?: number; readonly sourceTs?: number } | undefined;
let kept: Kept[] = [];
let missed = 0;
let stalls = 0;
let run = 0;

/** Seconds of capture between two samples: their frame numbers at the source's period, else their arrivals. */
const captureDt = (a: Kept, b: { readonly frameId: number | undefined; readonly at: number }): number =>
  a.frameId !== undefined && b.frameId !== undefined && b.frameId > a.frameId ? ((b.frameId - a.frameId) * periodMs.ms) / 1000 : (b.at - a.at) / 1000;

for (const [index, event] of take.events.entries()) {
  clock = event.at;
  if (event.kind !== TAKE_FRAME) {
    const kind = event.kind === TAKE_EMPTY ? "depth-empty" : event.kind === TAKE_OPEN ? "socket open" : event.kind === TAKE_CLOSED ? "socket closed" : `kind ${event.kind}`;
    streamEvents.push({ t: event.at / 1000, kind });
    if (event.kind === TAKE_EMPTY) session.empty();
    else if (event.kind === TAKE_OPEN) session.connected(true);
    else if (event.kind === TAKE_CLOSED) session.connected(false);
    if (event.kind === TAKE_EMPTY || event.kind === TAKE_CLOSED) stalls += 1;
    continue;
  }
  const people = take.persons(index);
  const row: Row = {
    event: index,
    t: event.at / 1000,
    run,
    persons: people.length,
    trackIds: people.map((person) => person.trackId ?? "?").join(";"),
    accepted: false,
    tracked: false,
    shownTrack: -1,
    genRise: false,
    flags: [],
  };
  if (event.frameId !== undefined) row.frameId = event.frameId;
  if (event.sourceTs !== undefined) row.sourceTs = event.sourceTs;
  if (previousFrame !== undefined) {
    row.gapMs = event.at - previousFrame.at;
    if (event.frameId !== undefined && previousFrame.frameId !== undefined) {
      row.fidStep = event.frameId - previousFrame.frameId;
      if (row.fidStep <= 0) run += 1;
      row.run = run;
      if (row.fidStep >= 1 && row.fidStep <= GAP_PERIODS && event.sourceTs !== undefined && previousFrame.sourceTs !== undefined) {
        row.intervalJitterMs = row.gapMs - (event.sourceTs - previousFrame.sourceTs) * 1000;
      }
    }
  }
  if (event.sourceTs !== undefined) row.transitMs = event.at - event.sourceTs * 1000;
  if (people.length > 1) {
    row.personsNote = people
      .map((person) => {
        const [x0, y0, x1, y1] = person.bbox;
        return `track ${person.trackId ?? "?"} (box ${(Math.abs((x1 - x0) * (y1 - y0))).toFixed(2)}, score ${person.score.toFixed(2)})`;
      })
      .join(", ");
  }
  previousFrame = { at: event.at, ...(event.frameId === undefined ? {} : { frameId: event.frameId }), ...(event.sourceTs === undefined ? {} : { sourceTs: event.sourceTs }) };

  const before = session.newest()?.frameId;
  session.frame(take.frame(index), event.at);
  const newest = session.newest();
  const channels = session.channels();
  row.tracked = channels.tracked === 1;
  row.shownTrack = channels.trackId;
  row.accepted = newest !== undefined && newest.frameId !== before;
  rows.push(row);
  if (!row.accepted || newest === undefined) {
    missed += 1;
    continue;
  }

  const sample = sampleHeader(newest.bytes);
  const posed = new Float32Array(newest.bytes.buffer.slice(newest.bytes.byteOffset + BODY_HEADER_BYTES, newest.bytes.byteOffset + BODY_HEADER_BYTES + COUNT * 4));
  row.generation = sample.generation;
  row.root = sample.anchor;
  let floor = Number.POSITIVE_INFINITY;
  for (let vertex = 0; vertex < V; vertex += 1) floor = Math.min(floor, posed[(J + vertex) * 3 + 1] as number);
  row.floorY = floor;

  const last = kept[kept.length - 1];
  const now = { frameId: event.frameId, at: event.at };
  if (last === undefined || sample.generation !== last.generation) {
    row.genRise = true;
    if (last !== undefined) row.reachM = reach(posed, last.posed);
    row.cause = riseCause(last, row, event.frameId, channels.trackId);
  } else {
    const changed = channels.trackId !== last.trackId;
    if (changed || missed > 0) {
      row.reachM = reach(posed, last.posed);
      row.note = changed
        ? `renamed track ${last.trackId} -> ${channels.trackId}, ${cm(row.reachM)} cm from the held pose (T1949b: the same body, glided)`
        : `dropout glided: ${missed} frame${missed === 1 ? "" : "s"} without the person, back ${cm(row.reachM)} cm from the held pose (T1942b, T1995b)`;
    }
    // Motion against the previous samples' velocity.
    const dt = captureDt(last, now);
    row.rootStepM = dist3(sample.anchor, last.row.root!);
    if (dt > 0) row.rootSpeed = row.rootStepM / dt;
    let stepMax = 0;
    for (let vertex = 0; vertex < V; vertex += 1) {
      const at = (J + vertex) * 3;
      stepMax = Math.max(stepMax, Math.hypot((posed[at] as number) - (last.posed[at] as number), (posed[at + 1] as number) - (last.posed[at + 1] as number), (posed[at + 2] as number) - (last.posed[at + 2] as number)));
    }
    row.vtxStepMax = stepMax;
    const older = kept[kept.length - 2];
    if (older !== undefined && older.generation === sample.generation && dt > 0) {
      const dtBefore = captureDt(older, last);
      if (dtBefore > 0) {
        const scale = dt / dtBefore;
        const predict = (from: Float32Array, to: Float32Array, at: number): number => (to[at] as number) + ((to[at] as number) - (from[at] as number)) * scale;
        const rootPredicted = [0, 1, 2].map((axis) => (last.row.root![axis] as number) + ((last.row.root![axis] as number) - (older.row.root![axis] as number)) * scale);
        row.rootDv = dist3(sample.anchor, rootPredicted) / dt;
        const residuals = new Float32Array(V);
        for (let vertex = 0; vertex < V; vertex += 1) {
          const at = (J + vertex) * 3;
          residuals[vertex] = Math.hypot(
            (posed[at] as number) - predict(older.posed, last.posed, at),
            (posed[at + 1] as number) - predict(older.posed, last.posed, at + 1),
            (posed[at + 2] as number) - predict(older.posed, last.posed, at + 2),
          );
        }
        residuals.sort();
        row.vtxResidMax = residuals[V - 1] as number;
        row.vtxResidP99 = quantile(residuals, 0.99);
        let worst = 0;
        let worstJoint = 0;
        for (let joint = 0; joint < J; joint += 1) {
          const at = joint * 3;
          const residual = Math.hypot(
            (posed[at] as number) - predict(older.posed, last.posed, at),
            (posed[at + 1] as number) - predict(older.posed, last.posed, at + 1),
            (posed[at + 2] as number) - predict(older.posed, last.posed, at + 2),
          );
          if (residual > worst) {
            worst = residual;
            worstJoint = joint;
          }
        }
        row.jointResidMax = worst;
        row.worstJoint = jointNames[worstJoint] ?? `joint ${worstJoint}`;
        const floorPredicted = (last.row.floorY as number) + ((last.row.floorY as number) - (older.row.floorY as number)) * scale;
        row.floorResid = floor - floorPredicted;
        if (row.rootDv > ROOT_DV) row.flags.push(`root dv ${fmt(row.rootDv, 2)} m/s`);
        if ((row.vtxResidMax as number) > TELEPORT) row.flags.push(`vertex jump ${cm(row.vtxResidMax)} cm (${row.worstJoint} ${cm(worst)} cm)`);
        if (Math.abs(row.floorResid) > FLOOR_JUMP) row.flags.push(`floor ${row.floorResid > 0 ? "+" : ""}${cm(row.floorResid)} cm`);
      }
    }
  }
  kept = [...kept.slice(-1), { row, posed, frameId: event.frameId, at: event.at, trackId: channels.trackId, generation: sample.generation }];
  missed = 0;
  stalls = 0;
}

/** This report's reading of which of the session's rules raised `generation` (hmr-studio.ts `frame`). */
function riseCause(last: Kept | undefined, row: Row, frameId: number | undefined, trackId: number): string {
  if (last === undefined) return "first sample: the take's start";
  const parts: string[] = [];
  const gap = frameId !== undefined && last.frameId !== undefined ? frameId - last.frameId : undefined;
  if (gap !== undefined && gap <= 0) parts.push(`HMR's frame number went back (${last.frameId} -> ${frameId}): its replay looped or it restarted`);
  else if (gap !== undefined && gap > RETURN_GAP_PERIODS) {
    parts.push(
      missed > 0
        ? `person missing from ${missed} arrived frame${missed === 1 ? "" : "s"}, ${gap - 1} frame numbers lost (T1995b glides at most ${RETURN_GAP_PERIODS - 1})`
        : `HMR's frame number leapt ${gap} with no frame between (a stream gap)`,
    );
  } else if (gap === undefined && (row.t * 1000 - last.at) > RETURN_GAP_PERIODS * periodMs.ms) {
    parts.push(`person missing for ${fmt(row.t * 1000 - last.at, 0)} ms (more than ${RETURN_GAP_PERIODS} periods)`);
  }
  if (stalls > 0) parts.push(`${stalls} depth-empty or close between (a stall is always a cut)`);
  // T1995b: the same id may be back as far as 3 m/s carries a person in the time between (a rename only 40 cm, within four).
  const allowed = returnReach(gap !== undefined && gap > 0 ? gap * periodMs.ms : row.t * 1000 - last.at);
  if (trackId !== last.trackId) parts.push(`shown track ${last.trackId} -> ${trackId}${(row.reachM ?? 0) > RETURN_REACH_M ? `, ${cm(row.reachM)} cm from the held pose (over ${RETURN_REACH_M * 100} cm: not taken as the same body)` : ""}`);
  else if ((row.reachM ?? 0) > allowed) parts.push(`same track back ${cm(row.reachM)} cm from the held pose (over ${cm(allowed)} cm, 3 m/s for the time missing, T1995b)`);
  return parts.length > 0 ? parts.join("; ") : "no rule matched in this report's reading (the session rose; check by hand)";
}

// Delay relative to the fastest frame of each run of HMR's clock (a loop sends its clock back).
const fastest = new Map<number, number>();
for (const row of rows) if (row.transitMs !== undefined) fastest.set(row.run, Math.min(fastest.get(row.run) ?? Number.POSITIVE_INFINITY, row.transitMs));
for (const row of rows) if (row.transitMs !== undefined) row.relDelayMs = row.transitMs - (fastest.get(row.run) as number);

// ---------------------------------------------------------------------------------------------
// Replay 2: rendered frames through the take player, as Body Mesh In's Source: Take plays.

interface Rendered {
  readonly t: number;
  readonly mode: number;
  readonly generation: number;
  readonly tracked: boolean;
  readonly root?: [number, number, number];
  dv?: number;
}
const player = createTakePlayer(take, { selection: SELECTION, playout: DEFAULT_PLAYOUT });
const timing: TakeTiming = { speed: 1, offsetSeconds: 0, loop: false };
const rendered: Rendered[] = [];
const anchorOf = (sample: PlayoutSample): [number, number, number] | undefined => {
  const read = sampleHeader(sample.bytes);
  return read.seq === sample.seq ? read.anchor : undefined;
};
for (let k = 0; k <= Math.floor((header.durationMs / 1000) * FPS); k += 1) {
  const t = k / FPS;
  const channels = player.channelsFor({ absTimeSeconds: t }, timing);
  const shown = player.session().present(t * 1000);
  let root: [number, number, number] | undefined;
  if (shown !== undefined) {
    const from = anchorOf(shown.from);
    const to = anchorOf(shown.to);
    if (from !== undefined && to !== undefined) root = [0, 1, 2].map((axis) => from[axis]! + (to[axis]! - from[axis]!) * shown.weight) as [number, number, number];
  }
  const frame: Rendered = { t, mode: channels.playout, generation: channels.generation, tracked: channels.tracked === 1, ...(root === undefined ? {} : { root }) };
  const a = rendered[rendered.length - 1];
  const b = rendered[rendered.length - 2];
  if (root !== undefined && a?.root !== undefined && b?.root !== undefined && a.generation === frame.generation && b.generation === frame.generation) {
    frame.dv = dist3([root[0] - 2 * a.root[0] + b.root[0], root[1] - 2 * a.root[1] + b.root[1], root[2] - 2 * a.root[2] + b.root[2]], [0, 0, 0]) * FPS;
  }
  rendered.push(frame);
}
/** The playout's own start: it holds the first sample until the delay has passed. */
const warmup = (2 * periodMs.ms) / 1000 + 0.05;
const holdRuns: Array<{ readonly t: number; readonly frames: number }> = [];
for (let k = 0; k < rendered.length; k += 1) {
  if (rendered[k]!.mode !== PLAYOUT_HOLD || rendered[k]!.t < warmup) continue;
  let end = k;
  while (end + 1 < rendered.length && rendered[end + 1]!.mode === PLAYOUT_HOLD) end += 1;
  holdRuns.push({ t: rendered[k]!.t, frames: end - k + 1 });
  k = end;
}

// ---------------------------------------------------------------------------------------------
// Moments: everything that could read as a glitch, scored for the VERDICT.

interface Moment {
  readonly t: number;
  /** What sort of thing: the VERDICT shows the worst of each kind in a moment. */
  readonly kind: string;
  readonly score: number;
  readonly text: string;
}
const moments: Moment[] = [];
const rising = rows.filter((row) => row.genRise);
for (const row of rising.slice(1)) moments.push({ t: row.t, kind: "rise", score: 100 + (row.reachM ?? 0) * 100, text: `generation rose (what the coat resets on): ${row.cause}` });
for (const row of rows) {
  if ((row.gapMs ?? 0) > 100) moments.push({ t: row.t, kind: "gap", score: 40 + (row.gapMs as number) / 10, text: `${fmt(row.gapMs, 0)} ms without a frame from HMR` });
  if (row.fidStep !== undefined && row.fidStep > 1 && row.fidStep <= GAP_PERIODS) moments.push({ t: row.t, kind: "skip", score: 5 * row.fidStep, text: `HMR skipped ${row.fidStep - 1} frame number${row.fidStep === 2 ? "" : "s"}` });
  if (row.fidStep === 0) moments.push({ t: row.t, kind: "repeat", score: 10, text: `HMR sent frame ${row.frameId} twice` });
  if ((row.rootDv ?? 0) > ROOT_DV) moments.push({ t: row.t, kind: "root", score: 30 * ((row.rootDv as number) / ROOT_DV), text: `hips velocity changed ${fmt(row.rootDv, 2)} m/s in one sample (${cm((row.rootDv as number) * periodMs.ms / 1000)} cm off its path)` });
  if ((row.vtxResidMax ?? 0) > TELEPORT) moments.push({ t: row.t, kind: "vertex", score: 30 * ((row.vtxResidMax as number) / TELEPORT), text: `a vertex ${cm(row.vtxResidMax)} cm off its path (worst joint ${row.worstJoint} ${cm(row.jointResidMax)} cm)` });
  if (Math.abs(row.floorResid ?? 0) > FLOOR_JUMP) moments.push({ t: row.t, kind: "floor", score: 20 * (Math.abs(row.floorResid as number) / FLOOR_JUMP), text: `lowest vertex ${cm(row.floorResid)} cm off its path (at ${cm(row.floorY)} cm)` });
  if (row.note !== undefined) moments.push({ t: row.t, kind: "glide", score: 15 + (row.reachM ?? 0) * 100, text: row.note });
}
for (let k = 0; k < rows.length; k += 1) {
  if (rows[k]!.accepted || (k > 0 && !rows[k - 1]!.accepted)) continue;
  let end = k;
  while (end + 1 < rows.length && !rows[end + 1]!.accepted) end += 1;
  const count = end - k + 1;
  const nobody = rows.slice(k, end + 1).filter((row) => row.persons === 0).length;
  const others = rows.slice(k, end + 1).find((row) => row.persons > 0);
  moments.push({
    t: rows[k]!.t,
    kind: "stale",
    score: 10 + 5 * count,
    text: `${count} frame${count === 1 ? "" : "s"} without the shown person (pose held, tracked 0): nobody detected in ${nobody}${others === undefined ? "" : `; in view: tracks ${others.trackIds}`}`,
  });
  k = end;
}
for (const runOf of holdRuns) moments.push({ t: runOf.t, kind: "freeze", score: 20 + 10 * runOf.frames, text: `rendered pose frozen ${runOf.frames} frame${runOf.frames === 1 ? "" : "s"} at ${FPS} fps (playout underflow: no sample after the time shown)` });
for (const frame of rendered) if ((frame.dv ?? 0) > ROOT_DV) moments.push({ t: frame.t, kind: "rendered", score: 25 * ((frame.dv as number) / ROOT_DV), text: `rendered hips velocity changed ${fmt(frame.dv, 2)} m/s in one frame (after the playout)` });
for (const event of streamEvents) if (event.kind !== "socket open" || event.t > 0) moments.push({ t: event.t, kind: "stream", score: 60, text: `HMR stream: ${event.kind}` });
for (let k = 0; k < rows.length; k += 1) {
  if (rows[k]!.persons <= 1 || (k > 0 && rows[k - 1]!.persons > 1)) continue;
  let end = k;
  while (end + 1 < rows.length && rows[end + 1]!.persons > 1) end += 1;
  moments.push({ t: rows[k]!.t, kind: "persons", score: 8 + (end - k + 1), text: `${end - k + 1} frame${end === k ? "" : "s"} with ${rows[k]!.persons} persons: ${rows[k]!.personsNote}` });
  k = end;
}

// ---------------------------------------------------------------------------------------------
// Print.

const out: string[] = [];
const say = (line = ""): void => {
  out.push(line);
};
const fileTime = statSync(file).mtime;
const zero = new Date(fileTime.getTime() - header.durationMs);
const clockAt = (seconds: number): string => new Date(zero.getTime() + seconds * 1000).toTimeString().slice(0, 8);
const fids = rows.filter((row) => row.frameId !== undefined).length;
const persons = rows.map((row) => row.persons);

say(`TAKE ${file}`);
say(`  ${header.frames} frames, ${(header.durationMs / 1000).toFixed(2)} s, ${header.family} ${V} vertices ${J} joints, ${header.encoding}${header.pictures ? ", camera pictures" : ""}; source ${header.source}`);
say(`  frame numbers on ${fids} of ${rows.length} frames; source period ${fmt(periodMs.ms, 2)} ms (${periodMs.basis})`);
say(`  take t=0 ~ ${zero.toLocaleString()} (file time minus duration: about a second either way)`);
say(`  replayed as body_live asks: Person Index 0, Interpolate on, Delay auto (2 periods); rendered at ${FPS} fps`);
say(`  flags: root velocity change > ${ROOT_DV} m/s in one sample, a vertex > ${TELEPORT * 100} cm or the lowest vertex > ${FLOOR_JUMP * 100} cm from where its velocity put it`);
say();

const seconds = Math.floor(header.durationMs / 1000) + 1;
const bySecond = <T extends { readonly t: number }>(list: readonly T[], second: number): T[] => list.filter((item) => Math.floor(item.t) === second);

say("STREAM, per second (gap: arrival interval; fid: HMR frame-number steps; jitter: arrival interval minus HMR's clock interval; delay: arrival minus capture, over the run's fastest)");
say(`${pad("s", 3)} ${pad("frames", 6)} ${pad("gap p50/p95/max ms", 19)} ${pad(">50", 4)} ${pad(">100", 4)} ${pad("fid skip/rep/back", 17)} ${pad("empty/close", 11)} ${pad("|jitter| p95/max", 16)} ${pad("delay p95/max", 13)} ${pad("persons max", 11)} ${pad("multi", 5)}`);
interface StreamLine {
  frames: number;
  gaps: number[];
  skips: number;
  repeats: number;
  backs: number;
  stalls: number;
  jitter: number[];
  delay: number[];
  personsMax: number;
  multi: number;
}
const streamOf = (list: readonly Row[], events: readonly { readonly kind: string }[]): StreamLine => ({
  frames: list.length,
  gaps: list.map((row) => row.gapMs).filter((gap): gap is number => gap !== undefined),
  skips: list.reduce((sum, row) => sum + (row.fidStep !== undefined && row.fidStep > 1 && row.fidStep <= GAP_PERIODS ? row.fidStep - 1 : 0), 0),
  repeats: list.filter((row) => row.fidStep === 0).length,
  backs: list.filter((row) => row.fidStep !== undefined && row.fidStep < 0).length,
  stalls: events.filter((event) => event.kind === "depth-empty" || event.kind === "socket closed").length,
  jitter: list.map((row) => (row.intervalJitterMs === undefined ? Number.NaN : Math.abs(row.intervalJitterMs))),
  delay: list.map((row) => row.relDelayMs ?? Number.NaN),
  personsMax: Math.max(0, ...list.map((row) => row.persons)),
  multi: list.filter((row) => row.persons > 1).length,
});
const streamLine = (label: string, line: StreamLine): string => {
  const gaps = sortedOf(line.gaps);
  const jitter = sortedOf(line.jitter);
  const delay = sortedOf(line.delay);
  return `${pad(label, 3)} ${pad(String(line.frames), 6)} ${pad(`${fmt(quantile(gaps, 0.5), 0)}/${fmt(quantile(gaps, 0.95), 0)}/${fmt(gaps.at(-1), 0)}`, 19)} ${pad(String(gaps.filter((gap) => gap > 50).length), 4)} ${pad(String(gaps.filter((gap) => gap > 100).length), 4)} ${pad(`${line.skips}/${line.repeats}/${line.backs}`, 17)} ${pad(String(line.stalls), 11)} ${pad(`${fmt(quantile(jitter, 0.95), 1)}/${fmt(jitter.at(-1), 1)}`, 16)} ${pad(`${fmt(quantile(delay, 0.95), 0)}/${fmt(delay.at(-1), 0)}`, 13)} ${pad(String(line.personsMax), 11)} ${pad(String(line.multi), 5)}`;
};
for (let second = 0; second < seconds; second += 1) say(streamLine(String(second), streamOf(bySecond(rows, second), bySecond(streamEvents, second))));
say(streamLine("all", streamOf(rows, streamEvents)));
say();

say(`BODY, per second (the shown person: stale = frames without them; gen+ = generation rises; glide = dropouts and renames carried as one motion; rendered: frames of the ${FPS} fps playout holding / extrapolating)`);
say(`${pad("s", 3)} ${padEnd(" shown", 8)} ${pad("stale", 5)} ${pad("gen+", 4)} ${pad("glide", 5)} ${pad("root m/s max", 12)} ${pad("root dv max", 11)} ${pad("vtx step max cm", 15)} ${pad("vtx resid max/p99 cm", 20)} ${padEnd(" worst joint", 22)} ${pad("floor min..max cm", 17)} ${pad("floor resid", 11)} ${pad("hold/extrap", 11)} ${pad("flagged", 7)}`);
const bodyLine = (label: string, list: readonly Row[], frames: readonly Rendered[]): string => {
  const tracks = [...new Set(list.filter((row) => row.accepted).map((row) => row.shownTrack))].join(",") || "-";
  const worstRow = list.reduce<Row | undefined>((best, row) => ((row.jointResidMax ?? -1) > (best?.jointResidMax ?? -1) ? row : best), undefined);
  const floors = list.map((row) => row.floorY).filter((value): value is number => value !== undefined);
  const floorResid = max(list.map((row) => (row.floorResid === undefined ? undefined : Math.abs(row.floorResid))));
  const holds = frames.filter((frame) => frame.mode === PLAYOUT_HOLD && frame.t >= warmup).length;
  const extrap = frames.filter((frame) => frame.mode === PLAYOUT_EXTRAPOLATE).length;
  return `${pad(label, 3)} ${padEnd(` ${tracks}`, 8)} ${pad(String(list.filter((row) => !row.accepted).length), 5)} ${pad(String(list.filter((row) => row.genRise).length), 4)} ${pad(String(list.filter((row) => row.note !== undefined).length), 5)} ${pad(fmt(max(list.map((row) => row.rootSpeed)), 2), 12)} ${pad(fmt(max(list.map((row) => row.rootDv)), 2), 11)} ${pad(cm(max(list.map((row) => row.vtxStepMax))), 15)} ${pad(`${cm(max(list.map((row) => row.vtxResidMax)))}/${cm(max(list.map((row) => row.vtxResidP99)))}`, 20)} ${padEnd(` ${worstRow?.worstJoint === undefined ? "-" : `${worstRow.worstJoint} ${cm(worstRow.jointResidMax)}`}`, 22)} ${pad(floors.length === 0 ? "-" : `${cm(Math.min(...floors))}..${cm(Math.max(...floors))}`, 17)} ${pad(cm(floorResid), 11)} ${pad(`${holds}/${extrap}`, 11)} ${pad(String(list.filter((row) => row.flags.length > 0).length), 7)}`;
};
for (let second = 0; second < seconds; second += 1) say(bodyLine(String(second), bySecond(rows, second), bySecond(rendered, second)));
say(bodyLine("all", rows, rendered));
say();

const allGaps = sortedOf(rows.map((row) => row.gapMs ?? Number.NaN));
const residuals = sortedOf(rows.map((row) => row.vtxResidMax ?? Number.NaN));
const rootDvs = sortedOf(rows.map((row) => row.rootDv ?? Number.NaN));
const renderedDvs = sortedOf(rendered.map((frame) => frame.dv ?? Number.NaN));
say("TOTALS");
say(`  arrivals: ${rows.length} frames in ${(header.durationMs / 1000).toFixed(2)} s (${((rows.length - 1) / (header.durationMs / 1000)).toFixed(2)}/s); gaps p50 ${fmt(quantile(allGaps, 0.5))} p95 ${fmt(quantile(allGaps, 0.95))} max ${fmt(allGaps.at(-1))} ms; ${allGaps.filter((gap) => gap > 50).length} over 50 ms, ${allGaps.filter((gap) => gap > 100).length} over 100 ms; ${streamEvents.filter((event) => event.kind === "depth-empty").length} depth-empty, ${streamEvents.filter((event) => event.kind === "socket closed").length} closes`);
say(`  persons: ${[...new Set(persons)].sort().map((count) => `${persons.filter((p) => p === count).length} frames with ${count}`).join(", ")}; track ids seen ${[...new Set(rows.flatMap((row) => row.trackIds.split(";")))].filter((id) => id !== "").join(",")}`);
say(`  shown person: tracks ${[...new Set(rows.filter((row) => row.accepted).map((row) => row.shownTrack))].join(" -> ")}; ${rows.filter((row) => !row.accepted).length} frames without them (pose held); ${rising.length} generation rises (the first is the take's start); ${rows.filter((row) => row.note?.startsWith("dropout")).length} dropouts and ${rows.filter((row) => row.note?.startsWith("renamed")).length} renames glided`);
say(`  body (per sample, against the velocity before it): root dv p50 ${fmt(quantile(rootDvs, 0.5), 3)} p95 ${fmt(quantile(rootDvs, 0.95), 3)} max ${fmt(rootDvs.at(-1), 3)} m/s; worst vertex residual p50 ${cm(quantile(residuals, 0.5))} p95 ${cm(quantile(residuals, 0.95))} max ${cm(residuals.at(-1))} cm; ${rows.filter((row) => row.flags.length > 0).length} flagged samples`);
say(`  rendered at ${FPS} fps: ${rendered.length} frames, ${rendered.filter((frame) => frame.mode === PLAYOUT_HOLD && frame.t >= warmup).length} holding (in ${holdRuns.length} runs, longest ${Math.max(0, ...holdRuns.map((h) => h.frames))}), ${rendered.filter((frame) => frame.mode === PLAYOUT_EXTRAPOLATE).length} extrapolating; root velocity change per frame p50 ${fmt(quantile(renderedDvs, 0.5), 3)} p95 ${fmt(quantile(renderedDvs, 0.95), 3)} max ${fmt(renderedDvs.at(-1), 3)} m/s`);
say();

say("GENERATION RISES (from the session; cause: this report's reading of the rule)");
for (const row of rising) {
  // The rendered replay (the take player) reaches it a delay later: the frame the picture changes.
  const shownAt = rendered.find((frame) => frame.generation >= (row.generation as number))?.t;
  say(`  t=${row.t.toFixed(2)} s (~${clockAt(row.t)}, shown in the render at ${fmt(shownAt, 2)} s)  frame ${row.frameId ?? "-"}  gen ${row.generation}  ${row.cause}`);
}
say();

say("VERDICT (top suspicious moments: events within 0.3 s of each other are one moment; the worst of each kind is shown)");
moments.sort((a, b) => a.t - b.t);
const merged: Array<{ t: number; end: number; members: Moment[] }> = [];
for (const moment of moments) {
  const last = merged[merged.length - 1];
  if (last !== undefined && moment.t - last.end <= 0.3 && moment.t - last.t <= 0.6) {
    last.members.push(moment);
    last.end = moment.t;
  } else merged.push({ t: moment.t, end: moment.t, members: [moment] });
}
const ranked = merged
  .map((moment) => {
    const kinds = new Map<string, { worst: Moment; count: number }>();
    for (const member of moment.members) {
      const entry = kinds.get(member.kind);
      if (entry === undefined) kinds.set(member.kind, { worst: member, count: 1 });
      else kinds.set(member.kind, { worst: member.score > entry.worst.score ? member : entry.worst, count: entry.count + 1 });
    }
    // The worst event, plus a little for each other kind of thing that happened with it.
    const score = Math.max(...moment.members.map((member) => member.score)) + 5 * (kinds.size - 1);
    return { ...moment, kinds, score };
  })
  .sort((a, b) => b.score - a.score)
  .slice(0, TOP);
if (ranked.length === 0) say("  nothing above the bounds: no rise after the start, no gap over 100 ms, no flagged jump, no freeze.");
for (const [rank, moment] of ranked.entries()) {
  const span = moment.end > moment.t ? `-${moment.end.toFixed(2)}` : "";
  say(`  ${rank + 1}. t=${moment.t.toFixed(2)}${span} s (~${clockAt(moment.t)}, frame ${rows.find((row) => row.t >= moment.t)?.frameId ?? "-"}, score ${moment.score.toFixed(0)})`);
  for (const { worst, count } of [...moment.kinds.values()].sort((a, b) => b.worst.score - a.worst.score)) {
    say(`       ${worst.text}${count > 1 ? ` [${count} like it]` : ""}`);
  }
}
process.stdout.write(`${out.join("\n")}\n`);

// ---------------------------------------------------------------------------------------------
// CSV: one row per arrived frame.

if (csvPath !== undefined) {
  const columns: Array<[string, (row: Row) => string | number | undefined]> = [
    ["event", (row) => row.event],
    ["t_s", (row) => row.t.toFixed(4)],
    ["gap_ms", (row) => row.gapMs?.toFixed(2)],
    ["frame_id", (row) => row.frameId],
    ["fid_step", (row) => row.fidStep],
    ["source_ts", (row) => row.sourceTs?.toFixed(4)],
    ["interval_jitter_ms", (row) => row.intervalJitterMs?.toFixed(2)],
    ["rel_delay_ms", (row) => row.relDelayMs?.toFixed(2)],
    ["persons", (row) => row.persons],
    ["track_ids", (row) => row.trackIds],
    ["accepted", (row) => (row.accepted ? 1 : 0)],
    ["tracked", (row) => (row.tracked ? 1 : 0)],
    ["shown_track", (row) => row.shownTrack],
    ["generation", (row) => row.generation],
    ["gen_rise", (row) => (row.genRise ? 1 : 0)],
    ["cause", (row) => row.cause],
    ["note", (row) => row.note],
    ["reach_m", (row) => row.reachM?.toFixed(4)],
    ["root_x", (row) => row.root?.[0].toFixed(4)],
    ["root_y", (row) => row.root?.[1].toFixed(4)],
    ["root_z", (row) => row.root?.[2].toFixed(4)],
    ["root_step_m", (row) => row.rootStepM?.toFixed(4)],
    ["root_speed_mps", (row) => row.rootSpeed?.toFixed(3)],
    ["root_dv_mps", (row) => row.rootDv?.toFixed(3)],
    ["vtx_step_max_m", (row) => row.vtxStepMax?.toFixed(4)],
    ["vtx_resid_max_m", (row) => row.vtxResidMax?.toFixed(4)],
    ["vtx_resid_p99_m", (row) => row.vtxResidP99?.toFixed(4)],
    ["worst_joint", (row) => row.worstJoint],
    ["joint_resid_max_m", (row) => row.jointResidMax?.toFixed(4)],
    ["floor_y_m", (row) => row.floorY?.toFixed(4)],
    ["floor_resid_m", (row) => row.floorResid?.toFixed(4)],
    ["flags", (row) => row.flags.join("; ")],
  ];
  const cell = (value: string | number | undefined): string => {
    if (value === undefined) return "";
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.map(([name]) => name).join(","), ...rows.map((row) => columns.map(([, read]) => cell(read(row))).join(","))];
  writeFileSync(resolve(csvPath), `${lines.join("\n")}\n`);
  process.stdout.write(`\nwrote ${resolve(csvPath)} (${rows.length} rows)\n`);
}
