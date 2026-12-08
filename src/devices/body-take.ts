import { storedStaticValue } from "../domain/parameters/slots.ts";
import type { StoredParameter } from "../domain/types/parameters.ts";
import { playoutFromParameters, type PlayoutSettings } from "./body-playout.ts";
import { createBodySlotTable, type BodySlotTable } from "./body-slots.ts";
import { sameSmoothing } from "./body-smoothing.ts";
import {
  createHmrBodySession,
  selectionFromParameters,
  type BodyChannels,
  type BodyPlacement,
  type BodyFeed,
  type BodySelection,
  type BodySourceKey,
  type BodyStreamEvent,
  type HmrBodySession,
} from "./hmr-studio.ts";
import { formatHmrJointTable, hmrJointNames, type HmrMeshFrame, type HmrPerson, type HmrReady } from "./hmr-studio-protocol.ts";

/**
 * T1922b — A TAKE: a recording of HMR Studio's stream, and its playback at the frame clock.
 * Design and the TouchDesigner/Notch comparison: `docs/body-playout-and-takes-2026-12-01.md`.
 *
 * A take keeps what the stream did, in order, with the time each event ARRIVED on the
 * recording client's clock (ms from the take's start): every frame with every person in it
 * (track id, score, the detector's box, the joints in the picture, the posed joints and
 * vertices), the camera picture when one was asked for, and the stalls, opens and closes.
 * Playback feeds those events to a body session at their recorded times, the session the
 * socket feeds live (`hmr-studio.ts`), so the person choice, the discontinuities, the
 * reference and the playout's cadence lock and delay are the live ones.
 *
 * ## The file (`.loomtake`), little-endian, every section 4-byte aligned
 *
 *     "LOOMTAKE"  u32 headerBytes  JSON header (space-padded to 4)
 *     faces       u32 × 3T
 *     events      {@link TAKE_EVENT_BYTES} each: f64 arrivalMs, u32 kind, u32 persons,
 *                 u32 dataOffset, u32 dataBytes, u32 pictureOffset, u32 pictureBytes,
 *                 f64 frameId and f64 sourceTs (HMR Studio's frame number and its own clock's
 *                 seconds; NaN when the stream did not send them)
 *     data        per frame, per person: {@link PERSON_HEADER_BYTES} of header (u32 flags,
 *                 i32 trackId, f32 score, f32 step, f32 origin × 3, f32 bbox × 4), f32
 *                 joints2d J × 2, then joints3d J × 3 and vertices V × 3 as int16
 *                 (origin + q × step) or f32, padded to 4; then the frame's JPEG
 *
 * Offsets in the event table are from the start of the file. Arrival times are from the
 * take's first frame: a take shows its body from its first instant, as a stream does once
 * its first sample is in (events before it, the socket's open, are at 0).
 *
 * ## int16 relative to the hips
 *
 * The origin is the hips' midpoint (the joints named left_hip and right_hip), else the
 * vertices' centroid; the step is {@link TAKE_STEP} (2⁻¹⁴ m, 0.061 mm: a box of ±2 m about
 * the hips). A power of two decodes exactly (`origin + q × step` rounds once, in f32). A
 * person that does not fit is written with a coarser power of two, never clamped.
 */

export const TAKE_MAGIC = "LOOMTAKE";
export const TAKE_VERSION = 2;
export const TAKE_EVENT_BYTES = 48;
export const PERSON_HEADER_BYTES = 44;
/** Metres per int16 unit: 2⁻¹⁴, so a body fits ±2 m about its hips. */
export const TAKE_STEP = 2 ** -14;
export const TAKE_EXTENSION = ".loomtake";

export type TakeEncoding = "int16" | "f32";

export const TAKE_FRAME = 1;
export const TAKE_EMPTY = 2;
export const TAKE_OPEN = 3;
export const TAKE_CLOSED = 4;

export class TakeFormatError extends Error {
  override readonly name = "TakeFormatError";
}

export interface TakeHeader {
  readonly format: "loomtake";
  readonly version: number;
  /** Where it was recorded from (HMR Studio's bridge address). */
  readonly source: string;
  readonly family: string;
  readonly coordinates: string;
  readonly vertices: number;
  readonly joints: number;
  readonly triangles: number;
  readonly encoding: TakeEncoding;
  readonly step: number;
  /** The last event's arrival, ms from the take's start. */
  readonly durationMs: number;
  readonly events: number;
  readonly frames: number;
  /** True when the frames carry the camera picture. */
  readonly pictures: boolean;
  readonly faces: readonly [number, number];
  readonly table: readonly [number, number];
}

export interface TakeEvent {
  readonly kind: number;
  /** Arrival, ms from the take's start. */
  readonly at: number;
  readonly persons: number;
  readonly dataOffset: number;
  readonly dataBytes: number;
  readonly pictureOffset: number;
  readonly pictureBytes: number;
  /** HMR Studio's frame number, when it sent one. */
  readonly frameId?: number;
  /** The frame's time on HMR Studio's own clock (s), when it sent one. */
  readonly sourceTs?: number;
}

/** One person of one recorded frame, as recorded. */
export interface TakePerson {
  readonly trackId: number | undefined;
  readonly score: number;
  readonly step: number;
  readonly origin: readonly [number, number, number];
  readonly bbox: readonly [number, number, number, number];
  /** J × 2, fractions of the picture's size. */
  readonly joints2d: Float32Array;
}

export interface BodyTake {
  readonly header: TakeHeader;
  readonly ready: HmrReady;
  readonly events: readonly TakeEvent[];
  /** Event `index` (a frame) as the socket delivered it: every person, posed joints and vertices in f32. */
  frame(index: number): HmrMeshFrame;
  /** Event `index`'s people as recorded (no posed arrays). */
  persons(index: number): TakePerson[];
  /** Event `index`'s camera picture (a JPEG), when it was recorded with one. */
  picture(index: number): Uint8Array | undefined;
}

const align4 = (value: number): number => (value + 3) & ~3;

/** The hips' midpoint when the joints are named, else the vertices' centroid: the int16 origin. */
function originOf(posed: Float32Array, joints: number, vertices: number, names: readonly string[] | null): [number, number, number] {
  const left = names?.indexOf("left_hip") ?? -1;
  const right = names?.indexOf("right_hip") ?? -1;
  if (left >= 0 && right >= 0) {
    return [0, 1, 2].map((axis) => Math.fround(((posed[left * 3 + axis] as number) + (posed[right * 3 + axis] as number)) / 2)) as [number, number, number];
  }
  const sum = [0, 0, 0];
  for (let vertex = 0; vertex < vertices; vertex += 1) {
    for (let axis = 0; axis < 3; axis += 1) sum[axis] = (sum[axis] as number) + (posed[(joints + vertex) * 3 + axis] as number);
  }
  return sum.map((value) => Math.fround(vertices === 0 ? 0 : value / vertices)) as [number, number, number];
}

/** One person's record: header, 2D joints, the posed arrays encoded. */
function encodePerson(frame: HmrMeshFrame, person: HmrPerson, encoding: TakeEncoding, names: readonly string[] | null): Uint8Array {
  const { joints, vertices } = person;
  const count = (joints + vertices) * 3;
  const posed = new Float32Array(frame.buffer.slice(person.posedOffset, person.posedOffset + count * 4));
  const origin = originOf(posed, joints, vertices, names);
  let step = TAKE_STEP;
  if (encoding === "int16") {
    let reach = 0;
    for (let index = 0; index < count; index += 1) reach = Math.max(reach, Math.abs((posed[index] as number) - (origin[index % 3] as number)));
    while (reach / step > 32767) step *= 2;
  }
  const arrayBytes = align4(encoding === "int16" ? count * 2 : count * 4);
  const bytes = new Uint8Array(PERSON_HEADER_BYTES + joints * 8 + arrayBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, person.trackId === undefined ? 0 : 1, true);
  view.setInt32(4, person.trackId ?? -1, true);
  view.setFloat32(8, person.score, true);
  view.setFloat32(12, encoding === "int16" ? step : 0, true);
  origin.forEach((value, axis) => view.setFloat32(16 + axis * 4, value, true));
  (person.bbox ?? [0, 0, 0, 0]).forEach((value, corner) => view.setFloat32(28 + corner * 4, value, true));
  if (person.joints2dOffset !== undefined) {
    bytes.set(new Uint8Array(frame.buffer, person.joints2dOffset, joints * 8), PERSON_HEADER_BYTES);
  }
  const at = PERSON_HEADER_BYTES + joints * 8;
  if (encoding === "f32") {
    bytes.set(new Uint8Array(posed.buffer), at);
  } else {
    for (let index = 0; index < count; index += 1) {
      view.setInt16(at + index * 2, Math.round(((posed[index] as number) - (origin[index % 3] as number)) / step), true);
    }
  }
  return bytes;
}

export interface TakeRecorder {
  /** One event of the stream; `at` on the recording client's clock. Frames before `ready` are refused by name. */
  add(event: BodyStreamEvent): void;
  frames(): number;
  /** Bytes the take holds so far, the picture JPEGs included. */
  bytes(): number;
  /** The file. */
  finish(): Uint8Array;
}

/**
 * Records a stream into a take. `startedAt` is the take's zero on the client's clock; `ready`
 * the model's triangles when the recording starts mid-stream (the socket's own `ready` event
 * sets it otherwise). One topology per take: a frame of another vertex or joint count ends the
 * recording's acceptance of frames with a {@link TakeFormatError}.
 */
export function createTakeRecorder(options: {
  readonly startedAt: number;
  readonly source: string;
  readonly encoding?: TakeEncoding;
  readonly ready?: HmrReady;
}): TakeRecorder {
  const encoding = options.encoding ?? "int16";
  let ready = options.ready;
  let vertices = 0;
  let joints = 0;
  let names: readonly string[] | null = null;
  let pictures = false;
  let frames = 0;
  let total = 0;
  const events: Array<{ kind: number; at: number; persons: Uint8Array[]; picture?: Uint8Array; frameId?: number; sourceTs?: number }> = [];
  return {
    add(event) {
      const at = event.at - options.startedAt;
      if (event.kind === "ready") {
        if (ready === undefined || ready.faces.length === event.ready.faces.length) ready = event.ready;
        return;
      }
      if (event.kind !== "frame") {
        events.push({ kind: event.kind === "empty" ? TAKE_EMPTY : event.kind === "open" ? TAKE_OPEN : TAKE_CLOSED, at, persons: [] });
        return;
      }
      if (ready === undefined) throw new TakeFormatError("a mesh frame came before the model's triangles (ready); a take needs them first");
      const persons: Uint8Array[] = [];
      for (const person of event.frame.persons) {
        if (vertices === 0) {
          vertices = person.vertices;
          joints = person.joints;
          names = hmrJointNames(ready.family, joints);
        } else if (person.vertices !== vertices || person.joints !== joints) {
          throw new TakeFormatError(`the stream changed its topology mid-take (${person.vertices} vertices and ${person.joints} joints after ${vertices} and ${joints}); start a new take`);
        }
        const encoded = encodePerson(event.frame, person, encoding, names);
        persons.push(encoded);
        total += encoded.byteLength;
      }
      const picture = event.frame.preview === undefined ? undefined : event.frame.preview.slice();
      if (picture !== undefined) {
        pictures = true;
        total += align4(picture.byteLength);
      }
      frames += 1;
      events.push({
        kind: TAKE_FRAME,
        at,
        persons,
        ...(picture === undefined ? {} : { picture }),
        ...(event.frame.frameId === undefined ? {} : { frameId: event.frame.frameId }),
        ...(event.frame.sourceTs === undefined ? {} : { sourceTs: event.frame.sourceTs }),
      });
    },
    frames: () => frames,
    bytes: () => total,
    finish() {
      if (ready === undefined) throw new TakeFormatError("nothing to write: the model's triangles (ready) never came");
      const faces = ready.faces;
      // The take's zero is its first frame (see the module note).
      const zero = events.find((entry) => entry.kind === TAKE_FRAME)?.at ?? 0;
      for (const entry of events) entry.at = Math.max(0, entry.at - zero);
      const header = (offsets: { faces: [number, number]; table: [number, number] }): string => {
        const json: TakeHeader = {
          format: "loomtake",
          version: TAKE_VERSION,
          source: options.source,
          family: ready!.family,
          coordinates: ready!.coordinates,
          vertices,
          joints,
          triangles: faces.length / 3,
          encoding,
          step: TAKE_STEP,
          durationMs: events.length === 0 ? 0 : (events[events.length - 1]!.at),
          events: events.length,
          frames,
          pictures,
          faces: offsets.faces,
          table: offsets.table,
        };
        const text = JSON.stringify(json);
        return text + " ".repeat((4 - (new TextEncoder().encode(text).byteLength % 4)) % 4);
      };
      // The header names offsets that depend on its own length: write it once with
      // placeholders of the final width, then again.
      const facesBytes = faces.byteLength;
      const tableBytes = events.length * TAKE_EVENT_BYTES;
      let headerText = header({ faces: [0, facesBytes], table: [0, tableBytes] });
      for (let pass = 0; pass < 3; pass += 1) {
        const start = 12 + new TextEncoder().encode(headerText).byteLength;
        headerText = header({ faces: [start, facesBytes], table: [start + facesBytes, tableBytes] });
      }
      const headerBytes = new TextEncoder().encode(headerText);
      const facesAt = 12 + headerBytes.byteLength;
      const tableAt = facesAt + facesBytes;
      let dataAt = tableAt + tableBytes;
      const size = dataAt + events.reduce((sum, entry) => sum + entry.persons.reduce((s, p) => s + p.byteLength, 0) + (entry.picture === undefined ? 0 : align4(entry.picture.byteLength)), 0);
      const out = new Uint8Array(size);
      const view = new DataView(out.buffer);
      out.set(new TextEncoder().encode(TAKE_MAGIC), 0);
      view.setUint32(8, headerBytes.byteLength, true);
      out.set(headerBytes, 12);
      out.set(new Uint8Array(faces.buffer, faces.byteOffset, faces.byteLength), facesAt);
      for (const [index, entry] of events.entries()) {
        const row = tableAt + index * TAKE_EVENT_BYTES;
        const dataOffset = dataAt;
        for (const person of entry.persons) {
          out.set(person, dataAt);
          dataAt += person.byteLength;
        }
        const dataBytes = dataAt - dataOffset;
        const pictureOffset = entry.picture === undefined ? 0 : dataAt;
        if (entry.picture !== undefined) {
          out.set(entry.picture, dataAt);
          dataAt += align4(entry.picture.byteLength);
        }
        view.setFloat64(row, entry.at, true);
        view.setUint32(row + 8, entry.kind, true);
        view.setUint32(row + 12, entry.persons.length, true);
        view.setUint32(row + 16, dataOffset, true);
        view.setUint32(row + 20, dataBytes, true);
        view.setUint32(row + 24, pictureOffset, true);
        view.setUint32(row + 28, entry.picture?.byteLength ?? 0, true);
        view.setFloat64(row + 32, entry.frameId ?? Number.NaN, true);
        view.setFloat64(row + 40, entry.sourceTs ?? Number.NaN, true);
      }
      return out;
    },
  };
}

/** Reads a take. Throws {@link TakeFormatError}, naming what does not add up. */
export function readTake(bytes: Uint8Array): BodyTake {
  if (bytes.byteLength < 12 || new TextDecoder().decode(bytes.subarray(0, 8)) !== TAKE_MAGIC) {
    throw new TakeFormatError("not a Loom take (it does not start with LOOMTAKE)");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerBytes = view.getUint32(8, true);
  if (12 + headerBytes > bytes.byteLength) throw new TakeFormatError(`a header of ${headerBytes} bytes in a file of ${bytes.byteLength}`);
  let header: TakeHeader;
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerBytes))) as TakeHeader;
  } catch {
    throw new TakeFormatError("a header that is not JSON");
  }
  if (header.format !== "loomtake" || header.version !== TAKE_VERSION) {
    throw new TakeFormatError(`format ${String(header.format)} version ${String(header.version)}; this build reads loomtake version ${TAKE_VERSION}`);
  }
  const [facesAt, facesBytes] = header.faces;
  const [tableAt, tableBytes] = header.table;
  if (facesAt + facesBytes > bytes.byteLength || tableAt + tableBytes > bytes.byteLength || tableBytes !== header.events * TAKE_EVENT_BYTES) {
    throw new TakeFormatError("sections that do not fit the file (it may be cut short)");
  }
  const faces = new Uint32Array(bytes.slice(facesAt, facesAt + facesBytes).buffer);
  const events: TakeEvent[] = [];
  for (let index = 0; index < header.events; index += 1) {
    const row = tableAt + index * TAKE_EVENT_BYTES;
    const event: TakeEvent = {
      at: view.getFloat64(row, true),
      kind: view.getUint32(row + 8, true),
      persons: view.getUint32(row + 12, true),
      dataOffset: view.getUint32(row + 16, true),
      dataBytes: view.getUint32(row + 20, true),
      pictureOffset: view.getUint32(row + 24, true),
      pictureBytes: view.getUint32(row + 28, true),
      ...(Number.isNaN(view.getFloat64(row + 32, true)) ? {} : { frameId: view.getFloat64(row + 32, true) }),
      ...(Number.isNaN(view.getFloat64(row + 40, true)) ? {} : { sourceTs: view.getFloat64(row + 40, true) }),
    };
    if (event.dataOffset + event.dataBytes > bytes.byteLength || event.pictureOffset + event.pictureBytes > bytes.byteLength) {
      throw new TakeFormatError(`event ${index} points past the end of the file (it may be cut short)`);
    }
    events.push(event);
  }
  const { joints, vertices } = header;
  const count = (joints + vertices) * 3;
  const arrayBytes = align4(header.encoding === "int16" ? count * 2 : count * 4);
  const personBytes = PERSON_HEADER_BYTES + joints * 8 + arrayBytes;

  const personAt = (index: number, slot: number): number => {
    const event = events[index];
    if (event === undefined || event.kind !== TAKE_FRAME) throw new TakeFormatError(`event ${index} is not a frame`);
    return event.dataOffset + slot * personBytes;
  };
  const readPerson = (at: number): TakePerson => ({
    trackId: (view.getUint32(at, true) & 1) === 1 ? view.getInt32(at + 4, true) : undefined,
    score: view.getFloat32(at + 8, true),
    step: view.getFloat32(at + 12, true),
    origin: [view.getFloat32(at + 16, true), view.getFloat32(at + 20, true), view.getFloat32(at + 24, true)],
    bbox: [view.getFloat32(at + 28, true), view.getFloat32(at + 32, true), view.getFloat32(at + 36, true), view.getFloat32(at + 40, true)],
    joints2d: new Float32Array(bytes.slice(at + PERSON_HEADER_BYTES, at + PERSON_HEADER_BYTES + joints * 8).buffer),
  });

  return {
    header,
    ready: { faces, family: header.family, coordinates: header.coordinates },
    events,
    persons(index) {
      return Array.from({ length: (events[index] as TakeEvent).persons }, (_, slot) => readPerson(personAt(index, slot)));
    },
    frame(index) {
      const event = events[index] as TakeEvent;
      const buffer = new ArrayBuffer(event.persons * count * 4);
      const posed = new Float32Array(buffer);
      const persons: HmrPerson[] = [];
      for (let slot = 0; slot < event.persons; slot += 1) {
        const at = personAt(index, slot);
        const person = readPerson(at);
        const arrays = at + PERSON_HEADER_BYTES + joints * 8;
        const base = slot * count;
        if (header.encoding === "f32") {
          posed.set(new Float32Array(bytes.slice(arrays, arrays + count * 4).buffer), base);
        } else {
          for (let item = 0; item < count; item += 1) {
            posed[base + item] = (person.origin[item % 3] as number) + view.getInt16(arrays + item * 2, true) * person.step;
          }
        }
        persons.push({ trackId: person.trackId, score: person.score, joints, vertices, posedOffset: base * 4, bbox: person.bbox });
      }
      return {
        buffer,
        coordinates: header.coordinates,
        persons,
        ...(event.frameId === undefined ? {} : { frameId: event.frameId }),
        ...(event.sourceTs === undefined ? {} : { sourceTs: event.sourceTs }),
      };
    },
    picture(index) {
      const event = events[index] as TakeEvent;
      return event.pictureBytes === 0 ? undefined : bytes.subarray(event.pictureOffset, event.pictureOffset + event.pictureBytes);
    },
  };
}

/** The facts a Body Mesh In playing this take is sized by (its Vertices, Triangles, Joints). */
export function takeFacts(take: BodyTake): { readonly vertices: number; readonly triangles: number; readonly joints: string } {
  const { vertices, joints, triangles, family } = take.header;
  return { vertices, triangles, joints: formatHmrJointTable(hmrJointNames(family, joints), joints) };
}

/** One Body Mesh In whose Source is Take: what a host reads, measures and feeds. */
export interface BodyTakeRequest {
  readonly nodeId: string;
  readonly label: string;
  readonly file: string;
  readonly selection: BodySelection;
  readonly playout: PlayoutSettings;
  readonly timing: TakeTiming;
}

/** Every Body Mesh In in `nodes` whose Source is Take, by id, with its parameters read. */
export function bodyTakeRequests(nodes: Readonly<Record<string, { readonly id: string; readonly type: string; readonly label?: string | undefined; readonly parameters: Readonly<Record<string, unknown>> }>>): BodyTakeRequest[] {
  const requests: BodyTakeRequest[] = [];
  for (const node of Object.values(nodes)) {
    if (node.type !== "bodyMeshIn") continue;
    const read = (key: string): unknown => storedStaticValue(node.parameters[key] as StoredParameter | undefined);
    if (read("source") !== "take") continue;
    const file = read("take");
    const parameters = Object.fromEntries(
      ["person", "personIndex", "trackId", "interpolate", "delay", "smoothing", "minCutoff", "beta", "dCutoff", "absentAfter", "takeSpeed", "takeOffset", "takeLoop"].map((key) => [key, read(key)]),
    );
    requests.push({
      nodeId: node.id,
      label: node.label ?? node.id,
      file: typeof file === "string" ? file.trim() : "",
      selection: selectionFromParameters(parameters),
      playout: playoutFromParameters(parameters),
      timing: takeTimingFromParameters(parameters),
    });
  }
  return requests.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
}

/** Body Mesh In's Take Speed, Take Offset and Take Loop. */
export interface TakeTiming {
  readonly speed: number;
  /** Take time at absTime 0, seconds. */
  readonly offsetSeconds: number;
  readonly loop: boolean;
}

/** A node's take timing from its parameters. */
export function takeTimingFromParameters(parameters: Readonly<Record<string, unknown>>): TakeTiming {
  const speed = parameters["takeSpeed"];
  const offset = parameters["takeOffset"];
  return {
    speed: typeof speed === "number" && Number.isFinite(speed) ? speed : 1,
    offsetSeconds: typeof offset === "number" && Number.isFinite(offset) ? offset : 0,
    loop: parameters["takeLoop"] !== false,
  };
}

/** Where in the take (ms) the absolute clock stands, and on which lap. */
export function takeTimeAt(absTimeSeconds: number, timing: TakeTiming, durationMs: number): { readonly lap: number; readonly ms: number } {
  const ms = (absTimeSeconds * timing.speed + timing.offsetSeconds) * 1000;
  if (!timing.loop || !(durationMs > 0)) return { lap: 0, ms };
  const lap = Math.floor(ms / durationMs);
  return { lap, ms: ms - lap * durationMs };
}

export interface TakePlayer {
  readonly take: BodyTake;
  /** Replays the take up to `ms` on lap `lap`: forward from where it stands, from the start after a lap or a step back. */
  seek(lap: number, ms: number): void;
  /** The session the take feeds (replaced when the take starts again). */
  session(): HmrBodySession;
  select(selection: BodySelection): void;
  configure(playout: PlayoutSettings): void;
  /** The take's six feeds for a rendered frame: its absolute clock is the take's. Frame ids never repeat across laps. */
  feeds(timing: () => TakeTiming): Record<BodySourceKey, (frame?: object) => BodyFeed | undefined>;
  /**
   * The take event whose camera picture a frame at `absTimeSeconds` shows: the nearer of the
   * two samples the playout mixes there (the one it holds, when it holds one). Undefined
   * before the first sample.
   */
  pictureAt(absTimeSeconds: number, timing: TakeTiming): number | undefined;
  /** The channels at the time last sought, generation and frames counted across laps. T2030b: `placement` as the session's. */
  channels(placement?: BodyPlacement): BodyChannels;
  /**
   * T1927b — the channels of a rendered frame: the take sought to the frame's absolute clock and
   * presented there, as the feeds answer that frame, so a value graph that reads them before the
   * frame renders reads the pose the frame draws. With no frame, as last sought.
   */
  channelsFor(frame: object | undefined, timing: TakeTiming, placement?: BodyPlacement): BodyChannels;
  /** T2028b: the node lets go: the player leaves its replay (a deck's other players go on). */
  release(): void;
}

/** The absolute clock (s) a take's feeds and channels read off a rendered frame. */
const frameSeconds = (frame: object): number => {
  const clock = frame as { absTimeSeconds?: number; timeSeconds?: number };
  return clock.absTimeSeconds ?? clock.timeSeconds ?? 0;
};

/**
 * Plays a take through a body session (`hmr-studio.ts`), the session the socket feeds live.
 * Each event is handed over at its recorded arrival time, on the session's clock, so the
 * cadence lock, the playout's delay and every discontinuity are what they were live.
 *
 * One player alone on its take. Nodes that play one file come from one {@link createTakeDeck}.
 */
export function createTakePlayer(take: BodyTake, options: { readonly selection?: BodySelection; readonly playout?: PlayoutSettings } = {}): TakePlayer {
  return createTakeDeck(take).attach(options);
}

/**
 * T2028b — ONE TAKE, ONE REPLAY PER TIMING: what a stream is to the nodes on one address, for
 * the nodes that play one file. Players asked for the same Take Speed, Take Offset and Take Loop
 * share a replay: each event is decoded once and handed to every player's session at the one
 * recorded time. A player asked for another timing is another replay of the same bytes.
 *
 * A replay owns the slot table its players read (`body-slots.ts`), as a stream does: Person By
 * Index k is slot k of the replay, so two nodes on one take at one timing show two people.
 */
export interface TakeDeck {
  readonly take: BodyTake;
  /**
   * A node's player on the take. `release()` it when the node lets go. `timing` is the node's
   * Take Speed, Offset and Loop as it stands: given, the player joins that timing's replay NOW,
   * before any frame is asked for, so the first frame a host renders already has every node of
   * the timing on one slot table (a frame stays a function of its time, however it was reached).
   */
  attach(options?: { readonly selection?: BodySelection; readonly playout?: PlayoutSettings; readonly timing?: TakeTiming }): TakePlayer;
  /** Replays running now: one per timing in use. */
  replays(): number;
}

const decks = new WeakMap<BodyTake, TakeDeck>();

/** The one deck of a take a host has read: every node that plays that file asks here. */
export function takeDeckFor(take: BodyTake): TakeDeck {
  let deck = decks.get(take);
  if (deck === undefined) {
    deck = createTakeDeck(take);
    decks.set(take, deck);
  }
  return deck;
}

/** One pass through the take's events, at one timing, feeding every view on it. */
interface TakeReplay {
  /** `speed|offset|loop` once a view has asked with a timing; undefined while only sought by hand. */
  key: string | undefined;
  clock: number;
  next: number;
  lap: number;
  at: number;
  views: TakeView[];
  /** Who each slot holds at this point of the replay; new whenever the replay starts again. */
  table: BodySlotTable;
}

/** One node's player: its own session (person, ring, playout, reference) on a shared replay. */
interface TakeView {
  selection: BodySelection | undefined;
  playout: PlayoutSettings | undefined;
  replay: TakeReplay;
  session: HmrBodySession;
  /** Rises by one each time the session starts again; the feeds' ids carry it. */
  starts: number;
  /** The take event each of the session's samples came from, by its seq. */
  readonly sampleEvents: Map<number, number>;
}

const timingKey = (timing: TakeTiming): string => `${timing.speed}|${timing.offsetSeconds}|${timing.loop}`;

export function createTakeDeck(take: BodyTake): TakeDeck {
  const replays: TakeReplay[] = [];

  /** A replay's table, told the take's model family as a stream's is by `ready`. */
  const tableOf = (): BodySlotTable => {
    const table = createBodySlotTable(0);
    table.model(take.ready.family);
    return table;
  };

  const fresh = (view: TakeView): HmrBodySession => {
    const made = createHmrBodySession({
      now: () => view.replay.clock,
      slots: view.replay.table,
      ...(view.selection === undefined ? {} : { selection: view.selection }),
      ...(view.playout === undefined ? {} : { playout: view.playout }),
    });
    made.ready(take.ready);
    return made;
  };

  const restart = (replay: TakeReplay): void => {
    replay.next = 0;
    replay.table = tableOf();
    for (const view of replay.views) {
      view.session = fresh(view);
      view.starts += 1;
      view.sampleEvents.clear();
    }
  };

  const seek = (replay: TakeReplay, toLap: number, ms: number): void => {
    if (toLap !== replay.lap || ms < replay.at) {
      restart(replay);
      replay.lap = toLap;
    }
    replay.at = ms;
    while (replay.next < take.events.length && (take.events[replay.next] as TakeEvent).at <= ms) {
      const index = replay.next;
      const event = take.events[index] as TakeEvent;
      replay.clock = event.at;
      if (event.kind === TAKE_FRAME) {
        // Decoded once, whoever plays it: each view's session copies only its own person out.
        const frame = take.frame(index);
        // The table first, sized by the highest slot any player reads, then each player's session.
        let people = 0;
        for (const view of replay.views) {
          const asked = view.session.selection();
          if (asked.by === "index") people = Math.max(people, asked.index + 1);
        }
        replay.table.resize(people);
        replay.table.frame(frame, event.at, (slot) => periodOf(replay, slot));
        for (const view of replay.views) {
          const session = view.session;
          const before = session.newest()?.frameId;
          session.frame(frame, event.at);
          const after = session.newest()?.frameId;
          if (after !== undefined && after !== before) {
            // T1995b: a bridge the session kept before the sample holds the pose held on screen:
            // the picture of the sample held.
            const held = before === undefined ? undefined : view.sampleEvents.get(before);
            for (let bridge = (before ?? 0) + 1; bridge < after && held !== undefined; bridge += 1) view.sampleEvents.set(bridge, held);
            view.sampleEvents.set(after, index);
          }
        }
      } else if (event.kind === TAKE_EMPTY) {
        replay.table.stall();
        for (const view of replay.views) view.session.empty();
      } else if (event.kind === TAKE_OPEN) for (const view of replay.views) view.session.connected(true);
      else if (event.kind === TAKE_CLOSED) {
        replay.table.stall();
        for (const view of replay.views) view.session.connected(false);
      }
      replay.next += 1;
    }
    replay.clock = ms;
  };

  /** The fitted period as the slot's own player knows it; with none (or none fitted yet), as any player does. */
  const periodOf = (replay: TakeReplay, slot: number): number | undefined => {
    let any: number | undefined;
    for (const view of replay.views) {
      const period = view.session.period();
      if (period === undefined) continue;
      const asked = view.session.selection();
      if (asked.by === "index" && asked.index === slot) return period;
      any ??= period;
    }
    return any;
  };

  const leave = (view: TakeView): void => {
    const from = view.replay;
    from.views = from.views.filter((entry) => entry !== view);
    if (from.views.length === 0) replays.splice(replays.indexOf(from), 1);
  };

  /**
   * Puts `view` on the replay of `timing`. A view alone on its replay keeps it (the seek decides
   * whether the take starts again, as it always did). One that joins another's replay, or leaves
   * a shared one, starts that replay again: its fresh session must hear the take from its start,
   * and a frame stays a function of its time.
   */
  const timed = (view: TakeView, timing: TakeTiming): TakeReplay => {
    const key = timingKey(timing);
    const from = view.replay;
    if (from.key === key) return from;
    const target = replays.find((replay) => replay !== from && replay.key === key);
    if (target === undefined && from.views.length === 1) {
      from.key = key;
      return from;
    }
    leave(view);
    const to = target ?? { key, clock: 0, next: 0, lap: 0, at: Number.NEGATIVE_INFINITY, views: [], table: tableOf() };
    if (target === undefined) replays.push(to);
    to.views.push(view);
    view.replay = to;
    restart(to);
    return to;
  };

  /**
   * A feed whose frame id rises whenever the session's does, and whenever the session starts
   * again: a restarted session counts from 1, and an id the backend last took would be skipped.
   */
  const stable = (view: TakeView, read: () => BodyFeed | undefined): (() => BodyFeed | undefined) => {
    let id = 0;
    let last: { readonly start: number; readonly frameId: number } | undefined;
    return () => {
      const inner = read();
      if (inner === undefined) return undefined;
      if (last === undefined || last.start !== view.starts || last.frameId !== inner.frameId) {
        id += 1;
        last = { start: view.starts, frameId: inner.frameId };
      }
      return { frameId: id, bytes: inner.bytes };
    };
  };

  const attach: TakeDeck["attach"] = (options = {}) => {
    const replay: TakeReplay = { key: undefined, clock: 0, next: 0, lap: 0, at: Number.NEGATIVE_INFINITY, views: [], table: tableOf() };
    const view: TakeView = {
      selection: options.selection,
      playout: options.playout,
      replay,
      session: undefined as unknown as HmrBodySession,
      starts: 0,
      sampleEvents: new Map(),
    };
    view.session = fresh(view);
    replay.views.push(view);
    replays.push(replay);
    if (options.timing !== undefined) timed(view, options.timing);

    const channels = (placement?: BodyPlacement): BodyChannels => {
      const live = view.session.channels(placement);
      // A lap counts on from the last: a network that resets on generation resets at the loop.
      const perLap = take.header.events + 1;
      const lap = view.replay.lap;
      return { ...live, generation: live.generation + lap * perLap, frames: live.frames + lap * take.header.frames };
    };

    /** The take at `absTimeSeconds` under `timing`, on the replay that timing shares. */
    const sought = (absTimeSeconds: number, timing: TakeTiming): number => {
      const time = takeTimeAt(absTimeSeconds, timing, take.header.durationMs);
      seek(timed(view, timing), time.lap, time.ms);
      return time.ms;
    };

    return {
      take,
      seek: (lap, ms) => seek(view.replay, lap, ms),
      pictureAt(absTimeSeconds, timing) {
        // Sought first: a seek may start the session again.
        const ms = sought(absTimeSeconds, timing);
        const shown = view.session.present(ms);
        if (shown === undefined) return undefined;
        return view.sampleEvents.get((shown.weight < 0.5 ? shown.from : shown.to).seq);
      },
      session: () => view.session,
      select(next) {
        view.selection = next;
        view.session.select(next);
      },
      configure(next) {
        // T1996b: the filter's state is the samples before; a frame stays a function of its time
        // only if a change of Smoothing replays the take from its start under the new settings.
        const refilter = !sameSmoothing(view.playout?.smoothing, next.smoothing);
        view.playout = next;
        if (refilter) restart(view.replay);
        else view.session.configure(next);
      },
      feeds(timing) {
        let shownFor: object | undefined;
        const present = (frame: object | undefined): void => {
          if (frame !== undefined && frame === shownFor) return;
          shownFor = frame;
          const ms = sought(frame === undefined ? 0 : frameSeconds(frame), timing());
          view.session.present(ms);
        };
        const slot0 = stable(view, () => view.session.feeds.slot(0));
        const slot1 = stable(view, () => view.session.feeds.slot(1));
        const selector = stable(view, () => view.session.feeds.selector());
        const reference = stable(view, () => view.session.reference());
        const indices = stable(view, () => view.session.indices());
        const adjacency = stable(view, () => view.session.adjacency());
        return {
          slot0: (frame) => (present(frame), slot0()),
          slot1: (frame) => (present(frame), slot1()),
          selector: (frame) => (present(frame), selector()),
          reference: (frame) => (present(frame), reference()),
          indices: (frame) => (present(frame), indices()),
          adjacency: (frame) => (present(frame), adjacency()),
        };
      },
      channels,
      channelsFor(frame, timing, placement) {
        if (frame !== undefined) {
          const ms = sought(frameSeconds(frame), timing);
          view.session.present(ms);
        }
        return channels(placement);
      },
      release: () => leave(view),
    };
  };

  return { take, attach, replays: () => replays.length };
}
