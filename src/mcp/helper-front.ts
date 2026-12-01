import { userInfo } from "node:os";

import { createMcpConnection, type McpConnection, type McpToolSource } from "./server.ts";
import { createBridgeHost, type BridgeStatus } from "./bridge-host.ts";
import { createDeviceDoors, type DeviceDoors } from "@devices/doors.ts";
import type { TerminalHost } from "@devices/terminal-host.ts";
import type { UdpSocketFactory } from "@devices/device-hub.ts";
import { HELPER_PHONE_BANNER, type HelperBuildIdentity } from "@devices/helper.ts";

/**
 * THE HELPER'S FRONT (T1904b): what must keep its identity while the engine is replaced.
 *
 * The stdio MCP connection, the loopback bridge with its port, pairing code and paired
 * clients, the device doors, and the grants the command line gave. It holds NO store, bus,
 * node catalogue, tool schema or GPU: those are the ENGINE's (`HelperEngine` below), which
 * the product runs in a child process that `engine-host.ts` replaces when the source on
 * disk changes, and which `createHeadlessMcpServer` builds in this process for a test.
 *
 * So nothing here may import the engine. `helper-front.test.ts` walks this module's static
 * imports and fails when one leaves `src/mcp`, `src/devices` and the few leaf modules those
 * read: an import of the catalogue here would be a copy of it that no reload replaces.
 */

/** What the engine tells the front, as it happens. */
export interface EngineEvents {
  /** The open document's revision moved. */
  revision(revision: number): void;
  diagnostics(diagnostics: ReadonlyArray<Record<string, unknown>>): void;
  /**
   * The tool list may have moved. `definitionsMoved` true means a tool's description or
   * input schema changed (a reload), which the list's own signature cannot see, so the
   * client is told whatever the signature says.
   */
  toolsChanged(definitionsMoved?: boolean): void;
}

/**
 * The engine as the front reads it: the headless document's tools, and the two things a
 * `tools/list` and an `initialize` take from the catalogue.
 */
export interface HelperEngine extends McpToolSource {
  /**
   * The JSON Schema of one tool's input, or null for a tool the catalogue does not know.
   * Asked for the attached page's tools too: the page runs the same catalogue.
   */
  inputSchemaOf(name: string): Record<string, unknown> | null;
  /** The authoring sentences `instructions` carries (parameter modes, node names). */
  authoringNotes(): string;
  /** Resolves when the engine can answer the next message: renders that are queued have landed. */
  settle(): Promise<void>;
  /**
   * T1904b: run before a `tools/list` is answered, so the list and its schemas are the
   * source's as it is now. A tool CALL is the engine's own to check (`callTool`).
   */
  beforeList?(): Promise<void>;
  /** Tools the helper answers itself, whatever is attached (T1904b: `reload_helper`). */
  readonly ownTools?: McpToolSource;
  dispose(): void;
}

export interface HelperFrontOptions {
  send: (message: Record<string, unknown>) => void;
  /** T334: pixels/readbacks leave the process only when the INVOCATION said so. */
  grantExport?: boolean;
  /**
   * T1857b part 4: `--grant-preview`, the narrower grant. Issues `previewSnapshot` and
   * never `export`: tile-bounded previews and output numbers, no full-resolution readback.
   */
  grantPreview?: boolean;
  /**
   * §T1871b part c: `--grant-live-sources`. Issues `liveSources`: a picture that depends on
   * a camera, a screen capture or another program's video may be larger than a thumb. No
   * other flag implies it, `--all` included, and it issues no picture by itself.
   */
  grantLiveSources?: boolean;
  /**
   * Open the loopback bridge so a Loom tab can attach and take over execution (T451).
   *
   * Default OFF, and ON in `serveStdio` — which is the only caller that owns a process. A
   * server constructed inside a test suite must not bind a port: several of them run at once
   * and a listener nobody closed outlives the test that made it.
   */
  bridge?: {
    readonly port?: number;
    /**
     * Where the port handoff is published and read (T921). Defaults to `~/.loom`.
     *
     * Injectable for the same reason `port` is: a test must not write into the developer's
     * real home directory, and two servers racing for one port inside one test have to be
     * pointed at one temporary directory.
     */
    readonly handoffDir?: string;
    /** How often a server that lost the bind retries. Injectable so a test does not wait. */
    readonly proxyRetryMs?: number;
    /** T1773b — see `BridgeHostOptions.heldRemedy`. Given by `serveStdio` only. */
    readonly heldRemedy?: (port: number) => string;
    /** T1870b — see `BridgeHostOptions.identity`. Given by `serveStdio` only. */
    readonly identity?: HelperBuildIdentity;
    /**
     * Where a HUMAN reads the bridge's news — the pairing code above all.
     *
     * Separate from the diagnostics notification on purpose: the notification reaches the
     * MCP client's model, this reaches the operator's terminal or log. The pairing code has
     * to arrive on a channel a person can see, or the gate it guards is unusable (§V233:
     * a check with no reachable grant path is a permanent denial in a costume).
     */
    readonly announce?: (message: string) => void;
    /**
     * T950 — the laser door. Defaults to the REAL one (node TCP + UDP discovery + wall
     * clock for the dead-man); injectable so the emulator-backed test drives the whole
     * message path with no network and no timers of its own.
     */
    readonly laser?: import("@devices/laser-host.ts").LaserHost;
    /** T1029 — the vision door. Defaults to the REAL one (swiftc-compiled worker). */
    readonly vision?: import("@devices/vision-host.ts").VisionHost;
    /**
     * T1263 — the terminal door. OFF unless the invocation carried `--terminal`; the
     * flag→enabled mapping is the entry points' below and nowhere else. A gate passes
     * `{ enabled: true, spawn }` to prove the wiring without a real shell.
     */
    readonly terminal?: import("@devices/doors.ts").TerminalDoorOptions;
    /**
     * T1396b — the phone door. OFF unless the invocation carried `--phone`, mapped by the
     * entry points below like the terminal's flag. A gate passes `{ enabled: true, … }`
     * with a loopback address and a temp certificate directory.
     */
    readonly phone?: import("@devices/doors.ts").PhoneDoorEnableOptions;
    /**
     * How the DEVICE role opens UDP sockets (T942 tier 3). Injected ONLY by tests.
     *
     * A gate cannot make a phone send OSC, and binding a real UDP port inside a suite that
     * runs several servers at once is how a test starts depending on the machine. So the
     * ONE call to the operating system is a parameter, defaulting to the real thing — the
     * same shape `useMidiInput` gives `requestMIDIAccess` and `bridge-host` gives
     * `proxySocketFactory`. A fake socket then drives the whole path: subscribe, decode,
     * coalesce, push, encode, send, and every refusal, with only the OS replaced.
     */
    readonly udpSocketFactory?: UdpSocketFactory;
    /** How often coalesced OSC readings are pushed. Injectable so a gate flushes on demand. */
    readonly deviceFlushMs?: number;
    /** Host clock for device timestamps. Injectable so a gate asserts an exact `at`. */
    readonly deviceNow?: () => number;
  };
}

export interface HelperFront {
  receive(message: unknown): Promise<void>;
  /**
   * What the loopback bridge is doing, or null when this server was built without one.
   *
   * §V338: the detection result is READABLE, not merely branched on. `serveStdio` prints it;
   * a test asserts on it; nothing has to infer the bridge's state from behaviour.
   */
  bridgeStatus(): BridgeStatus | null;
  dispose(): void;
}

/**
 * T1263 (d) — the ONE startup line that says the terminal door is open and for whom.
 *
 * Printed by both entry points from this one function so the two modes cannot describe
 * the same door differently. "For whom" is not decoration: the reader is the person who
 * typed the flag, and the sentence tells them what that flag let in — a paired Loom tab
 * served from this machine's loopback, nothing else — before the first pane opens.
 */
export function terminalDoorBanner(door: TerminalHost): string {
  const { shell, cwd } = door.describe();
  return `Terminal door OPEN: paired Loom tabs served from localhost (and only those) may open one ${shell} per terminal pane in ${cwd}, as ${userInfo().username}. Every shell dies with its pane, and all of them with this helper.`;
}

/**
 * Builds the front around an engine. `engine` is a function because the two refer to each
 * other: the engine pushes its news down the connection the front owns. Its events fire
 * from a later tick (a store subscription, a child's message), never during construction.
 */
export function createHelperFront(
  options: HelperFrontOptions,
  buildEngine: (events: EngineEvents) => HelperEngine,
): HelperFront {
  /**
   * The bridge sits BETWEEN the connection and the engine (T451).
   *
   * Not a branch inside the connection and not a second connection: one module decides which
   * document a call lands on, and `tools/list` therefore describes whatever will actually
   * execute. Without a bridge the connection reads the engine directly, exactly as
   * before — `bridgeStatus()` returns null and nothing in the protocol changes.
   */
  // Declared before the bridge and assigned just after it, because the two genuinely refer
  // to each other: the connection reads the bridge's source, and the bridge pushes
  // list-changed and diagnostics back down the connection. Not `const`, because the
  // assignment cannot be at the declaration. The bridge's callbacks fire only from a socket
  // event or a `listen` callback — both later ticks — so nothing reads this before it is set.
  // eslint-disable-next-line prefer-const
  let connection: McpConnection;
  const engine = buildEngine({
    revision: (revision) => {
      connection.notifyRevision(revision);
    },
    diagnostics: (diagnostics) => {
      connection.notifyDiagnostics(diagnostics);
    },
    toolsChanged: (definitionsMoved) => {
      if (definitionsMoved === true) connection.announceTools();
      else connection.refreshTools();
    },
  });
  /*
   * T942/T950/T1029 — the three doors a page cannot open for itself, built beside the bridge
   * rather than as second servers, and built by `@devices/doors.ts` so the devices-only
   * helper (T1111) and this one cannot end up with different sets of them.
   *
   * They bind, dial and spawn NOTHING on construction: a running MCP server is not a
   * listening OSC server, is not connected to a DAC and is not holding the camera until an
   * attached page says so. Same "nothing dials on load" consent the page attachment has.
   */
  const doors: DeviceDoors | null =
    options.bridge === undefined
      ? null
      : createDeviceDoors({
          ...(options.bridge.udpSocketFactory === undefined
            ? {}
            : { udpSocketFactory: options.bridge.udpSocketFactory }),
          ...(options.bridge.deviceFlushMs === undefined ? {} : { deviceFlushMs: options.bridge.deviceFlushMs }),
          ...(options.bridge.deviceNow === undefined ? {} : { deviceNow: options.bridge.deviceNow }),
          ...(options.bridge.laser === undefined ? {} : { laser: options.bridge.laser }),
          ...(options.bridge.vision === undefined ? {} : { vision: options.bridge.vision }),
          ...(options.bridge.terminal === undefined ? {} : { terminal: options.bridge.terminal }),
          ...(options.bridge.phone === undefined ? {} : { phone: options.bridge.phone }),
        });
  if (doors?.terminal) options.bridge?.announce?.(terminalDoorBanner(doors.terminal));
  if (doors?.phone) options.bridge?.announce?.(HELPER_PHONE_BANNER);
  const bridge =
    options.bridge === undefined
      ? null
      : createBridgeHost({
          headless: engine,
          authoringNotes: () => engine.authoringNotes(),
          ...(engine.ownTools === undefined ? {} : { ownTools: engine.ownTools }),
          // T1220: the operator's out-of-band consent, carried to whichever tab the
          // operator then pairs. The bridge only reports it; the page composes it.
          operatorGrantedSnapshots: options.grantExport === true || options.grantPreview === true,
          // §T1871b parts b and c: one fact per flag; the page composes each with the pairing.
          operatorGrantedFullPreviews: options.grantExport === true,
          operatorGrantedLiveSources: options.grantLiveSources === true,
          ...(doors === null
            ? {}
            : { devices: doors.devices, laser: doors.laser, vision: doors.vision, models: doors.models }),
          ...(doors?.terminal ? { terminal: doors.terminal } : {}),
          ...(doors?.phone ? { phone: doors.phone } : {}),
          ...(options.bridge.port === undefined ? {} : { port: options.bridge.port }),
          ...(options.bridge.handoffDir === undefined ? {} : { handoffDir: options.bridge.handoffDir }),
          ...(options.bridge.proxyRetryMs === undefined ? {} : { proxyRetryMs: options.bridge.proxyRetryMs }),
          ...(options.bridge.heldRemedy === undefined ? {} : { heldRemedy: options.bridge.heldRemedy }),
          ...(options.bridge.identity === undefined ? {} : { identity: options.bridge.identity }),
          onToolsChanged: () => {
            connection.refreshTools();
          },
          onNotice: (report) => {
            // Two audiences, both told. T294: the bridge's verdicts ride the EXISTING
            // notification channel to the MCP client; `announce` carries the same sentence
            // to the human whose terminal or log holds the pairing code.
            connection.notifyDiagnostics([
              { severity: report.severity, code: "mcp/bridge", message: report.message },
            ]);
            options.bridge?.announce?.(report.message);
          },
        });

  /** Without a bridge the helper's own tools are still answered here, in front of the engine. */
  const direct: McpToolSource =
    engine.ownTools === undefined
      ? engine
      : {
          listTools: () => [...(engine.ownTools?.listTools() ?? []), ...engine.listTools()],
          callTool: (name, input) =>
            engine.ownTools?.listTools().some((tool) => tool.name === name) === true
              ? engine.ownTools.callTool(name, input)
              : engine.callTool(name, input),
        };

  connection = createMcpConnection({
    surface: bridge?.source ?? direct,
    send: options.send,
    inputSchemaOf: (name) => engine.inputSchemaOf(name),
    beforeList: async () => {
      await engine.beforeList?.();
    },
    ...(bridge === null ? {} : { instructions: () => bridge.instructions() }),
  });

  return {
    async receive(message) {
      // Pixel reads must see the latest document rendered, not race the compile chain. A
      // render can itself change the document (T1899b: the mesh loader's facts) and so queue
      // another, and a seek lands after its command returns (T1900b): wait until none is left.
      await engine.settle();
      await connection.receive(message);
      await engine.settle();
    },
    bridgeStatus: () => bridge?.status() ?? null,
    dispose() {
      bridge?.dispose();
      engine.dispose();
    },
  };
}
