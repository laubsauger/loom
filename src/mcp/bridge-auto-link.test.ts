import { describe, expect, it } from "vitest";

import {
  createBridgeAutoLink,
  desktopBroker,
  desktopBrokerConsent,
  devServerBroker,
  linksWhileHidden,
  type BridgeAutoLink,
} from "./bridge-auto-link.ts";
import { BRIDGE_BROKER_HEADER, BRIDGE_BROKER_PATH, type BrokerCredential } from "./bridge-broker-wire.ts";
import { createMcpTransportRegistry, TRANSPORT_LABEL, type McpTransportStatus } from "./connections.ts";

/**
 * WHEN THE PAGE DIALS BY ITSELF (T1851b, §V1045).
 *
 * The rule T451 kept, restated: no dial without a person's consent for this origin. What
 * is asserted is what the bridge would receive (`dialled`) and what the chip reads
 * (`snapshot`). The socket itself is `bridge.test.ts`'s business, where the same object
 * runs against a real helper.
 */

function setup(options: { consented?: boolean; helper?: BrokerCredential | null; visible?: () => boolean } = {}) {
  let consented = options.consented ?? false;
  let helper: BrokerCredential | null = options.helper === undefined ? { pid: 1, token: "token-a" } : options.helper;
  let reads = 0;
  const dialled: string[] = [];
  const registry = createMcpTransportRegistry();
  const publish = (row: Partial<McpTransportStatus>): void => {
    registry.publish({
      kind: "bridge",
      label: TRANSPORT_LABEL.bridge,
      state: "disconnected",
      detail: "",
      toolNames: [],
      lastInvocation: null,
      connect: null,
      disconnect: null,
      ...row,
    });
  };
  publish({});
  const link: BridgeAutoLink = createBridgeAutoLink({
    broker: {
      read: () => {
        reads += 1;
        return Promise.resolve(helper);
      },
    },
    consent: {
      read: () => consented,
      write: () => void (consented = true),
      forget: () => void (consented = false),
    },
    registry,
    dial: (token) => dialled.push(token),
    ...(options.visible === undefined ? {} : { visible: options.visible }),
  });
  return {
    link,
    dialled,
    publish,
    reads: () => reads,
    consented: () => consented,
    setHelper: (next: BrokerCredential | null) => void (helper = next),
  };
}

describe("consent gates the automatic dial (T1851b)", () => {
  it("shows a found helper and dials nothing until a person allows this origin", async () => {
    const page = setup();
    await page.link.poll();
    await page.link.poll();
    expect(page.link.snapshot()).toEqual({ helperFound: true, consented: false });
    expect(page.dialled).toEqual([]);

    page.link.allow();
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a"]);
    expect(page.consented()).toBe(true);
    expect(page.link.snapshot()).toEqual({ helperFound: true, consented: true });
  });

  it("dials with no click on a later load, when this origin was allowed before", async () => {
    const page = setup({ consented: true });
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a"]);
  });

  it("a person's Disconnect withdraws the consent: the next poll finds the helper and does not dial", async () => {
    const page = setup({ consented: true });
    await page.link.poll();
    page.publish({ state: "connected" });
    page.link.revoke();
    page.publish({ state: "disconnected" });
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a"]);
    expect(page.link.snapshot()).toEqual({ helperFound: true, consented: false });
  });

  it("reports no helper when the broker has none or cannot answer", async () => {
    const page = setup({ consented: true, helper: null });
    await page.link.poll();
    expect(page.link.snapshot().helperFound).toBe(false);
    expect(page.dialled).toEqual([]);

    const failing = createBridgeAutoLink({
      broker: { read: () => Promise.reject(new Error("403")) },
      consent: { read: () => true, write: () => undefined, forget: () => undefined },
      registry: createMcpTransportRegistry(),
      dial: () => {
        throw new Error("must not dial without a credential");
      },
    });
    await failing.poll();
    expect(failing.snapshot().helperFound).toBe(false);
  });
});

describe("what the automatic dial leaves alone (T1851b)", () => {
  it("tries a refused credential once, and a restarted helper's new one once", async () => {
    const page = setup({ consented: true });
    await page.link.poll();
    page.publish({ state: "error", detail: "refused" });
    await page.link.poll();
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a"]);

    page.setHelper({ pid: 2, token: "token-b" });
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a", "token-b"]);
  });

  it("re-dials the same credential after a link that had attached drops", async () => {
    const page = setup({ consented: true });
    await page.link.poll();
    page.publish({ state: "connected" });
    page.publish({ state: "error", detail: "the bridge closed the connection" });
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a", "token-a"]);
  });

  it("never takes the slot from another Loom window: that is a person's click", async () => {
    const page = setup({ consented: true });
    page.publish({ state: "error", detail: "held", takeOver: () => undefined });
    await page.link.poll();
    expect(page.dialled).toEqual([]);
    // The same origin, the same helper, once the take-over is no longer on offer: it dials.
    page.publish({ state: "disconnected" });
    await page.link.poll();
    expect(page.dialled).toEqual(["token-a"]);
  });

  it("lets the desktop app look for the helper while its window is covered, and a browser tab not", () => {
    // The app's one window is hidden to the page under a terminal: waiting for it to come
    // forward left the agent on a headless document after a helper restart.
    expect(linksWhileHidden("desktop")).toBe(true);
    // Several tabs of one profile must not race for the one page slot.
    expect(linksWhileHidden("tab")).toBe(false);
  });

  it("asks the broker nothing while a link is up or in flight, or while the window is hidden", async () => {
    let visible = false;
    const page = setup({ consented: true, visible: () => visible });
    await page.link.poll();
    page.publish({ state: "connected" });
    visible = true;
    await page.link.poll();
    page.publish({ state: "connecting" });
    await page.link.poll();
    expect(page.reads()).toBe(0);
    expect(page.dialled).toEqual([]);
    page.publish({ state: "disconnected" });
    await page.link.poll();
    expect(page.reads()).toBe(1);
    expect(page.dialled).toEqual(["token-a"]);
  });
});

/**
 * THE DESKTOP APP LINKS WITH NO CLICK (T1870b, §V1045 as amended).
 *
 * Owner, 2026-11-28: "it should autopair". The same auto link, given the desktop consent:
 * a profile that never stored anything dials as soon as a helper's credential is found.
 * What must survive that convenience is a person's Disconnect, and the browser tab's
 * Allow click, which the first describe block above still pins with a consent that starts
 * false.
 */
describe("the desktop app links without a click, and a Disconnect holds (T1870b)", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
  }

  function desktop(storage = memoryStorage(), helper: BrokerCredential | null = { pid: 1, token: "token-a" }) {
    let found = helper;
    const dialled: string[] = [];
    const registry = createMcpTransportRegistry();
    const publish = (state: McpTransportStatus["state"]): void => {
      registry.publish({
        kind: "bridge",
        label: TRANSPORT_LABEL.bridge,
        state,
        detail: "",
        toolNames: [],
        lastInvocation: null,
        connect: null,
        disconnect: null,
      });
    };
    publish("disconnected");
    const link = createBridgeAutoLink({
      broker: { read: () => Promise.resolve(found) },
      consent: desktopBrokerConsent(storage),
      registry,
      dial: (token) => dialled.push(token),
    });
    return { link, dialled, publish, storage, setHelper: (next: BrokerCredential | null) => void (found = next) };
  }

  it("dials the first credential it finds with nothing stored and nothing clicked", async () => {
    const app = desktop();
    expect(app.link.snapshot().consented).toBe(true);
    await app.link.poll();
    expect(app.dialled).toEqual(["token-a"]);
    // No consent was written to get there: the profile is as empty as it started.
    expect([...app.storage.values.keys()]).toEqual([]);
  });

  it("dials a helper that appears after the app started", async () => {
    const app = desktop(memoryStorage(), null);
    await app.link.poll();
    expect(app.dialled).toEqual([]);
    app.setHelper({ pid: 4, token: "token-late" });
    await app.link.poll();
    expect(app.dialled).toEqual(["token-late"]);
  });

  it("a person's Disconnect holds across a helper restart and across an app restart", async () => {
    const app = desktop();
    await app.link.poll();
    app.publish("connected");
    app.link.revoke();
    app.publish("disconnected");

    // The helper restarts and publishes a new credential: found, shown, not dialled.
    app.setHelper({ pid: 2, token: "token-b" });
    await app.link.poll();
    expect(app.dialled).toEqual(["token-a"]);
    expect(app.link.snapshot()).toEqual({ helperFound: true, consented: false });

    // The app restarts on the same profile: a new link over the same storage.
    const restarted = desktop(app.storage, { pid: 2, token: "token-b" });
    await restarted.link.poll();
    expect(restarted.dialled).toEqual([]);
    expect(restarted.link.snapshot()).toEqual({ helperFound: true, consented: false });

    // Reconnecting is the person's Allow, and after it the app links by itself again.
    restarted.link.allow();
    await restarted.link.poll();
    expect(restarted.dialled).toEqual(["token-b"]);
    const again = desktop(app.storage, { pid: 3, token: "token-c" });
    await again.link.poll();
    expect(again.dialled).toEqual(["token-c"]);
  });

  it("respects a Disconnect for the life of the window when storage cannot be written", async () => {
    const broken = {
      getItem: (): string | null => null,
      setItem: (): void => {
        throw new Error("storage is full");
      },
      removeItem: (): void => undefined,
    };
    const consent = desktopBrokerConsent(broken);
    expect(consent.read()).toBe(true);
    consent.forget();
    expect(consent.read()).toBe(false);
    consent.write();
    expect(consent.read()).toBe(true);
  });
});

describe("the two brokers a page can have (T1851b)", () => {
  it("the dev server broker asks its own origin with the page header, and reads the credential", async () => {
    const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
    const broker = devServerBroker((input, init) => {
      asked.push({ url: String(input), init });
      return Promise.resolve(new Response(JSON.stringify({ helper: { pid: 9, token: "token-a" } })));
    });
    expect(await broker.read()).toEqual({ pid: 9, token: "token-a" });
    // Relative, so it can only ever be this page's own origin.
    expect(asked[0]?.url).toBe(BRIDGE_BROKER_PATH);
    expect((asked[0]?.init?.headers as Record<string, string>)[BRIDGE_BROKER_HEADER]).toBe("1");
  });

  it("the dev server broker reads a refusal, no helper and a malformed answer as no helper", async () => {
    const answers = [
      new Response(JSON.stringify({ refused: true }), { status: 403 }),
      new Response(JSON.stringify({ helper: null })),
      new Response(JSON.stringify({ helper: { pid: 9, token: "" } })),
      // A static host answers the route with its index page.
      new Response(JSON.stringify("<!doctype html>")),
    ];
    for (const answer of answers) {
      expect(await devServerBroker(() => Promise.resolve(answer)).read()).toBeNull();
    }
  });

  it("the desktop broker exists only where the preload exposed the question", async () => {
    expect(desktopBroker({})).toBeNull();
    expect(desktopBroker({ loomDesktop: {} })).toBeNull();
    const broker = desktopBroker({ loomDesktop: { bridgeCredential: () => Promise.resolve({ pid: 3, token: "token-d" }) } });
    expect(await broker?.read()).toEqual({ pid: 3, token: "token-d" });
    const none = desktopBroker({ loomDesktop: { bridgeCredential: () => Promise.resolve(null) } });
    expect(await none?.read()).toBeNull();
  });
});
