import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LoomBus } from "@domain/commands/bus.ts";

/**
 * "Has this document changed since it was last written?" (T189, §V93).
 *
 * §V93 makes OPEN the one library verb that needs a confirmation, and a confirmation
 * needs something true to ask about. Nothing in the app tracked that yet, so this is it,
 * and it is deliberately the smallest true thing: the store's revision only moves when a
 * mutation commits (§V33), so a revision above the last written one IS unsaved work.
 *
 * `markSaved` is the other half — the composition root calls it after `project.save`
 * succeeds. Without that call the hook still errs toward asking, which is the safe
 * direction: an extra confirmation costs a keystroke, a skipped one costs the session.
 *
 * ## Opening replaces the BUS, not the mount — and that used to be got wrong here
 *
 * Opening replaces the whole runtime (see `src/app/project-commands.ts`), and this
 * docblock used to conclude "so a new document arrives with a fresh mount — clean, with
 * nothing to reset". It does not. `setRuntime` swaps a `useState` value inside a component
 * that stays mounted, so this hook keeps running with the SAME `savedAt` while `bus`
 * becomes a different object over a different store.
 *
 * The consequence was measurable and wrong in the obvious direction: every shipped example
 * carries `graph.revision: 1`, so opening one from the library compared 1 against the
 * empty document's 0 and the app claimed unsaved work before the user had touched
 * anything — the next New or Open asked a §V165 question with nothing to lose. Found while
 * wiring the starter network (`src/app/use-starter-project.ts`), which made it fire on
 * every product boot.
 *
 * So the baseline is REKEYED to the bus. A different bus means a different document, and a
 * document nobody has edited since it was opened is clean by definition — which is what
 * the paragraph above always meant, now stated in code rather than in prose. Rebased
 * during render rather than in an effect: an effect would leave one committed render
 * claiming the new document is already dirty, and a confirmation dialog racing a document
 * swap is exactly the wrong thing to be approximate about. See the note on the ref below
 * for why it is a ref and not state adjusted during render — the difference is load-bearing.
 *
 * ## The component catalogue is project state too (§T1540b)
 *
 * A component definition edit — a Store on a look instance, an edit inside a component —
 * changes the saved file without moving the document's revision. Given the catalogue, every
 * write it announces counts as unsaved work until the next `markSaved`, beside the revision.
 */
export interface DocumentDirty {
  readonly dirty: boolean;
  /** Record the current revision as written. */
  markSaved: () => void;
  /**
   * §T1872b: this document holds unsaved work it was OPENED with. A reload of the page
   * session reopens what was open from the autosave, and a document that was dirty before
   * the reload is dirty after it; nothing else may call this (an open is clean, above).
   */
  markUnsaved: () => void;
  /**
   * T1856b: the same answer as `dirty`, read at the moment of the call rather than at the
   * last render — what the `project.dirty` query reports, so a tool that edits and then asks
   * in the same turn is not told the document is still clean.
   */
  isDirty: () => boolean;
}

/** Just the catalogue's change signal (`ComponentRegistryView.subscribe`). */
export interface CatalogueChanges {
  subscribe(listener: () => void): () => void;
}

export function useDocumentDirty(bus: LoomBus, catalogue?: CatalogueChanges): DocumentDirty {
  // A count, not a flag: the baseline below records how many writes a save covered.
  const [catalogueWrites, setCatalogueWrites] = useState(0);
  useEffect(() => catalogue?.subscribe(() => setCatalogueWrites((count) => count + 1)), [catalogue]);
  const writesRef = useRef(catalogueWrites);
  writesRef.current = catalogueWrites;
  /**
   * The baseline, rebased on the bus. A REF, and that is not a style choice.
   *
   * The obvious spelling is `useState` adjusted during render, and it is wrong HERE for a
   * reason worth writing down, because it cost a debugging session: a render-phase state
   * update makes React discard the pass and re-run the component, and `useGraphCompile`'s
   * memo writes `lastCompile.current` DURING render. The re-run then classified the second
   * document against itself, `documentBoundary` came back false, and a load stopped
   * clearing temporal history — B106 exactly, reintroduced from four files away
   * (`tests/integration/document-boundary.test.tsx` and `load-history-reset.test.tsx`
   * caught it).
   *
   * A ref assignment costs no extra pass, and it is idempotent: a render that runs twice
   * for any other reason computes the same baseline from the same bus.
   */
  const baseline = useRef({ bus, revision: bus.store.getRevision(), catalogueWrites });
  if (baseline.current.bus !== bus) baseline.current = { bus, revision: bus.store.getRevision(), catalogueWrites };
  /**
   * T1652b — the snapshot is WHETHER THE DOCUMENT IS AHEAD OF THE BASELINE, not its revision.
   *
   * It was the revision, so this hook re-rendered its host on every write, and its host is
   * the composition root: a slider dragged for a second rendered `App` sixty times to learn,
   * sixty times, that the document was still dirty. The answer is a boolean and it changes
   * twice in a session of editing — at the first write after a save, and at the save. Every
   * write is still heard (the subscription is the store's own); only a CHANGE of the answer
   * renders. Read after the rebase above, so a new bus is asked against its own baseline.
   */
  const ahead = useSyncExternalStore(
    bus.store.subscribe,
    () => bus.store.getRevision() > baseline.current.revision,
    () => bus.store.getRevision() > baseline.current.revision,
  );

  // `markSaved` has to be visible, and a ref alone does not re-render. The counter is
  // only a nudge — `baseline` above is the value everything reads.
  const [, bump] = useState(0);
  const markSaved = useCallback(() => {
    baseline.current = { bus, revision: bus.store.getRevision(), catalogueWrites: writesRef.current };
    bump((count) => count + 1);
  }, [bus]);

  const markUnsaved = useCallback(() => {
    // Below every revision a store can report, so the document stays ahead until a save.
    baseline.current = { ...baseline.current, bus, revision: -1 };
    bump((count) => count + 1);
  }, [bus]);

  const isDirty = useCallback(
    () =>
      bus.store.getRevision() > baseline.current.revision ||
      writesRef.current > baseline.current.catalogueWrites,
    [bus],
  );

  return {
    dirty: ahead || catalogueWrites > baseline.current.catalogueWrites,
    markSaved,
    markUnsaved,
    isDirty,
  };
}
