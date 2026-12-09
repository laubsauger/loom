import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import { NO_FLATTENING, parameterReadOptions, resolveParameters, type LiveParameterReads } from "@domain/parameters/index.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import type { FrameEvaluationInput } from "@domain/types/frame.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { enteredThrough } from "@domain/components/addressing.ts";
import { storedStaticValue } from "@domain/parameters/slots.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import type { MediaSourceFrame } from "@runtime/backend/backend-types.ts";
import type { CompiledGraph } from "../compiler/types.ts";
import { bodySourceIdsFor } from "@/points/body-stream.ts";
import { HMR_STUDIO_BRIDGE_URL } from "@devices/hmr-studio-protocol.ts";
import {
  BODY_CHANNEL_NAMES,
  BODY_PLACED_CHANNELS,
  bodyFrameChannels,
  placementFromParameters,
  bodySourceFeeds,
  selectionFromParameters,
  createHmrStreamPool,
  liveFrameClock,
  type BodyChannels,
  type BodyFeed,
  type BodyFrameClock,
  type BodyPlacement,
  type BodySelection,
  type BodySourceKey,
  type BodyTopology,
  type HmrStudioClient,
} from "@devices/hmr-studio.ts";
import { createDrivenPlayouts, PLAYOUT_PARAMETERS, playoutFromParameters, playoutIsDriven, type PlayoutSettings } from "@devices/body-playout.ts";
import { bodyTakeRequests, readTake, takeDeckFor, takeFacts, type BodyTake, type BodyTakeRequest } from "@devices/body-take.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { bodyMeshSessionsFor, registerBodyMeshCommands, type BodyTakeSaved } from "./body-mesh-sessions.ts";

/**
 * T1891b — BODY MESH IN, wired: the app half of `bodyMeshIn`.
 *
 * For each Body Mesh In that is part of the picture (in the compiled plan's order, so a node
 * a Layer prunes holds no socket), this opens one HMR Studio client (`devices/hmr-studio.ts`).
 * T2028b: the clients of one Address share ONE stream (one socket, one pull, each frame parsed
 * once), opened by the first node on it and closed with the last; nodes that play one take file
 * share its deck the same way. Per node, it:
 *
 *  - registers its six fed buffers with the backend (§V1025). A buffer is offered bytes only
 *    when they are exactly the size the INSTALLED plan allocated, so a sample of a topology
 *    the node has not been sized for yet is held back rather than refused every frame;
 *  - T1922b: answers the two slots and the selector for each rendered frame's presentation
 *    time, read once per frame from `performance.now()` (the clock the arrivals are stamped
 *    on), so the playout shows the body Delay behind the moment the frame is drawn. T1943b: the
 *    channels read that frame's time too, and present it first: the value graph asks before the
 *    backend renders, so a frame's `generation` is the generation of the pose it draws;
 *  - writes the stream's measured facts (Vertices, Triangles, Joints) through the bus when
 *    they differ from the node's (one "Measure body mesh" patch, Mesh File In's idiom), which
 *    is what recompiles the node at the stream's size;
 *  - answers `<name>:<channel>` for the channels (`BODY_CHANNEL_NAMES`), so
 *    `op('body_dancer').chan.generation` and the Info port read them;
 *  - T2030b: answers `x`, `y` and `z` (where the hips are DRAWN) with the node's Recenter,
 *    Stage Point and Turn as the one read path resolves them at the frame (`reads`: the
 *    compile's channels, so a Stage Point an XY Pad drives is the placed one). A value node
 *    that reads them is evaluated before the frame's own value channels exist, so it sees a
 *    Stage Point another value node drives as of the frame before; a parameter of the picture
 *    reads this frame's. `roomX`, `roomY` and `roomZ` need no placement and are never late;
 *  - T2073b: a playout setting an expression drives (Absent After on a slider, Delay, Interpolate,
 *    Smoothing's) is read the same way and handed to the session, or the take's player, before
 *    each frame is presented: for its buffers with this frame's channels, and for its channels,
 *    which the value graph asks for first, with the channels of the frame before. A setting
 *    that is a plain value is configured from the document, as it always was;
 *  - reports, per node, why it shows nothing: HMR Studio not answering, a protocol problem.
 *
 * T1922b — a node whose Source is Take opens no socket: its take is fetched (as a Mesh File
 * In's file is), measured into the same facts, and played by a take player
 * (`devices/body-take.ts`) at each rendered frame's absolute clock through the same playout.
 * Record (a live node's pulse) records the stream and hands the take to the browser's download.
 *
 * Works the same in a browser tab and in the desktop app: the page dials the bridge itself
 * (no helper), and nothing in either host filters a `ws:` connection to another local port.
 */

interface BodyMeshRequest {
  readonly nodeId: string;
  readonly label: string;
  readonly url: string;
  readonly selection: BodySelection;
  readonly playout: PlayoutSettings;
  readonly recordSeconds: number;
}

/** The LIVE Body Mesh In nodes the compiled plan keeps (Source Take is `bodyTakeRequests`'). */
export function bodyMeshRequests(graph: GraphDocument, compiled: CompiledGraph | null): BodyMeshRequest[] {
  const kept = new Set(compiled?.order ?? []);
  const requests: BodyMeshRequest[] = [];
  for (const node of Object.values(graph.nodes)) {
    if (node.type !== "bodyMeshIn" || !kept.has(node.id)) continue;
    if (storedStaticValue(node.parameters["source"]) === "take") continue;
    const url = node.parameters["url"];
    const seconds = storedStaticValue(node.parameters["recordSeconds"]);
    requests.push({
      nodeId: node.id,
      label: node.label ?? node.id,
      url: typeof url === "string" && url.trim() !== "" ? url.trim() : HMR_STUDIO_BRIDGE_URL,
      selection: selectionFromParameters(node.parameters),
      // T2073b: a driven setting starts from its static value; `configureAt` reads it per frame.
      playout: playoutFromParameters(Object.fromEntries(PLAYOUT_PARAMETERS.map((key) => [key, storedStaticValue(node.parameters[key])]))),
      recordSeconds: typeof seconds === "number" && seconds > 0 ? seconds : 20,
    });
  }
  return requests.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
}

/** The byte size the plan gave each fed buffer, by source id. */
function fedSizes(compiled: CompiledGraph | null): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const resource of compiled?.resources ?? []) {
    const entry = resource as { kind?: string; sourceId?: string; stride?: number; capacity?: number };
    if (entry.kind === "buffer" && entry.sourceId !== undefined && entry.stride !== undefined && entry.capacity !== undefined) {
      sizes.set(entry.sourceId, entry.stride * entry.capacity);
    }
  }
  return sizes;
}

/** The browser's download of a finished take. */
function downloadTake(take: BodyTakeSaved): void {
  const url = URL.createObjectURL(new Blob([take.bytes as BlobPart], { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = take.name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface BodyMeshWiring {
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly resolver: ChannelResolver;
}

const NO_DIAGNOSTICS: readonly RuntimeDiagnostic[] = [];

export function useBodyMeshSources(
  runtime: AppRuntime,
  backend: LoomBackend | null,
  graph: GraphDocument,
  compiled: CompiledGraph | null,
  /** T2030b: what the node's own placement is read with (`app.tsx`'s `liveReads`). Absent: no channels, no fade. */
  reads?: LiveParameterReads,
): BodyMeshWiring {
  const bus = runtime.bus;
  const sessions = bodyMeshSessionsFor(bus);
  const clients = sessions.clients;
  const [tick, changed] = useReducer((count: number) => count + 1, 0);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const sizesRef = useRef(fedSizes(compiled));
  sizesRef.current = fedSizes(compiled);
  const requests = bodyMeshRequests(graph, compiled);
  const requestsRef = useRef(requests);
  requestsRef.current = requests;
  // Which sockets exist depends on the node and the address only: a person change is a call.
  const key = requests.map((request) => `${request.nodeId}|${request.url}`).join("\n");
  /** T1943b: each live node's frame clock, one for its buffers and its channels. */
  const clocks = useRef(new Map<string, BodyFrameClock>());

  // T1922b: the takes, keyed by node and file; the playout and timing are read per frame.
  const kept = new Set(compiled?.order ?? []);
  const takeRequests = bodyTakeRequests(graph.nodes).filter((request) => kept.has(request.nodeId) && request.file !== "");
  const takeRequestsRef = useRef(takeRequests);
  takeRequestsRef.current = takeRequests;
  const takeKey = takeRequests.map((request) => `${request.nodeId}|${request.file}`).join("\n");
  const takeProblems = useRef(new Map<string, string>());
  const takeFiles = useRef(new Map<string, Promise<BodyTake>>());
  /** The facts each take measured, by node. */
  const measured = useRef(new Map<string, Pick<BodyTopology, "vertices" | "triangles" | "joints">>());
  const documentIdentity = runtime.documentIdentity;

  const readsRef = useRef(reads);
  readsRef.current = reads;
  /** T2073b: each node's driven playout, resolved at most twice a frame whoever asks (`createDrivenPlayouts`). */
  const playouts = useMemo(() => createDrivenPlayouts(), []);
  /**
   * T2073b: a playout something drives, read at `frame` as the node's compile reads its
   * parameters and handed to `configure` (the session's, or the take player's) before the
   * frame is presented. Every fed buffer and every reader of a channel asks; the read is built
   * and resolved once a frame, and once more when the frame's value graph has moved what it
   * read. Nothing to do for a node whose playout is plain values.
   */
  const configureAt = useCallback(
    (nodeId: string, frame: FrameEvaluationInput | undefined, configure: (playout: PlayoutSettings) => void): void => {
      if (frame === undefined) return;
      const current = runtimeRef.current;
      const flat = current.flattened.current().graph;
      const node = flat.nodes[nodeId as keyof typeof flat.nodes];
      if (node === undefined) return;
      const playout = playouts.at({
        node,
        graph: flat,
        frame,
        channels: readsRef.current?.channels(),
        definition: () => current.registry.get(node.type),
        read: (channels) => parameterReadOptions({ graph: flat, registry: current.registry, frame, channels, flattening: readsRef.current?.flattening() ?? NO_FLATTENING }),
      });
      if (playout !== undefined) configure(playout);
    },
    [playouts],
  );

  useEffect(() => registerBodyMeshCommands(bus), [bus]);

  // T1922b: a finished recording goes to the browser's download; its end re-reads the problems.
  useEffect(() => {
    sessions.save = downloadTake;
    sessions.notify = changed;
    return () => {
      if (sessions.save === downloadTake) delete sessions.save;
      if (sessions.notify === changed) delete sessions.notify;
    };
  }, [sessions]);

  useEffect(() => {
    if (key === "") return;
    const opened: Array<{ nodeId: string; client: HmrStudioClient; clock: BodyFrameClock }> = [];
    const clockOf = clocks.current;
    // T2028b: one stream per address, whatever number of nodes name it.
    const streams = (sessions.streams ??= createHmrStreamPool({ now: () => performance.now(), wall: () => Date.now() }));
    for (const request of requestsRef.current) {
      const client = streams.open({
        url: request.url,
        selection: request.selection,
        playout: request.playout,
        onChange: changed,
      });
      const clock = liveFrameClock(() => performance.now());
      clients.set(request.nodeId, client);
      clockOf.set(request.nodeId, clock);
      opened.push({ nodeId: request.nodeId, client, clock });
    }
    changed();
    return () => {
      for (const { nodeId, client, clock } of opened) {
        client.close();
        if (clients.get(nodeId) === client) clients.delete(nodeId);
        if (clockOf.get(nodeId) === clock) clockOf.delete(nodeId);
      }
    };
  }, [key, clients, sessions]);

  // The person and the playout asked for, each render: calls on the session, never a new socket.
  // T2073b: a playout something drives is `configureAt`'s, each frame, and is left alone here.
  useEffect(() => {
    const driven = (nodeId: string): boolean => playoutIsDriven(graph.nodes[nodeId as keyof typeof graph.nodes]?.parameters ?? {});
    for (const request of requests) {
      const session = clients.get(request.nodeId)?.session;
      session?.select(request.selection);
      if (!driven(request.nodeId)) session?.configure(request.playout);
      sessions.recordings.set(request.nodeId, { seconds: request.recordSeconds, label: request.label });
    }
    for (const request of takeRequests) {
      const player = sessions.takes.get(request.nodeId);
      player?.select(request.selection);
      if (!driven(request.nodeId)) player?.configure(request.playout);
    }
  });

  /** Registers a node's six sources, each offered only at the size the installed plan allocated. */
  const registerFeeds = useCallback(
    (nodeId: string, feeds: Record<BodySourceKey, (frame?: object) => BodyFeed | undefined>, configure: (playout: PlayoutSettings) => void): Array<() => void> => {
      if (backend === null) return [];
      const ids = bodySourceIdsFor(nodeId);
      return (Object.keys(feeds) as BodySourceKey[]).map((key) => {
        const sourceId = ids[key];
        const read = feeds[key];
        return backend.registerMediaSource(sourceId, {
          currentFrame: (rendering): MediaSourceFrame | undefined => {
            configureAt(nodeId, rendering, configure);
            const frame = read(rendering);
            // Exactly the size the installed plan allocated, or not at all (see the module note).
            return frame !== undefined && sizesRef.current.get(sourceId) === frame.bytes.byteLength ? frame : undefined;
          },
        });
      });
    },
    [backend, configureAt],
  );

  useEffect(() => {
    if (backend === null || key === "") return;
    const unregisters: Array<() => void> = [];
    for (const request of requestsRef.current) {
      const client = clients.get(request.nodeId);
      const clock = clocks.current.get(request.nodeId);
      if (client === undefined || clock === undefined) continue;
      unregisters.push(...registerFeeds(request.nodeId, bodySourceFeeds(client.session, clock), (playout) => client.session.configure(playout)));
    }
    return () => {
      for (const unregister of unregisters) unregister();
    };
    // Runs after the effect above has opened this key's clients (effects run in order).
  }, [backend, key, clients, registerFeeds]);

  // T1922b: each take, fetched once per document and file, played by its node's player.
  useEffect(() => {
    if (backend === null || takeKey === "") return;
    let cancelled = false;
    const unregisters: Array<() => void> = [];
    const opened: Array<{ nodeId: string; release: () => void }> = [];
    void (async () => {
      for (const request of takeRequestsRef.current) {
        let loading = takeFiles.current.get(request.file);
        if (loading === undefined) {
          loading = fetch(request.file).then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status} reading ${request.file}`);
            return readTake(new Uint8Array(await response.arrayBuffer()));
          });
          takeFiles.current.set(request.file, loading);
          loading.catch(() => takeFiles.current.delete(request.file));
        }
        let take: BodyTake;
        try {
          take = await loading;
        } catch (error) {
          takeProblems.current.set(request.nodeId, `its take ${request.file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
          changed();
          continue;
        }
        if (cancelled) return;
        takeProblems.current.delete(request.nodeId);
        // T2028b: the players of one file come from its one deck (one replay per timing).
        const player = takeDeckFor(take).attach({ selection: request.selection, playout: request.playout, timing: request.timing });
        sessions.takes.set(request.nodeId, player);
        opened.push({ nodeId: request.nodeId, release: () => player.release() });
        const timing = (): BodyTakeRequest["timing"] =>
          takeRequestsRef.current.find((entry) => entry.nodeId === request.nodeId)?.timing ?? request.timing;
        unregisters.push(...registerFeeds(request.nodeId, player.feeds(timing), (playout) => player.configure(playout)));
        measured.current.set(request.nodeId, takeFacts(take));
        changed();
      }
    })();
    return () => {
      cancelled = true;
      for (const unregister of unregisters) unregister();
      for (const { nodeId, release } of opened) {
        sessions.takes.delete(nodeId);
        release();
      }
    };
  }, [backend, takeKey, documentIdentity, registerFeeds, sessions]);

  // VNB8: a new document reads its takes again.
  useEffect(() => {
    takeFiles.current.clear();
  }, [documentIdentity]);

  // The measured facts, written when the stream's (or the take's) differ from the node's.
  const written = useRef(new Map<string, string>());
  useEffect(() => {
    const facts: Array<[string, Pick<BodyTopology, "vertices" | "triangles" | "joints">]> = [];
    for (const request of requestsRef.current) {
      const topology = clients.get(request.nodeId)?.session.topology();
      if (topology !== undefined) facts.push([request.nodeId, topology]);
    }
    for (const request of takeRequestsRef.current) {
      const fromTake = measured.current.get(request.nodeId);
      if (fromTake !== undefined) facts.push([request.nodeId, fromTake]);
    }
    for (const [nodeId, topology] of facts) {
      const stored = runtimeRef.current.flattened.current().graph.nodes[nodeId]?.parameters;
      if (stored === undefined) continue;
      if (stored["vertices"] === topology.vertices && stored["triangles"] === topology.triangles && stored["joints"] === topology.joints) {
        written.current.delete(nodeId);
        continue;
      }
      const signature = [topology.vertices, topology.triangles, topology.joints].join("|");
      if (written.current.get(nodeId) === signature) continue;
      written.current.set(nodeId, signature);
      const address = enteredThrough(nodeId);
      const operation: GraphPatchOperation = {
        op: "setParameters",
        nodeId: address?.instance ?? nodeId,
        parameters: { vertices: topology.vertices, triangles: topology.triangles, joints: topology.joints },
        ...(address === undefined ? {} : { internalNodeId: address.rest }),
      };
      void bus.execute("graph.applyPatch", { baseRevision: bus.store.getRevision(), label: "Measure body mesh", operations: [operation] }, runtimeRef.current.invocation);
    }
  }, [tick, key, takeKey, clients, bus, compiled]);

  /** T2030b: the nodes whose placement is being resolved now. A Stage Point that reads its own node's `x` reads nothing. */
  const placing = useRef(new Set<string>());
  /** T2030b: the node's Recenter, Stage Point and Turn at `frame`, as its compile reads them. */
  const placementAt = (nodeId: string, frame: FrameEvaluationInput | undefined): BodyPlacement | undefined => {
    const current = runtimeRef.current;
    const flat = current.flattened.current().graph;
    const node = flat.nodes[nodeId as keyof typeof flat.nodes];
    if (node === undefined || placing.current.has(nodeId)) return undefined;
    placing.current.add(nodeId);
    try {
      const options = parameterReadOptions({
        graph: flat,
        registry: current.registry,
        frame,
        channels: readsRef.current?.channels(),
        flattening: readsRef.current?.flattening() ?? NO_FLATTENING,
      });
      return placementFromParameters(resolveParameters(node, current.registry.get(node.type), options).values);
    } finally {
      placing.current.delete(nodeId);
    }
  };

  const resolver = useCallback<ChannelResolver>((channel, context) => {
    const at = channel.lastIndexOf(":");
    if (at <= 0) return undefined;
    const field = channel.slice(at + 1) as keyof BodyChannels;
    if (!BODY_CHANNEL_NAMES.includes(field)) return undefined;
    const label = channel.slice(0, at);
    const live = requestsRef.current.find((entry) => entry.label === label);
    const take = live === undefined ? takeRequestsRef.current.find((entry) => entry.label === label) : undefined;
    const nodeId = live?.nodeId ?? take?.nodeId;
    if (nodeId === undefined) return undefined;
    // T2030b: only the placed channels ask for the placement, and one being placed answers nothing.
    const placed = BODY_PLACED_CHANNELS.includes(field);
    const placement = placed ? placementAt(nodeId, context.frame) : undefined;
    if (placed && placement === undefined) return undefined;
    const held = bodyMeshSessionsFor(runtimeRef.current.bus);
    if (live !== undefined) {
      // T1943b: this frame presented first, on its buffers' clock (the value graph reads before the frame renders).
      const session = held.clients.get(live.nodeId)?.session;
      const clock = clocks.current.get(live.nodeId);
      if (session === undefined || clock === undefined) return undefined;
      configureAt(live.nodeId, context.frame, (playout) => session.configure(playout));
      return bodyFrameChannels(session, clock)(context.frame, placement)[field];
    }
    const player = take === undefined ? undefined : held.takes.get(take.nodeId);
    if (take === undefined || player === undefined) return undefined;
    configureAt(take.nodeId, context.frame, (playout) => player.configure(playout));
    // The take at this frame's clock: the value graph reads it before the frame renders.
    return player.channelsFor(context.frame, take.timing, placement)[field];
  }, [configureAt]);

  const diagnostics = useMemo((): readonly RuntimeDiagnostic[] => {
    const found: RuntimeDiagnostic[] = [];
    for (const request of requests) {
      const client = clients.get(request.nodeId);
      if (client === undefined) continue;
      const problem = client.session.problem();
      const error = client.error();
      // Dialling with no failure yet is not a problem: only a socket that failed is reported.
      if (client.state() !== "open" && error !== undefined) {
        found.push({
          severity: "warning",
          code: "bodyMesh.unreachable",
          message: `Body Mesh In "${request.label}": ${error} Start HMR Studio (\`./hmr-studio\` in its folder) or set Address; Loom dials again every second and holds the last pose.`,
          nodeId: request.nodeId,
        });
      } else if (problem !== undefined) {
        found.push({ severity: "warning", code: "bodyMesh.stream", message: `Body Mesh In "${request.label}": ${problem}`, nodeId: request.nodeId });
      }
      // T2028b: the sender sends fewer people than the nodes on this address read.
      const people = client.stream.peopleProblem();
      if (people !== undefined) found.push({ severity: "warning", code: "bodyMesh.people", message: `Body Mesh In "${request.label}": ${people}`, nodeId: request.nodeId });
      if (sessions.recording.has(request.nodeId)) {
        found.push({ severity: "info", code: "bodyMesh.record", message: `Body Mesh In "${request.label}" is recording ${request.recordSeconds} s of the stream.`, nodeId: request.nodeId });
      }
      const failure = sessions.failures.get(request.nodeId);
      if (failure !== undefined) {
        found.push({ severity: "warning", code: "bodyMesh.record", message: `Body Mesh In "${request.label}" recorded no take: ${failure}.`, nodeId: request.nodeId });
      }
    }
    for (const request of takeRequests) {
      const problem = takeProblems.current.get(request.nodeId);
      if (problem !== undefined) found.push({ severity: "warning", code: "bodyMesh.take", message: `Body Mesh In "${request.label}": ${problem}.`, nodeId: request.nodeId });
    }
    return found.length === 0 ? NO_DIAGNOSTICS : found;
    // `tick` is how a client's change reaches this list; `requests` is derived per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, key, takeKey, clients]);

  return { diagnostics, resolver };
}
