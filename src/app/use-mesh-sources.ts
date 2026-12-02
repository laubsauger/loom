import { useEffect, useRef, useState } from "react";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { GraphDocument } from "@domain/types/graph.ts";
import type { PreparedMesh } from "@/points/mesh.ts";
import type { LoomBackend } from "@runtime/backend/index.ts";
import type { AppRuntime } from "./app-runtime.ts";
import { loadMeshes, meshRequests, meshRequestsKey } from "./mesh-loader.ts";

/**
 * T1353b — Mesh File In, wired: the app half of `meshFileIn`.
 *
 * The node declares two fed buffers keyed by `meshSourceIdsFor(nodeId)` and is SIZED by
 * its Vertices/Triangles parameters. This hook is what makes both true: it reads the file
 * each node names, prepares it through `prepareMesh` (the path the headless harness takes,
 * so an offline render feeds the same bytes), registers the two sources, and — only when
 * they differ — writes the measured facts back through the bus as one `setParameters`
 * patch (§V29). The facts are compile-time, so that write is what recompiles the node at
 * the file's size; the sources are already registered by then and the upload lands on the
 * first frame of the new plan.
 *
 * A file that will not decode or a selection that matches nothing registers nothing and
 * says why. An internal mesh's measured facts belong to its owning instance's overrides,
 * never the shared definition; already measured internal meshes feed their flat sources.
 *
 * HONEST LIMIT: the decode runs on the main thread. A 100 MB export takes on the order of
 * a second, once per file and selection; moving it to a worker is the follow-up if a
 * scene's reload makes that visible.
 *
 * T1899b: the loop itself (read, prepare, measure, register) is `loadMeshes` in
 * `mesh-loader.ts`, which the headless helper runs too. What stays here is what a tab owns:
 * `fetch`, the bus this runtime holds, the caches' lifetime and the effect's cancellation.
 *
 * VNB8: the two caches below live as long as ONE DOCUMENT, not as long as the app. They used
 * to outlive every load: rebuild a GLB on disk, open a project sized for the new export, and
 * the loader measured the bytes it had read hours earlier and wrote THEIR counts back over
 * the project's — a Point Kernel sized to the new mesh then refused it and the document
 * stopped compiling. Every load mints a new `documentIdentity` (`app-runtime.ts`), so a new
 * identity drops both caches and re-runs the effect: opening a project reads its files.
 */

export interface MeshWiring {
  readonly diagnostics: readonly RuntimeDiagnostic[];
}

const NO_DIAGNOSTICS: readonly RuntimeDiagnostic[] = [];

export function useMeshSources(runtime: AppRuntime, backend: LoomBackend | null, graph: GraphDocument): MeshWiring {
  const [diagnostics, setDiagnostics] = useState<readonly RuntimeDiagnostic[]>(NO_DIAGNOSTICS);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  /** File bytes by URL, so a Select edit re-prepares without re-reading the file. */
  const filesRef = useRef(new Map<string, Promise<Uint8Array>>());
  /** Prepared meshes by `file|select`: the facts write re-runs the effect, not the decode. */
  const preparedRef = useRef(new Map<string, PreparedMesh | null>());
  /** VNB8: the document those caches were filled for. */
  const cachedForRef = useRef<string | null>(null);
  const documentIdentity = runtime.documentIdentity;

  const requests = meshRequests(graph);
  // A flat string, so an unrelated recompile does not re-open every mesh.
  const key = meshRequestsKey(requests);

  useEffect(() => {
    if (backend === null || key === "") {
      setDiagnostics(NO_DIAGNOSTICS);
      return;
    }
    let cancelled = false;
    const unregisters: Array<() => void> = [];
    if (cachedForRef.current !== documentIdentity) {
      cachedForRef.current = documentIdentity;
      filesRef.current.clear();
      preparedRef.current.clear();
    }

    const readFile = (url: string): Promise<Uint8Array> => {
      const cached = filesRef.current.get(url);
      if (cached !== undefined) return cached;
      const loading = fetch(url).then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status} reading ${url}`);
        return new Uint8Array(await response.arrayBuffer());
      });
      filesRef.current.set(url, loading);
      loading.catch(() => filesRef.current.delete(url));
      return loading;
    };

    void (async () => {
      const found = await loadMeshes(requests, {
        readFile,
        prepared: preparedRef.current,
        storedNode: (nodeId) => runtimeRef.current.flattened.current().graph.nodes[nodeId],
        applyPatch: async (operation) => {
          const bus = runtimeRef.current.bus;
          const result = await bus.execute("graph.applyPatch", {
            baseRevision: bus.store.getRevision(), label: "Measure mesh", operations: [operation],
          }, runtimeRef.current.invocation);
          return result.status !== "applied" ? result.diagnostics : [];
        },
        register: (sourceId, bytes) => {
          unregisters.push(backend.registerMediaSource(sourceId, { currentFrame: () => ({ frameId: 1, bytes: typeof bytes === "function" ? bytes() : bytes }) }));
        },
        cancelled: () => cancelled,
      });
      if (found !== null) setDiagnostics(found.length === 0 ? NO_DIAGNOSTICS : [...found]);
    })();

    return () => {
      cancelled = true;
      for (const unregister of unregisters) unregister();
    };
    // `requests` is derived from `key`; the key is the dependency by design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, key, documentIdentity]);

  return { diagnostics };
}
