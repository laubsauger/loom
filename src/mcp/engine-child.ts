import { pathToFileURL } from "node:url";

import type { EngineToHost, HostToEngine } from "./engine-host.ts";
import type { HeadlessEngine } from "./headless-server.ts";

/**
 * THE HELPER'S ENGINE PROCESS (T1904b). Started by `engine-host.ts` with `fork`, one per
 * load of the source: it is ended and another started when the source changes, which is
 * how a merged port or node reaches an agent with nobody reconnecting anything.
 *
 * Nothing of the engine is imported statically. `headless-server.ts` and everything behind
 * it is imported inside `boot`, so a file that does not parse (a half-finished edit) is an
 * error this process can NAME to the front, which then keeps the engine it has.
 *
 * It speaks `HostToEngine` / `EngineToHost` on the fork's channel and nothing on stdout.
 */

/**
 * A gate's seam, like `LOOM_TEST_BRIDGE_PORT` in `serve.ts`: a module whose default export
 * is a list of node definitions, registered after the shipped catalogue. `helper-reload.test.ts`
 * rewrites that module in a temp directory to stand for an engine change, because a test may
 * not edit `src/`. Not a flag and not documented for users.
 */
const TEST_DEFINITIONS = process.env["LOOM_TEST_ENGINE_DEFINITIONS"];

const send = (message: EngineToHost): void => {
  process.send?.(message);
};

/** The first lines of an error: its name, message and where a parse failed. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stack = error.stack ?? "";
  // A syntax error's stack starts with the file, line and source excerpt; keep that.
  const head = stack.split("\n").filter((line) => !/^\s+at /.test(line)).join("\n").trim();
  return (head.includes(error.message) ? head : `${error.name}: ${error.message}\n${head}`).slice(0, 2_000);
}

let engine: HeadlessEngine | null = null;

async function boot(message: Extract<HostToEngine, { type: "boot" }>): Promise<void> {
  const { createHeadlessEngine } = await import("./headless-server.ts");
  const definitions =
    TEST_DEFINITIONS === undefined || TEST_DEFINITIONS === ""
      ? undefined
      : ((await import(pathToFileURL(TEST_DEFINITIONS).href)) as { default: NonNullable<Parameters<typeof createHeadlessEngine>[0]["definitions"]> }).default;
  let announced: string | null = null;
  const built = createHeadlessEngine(
    {
      ...message.grants,
      ...(definitions === undefined ? {} : { definitions }),
      ...(message.restore === null ? {} : { restore: message.restore }),
    },
    {
      revision: (revision) => {
        send({ type: "revision", revision });
      },
      diagnostics: (diagnostics) => {
        send({ type: "diagnostics", diagnostics });
      },
      toolsChanged: () => {
        // Before `ready` the list goes with `ready`. After it, only a list that moved is sent.
        if (announced === null) return;
        const tools = built.listTools();
        const text = JSON.stringify(tools);
        if (text === announced) return;
        announced = text;
        send({ type: "tools", tools });
      },
    },
  );
  // Ready means what it meant in one process: the GPU decision is made and the document's frame has rendered.
  await built.ready;
  await built.settle();
  engine = built;
  const tools = built.listTools();
  announced = JSON.stringify(tools);
  send({
    type: "ready",
    tools,
    schemas: Object.fromEntries(tools.map((tool) => [tool.name, built.inputSchemaOf(tool.name)])),
    authoringNotes: built.authoringNotes(),
    revision: built.revision(),
  });
}

process.on("message", (raw) => {
  const message = raw as HostToEngine;
  switch (message.type) {
    case "boot":
      boot(message).catch((error: unknown) => {
        // Said, then gone: the front keeps the engine it has.
        process.send?.({ type: "bootFailed", error: describe(error) } satisfies EngineToHost, () => process.exit(1));
      });
      return;
    case "call":
      if (engine === null) {
        send({ type: "failed", id: message.id, message: "The engine has not started." });
        return;
      }
      engine.callTool(message.name, message.input).then(
        (result) => {
          send({ type: "result", id: message.id, result });
        },
        (error: unknown) => {
          send({ type: "failed", id: message.id, message: error instanceof Error ? error.message : String(error) });
        },
      );
      return;
    case "snapshot":
      if (engine === null) {
        send({ type: "failed", id: message.id, message: "The engine has not started." });
        return;
      }
      try {
        send({ type: "snapshotResult", id: message.id, snapshot: engine.snapshot() });
      } catch (error) {
        send({ type: "failed", id: message.id, message: error instanceof Error ? error.message : String(error) });
      }
      return;
  }
});

// The front is gone (it exited, or was killed): an engine nobody can reach must not keep a GPU.
process.on("disconnect", () => {
  engine?.dispose();
  process.exit(0);
});
