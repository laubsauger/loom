// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { alice, contextFor, createHarness } from "@domain/commands/test-support.ts";
import { DEFAULT_BINDINGS } from "@editor/keymap/defaults.ts";
import { TooltipProvider } from "@ui/primitives/tooltip.tsx";
import { createMemoryStorage, installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { installFlowStubs } from "@editor/graph-canvas/testing.tsx";
import { App } from "./app.tsx";
import { createAppRuntime } from "./app-runtime.ts";
import { editorSuspension, performModeFor, registerPerformModeCommand } from "./perform-mode.ts";
import { TopBar } from "./top-bar.tsx";

beforeAll(() => {
  installDomStubs();
  installFlowStubs();
});
afterEach(cleanup);

/**
 * T1919b — Perform is one switch with four doors (the top bar's button, a key, a menu row,
 * the agent's tool), and what it decides is whether the editor's own loops draw.
 */
describe("perform.mode", () => {
  it("toggles, and sets by name: an agent that cannot see the state turns it ON, not over", async () => {
    const { bus } = createHarness();
    const mode = registerPerformModeCommand(bus);
    expect(mode.on()).toBe(false);

    expect((await bus.execute("perform.mode", {}, contextFor(alice))).output).toEqual({ on: true });
    expect(mode.on()).toBe(true);
    /* Asked for ON while on: it stays on. A toggle would have turned it off. */
    expect((await bus.execute("perform.mode", { on: true }, contextFor(alice))).output).toEqual({ on: true });
    expect(mode.on()).toBe(true);
    expect((await bus.execute("perform.mode", { on: false }, contextFor(alice))).output).toEqual({ on: false });
    expect(mode.on()).toBe(false);
  });

  it("a dry run reports what it would do and changes nothing", async () => {
    const { bus } = createHarness();
    const mode = registerPerformModeCommand(bus);
    const result = await bus.execute("perform.mode", {}, { ...contextFor(alice), dryRun: true });
    expect(result.output).toEqual({ on: true });
    expect(mode.on()).toBe(false);
  });

  it("is editor state: it moves no revision and writes nothing into the document", async () => {
    const { bus, store } = createHarness();
    registerPerformModeCommand(bus);
    const before = store.view.getRevision();
    const graph = JSON.stringify(store.view.getGraph());
    await bus.execute("perform.mode", { on: true }, contextFor(alice));
    expect(store.view.getRevision()).toBe(before);
    expect(JSON.stringify(store.view.getGraph())).toBe(graph);
  });

  it("tells its readers when it changes, and only then", async () => {
    const { bus } = createHarness();
    const mode = registerPerformModeCommand(bus);
    let told = 0;
    const stop = mode.subscribe(() => (told += 1));
    await bus.execute("perform.mode", { on: true }, contextFor(alice));
    await bus.execute("perform.mode", { on: true }, contextFor(alice));
    expect(told).toBe(1);
    stop();
    await bus.execute("perform.mode", { on: false }, contextFor(alice));
    expect(told).toBe(1);
  });

  it("a take outranks it: the editor's loops are told which of the two holds them", () => {
    const { bus } = createHarness();
    const mode = performModeFor(bus);
    expect(editorSuspension(bus, false)).toBeNull();
    mode.set(true);
    expect(editorSuspension(bus, false)).toBe("perform");
    expect(editorSuspension(bus, true)).toBe("export");
    mode.set(false);
    expect(editorSuspension(bus, true)).toBe("export");
  });

  it("has a key in the default keymap, on a chord of its own", () => {
    const binding = DEFAULT_BINDINGS.find((entry) => entry.command === "perform.mode");
    expect(binding?.keys).toBe("mod+alt+o");
    expect(binding?.context).toBe("global");
    expect(DEFAULT_BINDINGS.filter((entry) => entry.keys === "mod+alt+o" && entry.context === "global")).toHaveLength(1);
  });
});

describe("the top bar's Perform button", () => {
  const bar = (performing: boolean, onTogglePerform?: () => void) =>
    render(
      <TooltipProvider>
        <TopBar onPlayPause={() => {}} performing={performing} onTogglePerform={onTogglePerform} />
      </TooltipProvider>,
    );

  it("sits in the transport group, shows the state, and asks for the toggle", () => {
    let asked = 0;
    const view = bar(false, () => (asked += 1));
    // Named as the menu row and the keymap name the command, and not "Perform": that is the
    // Layout menu's preset, a different control (B326).
    const button = within(screen.getByRole("group", { name: "Transport" })).getByRole("button", { name: "Perform (hold previews)" });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(button);
    expect(asked).toBe(1);
    view.unmount();
    bar(true, () => {});
    expect(screen.getByRole("button", { name: "Perform (hold previews)" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("is disabled, not absent, with nothing to ask", () => {
    bar(false);
    expect((screen.getByRole("button", { name: "Perform (hold previews)" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

/**
 * THE PRODUCT'S OWN WIRING (§V220): the button in the mounted app, the command on the
 * app's bus and the surfaces that show the state are one switch. Found the hard way: the
 * command answered `applied, on: true` in the running app and the button did not move.
 */
describe("Perform in the mounted app", () => {
  it("the button turns it on for every reader, and the command turns the button off", async () => {
    const runtime = createAppRuntime({ identityStorage: null, actor: { kind: "human", id: "tester", label: "Tester" } });
    await act(async () => {
      render(<App runtime={runtime} storage={createMemoryStorage()} gpuProbe={() => Promise.resolve({ kind: "unavailable", reason: "test" })} />);
    });
    const button = screen.getByTestId("perform-mode");
    const surface = screen.getByTestId("node-preview-surface");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(surface.getAttribute("data-held")).toBeNull();

    await act(async () => {
      fireEvent.click(button);
    });
    expect(performModeFor(runtime.bus).on()).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(surface.getAttribute("data-held")).toBe("true");

    await act(async () => {
      await runtime.bus.execute("perform.mode", { on: false }, runtime.invocation);
    });
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(surface.getAttribute("data-held")).toBeNull();
    runtime.dispose();
  });
});
