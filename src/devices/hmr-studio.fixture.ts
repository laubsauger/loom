import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";

/**
 * T1891b — A FAKE HMR STUDIO for tests: the bridge's protocol (`hmr-studio-protocol.ts`) on a
 * loopback socket, serving a tiny mesh the test writes, one frame per pull, when the test says.
 *
 * The real client dials it exactly as it dials HMR Studio, so a test through it is the
 * literal path: socket, pull loop, parse, session, fed buffers, GPU. `loopback-ws.ts` speaks
 * text only; the bridge's frames are binary, so the few lines of RFC 6455 a server needs to
 * SEND binary (and read a client's masked text) are here, in test support.
 *
 * Frames are answered only when the test calls `send`, and only to a pull that is waiting,
 * so a test decides exactly which sample is newest when it renders.
 */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface FakePerson {
  readonly trackId?: number;
  readonly score?: number;
  /** J × [x, y, z]. */
  readonly joints: ReadonlyArray<readonly [number, number, number]>;
  /** V × [x, y, z]. */
  readonly vertices: ReadonlyArray<readonly [number, number, number]>;
  /** T1922b: the detector's box, fractions of the picture (default the whole picture). */
  readonly bbox?: readonly [number, number, number, number];
  /** T1922b: J × [u, v] in the picture (default zeros). */
  readonly joints2d?: ReadonlyArray<readonly [number, number]>;
}

export interface FakeHmrStudio {
  readonly url: string;
  /** Pull requests received so far. */
  pulls(): number;
  /** T2028b: sockets accepted so far, and those open now. */
  connections(): number;
  openSockets(): number;
  /** T2028b: `model` requests received so far. */
  modelRequests(): number;
  /**
   * Resolves once `count` pulls have arrived. The client pulls again only after it has
   * handled the last answer (one request outstanding), so waiting for the next pull is
   * waiting for the client to have taken a frame: no clock, no polling.
   */
  waitForPulls(count: number): Promise<void>;
  /**
   * Answers the next pull (waiting for one if none is pending) with a frame of these people, and
   * a picture when given one (T1922b). `header` joins the frame's header: HMR Studio's
   * `frameId` and `ts` (T1942b).
   */
  send(persons: ReadonlyArray<FakePerson>, picture?: Uint8Array, header?: Readonly<Record<string, unknown>>): Promise<void>;
  /** T1922b: the pulls that asked for the picture (`preview: true`). */
  picturePulls(): number;
  /** T2028b: the mesh options in force, and every `mesh-options` request received, as sent. */
  meshOptions(): Readonly<Record<string, unknown>> | undefined;
  optionRequests(): ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** Answers the next pull with `{"type":"error"}` (an error that answers a PULL). */
  sendError(message: string): Promise<void>;
  /** Answers the next pull with `depth-empty`. */
  sendEmpty(): Promise<void>;
  /** Closes every client's socket (the client is expected to dial again). */
  drop(): void;
  close(): Promise<void>;
}

function frameOf(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const head = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, payload]);
}

/** The bridge's binary mesh frame for these people (`encode_mesh`'s layout, joints2d zero). */
export function encodeFakeMeshFrame(persons: ReadonlyArray<FakePerson>, extra: Readonly<Record<string, unknown>> = {}, picture?: Uint8Array): Buffer {
  const header = {
    mesh: true,
    coordinates: "studio-y-up",
    ...(picture === undefined ? {} : { previewBytes: picture.byteLength }),
    persons: persons.map((person) => ({
      bbox: person.bbox ?? [0, 0, 1, 1],
      score: person.score ?? 0.9,
      joints: person.joints.length,
      vertices: person.vertices.length,
      ...(person.trackId === undefined ? {} : { trackId: person.trackId }),
    })),
    server: {},
    ...extra,
  };
  let text = JSON.stringify(header);
  text += " ".repeat((4 - (Buffer.byteLength(text) % 4)) % 4);
  const json = Buffer.from(text, "utf8");
  const floats: number[] = [];
  for (const person of persons) {
    for (let joint = 0; joint < person.joints.length; joint += 1) floats.push(...(person.joints2d?.[joint] ?? [0, 0]));
    for (const joint of person.joints) floats.push(...joint);
    for (const vertex of person.vertices) floats.push(...vertex);
  }
  const body = Buffer.from(new Float32Array(floats).buffer);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length, 0);
  return Buffer.concat([length, json, body, ...(picture === undefined ? [] : [Buffer.from(picture)])]);
}

/** What HMR Studio puts back for every option a `mesh-options` leaves out (`model.py`, read 2026-12-04). */
export const FAKE_MESH_DEFAULTS: Readonly<Record<string, unknown>> = { maxPersons: 4, detectorStride: 1, smoothing: "studio-euro", betaScale: 1 };
/** The most people HMR Studio accepts (`model.py`); more is answered with an error. */
export const FAKE_MOST_PERSONS = 4;

export async function startFakeHmrStudio(options: {
  readonly faces: readonly number[];
  readonly family?: string;
  /** T2028b: the options the sender starts with and reports in `ready`; without them `ready` carries none. */
  readonly meshOptions?: Readonly<Record<string, unknown>>;
  /** T2028b: a rig replay: `mesh-options` is ignored and answered with nothing. */
  readonly deaf?: boolean;
}): Promise<FakeHmrStudio> {
  let meshOptions = options.meshOptions;
  const optionRequests: Array<Readonly<Record<string, unknown>>> = [];
  const sockets = new Set<Socket>();
  let pending: Socket[] = [];
  let pullCount = 0;
  let picturePulls = 0;
  let connectionCount = 0;
  let modelCount = 0;
  const waiters: Array<() => void> = [];

  const server = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string" || request.url !== "/bridge") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    connectionCount += 1;
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (buffered.length < 2) return;
        const opcode = (buffered[0] as number) & 0x0f;
        let length = (buffered[1] as number) & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2);
          at = 4;
        } else if (length === 127) {
          if (buffered.length < 10) return;
          length = Number(buffered.readBigUInt64BE(2));
          at = 10;
        }
        if (buffered.length < at + 4 + length) return;
        const mask = buffered.subarray(at, at + 4);
        const payload = Buffer.from(buffered.subarray(at + 4, at + 4 + length));
        for (let index = 0; index < payload.length; index += 1) payload[index] = (payload[index] as number) ^ (mask[index % 4] as number);
        buffered = buffered.subarray(at + 4 + length);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode !== 0x1) continue;
        const message = JSON.parse(payload.toString("utf8")) as { type?: string; preview?: boolean; options?: Record<string, unknown> };
        if (message.type === "model") {
          modelCount += 1;
          socket.write(frameOf(0x1, Buffer.from(JSON.stringify({ type: "ready", faces: options.faces, family: options.family ?? "test", coordinates: "studio-y-up", ...(meshOptions === undefined ? {} : { meshOptions }) }))));
        } else if (message.type === "mesh-options") {
          optionRequests.push(message.options ?? {});
          if (options.deaf === true) continue;
          // The sender's own semantics: the set REPLACES the one in force; a key left out is its default.
          const next = { ...FAKE_MESH_DEFAULTS, ...message.options };
          const most = next["maxPersons"];
          if (typeof most !== "number" || most < 1 || most > FAKE_MOST_PERSONS) {
            socket.write(frameOf(0x1, Buffer.from(JSON.stringify({ type: "error", request: "mesh-options", message: `maxPersons must be between 1 and ${FAKE_MOST_PERSONS}` }))));
          } else {
            meshOptions = next;
            socket.write(frameOf(0x1, Buffer.from(JSON.stringify({ type: "mesh-configured", options: next }))));
          }
        } else if (message.type === "depth-step") {
          pullCount += 1;
          if (message.preview === true) picturePulls += 1;
          pending.push(socket);
          for (const wake of waiters.splice(0)) wake();
        }
      }
    });
    const forget = (): void => {
      sockets.delete(socket);
      pending = pending.filter((entry) => entry !== socket);
    };
    socket.on("close", forget);
    socket.on("error", forget);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const nextPull = async (): Promise<Socket> => {
    for (;;) {
      const socket = pending.shift();
      if (socket !== undefined && !socket.destroyed) return socket;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };

  return {
    url: `ws://127.0.0.1:${port}/bridge`,
    pulls: () => pullCount,
    connections: () => connectionCount,
    openSockets: () => sockets.size,
    modelRequests: () => modelCount,
    picturePulls: () => picturePulls,
    async waitForPulls(count) {
      while (pullCount < count) await new Promise<void>((resolve) => waiters.push(resolve));
    },
    async send(persons, picture, header = {}) {
      (await nextPull()).write(frameOf(0x2, encodeFakeMeshFrame(persons, header, picture)));
    },
    meshOptions: () => meshOptions,
    optionRequests: () => optionRequests,
    async sendError(message) {
      (await nextPull()).write(frameOf(0x1, Buffer.from(JSON.stringify({ type: "error", message }))));
    },
    async sendEmpty() {
      (await nextPull()).write(frameOf(0x1, Buffer.from(JSON.stringify({ type: "depth-empty" }))));
    },
    drop() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      pending = [];
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
