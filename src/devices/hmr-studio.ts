import {
  BODY_HEADER_BYTES,
  bodyAdjacency,
  bodySampleWords,
  writeBodyHeader,
} from "../points/body-stream.ts";
import {
  HMR_STUDIO_COORDINATES,
  HmrProtocolError,
  formatHmrJointTable,
  hmrJointNames,
  parseHmrMeshFrame,
  parseHmrText,
  readHmrReady,
  type HmrMeshFrame,
  type HmrReady,
} from "./hmr-studio-protocol.ts";

/**
 * T1891b — THE HMR STUDIO CLIENT: the socket, its pull loop and its clock, OUTSIDE the
 * graph. A Body Mesh In node reads four buffers this fills (`points/body-stream.ts`) and the
 * channels it reports; the node never sees a socket or a wall clock (§V44, §V182).
 *
 * Two halves. The SESSION is pure: it is told what arrived and when (an injected clock), and
 * it decides who is tracked, when the motion is discontinuous, when the reference is taken
 * and what the glide time is. The CLIENT owns the WebSocket: it asks for the model, pulls one
 * frame at a time (the bridge answers each `depth-step` with one frame or `depth-empty`), and
 * dials again a second after the socket closes. Both run in a browser tab, in the desktop app
 * and in Node (which has a global WebSocket).
 *
 * What the session counts, and why:
 *
 *  - `motion` rises when what is shown cannot be reached by moving: the first sample, a new
 *    track id, a person found again after a frame without them (or a `depth-empty`, or a
 *    closed socket), a change of the person asked for, a change of topology. The GPU snaps on
 *    it instead of gliding, so a simulation never sees a fake swing.
 *  - `generation` rises with `motion` and on every reference capture: what a network resets a
 *    simulation or a binding on. At most once per sample.
 *  - the glide time is the MEDIAN of the last {@link INTERVAL_WINDOW} arrival intervals within
 *    one motion run: a lost frame or a stall does not stretch it the way a mean would.
 */

/** Arrival intervals the glide time is the median of: about half a second at 30 Hz. */
export const INTERVAL_WINDOW = 15;

/** How long after a closed socket the client dials again. */
export const HMR_RETRY_MS = 1000;

export type BodySelection =
  | { readonly by: "index"; readonly index: number }
  | { readonly by: "track"; readonly trackId: number };

/** One fed buffer's newest bytes; `frameId` advances when they change (§V1025). */
export interface BodyFeed {
  readonly frameId: number;
  readonly bytes: Uint8Array;
}

/** What the stream measured: the node's compile-time facts. */
export interface BodyTopology {
  readonly vertices: number;
  readonly triangles: number;
  /** `index:name`, space-separated: the node's Joints fact. */
  readonly joints: string;
  readonly jointCount: number;
}

/** The numbers a network reads as `op('body_x').chan.<name>`. */
export interface BodyChannels {
  readonly connected: number;
  readonly persons: number;
  readonly tracked: number;
  readonly trackId: number;
  readonly score: number;
  readonly ageMs: number;
  readonly frames: number;
  readonly generation: number;
  readonly intervalMs: number;
}

export const BODY_CHANNEL_NAMES: readonly (keyof BodyChannels)[] = [
  "connected", "persons", "tracked", "trackId", "score", "ageMs", "frames", "generation", "intervalMs",
];

export interface HmrBodySession {
  /** The model's `ready`: its triangles. Same triangles again (a reconnect) changes nothing. */
  ready(ready: HmrReady): void;
  /** One mesh frame arrived. */
  frame(frame: HmrMeshFrame): void;
  /** `depth-empty`: nothing new within the bridge's half second. The person is held, stale. */
  empty(): void;
  /** The socket opened or closed. A close holds the person, stale. */
  connected(open: boolean): void;
  select(selection: BodySelection): void;
  /** Takes the next sample of the chosen person as the reference. */
  capture(): void;
  /** Something the stream sent that could not be used, as a sentence; cleared by the next good frame. */
  report(problem: string): void;
  topology(): BodyTopology | undefined;
  sample(): BodyFeed | undefined;
  reference(): BodyFeed | undefined;
  indices(): BodyFeed | undefined;
  adjacency(): BodyFeed | undefined;
  channels(): BodyChannels;
  problem(): string | undefined;
}

const sameSelection = (a: BodySelection, b: BodySelection): boolean =>
  a.by === b.by && (a.by === "index" ? a.index === (b as { index: number }).index : a.trackId === (b as { trackId: number }).trackId);

const sameIndices = (a: Uint32Array | undefined, b: Uint32Array): boolean => {
  if (a === undefined || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
};

function createHmrBodySession(options: { readonly now: () => number; readonly selection?: BodySelection }): HmrBodySession {
  const now = options.now;
  let selection: BodySelection = options.selection ?? { by: "index", index: 0 };
  let faces: Uint32Array | undefined;
  let family = "";
  let vertices = 0;
  let joints = 0;
  let jointNames: readonly string[] | null = null;
  let adjacency: Uint32Array | undefined;
  let topologyVersion = 0;
  let sampleBytes: Uint8Array | undefined;
  let referenceBytes: Uint8Array | undefined;
  let seq = 0;
  let captures = 0;
  let motion = 0;
  let generation = 0;
  let tracked = false;
  let mustSnap = true;
  let captureWanted = true;
  let lastTrackId: number | undefined;
  let score = 0;
  let persons = 0;
  let frames = 0;
  let open = false;
  let lastSampleAt: number | undefined;
  const intervals: number[] = [];
  let problem: string | undefined;

  const medianSeconds = (): number => {
    if (intervals.length === 0) return 0;
    const sorted = [...intervals].sort((a, b) => a - b);
    return (sorted[sorted.length >> 1] as number) / 1000;
  };

  const lose = (): void => {
    tracked = false;
  };

  /** A new vertex or joint count, or new triangles under a known count: everything per topology is rebuilt. */
  const retopologize = (nextVertices: number, nextJoints: number): boolean => {
    if (faces === undefined) return false;
    let table: Uint32Array;
    try {
      table = bodyAdjacency(faces, nextVertices);
    } catch (error) {
      problem = `The stream's triangles do not fit its ${nextVertices} vertices: ${error instanceof Error ? error.message : String(error)}.`;
      return false;
    }
    vertices = nextVertices;
    joints = nextJoints;
    jointNames = hmrJointNames(family, joints);
    adjacency = table;
    topologyVersion += 1;
    sampleBytes = new Uint8Array(bodySampleWords(vertices, joints) * 4);
    // `seq` and `captures` keep counting: they are the feeds' frame ids, and a count that
    // started again could meet the id a buffer last took and not be written.
    referenceBytes = undefined;
    captureWanted = true;
    mustSnap = true;
    return true;
  };

  /** The hips' midpoint when the joints are named, else the vertices' centroid. */
  const anchorOf = (posed: Float32Array): [number, number, number] => {
    const left = jointNames?.indexOf("left_hip") ?? -1;
    const right = jointNames?.indexOf("right_hip") ?? -1;
    if (left >= 0 && right >= 0) {
      return [0, 1, 2].map((axis) => ((posed[left * 3 + axis] as number) + (posed[right * 3 + axis] as number)) / 2) as [number, number, number];
    }
    const sum = [0, 0, 0];
    for (let vertex = 0; vertex < vertices; vertex += 1) {
      for (let axis = 0; axis < 3; axis += 1) sum[axis] = (sum[axis] as number) + (posed[(joints + vertex) * 3 + axis] as number);
    }
    return sum.map((value) => (vertices === 0 ? 0 : value / vertices)) as [number, number, number];
  };

  return {
    ready(ready) {
      if (sameIndices(faces, ready.faces) && ready.family === family) return;
      faces = ready.faces;
      family = ready.family;
      if (vertices > 0) retopologize(vertices, joints);
    },
    frame(frame) {
      frames += 1;
      persons = frame.persons.length;
      if (frame.coordinates !== "" && frame.coordinates !== HMR_STUDIO_COORDINATES) {
        problem = `The stream sends ${frame.coordinates} coordinates; Loom asked for ${HMR_STUDIO_COORDINATES}.`;
        return;
      }
      const wanted = selection;
      const person = wanted.by === "index"
        ? frame.persons[wanted.index]
        : frame.persons.find((candidate) => candidate.trackId === wanted.trackId);
      if (person === undefined) {
        lose();
        return;
      }
      if (faces === undefined) {
        problem = "A mesh frame arrived before the model's triangles (ready).";
        return;
      }
      if (person.vertices !== vertices || person.joints !== joints || adjacency === undefined) {
        if (!retopologize(person.vertices, person.joints)) return;
      }
      const discontinuous = mustSnap || !tracked || person.trackId !== lastTrackId;
      mustSnap = false;
      const at = now();
      if (!discontinuous && lastSampleAt !== undefined) {
        intervals.push(at - lastSampleAt);
        if (intervals.length > INTERVAL_WINDOW) intervals.shift();
      }
      lastSampleAt = at;
      tracked = true;
      lastTrackId = person.trackId;
      score = person.score;
      problem = undefined;
      if (discontinuous) {
        motion += 1;
        generation += 1;
      }
      const capturing = captureWanted;
      if (capturing && !discontinuous) generation += 1;
      seq += 1;
      const bytes = sampleBytes as Uint8Array;
      const posedBytes = (joints * 3 + vertices * 3) * 4;
      bytes.set(new Uint8Array(frame.buffer, person.posedOffset, posedBytes), BODY_HEADER_BYTES);
      const posed = new Float32Array(bytes.buffer, bytes.byteOffset + BODY_HEADER_BYTES, joints * 3 + vertices * 3);
      writeBodyHeader(bytes, { seq, motion, generation, interval: medianSeconds(), anchor: anchorOf(posed), vertices, joints });
      if (capturing) {
        captureWanted = false;
        captures += 1;
        referenceBytes = bytes.slice();
        new DataView(referenceBytes.buffer).setUint32(0, captures, true);
      }
    },
    empty() {
      lose();
    },
    connected(state) {
      open = state;
      if (!state) lose();
    },
    select(next) {
      if (sameSelection(selection, next)) return;
      selection = next;
      mustSnap = true;
    },
    capture() {
      captureWanted = true;
    },
    report(next) {
      problem = next;
    },
    topology() {
      if (faces === undefined || vertices === 0) return undefined;
      return { vertices, triangles: faces.length / 3, joints: formatHmrJointTable(jointNames, joints), jointCount: joints };
    },
    sample: () => (seq > 0 && sampleBytes !== undefined ? { frameId: seq, bytes: sampleBytes } : undefined),
    reference: () => (referenceBytes !== undefined ? { frameId: captures, bytes: referenceBytes } : undefined),
    indices: () =>
      faces !== undefined && adjacency !== undefined
        ? { frameId: topologyVersion, bytes: new Uint8Array(faces.buffer, faces.byteOffset, faces.byteLength) }
        : undefined,
    adjacency: () =>
      adjacency !== undefined ? { frameId: topologyVersion, bytes: new Uint8Array(adjacency.buffer, adjacency.byteOffset, adjacency.byteLength) } : undefined,
    channels: () => ({
      connected: open ? 1 : 0,
      persons,
      tracked: tracked ? 1 : 0,
      trackId: lastTrackId ?? -1,
      score,
      ageMs: lastSampleAt === undefined ? 0 : now() - lastSampleAt,
      frames,
      generation,
      intervalMs: medianSeconds() * 1000,
    }),
    problem: () => problem,
  };
}

export type HmrClientState = "connecting" | "open" | "closed";

export interface HmrStudioClient {
  readonly url: string;
  readonly session: HmrBodySession;
  state(): HmrClientState;
  /** Why the socket is not open, when it is not: the last failure, as a sentence. */
  error(): string | undefined;
  close(): void;
}

/** The WebSocket the client constructs: the platform's, or a test's. */
export type WebSocketConstructor = new (url: string) => WebSocket;

/**
 * Opens a client against `url` and keeps it open: dials again {@link HMR_RETRY_MS} after
 * any close until `close()`. `onChange` hears a change of state (not each frame): opened,
 * closed, the model's triangles, a new topology, a problem.
 */
export function createHmrStudioClient(options: {
  readonly url: string;
  readonly now: () => number;
  readonly selection?: BodySelection;
  readonly onChange?: () => void;
  readonly WebSocket?: WebSocketConstructor;
}): HmrStudioClient {
  const session = createHmrBodySession({ now: options.now, ...(options.selection === undefined ? {} : { selection: options.selection }) });
  const Socket = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
  let socket: WebSocket | undefined;
  let state: HmrClientState = "connecting";
  let error: string | undefined;
  let closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const changed = (): void => options.onChange?.();

  const schedule = (): void => {
    if (closed || retry !== undefined) return;
    retry = setTimeout(() => {
      retry = undefined;
      dial();
    }, HMR_RETRY_MS);
  };

  const dial = (): void => {
    if (closed) return;
    if (Socket === undefined) {
      state = "closed";
      error = "This runtime has no WebSocket.";
      changed();
      return;
    }
    state = "connecting";
    let ws: WebSocket;
    try {
      ws = new Socket(options.url);
    } catch (thrown) {
      state = "closed";
      error = `Cannot dial ${options.url}: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      changed();
      schedule();
      return;
    }
    socket = ws;
    ws.binaryType = "arraybuffer";
    const pull = (): void => {
      if (socket === ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "depth-step", coordinates: HMR_STUDIO_COORDINATES }));
    };
    ws.onopen = () => {
      if (socket !== ws) return;
      state = "open";
      error = undefined;
      session.connected(true);
      ws.send(JSON.stringify({ type: "model" }));
      changed();
    };
    ws.onmessage = (event: MessageEvent) => {
      if (socket !== ws) return;
      const before = session.topology();
      const hadProblem = session.problem();
      try {
        if (typeof event.data === "string") {
          const { type, message } = parseHmrText(event.data);
          if (type === "ready") {
            session.ready(readHmrReady(message));
            pull();
          } else if (type === "depth-empty") {
            session.empty();
            pull();
          } else if (type === "error") {
            session.report(`HMR Studio answered with an error: ${String(message["message"] ?? "(no message)")}`);
            // Asked again after a pause, not at once: an error that repeats must not spin.
            setTimeout(pull, HMR_RETRY_MS);
          }
        } else if (event.data instanceof ArrayBuffer) {
          session.frame(parseHmrMeshFrame(event.data));
          pull();
        }
      } catch (thrown) {
        if (!(thrown instanceof HmrProtocolError)) throw thrown;
        session.report(`HMR Studio sent something Loom cannot read: ${thrown.message}.`);
        // A frame that could not be read is skipped; the stream goes on.
        if (session.topology() !== undefined) pull();
      }
      const after = session.topology();
      if (after?.vertices !== before?.vertices || after?.triangles !== before?.triangles || after?.joints !== before?.joints || session.problem() !== hadProblem) changed();
    };
    ws.onerror = () => {
      if (socket === ws) error = `HMR Studio is not answering at ${options.url}.`;
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = undefined;
      state = "closed";
      error ??= `HMR Studio closed the connection at ${options.url}.`;
      session.connected(false);
      changed();
      schedule();
    };
  };

  dial();

  return {
    url: options.url,
    session,
    state: () => state,
    error: () => error,
    close() {
      closed = true;
      if (retry !== undefined) clearTimeout(retry);
      retry = undefined;
      const ws = socket;
      socket = undefined;
      ws?.close();
      session.connected(false);
    },
  };
}
