/**
 * WHAT THE PAGE AND ITS SAME-USER BROKER AGREE ON (T1851b, §V1045).
 *
 * The helper writes a PAGE credential into its 0600 handoff file (`bridge-handoff.ts`). A
 * page cannot read a file, so a process running as the same user reads it and hands it to
 * a Loom page OF ITS OWN ORIGIN: Electron main over preload IPC (`src/desktop/
 * bridge-credential.cjs`), or the dev server over one same-origin route
 * (`bridge-broker.ts`). This file holds the route, the header and the shape, and imports
 * nothing, so the page and the node side can both read it.
 */

/** The dev server's one broker route. Not under `src/` or `public/`, so no file shadows it. */
export const BRIDGE_BROKER_PATH = "/__loom/bridge-credential";

/**
 * A header the page sets on its request. A cross-origin page cannot send a custom header
 * without a CORS preflight, and the route answers no preflight.
 */
export const BRIDGE_BROKER_HEADER = "x-loom-bridge-broker";

/** What a broker hands the page: which helper process, and its page credential. */
export interface BrokerCredential {
  readonly pid: number;
  /** The helper's page credential. Never rendered, logged or stored by the page. */
  readonly token: string;
}

/** Reads a broker's answer field by field; anything else is "no helper". */
export function parseBrokerCredential(value: unknown): BrokerCredential | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const pid = record["pid"];
  const token = record["token"];
  if (typeof pid !== "number" || typeof token !== "string" || token.length === 0) return null;
  return { pid, token };
}
