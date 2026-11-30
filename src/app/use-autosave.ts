import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildProjectFile,
  createAutosave,
  createIndexedDbSnapshotStore,
  findRestoreCandidate,
} from "@domain/project/index.ts";
import type { RestoreCandidate, SnapshotMeta, SnapshotStore } from "@domain/project/index.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { AppRuntime } from "./app-runtime.ts";

/**
 * Autosave, wired (T139, §V10).
 *
 * The scheduler, the retention ring and the IndexedDB adapter all landed built and
 * tested and none of them was reachable: nothing subscribed them to a commit. This is
 * that subscription, plus the two things a scheduler cannot do for itself — flush before
 * the tab goes away, and offer the newest snapshot back on the next launch.
 *
 * ## Failing loud
 *
 * `createIndexedDbSnapshotStore()` returns undefined where IndexedDB is not available:
 * private windows in some browsers, storage blocked by policy, a non-browser context.
 * The tempting behaviour is to shrug and continue, and it is the worst one available —
 * the user believes their work is being saved because the tool says it autosaves, and
 * finds out otherwise by losing it. So the absence becomes a diagnostic in the problems
 * tab AND a notice on screen, and the save/open commands still work by hand.
 *
 * ## Rate
 *
 * Every commit calls `notifyChange`; the debounce inside the scheduler is what turns a
 * 60 Hz parameter drag into one write. Serializing on every commit would be the obvious
 * mistake and it is the scheduler's job to avoid, not this hook's.
 *
 * ## The project is the document AND the component catalogue (§T1540b)
 *
 * Component definitions live outside the document (§V79), and a definition edit — a Store
 * on a look instance, any edit made inside a component, a publish, an import — commits to
 * the catalogue without moving the document's revision. Listening to the store alone, that
 * work reached a snapshot only with the next unrelated document edit, and the snapshot
 * carried no component library at all, so a restore dropped it anyway. So the catalogue is
 * a second change source, and a snapshot is the SAVE path's bytes (`buildProjectFile`),
 * stamped with the document's own `updatedAt` so an unchanged project stays byte-equal and
 * the scheduler's skip still works.
 */

export const AUTOSAVE_UNAVAILABLE_CODE = "project.autosave.unavailable";
export const AUTOSAVE_FAILED_CODE = "project.autosave.failed";

export interface AutosaveWiring {
  /** Problems-tab diagnostics: storage missing, or a write that failed. */
  readonly diagnostics: readonly RuntimeDiagnostic[];
  /** T465: empty the retained list; anything still real re-reports on its own. */
  clearDiagnostics(): void;
  /** True when there is no snapshot store at all — autosave is OFF, loudly. */
  readonly unavailable: boolean;
  /** Newest snapshot found at launch, if any. The prompt offers it (§T139). */
  readonly restore: RestoreCandidate | null;
  /**
   * The launch lookup has ANSWERED — `restore` is a finding, not a "not yet".
   *
   * `restore === null` cannot carry that on its own: it is the value both before the
   * IndexedDB round trip and after one that found nothing, and the starter-network
   * decision (`use-starter-project.ts`) turns on exactly that difference. Loading a
   * starter while the lookup is still in flight is how a starter lands on top of work
   * that was about to be offered back.
   *
   * True as soon as the answer is knowable, which includes "there is no store at all" —
   * that browser context has no snapshots to lose. It stays FALSE when the lookup
   * FAILED: an unreadable store is not the same claim as an empty one, and the safe
   * reading of "I could not tell" is "assume there is something there".
   */
  readonly restoreChecked: boolean;
  dismissRestore(): void;
  /**
   * T1884b: every snapshot the ring holds for the open project, newest first. The launch
   * prompt offers only the newest, and one edit after a Dismiss the newest is the open
   * document itself, so without this list an older snapshot is in storage and out of reach.
   * Empty where there is no store.
   */
  snapshots(): Promise<readonly SnapshotMeta[]>;
  /** T1884b: one snapshot's file text, exactly what a save would have written; undefined when it is gone. */
  snapshotText(key: string): Promise<string | undefined>;
  /** Forces any pending write. Awaited before a manual save and on unload. */
  flush(): Promise<void>;
}

export interface UseAutosaveOptions {
  /** Test seam. MUST be stable across renders — it is an effect dependency. */
  readonly createStore?: () => SnapshotStore | undefined;
  readonly debounceMs?: number;
  /** Skips the restore-on-launch lookup (a test that only cares about writes). */
  readonly restoreOnLaunch?: boolean;
}

const noop = async (): Promise<void> => {};

export function useAutosave(runtime: AppRuntime, options: UseAutosaveOptions = {}): AutosaveWiring {
  const { createStore = createIndexedDbSnapshotStore, debounceMs, restoreOnLaunch = true } = options;

  const [diagnostics, setDiagnostics] = useState<readonly RuntimeDiagnostic[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [restore, setRestore] = useState<RestoreCandidate | null>(null);
  const [restoreChecked, setRestoreChecked] = useState(false);
  const flushRef = useRef<() => Promise<void>>(noop);
  /** T1884b: the store and project of the live runtime, for the snapshot list. */
  const ringRef = useRef<{ store: SnapshotStore; projectId: string } | null>(null);

  useEffect(() => {
    const store = createStore();
    // A NEW runtime (open, new project) re-asks the question, so the previous answer
    // stops being one until this lookup lands.
    setRestoreChecked(false);

    if (store === undefined) {
      setUnavailable(true);
      setRestore(null);
      // Nothing is being snapshotted here, so there is nothing to restore — an answer,
      // not an absence of one.
      setRestoreChecked(true);
      setDiagnostics([
        {
          severity: "warning",
          code: AUTOSAVE_UNAVAILABLE_CODE,
          message: "IndexedDB is not available here, so this project is NOT being autosaved.",
          suggestion:
            "Save to a file with the Save button (or the save shortcut) — the snapshot ring needs storage this browser context does not offer.",
        },
      ]);
      return;
    }

    setUnavailable(false);
    setDiagnostics([]);
    ringRef.current = { store, projectId: runtime.invocation.projectId };

    const autosave = createAutosave({
      store,
      getDocument: () => runtime.projectDocument(),
      serialize: (document) =>
        buildProjectFile({ document, components: runtime.components.all(), now: () => document.updatedAt }).text,
      ...(debounceMs === undefined ? {} : { debounceMs }),
      onError: (error: unknown) => {
        setDiagnostics([
          {
            severity: "warning",
            code: AUTOSAVE_FAILED_CODE,
            message: `An autosave write failed: ${error instanceof Error ? error.message : String(error)}`,
            suggestion: "Save to a file to be sure; storage may be full or blocked.",
          },
        ]);
      },
    });

    flushRef.current = () => autosave.flush();
    const unsubscribe = runtime.bus.store.subscribe(() => autosave.notifyChange());
    const unsubscribeCatalogue = runtime.components.subscribe(() => autosave.notifyChange());

    // Best effort by construction: `beforeunload` cannot await. Flushing here still
    // turns "the last two seconds of edits" into "the last frame of them".
    const onUnload = () => {
      void autosave.flush();
    };
    if (typeof window !== "undefined") window.addEventListener("beforeunload", onUnload);

    let cancelled = false;
    if (restoreOnLaunch) {
      void findRestoreCandidate(store, runtime.invocation.projectId)
        .then((candidate) => {
          if (cancelled) return;
          setRestore(candidate ?? null);
          setRestoreChecked(true);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setDiagnostics((current) => [
            ...current,
            {
              severity: "info",
              code: AUTOSAVE_FAILED_CODE,
              message: `Could not read autosave snapshots: ${error instanceof Error ? error.message : String(error)}`,
            },
          ]);
        });
    }

    return () => {
      cancelled = true;
      if (typeof window !== "undefined") window.removeEventListener("beforeunload", onUnload);
      unsubscribe();
      unsubscribeCatalogue();
      autosave.dispose();
      flushRef.current = noop;
      ringRef.current = null;
    };
  }, [createStore, debounceMs, restoreOnLaunch, runtime]);

  const flush = useCallback(() => flushRef.current(), []);
  const dismissRestore = useCallback(() => setRestore(null), []);
  const snapshots = useCallback(async (): Promise<readonly SnapshotMeta[]> => {
    const ring = ringRef.current;
    if (ring === null) return [];
    return [...(await ring.store.list(ring.projectId))].sort((x, y) => y.savedAt - x.savedAt || y.revision - x.revision);
  }, []);
  const snapshotText = useCallback(async (key: string): Promise<string | undefined> => {
    const ring = ringRef.current;
    return ring === null ? undefined : (await ring.store.get(ring.projectId, key))?.body;
  }, []);

  // T465: the problems tab's Clear empties every ACCUMULATING source; anything still
  // real re-reports on its own and thereby proves it is live.
  const clearDiagnostics = useCallback(() => setDiagnostics([]), []);
  return {
    diagnostics,
    clearDiagnostics,
    unavailable,
    restore,
    restoreChecked,
    dismissRestore,
    snapshots,
    snapshotText,
    flush,
  };
}
