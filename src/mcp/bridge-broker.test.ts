import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createViteServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { BRIDGE_PORT } from "@devices/transport/bridge-wire.ts";

import { BRIDGE_BROKER_HEADER, BRIDGE_BROKER_PATH } from "./bridge-broker-wire.ts";
import { bridgeBrokerMiddleware, bridgeBrokerPlugin, readBrokerCredential } from "./bridge-broker.ts";
import { defaultHandoffDir, handoffPath, writeHandoff } from "./bridge-handoff.ts";

/**
 * THE DEV SERVER'S BROKER ROUTE, OVER REAL HTTP (T1851b, §V1045).
 *
 * The route hands out the credential that attaches an agent to the open document, so what
 * is asserted is the BODY a caller reads back. The attacker is a page on another origin,
 * above all another localhost port; each refusal is paired with the same-origin request
 * that differs from it in one header and is served, so no check passes by refusing all.
 */

const SECRET = "page-credential-for-the-test";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function brokerServer(): Promise<number> {
  const middleware = bridgeBrokerMiddleware(() => ({ pid: 4242, token: SECRET }));
  const server: Server = createServer((request, response) => {
    middleware(request, response, () => {
      response.writeHead(404).end("not the broker");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly headers: IncomingHttpHeaders;
}

/** One raw request: node sets no `Sec-Fetch-*` or `Origin` of its own, so each is chosen. */
async function ask(
  port: number,
  headers: Record<string, string>,
  options: { path?: string; method?: string } = {},
): Promise<Answer> {
  return await new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      { host: "127.0.0.1", port, path: options.path ?? BRIDGE_BROKER_PATH, method: options.method ?? "GET", headers },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/** What the app's own page sends from `origin` on the server's own port. */
function sameOrigin(port: number, host = "127.0.0.1"): Record<string, string> {
  return { Host: `${host}:${String(port)}`, "Sec-Fetch-Site": "same-origin", [BRIDGE_BROKER_HEADER]: "1" };
}

describe("the broker route serves the page of its own origin (T1851b)", () => {
  it("hands a same-origin request the live helper's credential, uncached and with no CORS header", async () => {
    const port = await brokerServer();
    for (const host of ["127.0.0.1", "localhost"]) {
      const answer = await ask(port, sameOrigin(port, host));
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toEqual({ helper: { pid: 4242, token: SECRET } });
      expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
      expect(answer.headers["cache-control"]).toBe("no-store");
      expect(answer.headers["cross-origin-resource-policy"]).toBe("same-origin");
    }
    // A browser adds `Origin` to some same-origin requests; its own origin is accepted.
    const withOrigin = await ask(port, { ...sameOrigin(port), Origin: `http://127.0.0.1:${String(port)}` });
    expect(withOrigin.body).toContain(SECRET);
  });

  it("says there is no helper, rather than refusing, when none is running", async () => {
    const middleware = bridgeBrokerMiddleware(() => null);
    const server = createServer((request, response) => middleware(request, response, () => response.end()));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const answer = await ask(port, sameOrigin(port));
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ helper: null });
  });
});

describe("the broker route refuses everything that is not its own page (T1851b)", () => {
  it("refuses a page on another localhost port, a foreign site, a rebound name and a non-browser", async () => {
    const port = await brokerServer();
    const own = sameOrigin(port);
    // The one request all of these differ from is served.
    expect((await ask(port, own)).body).toContain(SECRET);

    const hostile: Array<[string, Record<string, string>]> = [
      // Another localhost port is the same SITE, and the browser says so.
      ["another localhost port", { ...own, "Sec-Fetch-Site": "same-site", Origin: "http://localhost:3000" }],
      ["a foreign site", { ...own, "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" }],
      // A request that claims same-origin and names another origin is believed on neither.
      ["a foreign Origin beside a same-origin claim", { ...own, Origin: "http://localhost:3000" }],
      ["another port's Origin on this host", { ...own, Origin: "http://127.0.0.1:3000" }],
      ["a sandboxed frame", { ...own, Origin: "null" }],
      // DNS rebinding: the name resolves here, and is not a loopback name.
      ["a rebound name", { ...own, Host: `evil.example:${String(port)}` }],
      ["a loopback name on another port", { ...own, Host: "127.0.0.1:3000" }],
      ["no Sec-Fetch-Site (an old browser, a script)", { Host: own["Host"] ?? "", [BRIDGE_BROKER_HEADER]: "1" }],
      ["a navigation", { ...own, "Sec-Fetch-Site": "none" }],
      ["no page header (a plain embed)", { Host: own["Host"] ?? "", "Sec-Fetch-Site": "same-origin" }],
    ];
    for (const [who, headers] of hostile) {
      const answer = await ask(port, headers);
      expect(answer.status, who).toBe(403);
      expect(answer.body, who).not.toContain(SECRET);
      expect(answer.headers["access-control-allow-origin"], who).toBeUndefined();
    }
  });

  it("answers GET only, never a preflight, and leaves every other path to the server", async () => {
    const port = await brokerServer();
    for (const method of ["POST", "OPTIONS", "HEAD"]) {
      const answer = await ask(port, sameOrigin(port), { method });
      expect(answer.status, method).toBe(403);
      expect(answer.body, method).not.toContain(SECRET);
      expect(answer.headers["access-control-allow-origin"], method).toBeUndefined();
      expect(answer.headers["access-control-allow-headers"], method).toBeUndefined();
    }
    for (const path of ["/", "/index.html", `${BRIDGE_BROKER_PATH}/`, `${BRIDGE_BROKER_PATH}?x=1`]) {
      const answer = await ask(port, sameOrigin(port), { path });
      expect(answer.status, path).toBe(404);
      expect(answer.body, path).not.toContain(SECRET);
    }
  });

  it("answers ahead of the real dev server's CORS handling, which would otherwise allow localhost", async () => {
    const root = mkdtempSync(join(tmpdir(), "loom-broker-vite-"));
    const vite = await createViteServer({
      configFile: false,
      root,
      logLevel: "silent",
      appType: "custom",
      optimizeDeps: { noDiscovery: true },
      server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      plugins: [bridgeBrokerPlugin(() => ({ pid: 4242, token: SECRET }))],
    });
    cleanups.push(async () => {
      await vite.close();
      rmSync(root, { recursive: true, force: true });
    });
    await vite.listen();
    const port = (vite.httpServer?.address() as AddressInfo).port;

    expect(JSON.parse((await ask(port, sameOrigin(port))).body)).toEqual({ helper: { pid: 4242, token: SECRET } });
    const other = await ask(port, { ...sameOrigin(port), "Sec-Fetch-Site": "same-site", Origin: "http://localhost:3000" });
    expect(other.status).toBe(403);
    expect(other.body).not.toContain(SECRET);
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
    const preflight = await ask(
      port,
      { Host: `127.0.0.1:${String(port)}`, Origin: "http://localhost:3000", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": BRIDGE_BROKER_HEADER },
      { method: "OPTIONS" },
    );
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(preflight.headers["access-control-allow-headers"]).toBeUndefined();
  });
});

describe("the broker reads what the helper wrote (T1851b)", () => {
  function handoffDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "loom-broker-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    return directory;
  }

  it("returns the page credential of a live helper, from a file only the user can read", () => {
    const directory = handoffDirectory();
    expect(readBrokerCredential(directory, 5555)).toBeNull();
    writeHandoff(directory, { port: 5555, pid: process.pid, proxyToken: "proxy-secret", pageToken: SECRET, startedAt: 1 });
    expect(readBrokerCredential(directory, 5555)).toEqual({ pid: process.pid, token: SECRET });
    expect(statSync(handoffPath(directory, 5555)).mode & 0o777).toBe(0o600);
  });

  it("reads no helper for a dead process, and for a helper that published no page credential", () => {
    const directory = handoffDirectory();
    // PID 2^22 + 1 is above the macOS and default Linux PID ceilings: nothing runs there.
    writeHandoff(directory, { port: 5555, pid: 4194305, proxyToken: "proxy-secret", pageToken: SECRET, startedAt: 1 });
    expect(readBrokerCredential(directory, 5555)).toBeNull();
    writeHandoff(directory, { port: 5556, pid: process.pid, proxyToken: "proxy-secret", startedAt: 1 });
    expect(readBrokerCredential(directory, 5556)).toBeNull();
  });

  it("the desktop app's reader names the same file and returns the same credential", () => {
    const desktop = createRequire(import.meta.url)("../desktop/bridge-credential.cjs") as {
      DEFAULTS: { directory: string; port: number };
      readBridgeCredential(options: { directory: string; port: number }): unknown;
    };
    expect(desktop.DEFAULTS).toEqual({ directory: defaultHandoffDir(), port: BRIDGE_PORT });
    const directory = handoffDirectory();
    writeHandoff(directory, { port: 5555, pid: process.pid, proxyToken: "proxy-secret", pageToken: SECRET, startedAt: 1 });
    expect(desktop.readBridgeCredential({ directory, port: 5555 })).toEqual(readBrokerCredential(directory, 5555));
    expect(desktop.readBridgeCredential({ directory, port: 5555 })).toEqual({ pid: process.pid, token: SECRET });
  });
});
