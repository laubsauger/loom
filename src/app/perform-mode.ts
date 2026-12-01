import { useEffect, useSyncExternalStore } from "react";

import type { LoomBus } from "@domain/commands/bus.ts";
import { sharedForBus } from "@domain/commands/command-holder.ts";
import { z } from "zod";

/**
 * PERFORM — the editor stops drawing its own pictures (§T1919b, §V29, §V307).
 *
 * A network's frame pays for two things: the pictures it was built to make (the outputs,
 * the viewer) and the pictures the editor draws of it while it is being built (a tile a
 * node, the graph's background, the timing overlay). On the owner's fur network the second
 * was more than half of a 55 ms frame. While Perform is on the editor submits none of the
 * second kind: tiles hold the picture they have, the graph background and the overlay are
 * not drawn, and the viewer and every output go on presenting. The graph stays editable.
 *
 * It is TouchDesigner's Perform Mode with one difference stated: TD replaces the network
 * editor with the perform window, and here the editor stays on screen and stops costing,
 * because a browser tab has no second window by default (a Window Out's window is
 * `perform.toggle`, another thing: it OPENS a window, and with one open this is the switch
 * that makes the editor behind it free).
 *
 * ## Editor state, per session
 *
 * Not in the `.loom.json` (it is about this person's screen, as a pane layout is, not
 * about the project) and NOT remembered across reloads, unlike a layout: an editor that
 * opens with every tile already held shows a graph of stale pictures with nothing on the
 * screen having been asked for, which is the "why is nothing moving" §V437 exists to
 * prevent. Off at every start; one key turns it on.
 *
 * ## One path with the export's
 *
 * A take already suspends these same loops (`isExporting` in `use-node-previews`,
 * `use-graph-background`), so the editor's loops ask ONE question, `editorSuspension`,
 * and get back which of the two it is. A take stops a tile's tick outright (nobody pans a
 * graph mid-take); Perform holds its picture and still places it, because the graph is
 * being edited under it.
 */

declare module "@domain/types/commands.ts" {
  interface CommandMap {
    /**
     * Toggle, or force with `on`: a caller that cannot see the state (an agent measuring a
     * frame rate) must not have "turn Perform on" mean "turn it off".
     */
    "perform.mode": { input: { on?: boolean }; output: { on: boolean } };
  }
}

export interface PerformMode {
  on(): boolean;
  set(on: boolean): void;
  subscribe(listener: () => void): () => void;
}

/** The one Perform switch of the app `bus` belongs to. */
export function performModeFor(bus: LoomBus): PerformMode {
  return sharedForBus<PerformMode>(bus, "perform.mode", () => {
    let on = false;
    const listeners = new Set<() => void>();
    return {
      on: () => on,
      set(next) {
        if (next === on) return;
        on = next;
        for (const listener of [...listeners]) listener();
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  });
}

/** Registers `perform.mode` on `bus`, once, unconditionally (§B48: no GPU is no reason for a dead key). */
export function registerPerformModeCommand(bus: LoomBus): PerformMode {
  const mode = performModeFor(bus);
  if (bus.hasCommand("perform.mode")) return mode;
  bus.registerCommand({
    name: "perform.mode",
    inSession: "app",
    inputSchema: z.object({ on: z.boolean().optional() }).strict(),
    description:
      "Perform: stop the editor's own drawing (node preview tiles hold their picture, the graph background and the timing overlay are not drawn) while the viewer and every output keep presenting. Toggles, or sets with `on`.",
    handler: (input, context) => {
      const revision = context.store.getRevision();
      const want = input.on ?? !mode.on();
      if (context.dryRun) return { status: "validated", revision, output: { on: want } };
      mode.set(want);
      return { status: "applied", revision, output: { on: mode.on() } };
    },
    rejectionOutput: () => ({ on: mode.on() }),
  });
  return mode;
}

/** Registers the command and reads the switch: for the surfaces that show it. */
export function usePerformMode(bus: LoomBus): boolean {
  const mode = performModeFor(bus);
  useEffect(() => {
    registerPerformModeCommand(bus);
  }, [bus]);
  return useSyncExternalStore(mode.subscribe, mode.on, mode.on);
}

/**
 * Why the editor's own loops are not drawing, or null when they are. `exporting` is the
 * take's own answer (`renderRangeHolderFor(bus).current?.busy()`), asked first: a take
 * owns the GPU's cadence whatever else is on.
 */
export type EditorSuspension = "export" | "perform" | null;

export function editorSuspension(bus: LoomBus, exporting: boolean): EditorSuspension {
  return exporting ? "export" : performModeFor(bus).on() ? "perform" : null;
}
