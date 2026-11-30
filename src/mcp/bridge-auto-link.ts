import {
  BRIDGE_BROKER_HEADER,
  BRIDGE_BROKER_PATH,
  parseBrokerCredential,
  type BrokerCredential,
} from "./bridge-broker-wire.ts";
import type { McpTransportRegistry, McpTransportStatus } from "./connections.ts";

/**
 * THE LINK WITHOUT A TYPED CODE (T1851b, §V1045).
 *
 * ## What changed, and what did not
 *
 * T451 ruled that nothing dials the bridge on load, and T925 allowed one exception: a code
 * this tab attached with, kept in `sessionStorage`. That made every new tab, every helper
 * restart and every switch between the browser and the desktop app a pairing ceremony.
 *
 * The consent is what the rule protected, not the typing. A person allows THIS ORIGIN once
 * (the Allow button), and that is remembered as a flag in `localStorage`. The flag is not
 * a secret: it opens nothing by itself. The credential that opens the bridge is the
 * helper's page token, which lives only in the 0600 handoff file and reaches the page from
 * a same-user broker each time. So the T925 objection to `localStorage`, a stale control
 * secret left on disk, does not apply: nothing secret is stored by the page at all.
 *
 * ## The rules this file keeps
 *
 *  - No consent, no dial. A helper that is found is SHOWN, and a person presses Allow.
 *  - A person's Disconnect withdraws the consent (`revoke`), so the next poll does not
 *    undo it.
 *  - Another Loom window holding the slot is never taken from automatically: the row
 *    offers Take over and this file dials nothing while it does.
 *  - A credential that was refused or could not connect is not tried again. A helper that
 *    restarts publishes a new one, and that one is tried once.
 *  - A hidden browser tab does not poll, so the tab in front is the one that links. The
 *    desktop app polls hidden too (`linksWhileHidden`): it has one editor window, and macOS
 *    reports that window hidden whenever another one covers it.
 *
 * ## The desktop app links with no click (T1870b, §V1045 as amended 2026-11-28)
 *
 * The owner, after the first live run of the Allow click in the desktop app: *"it should
 * autopair"*. In the desktop app the credential comes from Electron main over the preload,
 * which answers the app's own main frame only, and it is read from a file only this user
 * can read. Whoever started both the app and the helper is that user, so the file
 * permission is the consent, and a click would ask the same person the same question
 * again. `desktopBrokerConsent` is that rule as a `BrokerConsent`: allowed unless a person
 * disconnected. A browser tab keeps `localBrokerConsent` and its one Allow click, because
 * a tab's origin is shared with whatever else that browser profile has loaded from it.
 */

/** Something that can hand this page the live helper's page credential. */
export interface BridgeBroker {
  read(): Promise<BrokerCredential | null>;
}

/** The per-origin consent flag. Not a secret. Injectable for tests. */
export interface BrokerConsent {
  read(): boolean;
  write(): void;
  forget(): void;
}

/** Takes the current name, like the pairing key beside it (§V813: nothing legacy to orphan). */
const CONSENT_STORAGE_KEY = "loom.bridge.broker-consent.v1";

/**
 * The real flag. Every call is wrapped for the reason `sessionPairingMemory` gives: storage
 * can throw, and then the flag reads false and the person is asked, which is the safe side.
 */
export function localBrokerConsent(): BrokerConsent {
  const store = (): Storage | null => {
    try {
      return (globalThis.localStorage as Storage | undefined) ?? null;
    } catch {
      return null;
    }
  };
  return {
    read() {
      try {
        return store()?.getItem(CONSENT_STORAGE_KEY) === "1";
      } catch {
        return false;
      }
    },
    write() {
      try {
        store()?.setItem(CONSENT_STORAGE_KEY, "1");
      } catch {
        // Not remembered: this load still attaches, and the next one asks again.
      }
    },
    forget() {
      try {
        store()?.removeItem(CONSENT_STORAGE_KEY);
      } catch {
        // Nothing was stored that could be removed.
      }
    },
  };
}

/** Not a secret, and not a consent: the record that a person disconnected the desktop app. */
const DESKTOP_DECLINED_STORAGE_KEY = "loom.bridge.desktop-declined.v1";

/**
 * The desktop app's consent (T1870b, §V1045): ALLOWED UNLESS A PERSON DISCONNECTED.
 *
 * What is stored is the refusal, never the permission, so a profile that has never run
 * this code links with no click. `forget` is a person's Disconnect: it is written to
 * `localStorage`, so it holds across helper restarts and across a restart of the app, and
 * only a person's Allow (`write`) lifts it. It is also held in memory, so a profile whose
 * storage throws still respects the Disconnect for as long as the window lives.
 */
export function desktopBrokerConsent(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null): BrokerConsent {
  const store = (): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null => {
    if (storage !== undefined) return storage;
    try {
      return (globalThis.localStorage as Storage | undefined) ?? null;
    } catch {
      return null;
    }
  };
  let declinedHere = false;
  return {
    read() {
      if (declinedHere) return false;
      try {
        return store()?.getItem(DESKTOP_DECLINED_STORAGE_KEY) !== "1";
      } catch {
        // Storage that cannot be read cannot have recorded a Disconnect made in this window
        // (that one is `declinedHere`), and the same-user file is still the consent.
        return true;
      }
    },
    write() {
      declinedHere = false;
      try {
        store()?.removeItem(DESKTOP_DECLINED_STORAGE_KEY);
      } catch {
        // Nothing was stored that could be removed.
      }
    },
    forget() {
      declinedHere = true;
      try {
        store()?.setItem(DESKTOP_DECLINED_STORAGE_KEY, "1");
      } catch {
        // Held in memory for this window; the next start of the app links again.
      }
    },
  };
}

/**
 * Whether a page of this kind may look for the helper while its window is hidden.
 *
 * A browser profile can hold several Loom tabs, and the one in front is the one a person
 * means, so a hidden tab waits. The desktop app has ONE editor window, and it is "hidden"
 * to the page whenever a terminal covers it, which is exactly where the person sits when
 * they restart the helper. Measured 2026-11-30: after an MCP reconnect the app stayed
 * unlinked until its window was brought forward, and the agent ran against nothing.
 */
export function linksWhileHidden(page: "desktop" | "tab"): boolean {
  return page === "desktop";
}

/** The desktop app's broker: Electron main, through the preload's one fixed question. */
export function desktopBroker(host: unknown): BridgeBroker | null {
  const ask = (host as { loomDesktop?: { bridgeCredential?: unknown } } | undefined)?.loomDesktop?.bridgeCredential;
  if (typeof ask !== "function") return null;
  return {
    read: async () => parseBrokerCredential(await (ask as () => Promise<unknown>)()),
  };
}

/** The dev server's broker: one same-origin route (`bridge-broker.ts`). */
export function devServerBroker(fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)): BridgeBroker {
  return {
    async read() {
      const response = await fetcher(BRIDGE_BROKER_PATH, {
        headers: { [BRIDGE_BROKER_HEADER]: "1" },
        cache: "no-store",
        credentials: "omit",
      });
      // A refusal carries no `helper`, so it reads as "no helper" below.
      const body = (await response.json()) as { helper?: unknown } | null;
      return parseBrokerCredential(body?.helper);
    },
  };
}

export interface BridgeAutoLinkState {
  /** Whether the broker sees a live helper right now. */
  readonly helperFound: boolean;
  /** Whether a person has allowed this origin to link without the code. */
  readonly consented: boolean;
}

export interface BridgeAutoLinkOptions {
  readonly broker: BridgeBroker;
  readonly consent: BrokerConsent;
  /** Where the bridge row is read from: its state decides whether there is anything to do. */
  readonly registry: McpTransportRegistry;
  /** Attaches with the credential. The live bridge client's `connectWithCredential`. */
  readonly dial: (token: string) => void;
  /** Whether this window is in front. Defaults to true where there is no document. */
  readonly visible?: () => boolean;
  /** How often `start` polls. */
  readonly intervalMs?: number;
}

export interface BridgeAutoLink {
  /** Stable between changes: safe as a `useSyncExternalStore` snapshot. */
  snapshot(): BridgeAutoLinkState;
  subscribe(listener: () => void): () => void;
  /** A person allowed this origin. Remembers it and links now. */
  allow(): void;
  /** A person disconnected. Forgets the consent. */
  revoke(): void;
  /** One look at the broker, and one dial when every rule above permits it. */
  poll(): Promise<void>;
  /** Polls now and on the interval; returns the stop. */
  start(): () => void;
}

const DEFAULT_INTERVAL_MS = 3_000;

export function createBridgeAutoLink(options: BridgeAutoLinkOptions): BridgeAutoLink {
  const { broker, consent, registry, dial } = options;
  const visible = options.visible ?? ((): boolean => true);
  const listeners = new Set<() => void>();
  let state: BridgeAutoLinkState = { helperFound: false, consented: consent.read() };
  let polling = false;
  /** The credential last dialled, until an attach confirms it. Never dialled twice. */
  let dialled: string | null = null;

  const row = (): McpTransportStatus | undefined =>
    registry.snapshot().find((transport) => transport.kind === "bridge");

  const publish = (next: BridgeAutoLinkState): void => {
    if (next.helperFound === state.helperFound && next.consented === state.consented) return;
    state = next;
    for (const listener of listeners) listener();
  };

  // An attach that CONFIRMED clears the latch: if that link later drops (a socket blip, the
  // same helper), the same credential is good for one more try.
  registry.subscribe(() => {
    if (row()?.state === "connected") dialled = null;
  });

  const link: BridgeAutoLink = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    allow() {
      consent.write();
      dialled = null;
      publish({ ...state, consented: true });
      void link.poll();
    },
    revoke() {
      consent.forget();
      publish({ ...state, consented: false });
    },
    async poll() {
      if (polling || !visible()) return;
      const before = row()?.state;
      if (before === "connected" || before === "connecting") return;
      polling = true;
      let found: BrokerCredential | null;
      try {
        found = await broker.read();
      } catch {
        // The broker is a convenience: one that cannot answer reads as "no helper found",
        // which the chip shows, and the typed code still works.
        found = null;
      } finally {
        polling = false;
      }
      const consented = consent.read();
      publish({ helperFound: found !== null, consented });
      if (found === null || !consented) return;
      const now = row();
      if (now === undefined || now.state === "connected" || now.state === "connecting") return;
      if (now.takeOver != null) return;
      if (found.token === dialled) return;
      dialled = found.token;
      dial(found.token);
    },
    start() {
      void link.poll();
      const timer = setInterval(() => {
        void link.poll();
      }, options.intervalMs ?? DEFAULT_INTERVAL_MS);
      return () => {
        clearInterval(timer);
      };
    },
  };
  return link;
}
