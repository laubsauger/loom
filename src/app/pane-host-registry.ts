import { createContext, useContext } from "react";
import type { LayoutStorage } from "./layout-storage.ts";
import type { PaneKey } from "./pane-tree.ts";

/**
 * Who owns each pane's permanent portal target (T193, §V96). Split out of
 * `pane-portal.tsx` by T1315b so that file exports only components.
 *
 * The context lives here rather than beside its provider for the reason the rule exists:
 * a Fast Refresh that re-evaluates the provider module would call `createContext` again,
 * and every consumer below would silently fall back to `null` — which this hook reports
 * as "not inside a <PaneHostProvider>".
 */

export interface PaneHostRegistry {
  /** The pane's permanent portal target. Created on first ask, never replaced. */
  container(paneId: PaneKey): HTMLElement;
}

export const PaneHostContext = createContext<PaneHostRegistry | null>(null);

export function usePaneHosts(): PaneHostRegistry {
  const registry = useContext(PaneHostContext);
  if (registry === null) {
    throw new Error("Pane content and outlets must be rendered inside <PaneHostProvider>.");
  }
  return registry;
}

/**
 * WHICH tab a pane's content is mounted for, and the storage the shell keeps its layout in
 * (§T1865b). Two tabs of one role are handed the same element (`contents[tab.role]`), so
 * nothing inside it can tell them apart without this; a viewer needs to, to remember its
 * own output beside the layout.
 */
export interface PaneSlot {
  readonly key: PaneKey;
  readonly storage: LayoutStorage | null;
}

export const PaneSlotContext = createContext<PaneSlot | null>(null);

/** Null outside a shell: a pane rendered on its own has no tab and remembers nothing. */
export function usePaneSlot(): PaneSlot | null {
  return useContext(PaneSlotContext);
}
