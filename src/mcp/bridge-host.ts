import {
  bridgeFailureResult,
  headlessNote,
  proxyTokenMatches,
  type BridgeToolListing,
} from "./bridge-protocol.ts";
import {
  BRIDGE_ATTACH_TIMEOUT_MS,
  BRIDGE_HOST,
  BRIDGE_PORT,
  isPermittedOrigin,
  mintPairingCode,
  pairingCodeMatches,
  parseBridgeMessage,
} from "@devices/transport/bridge-wire.ts";
import {
  clearHandoff,
  defaultHandoffDir,
  mintPageToken,
  mintProxyToken,
  writeHandoff,
} from "./bridge-handoff.ts";
import { createBridgeProxy, type BridgeProxy } from "./bridge-proxy.ts";
import type { DeviceHub, DeviceSession } from "@devices/device-hub.ts";
import type { BridgeSocket } from "@devices/transport/bridge-socket.ts";
import type { TerminalHost, TerminalSession } from "@devices/terminal-host.ts";
import { DEVICE_HELPER_TERMINAL_COMMAND, PHONE_DOOR_UNAVAILABLE, type HelperBuildIdentity } from "@devices/helper.ts";
import type { PhoneDoor } from "@devices/phone/phone-door.ts";
import { parsePhoneRefused, parsePhoneSignal, type PhoneDoorState, type PhoneSnapshot } from "@devices/phone/phone-protocol.ts";
import {
  createLoopbackWebSocketServer,
  type LoopbackConnection,
  type LoopbackWebSocketServer,
} from "@devices/transport/loopback-ws.ts";
import type { McpToolListing, McpToolSource } from "./server.ts";

/**
 * THE NODE HALF OF THE BRIDGE (T451, T921, §V288, §V338).
 *
 * ## What changes for the owner
 *
 * Nothing in their config. Claude Desktop spawns the same `node … serve.ts --grant-export`
 * it already spawns; that process now ALSO listens on loopback, and a Loom tab can
 * attach to it from a button. A `tools/call` arriving on stdio then runs against the LIVE
 * store behind the canvas they are watching, instead of against the headless twin.
 *
 * ## The fallback is loud, which is the whole point
 *
 * With no tab attached the server behaves exactly as it did — full catalogue, real GPU,
 * everything works — and SAYS SO, three times over: in the MCP `instructions` the client
 * reads at initialize, in every tool description, and in every tool result. §V338 is the
 * rule this is paying: a detected-and-branched-on integration that reports nothing is
 * indistinguishable from a broken one. "The agent built a graph I cannot see" was the exact
 * silent failure, and it now cannot happen without the agent being told.
 *
 * That honesty runs the other way too. When a tab IS attached, the result says which tab,
 * so the model knows its edit landed somewhere a human is looking.
 *
 * ## TWO SERVERS, ONE PORT — AND WHY THE LOSER NOW PROXIES (T921)
 *
 * MEASURED: Claude Desktop spawns **two** of these processes from **one** config entry
 * (PIDs 91036 and 91053, one second apart), and `BRIDGE_PORT` is a constant, so exactly one
 * of them binds it. The previous behaviour was the defect this section fixes: the loser
 * emitted a warning into its own stdio — a channel Desktop captures and the owner never
 * reads — and then kept serving a FULL tool catalogue from a headless copy of the project.
 * Every session was a coin flip, `attached: false` was permanent whenever Desktop routed to
 * the loser, and the pairing code the loser printed named a listener that never bound. That
 * is the "I entered the code and nothing happened" report, exactly.
 *
 * Refusing the second instance would have been honest and still broken — Desktop would keep
 * routing half its calls into a dead end. So on `EADDRINUSE` this host stops being a server
 * and becomes a CLIENT of the incumbent (`bridge-proxy.ts`): it forwards `tools/list` and
 * `tools/call` over loopback, and both of Desktop's processes drive the same live tab.
 *
 * Three properties are load-bearing and each is defended below:
 *
 *  - **The proxy role does not widen the one-page rule.** A proxy never occupies the page
 *    slot; it is a separate role with a separate credential, and a proxied call still
 *    executes against the one attached page and still carries that page's name. See
 *    `bridge-protocol.ts` for the widened rule stated in full.
 *  - **The proxy's credential is not the pairing code.** It is a 192-bit token that exists
 *    only in a `0600` file (`bridge-handoff.ts`) and is never printed to stderr, into
 *    `instructions`, or onto a tool result. A page — the attacker the pairing gate actually
 *    defends against — cannot read a file, so the page-facing gate is unchanged.
 *  - **A disconnected proxy REFUSES.** It never falls back to its own headless document
 *    while an incumbent exists. That is the original defect, and the one thing this file
 *    must not do.
 *
 * ## `bridge_status`, and why a transport publishes a tool at all
 *
 * The pairing code reached the client exactly once, as an MCP NOTIFICATION — the one channel
 * a client can paraphrase from memory, and it did: the owner was handed `Q6NCSE` twice,
 * which `mintPairingCode` makes impossible across two processes. So the bridge publishes a
 * tool that returns the CURRENT code, port, PID and attach state, and a client can stop
 * answering from recall.
 *
 * This is the only tool defined outside the catalogue, and §V39 is not bent by it: it
 * describes the TRANSPORT, which is the one thing the shared surface cannot know. It is
 * added by the bridge and only by the bridge, so a page's own surface never grows a tool
 * about a bridge it does not host.
 *
 * ## One source, chosen per call
 *
 * `source` is an `McpToolSource` — the two methods an MCP connection uses. It delegates to
 * the page when attached, to the incumbent when proxying, and to the headless surface
 * otherwise, so `tools/list` always describes WHAT WILL ACTUALLY EXECUTE and a
 * `tools/list_changed` fires the moment that flips. No transport in this file duplicates a
 * CATALOGUE tool definition (§V39): the page sends its OWN `listTools()` verdict, because
 * availability is the one thing the two processes genuinely disagree about — the browser has
 * ports the headless twin does not.
 *
 * ## THE DEVICE DOOR OPENS ALONE (T1111)
 *
 * `headless` is OPTIONAL, and its absence is the whole feature: with no headless surface
 * there is nothing an agent could be served, so this listener registers only the `device`
 * role and refuses `attach` and `proxyAttach` BY NAME. `pnpm helper --devices-only` is then
 * literally what the owner asked for — a laser, an OSC socket and the Vision worker, with no
 * MCP server, no tool surface and no GPU in the process at all.
 *
 * Two consequences are deliberate and neither is cosmetic:
 *
 *  - **No handoff file, and no proxy mode.** The handoff publishes a proxy TOKEN, and a
 *    token for a door that always refuses is a lie written to disk with `0600` on it. A
 *    devices-only host that loses the bind therefore retries it and never proxies: proxying
 *    forwards TOOL calls, and this process has no tools to forward.
 *  - **The refusal of a CORRECT code is not a rejection.** The pairing code is checked
 *    FIRST, and only a code that matched earns the `devicesOnly` refusal. That is what lets
 *    the tab pair: the Connections row is the only pairing surface in the product, the
 *    device role rides its code through `sessionPairingMemory`, and a plain refusal would
 *    make the page FORGET the code it had just proved correct (T925) — stranding the device
 *    half of a helper started for the device half. See `bridge-client.ts`.
 *
 * ## Pairing, and what it is defending against
 *
 * Loopback is not authorisation. Any page in any tab can open `ws://127.0.0.1:43919` — a
 * WebSocket is not subject to the same-origin policy — so without a secret, a site the user
 * merely VISITED could attach and drive twenty-eight document-mutating tools. The host mints
 * a code per process, publishes it only through its own channels (stderr, MCP instructions,
 * headless tool results, `bridge_status`), and the human types it into the panel. See
 * `@devices/transport/bridge-wire.ts` for the full posture, including why the code never
 * travels in a URL (T398).
 */

/** What a human is told about the bridge, by whoever is rendering (§V338). */
export interface BridgeStatus {
  /**
   * Which of the three things this process is (T921).
   *
   * `starting` — the bind has not resolved yet, and NOTHING is known. `listening` — it owns
   * the port. `proxying` — another Loom server owns it and this one forwards to it.
   * `unavailable` — the bind failed for a reason proxying cannot fix.
   *
   * `starting` exists because the alternative was reporting `listening` with a null port
   * for the first tick of the process's life, which is the same class of lie this row is
   * here to prevent — and a caller polling for "did I win the race" would read it and stop.
   */
  readonly mode: "starting" | "listening" | "proxying" | "unavailable";
  /** THIS process. Named because Claude Desktop runs two and the owner must tell them apart. */
  readonly pid: number;
  readonly listening: boolean;
  /** The port actually bound, or — while proxying — the port the incumbent holds. */
  readonly port: number | null;
  readonly attached: boolean;
  /** The page's self-description, when one is attached. Rendered as text, never trusted. */
  readonly client: string | null;
  /**
   * The pairing code that WORKS RIGHT NOW.
   *
   * While proxying this is the INCUMBENT's code, not this process's own — the loser's code
   * names a listener that never bound, and offering it was the measured cause of the owner
   * entering a code and watching nothing happen (T921).
   */
  readonly pairingCode: string | null;
  /** Set only while proxying: who really owns the port. */
  readonly incumbent: { readonly port: number; readonly pid: number | null } | null;
  /**
   * T1870b — set while proxying a helper that differs from this one: an older build,
   * another commit, or fewer grants. The sentence names the difference and the remedy.
   * Null when the two agree, and whenever this process is not proxying.
   */
  readonly incumbentMismatch: string | null;
  /**
   * Whether a tab holds this bridge's DEVICE role, and which (T942 tier 3).
   *
   * Separate from `attached` because the two are independent by design: an agent can drive
   * the document with nothing listening for OSC, and a patch can listen for OSC with no
   * agent attached. Reported rather than inferred (§V338) — "why is my OSC node quiet" is
   * answerable from here.
   */
  readonly deviceAttached: boolean;
  readonly deviceClient: string | null;
  /** Why the status is what it is, in one sentence (§V288). */
  readonly detail: string;
}

export interface BridgeHost {
  /**
   * The tool source an `McpConnection` should read. Delegates live; do not cache what it
   * returns, because which surface answers changes when a tab attaches.
   *
   * NULL when this host was built without a `headless` surface (T1111): there is no agent
   * door on that listener, so there is nothing for an MCP connection to read and the caller
   * builds no connection. Nullable rather than a refusing stub, because a stub would let a
   * devices-only helper grow an MCP connection by accident and answer "refused" forever.
   */
  readonly source: McpToolSource | null;
  readonly pairingCode: string;
  /** The one-paragraph `instructions` the MCP client hands its model at initialize. */
  instructions(): string;
  status(): BridgeStatus;
  dispose(): void;
}

export interface BridgeHostOptions {
  /**
   * The headless surface that answers when no tab is attached.
   *
   * ABSENT means this listener has no AGENT doors at all (T1111): `attach` and `proxyAttach`
   * are refused by name and only the `device` role can be claimed. Encoded as an absence
   * rather than a `mode` flag because it is structural — you cannot serve tools you were not
   * given a surface for, so a devices-only host cannot answer a tool call by any path.
   */
  readonly headless?: McpToolSource;
  /**
   * T1904b — the authoring sentences `instructions` carries (`NETWORK_AUTHORING`,
   * `PARAMETER_MODES`, `NODE_NAMES` of `@agent/schemas.ts`), from whoever holds the
   * catalogue. Given, not imported: this module runs in the helper's front, which holds no
   * engine code, so the sentences are the reloaded engine's. Absent means none are said.
   */
  readonly authoringNotes?: () => string;
  /**
   * T1904b — tools THIS process answers itself, whatever is attached: `reload_helper`.
   * Listed in front of the page's or the headless roster, and so to a proxying sibling too,
   * whose call for one lands here; never forwarded to a page.
   */
  readonly ownTools?: McpToolSource;
  /** `0` for an OS-assigned port (tests). Defaults to the shared constant. */
  readonly port?: number;
  /** Attachment changed, or the page's tool list moved — wire to `refreshTools`. */
  readonly onToolsChanged?: () => void;
  /** Something a human should read: bind failure, refusal, attach, detach (§V288). */
  readonly onNotice?: (notice: { severity: "info" | "warning"; message: string }) => void;
  /** Injectable so a test can watch the clock without waiting on it. */
  readonly callTimeoutMs?: number;
  /**
   * Where the port handoff is published and read (T921). Defaults to `~/.loom`.
   *
   * Injectable so a test never writes into the developer's real home directory, and so two
   * hosts in one test can be pointed at one temporary directory.
   */
  readonly handoffDir?: string;
  /** How often a losing host retries the incumbent. Injectable so a test does not wait. */
  readonly proxyRetryMs?: number;
  /**
   * T1773b — what to add when another process holds the port: who it is and how to take it.
   * Given by the entry points only, because answering asks the operating system (`lsof`),
   * and a host built inside a test suite must not. Asked once per lost bind, not per retry.
   */
  readonly heldRemedy?: (port: number) => string;
  /**
   * T1870b — this process's build and grants (§T1861b's handshake, the helper-to-helper
   * part). Sent to a sibling in `proxyAttached` and compared with the incumbent's when this
   * process proxies. Given by the entry point only: it asks `git`, and a host built in a
   * test suite must not.
   */
  readonly identity?: HelperBuildIdentity;
  /** The proxy's socket, for a test that wants to watch the bytes. */
  readonly proxySocketFactory?: (url: string) => BridgeSocket;
  /**
   * The DEVICE hub — OSC and, later, anything else a page cannot speak (T942 tier 3).
   *
   * Absent means this bridge serves no devices, and a `deviceAttach` is refused BY NAME
   * rather than ignored: "this bridge was started without device support" is a different
   * sentence from "wrong code", and a caller needs to know which (§V359).
   */
  readonly devices?: DeviceHub;
  /**
   * T950 — the laser door, present only when the helper was built with one. Commands
   * dispatch through `handleDeviceMessage` exactly as OSC's do; its unsolicited state
   * changes (the dead-man firing, a device e-stop) ride `deviceStreamState` under the
   * stream name "laser". When the device client dies, `releaseDevice` DISPOSES it —
   * which is G2's page-death case: a session that ends mid-stream blanks, stops and
   * e-stops the DAC on the helper's own clock before anything else happens.
   */
  readonly laser?: import("@devices/laser-host.ts").LaserHost;
  /**
   * T1029 — the vision door, present only when the helper was built with one. One
   * picture in, one owed mask back; absent, the refusal names what is missing. Disposed
   * with the device client (`releaseDevice`), so a dead page never keeps a child
   * process warm for nobody.
   */
  readonly vision?: import("@devices/vision-host.ts").VisionHost;
  /**
   * B232 — the model door: downloads a CATALOGUE model by id for a page whose browser
   * cannot (a host with no CORS). Absent, `deviceModelFetch` is refused by name. Every
   * download is cancelled with the device client (`releaseDevice`): nobody is left to
   * receive the bytes.
   */
  readonly models?: import("@devices/model-fetch-host.ts").ModelFetchHost;
  /**
   * T1263 — the terminal door, present only when the host was built with one
   * (`pnpm helper --terminal`, or a desktop host that opens it itself). ABSENT means the
   * `terminal` role is refused BY NAME, after the pairing code is checked — the
   * `devicesOnly` shape (T1111): a page with the right code must keep it. The door is a
   * fourth ROLE rather than a device stream because a shell as the user is not a UDP
   * socket: it gets its own socket, its own credential check, and dies with that socket.
   */
  readonly terminal?: TerminalHost;
  /**
   * T1396b — the phone door, present only when the helper was started with `--phone`.
   * NOT a role: the page that asks for it is the attached DEVICE client, on its own socket
   * (`phoneOpen`/`phoneClose`/`phonePublish`), and the door's pushes ride that socket. So
   * the door lives exactly as long as that client — `releaseDevice` closes it and drops
   * its snapshot, and the token dies with it. ABSENT, `phoneOpen` is answered `open: false`
   * with a reason naming the command to restart with.
   */
  readonly phone?: PhoneDoor;
  /**
   * Whether THIS helper's own invocation carried `--grant-export` (T1220).
   *
   * Reported to an attaching page in the `attached` frame, and nowhere else. The bridge
   * does not act on it: it is a fact about the command line a human typed, which the page
   * composes with the pairing code that same human typed into the tab. Default false, like
   * the flag it mirrors — a helper started without it hands a tab nothing.
   */
  readonly operatorGrantedSnapshots?: boolean;
  /** §T1871b part b: this helper's invocation carried `--grant-export`. Reported like the above. */
  readonly operatorGrantedFullPreviews?: boolean;
  /** §T1871b part c: this helper's invocation carried `--grant-live-sources`. Reported like the above. */
  readonly operatorGrantedLiveSources?: boolean;
}

/**
 * How long a forwarded `tools/call` may take before the bridge answers for the page.
 *
 * Generous: a call can compile a graph and render a frame in a real browser on a real GPU.
 * The timeout exists so a tab that was closed mid-call cannot hang the MCP client forever —
 * and when it fires the answer is a RESULT carrying a diagnostic, never a transport error,
 * because "the tab went away" is something the model should read and act on (§V66).
 */
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/**
 * How often a bridge that could not bind tries again — to reach the incumbent, and to TAKE
 * the port once nobody holds it.
 *
 * MEASURED, and it is the second half of T921: `onListenError` fired exactly once and the
 * process then served headless forever. Killing the winner left the port FREE and rescued
 * nothing, so there was no manual workaround at all — not even "stop the other one". The
 * concurrent case needs the proxy; the SEQUENTIAL case (the incumbent exits when its Desktop
 * session ends, minutes later) needs this, and neither covers the other.
 *
 * Two seconds: a bind attempt on loopback costs nothing, and the thing being waited for is a
 * human closing an app.
 */
const DEFAULT_PROXY_RETRY_MS = 2_000;

/** The transport's own tool. Not in the catalogue, and deliberately so — see the docblock. */
export const BRIDGE_STATUS_TOOL = "bridge_status";

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createBridgeHost(options: BridgeHostOptions): BridgeHost {
  const headless = options.headless ?? null;
  /**
   * Whether this listener has AGENT doors at all (T1111).
   *
   * One boolean, derived from one absence, read in the five places the two modes differ:
   * the two role gates, the handoff, the EADDRINUSE reaction, and what a human is told.
   */
  const agentDoor = headless !== null;
  const pairingCode = mintPairingCode();
  // Not minted at all without an agent door: there is no proxy role to credential, and
  // `proxyTokenMatches` refuses an empty expectation, so the branch is fenced twice.
  const proxyToken = agentDoor ? mintProxyToken() : "";
  // T1851b: the page role's file-only credential, for the same-user broker. Fenced the same
  // way: no agent door, no token, and the matcher refuses an empty expectation.
  const pageToken = agentDoor ? mintPageToken() : "";
  const wantedPort = options.port ?? BRIDGE_PORT;
  const handoffDir = options.handoffDir ?? defaultHandoffDir();
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const retryMs = options.proxyRetryMs ?? DEFAULT_PROXY_RETRY_MS;
  const notice = options.onNotice ?? ((): void => undefined);

  let boundPort: number | null = null;
  let listenError: string | null = null;
  let disposed = false;
  /** The attached page, or null. Exactly one at a time — see the docblock. */
  let page: LoopbackConnection | null = null;
  let pageClient: string | null = null;
  let pageTools: readonly BridgeToolListing[] | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingCall>();
  /** Sibling servers forwarding their stdio traffic here. NOT the page slot (T921). */
  const proxies = new Set<LoopbackConnection>();
  /**
   * The attached DEVICE client, or null. ONE at a time, refused by name — the same rule
   * the page slot has, for the same reason: §T458(b) is a relay that let any connected
   * client reach another's surface, and one-at-a-time is what makes cross-client reach
   * structurally impossible rather than merely unimplemented. A device client never
   * occupies the page slot and never sees a tool.
   */
  let device: LoopbackConnection | null = null;
  let deviceClient: string | null = null;
  let deviceSession: DeviceSession | null = null;
  /**
   * T1263 — the one socket holding the TERMINAL role, and the shells it opened, by the
   * pane's own id. One socket, like the device role: a tab is the unit of pairing, and
   * every pane in it rides that one socket with one session each.
   */
  let terminal: LoopbackConnection | null = null;
  const shells = new Map<string, TerminalSession>();
  /** Set when THIS process lost the race and forwards to somebody else instead. */
  let proxy: BridgeProxy | null = null;
  let server: LoopbackWebSocketServer | null = null;
  let rebind: ReturnType<typeof setTimeout> | null = null;

  const send = (socket: LoopbackConnection, message: Record<string, unknown>): void => {
    socket.send(JSON.stringify(message));
  };

  const refuse = (
    socket: LoopbackConnection,
    reason: string,
    /**
     * T1111: set ONLY when the pairing code was correct and the door is simply not here.
     * The page reads it to keep the code rather than forget it — see `bridge-protocol.ts`.
     */
    extra: Readonly<Record<string, unknown>> = {},
  ): void => {
    // Refusals name the problem to BOTH sides (§V288): the page renders this sentence in
    // its panel, and the operator reads it beside the server's own log.
    send(socket, { type: "refused", reason, ...extra });
    notice({ severity: "warning", message: `Bridge refused a connection: ${reason}` });
    socket.close();
  };

  /**
   * The roster moved. Tells this process's MCP client AND every proxying sibling, because a
   * sibling that is not told keeps describing a tool list that changed hands.
   */
  const toolsMoved = (): void => {
    for (const socket of proxies) send(socket, { type: "toolsChanged" });
    options.onToolsChanged?.();
  };

  const detach = (reason: string): void => {
    if (page === null) return;
    page = null;
    pageClient = null;
    pageTools = null;
    for (const [, call] of pending) {
      clearTimeout(call.timer);
      call.resolve(
        bridgeFailureResult(
          "bridge",
          "bridge/detached",
          `The Loom tab detached before this call finished (${reason}). ${headlessNote(pairingCode)}`,
        ),
      );
    }
    pending.clear();
    notice({ severity: "info", message: `Bridge detached: ${reason}. Serving headless again.` });
    toolsMoved();
  };

  /**
   * Marks every result with WHICH document it touched.
   *
   * A model that cannot tell the live tab from the headless twin will happily report "I
   * added the node" for an edit nobody can see. This is the sentence that makes that
   * impossible — §V338 applied to the tool result rather than to a UI. A proxied call
   * carries the INCUMBENT's annotation, verbatim, because the incumbent is the process that
   * knows which document it ran against.
   */
  const annotate = (result: unknown, attached: boolean, session: object): unknown => {
    if (typeof result !== "object" || result === null) return result;
    /*
     * T1867b — THE SENTENCE IS SAID WHEN IT IS NEWS. `attached` and `target` ride every
     * result; the note about the live tab is sent on a session's first call and again when
     * the target changed since that session's previous call, and not otherwise: over a day
     * of live authoring it was a hundred bytes on every one of several thousand results.
     * The HEADLESS note stays on every result. That one is the warning (the user cannot
     * see this document), and a caller that missed it once reports edits nobody can find.
     */
    const target = attached ? `page:${pageClient ?? ""}` : "headless";
    const changed = lastTarget.get(session) !== target;
    lastTarget.set(session, target);
    return {
      ...(result as Record<string, unknown>),
      bridge: attached
        ? {
            attached: true,
            target: pageClient ?? "the attached Loom tab",
            ...(changed
              ? { note: "Executed against the LIVE document in the attached Loom tab; the user can see this change." }
              : {}),
          }
        : { attached: false, pairingCode, note: headlessNote(pairingCode) },
    };
  };
  /** T1867b: what each session (this process's own client, each proxying sibling) was last told it reached. */
  const lastTarget = new WeakMap<object, string>();
  const OWN_CLIENT = {};

  /** What THIS process would execute — the page's roster, or the headless one, marked. */
  const localList = (): readonly McpToolListing[] => {
    // Unreachable without an agent door — `source` is null, so nobody can ask (T1111).
    if (headless === null) return [];
    return [...(options.ownTools?.listTools() ?? []), ...rosterList(headless)];
  };
  const rosterList = (headless: McpToolSource): readonly McpToolListing[] => {
    const live = pageTools;
    if (live === null) {
      return headless.listTools().map((tool) => ({
        ...tool,
        // The second sentence is the one the owner needed and did not have: the catalogue
        // tools keep working while unattached, which made the surface look half-alive
        // rather than disconnected (T921, §V469).
        description: `${tool.description} [headless: no Loom tab is attached to this bridge, so this edits a document the user cannot see. Catalogue tools such as get_node_definition answer correctly whether or not a tab is attached — a correct answer from one is not evidence of an attachment; call bridge_status to find out.]`,
      }));
    }
    return live;
  };

  /** What THIS process would run a call against — the page, or the headless surface. */
  const localCall = async (name: string, input: unknown, session: object = OWN_CLIENT): Promise<unknown> => {
    if (headless === null) {
      return bridgeFailureResult(
        name,
        "bridge/devices-only",
        "This helper was started for devices only, so it serves no tools.",
      );
    }
    // T1904b: the helper's own tools act on this process, so no page is asked and the
    // result names no document.
    if (options.ownTools?.listTools().some((tool) => tool.name === name) === true) {
      return await options.ownTools.callTool(name, input);
    }
    const socket = page;
    if (socket === null || pageTools === null) {
      return annotate(await headless.callTool(name, input), false, session);
    }
    const id = nextId++;
    const answered = new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(
          bridgeFailureResult(
            name,
            "bridge/timeout",
            `The attached Loom tab did not answer within ${Math.round(callTimeoutMs / 1000)}s. It may be busy or gone; the bridge is still attached.`,
          ),
        );
      }, callTimeoutMs);
      pending.set(id, { resolve, timer });
    });
    // The arguments are forwarded VERBATIM and validated on the far side by the tool's own
    // zod schema. Nothing here inspects or reshapes them (§V66/§V37).
    send(socket, { type: "callTool", id, tool: name, arguments: input ?? {} });
    return annotate(await answered, true, session);
  };

  /**
   * A proxying sibling's request. It asks the two questions a bridge host asks a page, and
   * gets the answer THIS process would have given its own client — so the two stdio pipes
   * are answered by one document.
   */
  const handleProxyMessage = (socket: LoopbackConnection, message: Record<string, unknown>): void => {
    switch (message["type"]) {
      case "listTools": {
        const id = message["id"];
        if (typeof id !== "number") return;
        // The UNDERLYING list, without this transport's own `bridge_status` — the sibling
        // prepends its own, and two of them on one list would be a tool published twice.
        send(socket, { type: "listToolsResult", id, tools: localList() });
        return;
      }
      case "callTool": {
        const id = message["id"];
        const tool = message["tool"];
        if (typeof id !== "number" || typeof tool !== "string") return;
        void localCall(tool, message["arguments"] ?? {}, socket).then(
          (result) => {
            send(socket, { type: "callToolResult", id, result });
          },
          (error: unknown) => {
            send(socket, {
              type: "callToolError",
              id,
              message: error instanceof Error ? error.message : String(error),
            });
          },
        );
        return;
      }
      default:
        return;
    }
  };

  /** Every device client's connection dies here, with its subscriptions and its sockets. */
  const releaseDevice = (reason: string): void => {
    if (device === null) return;
    device = null;
    deviceClient = null;
    deviceSession?.close();
    deviceSession = null;
    // T950/G2 — the page-death case: dispose fires the dead-man sequence if a stream
    // was live, so a closed tab never leaves a beam. Unconditional and first-class,
    // not an afterthought of socket cleanup.
    options.laser?.dispose();
    // T1029 — same posture, no hazard: just a child process that should not outlive
    // the one page it served. The next attach re-spawns from the compiled cache.
    options.vision?.dispose();
    // B232 — a model download in flight was for this page alone.
    options.models?.cancelAll();
    // T1396b — the phone door was opened BY this client and serves only its snapshot, so
    // it closes with it: every phone is told why, and the QR code it scanned stops working.
    options.phone?.release(`the Loom tab that opened this door went away (${reason})`);
    notice({ severity: "info", message: `Device bridge released: ${reason}.` });
  };

  /** Every shell the terminal socket opened dies with it (T1263: nothing survives a pane). */
  const releaseTerminal = (reason: string): void => {
    if (terminal === null) return;
    terminal = null;
    const open = shells.size;
    for (const session of shells.values()) session.close();
    shells.clear();
    notice({
      severity: "info",
      message: `Terminal door released: ${reason}. ${String(open)} shell${open === 1 ? "" : "s"} killed.`,
    });
  };

  /**
   * One terminal socket's request (T1263). Every request names a pane `id`; the door
   * answers `terminalOpened`/`terminalRefused` once per open and streams `terminalOutput`
   * until `terminalExit`. Nothing here reads another role's messages (§T458(b)).
   */
  const handleTerminalMessage = (socket: LoopbackConnection, message: Record<string, unknown>): void => {
    const door = options.terminal;
    if (door === undefined) return;
    const id = message["id"];
    if (typeof id !== "string") return;
    switch (message["type"]) {
      case "terminalOpen": {
        if (shells.has(id)) {
          send(socket, { type: "terminalRefused", id, reason: "that pane already has a shell" });
          return;
        }
        const cols = message["cols"];
        const rows = message["rows"];
        const opened = door.open({
          // The socket's OWN announced origin — the same value the listener vetted at
          // connect, handed to the one door that vets it a second time (T1263 (b)).
          origin: socket.origin,
          cols: typeof cols === "number" ? cols : Number.NaN,
          rows: typeof rows === "number" ? rows : Number.NaN,
          onData: (data) => {
            if (terminal !== socket) return;
            send(socket, { type: "terminalOutput", id, data });
          },
          onExit: (exitCode) => {
            shells.delete(id);
            if (terminal !== socket) return;
            send(socket, { type: "terminalExit", id, exitCode });
          },
        });
        if ("refusal" in opened) {
          send(socket, { type: "terminalRefused", id, reason: opened.refusal });
          return;
        }
        shells.set(id, opened);
        send(socket, { type: "terminalOpened", id, pid: opened.pid });
        return;
      }
      case "terminalInput": {
        const data = message["data"];
        if (typeof data !== "string") return;
        shells.get(id)?.write(data);
        return;
      }
      case "terminalResize": {
        const cols = message["cols"];
        const rows = message["rows"];
        if (typeof cols !== "number" || typeof rows !== "number") return;
        shells.get(id)?.resize(cols, rows);
        return;
      }
      case "terminalClose": {
        const session = shells.get(id);
        if (session === undefined) return;
        shells.delete(id);
        session.close();
        return;
      }
      default:
        return;
    }
  };

  /**
   * One device client's request (T942 tier 3).
   *
   * Three requests carry an `id` and are answered exactly once; `deviceAck` carries none
   * and is answered never. Nothing here reads a message from another role, which is what
   * makes the role gate structural rather than procedural (§T458(b)).
   */
  const handleDeviceMessage = (socket: LoopbackConnection, message: Record<string, unknown>): void => {
    const session = deviceSession;
    if (session === null) return;
    switch (message["type"]) {
      case "deviceSubscribe": {
        const id = message["id"];
        if (typeof id !== "number") return;
        const opened = session.subscribe(message["source"]);
        if ("reason" in opened) {
          send(socket, { type: "deviceRefused", id, reason: opened.reason });
          return;
        }
        send(socket, {
          type: "deviceSubscribed",
          id,
          stream: opened.stream,
          flow: opened.flow,
          detail: opened.detail,
        });
        return;
      }
      case "deviceUnsubscribe": {
        const id = message["id"];
        if (typeof id !== "number") return;
        session.unsubscribe(message["stream"]);
        return;
      }
      case "deviceSend": {
        const id = message["id"];
        if (typeof id !== "number") return;
        void session.send(message["to"], message["packets"]).then(
          (outcome) => {
            send(socket, { type: "deviceSendResult", id, outcome });
          },
          (error: unknown) => {
            // A THROW is a local failure, never an arrival: it takes the `failed` word,
            // which is the one that claims least (§T950 gap 3).
            send(socket, {
              type: "deviceSendResult",
              id,
              outcome: {
                delivery: "failed",
                reason: error instanceof Error ? error.message : String(error),
              },
            });
          },
        );
        return;
      }
      case "deviceLaser": {
        const id = message["id"];
        if (typeof id !== "number") return;
        const laser = options.laser;
        if (laser === undefined) {
          send(socket, {
            type: "deviceLaserResult",
            id,
            outcome: {
              ok: false,
              reason: "this helper was built without a laser driver — nothing here can reach a DAC.",
              state: { phase: "disconnected", clearRefused: false, underflowed: false, bufferFullness: 0 },
            },
          });
          return;
        }
        void laser.command(message["command"] as never).then(
          (outcome) => {
            send(socket, { type: "deviceLaserResult", id, outcome });
          },
          (error: unknown) => {
            send(socket, {
              type: "deviceLaserResult",
              id,
              outcome: {
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
                state: { phase: "disconnected", clearRefused: false, underflowed: false, bufferFullness: 0 },
              },
            });
          },
        );
        return;
      }
      case "deviceVision": {
        const id = message["id"];
        if (typeof id !== "number") return;
        const vision = options.vision;
        if (vision === undefined) {
          send(socket, {
            type: "deviceVisionResult",
            id,
            outcome: {
              ok: false,
              reason: "this helper was built without a vision driver — nothing here can segment.",
            },
          });
          return;
        }
        void vision.segment(message["request"] as never).then(
          (outcome) => {
            send(socket, { type: "deviceVisionResult", id, outcome });
          },
          (error: unknown) => {
            send(socket, {
              type: "deviceVisionResult",
              id,
              outcome: { ok: false, reason: error instanceof Error ? error.message : String(error) },
            });
          },
        );
        return;
      }
      case "deviceModelFetch": {
        // B232 — one owed `deviceModelFetchResult`, then chunk PUSHES on the stream it
        // names. The id is looked up in the catalogue by the door, never a URL from here.
        const id = message["id"];
        if (typeof id !== "number") return;
        const models = options.models;
        if (models === undefined) {
          send(socket, {
            type: "deviceModelFetchResult",
            id,
            outcome: { ok: false, reason: "this helper was built without a model downloader." },
          });
          return;
        }
        // Nothing reaches a socket that is no longer the device client (a reload mid-download).
        const live = (): boolean => device === socket;
        models.start(message["modelId"], {
          opened: (stream, total) => {
            if (live()) send(socket, { type: "deviceModelFetchResult", id, outcome: { ok: true, stream, total } });
          },
          refused: (reason) => {
            if (live()) send(socket, { type: "deviceModelFetchResult", id, outcome: { ok: false, reason } });
          },
          chunk: (stream, seq, received, bytes) => {
            if (!live()) return;
            const bytesBase64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
            send(socket, { type: "deviceModelChunk", stream, seq, received, bytesBase64 });
          },
          end: (stream, received, reason) => {
            if (!live()) return;
            send(socket, {
              type: "deviceModelEnd",
              stream,
              received,
              ok: reason === undefined,
              ...(reason === undefined ? {} : { reason }),
            });
          },
        });
        return;
      }
      case "deviceModelCancel":
        // Told, not asked: no id, no reply (B232).
        options.models?.cancel(message["modelId"]);
        return;
      case "phoneOpen": {
        // T1396b — open the LAN door (or report the one already open). One owed reply,
        // `phoneOpened`, whichever way it goes; the door never rejects, it says why not.
        const id = message["id"];
        if (typeof id !== "number") return;
        const door = options.phone;
        if (door === undefined) {
          send(socket, { type: "phoneOpened", id, state: { open: false, reason: PHONE_DOOR_UNAVAILABLE } });
          return;
        }
        void door
          .open({
            // PUSHES, like the device streams: no id, nothing waiting, and nothing at all
            // once this socket is no longer the device client.
            onWrite: (phone, set) => {
              if (device !== socket) return;
              send(socket, { type: "phoneWrite", stream: "phone", phone, set });
            },
            onState: (state) => {
              if (device !== socket) return;
              send(socket, { type: "phoneState", stream: "phone", state });
            },
            // T1397b: a phone's camera handshake, relayed as the door shape-checked it.
            onSignal: (phone, signal) => {
              if (device !== socket) return;
              send(socket, { type: "phoneSignal", stream: "phone", phone, message: signal });
            },
          })
          .then((state: PhoneDoorState) => {
            if (device !== socket) return;
            send(socket, { type: "phoneOpened", id, state });
            if (!state.open) return;
            // The address without the token: the operator learns where the door is; the
            // credential stays in the tab that shows the QR code.
            const where = state.url.split("?")[0] ?? state.url;
            notice({
              severity: "info",
              message: `Phone door OPEN on ${where} for ${deviceClient ?? "a Loom tab"}: phones on this network holding its QR code may move the controls that tab published, and nothing else.`,
            });
          });
        return;
      }
      case "phoneClose": {
        const id = message["id"];
        if (typeof id !== "number") return;
        const door = options.phone;
        const state: PhoneDoorState =
          door === undefined
            ? { open: false, reason: PHONE_DOOR_UNAVAILABLE }
            : door.close("the Loom tab closed the phone door.");
        send(socket, { type: "phoneOpened", id, state });
        return;
      }
      case "phonePublish": {
        // Told, not asked: no id, no reply. The page is the paired party, so the check is
        // only that it is a snapshot at all — what is IN it is the page's decision.
        const snapshot = message["snapshot"];
        if (typeof snapshot !== "object" || snapshot === null) return;
        const candidate = snapshot as Record<string, unknown>;
        if (typeof candidate["seq"] !== "number" || !Array.isArray(candidate["panels"])) return;
        options.phone?.publish(snapshot as PhoneSnapshot);
        return;
      }
      case "phoneSignal": {
        // T1397b — the page's half of one phone's camera handshake. Told, not asked: it
        // goes down that phone's stream only, and is dropped when that phone is gone.
        // Shape-checked here as well as on the page, because the phone parses it next.
        const phone = message["phone"];
        if (typeof phone !== "string") return;
        const signal = parsePhoneSignal(message["message"], "page");
        if (typeof signal === "string") return;
        options.phone?.signal(phone, signal);
        return;
      }
      case "phoneRefuse": {
        // T1526b — the page refused one of that phone's writes. Told, not asked: it goes
        // down that phone's stream only, and is dropped when that phone is gone or the
        // message is not a refusal (two capped strings; the phone draws the sentence next).
        const phone = message["phone"];
        if (typeof phone !== "string") return;
        const refused = parsePhoneRefused(message);
        if (typeof refused === "string") return;
        options.phone?.refuse(phone, refused);
        return;
      }
      case "deviceAck":
        // Flow control. A coalescing stream has no window to advance, so this is accepted
        // and ignored on purpose — the message exists so a credit-based device can land
        // without a protocol revision (§T950 gap 2).
        return;
      default:
        return;
    }
  };

  const onConnection = (socket: LoopbackConnection): void => {
    if (!isPermittedOrigin(socket.origin)) {
      refuse(
        socket,
        `this bridge accepts connections from a Loom page served from localhost only, and that socket announced origin ${socket.origin ?? "none"}.`,
      );
      return;
    }

    /** Which of the FOUR roles this socket claimed, once it has claimed one. */
    let role: "none" | "page" | "proxy" | "device" | "terminal" = "none";
    const silence = setTimeout(() => {
      if (role !== "none") return;
      refuse(socket, "no pairing code or proxy token arrived; the socket was closed.");
    }, BRIDGE_ATTACH_TIMEOUT_MS);

    socket.onClose = () => {
      clearTimeout(silence);
      proxies.delete(socket);
      if (device === socket) releaseDevice("the tab closed the connection");
      if (terminal === socket) releaseTerminal("the tab closed the connection");
      if (page === socket) detach("the tab closed the connection");
    };

    socket.onMessage = (text) => {
      const message = parseBridgeMessage(text);
      if (message === null) return;
      const type = message["type"];

      if (role === "none") {
        if (type === "proxyAttach") {
          if (!agentDoor) {
            // T1111: not "wrong token" — there is no proxy role on a devices-only helper,
            // because proxying forwards TOOL calls and this process has none. Named, so a
            // sibling server's own notice says the useful thing rather than "refused".
            clearTimeout(silence);
            refuse(
              socket,
              "this Loom helper was started for devices only, so it serves no tools and cannot be proxied. The process that owns this port is not an MCP server.",
            );
            return;
          }
          // The proxy role is gated by a secret that lives ONLY in a 0600 file, so a page —
          // which cannot read a file — can reach this branch and never past it (T921).
          if (!proxyTokenMatches(proxyToken, message["token"])) {
            clearTimeout(silence);
            refuse(socket, "that proxy token does not match the one this bridge published.");
            return;
          }
          role = "proxy";
          clearTimeout(silence);
          proxies.add(socket);
          const said = message["client"];
          const label = typeof said === "string" ? said.slice(0, 120) : "another Loom server";
          send(socket, {
            type: "proxyAttached",
            serverInfo: "loom-bridge",
            port: boundPort ?? wantedPort,
            pid: process.pid,
            // Handing over the pairing code is the point: the sibling can then name a bridge
            // that actually exists instead of its own, which never bound (T921).
            pairingCode,
            // T1870b: what this process is, so the sibling can say when it differs.
            ...(options.identity === undefined ? {} : { build: options.identity }),
          });
          notice({
            severity: "info",
            message: `Bridge accepted a proxying Loom server (${label}); its tool calls now run against this bridge's document, so both processes drive one tab.`,
          });
          return;
        }
        if (type === "deviceAttach") {
          // The DEVICE role, gated by the SAME proof the page role is: the human-typed
          // pairing code, or the page credential a same-user broker handed over (T1851b).
          // A device attachment is exactly as hard to obtain as a page attachment, and no
          // easier (T942). The credential opening it is the owner's decision of 2026-11-29,
          // reversing §T1852b for this role: one link, not a link and a code. The terminal's
          // role follows the same rule (below). A helper with no agent door mints no page
          // credential at all, and takes the code only.
          const devices = options.devices;
          if (devices === undefined) {
            clearTimeout(silence);
            refuse(
              socket,
              "this Loom bridge was started without device support, so it cannot listen for OSC. That is a different problem from a wrong pairing code.",
            );
            return;
          }
          const given = message["code"];
          const deviceToken = message["token"];
          const withToken = deviceToken !== undefined;
          const deviceProved = withToken
            ? agentDoor && proxyTokenMatches(pageToken, deviceToken)
            : typeof given === "string" && pairingCodeMatches(pairingCode, given);
          if (!deviceProved) {
            clearTimeout(silence);
            refuse(
              socket,
              withToken
                ? "that page credential does not match the one this helper published."
                : "that pairing code does not match the one this bridge printed.",
            );
            return;
          }
          if (device !== null) {
            clearTimeout(silence);
            refuse(
              socket,
              "a Loom tab is already using this bridge's devices. Disconnect it first — one at a time, so a stream always has one identifiable owner.",
            );
            return;
          }
          role = "device";
          clearTimeout(silence);
          const said = message["client"];
          deviceClient = typeof said === "string" ? said.slice(0, 120) : "a Loom tab";
          device = socket;
          deviceSession = devices.open({
            // PUSHES. No id, nothing waiting, straight onto the socket (§T950 gap 1).
            onEvents: (stream, at, seq, dropped, values) => {
              if (device !== socket) return;
              send(socket, { type: "deviceEvents", stream, at, seq, dropped, values });
            },
            onState: (stream, state, detail) => {
              if (device !== socket) return;
              send(socket, { type: "deviceStreamState", stream, state, detail });
            },
          });
          // T950: the laser's unsolicited state changes ride the same push channel.
          options.laser?.onState((state, detail) => {
            if (device !== socket) return;
            send(socket, {
              type: "deviceStreamState",
              stream: "laser",
              state: state.phase === "estopped" ? "error" : "open",
              detail: `${detail} [laser:${state.phase}]`,
            });
          });
          send(socket, { type: "deviceAttached", sources: devices.sources });
          notice({
            severity: "info",
            message: `Device bridge attached to ${deviceClient}; it can now open loopback UDP sockets for OSC and transmit to destinations it names explicitly.`,
          });
          return;
        }
        if (type === "terminalAttach") {
          // The TERMINAL role (T1263). The proof FIRST, then the door — the T1111 order:
          // a right code on a helper without the door is told so with a marked refusal,
          // and keeps its code; a wrong one learns nothing about which doors exist. The
          // proof is the typed code or, since the owner's decision of 2026-11-29 ("and I
          // do say so"), the broker's page credential: the door itself still exists only
          // on a helper started with its flag.
          const given = message["code"];
          const terminalToken = message["token"];
          const terminalByToken = terminalToken !== undefined;
          const terminalProved = terminalByToken
            ? agentDoor && proxyTokenMatches(pageToken, terminalToken)
            : typeof given === "string" && pairingCodeMatches(pairingCode, given);
          if (!terminalProved) {
            clearTimeout(silence);
            refuse(
              socket,
              terminalByToken
                ? "that page credential does not match the one this helper published."
                : "that pairing code does not match the one this bridge printed.",
            );
            return;
          }
          if (options.terminal === undefined) {
            clearTimeout(silence);
            refuse(
              socket,
              `this Loom helper was started without a terminal door, so it opens no shell. Your pairing code is correct. Restart it as \`${DEVICE_HELPER_TERMINAL_COMMAND}\` to give terminal panes a shell.`,
              { terminalUnavailable: true },
            );
            return;
          }
          if (terminal !== null) {
            clearTimeout(silence);
            refuse(
              socket,
              "a Loom tab already holds this helper's terminal door. Disconnect it first — one tab at a time, so every shell has one identifiable owner.",
            );
            return;
          }
          role = "terminal";
          clearTimeout(silence);
          terminal = socket;
          const said = message["client"];
          const label = typeof said === "string" ? said.slice(0, 120) : "a Loom tab";
          send(socket, { type: "terminalAttached", ...options.terminal.describe() });
          notice({
            severity: "info",
            message: `Terminal door attached to ${label}; each of its terminal panes may now open one shell as this user.`,
          });
          return;
        }
        if (type !== "attach") return;
        /*
         * T1851b, §V1045 — TWO credentials open the page role, and each proves a person.
         * The CODE was read off the helper's banner and typed. The TOKEN exists only in the
         * 0600 handoff file, so a page holds it only because a same-user broker (Electron
         * main, or the dev server answering its own origin) handed it over; a page on
         * another localhost port passes the Origin fence above and still has neither.
         */
        const code = message["code"];
        const token = message["token"];
        const byToken = token !== undefined;
        const proved = byToken
          ? proxyTokenMatches(pageToken, token)
          : typeof code === "string" && pairingCodeMatches(pairingCode, code);
        if (!proved) {
          clearTimeout(silence);
          refuse(
            socket,
            byToken
              ? "that page credential does not match the one this helper published."
              : "that pairing code does not match the one this bridge printed.",
          );
          return;
        }
        if (!agentDoor) {
          /*
           * T1111 — THE ORDER OF THESE TWO CHECKS IS THE FEATURE.
           *
           * The code is verified ABOVE, so reaching here means it was RIGHT. The page is
           * told both facts in one message: paired, and no tools. It then REMEMBERS the
           * code (T925 forbids remembering an unconfirmed one; this one is confirmed) and
           * the device client attaches with it. Refusing before the code check — or with
           * an unmarked refusal — would make the page forget a correct code and leave the
           * only pairing surface in the product unable to pair with this mode.
           */
          clearTimeout(silence);
          refuse(
            socket,
            "this Loom helper was started for devices only, so it serves no agent tools. Your pairing code is correct and this tab can use its devices — OSC, a laser DAC and the Vision worker. Restart the helper without --devices-only to drive this tab from an MCP client.",
            { devicesOnly: true },
          );
          return;
        }
        // The one-PAGE rule, checked at the moment a page claims the role rather than at
        // connect: a proxying sibling is not a page and must never consume the slot (T921).
        if (page !== null) {
          if (message["takeover"] !== true) {
            clearTimeout(silence);
            // T1851b: marked, and sent only after the credential matched, so the page keeps
            // what it proved and offers "Take over" instead of asking for the code again.
            refuse(
              socket,
              "a Loom tab is already attached to this bridge. Take over from this window, or disconnect the other one — one at a time, so an agent's edits always land somewhere identifiable.",
              { occupied: true },
            );
            return;
          }
          // T1851b: a person in THIS window asked for the link. The old holder is told why
          // it lost it (so it does not dial back) before the slot changes hands.
          const displaced = page;
          send(displaced, {
            type: "displaced",
            reason: "another Loom window took over the agent link.",
          });
          detach("another Loom window took over");
          displaced.close();
        }
        role = "page";
        clearTimeout(silence);
        // The page's own name is DATA — carried into a field somebody renders as text,
        // never interpolated into anything a model is asked to act on (§V37).
        const client = message["client"];
        pageClient = typeof client === "string" ? client.slice(0, 120) : "a Loom tab";
        page = socket;
        // Ask for its roster BEFORE announcing the attach: `tools/list` must describe what
        // will actually execute, and until the answer lands the headless list is still the
        // truthful one.
        send(socket, { type: "listTools", id: nextId++ });
        return;
      }

      if (role === "proxy") {
        handleProxyMessage(socket, message);
        return;
      }

      if (role === "device") {
        if (device !== socket) return;
        handleDeviceMessage(socket, message);
        return;
      }

      if (role === "terminal") {
        if (terminal !== socket) return;
        handleTerminalMessage(socket, message);
        return;
      }

      if (page !== socket) return;

      switch (type) {
        case "listToolsResult": {
          const tools = message["tools"];
          if (!Array.isArray(tools)) return;
          const first = pageTools === null;
          pageTools = tools as readonly BridgeToolListing[];
          if (first) {
            send(socket, {
              type: "attached",
              serverInfo: "loom-bridge",
              // T1220: present only when the operator typed the flag. The page needs BOTH
              // this and the code the human typed into it before anything is granted.
              ...(options.operatorGrantedSnapshots === true ? { snapshots: true } : {}),
              // §T1871b: one fact per flag, each present only when its own flag was typed.
              ...(options.operatorGrantedFullPreviews === true ? { fullPreviews: true } : {}),
              ...(options.operatorGrantedLiveSources === true ? { liveSources: true } : {}),
            });
            notice({
              severity: "info",
              message: `Bridge attached to ${pageClient ?? "a Loom tab"}; tool calls now run against the live document.`,
            });
          }
          toolsMoved();
          return;
        }
        case "toolsChanged":
          send(socket, { type: "listTools", id: nextId++ });
          return;
        case "callToolResult": {
          const id = message["id"];
          if (typeof id !== "number") return;
          const call = pending.get(id);
          if (call === undefined) return;
          pending.delete(id);
          clearTimeout(call.timer);
          call.resolve(message["result"]);
          return;
        }
        case "callToolError": {
          const id = message["id"];
          if (typeof id !== "number") return;
          const call = pending.get(id);
          if (call === undefined) return;
          pending.delete(id);
          clearTimeout(call.timer);
          const said = message["message"];
          call.resolve(
            bridgeFailureResult(
              "bridge",
              "bridge/page-error",
              `The Loom tab could not run that tool: ${typeof said === "string" ? said : "no reason given"}`,
            ),
          );
          return;
        }
        default:
          return;
      }
    };
  };

  /**
   * Becomes a client of whoever owns the port (T921).
   *
   * Guarded, because the bind can fail more than once over a process's life: a promoted
   * proxy that loses a second race must not stack a second proxy on the first.
   */
  /**
   * Tries the bind again, later.
   *
   * The proxy is deliberately NOT torn down first. Between "the incumbent is gone" and "this
   * process owns the port" there is a window, and a host with no proxy in that window would
   * answer from its own headless document — the exact defect. So the refusing proxy stays up
   * until `onListening` succeeds and disposes it.
   */
  const scheduleRebind = (): void => {
    if (disposed || rebind !== null || server !== null) return;
    rebind = setTimeout(() => {
      rebind = null;
      if (disposed || server !== null) return;
      startListening();
    }, retryMs);
    (rebind as { unref?: () => void }).unref?.();
  };

  /** T1773b: the holder and the remedy, said on the first lost bind and not on its retries. */
  let heldSaid = false;
  const sayHeld = (): void => {
    if (heldSaid || options.heldRemedy === undefined) return;
    heldSaid = true;
    notice({ severity: "warning", message: options.heldRemedy(wantedPort) });
  };

  const enterProxyMode = (): void => {
    if (disposed || proxy !== null) return;
    notice({
      severity: "warning",
      message: `Bridge could not bind ${BRIDGE_HOST}:${wantedPort} — something already owns it. This server (PID ${process.pid}) will PROXY that bridge if it is a Loom one, so its tool calls reach the same document rather than a headless copy the user cannot see, and will keep retrying the bind until the port frees.`,
    });
    sayHeld();
    proxy = createBridgeProxy({
      port: wantedPort,
      handoffDir,
      callTimeoutMs,
      retryMs,
      client: `Loom MCP server, PID ${process.pid}`,
      onNotice: notice,
      onToolsChanged: toolsMoved,
      ...(options.identity === undefined ? {} : { identity: options.identity }),
      onIncumbentGone: () => {
        // No live Loom bridge is registered for that port, so taking it is a promotion rather
        // than a second collision. This is the path that makes closing a Desktop session, or
        // stopping a helper started at a terminal, hand the bridge to a process that is still
        // running instead of leaving the port free and every server useless.
        if (disposed) return;
        listenError = null;
        scheduleRebind();
      },
      ...(options.proxySocketFactory === undefined ? {} : { socketFactory: options.proxySocketFactory }),
    });
  };

  function startListening(): void {
    if (disposed) return;
    server = createLoopbackWebSocketServer({
      port: wantedPort,
      host: BRIDGE_HOST,
      onListening: (port) => {
        boundPort = port;
        listenError = null;
        heldSaid = false;
        // Published BEFORE the banner, so a sibling that reads it the same millisecond finds
        // a complete file rather than a port with no token (T921).
        //
        // NOT published by a devices-only host (T1111): the handoff exists to hand a sibling
        // a PROXY TOKEN, and this listener refuses the proxy role. Writing one would put a
        // credential for a door that does not exist into a file, and would make a sibling's
        // refusal read as a token mismatch instead of "that process serves no tools".
        const failure = agentDoor
          ? writeHandoff(handoffDir, {
              port,
              pid: process.pid,
              proxyToken,
              pageToken,
              startedAt: Date.now(),
            })
          : null;
        const promoted = proxy !== null;
        if (proxy !== null) {
          proxy.dispose();
          proxy = null;
        }
        notice({
          severity: "info",
          message: agentDoor
            ? `${promoted ? `The port freed and this server (PID ${process.pid}) took it. ` : ""}Bridge listening on ${BRIDGE_HOST}:${port}. Pairing code ${pairingCode}. Open Loom, find Connections in the agent panel, and enter it to drive the tab you are looking at.`
            : // T1111: the devices-only banner must not send the reader looking for agent
              // tools that are not there, and must still name the ONE pairing ceremony.
              `Device bridge listening on ${BRIDGE_HOST}:${port}, DEVICES ONLY — no MCP server, no agent tools. Pairing code ${pairingCode}. Open Loom, find Connections in the agent panel, and enter it; OSC, a laser DAC and Person Mask then reach this process.`,
        });
        if (failure !== null) {
          // Not fatal — this bridge works. What is lost is a SIBLING's ability to find it,
          // and that has to be said or the sibling's refusal looks like a different bug.
          notice({
            severity: "warning",
            message: `Bridge could not publish its handoff file (${failure.message}); a second Loom server started from the same MCP client will not be able to proxy this one and will refuse instead.`,
          });
        }
        toolsMoved();
      },
      onListenError: (error) => {
        server = null;
        listenError = error.message;
        if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
          if (agentDoor) {
            enterProxyMode();
            return;
          }
          /*
           * T1111: a devices-only host does not proxy. Proxying forwards TOOL calls and
           * this process has none — and the incumbent, whichever mode it is in, already
           * serves the device role on that port, so the honest advice is to pair with it.
           * The bind is still retried, which is what makes closing the incumbent recover.
           */
          notice({
            severity: "warning",
            message: `Another process already owns ${BRIDGE_HOST}:${wantedPort}. If that is another Loom helper it already serves devices — pair with the code IT printed, not this one. Retrying the bind every ${Math.round(retryMs / 1000)}s in case it stops.`,
          });
          sayHeld();
          scheduleRebind();
          return;
        }
        // Not fatal, and not silent: the stdio server is still a working headless Loom.
        // The bridge is the part that is gone, and the reason is the one thing that makes
        // "why does Connect not work" answerable (§V288). It is also not PERMANENT any
        // more — a bind that failed once is retried, because the condition that broke it
        // is usually another process's lifetime (T921).
        notice({
          severity: "warning",
          message: `Bridge could not listen on ${BRIDGE_HOST}:${wantedPort} (${error.message}). Serving headless only; no tab can attach. Retrying every ${Math.round(retryMs / 1000)}s.`,
        });
        scheduleRebind();
      },
      onConnection,
    });
  }

  startListening();

  const attachedNow = (): boolean => page !== null && pageTools !== null;

  const status = (): BridgeStatus => {
    if (proxy !== null) {
      const live = proxy.state();
      return {
        mode: "proxying",
        pid: process.pid,
        listening: false,
        port: live.port,
        // This process holds no page. Whether the INCUMBENT does is its business, and every
        // forwarded result carries that answer in its own `bridge` field.
        attached: false,
        client: null,
        pairingCode: live.pairingCode,
        incumbent: { port: live.port, pid: live.pid },
        incumbentMismatch: live.mismatch,
        deviceAttached: false,
        deviceClient: null,
        // The difference first: it is the reason every other field reads as it does.
        detail: live.mismatch === null ? live.detail : `${live.mismatch} ${live.detail}`,
      };
    }
    if (listenError !== null) {
      return {
        mode: "unavailable",
        pid: process.pid,
        listening: false,
        port: null,
        attached: false,
        client: null,
        pairingCode: null,
        incumbent: null,
        incumbentMismatch: null,
        deviceAttached: false,
        deviceClient: null,
        detail: `The bridge could not listen: ${listenError}.`,
      };
    }
    if (attachedNow()) {
      return {
        mode: "listening",
        pid: process.pid,
        listening: true,
        port: boundPort,
        attached: true,
        client: pageClient,
        pairingCode,
        incumbent: null,
        incumbentMismatch: null,
        deviceAttached: device !== null,
        deviceClient,
        detail: `Attached to ${pageClient ?? "a Loom tab"}; tool calls run against the live document.`,
      };
    }
    if (boundPort === null) {
      return {
        mode: "starting",
        pid: process.pid,
        listening: false,
        port: null,
        attached: false,
        client: null,
        // The code is already minted and already correct; what is not yet known is whether
        // this process will own a listener for it.
        pairingCode,
        incumbent: null,
        incumbentMismatch: null,
        deviceAttached: device !== null,
        deviceClient,
        detail: `Binding ${BRIDGE_HOST}:${wantedPort}; it is not yet known whether this process owns the bridge.`,
      };
    }
    return {
      mode: "listening",
      pid: process.pid,
      listening: true,
      port: boundPort,
      attached: false,
      client: null,
      pairingCode,
      incumbent: null,
      incumbentMismatch: null,
      deviceAttached: device !== null,
      deviceClient,
      detail: agentDoor
        ? `Listening on ${BRIDGE_HOST}:${boundPort}, nothing attached. Tool calls run headless. Pairing code ${pairingCode}.`
        : `Listening on ${BRIDGE_HOST}:${boundPort}, DEVICES ONLY — no agent tools are served by this helper. Pairing code ${pairingCode}.`,
    };
  };

  /**
   * The transport's own tool, always available (T921).
   *
   * The description is the instruction that matters: the pairing code arrives once, in a
   * notification, and a client that repeats it from memory hands the user a code for a
   * process that has since exited. That happened, and it is what this tool exists to stop.
   */
  const bridgeStatusListing = (): McpToolListing => ({
    name: BRIDGE_STATUS_TOOL,
    title: "Bridge status",
    description:
      "Reports this Loom MCP server's bridge AS IT IS RIGHT NOW: the pairing code that currently works, the bound port, this process's PID, whether a Loom tab is attached, and — if another Loom server owns the port — which PID that is, and in `incumbentMismatch` whether that server is an older build or holds fewer grants than this one, with what to do about it. " +
      "Call this before telling a user a pairing code. The code is minted per process and announced only once, as a notification, so a code repeated from earlier in the conversation may name a server that no longer exists. Takes no arguments.",
    available: true,
    missing: { commands: [], queries: [], ports: [] },
  });

  const bridgeStatusResult = (): Record<string, unknown> => ({
    tool: BRIDGE_STATUS_TOOL,
    status: "ok",
    data: { host: BRIDGE_HOST, ...status() },
    diagnostics: [],
    revision: null,
  });

  /**
   * The incumbent's roster while proxying — or, while the proxy is down, the catalogue
   * marked UNAVAILABLE by name.
   *
   * The marked list is the honest half of the refusal: a client that reads `tools/list`
   * before it reads a result should already know these calls will not run, and should know
   * whose port to look at.
   */
  const proxiedList = (): readonly McpToolListing[] => {
    const live = proxy?.tools() ?? null;
    if (live !== null) return live;
    const state = proxy?.state();
    const owner = `the Loom bridge on ${BRIDGE_HOST}:${state?.port ?? wantedPort}${state?.pid == null ? "" : ` (PID ${state.pid})`}`;
    // A devices-only host never proxies, so this is unreachable there (T1111).
    if (headless === null) return [];
    return headless.listTools().map((tool) => ({
      ...tool,
      available: false,
      missing: { ...tool.missing, ports: [...tool.missing.ports, owner] },
      description: `${tool.description} [REFUSED: this Loom MCP server does not own the bridge port — ${owner} does — and is not connected to it, so it will not answer from a headless copy the user cannot see]`,
    }));
  };

  /**
   * NULL without an agent door (T1111) — see `BridgeHost.source`. The whole MCP surface of
   * this module hangs off this one object, so withholding it is what makes "no agent
   * server" structural rather than a promise kept by five separate branches.
   */
  const source: McpToolSource | null = !agentDoor ? null : {
    listTools() {
      return [bridgeStatusListing(), ...(proxy === null ? localList() : proxiedList())];
    },
    async callTool(name, input) {
      // Answered HERE in every mode, including while proxying: this process is the only one
      // that knows what this process is, and a forwarded answer would describe the wrong one.
      if (name === BRIDGE_STATUS_TOOL) return bridgeStatusResult();
      // While proxying, the proxy answers — forwarding when connected, refusing by name when
      // not. It NEVER falls through to `localCall`, because a headless answer under a live
      // incumbent is the defect T921 exists to remove.
      if (proxy !== null) return await proxy.callTool(name, input);
      return await localCall(name, input);
    },
  };

  return {
    source,
    pairingCode,
    /**
     * T1207 — WHAT A PURE-MCP CLIENT KNOWS ABOUT THIS DOCUMENT, AND WHERE IT LEARNS IT.
     *
     * `instructions` plus the tool schemas is the ENTIRE text a client over stdio ever
     * receives: no repo, no `AGENTS.md`, no source. So the guidance that stopped an agent
     * from reaching for `bind` where it wanted `expression` has to live here, in the app's
     * own vocabulary — nodes, parameters, modes. The authoring scope belongs here too:
     * a network request uses those tools and saves a portable file; implementation work
     * requires an explicit request even when the client also has repository access.
     *
     * `PARAMETER_MODES` is the SAME string the `parameters` schema publishes, taken from
     * the catalogue's holder (`authoringNotes`, T1904b) rather than restated: two copies of
     * the mode list is two things to keep in step, and the one that goes stale is always the
     * one nobody is looking at.
     */
    instructions() {
      const current = status();
      if (!agentDoor) {
        // Unreachable in the product — a devices-only helper builds no MCP connection — but
        // it must not LIE if something asks (§V338). One sentence, no pairing code: nothing
        // reading `instructions` can pair anything on this listener.
        return `Loom device helper, PID ${current.pid}. This process serves DEVICES ONLY (started with --devices-only): OSC, a laser DAC and the Apple Vision worker, for a Loom tab on this machine. It is not an MCP server and publishes no tools.`;
      }
      const readTheTool =
        `Call \`${BRIDGE_STATUS_TOOL}\` to read the CURRENT pairing code, port and attach state; ` +
        "never repeat a pairing code from earlier in this conversation, because it may name a server that has exited.";
      /**
       * The one recipe a schema cannot carry, because it is a RELATIONSHIP between two
       * nodes rather than a field: an async source (a matte, a depth model, a pose solver)
       * publishes how many frames behind its own result is, and a `cache` on the sibling
       * branch can read exactly that. The whole mechanism shipped and nothing used it,
       * because nowhere said it was there.
       */
      /**
       * T1211 — THE ASSEMBLIES, NAMED WHERE A CLIENT CANNOT MISS THEM.
       *
       * The read surface could enumerate every node TYPE and reached NO example and NO
       * component — the only two artefacts that show how nodes COMBINE. The tools now exist;
       * §T1209's lesson is that an agent which must REMEMBER to call a discovery tool will
       * forget, so what belongs here is not the catalogue but the sentence that says it is
       * there. No count, deliberately: a number in prose is a claim that goes stale against a
       * directory, and this text ships to readers who cannot check it.
       */
      const assemblies =
        "`list_examples` lists every shipped example project and starter component with capability tags " +
        "derived from each file's own graph (filter by `tag`), and `get_example` opens one as nodes and edges " +
        "in the same shape `get_graph` returns. They are the WORKED ANSWERS for how nodes combine — read one " +
        "before wiring a chain of a kind you have not wired here before.";
      // T1593b: `NODE_NAMES` is the same sentence the naming tools are described by, and
      // arrives with `PARAMETER_MODES`. A client that writes `op('lamp')` against a node
      // it asked to be called `lamp` has to have been told, here, that it is `slider_lamp`.
      const notes = options.authoringNotes?.() ?? "";
      const document =
        (notes === "" ? "" : `${notes} `) +
        "An async source publishes its own latency, so `cache.index` as an expression " +
        "`op('personmask1').chan.lagFrames` delays a sibling branch by exactly the lag the mask introduced. " +
        assemblies;
      /**
       * T1211 — THE POINTER (AND EVERY OTHER LIVE SIGNAL) IS UNAVAILABLE HERE, BY NAME.
       *
       * The owner reported that an agent could not get a Mouse node to do anything, repeatedly.
       * MEASURED, end to end over real JSON-RPC: it wires perfectly and nothing moves, because
       * a HEADLESS session has no cursor and no value graph at all. This process renders one
       * OFFLINE frame per edit with the shared-frame pointer pinned at (0,0,0) and never builds
       * a `ValueGraphSession`, so every CHOP-side node produces nothing and every channel read
       * fails. The resolver already says so per parameter (`parameter.channels.unavailable`,
       * `resolve.ts`) — but only at `info`, only inside `get_diagnostics`, and only once an
       * expression has already been written. Nothing said it BEFORE the attempt.
       *
       * §V941's shape: two entrances, one of which cannot supply a signal the other can, and
       * this project's rule is that the unavailable case says so by name rather than looking
       * like a working zero. A frozen (0,0) pointer is indistinguishable from a user whose
       * cursor is at the origin, which is exactly how "this does not work" gets read as a bug
       * in the graph.
       *
       * Only the two branches where THIS process's own document is what gets edited. While
       * proxying, the calls reach another bridge and this process cannot speak for its state.
       */
      const noLiveInput =
        "AND THIS PROCESS HAS NO LIVE INPUT: it renders one OFFLINE frame per edit, with the shared pointer " +
        "frozen at (0,0) and no value graph at all. Mouse, LFO, Timer, Analyze, OSC and MIDI publish NOTHING " +
        "here, so every `op('name').chan.x` expression reports `parameter.channels.unavailable` in " +
        "`get_diagnostics` and the parameter stays on its retained value. That is a property of this process, " +
        "not of your graph — attach a Loom tab and the same document runs against a real cursor and real " +
        "channels. Do not report a pointer-driven graph as broken on the evidence of a headless frame. " +
        // T1502b: the same absence, on the preset side. A morph fades on the app's transport;
        // here the end values commit at once, and the tool result is where that is said.
        "There is NO TRANSPORT either, so a preset recall or a cue GO that asks for a morph commits as a CUT: " +
        "its result reads `transition: \"cut\"` with `morphUnavailable: true`. Do not report a fade from here.";
      if (current.mode === "proxying") {
        if (current.pairingCode === null) {
          return (
            `Loom MCP server, PID ${current.pid}. This process did NOT bind the bridge port: another Loom server owns ` +
            `${BRIDGE_HOST}:${current.port}, and this one is proxying it but is NOT connected right now (${current.detail}). ` +
            "Every tool call below is REFUSED rather than answered from a HEADLESS copy the user cannot see. " +
            `${readTheTool} ${document}`
          );
        }
        return (
          `Loom MCP server, PID ${current.pid}. This process did NOT bind the bridge port — another Loom server ` +
          `(PID ${current.incumbent?.pid ?? "unknown"}) owns ${BRIDGE_HOST}:${current.port} — so it PROXIES that bridge and your tool ` +
          "calls reach the same document that bridge serves. There is no second HEADLESS copy in play. " +
          (current.incumbentMismatch === null ? "" : `${current.incumbentMismatch} Tell the user. `) +
          `The pairing code for that bridge is ${current.pairingCode}; tell the user to open the agent panel's Connections section and enter it. ` +
          `${readTheTool} ` +
          "Every tool result carries a `bridge` field saying which document it touched. " +
          document
        );
      }
      if (current.mode === "unavailable") {
        return (
          `Loom MCP server, PID ${current.pid}. The loopback bridge could NOT start (${listenError ?? "no reason given"}), so every tool below ` +
          "runs against a HEADLESS in-memory document the user cannot see. Tell the user: another Loom " +
          `bridge is probably already running. ${noLiveInput} ${readTheTool} ${document}`
        );
      }
      return (
        `Loom MCP server, PID ${current.pid}, with a loopback bridge on ${BRIDGE_HOST}:${current.port ?? wantedPort}. ` +
        "By default these tools edit a HEADLESS document the user cannot see. To drive the Loom tab they " +
        `are actually looking at, tell them to open the agent panel's Connections section and enter the pairing code ${pairingCode}. ` +
        `${readTheTool} ` +
        "Every tool result carries a `bridge` field saying which document it touched; if it says attached:false, say so " +
        "rather than reporting a change the user cannot find. " +
        `${noLiveInput} ` +
        document
      );
    },
    status,
    dispose() {
      disposed = true;
      releaseDevice("the server shut down");
      options.devices?.dispose();
      releaseTerminal("the server shut down");
      // Every shell, whether or not a socket still holds the door (T1263).
      options.terminal?.dispose();
      detach("the server shut down");
      if (rebind !== null) clearTimeout(rebind);
      rebind = null;
      proxy?.dispose();
      proxy = null;
      // Only a host that PUBLISHED a handoff clears one (T1111). A devices-only host wrote
      // none, and reaching into that directory to delete a file it never made is how a
      // stale entry with a recycled PID gets removed by a process that never owned it.
      if (agentDoor && boundPort !== null) clearHandoff(handoffDir, boundPort, process.pid);
      server?.close();
      server = null;
    },
  };
}
