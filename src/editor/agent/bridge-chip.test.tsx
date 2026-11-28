// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installDomStubs } from "@ui/testing/install-dom-stubs.ts";

import { TRANSPORT_LABEL, type McpTransportStatus } from "../../mcp/connections.ts";
import { BridgeChip } from "./bridge-chip.tsx";

/**
 * The top bar's agent link chip (T1851b, §V338, §V19).
 *
 * What is pinned: the link's state is on screen as TEXT in every state, the one action a
 * state calls for is one click from the bar, and the popover holds the pairing form that
 * sends what was typed to the bridge row's own `connect`.
 */

beforeAll(installDomStubs);
afterEach(cleanup);

function row(overrides: Partial<McpTransportStatus> = {}): McpTransportStatus {
  return {
    kind: "bridge",
    label: TRANSPORT_LABEL.bridge,
    state: "disconnected",
    detail: "Not attached.",
    toolNames: [],
    lastInvocation: null,
    connect: () => undefined,
    disconnect: null,
    ...overrides,
  };
}

const chipText = (): string => screen.getByRole("button", { name: /^Agent link:/ }).textContent ?? "";

describe("the chip says what the link is (T1851b)", () => {
  it("names each state in words, and offers an action only where one applies", () => {
    const cases: Array<[McpTransportStatus, (() => void) | null, string, string | null]> = [
      [row(), null, "No agent", null],
      [row({ state: "connecting" }), null, "Attaching…", null],
      [row({ state: "connected", connect: null, disconnect: () => undefined }), null, "Agent attached", null],
      [row({ state: "error", detail: "The bridge refused." }), null, "Agent link failed", null],
      [row(), () => undefined, "Agent helper found", "Allow"],
      [row({ state: "error", takeOver: () => undefined }), null, "Agent in another window", "Take over"],
      // Attached wins over a helper that is also found: there is nothing left to allow.
      [row({ state: "connected", connect: null }), () => undefined, "Agent attached", null],
      // A held slot wins over Allow: taking it from another window is the click that matters.
      [row({ state: "disconnected", takeOver: () => undefined }), () => undefined, "Agent in another window", "Take over"],
    ];
    for (const [bridge, onAllow, label, action] of cases) {
      render(<BridgeChip bridge={bridge} onAllow={onAllow} />);
      expect(chipText()).toBe(label);
      const chip = within(screen.getByTestId("bridge-chip"));
      expect(chip.queryAllByRole("button").map((button) => button.textContent)).toEqual(
        action === null ? [label] : [label, action],
      );
      cleanup();
    }
  });

  it("Allow is one click on the bar, with no popover in the way", async () => {
    const onAllow = vi.fn();
    render(<BridgeChip bridge={row()} onAllow={onAllow} />);
    await userEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onAllow).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Take over is one click on the bar, and calls the bridge row's own take-over", async () => {
    const takeOver = vi.fn();
    const onAllow = vi.fn();
    render(<BridgeChip bridge={row({ state: "error", takeOver })} onAllow={onAllow} />);
    await userEvent.click(screen.getByRole("button", { name: "Take over" }));
    expect(takeOver).toHaveBeenCalledTimes(1);
    expect(onAllow).not.toHaveBeenCalled();
  });
});

describe("the chip's popover (T1851b)", () => {
  it("opens on one click and sends a typed pairing code to the bridge's connect", async () => {
    const connect = vi.fn();
    render(<BridgeChip bridge={row({ connect, detail: "Not attached — run the helper." })} onAllow={null} />);
    expect(screen.queryByLabelText("Pairing code")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /^Agent link:/ }));
    // The reason for the state is in the popover, in the row's own words (§V288).
    expect(screen.getByTestId("bridge-chip-detail").textContent).toBe("Not attached — run the helper.");
    await userEvent.type(screen.getByLabelText("Pairing code"), "abc-def");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(connect).toHaveBeenCalledWith("abc-def");
  });

  it("offers Disconnect, and no pairing form, while attached", async () => {
    const disconnect = vi.fn();
    render(<BridgeChip bridge={row({ state: "connected", connect: null, disconnect, detail: "Attached." })} onAllow={null} />);
    await userEvent.click(screen.getByRole("button", { name: /^Agent link:/ }));
    expect(screen.queryByLabelText("Pairing code")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
