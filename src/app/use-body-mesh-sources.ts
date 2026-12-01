import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import type { ChannelResolver } from "@domain/parameters/resolve.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { enteredThrough } from "@domain/components/addressing.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import type { MediaSourceFrame } from "@runtime/backend/backend-types.ts";
import type { CompiledGraph } from "../compiler/types.ts";
import { bodySourceIdsFor } from "@/points/body-stream.ts";
import { HMR_STUDIO_BRIDGE_URL } from "@devices/hmr-studio-protocol.ts";
import {
  BODY_CHANNEL_NAMES,
  bodySourceFeeds,
  selectionFromParameters,
  createHmrStudioClient,
  liveFrameClock,
  type BodyChannels,
  type BodyFeed,
  type BodySelection,
  type BodySourceKey,
  type HmrStudioClient,
} from "@devices/hmr-studio.ts";
import { playoutFromParameters, type PlayoutSettings } from "@devices/body-playout.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { bodyMeshSessionsFor, registerBodyMeshCommands } from "./body-mesh-sessions.ts";

/**
 * T1891b — BODY MESH IN, wired: the app half of `bodyMeshIn`.
 *
 * For each Body Mesh In that is part of the picture (in the compiled plan's order, so a node
 * a Layer prunes holds no socket), this opens one HMR Studio client (`devices/hmr-studio.ts`)
 * and:
 *
 *  - registers its six fed buffers with the backend (§V1025). A buffer is offered bytes only
 *    when they are exactly the size the INSTALLED plan allocated, so a sample of a topology
 *    the node has not been sized for yet is held back rather than refused every frame;
 *  - T1922b: answers the two slots and the selector for each rendered frame's presentation
 *    time, read once per frame from `performance.now()` (the clock the arrivals are stamped
 *    on), so the playout shows the body Delay behind the moment the frame is drawn;
 *  - writes the stream's measured facts (Vertices, Triangles, Joints) through the bus when
 *    they differ from the node's (one "Measure body mesh" patch, Mesh File In's idiom), which
 *    is what recompiles the node at the stream's size;
 *  - answers `<name>:<channel>` for the channels (`BODY_CHANNEL_NAMES`), so
 *    `op('body_dancer').chan.generation` and the Info port read them;
 *  - reports, per node, why it shows nothing: HMR Studio not answering, a protocol problem.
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
}

export function bodyMeshRequests(graph: GraphDocument, compiled: CompiledGraph | null): BodyMeshRequest[] {
  const kept = new Set(compiled?.order ?? []);
  const requests: BodyMeshRequest[] = [];
  for (const node of Object.values(graph.nodes)) {
    if (node.type !== "bodyMeshIn" || !kept.has(node.id)) continue;
    const url = node.parameters["url"];
    requests.push({
      nodeId: node.id,
      label: node.label ?? node.id,
      url: typeof url === "string" && url.trim() !== "" ? url.trim() : HMR_STUDIO_BRIDGE_URL,
      selection: selectionFromParameters(node.parameters),
      playout: playoutFromParameters(node.parameters),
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
): BodyMeshWiring {
  const bus = runtime.bus;
  const clients = bodyMeshSessionsFor(bus).clients;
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

  useEffect(() => registerBodyMeshCommands(bus), [bus]);

  useEffect(() => {
    if (key === "") return;
    const opened: Array<{ nodeId: string; client: HmrStudioClient }> = [];
    for (const request of requestsRef.current) {
      const client = createHmrStudioClient({
        url: request.url,
        now: () => performance.now(),
        selection: request.selection,
        playout: request.playout,
        onChange: changed,
      });
      clients.set(request.nodeId, client);
      opened.push({ nodeId: request.nodeId, client });
    }
    changed();
    return () => {
      for (const { nodeId, client } of opened) {
        client.close();
        if (clients.get(nodeId) === client) clients.delete(nodeId);
      }
    };
  }, [key, clients]);

  // The person and the playout asked for, each render: calls on the session, never a new socket.
  useEffect(() => {
    for (const request of requests) {
      const session = clients.get(request.nodeId)?.session;
      session?.select(request.selection);
      session?.configure(request.playout);
    }
  });

  useEffect(() => {
    if (backend === null || key === "") return;
    const unregisters: Array<() => void> = [];
    for (const request of requestsRef.current) {
      const client = clients.get(request.nodeId);
      if (client === undefined) continue;
      const ids = bodySourceIdsFor(request.nodeId);
      const feeds = bodySourceFeeds(client.session, liveFrameClock(() => performance.now()));
      for (const key of Object.keys(feeds) as BodySourceKey[]) {
        const sourceId = ids[key];
        const read = feeds[key];
        unregisters.push(
          backend.registerMediaSource(sourceId, {
            currentFrame: (rendering): MediaSourceFrame | undefined => {
              const frame: BodyFeed | undefined = read(rendering);
              // Exactly the size the installed plan allocated, or not at all (see the module note).
              return frame !== undefined && sizesRef.current.get(sourceId) === frame.bytes.byteLength ? frame : undefined;
            },
          }),
        );
      }
    }
    return () => {
      for (const unregister of unregisters) unregister();
    };
    // Runs after the effect above has opened this key's clients (effects run in order).
  }, [backend, key, clients]);

  // The measured facts, written when the stream's differ from the node's.
  const written = useRef(new Map<string, string>());
  useEffect(() => {
    for (const request of requestsRef.current) {
      const topology = clients.get(request.nodeId)?.session.topology();
      if (topology === undefined) continue;
      const stored = runtimeRef.current.flattened.current().graph.nodes[request.nodeId]?.parameters;
      if (stored === undefined) continue;
      if (stored["vertices"] === topology.vertices && stored["triangles"] === topology.triangles && stored["joints"] === topology.joints) {
        written.current.delete(request.nodeId);
        continue;
      }
      const signature = [topology.vertices, topology.triangles, topology.joints].join("|");
      if (written.current.get(request.nodeId) === signature) continue;
      written.current.set(request.nodeId, signature);
      const address = enteredThrough(request.nodeId);
      const operation: GraphPatchOperation = {
        op: "setParameters",
        nodeId: address?.instance ?? request.nodeId,
        parameters: { vertices: topology.vertices, triangles: topology.triangles, joints: topology.joints },
        ...(address === undefined ? {} : { internalNodeId: address.rest }),
      };
      void bus.execute("graph.applyPatch", { baseRevision: bus.store.getRevision(), label: "Measure body mesh", operations: [operation] }, runtimeRef.current.invocation);
    }
  }, [tick, key, clients, bus, compiled]);

  const resolver = useCallback<ChannelResolver>((channel) => {
    const at = channel.lastIndexOf(":");
    if (at <= 0) return undefined;
    const field = channel.slice(at + 1) as keyof BodyChannels;
    if (!BODY_CHANNEL_NAMES.includes(field)) return undefined;
    const label = channel.slice(0, at);
    const request = requestsRef.current.find((entry) => entry.label === label);
    if (request === undefined) return undefined;
    const client = bodyMeshSessionsFor(runtimeRef.current.bus).clients.get(request.nodeId);
    return client === undefined ? undefined : client.session.channels()[field];
  }, []);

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
    }
    return found.length === 0 ? NO_DIAGNOSTICS : found;
    // `tick` is how a client's change reaches this list; `requests` is derived per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, key, clients]);

  return { diagnostics, resolver };
}
