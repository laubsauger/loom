import { useCallback, useEffect, useRef } from "react";
import type { LoomBus } from "@domain/commands/bus.ts";
import { nodeByName } from "@domain/graph/names.ts";
import { isPresetsNode } from "@domain/presets/bank-view.ts";
import type { InvocationContext } from "@domain/types/commands.ts";
import type { RuntimeDiagnostic } from "@domain/types/diagnostics.ts";
import type { AppRuntime } from "./app-runtime.ts";

/**
 * T2026b — AN UNATTENDED START, the page's half (`src/desktop/unattended-start.cjs` is the
 * launcher's and main's).
 *
 * A manager process starts the desktop app on a show machine with a project, preset
 * recalls, play and a display. The launcher grants the one file; main hands this page its
 * text once; this hook does what a person did by hand after every restart, through the
 * commands a person's clicks run: `project.open`, `preset.recall`, `transport.play`,
 * `perform.mode` and `view.toggleFullscreen`. It is TouchDesigner's `-perform` start: a
 * start option, read once. Nothing here listens afterwards.
 *
 * Every step that does not happen ends the start with a sentence and the app with a
 * non-zero exit (`failed`): a box that came up showing the wrong thing is worse than one
 * that did not come up, because the manager reads the first as healthy.
 *
 * In a browser tab there is no `loomDesktop.start`, and this hook does nothing.
 */

export interface DesktopStartRecall {
  readonly bank: string;
  readonly preset: string;
}

export interface DesktopStartRequest {
  readonly fileName: string;
  readonly text: string;
  readonly recalls: readonly DesktopStartRecall[];
  readonly play: boolean;
  /** Fill the screen with the viewer. Main has already put the window on the display. */
  readonly present: boolean;
  /** The launcher said unsaved work in the app may be replaced (`--discard-unsaved`). */
  readonly discardUnsaved: boolean;
  /** How long one frame may take to arrive. Main's own deadline is derived from it. */
  readonly frameTimeoutMs: number;
}

export interface DesktopStartHost {
  /** The start, once. Null when the launcher was given none, and on every later call. */
  take(): Promise<DesktopStartRequest | null>;
  /** The first frame of the started project is out. */
  showing(): Promise<void>;
  /** The start cannot be carried out. Main prints the sentence and exits non-zero. */
  failed(message: string): Promise<void>;
}

/** The desktop app's start, through the preload. Null in a browser tab. */
export function desktopStartHost(host: unknown): DesktopStartHost | null {
  const start = (host as { loomDesktop?: { start?: Partial<DesktopStartHost> } } | undefined)?.loomDesktop?.start;
  if (typeof start?.take !== "function" || typeof start.showing !== "function" || typeof start.failed !== "function") return null;
  return start as DesktopStartHost;
}

const said = (diagnostics: readonly RuntimeDiagnostic[] | undefined, fallback: string): string => {
  const errors = (diagnostics ?? []).filter((each) => each.severity === "error");
  const messages = (errors.length > 0 ? errors : (diagnostics ?? [])).map((each) => each.message);
  return messages.length > 0 ? messages.join(" ") : fallback;
};

/**
 * Recalls each `bank=preset` in order, as a cut: a start shows the state it names, not a
 * fade from what the file was saved with. Returns the sentence of the first one that
 * cannot be recalled, or null. A bank is a node's name in the root graph.
 */
export async function recallStartPresets(
  bus: LoomBus,
  invocation: InvocationContext,
  recalls: readonly DesktopStartRecall[],
): Promise<string | null> {
  for (const { bank, preset } of recalls) {
    const graph = bus.store.getGraph();
    const nodeId = nodeByName(graph, bank);
    if (nodeId === undefined) {
      const banks = Object.values(graph.nodes).filter(isPresetsNode).map((node) => node.label ?? node.id);
      return `The bank "${bank}" does not exist in this project. Its banks: ${banks.length > 0 ? banks.join(", ") : "none"}.`;
    }
    const result = await bus.execute("preset.recall", { nodeId, name: preset, morph: { seconds: 0, curve: "linear" } }, invocation);
    if (result.status !== "applied") return said(result.diagnostics, `The preset "${preset}" of "${bank}" was not recalled.`);
  }
  return null;
}

export interface DesktopStartOptions {
  readonly runtime: AppRuntime;
  /** The boot ladder has decided (autosave and session lookups answered): this open lands after it. */
  readonly bootSettled: boolean;
  /**
   * The recalls are in the document. What the launcher recalled is not a person's unsaved
   * work, so the app takes this as the written state: stopping the box must not ask
   * whether to save (measured: the question held a manager's SIGTERM until its kill).
   */
  readonly onRecalled?: () => void;
  /**
   * The open project when it holds work no file has (a restored session does), by the
   * name the top bar shows; null when it is clean. `project.open` with text in hand does
   * not ask before replacing it, and nobody is there to answer, so the start refuses
   * instead unless the launcher said to discard.
   */
  readonly unsaved: () => string | null;
  readonly host?: DesktopStartHost | null;
}

/** The sentence a start ends with when the app holds unsaved work, or null to go on. */
export function unsavedStartRefusal(unsaved: string | null, request: Pick<DesktopStartRequest, "fileName" | "discardUnsaved">): string | null {
  if (unsaved === null || request.discardUnsaved) return null;
  return `"${unsaved}" is open with unsaved changes, and opening ${request.fileName} would replace them. Save or discard them in the app, or start with --discard-unsaved.`;
}

/** Returns the frame observer: call it for every frame the loop renders. */
export function useDesktopStart({ runtime, bootSettled, onRecalled, unsaved, host }: DesktopStartOptions): () => void {
  const onRecalledRef = useRef(onRecalled);
  onRecalledRef.current = onRecalled;
  const unsavedRef = useRef(unsaved);
  unsavedRef.current = unsaved;
  const hostRef = useRef<DesktopStartHost | null | undefined>(host);
  if (hostRef.current === undefined) hostRef.current = typeof window === "undefined" ? null : desktopStartHost(window);
  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const stage = useRef<"idle" | "opening" | "opened" | "applying" | "done">(hostRef.current === null ? "done" : "idle");
  const request = useRef<DesktopStartRequest | null>(null);
  const openedFrom = useRef<string | null>(null);
  const frameWaiters = useRef<Array<() => void>>([]);

  const observe = useCallback(() => {
    if (frameWaiters.current.length === 0) return;
    for (const waiter of frameWaiters.current.splice(0)) waiter();
  }, []);

  const advance = useCallback(() => {
    const start = hostRef.current;
    const asked = request.current;
    const current = runtimeRef.current;
    // The open replaces the runtime; the rest runs on the one the file became.
    if (start === null || start === undefined || asked === null || stage.current !== "opened" || current.documentIdentity === openedFrom.current) return;
    stage.current = "applying";
    const frameTimeoutMs = asked.frameTimeoutMs;
    const nextFrame = (): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${asked.fileName} rendered no frame within ${Math.round(frameTimeoutMs / 1000)} seconds.`)),
          frameTimeoutMs,
        );
        frameWaiters.current.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    const { bus, invocation } = current;
    void (async () => {
      const refused = await recallStartPresets(bus, invocation, asked.recalls);
      if (refused !== null) throw new Error(refused);
      onRecalledRef.current?.();
      // A frame says the loop and the viewer exist: the transport and the full screen need both.
      await nextFrame();
      if (asked.play) {
        const played = await bus.execute("transport.play", {}, invocation);
        if (played.status !== "applied") throw new Error(said(played.diagnostics, "Playback did not start."));
      }
      if (asked.present) {
        const filled = await bus.execute("view.toggleFullscreen", { fullscreen: true, target: "viewer" }, invocation);
        if (filled.status !== "applied") throw new Error(said(filled.diagnostics, "The viewer did not go full screen."));
        // The editor behind the picture stops drawing its own tiles, as in TouchDesigner's perform mode.
        await bus.execute("perform.mode", { on: true }, invocation);
      }
      await nextFrame();
      await start.showing();
    })()
      .catch((error: unknown) => start.failed(error instanceof Error ? error.message : String(error)))
      .finally(() => {
        stage.current = "done";
      });
  }, []);

  useEffect(() => {
    const start = hostRef.current;
    if (start === null || start === undefined || !bootSettled || stage.current !== "idle") return;
    stage.current = "opening";
    void (async () => {
      const asked = await start.take();
      if (asked === null) {
        stage.current = "done";
        return;
      }
      const current = runtimeRef.current;
      const refused = unsavedStartRefusal(unsavedRef.current(), asked);
      if (refused !== null) {
        stage.current = "done";
        await start.failed(refused);
        return;
      }
      request.current = asked;
      openedFrom.current = current.documentIdentity;
      const opened = await current.bus.execute("project.open", { text: asked.text, fileName: asked.fileName }, current.invocation);
      if (opened.status !== "applied" || opened.output?.opened !== true) {
        stage.current = "done";
        await start.failed(said(opened.diagnostics, `${asked.fileName} could not be opened.`));
        return;
      }
      stage.current = "opened";
      advance();
    })().catch((error: unknown) => {
      stage.current = "done";
      void start.failed(error instanceof Error ? error.message : String(error));
    });
  }, [advance, bootSettled]);

  // The runtime the open adopted has rendered: carry on from there.
  useEffect(() => {
    advance();
  }, [advance, runtime]);

  return observe;
}
