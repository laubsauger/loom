import { execFile, fork } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { HELPER_NO_AUTO_RELOAD_FLAG } from "@devices/helper.ts";
import { bridgeFailureResult } from "./bridge-protocol.ts";
import type { EngineEvents, HelperEngine } from "./helper-front.ts";
import type { EngineSnapshot } from "./headless-server.ts";
import type { McpToolListing, McpToolSource } from "./server.ts";

/**
 * THE HELPER'S ENGINE, HELD WHERE IT CAN BE REPLACED (T1904b).
 *
 * The owner: *"if I have to constantly be here and restart manually the MCP server, that's
 * gonna be hella annoying … it can't be on every code change."* The helper was one node
 * process that imported the whole engine at start, so a merged port, node or fix was
 * invisible to an agent until a person reconnected the MCP server, and an agent may not
 * stop that process itself.
 *
 * This is the front's side of the fix. The engine (catalogue, bus, headless document, GPU)
 * runs in a CHILD PROCESS, `engine-child.ts`, and this module starts it, forwards tool
 * calls to it, and starts ANOTHER from the source on disk when that source has changed:
 *
 *  - before a call or a `tools/list`, when the source is not what the engine was loaded
 *    from (`readSourceState`) and has been quiet for `quietMs`, so a file half-written by an
 *    editor is not loaded;
 *  - on demand, through `reload_helper`.
 *
 * The open document goes across as the outgoing engine's `snapshot()` and the incoming
 * one's `restore`. The new engine is booted BEFORE the old one is let go, so a build that
 * does not boot, or cannot open that document, leaves the old one serving and its error is
 * named on every result until the source changes again.
 *
 * A process and not a worker thread: the GPU is a native Dawn addon whose device and
 * memory are only certainly released by the operating system, a process is the one
 * boundary that gives a fresh module cache with the loader the helper itself starts under,
 * and a Dawn crash now ends an engine and not the MCP connection.
 */

/** What the front sends the engine process. */
export type HostToEngine =
  | {
      readonly type: "boot";
      readonly grants: EngineGrants;
      readonly restore: EngineSnapshot | null;
    }
  | { readonly type: "call"; readonly id: number; readonly name: string; readonly input: unknown }
  | { readonly type: "snapshot"; readonly id: number };

/** What the engine process sends back. */
export type EngineToHost =
  | {
      readonly type: "ready";
      readonly tools: readonly McpToolListing[];
      /** Input schemas by tool name, as JSON Schema: the front holds no zod. */
      readonly schemas: Readonly<Record<string, Record<string, unknown> | null>>;
      readonly authoringNotes: string;
      readonly revision: number;
    }
  | { readonly type: "bootFailed"; readonly error: string }
  | { readonly type: "result"; readonly id: number; readonly result: unknown }
  | { readonly type: "failed"; readonly id: number; readonly message: string }
  | { readonly type: "snapshotResult"; readonly id: number; readonly snapshot: EngineSnapshot }
  | { readonly type: "tools"; readonly tools: readonly McpToolListing[] }
  | { readonly type: "revision"; readonly revision: number }
  | { readonly type: "diagnostics"; readonly diagnostics: ReadonlyArray<Record<string, unknown>> };

export interface EngineGrants {
  readonly grantExport: boolean;
  readonly grantPreview: boolean;
  readonly grantLiveSources: boolean;
}

/** One engine process, as this module holds it. A test hands in a scripted one. */
export interface EngineLink {
  send(message: HostToEngine): void;
  onMessage(listener: (message: EngineToHost) => void): void;
  /** The process ended; `why` is its exit code or signal and the end of what it wrote. */
  onExit(listener: (why: string) => void): void;
  kill(): void;
}

/**
 * Starts `engine-child.ts` under the loader this process runs under. The loader is named,
 * not inherited from `execArgv`: under a test runner that is the runner's.
 */
export function forkEngineProcess(): EngineLink {
  const child = fork(fileURLToPath(new URL("./engine-child.ts", import.meta.url)), [], {
    execArgv: ["--import", new URL("../tooling/alias-hooks.ts", import.meta.url).href],
    // Never this process's stdout: that is the JSON-RPC channel.
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let wrote = "";
  const keep = (chunk: Buffer): void => {
    const text = chunk.toString("utf8");
    wrote = (wrote + text).slice(-4_000);
    process.stderr.write(text);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  // A write to a child that has just ended is reported by `exit`, not thrown here.
  child.on("error", () => undefined);
  return {
    send: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (listener) => {
      child.on("message", (message) => {
        listener(message as EngineToHost);
      });
    },
    onExit: (listener) => {
      child.on("exit", (code, signal) => {
        const how = signal === null ? `exit code ${code ?? "unknown"}` : `signal ${signal}`;
        const said = wrote.trim();
        listener(said === "" ? how : `${how}: ${said}`);
      });
    },
    kill: () => {
      child.kill("SIGKILL");
    },
  };
}

/** What the source on disk is, as far as a reload cares. */
export interface SourceState {
  /** Equal keys mean the same files with the same modification times. */
  readonly key: string;
  readonly newestMs: number;
  /** The file modified last, relative to `base`. */
  readonly newestPath: string | null;
  /** Front files (see `isFrontFile`) modified after `frontSince`, relative to `base`. */
  readonly frontChanged: readonly string[];
}

/**
 * The files of the FRONT process: a change to one of these is not picked up by replacing
 * the engine, and the reload result says so. Declared by folder, which over-counts (some
 * device modules are engine-side too) and so errs toward saying "reconnect".
 */
function isFrontFile(path: string): boolean {
  if (path === "src/mcp/headless-server.ts" || path === "src/mcp/engine-child.ts") return false;
  return path.startsWith("src/mcp/") || path.startsWith("src/devices/") || path === "src/tooling/alias-hooks.ts";
}

/**
 * Reads every source file's modification time under `roots` (a directory is walked, a file
 * is read alone). Test files are left out: they are not loaded, and a test being written
 * must not replace an engine. The key carries the file NAMES as well as the newest time, so
 * a file removed or moved is a change too.
 */
export function readSourceState(roots: readonly string[], base: string, frontSince: number): SourceState {
  let newestMs = 0;
  let newestPath: string | null = null;
  let count = 0;
  // FNV-1a over the relative paths, in directory order (which `readdirSync` sorts).
  let names = 0x811c9dc5;
  const frontChanged: string[] = [];
  const file = (path: string, modified: number): void => {
    const name = relative(base, path).split(sep).join("/");
    count += 1;
    for (let index = 0; index < name.length; index += 1) {
      names = Math.imul(names ^ name.charCodeAt(index), 0x01000193);
    }
    if (modified > newestMs) {
      newestMs = modified;
      newestPath = name;
    }
    if (modified > frontSince && isFrontFile(name)) frontChanged.push(name);
  };
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return; // removed while it was being read; the next read sees the result
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (/\.test\.tsx?$/.test(entry.name)) continue;
      try {
        file(path, statSync(path).mtimeMs);
      } catch {
        // as above
      }
    }
  };
  for (const root of roots) {
    try {
      const found = statSync(root);
      if (found.isDirectory()) walk(root);
      else file(root, found.mtimeMs);
    } catch {
      // A root that does not exist holds no source.
    }
  }
  return { key: `${newestMs}:${count}:${names >>> 0}`, newestMs, newestPath, frontChanged };
}

/** The transport's own tool for a reload on demand. Not in the catalogue, like `bridge_status`. */
export const RELOAD_HELPER_TOOL = "reload_helper";

/** What one reload did, as a tool result's `data` and as the `helper` field of the result that waited for it. */
export interface ReloadReport {
  /** False when the new engine did not boot: the one that was serving still is. */
  readonly reloaded: boolean;
  readonly reason: "started" | "sourceChanged" | "requested" | "engineEnded";
  /** The checkout's commit the engine was loaded at before, and is loaded at now. */
  readonly from: string | null;
  readonly to: string | null;
  /** The source file modified last when this engine was loaded. */
  readonly newestSource: string | null;
  readonly ms: number;
  /** Whether the document that was open is open in the new engine, and at which revision. */
  readonly document: { readonly kept: boolean; readonly revision: number | null };
  readonly toolsAdded: readonly string[];
  readonly toolsRemoved: readonly string[];
  /** Tools whose description or input schema changed under the same name. */
  readonly toolsChanged: readonly string[];
  /** What a person still has to do, or null. */
  readonly reconnect: string | null;
  /** The boot error, when `reloaded` is false. */
  readonly error: string | null;
}

export interface EngineHostOptions {
  readonly grants: EngineGrants;
  /** Replace a stale engine before a call. Off with the helper's no-auto-reload flag. */
  readonly autoReload: boolean;
  /** Directories and files the engine is loaded from. */
  readonly roots: readonly string[];
  /** What paths in a report are relative to: the checkout. */
  readonly base: string;
  /** How long the source must have been unchanged before it is loaded. */
  readonly quietMs?: number;
  /** How long a call waits for the source to go quiet before it is served by the engine that is there. */
  readonly quietWaitMs?: number;
  readonly bootTimeoutMs?: number;
  readonly launch?: () => EngineLink;
  /** The checkout's commit now, or null. Asked at each load. */
  readonly commit?: () => Promise<string | null>;
  readonly now?: () => number;
}

export interface EngineHost extends HelperEngine {
  /** `reload_helper`: replaces the engine now, whatever the source says. */
  readonly ownTools: McpToolSource;
}

/** `git rev-parse --short HEAD` in `directory`, or null where there is no git to ask. */
export function checkoutCommit(directory: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--short", "HEAD"], { cwd: directory, timeout: 2_000 }, (error, stdout) => {
      const said = error === null ? stdout.trim() : "";
      resolve(said === "" ? null : said);
    });
  });
}

interface Serving {
  readonly link: EngineLink;
  tools: readonly McpToolListing[];
  readonly schemas: Readonly<Record<string, Record<string, unknown> | null>>;
  readonly authoringNotes: string;
  /** `SourceState.key` read before this engine was started. */
  readonly loadedKey: string;
  readonly commit: string | null;
  /** The open document's revision, as the engine last said it. */
  revision: number;
  readonly waiting: Map<number, (message: EngineAnswer) => void>;
}

/** What a question to the engine comes back as: its message, or that its process ended first. */
type EngineAnswer = EngineToHost | { readonly type: "ended"; readonly why: string };

export function createEngineHost(options: EngineHostOptions, events: EngineEvents): EngineHost {
  const launch = options.launch ?? forkEngineProcess;
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? 300;
  const quietWaitMs = options.quietWaitMs ?? 5_000;
  const bootTimeoutMs = options.bootTimeoutMs ?? 120_000;
  const readCommit = options.commit ?? (() => checkoutCommit(options.base));
  const startedAt = now();
  const source = (): SourceState => readSourceState(options.roots, options.base, startedAt);

  let serving: Serving | null = null;
  /** The last boot that failed, and the source it failed on: not tried again until that moves. */
  let failed: { readonly error: string; readonly key: string } | null = null;
  /** Set when the serving engine's process ended by itself; the next call starts another. */
  let ended: string | null = null;
  let busy: Promise<ReloadReport> | null = null;
  /** The engine being started, so that a helper that shuts down meanwhile does not leave it. */
  let booting: EngineLink | null = null;
  /** A reload nobody has been told about yet: it rides the next tool result. */
  let unreported: ReloadReport | null = null;
  const calls = new Set<Promise<unknown>>();
  let nextId = 1;
  let disposed = false;

  const ask = (target: Serving, message: HostToEngine & { readonly id: number }): Promise<EngineAnswer> =>
    new Promise((resolve) => {
      target.waiting.set(message.id, resolve);
      target.link.send(message);
    });

  /** Starts one engine and waits until it says it is ready, has failed, or has ended. */
  const boot = (link: EngineLink, restore: EngineSnapshot | null, loadedKey: string, commit: string | null): Promise<Serving | string> =>
    new Promise((resolve) => {
      const waiting = new Map<number, (message: EngineAnswer) => void>();
      let booted: Serving | null = null;
      let settled = false;
      const settle = (outcome: Serving | string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        settle(`the engine process did not report ready within ${Math.round(bootTimeoutMs / 1000)}s`);
      }, bootTimeoutMs);
      link.onMessage((message) => {
        switch (message.type) {
          case "ready":
            booted = { link, tools: message.tools, schemas: message.schemas, authoringNotes: message.authoringNotes, loadedKey, commit, revision: message.revision, waiting };
            settle(booted);
            return;
          case "bootFailed":
            settle(message.error);
            return;
          case "result":
          case "failed":
          case "snapshotResult": {
            const answer = waiting.get(message.id);
            waiting.delete(message.id);
            answer?.(message);
            return;
          }
          case "tools":
            if (booted === null || serving !== booted) return;
            booted.tools = message.tools;
            events.toolsChanged();
            return;
          case "revision":
            // A booting engine opening the restored document is not news: the revision is the old one's.
            if (booted === null) return;
            booted.revision = message.revision;
            if (serving === booted) events.revision(message.revision);
            return;
          case "diagnostics":
            events.diagnostics(message.diagnostics);
            return;
        }
      });
      link.onExit((why) => {
        settle(`the engine process ended before it was ready (${why})`);
        if (booted === null || serving !== booted || disposed) return;
        // The engine that was serving is gone, and its document with it.
        serving = null;
        ended = why;
        for (const answer of waiting.values()) answer({ type: "ended", why });
        waiting.clear();
        events.toolsChanged();
      });
      link.send({ type: "boot", grants: options.grants, restore });
    });

  const names = (tools: readonly McpToolListing[]): string[] => tools.map((tool) => tool.name);

  const replace = (reason: ReloadReport["reason"]): Promise<ReloadReport> => {
    if (busy !== null) return busy;
    const run = async (): Promise<ReloadReport> => {
      const began = now();
      const state = source();
      // The document is read after every call in flight has landed, and none starts until this ends.
      await Promise.allSettled([...calls]);
      const old = serving;
      let restore: EngineSnapshot | null = null;
      let handOver: string | null = null;
      if (old !== null) {
        const answer = await ask(old, { type: "snapshot", id: nextId++ });
        if (answer.type === "snapshotResult") restore = answer.snapshot;
        // An engine that is alive and cannot write its document out is not replaced: the
        // document would be gone, and nothing asked for that.
        else if (answer.type === "failed") handOver = `the serving engine could not hand over its open document (${answer.message}), so it was not replaced`;
      }
      const commit = await readCommit();
      const next = disposed || handOver !== null ? null : launch();
      booting = next;
      const outcome = next === null ? (handOver ?? "the helper is shutting down") : await boot(next, restore, state.key, commit);
      booting = null;
      if (typeof outcome === "string") {
        next?.kill();
        failed = { error: outcome, key: state.key };
        return {
          reloaded: false,
          reason,
          from: old?.commit ?? null,
          to: commit,
          newestSource: state.newestPath,
          ms: now() - began,
          document: { kept: old !== null, revision: null },
          toolsAdded: [],
          toolsRemoved: [],
          toolsChanged: [],
          reconnect: null,
          error: outcome,
        };
      }
      failed = null;
      ended = null;
      serving = outcome;
      old?.link.kill();
      const before = new Map((old?.tools ?? []).map((tool) => [tool.name, JSON.stringify([tool.description, old?.schemas[tool.name] ?? null])]));
      const toolsAdded = old === null ? [] : names(outcome.tools).filter((name) => !before.has(name));
      const toolsRemoved = names(old?.tools ?? []).filter((name) => !outcome.tools.some((tool) => tool.name === name));
      const toolsChanged = outcome.tools
        .filter((tool) => before.has(tool.name) && before.get(tool.name) !== JSON.stringify([tool.description, outcome.schemas[tool.name] ?? null]))
        .map((tool) => tool.name);
      // The client is told whenever a definition moved, which the list's signature cannot see.
      events.toolsChanged(old === null || toolsAdded.length + toolsRemoved.length + toolsChanged.length > 0);
      const reasons: string[] = [];
      if (toolsAdded.length + toolsRemoved.length > 0) {
        reasons.push(
          `the tool list changed (added: ${toolsAdded.join(", ") || "none"}; removed: ${toolsRemoved.join(", ") || "none"}). The client was sent notifications/tools/list_changed; if it does not list the new tools, they can still be called by name, and reconnecting the MCP server makes it list them`,
        );
      }
      if (state.frontChanged.length > 0) {
        reasons.push(
          `the helper's own front changed on disk since it started (${state.frontChanged.slice(0, 5).join(", ")}${state.frontChanged.length > 5 ? ` and ${state.frontChanged.length - 5} more` : ""}), which no reload replaces: reconnect the MCP server to run that code`,
        );
      }
      return {
        reloaded: true,
        reason,
        from: old?.commit ?? null,
        to: commit,
        newestSource: state.newestPath,
        ms: now() - began,
        document: { kept: restore !== null, revision: outcome.revision },
        toolsAdded,
        toolsRemoved,
        toolsChanged,
        reconnect: reasons.length === 0 ? null : `${reasons.join("; and ")}.`,
        error: null,
      };
    };
    busy = run().then((report) => {
      busy = null;
      // The first start is not news; everything after it is.
      if (reason !== "started" || !report.reloaded) {
        unreported = report;
        events.diagnostics([reportDiagnostic(report)]);
      }
      return report;
    });
    return busy;
  };
  const reportDiagnostic = (report: ReloadReport): Record<string, unknown> =>
    report.reloaded
      ? {
          severity: "info",
          code: "helper.reloaded",
          message: `The helper's engine was reloaded from source in ${report.ms} ms (${report.from ?? "no commit"} to ${report.to ?? "no commit"}${report.newestSource === null ? "" : `, newest file ${report.newestSource}`}).${report.document.kept ? " The open document was kept." : report.reason === "engineEnded" ? " The engine process had ended by itself, so the document that was open is GONE and this one is empty." : ""}${report.reconnect === null ? "" : ` Note: ${report.reconnect}`}`,
        }
      : {
          severity: "error",
          code: "helper.reload.bootFailed",
          message: `The source changed${report.newestSource === null ? "" : ` (newest file ${report.newestSource})`} and the engine loaded from it did not start: ${report.error ?? "no reason given"}`,
          suggestion:
            serving === null
              ? "No engine is serving. Fix the source; the next call tries again."
              : "The engine loaded BEFORE that change is still serving, so answers are from the old code. Fix the source; the next call after it changes tries again.",
        };

  /** Replaces a stale engine, once its source has been quiet for `quietMs`. */
  const freshen = async (): Promise<void> => {
    if (disposed) return;
    if (busy !== null) {
      await busy;
      return;
    }
    if (serving === null && ended !== null) {
      // The process ended by itself: start another whatever the source says, unless that source already failed.
      if (failed === null || failed.key !== source().key) await replace("engineEnded");
      return;
    }
    if (!options.autoReload) return;
    const waitedSince = now();
    for (;;) {
      const state = source();
      if (state.key === (serving?.loadedKey ?? null)) return;
      // The source that failed to start is not tried again until it moves.
      if (failed !== null && state.key === failed.key) return;
      const quietFor = now() - state.newestMs;
      if (quietFor >= quietMs || quietFor < 0) break;
      // Still being written. Past the wait, the engine that is there answers.
      if (now() - waitedSince > quietWaitMs) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(quietMs - quietFor + 5, quietMs)));
      if (busy !== null) {
        await busy;
        return;
      }
    }
    await replace("sourceChanged");
  };

  /** Adds what the caller has not been told: a reload that happened, or a build that is not serving. */
  const withNews = (result: unknown): unknown => {
    if (typeof result !== "object" || result === null) return result;
    const shaped = result as { diagnostics?: unknown };
    const report = unreported;
    unreported = null;
    if (failed !== null) {
      const stale = { reloaded: false, error: failed.error, serving: serving?.commit ?? null };
      const diagnostic = {
        severity: "error",
        code: "helper.reload.bootFailed",
        message: `This answer is from the engine loaded BEFORE the source last changed: the engine loaded from the changed source did not start (${failed.error}).`,
        suggestion: "Fix the source; the next call after it changes tries again.",
      };
      return {
        ...shaped,
        diagnostics: Array.isArray(shaped.diagnostics) ? [...(shaped.diagnostics as unknown[]), diagnostic] : [diagnostic],
        helper: stale,
      };
    }
    return report === null ? result : { ...shaped, helper: report };
  };

  const reloadListing: McpToolListing = {
    name: RELOAD_HELPER_TOOL,
    title: "Reload helper",
    description:
      "Replaces this helper's ENGINE (node catalogue, commands, tool handlers, the headless document's session and its GPU) with one loaded from the source on disk right now, in the checkout the helper was started from. " +
      "The open headless document is kept (serialized, then opened by the new engine); its undo history and any state frames carried are not. The MCP connection, pairing code, grants and an attached Loom tab are untouched. " +
      (options.autoReload
        ? "The helper already does this by itself before a tool call when the source has changed, and says so in that result's `helper` field, so call this only to force it. "
        : `This helper was started with \`${HELPER_NO_AUTO_RELOAD_FLAG}\`, so it reloads ONLY when this is called: call it after an engine change. `) +
      "Returns the commit before and after, how long it took, whether the document was kept, and the tools added, removed or changed; `reconnect` is set only when a person has to reconnect the MCP server (new tools the client does not list, or a change to the helper's own front). " +
      "An engine that does not start (a syntax error in a half-finished edit) leaves the old one serving and returns the error. Takes no arguments.",
    available: true,
    missing: { commands: [], queries: [], ports: [] },
  };

  const ownTools: McpToolSource = {
    listTools: () => [reloadListing],
    async callTool(name) {
      if (name !== RELOAD_HELPER_TOOL) return bridgeFailureResult(name, "helper.unknownTool", `The helper has no tool named "${name}".`);
      if (busy !== null) await busy;
      const report = await replace("requested");
      unreported = null;
      return {
        tool: RELOAD_HELPER_TOOL,
        status: report.reloaded ? "ok" : "error",
        data: report,
        diagnostics: report.reloaded ? [] : [reportDiagnostic(report)],
        revision: report.document.revision,
      };
    },
  };

  // Started at once, as the helper always built its headless twin at start.
  void replace("started");

  return {
    listTools: () => serving?.tools ?? [],
    async callTool(name, input) {
      await freshen();
      if (busy !== null) await busy;
      const target = serving;
      if (target === null) {
        return bridgeFailureResult(
          name,
          "helper.engine.unavailable",
          `The helper's engine is not running: ${failed?.error ?? ended ?? "it has not started"}. Fix the source and call again, or call ${RELOAD_HELPER_TOOL}.`,
        );
      }
      const call = ask(target, { type: "call", id: nextId++, name, input });
      calls.add(call);
      const answer = await call.finally(() => calls.delete(call));
      if (answer.type === "result") return withNews(answer.result);
      // What the tool threw is thrown here, so the connection answers as it did in one process.
      if (answer.type === "failed") throw new Error(answer.message);
      return bridgeFailureResult(
        name,
        "helper.engine.ended",
        `The helper's engine process ended during this call (${answer.type === "ended" ? answer.why : "no answer"}). The next call starts another, with an EMPTY document.`,
      );
    },
    inputSchemaOf: (name) => serving?.schemas[name] ?? null,
    authoringNotes: () => serving?.authoringNotes ?? "",
    async settle() {
      // The first start, or a reload in flight. The source is read where an answer depends
      // on it (`callTool`, `beforeList`), never per message: a call a Loom tab answers waits for nothing.
      if (busy !== null) await busy;
    },
    beforeList: freshen,
    ownTools,
    dispose() {
      disposed = true;
      booting?.kill();
      serving?.link.kill();
      serving = null;
    },
  };
}
