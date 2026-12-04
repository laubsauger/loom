import { z } from "zod";

import type { LoomBus } from "@domain/commands/bus.ts";
import { sharedForBus } from "@domain/commands/command-holder.ts";
import { nodeIdsInput } from "@domain/commands/input-schema.ts";
import { createTakeRecorder, TakeFormatError, type TakePlayer } from "@devices/body-take.ts";
import type { HmrStreamPool, HmrStudioClient } from "@devices/hmr-studio.ts";

/**
 * T1891b — WHERE THE APP KEEPS ITS BODY MESH CLIENTS, and the commands a Body Mesh In's pulses
 * fire: Capture Reference, and (T1922b) Record.
 *
 * The clients live in one page-global holder per bus (`sharedForBus`, §T719): the commands are
 * registered once and the hook that opens the clients (`use-body-mesh-sources.ts`) writes
 * them here, so a Vite update of either module still finds the other's object.
 */

declare module "@domain/types/commands.ts" {
  interface CommandMap {
    "bodyMesh.captureReference": {
      input: { nodeIds: readonly string[] };
      output: { captured: number };
    };
    "bodyMesh.record": {
      input: { nodeIds: readonly string[] };
      output: { recording: number };
    };
  }
}

export const BODY_MESH_CAPTURE_COMMAND = "bodyMesh.captureReference";
export const BODY_MESH_RECORD_COMMAND = "bodyMesh.record";

/** What a finished recording hands the page: the file, a name for it, and what it holds. */
export interface BodyTakeSaved {
  readonly nodeId: string;
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly frames: number;
  readonly seconds: number;
}

/** The open clients and takes, by FLAT node id (the id the plan's fed buffers are keyed by). */
export interface BodyMeshSessions {
  readonly clients: Map<string, HmrStudioClient>;
  /** T2028b: the streams those clients read, one per address (the hook makes it on first use). */
  streams?: HmrStreamPool;
  /** T1922b: the takes playing, for Capture Reference. */
  readonly takes: Map<string, TakePlayer>;
  /** T1922b: each live node's Record Seconds and name, as the hook last read them. */
  readonly recordings: Map<string, { readonly seconds: number; readonly label: string }>;
  /** T1922b: the nodes recording now. */
  readonly recording: Set<string>;
  /** T1922b: where a finished take goes (the hook sets it: the browser's download). */
  save?: (take: BodyTakeSaved) => void;
  /** T1922b: why a recording ended without a take, by node. */
  readonly failures: Map<string, string>;
  /** T1922b: told when a recording starts or ends (the hook re-reads its problems). */
  notify?: () => void;
}

export function bodyMeshSessionsFor(bus: object): BodyMeshSessions {
  return sharedForBus<BodyMeshSessions>(bus, BODY_MESH_CAPTURE_COMMAND, () => ({
    clients: new Map(),
    takes: new Map(),
    recordings: new Map(),
    recording: new Set(),
    failures: new Map(),
  }));
}

/**
 * Registers `bodyMesh.captureReference` and `bodyMesh.record` on `bus`, once.
 *
 * Capture Reference asks each named node's client (or take) to take the next sample of its
 * person as the reference; a node with nothing open (not part of the picture, or not
 * connected) is refused by name, so a pulse never quietly does nothing.
 *
 * Record records each named live node's stream for its Record Seconds, every person with the
 * camera picture (`createTakeRecorder`), and hands the take to the page's `save`. T2028b: the
 * stream is what is recorded, so two nodes on one address make one take, not two.
 */
export function registerBodyMeshCommands(bus: LoomBus): void {
  if (!bus.hasCommand(BODY_MESH_CAPTURE_COMMAND)) {
    bus.registerCommand({
      name: BODY_MESH_CAPTURE_COMMAND,
      inSession: "instance",
      inputSchema: z.object({ nodeIds: nodeIdsInput }).strict(),
      description: "Take the next sample of each named Body Mesh In's person as its reference pose (rest, restNormal, the joints' rest).",
      handler: (input, context) => {
        const sessions = bodyMeshSessionsFor(bus);
        const open = (nodeId: string): boolean => sessions.clients.has(nodeId) || sessions.takes.has(nodeId);
        const found = input.nodeIds.filter(open);
        const missing = input.nodeIds.filter((nodeId) => !open(nodeId));
        if (found.length === 0) {
          return {
            status: "rejected",
            output: { captured: 0 },
            diagnostics: [
              {
                severity: "error",
                code: "bodyMesh.notConnected",
                message: `No Body Mesh In stream is open for ${missing.join(", ")}: the node is not part of the picture, or the app has not opened it.`,
              },
            ],
          };
        }
        // §V36: a dry run says what WOULD be captured.
        if (!context.dryRun) {
          for (const nodeId of found) (sessions.clients.get(nodeId)?.session ?? sessions.takes.get(nodeId)?.session())?.capture();
        }
        return {
          status: context.dryRun ? "validated" : "applied",
          output: { captured: found.length },
          diagnostics: missing.map((nodeId) => ({
            severity: "warning" as const,
            code: "bodyMesh.notConnected",
            message: `No Body Mesh In stream is open for ${nodeId}.`,
            nodeId,
          })),
        };
      },
      rejectionOutput: () => ({ captured: 0 }),
    });
  }
  if (!bus.hasCommand(BODY_MESH_RECORD_COMMAND)) {
    bus.registerCommand({
      name: BODY_MESH_RECORD_COMMAND,
      inSession: "instance",
      inputSchema: z.object({ nodeIds: nodeIdsInput }).strict(),
      description: "Record each named live Body Mesh In's stream for its Record Seconds (every person, with the camera picture) and save it as a .loomtake.",
      handler: (input, context) => {
        const sessions = bodyMeshSessionsFor(bus);
        // T2028b: a recording is of the STREAM, once: a second node on an address being recorded is refused.
        const taken = new Set(Array.from(sessions.recording, (nodeId) => sessions.clients.get(nodeId)?.stream));
        const ready: string[] = [];
        for (const nodeId of input.nodeIds) {
          const client = sessions.clients.get(nodeId);
          if (client?.model() === undefined || taken.has(client.stream)) continue;
          taken.add(client.stream);
          ready.push(nodeId);
        }
        const refused = input.nodeIds.filter((nodeId) => !ready.includes(nodeId));
        const why = (nodeId: string): string =>
          sessions.recording.has(nodeId)
            ? `Body Mesh In ${nodeId} is recording already.`
            : sessions.clients.get(nodeId)?.model() !== undefined
              ? `Body Mesh In ${nodeId}'s stream (${sessions.clients.get(nodeId)?.url}) is being recorded already, by another node on that address.`
            : `Body Mesh In ${nodeId} has no live stream to record: its Source is Take, it is not part of the picture, or HMR Studio has not answered yet.`;
        if (ready.length === 0) {
          return {
            status: "rejected",
            output: { recording: 0 },
            diagnostics: refused.map((nodeId) => ({ severity: "error" as const, code: "bodyMesh.record", message: why(nodeId), nodeId })),
          };
        }
        if (!context.dryRun) for (const nodeId of ready) record(sessions, nodeId);
        return {
          status: context.dryRun ? "validated" : "applied",
          output: { recording: ready.length },
          diagnostics: refused.map((nodeId) => ({ severity: "warning" as const, code: "bodyMesh.record", message: why(nodeId), nodeId })),
        };
      },
      rejectionOutput: () => ({ recording: 0 }),
    });
  }
}

/** Records one node's stream for its Record Seconds, then saves the take. */
function record(sessions: BodyMeshSessions, nodeId: string): void {
  const client = sessions.clients.get(nodeId);
  const model = client?.model();
  if (client === undefined || model === undefined) return;
  const asked = sessions.recordings.get(nodeId) ?? { seconds: 20, label: nodeId };
  const startedAt = performance.now();
  const recorder = createTakeRecorder({ startedAt, source: client.url, ready: model });
  sessions.recording.add(nodeId);
  sessions.failures.delete(nodeId);
  sessions.notify?.();
  client.setPreview(true);
  let failure: string | undefined;
  const stop = client.listen((event) => {
    if (failure !== undefined) return;
    try {
      recorder.add(event);
    } catch (error) {
      if (!(error instanceof TakeFormatError)) throw error;
      failure = error.message;
    }
  });
  setTimeout(() => {
    stop();
    client.setPreview(false);
    sessions.recording.delete(nodeId);
    if (failure !== undefined || recorder.frames() === 0) {
      sessions.failures.set(nodeId, failure ?? `no mesh frame came in ${asked.seconds} s`);
    } else {
      sessions.save?.({ nodeId, name: `${asked.label}.loomtake`, bytes: recorder.finish(), frames: recorder.frames(), seconds: asked.seconds });
    }
    sessions.notify?.();
  }, asked.seconds * 1000);
}
