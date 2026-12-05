/**
 * T1891b — HMR STUDIO'S BRIDGE, as read on 2026-12-01 (`hmr_studio/server.py` `ws_handler`,
 * `hmr_studio/model.py` `encode_mesh`). Pure: no socket, no clock. The client that speaks it
 * is `hmr-studio.ts`; the node that draws what it delivers is `bodyMeshIn`.
 *
 * - `{"type":"model"}` is answered once with `ready`: the triangles as a flat index list
 *   (`faces`), the model `family`, the `coordinates` frame. No vertex count, no joint names.
 * - `{"type":"depth-step","coordinates":"studio-y-up"}` is a PULL (T1922b: `"preview": true` asks
 *   for the camera picture too, a JPEG after the floats): one binary frame, or the text
 *   `{"type":"depth-empty"}` when nothing new came within half a second. The binary frame is
 *   `[u32 LE headerLength][JSON header, space-padded to 4 bytes][per person: f32 joints2d J×2,
 *   joints3d J×3, vertices V×3]`, then an optional preview JPEG (`previewBytes`). Since
 *   hmr-studio 46fcb84 the header carries `frameId` (the source frame's number) and `ts` (its
 *   time on HMR Studio's own clock, seconds); an older HMR Studio sends neither.
 * - `studio-y-up` is right, up, minus forward, metres, floor at y = 0.
 * - T2028b: `ready` carries the mesh options in force as `meshOptions` (`maxPersons`,
 *   `detectorStride`, `smoothing`, …). `{"type":"mesh-options","options":{…}}` sets them and is
 *   answered `{"type":"mesh-configured","options":{…}}` or
 *   `{"type":"error","request":"mesh-options","message":…}`. As read on 2026-12-04 `options` is
 *   the COMPLETE set (a key left out returns to its default), so Loom always sends back the
 *   whole set it was told, with one number changed: that is right whether the sender replaces
 *   the set or patches it. A rig replay answers nothing.
 */

/** The address a Body Mesh In dials unless told otherwise: HMR Studio's default port. */
export const HMR_STUDIO_BRIDGE_URL = "ws://localhost:8785/bridge";

/** The frame Loom asks for: right, up, minus forward, metres, floor at y = 0. */
export const HMR_STUDIO_COORDINATES = "studio-y-up";

/**
 * MHR70's joints, in the order the stream carries them: InstantHMR's
 * `instanthmr/skeleton.py` `JOINT_NAMES` (body landmarks, then hands, then olecranon,
 * cubital fossa, acromion, neck). The ready message does not carry them, so they are a fact
 * of the model family, used when the stream says `instanthmr` and carries 70 joints.
 */
export const MHR70_JOINT_NAMES: readonly string[] = [
  "nose", "left_eye", "right_eye", "left_ear", "right_ear",
  "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_hip", "right_hip",
  "left_knee", "right_knee", "left_ankle", "right_ankle",
  "left_big_toe_tip", "left_small_toe_tip", "left_heel",
  "right_big_toe_tip", "right_small_toe_tip", "right_heel",
  "right_thumb_tip", "right_thumb_first_joint", "right_thumb_second_joint", "right_thumb_third_joint",
  "right_index_tip", "right_index_first_joint", "right_index_second_joint", "right_index_third_joint",
  "right_middle_tip", "right_middle_first_joint", "right_middle_second_joint", "right_middle_third_joint",
  "right_ring_tip", "right_ring_first_joint", "right_ring_second_joint", "right_ring_third_joint",
  "right_pinky_tip", "right_pinky_first_joint", "right_pinky_second_joint", "right_pinky_third_joint",
  "right_wrist",
  "left_thumb_tip", "left_thumb_first_joint", "left_thumb_second_joint", "left_thumb_third_joint",
  "left_index_tip", "left_index_first_joint", "left_index_second_joint", "left_index_third_joint",
  "left_middle_tip", "left_middle_first_joint", "left_middle_second_joint", "left_middle_third_joint",
  "left_ring_tip", "left_ring_first_joint", "left_ring_second_joint", "left_ring_third_joint",
  "left_pinky_tip", "left_pinky_first_joint", "left_pinky_second_joint", "left_pinky_third_joint",
  "left_wrist",
  "left_olecranon", "right_olecranon", "left_cubital_fossa", "right_cubital_fossa",
  "left_acromion", "right_acromion", "neck",
];

/** The joint names a stream of `family` with `count` joints carries, or null when unknown. */
export function hmrJointNames(family: string, count: number): readonly string[] | null {
  return family === "instanthmr" && count === MHR70_JOINT_NAMES.length ? MHR70_JOINT_NAMES : null;
}

/** The joint table as the node stores it: `index:name`, space-separated (Mesh File In's form). */
export function formatHmrJointTable(names: readonly string[] | null, count: number): string {
  return Array.from({ length: count }, (_, index) => `${index}:${names?.[index] ?? `joint${index}`}`).join(" ");
}

export class HmrProtocolError extends Error {
  override readonly name = "HmrProtocolError";
}

export interface HmrReady {
  readonly faces: Uint32Array;
  readonly family: string;
  readonly coordinates: string;
  /** T2028b: the sender's mesh options in force, whole and as sent; absent from a sender that does not report them. */
  readonly meshOptions?: Readonly<Record<string, unknown>>;
}

/** The options a `ready` or a `mesh-configured` carries, when it carries an object of them. */
export function readHmrMeshOptions(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** How many people a sender with these options sends at most, when they say. */
export function hmrMaxPersons(options: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const most = options?.["maxPersons"];
  return typeof most === "number" && Number.isFinite(most) ? most : undefined;
}

/** A text message, read to its `type`. Throws {@link HmrProtocolError} on text that is not a typed JSON object. */
export function parseHmrText(text: string): { readonly type: string; readonly message: Record<string, unknown> } {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    throw new HmrProtocolError(`a text message that is not JSON: ${text.slice(0, 80)}`);
  }
  if (typeof message !== "object" || message === null || typeof (message as { type?: unknown }).type !== "string") {
    throw new HmrProtocolError(`a text message with no type: ${text.slice(0, 80)}`);
  }
  return { type: (message as { type: string }).type, message: message as Record<string, unknown> };
}

export function readHmrReady(message: Readonly<Record<string, unknown>>): HmrReady {
  const faces = message["faces"];
  if (!Array.isArray(faces) || faces.length === 0 || faces.length % 3 !== 0) {
    throw new HmrProtocolError(`ready carries no triangles (faces: ${Array.isArray(faces) ? faces.length : typeof faces}); the model answers mesh frames only when its task is "mesh"`);
  }
  const indices = new Uint32Array(faces.length);
  for (let corner = 0; corner < faces.length; corner += 1) {
    const value = faces[corner];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new HmrProtocolError(`ready's face ${Math.floor(corner / 3)} has a corner that is not a vertex number: ${String(value)}`);
    }
    indices[corner] = value;
  }
  return {
    faces: indices,
    family: typeof message["family"] === "string" ? message["family"] : "",
    coordinates: typeof message["coordinates"] === "string" ? message["coordinates"] : "",
    ...(readHmrMeshOptions(message["meshOptions"]) === undefined ? {} : { meshOptions: readHmrMeshOptions(message["meshOptions"]) as Readonly<Record<string, unknown>> }),
  };
}

export interface HmrPerson {
  readonly trackId: number | undefined;
  readonly score: number;
  readonly joints: number;
  readonly vertices: number;
  /** Byte offset in the frame of this person's joints3d, which the vertices follow at once. */
  readonly posedOffset: number;
  /** T1922b: byte offset of the joints in the camera picture (J × 2 f32, fractions of its size); absent in a frame rebuilt from a take. */
  readonly joints2dOffset?: number;
  /** T1922b: the detector's box, x0 y0 x1 y1 as fractions of the picture's size. */
  readonly bbox?: readonly [number, number, number, number];
}

export interface HmrMeshFrame {
  readonly buffer: ArrayBuffer;
  readonly coordinates: string;
  readonly persons: readonly HmrPerson[];
  /** T1922b: the camera picture as a JPEG, when the pull asked for it (`preview: true`). */
  readonly preview?: Uint8Array;
  /** T1922b: HMR Studio's frame number (steps by 1 a source frame; absent from an older HMR Studio). */
  readonly frameId?: number;
  /** T1922b: the frame's time on HMR Studio's own clock, seconds (not the page's clock: use differences). */
  readonly sourceTs?: number;
  /** T2032b: what the sender says about when it made the frame, when it says it ({@link HMR_FRAME_TIMING_FIELDS}). */
  readonly timing?: HmrFrameTiming;
}

/**
 * T2032b — THE SENDER'S OWN TIMING OF A FRAME, read from its header when it is there: the
 * top-level `timing` object HMR Studio writes since its PR #12 (as told on 2026-12-05, not
 * read from its source here). Every field is optional: a replay has no capture time, a rig
 * packet no send time, an older HMR Studio none of them. The names and units live in THIS
 * table and nowhere else: `key` is the header's name, `toMs` what its number is multiplied
 * by to give milliseconds. The three times are Unix epoch seconds on the sender's wall clock.
 */
export const HMR_FRAME_TIMING_KEY = "timing";
export const HMR_FRAME_TIMING_FIELDS = {
  /** When the camera server built the frame. Absent on a replay. */
  captureMs: { key: "captureTs", toMs: 1000 },
  /** Capture to HMR Studio picking the frame up, as it measured it. */
  pickupMs: { key: "ageMs", toMs: 1 },
  /** When HMR Studio finished the frame. */
  doneMs: { key: "doneTs", toMs: 1000 },
  /** What HMR Studio spent computing the frame, in all. */
  computeMs: { key: "computeMs", toMs: 1 },
  /** Written just before the socket send (mesh frames only). */
  sentMs: { key: "sentTs", toMs: 1000 },
} as const;

export type HmrFrameTiming = { readonly [Name in keyof typeof HMR_FRAME_TIMING_FIELDS]?: number };

/** The timing fields a header carries, in milliseconds; undefined when it carries none. */
export function readHmrFrameTiming(header: Readonly<Record<string, unknown>>): HmrFrameTiming | undefined {
  const sent = header[HMR_FRAME_TIMING_KEY];
  if (sent === null || typeof sent !== "object") return undefined;
  const timing: { -readonly [Name in keyof HmrFrameTiming]: number } = {};
  for (const name of Object.keys(HMR_FRAME_TIMING_FIELDS) as Array<keyof typeof HMR_FRAME_TIMING_FIELDS>) {
    const { key, toMs } = HMR_FRAME_TIMING_FIELDS[name];
    const value = (sent as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) timing[name] = value * toMs;
  }
  return Object.keys(timing).length === 0 ? undefined : timing;
}

/** One binary `depth-step` answer, read. Throws {@link HmrProtocolError} on a frame that does not add up. */
export function parseHmrMeshFrame(buffer: ArrayBuffer): HmrMeshFrame {
  if (buffer.byteLength < 4) throw new HmrProtocolError(`a binary frame of ${buffer.byteLength} bytes`);
  const headerLength = new DataView(buffer).getUint32(0, true);
  if (4 + headerLength > buffer.byteLength) {
    throw new HmrProtocolError(`a frame header of ${headerLength} bytes in a frame of ${buffer.byteLength}`);
  }
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)));
  } catch {
    throw new HmrProtocolError("a frame header that is not JSON");
  }
  const meta = header as { mesh?: unknown; coordinates?: unknown; persons?: unknown; frameId?: unknown; ts?: unknown };
  if (meta.mesh !== true || !Array.isArray(meta.persons)) {
    throw new HmrProtocolError("a binary frame that is not a mesh frame (no mesh: true and persons)");
  }
  let cursor = 4 + headerLength;
  if (cursor % 4 !== 0) throw new HmrProtocolError(`a frame header that leaves the floats unaligned (${headerLength} bytes)`);
  const persons: HmrPerson[] = [];
  for (const entry of meta.persons as Array<Record<string, unknown>>) {
    const joints = entry["joints"];
    const vertices = entry["vertices"];
    if (typeof joints !== "number" || typeof vertices !== "number" || !Number.isInteger(joints) || !Number.isInteger(vertices) || joints < 0 || vertices < 0) {
      throw new HmrProtocolError("a person without whole joint and vertex counts");
    }
    const posedOffset = cursor + joints * 2 * 4;
    cursor = posedOffset + (joints * 3 + vertices * 3) * 4;
    if (cursor > buffer.byteLength) {
      throw new HmrProtocolError(`person ${persons.length} needs ${cursor} bytes and the frame holds ${buffer.byteLength}`);
    }
    const trackId = entry["trackId"];
    const score = entry["score"];
    const bbox = entry["bbox"];
    persons.push({
      trackId: typeof trackId === "number" ? trackId : undefined,
      score: typeof score === "number" ? score : 0,
      joints,
      vertices,
      posedOffset,
      joints2dOffset: posedOffset - joints * 2 * 4,
      ...(Array.isArray(bbox) && bbox.length === 4 && bbox.every((value) => typeof value === "number")
        ? { bbox: bbox as unknown as [number, number, number, number] }
        : {}),
    });
  }
  const previewBytes = (meta as { previewBytes?: unknown }).previewBytes;
  let preview: Uint8Array | undefined;
  if (typeof previewBytes === "number" && previewBytes > 0) {
    if (cursor + previewBytes > buffer.byteLength) {
      throw new HmrProtocolError(`a picture of ${previewBytes} bytes after byte ${cursor} in a frame of ${buffer.byteLength}`);
    }
    preview = new Uint8Array(buffer, cursor, previewBytes);
  }
  const timing = readHmrFrameTiming(header as Record<string, unknown>);
  return {
    buffer,
    coordinates: typeof meta.coordinates === "string" ? meta.coordinates : "",
    persons,
    ...(preview === undefined ? {} : { preview }),
    ...(typeof meta.frameId === "number" && Number.isFinite(meta.frameId) ? { frameId: meta.frameId } : {}),
    ...(typeof meta.ts === "number" && Number.isFinite(meta.ts) ? { sourceTs: meta.ts } : {}),
    ...(timing === undefined ? {} : { timing }),
  };
}
