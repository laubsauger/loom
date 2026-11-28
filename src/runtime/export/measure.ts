import type { OutputRef } from "../../domain/types/ids.ts";
import { MAX_LIVE_TILE_EDGE } from "./export-interface.ts";
import { decodeToLinear } from "./image.ts";
import type { OutputStats } from "./inspect.ts";
import type { ExportInterface, ReadbackImage, ReadbackRegion } from "./types.ts";
import { ExportDiagnosticCode, ExportError, exportDiagnostic, outputRefKey } from "./types.ts";

/**
 * `measure_output` (T1869b): MOTION AS NUMBERS, WHILE THE DOCUMENT PLAYS.
 *
 * An agent judging flicker, shimmer or "did the mask drop" had one picture per call and a
 * transport it had to pause to get it, which stutters the output a person is watching. This
 * samples an output on successive rendered frames and returns numbers per frame: channel
 * statistics, the mean absolute difference to the previous sample, and the share of pixels
 * above a level. No pixel leaves.
 *
 * Every sample is ONE tile read through the export interface (§V48): the output is
 * box-averaged on the GPU to at most `MEASURE_TILE_EDGE` pixels and only that tile is
 * copied out, which is the read §V7 (as amended) allows between the frames of a playing
 * session. So the numbers describe the TILE: each of its pixels is the mean of the source
 * pixels it covers, and a min or max is the darkest or brightest such mean.
 *
 * The frame a sample is attributed to is the one the frame clock reports at the moment the
 * read is issued; the read is queued behind that frame's draw and ahead of the next. A read
 * takes longer than a frame on a fast loop, so samples can be further apart than `every`
 * asks: each carries its own frame index and the summary says how many frames went by.
 */

/** Longest edge of the tile a sample is taken from. The bound §V7 allows while playing. */
export const MEASURE_TILE_EDGE = MAX_LIVE_TILE_EDGE;

/** Most samples one call may take. 120 is two seconds at 60 fps, and about 26 KB of result. */
export const MEASURE_MAX_FRAMES = 120;

/** How many times the clock is asked for a new frame before a sample gives up waiting. */
const MAX_WAITS_PER_SAMPLE = 500;

/** What the frame loop last rendered, as the measurement needs it. */
export interface MeasureFrame {
  /** Never laps and never repeats while frames are rendered: what "a new frame" is decided on. */
  readonly tick: number;
  /** The timeline frame, which a looping transport laps. */
  readonly frameIndex: number;
  readonly timeSeconds: number;
}

/** The frame loop, as seen from here: sampled, never subscribed to (§V16). */
export interface MeasureClock {
  /** The last frame rendered, or null before the first one. */
  frame(): MeasureFrame | null;
  /** Resolves a few milliseconds later. Injected: this directory has no timer of its own. */
  wait(): Promise<void>;
}

/** A rectangle of the output in 0..1 of its width and height, from the top-left. */
export interface MeasureRegion {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface MeasureRequest {
  readonly ref: OutputRef;
  /** Samples wanted. Clamped to 1..`MEASURE_MAX_FRAMES`. */
  readonly frames: number;
  /** Sample every k-th rendered frame. Default 1. */
  readonly every?: number;
  readonly region?: MeasureRegion;
  /** The level `above` counts against, on the linear plane. Default 0.5. */
  readonly level?: number;
}

export interface MeasuredChannel {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

export interface MeasuredFrame {
  /** Timeline frame and time of the sampled frame; null where no frame loop reports one. */
  readonly frame: number | null;
  readonly time: number | null;
  readonly r: MeasuredChannel;
  readonly g: MeasuredChannel;
  readonly b: MeasuredChannel;
  readonly a: MeasuredChannel;
  /**
   * Mean absolute difference to the previous sample, over the tile's pixels: `rgb` averaged
   * over the three colour channels, `a` for alpha. Null on the first sample.
   */
  readonly difference: { readonly rgb: number; readonly a: number } | null;
  /** Share of tile pixels whose brightest colour channel is above `level`, 0..1. */
  readonly above: number;
}

export interface OutputMeasurement {
  readonly ref: OutputRef;
  /** The output's own size and format. */
  readonly source: { readonly width: number; readonly height: number; readonly format: string };
  /** The source rectangle that was measured, in pixels. */
  readonly region: ReadbackRegion;
  /** The tile the numbers were taken from. */
  readonly tile: { readonly width: number; readonly height: number };
  readonly level: number;
  /** Whether the frame loop was running when the call began. */
  readonly playing: boolean;
  readonly samples: readonly MeasuredFrame[];
  readonly summary: {
    readonly sampled: number;
    readonly requested: number;
    /**
     * Why there are fewer samples than requested, or null when there are not: `paused` (a
     * still document has one frame to sample), `stopped` (the transport stopped during the
     * call) or `stalled` (no new frame arrived in time).
     */
    readonly ended: "paused" | "stopped" | "stalled" | null;
    /** Rendered frames from the first sample to the last, by the clock that never laps. */
    readonly frameSpan: number;
    readonly maxDifference: number;
    readonly meanDifference: number;
  };
}

/** Six decimals: below what a 16-bit float tile resolves, and a third of the digits. */
const round = (value: number): number => Math.round(value * 1e6) / 1e6;

export function regionInPixels(region: MeasureRegion | undefined, width: number, height: number): ReadbackRegion | undefined {
  if (region === undefined) return undefined;
  return {
    x: Math.floor(region.x * width),
    y: Math.floor(region.y * height),
    width: Math.max(1, Math.round(region.w * width)),
    height: Math.max(1, Math.round(region.h * height)),
  };
}

function channelStats(rgba: Float32Array, pixels: number): [MeasuredChannel, MeasuredChannel, MeasuredChannel, MeasuredChannel] {
  const totals = [0, 0, 0, 0];
  const mins = [Infinity, Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity, -Infinity];
  for (let index = 0; index < pixels; index += 1) {
    for (let channel = 0; channel < 4; channel += 1) {
      const value = rgba[index * 4 + channel] ?? 0;
      totals[channel] = (totals[channel] ?? 0) + value;
      if (value < (mins[channel] ?? Infinity)) mins[channel] = value;
      if (value > (maxs[channel] ?? -Infinity)) maxs[channel] = value;
    }
  }
  const stats = (channel: number): MeasuredChannel => ({
    mean: pixels === 0 ? 0 : round((totals[channel] ?? 0) / pixels),
    min: pixels === 0 ? 0 : round(mins[channel] ?? 0),
    max: pixels === 0 ? 0 : round(maxs[channel] ?? 0),
  });
  return [stats(0), stats(1), stats(2), stats(3)];
}

function measureTile(tile: Float32Array, previous: Float32Array | null, level: number, at: MeasureFrame | null): MeasuredFrame {
  const pixels = tile.length / 4;
  const [r, g, b, a] = channelStats(tile, pixels);
  let above = 0;
  let rgb = 0;
  let alpha = 0;
  for (let index = 0; index < pixels; index += 1) {
    const base = index * 4;
    const red = tile[base] ?? 0;
    const green = tile[base + 1] ?? 0;
    const blue = tile[base + 2] ?? 0;
    if (Math.max(red, green, blue) > level) above += 1;
    if (previous !== null) {
      rgb +=
        Math.abs(red - (previous[base] ?? 0)) +
        Math.abs(green - (previous[base + 1] ?? 0)) +
        Math.abs(blue - (previous[base + 2] ?? 0));
      alpha += Math.abs((tile[base + 3] ?? 0) - (previous[base + 3] ?? 0));
    }
  }
  return {
    frame: at?.frameIndex ?? null,
    time: at === null ? null : round(at.timeSeconds),
    r,
    g,
    b,
    a,
    difference: previous === null || pixels === 0 ? null : { rgb: round(rgb / (pixels * 3)), a: round(alpha / pixels) },
    above: pixels === 0 ? 0 : round(above / pixels),
  };
}

function resolved(api: ExportInterface, ref: OutputRef) {
  const output = api.describe(ref);
  if (output !== null) return output;
  const known = api
    .listOutputs()
    .map((entry) => outputRefKey(entry.ref))
    .join(", ");
  throw new ExportError(
    exportDiagnostic(
      "error",
      ExportDiagnosticCode.unknownOutput,
      `No output "${outputRefKey(ref)}" in the current plan.` +
        (known.length > 0 ? ` Known outputs: ${known}.` : " The plan exposes no outputs."),
      { nodeId: ref.nodeId, portId: ref.portId },
    ),
  );
}

function readTile(api: ExportInterface, ref: OutputRef, region: ReadbackRegion | undefined): Promise<ReadbackImage> {
  return api.read(ref, { tile: { maxEdge: MEASURE_TILE_EDGE }, ...(region === undefined ? {} : { region }) });
}

/**
 * Samples `request.ref` on successive rendered frames. `playing` and `clock` are read per
 * sample; without a clock, or on a paused document, there is one frame to sample and one
 * sample is returned.
 */
export async function measureOutput(
  api: ExportInterface,
  request: MeasureRequest,
  loop: { readonly playing: () => boolean; readonly clock?: MeasureClock } = { playing: () => false },
): Promise<OutputMeasurement> {
  const output = resolved(api, request.ref);
  const requested = Math.max(1, Math.min(Math.trunc(request.frames), MEASURE_MAX_FRAMES));
  const every = Math.max(1, Math.trunc(request.every ?? 1));
  const level = request.level ?? 0.5;
  const region = regionInPixels(request.region, output.width, output.height);
  const playingAtStart = loop.playing();
  const clock = loop.clock;

  const samples: MeasuredFrame[] = [];
  let previous: Float32Array | null = null;
  let tile = { width: 0, height: 0 };
  let ended: OutputMeasurement["summary"]["ended"] = null;
  let firstTick: number | null = null;
  let lastTick: number | null = null;

  for (let index = 0; index < requested; index += 1) {
    if (index > 0) {
      if (clock === undefined || !loop.playing()) {
        ended = playingAtStart ? "stopped" : "paused";
        break;
      }
      // The next sample is `every` rendered frames on from the last one.
      let waits = 0;
      while ((clock.frame()?.tick ?? -Infinity) < (lastTick ?? -Infinity) + every && loop.playing() && waits < MAX_WAITS_PER_SAMPLE) {
        waits += 1;
        await clock.wait();
      }
      if ((clock.frame()?.tick ?? -Infinity) < (lastTick ?? -Infinity) + every) {
        ended = loop.playing() ? "stalled" : "stopped";
        break;
      }
    }
    // Read in the same turn the frame is noted in: the copy is queued behind that frame.
    const at = clock?.frame() ?? null;
    const image = await readTile(api, request.ref, region);
    const plane = decodeToLinear(image, "linear");
    tile = { width: plane.width, height: plane.height };
    // A recompile between two samples can change the tile's shape; a difference of two
    // shapes is no number, so the comparison starts again.
    const comparable = previous !== null && previous.length === plane.rgba.length ? previous : null;
    samples.push(measureTile(plane.rgba, comparable, level, at));
    previous = plane.rgba;
    if (at !== null) {
      firstTick ??= at.tick;
      lastTick = at.tick;
    }
  }

  const differences = samples.flatMap((sample) => (sample.difference === null ? [] : [sample.difference.rgb]));
  const clamped = region === undefined ? { x: 0, y: 0, width: output.width, height: output.height } : clampTo(region, output.width, output.height);
  return {
    ref: request.ref,
    source: { width: output.width, height: output.height, format: output.format },
    region: clamped,
    tile,
    level,
    playing: playingAtStart,
    samples,
    summary: {
      sampled: samples.length,
      requested,
      ended: samples.length < requested ? (ended ?? "stopped") : null,
      frameSpan: firstTick === null || lastTick === null ? 0 : lastTick - firstTick,
      maxDifference: differences.length === 0 ? 0 : round(Math.max(...differences)),
      meanDifference: differences.length === 0 ? 0 : round(differences.reduce((sum, value) => sum + value, 0) / differences.length),
    },
  };
}

/** The rectangle the export interface will have read for `region`, for the report. */
function clampTo(region: ReadbackRegion, width: number, height: number): ReadbackRegion {
  const x = Math.max(0, Math.min(Math.trunc(region.x), width));
  const y = Math.max(0, Math.min(Math.trunc(region.y), height));
  return { x, y, width: Math.min(Math.trunc(region.width), width - x), height: Math.min(Math.trunc(region.height), height - y) };
}

/**
 * `describe_output` for a PLAYING document (T1869b): the same record, from one tile.
 *
 * The full-frame read `describeOutputStats` makes is refused while the frame loop runs
 * (§V7). The numbers here come from the tile instead, and `sampled` says so: a min or max
 * is over tile pixels, each the mean of the source pixels it covers.
 */
export async function describeOutputTile(
  api: ExportInterface,
  ref: OutputRef,
): Promise<OutputStats & { readonly sampled: { readonly width: number; readonly height: number } }> {
  const output = resolved(api, ref);
  const plane = decodeToLinear(await readTile(api, ref, undefined), "linear");
  const [r, g, b, a] = channelStats(plane.rgba, plane.width * plane.height);
  return {
    ref,
    width: output.width,
    height: output.height,
    format: output.format,
    channels: { r, g, b, a },
    sampled: { width: plane.width, height: plane.height },
  };
}
