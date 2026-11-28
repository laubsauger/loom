import { describe, expect, it } from "vitest";

import {
  createBridgeAutoLink,
  desktopBroker,
  devServerBroker,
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
