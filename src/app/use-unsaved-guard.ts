import { useEffect } from "react";

/**
 * Leaving with unsaved changes asks first (owner, 2026-12-01).
 *
 * While the document is dirty, a browser tab prevents `beforeunload`, so the browser shows
 * its own "Leave site?" question; a clean document sets no listener and leaves without one.
 *
 * The desktop app asks with its own dialog instead (`src/desktop/unload-gate.cjs`), and it
 * must be the only thing that prevents the unload there: main drains native GPU references
 * and then closes or reloads, and a page listener that still prevented it would turn that
 * second unload into a loop. So inside the desktop host this hook only tells the preload
 * the flag (`lifecycle.setUnsaved`). A browser has no such bridge, and the hook needs none.
 */
interface DesktopLifecycle {
  setUnsaved(unsaved: boolean): void;
}

function desktopLifecycle(): DesktopLifecycle | undefined {
  const lifecycle = (window as Window & { loomDesktop?: { lifecycle?: Partial<DesktopLifecycle> } }).loomDesktop?.lifecycle;
  return typeof lifecycle?.setUnsaved === "function" ? (lifecycle as DesktopLifecycle) : undefined;
}

export function useUnsavedGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty || typeof window === "undefined") return;
    const desktop = desktopLifecycle();
    if (desktop !== undefined) {
      desktop.setUnsaved(true);
      return () => desktop.setUnsaved(false);
    }
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Browsers before the standard (Chrome/Edge < 119) ask only when this is set.
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [dirty]);
}
