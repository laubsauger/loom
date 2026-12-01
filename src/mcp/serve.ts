import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { createBridgeHost, type BridgeStatus } from "./bridge-host.ts";
import { createDeviceDoors, type DeviceDoors } from "@devices/doors.ts";
import {
  HELPER_ALL_BANNER,
  HELPER_ALL_DEVICES_ONLY_REFUSAL,
  HELPER_ALL_FLAG,
  HELPER_DEVICES_ONLY_FLAG,
  HELPER_FORCE_FLAG,
  HELPER_NO_AUTO_RELOAD_BANNER,
  HELPER_NO_AUTO_RELOAD_FLAG,
  HELPER_PHONE_BANNER,
  HELPER_PHONE_FLAG,
  HELPER_TERMINAL_FLAG,
  bridgeForceRefused,
  bridgeHeldRemedy,
  bridgeTakenOver,
  pairingCodeBlock,
} from "@devices/helper.ts";
import { BRIDGE_PORT } from "@devices/transport/bridge-wire.ts";
import { defaultHandoffDir } from "./bridge-handoff.ts";
import { MCP_GRANT_LIVE_SOURCES_FLAG, MCP_GRANT_PREVIEW_FLAG } from "./client-config.ts";
import { findBridgeHolder, takeOverBridge } from "./bridge-takeover.ts";
import { createEngineHost } from "./engine-host.ts";
import { createHelperFront, terminalDoorBanner, type HelperFront } from "./helper-front.ts";

/**
 * The helper's PROCESS ENTRY POINTS (T290, T294): `pnpm helper`, the out-of-process MCP
 * server on stdio, and `pnpm helper --devices-only`.
 *
 * ## THIS PROCESS IS THE FRONT, AND IT HOLDS NO ENGINE (T1904b)
 *
 * It was the whole headless Loom in one process, so an engine change was invisible to an
 * agent until a person reconnected the MCP server. `serveStdio` now builds the FRONT
 * (`helper-front.ts`: the stdio connection, the loopback bridge with its port and pairing
 * code, the device doors, the grants) around an ENGINE that runs in a child process
 * (`engine-host.ts` starts `engine-child.ts`, which builds `createHeadlessEngine` of
 * `headless-server.ts`) and is replaced from the source on disk when that source changes.
 * The engine is the store, bus, node catalogue, agent tool surface and GPU; nothing in
 * this file's import graph reaches it, and `helper-front.test.ts` holds that.
 *
 * ## AND IT IS THE BRIDGE (T451)
 *
 * The headless twin was always the gap: an agent talking to this process builds a graph the
 * owner will never see. So this process ALSO listens on loopback, and a Loom tab can
 * attach to it from a button in the agent panel with a pairing code this server prints.
 * While a tab is attached, `tools/list` and `tools/call` are answered by THAT tab's surface,
 * against the live document behind the visible canvas.
 *
 * The owner's MCP client config does not change, which is the constraint the whole design
 * is built around: the same `node … serve.ts --grant-export` invocation, one new listener.
 *
 * ## TWO OF THESE PROCESSES CAN EXIST AT ONCE, AND THAT IS NOT A MISCONFIGURATION (T921)
 *
 * MEASURED: Claude Desktop spawns TWO of this process from ONE config entry, a second apart.
 * The port is a constant, so one binds and one does not — and the one Desktop actually talks
 * to was consistently the second, which is always the loser. It used to keep serving a full
 * catalogue from its own headless document, so the owner's canvas never moved and the
 * pairing code it printed named a listener that had never bound. Now the loser PROXIES the
 * winner, and a server that cannot bind keeps retrying until the port frees. `bridge_status`
 * makes all of it readable on demand. See `bridge-host.ts`.
 *
 * ## TWO ENTRY POINTS LIVE HERE, AND ONE OF THEM IS NOT AN MCP SERVER (T1111)
 *
 * `serveStdio()` is the above. `serveDevices()` — `pnpm helper --devices-only` — is the
 * loopback DEVICE bridge and nothing else: no store, no bus, no catalogue, no tool surface,
 * no GPU and no JSON-RPC on stdin. It is here rather than under `src/devices/` because the
 * listener it needs is `bridge-host.ts` and §V901 runs mcp → devices, never the reverse;
 * `createDeviceHelper` below carries that trade in full.
 */

/** The checkout this helper runs from: what its engine is loaded from, and reloaded from. */
const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");


/**
 * T1773b — where the two entry points bind, and the sentence they add when they cannot.
 * `port` and `handoffDir` are set only by a gate (through the environment, see the entry
 * block below): a tab dials `BRIDGE_PORT` and nothing else.
 */
export interface HelperBinding {
  readonly port?: number;
  readonly handoffDir?: string;
}

function heldRemedyFor(binding: HelperBinding): (port: number) => string {
  return (port) => {
    const found = findBridgeHolder(port, binding.handoffDir ?? defaultHandoffDir());
    return bridgeHeldRemedy(port, found.kind === "held" ? found.holder : null);
  };
}

/**
 * T1778b — prints `pairingCodeBlock` on stderr after the notices of the same turn, once per
 * code that works: this helper's own once it is listening, the holder's while proxying. A
 * changed code, port or owner (a promotion after the holder left, a new holder) prints it
 * again. Call the returned function after every announced line.
 */
function pairingBlockPrinter(status: () => BridgeStatus | null): () => void {
  let printed = "";
  let pending = false;
  return () => {
    if (pending) return;
    pending = true;
    // Deferred, so a notice written in the same turn (a handoff warning) lands above it.
    setImmediate(() => {
      pending = false;
      const now = status();
      if (now === null || now.pairingCode === null || now.port === null) return;
      if (!now.listening && now.mode !== "proxying") return;
      const key = `${now.mode}:${now.port}:${now.pairingCode}`;
      if (key === printed) return;
      printed = key;
      process.stderr.write(
        pairingCodeBlock({
          pairingCode: now.pairingCode,
          port: now.port,
          ...(now.mode === "proxying" ? { holderPid: now.incumbent?.pid ?? null } : {}),
          emphasis: process.stderr.isTTY === true && process.env["NO_COLOR"] === undefined,
        }),
      );
    });
  };
}

/**
 * T1870b — the commit this helper's source was on when it started. The process runs from
 * source, so that names its tool list; a sibling compares it with its own. Null where
 * there is no git or no checkout, and then nothing is claimed about the build.
 */
function helperCommit(): string | null {
  try {
    const said = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: dirname(fileURLToPath(import.meta.url)),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    return said === "" ? null : said;
  } catch {
    return null;
  }
}

/**
 * T1870b — WHETHER A HELPER WHOSE STDIN CLOSED SHOULD EXIT.
 *
 * Measured 2026-11-28 on the real entry point: an MCP client that reconnects closes the
 * old helper's stdin and starts a new one. The old process read the EOF, closed its line
 * reader and stayed up, because the bridge listener holds the event loop. It kept the port,
 * and the new helper could only proxy it: old tool list, old grants, no credential file.
 *
 * The rule: a helper an MCP client SPOKE TO on stdin exits when that stdin closes, because
 * its client is gone and a new one starts its own. A helper nobody ever spoke to was
 * started to stand alone (a terminal, `< /dev/null`, a service manager) and stays up; so
 * does one whose stdin is a terminal, whatever was typed into it.
 */
export function exitsWhenStdinCloses(stdin: { readonly heardClient: boolean; readonly isTTY: boolean }): boolean {
  return stdin.heardClient && !stdin.isTTY;
}

export function serveStdio(
  options: {
    readonly terminal?: boolean;
    readonly grantExport?: boolean;
    readonly grantPreview?: boolean;
    readonly grantLiveSources?: boolean;
    readonly phone?: boolean;
    /** T1904b — false under `--no-auto-reload`: the engine is replaced only by `reload_helper`. */
    readonly autoReload?: boolean;
    /** T1904b — a gate's extra source file, watched with the checkout's (see `engine-child.ts`). */
    readonly extraSource?: string;
  } & HelperBinding = {},
): void {
  const showPairingCode = pairingBlockPrinter(() => server.bridgeStatus());
  const grants = {
    // T1343b: the argv read moved to `resolveHelperInvocation` with the other two, so ONE
    // function answers "which doors does this command line open" and a test can ask it.
    grantExport: options.grantExport === true,
    grantPreview: options.grantPreview === true,
    grantLiveSources: options.grantLiveSources === true,
  };
  const autoReload = options.autoReload !== false;
  const server: HelperFront = createHelperFront({
    send: (message) => {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    },
    ...grants,
    // The listener is ON here and nowhere else: this is the one caller that owns a process
    // (T451). stdout is the JSON-RPC channel, so everything a HUMAN reads goes to stderr.
    bridge: {
      announce: (message) => {
        process.stderr.write(`[loom bridge] ${message}\n`);
        showPairingCode();
      },
      ...(options.terminal === true ? { terminal: { enabled: true } } : {}),
      ...(options.phone === true ? { phone: { enabled: true } } : {}),
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
      heldRemedy: heldRemedyFor(options),
      identity: {
        commit: helperCommit(),
        grants: [
          ...(options.grantExport === true
            ? ["export", "previewSnapshot"]
            : options.grantPreview === true
              ? ["previewSnapshot"]
              : []),
          ...(options.grantLiveSources === true ? ["liveSources"] : []),
        ],
        // T1904b: a sibling that proxies this helper is no longer told it is stale for the
        // commit it started at, because the engine behind it follows the checkout.
        reloads: autoReload,
        checkout: CHECKOUT,
      },
    },
  }, (events) =>
    /*
     * T1904b: the engine, in a child process that is replaced when the source it was loaded
     * from changes. What it is loaded from: `src/`, and `examples/`, which the library
     * catalogue reads when the engine starts.
     */
    createEngineHost(
      {
        grants,
        autoReload,
        base: CHECKOUT,
        roots: [
          join(CHECKOUT, "src"),
          join(CHECKOUT, "examples"),
          ...(options.extraSource === undefined ? [] : [options.extraSource]),
        ],
      },
      events,
    ),
  );
  if (options.terminal === true || options.phone === true) {
    // T1263: an MCP client kills this process with a signal, and every shell it opened
    // must go with it (and, T1396b, every phone is told the door closed). The device
    // helper below has always done this for the laser (G2); here it is worth doing only
    // once there is a child process or a LAN listener to take along.
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      server.dispose();
      process.exit(0);
    };
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
  }

  const lines = createInterface({ input: process.stdin });
  let heardClient = false;
  lines.on("close", () => {
    // T1870b: the client that started this helper is gone. Dispose first, so the handoff
    // file is removed and the port is free for the helper the client starts next.
    if (!exitsWhenStdinCloses({ heardClient, isTTY: process.stdin.isTTY === true })) return;
    process.stderr.write(`[loom bridge] The MCP client closed this helper's input; PID ${process.pid} exits and frees the bridge port.\n`);
    server.dispose();
    process.exit(0);
  });
  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    heardClient = true;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    void server.receive(parsed);
  });
}

/**
 * THE DEVICE DOOR, OPENED ALONE (T1111).
 *
 * ## The owner's sentence, as a function
 *
 * *"why would that depend on the mcp server?"* — asked about the Person Mask node. T1103
 * proved it does not and made the folder, the refusals and the Connections panel say so.
 * This is the last of it: `pnpm helper --devices-only` starts the loopback listener with the
 * three device doors and NOTHING else. No store, no bus, no node catalogue, no agent tool
 * surface, no Dawn, and no JSON-RPC on stdin. `bridge-host.ts` refuses `attach` and
 * `proxyAttach` by name, so there is no agent server here in any sense a person or a
 * process could observe.
 *
 * ## What it deliberately shares with the full helper
 *
 * The LISTENER, the PAIRING CODE and the device doors — one implementation each. The
 * Connections row is the only pairing surface in the product and the device role rides its
 * code, so a devices-only helper that paired differently would need a second ceremony to
 * explain. It pairs identically; what differs is what the other two roles answer.
 *
 * ## Why this is a mode and not a second file under `src/devices/`
 *
 * §V901: nothing under `src/devices/` may import `src/mcp/`, and the listener lives in
 * `bridge-host.ts` because it multiplexes the two MCP roles. Making the listener itself
 * role-agnostic and moving it down is a REWRITE of a 1100-line file against two large
 * suites, and it buys no fact the user can observe — the user types a command and gets a
 * device bridge either way. It would buy a path that no longer says `mcp`, and structural
 * proof that the device role cannot reach an `McpToolSource`. That trade is named here so
 * the next reader does not have to rediscover it.
 */
export interface DeviceHelperOptions {
  /** `0` for an OS-assigned port (tests). Defaults to the shared constant. */
  readonly port?: number;
  /**
   * T1263 — open the terminal door. Read from `--terminal` by `serveDevices` and nowhere
   * else; ignored when `doors` is injected whole (the gate then decided already).
   */
  readonly terminal?: boolean;
  /** T1396b — arm the phone door. Read from `--phone`; ignored when `doors` is injected. */
  readonly phone?: boolean;
  /** Where a HUMAN reads the pairing code and every refusal (§V233/§V288). */
  readonly announce?: (message: string) => void;
  /** The three doors. Defaulted to the real ones; injected whole by a gate. */
  readonly doors?: DeviceDoors;
  /** Injectable so a test never writes into the developer's real home directory. */
  readonly handoffDir?: string;
  /** How often a helper that lost the bind retries it. Injectable so a test does not wait. */
  readonly retryMs?: number;
  /** T1773b — see `BridgeHostOptions.heldRemedy`. Given by `serveDevices` only. */
  readonly heldRemedy?: (port: number) => string;
}

export interface DeviceHelper {
  /**
   * What the listener is doing, for whoever is printing it (§V338). The same `BridgeStatus`
   * the MCP path reports, because it is the same listener — `detail` names the mode.
   */
  status(): BridgeStatus;
  /** The pairing code a human types into Connections. */
  readonly pairingCode: string;
  dispose(): void;
}

export function createDeviceHelper(options: DeviceHelperOptions = {}): DeviceHelper {
  const announce = options.announce ?? ((): void => undefined);
  const doors =
    options.doors ??
    createDeviceDoors({
      terminal: { enabled: options.terminal === true },
      phone: { enabled: options.phone === true },
    });
  if (doors.terminal) announce(terminalDoorBanner(doors.terminal));
  if (doors.phone) announce(HELPER_PHONE_BANNER);
  const bridge = createBridgeHost({
    // NO `headless` — that absence IS the mode, and it is what makes the agent doors
    // unserveable rather than merely closed. See `bridge-host.ts`.
    devices: doors.devices,
    laser: doors.laser,
    vision: doors.vision,
    models: doors.models,
    ...(doors.terminal ? { terminal: doors.terminal } : {}),
    ...(doors.phone ? { phone: doors.phone } : {}),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
    ...(options.retryMs === undefined ? {} : { proxyRetryMs: options.retryMs }),
    ...(options.heldRemedy === undefined ? {} : { heldRemedy: options.heldRemedy }),
    onNotice: (report) => {
      // One audience here, not two: there is no MCP client to notify, so the operator's
      // terminal is the whole channel and the pairing code has to reach it (§V233).
      announce(report.message);
    },
  });
  return {
    status: () => bridge.status(),
    pairingCode: bridge.pairingCode,
    dispose() {
      // Order matters: the bridge fires the laser's dead-man through `releaseDevice` while
      // the host is still alive, and only then are the doors torn down.
      bridge.dispose();
      doors.dispose();
    },
  };
}

/** `pnpm helper --devices-only`: the device bridge, and a process that stays up for it. */
export function serveDevices(
  options: { readonly terminal?: boolean; readonly phone?: boolean } & HelperBinding = {},
): void {
  const showPairingCode = pairingBlockPrinter(() => helper.status());
  const helper: DeviceHelper = createDeviceHelper({
    ...(options.terminal === true ? { terminal: true } : {}),
    ...(options.phone === true ? { phone: true } : {}),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.handoffDir === undefined ? {} : { handoffDir: options.handoffDir }),
    heldRemedy: heldRemedyFor(options),
    announce: (message) => {
      // stderr, exactly as `serveStdio` uses it, so there is one announce channel and one
      // shape of line in the two modes. Nothing writes stdout here — there is no protocol
      // on it — but a human piping the output should still find the code where it always is.
      process.stderr.write(`[loom helper] ${message}\n`);
      showPairingCode();
    },
  });
  /*
   * A helper started at a terminal is one somebody will Ctrl-C, which the stdio server —
   * spawned and killed by an MCP client — never was. Disposing on the signal runs the
   * bridge's release path first, so a laser that is mid-stream is blanked, stopped and
   * e-stopped by this process before it exits (G2) rather than left to the DAC's own
   * timeout. Both signals, because a supervisor sends TERM and a keyboard sends INT.
   */
  /*
   * T1773b: a helper that LOST the bind has no listener, and the bridge's retry timer is
   * unref'd, so nothing held this process open: it printed "Retrying the bind every 2s" and
   * exited 0 before the first retry. This is what "stays up" rests on when the port is held.
   */
  const stayUp = setInterval(() => undefined, 0x7fffffff);
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    clearInterval(stayUp);
    helper.dispose();
    process.exit(0);
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}

/**
 * WHICH DOORS A COMMAND LINE OPENS, DECIDED IN ONE PLACE (T1111, T1263, T1343b).
 *
 * The flag→door mapping has always belonged to the entry points and nowhere else; T1343b
 * makes that one PURE FUNCTION instead of three `process.argv.includes` calls in two scopes,
 * because `--all` is the first flag whose meaning is a COMBINATION and the first that can
 * CONTRADICT another. Both of those are decisions, and a decision spread across the file is
 * a decision no test can ask about. The entry point below is now a switch over the answer.
 *
 * `--grant-export` is read here too, having been read inside `serveStdio` until now — one
 * command line, one reader. `--terminal` and `--devices-only` stay orthogonal (a shell with
 * no agent server is a real thing to want, §T1263); `--all` implies both grants and is
 * refused BY NAME against `--devices-only` rather than losing to precedence.
 *
 * T1396b — `--phone` is read here and ONLY on its own: `--all` does not imply it, because
 * `--all` is "every door on this machine" and this door is on the LAN. It combines with
 * either mode, since the phone door rides the device role both modes have.
 */
export type HelperInvocation =
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "devices"; readonly terminal: boolean; readonly phone: boolean; readonly force: boolean }
  | {
      readonly kind: "stdio";
      readonly terminal: boolean;
      readonly phone: boolean;
      /** T1773b — stop the Loom helper that holds the bridge port before binding. */
      readonly force: boolean;
      readonly grantExport: boolean;
      /** T1857b part 4 — `previewSnapshot` without `export`. Implied by `--all` only through `grantExport`. */
      readonly grantPreview: boolean;
      /** §T1871b part c — `liveSources`. Its own flag: `--all` and the other grants do NOT imply it. */
      readonly grantLiveSources: boolean;
      /** T1904b — false under `--no-auto-reload`. No door and no grant; `--all` does not change it. */
      readonly autoReload: boolean;
      /** The `--all` startup line, or null when this invocation opened nothing extra. */
      readonly banner: string | null;
    };

export function resolveHelperInvocation(args: readonly string[]): HelperInvocation {
  const all = args.includes(HELPER_ALL_FLAG);
  const devicesOnly = args.includes(HELPER_DEVICES_ONLY_FLAG);
  // Additive meets subtractive: there is no reading of the pair that is not a guess, and
  // one of the doors at stake is a shell. Refuse before anything binds, dials or spawns.
  if (all && devicesOnly) return { kind: "refused", reason: HELPER_ALL_DEVICES_ONLY_REFUSAL };
  const terminal = all || args.includes(HELPER_TERMINAL_FLAG);
  const phone = args.includes(HELPER_PHONE_FLAG);
  // T1773b: no door and no grant, so it combines with every mode and `--all` does not imply it.
  const force = args.includes(HELPER_FORCE_FLAG);
  if (devicesOnly) return { kind: "devices", terminal, phone, force };
  return {
    kind: "stdio",
    terminal,
    phone,
    force,
    grantExport: all || args.includes("--grant-export"),
    grantPreview: args.includes(MCP_GRANT_PREVIEW_FLAG),
    grantLiveSources: args.includes(MCP_GRANT_LIVE_SOURCES_FLAG),
    autoReload: !args.includes(HELPER_NO_AUTO_RELOAD_FLAG),
    banner: all ? HELPER_ALL_BANNER : null,
  };
}

/**
 * T1773b — `--force`, run before anything binds: stop the Loom helper that holds the port,
 * say who it was, or refuse by name. Returns whether this helper may start.
 */
async function forceBridge(binding: HelperBinding): Promise<boolean> {
  const port = binding.port ?? BRIDGE_PORT;
  const taken = await takeOverBridge({ port, handoffDir: binding.handoffDir ?? defaultHandoffDir() });
  if (taken.kind === "free") return true;
  if (taken.kind === "refused") {
    process.stderr.write(`[loom helper] ${bridgeForceRefused(port, taken.holder, taken.why)}\n`);
    return false;
  }
  process.stderr.write(`[loom helper] ${bridgeTakenOver(port, taken.holder, taken.signal)}\n`);
  return true;
}

// Started directly (not imported): serve.
if (process.argv[1]?.endsWith("serve.ts") === true) {
  const invocation = resolveHelperInvocation(process.argv.slice(2));
  /*
   * T1773b: the gate's seam, and only that. `helper-force.test.ts` runs this entry point on
   * a port no tab dials and a handoff directory outside the home directory, so it can never
   * meet a helper somebody is using. Not a flag and not documented for users: a helper on
   * another port is one no Loom tab can find.
   */
  const testPort = Number(process.env["LOOM_TEST_BRIDGE_PORT"]);
  const testHandoffDir = process.env["LOOM_TEST_HANDOFF_DIR"];
  // T1904b: the reload gate's stand-in for an engine source file; see `engine-child.ts`.
  const testDefinitions = process.env["LOOM_TEST_ENGINE_DEFINITIONS"];
  const binding: HelperBinding = {
    ...(Number.isInteger(testPort) && testPort > 0 ? { port: testPort } : {}),
    ...(testHandoffDir === undefined || testHandoffDir === "" ? {} : { handoffDir: testHandoffDir }),
  };
  if (invocation.kind === "refused") {
    // stderr and a non-zero exit, because the caller asked for two incompatible things and
    // got neither: a refusal that exits 0 reads as a helper that started (§V288).
    process.stderr.write(`[loom helper] ${invocation.reason}\n`);
    process.exit(2);
  } else {
    const start = (): void => {
      if (invocation.kind === "devices") {
        serveDevices({ terminal: invocation.terminal, phone: invocation.phone, ...binding });
        return;
      }
      // Before the doors open, not after: the reader of the one-command form learns what is
      // reachable from the line that scrolls past first (T1343b).
      if (invocation.banner !== null) process.stderr.write(`[loom helper] ${invocation.banner}\n`);
      // §T1871b part c: said where the person who typed the flag reads the pairing code.
      if (invocation.grantLiveSources) {
        process.stderr.write(
          `[loom helper] Started with \`${MCP_GRANT_LIVE_SOURCES_FLAG}\`: an attached agent may be handed camera and screen-capture pictures larger than a thumbnail.\n`,
        );
      }
      if (!invocation.autoReload) process.stderr.write(`[loom helper] ${HELPER_NO_AUTO_RELOAD_BANNER}\n`);
      serveStdio({
        terminal: invocation.terminal,
        grantExport: invocation.grantExport,
        grantPreview: invocation.grantPreview,
        grantLiveSources: invocation.grantLiveSources,
        phone: invocation.phone,
        autoReload: invocation.autoReload,
        ...(testDefinitions === undefined || testDefinitions === "" ? {} : { extraSource: testDefinitions }),
        ...binding,
      });
    };
    if (invocation.force) {
      void forceBridge(binding).then((mayStart) => {
        // The same exit as the refusal above, for the same reason: asked for, and not done.
        if (mayStart) start();
        else process.exit(2);
      });
    } else {
      start();
    }
  }
}
