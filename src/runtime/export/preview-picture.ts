import type { OutputRef } from "../../domain/types/ids.ts";
import { MAX_LIVE_TILE_EDGE } from "./export-interface.ts";
import { halfTileToRgba8, toRgba8, type Rgba8Image } from "./image.ts";
import { regionInPixels, type MeasureClock, type MeasureFrame, type MeasureRegion } from "./measure.ts";
import { encodePngCompressed } from "./png.ts";
import type { ExportInterface } from "./types.ts";
import { ExportDiagnosticCode, ExportError, exportDiagnostic, outputRefKey } from "./types.ts";

/**
 * `render_preview` (T1871b): THE ONE PICTURE AN AGENT NEEDS, cheap by default.
 *
 * Until now a preview was one full-frame read, scaled on the CPU, refused while the
 * graph plays. So an agent judging a live session paused it (the output a person is
 * watching stutters) or took window captures. This builds the picture from TILES instead:
 * the same read `measure_output` takes (§V48: `ExportInterface.read` with `tile`), the
 * region box-averaged on the GPU and only the tile copied out. That gives, in one path:
 *
 *  - a picture WHILE PLAYING, at the size §V7 (as amended) allows between frames
 *    (`MAX_LIVE_TILE_EDGE`). A larger tile is refused while playing by the export
 *    interface, with its own sentence; this module asks and does not decide.
 *  - `region` CROPPED BEFORE SCALING: the tile is an average of the region alone, so a
 *    detail comes back at the tile's full size instead of as a corner of a thumbnail.
 *  - several pictures in ONE image: `frames` successive rendered frames (a contact sheet,
 *    to judge motion in one call), or several outputs at the same frame (to compare the
 *    stages of a chain). Each cell has its number under it; `cells` says what each is.
 *  - `difference`: the absolute difference of two cells, amplified, with the factor stated.
 *
 * `full` is the old read: the output at its own size, paused only, scaled on the CPU.
 *
 * The file is a compressed PNG (`encodePngCompressed`). No JPEG: there is no JPEG encoder
 * in this build, and one written here would be a second image codec to keep right.
 */

/** Most cells one sheet holds: frames of one output, or outputs at one frame. */
export const PREVIEW_MAX_FRAMES = 12;
export const PREVIEW_MAX_OUTPUTS = 8;
/** How far a difference picture is amplified at most. */
const MAX_AMPLIFICATION = 64;
/** How many times the clock is asked for a new frame before a sheet gives up waiting. */
const MAX_WAITS_PER_FRAME = 500;

export interface PreviewPictureRequest {
  /** One output, or several to lay side by side at the same frame. */
  readonly refs: readonly OutputRef[];
  /** Longest edge of ONE cell, in pixels. */
  readonly maxEdge: number;
  /** A rectangle in 0..1 of the output's width and height, from the top-left. */
  readonly region?: MeasureRegion;
  /** Successive rendered frames of the one output, as a contact sheet. */
  readonly frames?: number;
  readonly every?: number;
  /** The absolute difference of the two cells (two outputs, or two frames) instead of the cells. */
  readonly difference?: boolean;
  /** Read the output whole and scale on the CPU (paused only) instead of reading a tile. */
  readonly full?: boolean;
}

export interface PreviewCell {
  readonly ref: OutputRef;
  /** The timeline frame and time the cell shows; null where no frame loop reports one. */
  readonly frame: number | null;
  readonly time: number | null;
}

export interface PreviewPicture {
  readonly mimeType: "image/png";
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
  /** Whether the frame loop was running when the call began. */
  readonly playing: boolean;
  /** One cell's size. The whole image for a single picture. */
  readonly cell: { readonly width: number; readonly height: number };
  /** In reading order: left to right, then down. One entry for a single picture. */
  readonly cells: readonly PreviewCell[];
  /** Present on a sheet: how the cells are laid out. */
  readonly sheet?: { readonly columns: number; readonly rows: number };
  /** Present on a difference picture: what the absolute difference was multiplied by. */
  readonly amplification?: number;
}

function unknownOutput(api: ExportInterface, ref: OutputRef): ExportError {
  const known = api
    .listOutputs()
    .map((entry) => outputRefKey(entry.ref))
    .join(", ");
  return new ExportError(
    exportDiagnostic(
      "error",
      ExportDiagnosticCode.unknownOutput,
      `No output "${outputRefKey(ref)}" in the current plan.` + (known.length > 0 ? ` Known outputs: ${known}.` : " The plan exposes no outputs."),
      { nodeId: ref.nodeId, portId: ref.portId },
    ),
  );
}

/** One cell, display-encoded: a tile of the region, or the whole read scaled down. */
async function readCell(api: ExportInterface, ref: OutputRef, request: PreviewPictureRequest): Promise<Rgba8Image> {
  const output = api.describe(ref);
  if (output === null) throw unknownOutput(api, ref);
  const region = regionInPixels(request.region, output.width, output.height);
  if (request.full === true) {
    const image = await api.read(ref, { reason: "export", ...(region === undefined ? {} : { region }) });
    return toRgba8(image, { space: output.space, maxWidth: request.maxEdge, maxHeight: request.maxEdge });
  }
  const image = await api.read(ref, { tile: { maxEdge: request.maxEdge }, ...(region === undefined ? {} : { region }) });
  // A tile is linear light whatever the output stores; a picture is display-encoded. By
  // table: this runs between the frames of a playing loop (§V7, `MAX_LIVE_TILE_EDGE`).
  return halfTileToRgba8(image);
}

/** `|a - b|` per colour channel, times the largest factor that keeps the brightest pixel in range. */
function differenceOf(a: Rgba8Image, b: Rgba8Image): { image: Rgba8Image; amplification: number } {
  const data = new Uint8Array(a.data.length);
  let peak = 0;
  for (let index = 0; index < a.data.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const difference = Math.abs((a.data[index + channel] ?? 0) - (b.data[index + channel] ?? 0));
      data[index + channel] = difference;
      if (difference > peak) peak = difference;
    }
    data[index + 3] = 255;
  }
  const amplification = peak === 0 ? 1 : Math.max(1, Math.min(MAX_AMPLIFICATION, Math.floor(255 / peak)));
  if (amplification > 1) {
    for (let index = 0; index < data.length; index += 4) {
      for (let channel = 0; channel < 3; channel += 1) data[index + channel] = (data[index + channel] ?? 0) * amplification;
    }
  }
  return { image: { width: a.width, height: a.height, data }, amplification };
}

/** 3x5 digits, one row of bits per line, for the number under a sheet's cell. */
const DIGITS: readonly (readonly number[])[] = [
  [7, 5, 5, 5, 7],
  [2, 6, 2, 2, 7],
  [7, 1, 7, 4, 7],
  [7, 1, 7, 1, 7],
  [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7],
  [7, 4, 7, 5, 7],
  [7, 1, 1, 1, 1],
  [7, 5, 7, 5, 7],
  [7, 5, 7, 1, 7],
];
const LABEL_HEIGHT = 7;
const GAP = 2;

function drawNumber(sheet: Rgba8Image, value: number, left: number, top: number): void {
  let x = left;
  for (const character of String(Math.max(0, Math.trunc(value)))) {
    const rows = DIGITS[Number(character)] ?? [];
    for (let row = 0; row < rows.length; row += 1) {
      for (let column = 0; column < 3; column += 1) {
        if (((rows[row] ?? 0) >> (2 - column)) & 1) {
          const at = ((top + row) * sheet.width + x + column) * 4;
          if (x + column < sheet.width) sheet.data.set([255, 255, 255, 255], at);
        }
      }
    }
    x += 4;
  }
}

/** Cells laid out in a grid on black, each with its number under it. */
function composeSheet(cells: readonly Rgba8Image[], numbers: readonly number[]): { image: Rgba8Image; columns: number; rows: number } {
  const columns = Math.min(cells.length, 4);
  const rows = Math.ceil(cells.length / columns);
  const cellWidth = Math.max(...cells.map((cell) => cell.width));
  const cellHeight = Math.max(...cells.map((cell) => cell.height));
  const width = columns * cellWidth + (columns - 1) * GAP;
  const height = rows * (cellHeight + LABEL_HEIGHT) + (rows - 1) * GAP;
  const data = new Uint8Array(width * height * 4);
  for (let index = 3; index < data.length; index += 4) data[index] = 255;
  const sheet: Rgba8Image = { width, height, data };
  cells.forEach((cell, index) => {
    const left = (index % columns) * (cellWidth + GAP);
    const top = Math.floor(index / columns) * (cellHeight + LABEL_HEIGHT + GAP);
    for (let y = 0; y < cell.height; y += 1) {
      data.set(cell.data.subarray(y * cell.width * 4, (y + 1) * cell.width * 4), ((top + y) * width + left) * 4);
    }
    drawNumber(sheet, numbers[index] ?? index, left, top + cellHeight + 1);
  });
  return { image: sheet, columns, rows };
}

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

export async function renderPreviewPicture(
  api: ExportInterface,
  request: PreviewPictureRequest,
  loop: { readonly playing: () => boolean; readonly clock?: MeasureClock } = { playing: () => false },
): Promise<PreviewPicture> {
  const first = request.refs[0];
  if (first === undefined) throw new Error("renderPreviewPicture needs at least one output.");
  const playing = loop.playing();
  const clock = loop.clock;
  const images: Rgba8Image[] = [];
  const cells: PreviewCell[] = [];
  const cellOf = (ref: OutputRef, at: MeasureFrame | null): PreviewCell => ({
    ref,
    frame: at?.frameIndex ?? null,
    time: at === null ? null : round(at.timeSeconds),
  });

  const frames = Math.max(1, Math.min(Math.trunc(request.frames ?? 1), PREVIEW_MAX_FRAMES));
  if (frames > 1) {
    const every = Math.max(1, Math.trunc(request.every ?? 1));
    let lastTick: number | null = null;
    for (let index = 0; index < frames; index += 1) {
      if (index > 0) {
        // A still graph, or one with no frame loop, has one frame: the sheet has one cell.
        if (clock === undefined || !loop.playing()) break;
        let waits = 0;
        while ((clock.frame()?.tick ?? -Infinity) < (lastTick ?? -Infinity) + every && loop.playing() && waits < MAX_WAITS_PER_FRAME) {
          waits += 1;
          await clock.wait();
        }
        if ((clock.frame()?.tick ?? -Infinity) < (lastTick ?? -Infinity) + every) break;
      }
      // Read in the same turn the frame is noted in: the copy is queued behind that frame.
      const at = clock?.frame() ?? null;
      images.push(await readCell(api, first, request));
      cells.push(cellOf(first, at));
      if (at !== null) lastTick = at.tick;
    }
  } else {
    // Every output's read is issued in one turn, so they are queued behind the same frame.
    const at = clock?.frame() ?? null;
    const read = await Promise.all(request.refs.slice(0, PREVIEW_MAX_OUTPUTS).map((ref) => readCell(api, ref, request)));
    read.forEach((image, index) => {
      images.push(image);
      cells.push(cellOf(request.refs[index] as OutputRef, at));
    });
  }

  const head = images[0] as Rgba8Image;
  let picture = head;
  let sheet: PreviewPicture["sheet"];
  let amplification: number | undefined;
  if (request.difference === true) {
    const other = images[1];
    if (other === undefined || other.width !== head.width || other.height !== head.height) {
      throw new ExportError(
        exportDiagnostic(
          "error",
          ExportDiagnosticCode.unknownOutput,
          other === undefined
            ? "A difference needs two pictures and only one frame was available: the transport is paused or there is no frame loop."
            : `A difference needs two pictures of one size, and these are ${head.width}x${head.height} and ${other.width}x${other.height}.`,
          { nodeId: first.nodeId, portId: first.portId },
        ),
      );
    }
    const made = differenceOf(head, other);
    picture = made.image;
    amplification = made.amplification;
  } else if (images.length > 1) {
    // A frame sheet is numbered by frame; outputs by their place in the request, from 1.
    const numbers = frames > 1 ? cells.map((cell, index) => cell.frame ?? index) : cells.map((_, index) => index + 1);
    const made = composeSheet(images, numbers);
    picture = made.image;
    sheet = { columns: made.columns, rows: made.rows };
  }

  const png = await encodePngCompressed(picture);
  return {
    mimeType: "image/png",
    width: png.width,
    height: png.height,
    bytes: png.bytes,
    playing,
    cell: { width: head.width, height: head.height },
    cells: request.difference === true ? cells.slice(0, 2) : cells,
    ...(sheet === undefined ? {} : { sheet }),
    ...(amplification === undefined ? {} : { amplification }),
  };
}

/** The largest cell a picture may have while the frame loop runs (§V7 as amended). */
export const PREVIEW_LIVE_EDGE = MAX_LIVE_TILE_EDGE;
