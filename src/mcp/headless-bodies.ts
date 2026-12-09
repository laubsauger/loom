import { readFile } from "node:fs/promises";

import { enteredThrough } from "../domain/components/addressing.ts";
import { storedStaticValue } from "../domain/parameters/slots.ts";
import type { RuntimeDiagnostic } from "../domain/types/diagnostics.ts";
import type { FrameEvaluationInput } from "../domain/types/frame.ts";
import type { GraphDocument, GraphNode } from "../domain/types/graph.ts";
import type { GraphPatchOperation } from "../domain/types/patch.ts";
import { bodyTakeRequests, readTake, takeDeckFor, takeFacts, type BodyTake } from "../devices/body-take.ts";
import { playoutFromParameters, playoutIsDriven, type PlayoutSettings } from "../devices/body-playout.ts";
import { HMR_STUDIO_BRIDGE_URL } from "../devices/hmr-studio-protocol.ts";
import {
  bodySourceFeeds,
  createHmrStreamPool,
  liveFrameClock,
  selectionFromParameters,
  type BodyFeed,
  type BodySourceKey,
  type HmrStudioClient,
} from "../devices/hmr-studio.ts";
import type { MediaSource } from "../runtime/backend/backend-types.ts";
import { bodySourceIdsFor } from "../points/body-stream.ts";
import { localMediaFile } from "../tooling/local-media-file.ts";

/**
 * T1922b — BODY MESH IN IN THE HEADLESS HELPER: the app's two halves of the node
 * (`app/use-body-mesh-sources.ts`), for a process with no page.
 *
 *  - Source Take: the take is read from disk where the offline render looks for it
 *    (`localMediaFile`), its facts written through the bus as the app writes them, and its six
 *    sources played at each rendered frame's absolute clock (`devices/body-take.ts`).
 *  - Source Live: the helper dials HMR Studio itself (Node has a WebSocket), as the page does,
 *    and answers each rendered frame with the playout at that moment (`performance.now()`, the
 *    clock its arrivals are stamped on). This process renders one frame per change, so a
 *    `step` (or a seek) shows the body as it is then.
 *  - T2073b: a playout setting an expression drives is read for each rendered frame through the
 *    one parameter read path (`playout`, the server's read) and handed to the session or the
 *    take's player before the frame is presented. This process has no value graph, so one that
 *    reads a channel keeps its static value and the compile says so.
 *
 * Only the document's own nodes are read (a Body Mesh In inside a component is not), as the
 * helper's mesh loader does.
 */

export interface HeadlessBodyTarget {
  readonly graph: GraphDocument;
  /** Applies one "Measure body mesh" patch through the bus; the diagnostics of one that did not apply. */
  applyPatch(operation: GraphPatchOperation): Promise<readonly RuntimeDiagnostic[]>;
}

export interface HeadlessBodies {
  /** Opens, closes, measures and registers what the document's Body Mesh In nodes ask for now. */
  sync(target: HeadlessBodyTarget, backend: { registerMediaSource(sourceId: string, source: MediaSource): () => void }): Promise<void>;
  problems(): readonly RuntimeDiagnostic[];
  /** Closes every socket and takes every source back (a new document, a disposed engine). */
  forget(): void;
}

interface Fact {
  readonly vertices: number;
  readonly triangles: number;
  readonly joints: string;
}

const sizedFor = (node: GraphNode | undefined, facts: Fact): boolean =>
  node !== undefined && node.parameters["vertices"] === facts.vertices && node.parameters["triangles"] === facts.triangles && node.parameters["joints"] === facts.joints;

const measure = (nodeId: string, facts: Fact): GraphPatchOperation => {
  const address = enteredThrough(nodeId);
  return {
    op: "setParameters",
    nodeId: address?.instance ?? nodeId,
    parameters: { vertices: facts.vertices, triangles: facts.triangles, joints: facts.joints },
    ...(address === undefined ? {} : { internalNodeId: address.rest }),
  };
};

export function createHeadlessBodies(options: {
  readonly directory: string;
  readonly onChange: () => void;
  /** T2073b: the node's playout at `frame` when something drives it (`drivenPlayout`); undefined for plain values. */
  readonly playout?: (nodeId: string, frame: FrameEvaluationInput | undefined) => PlayoutSettings | undefined;
}): HeadlessBodies {
  const clients = new Map<string, HmrStudioClient>();
  /** T2028b: one stream per address, shared by every node that names it. */
  const streams = createHmrStreamPool({ now: () => performance.now() });
  const registered: Array<() => void> = [];
  let registeredKey: string | null = null;
  /** What the last registration found (a take that would not read), kept until it runs again. */
  let registeredProblems: RuntimeDiagnostic[] = [];
  let found: RuntimeDiagnostic[] = [];

  const unregister = (): void => {
    for (const take of registered.splice(0)) take();
    registeredKey = null;
  };

  return {
    async sync(target, backend) {
      const nodes = target.graph.nodes;
      const takes = bodyTakeRequests(nodes);
      const live = Object.values(nodes).filter((node) => node.type === "bodyMeshIn" && storedStaticValue(node.parameters["source"]) !== "take");
      const problems: RuntimeDiagnostic[] = [];

      // Live: one client per node and address, kept across syncs (a socket is not a recompile);
      // T2028b: the clients of one address read one socket.
      const wanted = new Map<string, GraphNode>(live.map((node) => {
        const url = storedStaticValue(node.parameters["url"]);
        return [`${node.id}|${typeof url === "string" && url.trim() !== "" ? url.trim() : HMR_STUDIO_BRIDGE_URL}`, node];
      }));
      for (const [key, client] of clients) {
        if (wanted.has(key)) continue;
        client.close();
        clients.delete(key);
      }
      for (const [key, node] of wanted) {
        let client = clients.get(key);
        if (client === undefined) {
          client = streams.open({ url: key.slice(key.indexOf("|") + 1), onChange: options.onChange });
          clients.set(key, client);
        }
        client.session.select(selectionFromParameters(node.parameters));
        // T2073b: a driven playout is read per frame, where the feeds are asked.
        if (!playoutIsDriven(node.parameters)) client.session.configure(playoutFromParameters(node.parameters));
        const topology = client.session.topology();
        if (topology !== undefined && !sizedFor(node, topology)) problems.push(...(await target.applyPatch(measure(node.id, topology))));
        const error = client.error();
        if (client.state() !== "open" && error !== undefined) {
          problems.push({ severity: "warning", code: "bodyMesh.unreachable", message: `Body Mesh In "${node.label ?? node.id}": ${error} This helper dials again every second.`, nodeId: node.id });
        }
        const people = client.stream.peopleProblem();
        if (people !== undefined) problems.push({ severity: "warning", code: "bodyMesh.people", message: `Body Mesh In "${node.label ?? node.id}": ${people}`, nodeId: node.id });
      }

      // What is registered follows the requests and the facts they are sized for.
      const sized = (node: GraphNode | undefined): string => `${String(node?.parameters["vertices"])}/${String(node?.parameters["triangles"])}/${String(node?.parameters["joints"])}`;
      const key = [
        ...takes.map((request) => `take|${request.nodeId}|${request.file}|${sized(nodes[request.nodeId])}`),
        ...[...wanted].map(([liveKey, node]) => `live|${liveKey}|${sized(node)}`),
      ].join("\n");
      if (key !== registeredKey) {
        unregister();
        registeredKey = key;
        const liveProblems = problems.splice(0);
        const feed = (nodeId: string, feeds: Record<BodySourceKey, (frame?: object) => BodyFeed | undefined>, ready: () => boolean, configure: (playout: PlayoutSettings) => void): void => {
          const ids = bodySourceIdsFor(nodeId);
          for (const source of Object.keys(feeds) as BodySourceKey[]) {
            registered.push(
              backend.registerMediaSource(ids[source], {
                currentFrame: (frame) => {
                  if (!ready()) return undefined;
                  // T2073b: the playout something drives, at this frame, before it is presented.
                  const playout = options.playout?.(nodeId, frame);
                  if (playout !== undefined) configure(playout);
                  return feeds[source](frame);
                },
              }),
            );
          }
        };
        /** T2028b: each file read once: the nodes that play it share its deck. */
        const read = new Map<string, BodyTake>();
        for (const request of takes) {
          if (request.file === "") {
            problems.push({ severity: "warning", code: "bodyMesh.take", message: `Body Mesh In "${request.label}" is set to Take and names no take.`, nodeId: request.nodeId });
            continue;
          }
          const local = localMediaFile(request.file, options.directory);
          if ("reason" in local) {
            problems.push({ severity: "warning", code: "bodyMesh.take", message: `Body Mesh In "${request.label}"'s take ${local.reason}.`, nodeId: request.nodeId });
            continue;
          }
          try {
            const take = read.get(local.path) ?? readTake(new Uint8Array(await readFile(local.path)));
            read.set(local.path, take);
            const facts = takeFacts(take);
            if (!sizedFor(nodes[request.nodeId], facts)) {
              // The write changes the key: the next sync registers at the take's size.
              problems.push(...(await target.applyPatch(measure(request.nodeId, facts))));
              continue;
            }
            const player = takeDeckFor(take).attach({ selection: request.selection, playout: request.playout, timing: request.timing });
            registered.push(() => player.release());
            feed(request.nodeId, player.feeds(() => request.timing), () => true, (playout) => player.configure(playout));
          } catch (error) {
            problems.push({ severity: "warning", code: "bodyMesh.take", message: `Body Mesh In "${request.label}": ${local.path} could not be read (${error instanceof Error ? error.message : String(error)}).`, nodeId: request.nodeId });
          }
        }
        for (const [liveKey, node] of wanted) {
          const client = clients.get(liveKey) as HmrStudioClient;
          const facts = node.parameters;
          // Fed only at the size the plan allocated: a sample of a topology not yet measured is held back.
          const ready = (): boolean => {
            const topology = client.session.topology();
            return topology !== undefined && facts["vertices"] === topology.vertices && facts["triangles"] === topology.triangles && facts["joints"] === topology.joints;
          };
          feed(node.id, bodySourceFeeds(client.session, liveFrameClock(() => performance.now())), ready, (playout) => client.session.configure(playout));
        }
        registeredProblems = problems.splice(0);
        problems.push(...liveProblems);
      }
      found = [...problems, ...registeredProblems];
    },
    problems: () => found,
    forget() {
      unregister();
      registeredProblems = [];
      for (const client of clients.values()) client.close();
      clients.clear();
      found = [];
    },
  };
}
