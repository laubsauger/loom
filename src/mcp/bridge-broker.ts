import type { IncomingMessage, ServerResponse } from "node:http";
import { BRIDGE_PORT } from "../devices/transport/bridge-wire.ts";
import { BRIDGE_BROKER_HEADER, BRIDGE_BROKER_PATH, type BrokerCredential } from "./bridge-broker-wire.ts";
import { defaultHandoffDir, readHandoff } from "./bridge-handoff.ts";

/**
 * THE DEV SERVER'S BROKER ROUTE (T1851b, §V1045).
 *
 * The dev server runs as the user, so it can read the helper's 0600 handoff file; the page
 * it serves cannot. This route hands the helper's PAGE credential to that page and to
 * nothing else. The attacker is a page on another origin, above all another localhost
 * port, which passes the bridge's own loopback Origin fence. Every check below refuses it:
 *
 *  - the peer is a loopback socket, and `Host` is a loopback name on THIS server's port
 *    (a DNS-rebound name, or a server exposed on the LAN, is not);
 *  - `Sec-Fetch-Site` is exactly `same-origin`. The browser sets it and script cannot;
 *    another localhost port reads `same-site`, a foreign site `cross-site`, and a request
 *    without it (an old browser, a non-browser) is refused too;
 *  - `Origin`, when the browser sent one, is this server's own;
 *  - the page's own header is present, which a cross-origin page cannot send without a
 *    preflight this route never answers.
 *
 * It sends no CORS header, so even a response that left would be unreadable cross-origin,
 * and `Cross-Origin-Resource-Policy: same-origin` stops a no-cors embed. It is installed
 * by `configureServer` only: `vite preview` and a static host have no broker, and the
 * typed pairing code is the way in there.
 *
 * Relative imports only, and nothing but node built-ins behind them: `vite.config.ts`
 * loads this file before any path alias exists.
 */

export interface BrokerRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The peer's address, from the socket. */
  readonly remoteAddress: string | undefined;
  /** The port this server is listening on, from the socket. */
  readonly localPort: number | undefined;
}

export interface BrokerAnswer {
  readonly status: number;
  readonly body: string;
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];

const REFUSED: BrokerAnswer = { status: 403, body: JSON.stringify({ refused: true }) };

/**
 * Answers one request, or returns null when the request is for some other route.
 *
 * A refusal names nothing: the caller that earns one is not owed a reason.
 */
export function answerBrokerRequest(
  request: BrokerRequest,
  read: () => BrokerCredential | null,
): BrokerAnswer | null {
  if (request.url !== BRIDGE_BROKER_PATH) return null;
  if (request.method !== "GET") return REFUSED;
  if (request.remoteAddress === undefined || !LOOPBACK_PEERS.has(request.remoteAddress)) return REFUSED;
  const port = request.localPort;
  const host = request.headers["host"];
  if (port === undefined || typeof host !== "string") return REFUSED;
  if (!LOOPBACK_NAMES.some((name) => host === `${name}:${String(port)}`)) return REFUSED;
  if (request.headers["sec-fetch-site"] !== "same-origin") return REFUSED;
  const origin = request.headers["origin"];
  if (origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`) return REFUSED;
  if (request.headers[BRIDGE_BROKER_HEADER] !== "1") return REFUSED;
  return { status: 200, body: JSON.stringify({ helper: read() }) };
}

/** The live helper's page credential from the handoff file, or null. */
export function readBrokerCredential(
  directory: string = defaultHandoffDir(),
  port: number = BRIDGE_PORT,
): BrokerCredential | null {
  const handoff = readHandoff(directory, port);
  if (handoff === null || handoff.pageToken === undefined) return null;
  return { pid: handoff.pid, token: handoff.pageToken };
}

type Middleware = (request: IncomingMessage, response: ServerResponse, next: () => void) => void;

/** The route as a connect middleware. `read` is injectable so a test names its own file. */
export function bridgeBrokerMiddleware(read: () => BrokerCredential | null = readBrokerCredential): Middleware {
  return (request, response, next) => {
    const answer = answerBrokerRequest(
      {
        method: request.method,
        url: request.url,
        headers: request.headers,
        remoteAddress: request.socket.remoteAddress,
        localPort: request.socket.localPort,
      },
      read,
    );
    if (answer === null) {
      next();
      return;
    }
    response.writeHead(answer.status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    response.end(answer.body);
  };
}

/**
 * The Vite plugin `vite.config.ts` installs. `configureServer` runs before Vite's own
 * middlewares, so this route answers before the dev server's CORS handling can add a
 * header to it.
 */
export function bridgeBrokerPlugin(read?: () => BrokerCredential | null): {
  name: string;
  configureServer(server: { middlewares: { use(middleware: Middleware): unknown } }): void;
} {
  return {
    name: "loom-bridge-broker",
    configureServer(server) {
      server.middlewares.use(bridgeBrokerMiddleware(read));
    },
  };
}
