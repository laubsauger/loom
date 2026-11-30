import { pageLinkCredential } from "@devices/transport/link-credential.ts";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentToolSurface } from "@agent/index.ts";
import { applyBridgeOperatorConsent } from "@agent/index.ts";
import type { BridgeOperatorConsent } from "@agent/index.ts";
import { toolInputSchema } from "@agent/surface.ts";
import type { LoomBus } from "@domain/commands/index.ts";
import type { McpToolDetail } from "@editor/agent/index.ts";
import { createMcpTransportRegistry } from "../mcp/connections.ts";
import type { McpTransportStatus } from "../mcp/connections.ts";
import { registerWebMcp } from "../mcp/webmcp.ts";
import { createBridgeClient, type BridgeClient } from "../mcp/bridge-client.ts";
import {
  createBridgeAutoLink,
  desktopBroker,
  desktopBrokerConsent,
  devServerBroker,
  linksWhileHidden,
  localBrokerConsent,
  type BridgeAutoLinkState,
  type BridgeBroker,
  type BrokerConsent,
} from "../mcp/bridge-auto-link.ts";
import { AGENT_ACTOR } from "./use-agent-surface.ts";
import { zodToJsonSchema } from "../mcp/json-schema.ts";

/**
 * Publishing the tool surface, and SAYING SO (T397, T290, §V338).
 *
 * ## Why this moved out of `use-agent-surface`
 *
 * `registerWebMcp(surface)` used to be an effect in the hook that builds the surface, and
 * its `{ registered, toolCount }` went straight in the bin. That is §V338 exactly: the
 * app performed a feature detection and then had no way to tell anyone what it found, so
 * "this browser has no WebMCP" and "our registration is broken" produced identical
 * silence. Registration and the report of it belong in one place, and this is it.
 *
 * The surface hook keeps doing the one thing it is for — constructing the surface and
 * attaching its state sources — and stays free of transports (§V192).
 *
 * ## Schema on demand
 *
 * `describeTool` derives the JSON Schema at drill-in time from the SAME pair the adapters
 * use, `toolInputSchema` + `zodToJsonSchema`, so what the panel shows is what an attached
 * client was handed. Deriving it for all twenty-eight tools up front would convert every
 * zod schema on every mount to fill a list nobody has opened.
 */

export interface McpTransportsView {
  readonly transports: readonly McpTransportStatus[];
  readonly describeTool: (name: string) => McpToolDetail | null;
  /**
   * T1851b: a local helper the broker found that this origin has not been allowed to use.
   * `allow` is the person's one click. Null when there is nothing to allow: no broker (a
   * static build), no helper, or consent already given.
   */
  readonly allowHelper: (() => void) | null;
  /**
   * §T1871b part c: the attached helper was started with the live-sources flag, so the
   * agent behind it may be handed camera pictures above thumb size. The Connections
   * section says so in words for as long as it holds (§V338: shown, not merely branched on).
   */
  readonly liveSources: boolean;
}

/**
 * T1851b — which same-user broker this page has, if any. The desktop app's main process
 * first; the dev server's route in a dev build; none in a built page served statically,
 * where the typed pairing code is the way in.
 */
function pageBroker(): { readonly broker: BridgeBroker; readonly consent: BrokerConsent; readonly page: "desktop" | "tab" } | null {
  if (typeof window === "undefined") return null;
  /*
   * T1870b, §V1045: the desktop app links with no click. The preload exposing the question
   * is what makes this page the desktop app's (the same URL in a browser tab has none), and
   * Electron main answers it for its own main frame only, from a file only this user can
   * read. A browser tab keeps the one Allow click.
   */
  const desktop = desktopBroker(window);
  if (desktop !== null) return { broker: desktop, consent: desktopBrokerConsent(), page: "desktop" };
  return import.meta.env.DEV ? { broker: devServerBroker(), consent: localBrokerConsent(), page: "tab" } : null;
}

const NO_LINK: BridgeAutoLinkState = { helperFound: false, consented: false };
const noSubscription = (): (() => void) => () => undefined;
const noLink = (): BridgeAutoLinkState => NO_LINK;

export function useMcpTransports(surface: AgentToolSurface, bus: LoomBus): McpTransportsView {
  const registry = useMemo(() => createMcpTransportRegistry(), []);

  /**
   * The surface is read through a REF, never a dependency.
   *
   * MEASURED against a real transport and a real tab (B76): the app mints a new surface
   * whenever the runtime identity changes, so an effect keyed on `surface` re-ran
   * mid-session, disconnected the attached agent and rebuilt an idle client — about every
   * thirty seconds, with no error anywhere, because an accidental teardown looks exactly
   * like a deliberate one. The transport asks for the CURRENT surface instead, so the
   * socket outlives any one surface object.
   */
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;

  /**
   * The bus is read through a ref for the SAME reason the surface is (B76): a new project
   * mints a new runtime and a new bus, and an effect keyed on it would tear the socket down
   * mid-session. The grant is written to whichever bus is live when the consent arrives,
   * which is the one the tool call will be checked against (T1220).
   */
  const busRef = useRef(bus);
  busRef.current = bus;
  /**
   * §T1871b: what the attached helper's operator consented to, kept for as long as the
   * attachment lasts. A new project is a new bus with an empty grant store, and the two
   * consents (the flag on the helper, the pairing) are still true: without re-applying
   * them an agent that opened a project, or a page that reopened its document after a
   * reload (§T1872b), could no longer look at what it was driving. Only what the bridge
   * reported is re-applied; a session grant a person clicked (`componentInstall`) is not.
   */
  const consentRef = useRef<BridgeOperatorConsent | null>(null);
  const [liveSources, setLiveSources] = useState(false);
  useEffect(() => {
    if (consentRef.current !== null) applyBridgeOperatorConsent(bus.grants, AGENT_ACTOR, consentRef.current);
  }, [bus]);

  // Publication is a side effect with a report, not a render value — registered ONCE per
  // registry, against the ref. B93 measured what keying this on `surface` did: the first
  // run captured a surface whose ports were still `{}` (the backend had not arrived), and
  // every re-run threw `InvalidStateError: Duplicate tool name` out of the host's
  // `registerTool`, so the in-page agent kept the portless tools forever — able to draw,
  // never to see. Same disease as B76, same cure: the transport outlives any one surface
  // object and asks for the current one at call time.
  useEffect(() => {
    registerWebMcp(() => surfaceRef.current, { registry });
  }, [registry]);

  /**
   * THE BRIDGE (T451) — the transport we ship, with no third party in it.
   *
   * Constructed on mount and dialling nothing: it publishes its idle row with the `connect`
   * the panel renders a field for. Attaching hands an outside model write access to the
   * open document, so a socket exists only after a person's act on this origin: the typed
   * pairing code, or the one Allow that lets the auto link below use the broker (T1851b).
   * The desktop app is the amended case (T1870b, §V1045): there the person's act is having
   * started the app and the helper as the same user, and the auto link dials by itself.
   *
   * Keyed on `registry` alone, for the reason recorded above the ref (B76).
   */
  const bridgeRef = useRef<BridgeClient | null>(null);
  /*
   * T1851b, §V1045 — THE LINK WITHOUT A TYPED CODE. Built beside the registry and started
   * with the client below. In a browser tab it dials only for an origin a person allowed;
   * in the desktop app it dials unless a person disconnected (T1870b). Either way the
   * credential comes from a same-user broker; the rules are written in `bridge-auto-link.ts`.
   */
  const autoLink = useMemo(() => {
    const found = pageBroker();
    if (found === null) return null;
    return createBridgeAutoLink({
      broker: found.broker,
      consent: found.consent,
      registry,
      dial: (token) => {
        bridgeRef.current?.connectWithCredential(token);
        // The same link opens this window's devices (owner 2026-11-29, `link-credential.ts`).
        pageLinkCredential.publish(token);
      },
      visible: () => linksWhileHidden(found.page) || document.visibilityState !== "hidden",
    });
  }, [registry]);
  useEffect(() => {
    const bridge = createBridgeClient({
      surface: () => surfaceRef.current,
      registry,
      client: globalThis.location?.host ?? "a Loom tab",
      /*
       * T1220 — THE PAGE'S ONE GRANT, ISSUED AT THE COMPOSITION ROOT.
       *
       * This is the seam that closes the reachability gap the owner hit live: the helper's
       * `--grant-export` granted `export` in the HELPER's own bus, for its own headless
       * document, and an attached tab is a different bus — so an agent driving the document
       * he was looking at read `grantedCapabilities: []` and could not see a thing. The two
       * human consents (the flag on the invocation, the pairing code typed into this tab)
       * are composed here, into the SMALLER capability only: `previewSnapshot`, never
       * `export`. The whole authority argument, including what it does not cover, is
       * written above `applyBridgeOperatorConsent` — read that before changing this line.
       *
       * The transport reports; this decides; `bus.grants` records. Nothing on the wire
       * writes a grant (§V38), and a tool still cannot grant itself anything.
       */
      onOperatorConsent: (consent) => {
        consentRef.current = consent;
        setLiveSources(consent?.liveSources === true);
        applyBridgeOperatorConsent(busRef.current.grants, AGENT_ACTOR, consent);
        // The roster's `ungranted`/`unobtainable` fields just moved, and `tools/list` is
        // what an attached model reads them from (§V338, T1097).
        bridgeRef.current?.toolsChanged();
      },
      // A person's Disconnect withdraws the broker consent too, or the next poll would
      // re-attach what they just revoked (T1851b).
      onRevoked: () => autoLink?.revoke(),
    });
    bridgeRef.current = bridge;
    const stopLink = autoLink?.start();
    return () => {
      stopLink?.();
      bridgeRef.current = null;
      // WITHOUT `forget` on purpose (T925): this is a component teardown — a StrictMode
      // double-mount or an HMR swap — not a human revoking the attachment. Forgetting here
      // would wipe the remembered code with the very reload the memory exists to survive.
      bridge.disconnect();
    };
  }, [registry, autoLink]);

  // A new surface means ports may have mounted or gone, so the agent's `tools/list` is
  // stale. Telling the bridge turns that into a `tools/list_changed` on the MCP client —
  // the difference between a tool list that describes the tab and one that describes the
  // tab as it was when somebody attached (§V338's shape, applied to the roster).
  useEffect(() => {
    bridgeRef.current?.toolsChanged();
  }, [surface]);

  const subscribe = useCallback((listener: () => void) => registry.subscribe(listener), [registry]);
  const snapshot = useCallback(() => registry.snapshot(), [registry]);
  const transports = useSyncExternalStore(subscribe, snapshot, snapshot);

  const describeTool = useCallback(
    (name: string): McpToolDetail | null => {
      const info = surface.describeTool(name);
      if (info === null) return null;
      const schema = toolInputSchema(name);
      return {
        name: info.name,
        title: info.title,
        description: info.description,
        available: info.available,
        schema: JSON.stringify(schema === null ? { type: "object" } : zodToJsonSchema(schema), null, 2),
      };
    },
    [surface],
  );

  const link = useSyncExternalStore(
    autoLink?.subscribe ?? noSubscription,
    autoLink?.snapshot ?? noLink,
    autoLink?.snapshot ?? noLink,
  );
  const allowHelper = useMemo(
    () => (autoLink !== null && link.helperFound && !link.consented ? () => autoLink.allow() : null),
    [autoLink, link],
  );

  return useMemo(
    () => ({ transports, describeTool, allowHelper, liveSources }),
    [transports, describeTool, allowHelper, liveSources],
  );
}
