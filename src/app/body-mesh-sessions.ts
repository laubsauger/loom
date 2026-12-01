import { z } from "zod";

import type { LoomBus } from "@domain/commands/bus.ts";
import { sharedForBus } from "@domain/commands/command-holder.ts";
import { nodeIdsInput } from "@domain/commands/input-schema.ts";
import type { HmrStudioClient } from "@devices/hmr-studio.ts";

/**
 * T1891b — WHERE THE APP KEEPS ITS BODY MESH CLIENTS, and the command a Body Mesh In's
 * Capture Reference pulse fires.
 *
 * The clients live in one page-global holder per bus (`sharedForBus`, §T719): the command is
 * registered once and the hook that opens the clients (`use-body-mesh-sources.ts`) writes
 * them here, so a Vite update of either module still finds the other's object.
 */

declare module "@domain/types/commands.ts" {
  interface CommandMap {
    "bodyMesh.captureReference": {
      input: { nodeIds: readonly string[] };
      output: { captured: number };
    };
  }
}

export const BODY_MESH_CAPTURE_COMMAND = "bodyMesh.captureReference";

/** The open clients, by FLAT node id (the id the plan's fed buffers are keyed by). */
export interface BodyMeshSessions {
  readonly clients: Map<string, HmrStudioClient>;
}

export function bodyMeshSessionsFor(bus: object): BodyMeshSessions {
  return sharedForBus<BodyMeshSessions>(bus, BODY_MESH_CAPTURE_COMMAND, () => ({ clients: new Map() }));
}

/**
 * Registers `bodyMesh.captureReference` on `bus`, once. It asks each named node's client to
 * take the next sample of its person as the reference; a node with no open client (not part
 * of the picture, or not connected) is refused by name, so a pulse never quietly does nothing.
 */
export function registerBodyMeshCommands(bus: LoomBus): void {
  if (bus.hasCommand(BODY_MESH_CAPTURE_COMMAND)) return;
  bus.registerCommand({
    name: BODY_MESH_CAPTURE_COMMAND,
    inSession: "instance",
    inputSchema: z.object({ nodeIds: nodeIdsInput }).strict(),
    description: "Take the next sample of each named Body Mesh In's person as its reference pose (rest, restNormal, the joints' rest).",
    handler: (input, context) => {
      const clients = bodyMeshSessionsFor(bus).clients;
      const found = input.nodeIds.filter((nodeId) => clients.has(nodeId));
      const missing = input.nodeIds.filter((nodeId) => !clients.has(nodeId));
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
      if (!context.dryRun) for (const nodeId of found) clients.get(nodeId)?.session.capture();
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
