/**
 * The helper credential a same-user broker handed this page, shared by the roles that may
 * use it (owner, 2026-11-29: "I don't want this extra security layer, especially not in the
 * desktop app").
 *
 * A window linked with one click got its link from a broker that could read the helper's
 * 0600 handoff file: Electron main, or the dev server answering its own origin. That proves
 * the same thing a typed pairing code proves, that this page belongs to the person who runs
 * the helper. Until this day it opened the agent role only, and devices (OSC, a laser, the
 * Vision worker, the phone door) still asked for the code, which in the desktop app is
 * printed where nobody reads it. Now the one link carries both. The terminal role is not
 * part of it: a shell as the user stays behind the typed code (§T1852b).
 *
 * Held in memory only, never stored: the broker hands a fresh one whenever a page asks, and
 * a helper that restarted has a new one. Lives under `src/devices/` because the device
 * client reads it and nothing here may import `src/mcp/`; the agent side publishes into it.
 */
export interface LinkCredentialSource {
  /** The credential last handed over, or null. */
  read(): string | null;
  /** A broker handed a credential (again). Every subscriber is told, with the token. */
  publish(token: string): void;
  subscribe(listener: (token: string) => void): () => void;
}

export function createLinkCredentialSource(): LinkCredentialSource {
  let current: string | null = null;
  const listeners = new Set<(token: string) => void>();
  return {
    read: () => current,
    publish(token) {
      if (token === "") return;
      current = token;
      for (const listener of [...listeners]) listener(token);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The page's one source: the agent link publishes, the device client subscribes. */
export const pageLinkCredential: LinkCredentialSource = createLinkCredentialSource();
