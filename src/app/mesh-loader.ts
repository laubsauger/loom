import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument, GraphNode } from "@domain/types/graph.ts";
import type { NodeId } from "@domain/types/ids.ts";
import { GlbDecodeError, type MeshFrame } from "@domain/mesh/glb.ts";
import { storedStaticValue } from "@domain/parameters/slots.ts";
import { enteredThrough } from "@domain/components/addressing.ts";
import type { GraphPatchOperation } from "@domain/types/patch.ts";
import { meshSourceIdsFor, prepareMesh, type PreparedMesh } from "@/points/mesh.ts";

/**
 * T1899b — THE MESH LOADER'S LOOP, with no React in it: what `useMeshSources` (the app) and
 * the headless helper (`mcp/headless-server.ts`) both run, so a Mesh File In is read, measured and fed
 * the same way with or without a tab.
 *
 * For each Mesh File In that names a file: read it, prepare it through `prepareMesh` (the
 * path the headless harness takes too), and — only when they differ — write the measured
 * facts back as one `setParameters` patch. The facts are compile-time, so that write is what
 * recompiles the node at the file's size, and it changes the request's `sized`, which is the
 * caller's cue to run the loop again; a node already sized for its file gets its sources
 * registered. A file that will not read or decode, or a selection that matches nothing,
 * registers nothing and says why.
 *
 * The caller owns what differs between the two hosts: where a file's bytes come from
 * (`fetch` in a tab, the disk in the helper), how a patch reaches the bus, the caches'
 * lifetime, and when a run is abandoned.
 */

export interface MeshRequest {
  readonly nodeId: NodeId;
  readonly file: string;
  readonly select: string;
  /** T1410b: the chosen clip and its bake rate ("" = none). */
  readonly clip: string;
  readonly clipRate: number;
  /** T1424b: the Lamps groups — they add the `lamp` attribute, so they are part of the decode. */
  readonly lamps: string;
  /** T1581b: the frame the vertices are decoded in. */
  readonly frame: MeshFrame;
  /** The node's stored facts, so a written measurement re-runs the loop (T1401b: joints too — a skin changes the layout, not the counts). */
  readonly sized: string;
}

export function meshRequests(graph: GraphDocument): MeshRequest[] {
  const requests: MeshRequest[] = [];
  for (const node of Object.values(graph.nodes)) {
    if (node.type !== "meshFileIn") continue;
    const file = storedStaticValue(node.parameters["file"]);
    if (typeof file !== "string" || file === "") continue;
    const select = node.parameters["select"];
    const clip = node.parameters["clip"];
    const clipRate = node.parameters["clipRate"];
    const lamps = node.parameters["lamps"];
    const frame = node.parameters["frame"];
    requests.push({
      nodeId: node.id,
      file,
      select: typeof select === "string" ? select : "",
      clip: typeof clip === "string" ? clip.trim() : "",
      clipRate: typeof clipRate === "number" ? clipRate : 30,
      lamps: typeof lamps === "string" ? lamps : "",
      // T1581b: the frame the vertices are decoded in (Mesh File In's Frame).
      frame: frame === "object" || frame === "part" ? frame : "world",
      sized: `${String(node.parameters["vertices"])}/${String(node.parameters["triangles"])}/${String(node.parameters["parts"])}/${String(node.parameters["joints"])}/${String(node.parameters["clips"])}/${String(node.parameters["clipFrames"])}/${String(node.parameters["frameOrigin"])}`,
    });
  }
  return requests.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
}

/** A flat string of everything a run depends on, so an unrelated recompile does not re-open every mesh. */
export function meshRequestsKey(requests: readonly MeshRequest[]): string {
  return requests.map((request) => `${request.nodeId}|${request.file}|${request.select}|${request.clip}@${request.clipRate}|${request.lamps}|${request.frame}|${request.sized}`).join("\n");
}

export interface MeshLoadHost {
  /** The bytes of the file a node names. A rejection is reported on the node as `mesh.read`. */
  readFile(file: string): Promise<Uint8Array>;
  /** Prepared meshes by file and decode settings: the facts write re-runs the loop, not the decode. */
  readonly prepared: Map<string, PreparedMesh | null>;
  /** The node as the flattened document holds it now. */
  storedNode(nodeId: NodeId): GraphNode | undefined;
  /** Applies one "Measure mesh" patch through the bus (§V29); the diagnostics of one that did not apply. */
  applyPatch(operation: GraphPatchOperation): Promise<readonly RuntimeDiagnostic[]>;
  /**
   * Registers one fed buffer. The caller keeps what it needs to take it back. T1930b: `bytes`
   * may be a function, called when a plan first asks for the source (the one-ring, built only
   * for a mesh something reads it from).
   */
  register(sourceId: string, bytes: Uint8Array | (() => Uint8Array)): void;
  /** True once this run's results are no longer wanted. */
  cancelled(): boolean;
}

/** Runs the loop once over `requests`. Null when the run was abandoned; otherwise what it found. */
export async function loadMeshes(requests: readonly MeshRequest[], host: MeshLoadHost): Promise<RuntimeDiagnostic[] | null> {
  const found: RuntimeDiagnostic[] = [];

  /**
   * True when the node is already sized for this file. Otherwise writes the facts (the
   * write changes `sized`, which re-runs the loop) and answers false: registering
   * now would offer the stand-in's one-vertex buffer a whole file's bytes.
   */
  const sizedFor = async (nodeId: NodeId, facts: PreparedMesh["facts"]): Promise<boolean> => {
    const stored = host.storedNode(nodeId);
    if (stored === undefined) {
      found.push({
        severity: "error",
        code: "node.missing",
        message: `Mesh "${nodeId}" no longer exists in the flattened document.`,
        nodeId,
      });
      return false;
    }
    const writeFacts = async (parameters: Extract<GraphPatchOperation, { op: "setParameters" }>["parameters"]): Promise<void> => {
      const address = enteredThrough(nodeId);
      const operation: GraphPatchOperation = { op: "setParameters", nodeId: address?.instance ?? nodeId, parameters,
        ...(address === undefined ? {} : { internalNodeId: address.rest }),
      };
      found.push(...await host.applyPatch(operation));
    };
    const parameters = stored.parameters;
    // An unskinned node may never have stored Joints at all: absent reads as the empty table.
    const joints = typeof parameters["joints"] === "string" ? parameters["joints"] : "";
    // T1410b: absent clip facts read as the no-clip file's ("" and 0).
    const clips = typeof parameters["clips"] === "string" ? parameters["clips"] : "";
    const clipFrames = typeof parameters["clipFrames"] === "number" ? parameters["clipFrames"] : 0;
    // T1581b: absent reads as the world frame's (empty).
    const frameOrigin = typeof parameters["frameOrigin"] === "string" ? parameters["frameOrigin"] : "";
    if (
      parameters["vertices"] === facts.vertices &&
      parameters["triangles"] === facts.triangles &&
      parameters["parts"] === facts.parts &&
      joints === facts.joints &&
      clips === facts.clips &&
      clipFrames === facts.clipFrames &&
      frameOrigin === facts.frameOrigin
    ) {
      /* T1598b: Bounds sizes NOTHING, so it is not part of "sized for this file": a
         document saved before it existed, or a mesh inside a component, still feeds.
         It is written beside the facts, and on its own when it is all that is missing. */
      if (parameters["bounds"] !== facts.bounds) {
        await writeFacts({ bounds: facts.bounds });
      }
      return true;
    }
    await writeFacts({ ...facts });
    return false;
  };

  for (const request of requests) {
    const preparedKey = `${request.file}|${request.select}|${request.clip}@${request.clipRate}|${request.lamps}|${request.frame}`;
    let prepared: PreparedMesh | null;
    try {
      const cached = host.prepared.get(preparedKey);
      prepared = cached !== undefined ? cached : prepareMesh(await host.readFile(request.file), request.select, request.clip === "" ? {} : { name: request.clip, rate: request.clipRate }, request.lamps, request.frame);
      host.prepared.set(preparedKey, prepared);
    } catch (error) {
      found.push({
        severity: "error",
        code: error instanceof GlbDecodeError ? "mesh.decode" : "mesh.read",
        message: `Mesh "${request.nodeId}": ${error instanceof Error ? error.message : String(error)}`,
        nodeId: request.nodeId,
      });
      continue;
    }
    if (host.cancelled()) return null;
    if (prepared === null) {
      found.push({
        severity: "warning",
        code: "mesh.empty",
        message: `Mesh "${request.nodeId}": ${request.select === "" ? "the file holds no triangles" : `Select "${request.select}" matches no triangles`}.`,
        nodeId: request.nodeId,
      });
      continue;
    }
    for (const warning of prepared.mesh.warnings) {
      found.push({ severity: "info", code: "mesh.note", message: `Mesh "${request.nodeId}": ${warning}`, nodeId: request.nodeId });
    }
    if (!await sizedFor(request.nodeId, prepared.facts)) continue;
    if (host.cancelled()) return null;
    const ids = meshSourceIdsFor(request.nodeId);
    host.register(ids.points, prepared.points);
    host.register(ids.indices, prepared.indices);
    // T1410b: the chosen clip's baked poses.
    if (prepared.pose !== undefined) host.register(ids.pose, prepared.pose);
    // T1930b: the one-ring, built on the first frame a plan binds it.
    host.register(ids.ring, prepared.ring);
  }
  return host.cancelled() ? null : found;
}
