import { useEffect } from "react";
import type { AppRuntime } from "./app-runtime.ts";
import { TIMING_WINDOW_MS, createTimingLine, readLoomTiming, timingHostOf } from "./loom-timing.ts";

/**
 * T2032b — THE DESKTOP APP'S TIMING LINE, the page's half (`src/desktop/timing-line.cjs` is
 * main's). A show box is started by a manager process that keeps the app's stdout; when the
 * picture stutters, that log is where somebody looks afterwards. So while the launcher asked
 * for it (`--timing`, or any unattended start), the page hands main one line of timing every
 * five seconds and main prints it as `LOOM_TIMING {…}`.
 *
 * The page asks ONCE whether to; off, no timer is ever set. In a browser tab there is no
 * `loomDesktop.timing`, and this hook does nothing.
 */

export interface DesktopTimingHost {
  /** Whether the launcher asked for the line. */
  enabled(): Promise<boolean>;
  /** One line's JSON; main prefixes and prints it. */
  line(text: string): Promise<void>;
}

/** The desktop app's timing line, through the preload. Null in a browser tab. */
export function desktopTimingHost(host: unknown): DesktopTimingHost | null {
  const timing = (host as { loomDesktop?: { timing?: Partial<DesktopTimingHost> } } | undefined)?.loomDesktop?.timing;
  if (typeof timing?.enabled !== "function" || typeof timing.line !== "function") return null;
  return timing as DesktopTimingHost;
}

/**
 * Starts the line on `host` when it asks for it: `read` is called every `everyMs` and its
 * answer sent. Returns what stops it. A line main refuses is said once on the console, then
 * the lines go on: one bad line must not end the log of a show.
 */
export function startDesktopTiming(
  host: DesktopTimingHost,
  read: () => string,
  everyMs = TIMING_WINDOW_MS,
  timers: { setInterval(run: () => void, ms: number): unknown; clearInterval(handle: unknown): void } = {
    setInterval: (run, ms) => setInterval(run, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  },
): () => void {
  let stopped = false;
  let timer: unknown;
  let warned = false;
  const warn = (error: unknown): void => {
    if (warned) return;
    warned = true;
    console.warn("The desktop app did not take a timing line:", error);
  };
  void host.enabled().then((on) => {
    if (!on || stopped) return;
    timer = timers.setInterval(() => {
      void host.line(read()).catch(warn);
    }, everyMs);
  }, warn);
  return () => {
    stopped = true;
    if (timer !== undefined) timers.clearInterval(timer);
  };
}

export function useDesktopTiming(runtime: AppRuntime): void {
  useEffect(() => {
    const host = desktopTimingHost(globalThis);
    if (host === null) return;
    const line = createTimingLine();
    return startDesktopTiming(host, () => line(readLoomTiming(timingHostOf(runtime)), Date.now()));
  }, [runtime]);
}
