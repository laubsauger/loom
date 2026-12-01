# The helper reloads its own engine (T1904b)

2026-12-01. Owner: *"if I have to constantly be here and restart manually the MCP server,
that's gonna be hella annoying … I'm fine to reconnect it when we add new tools or new
permissions, but it can't be on every code change."*

## The problem, read from the code

`pnpm helper` was one node process. `src/mcp/serve.ts` imported the whole engine at the
top of the file (428 modules: catalogue, bus, compiler, runtime, Dawn), so the process WAS
the code it started with. ESM has no module unload, an agent may not stop the process, and
an MCP client only starts a new one when a person reconnects it. Three reconnects in one
afternoon (Point Kernel's `lookup` port, Sprinkle, the mesh loader).

## What was built

Two processes, with the cut where identity ends.

**The front** (`serve.ts` → `helper-front.ts`) is the process the MCP client is connected
to. It holds what must not change identity: the stdio JSON-RPC connection (`server.ts`),
the loopback bridge with its port, pairing code, paired page, proxying siblings and device
role (`bridge-host.ts`), the device doors (`@devices/doors.ts`), and the grants from the
command line. It imports NO engine code: 30 modules, all under `src/mcp` and `src/devices`
plus three named leaves. `helper-front.test.ts` walks the entry point's run-time imports
and fails on anything else, so the cut cannot erode one import at a time.

**The engine** (`headless-server.ts` `createHeadlessEngine`) is everything else: registry,
store, bus, agent tool surface, tool schemas, the mesh loader, the transport, the GPU
backend. It runs in a child process (`engine-child.ts`), started with `fork` under the same
alias loader. `engine-host.ts` in the front starts it, forwards calls, and replaces it.

What crosses the process boundary is small, and it is what the front used to import:

| The front needs | It was | It is now |
| --- | --- | --- |
| tool listings | `surface.listTools()` | pushed by the engine at `ready` and when they move |
| input JSON Schemas | `toolInputSchema` + zod, imported by `server.ts` | a table sent at `ready`; `McpConnectionOptions.inputSchemaOf` |
| the authoring sentences in `instructions` | three constants imported by `bridge-host.ts` | `BridgeHostOptions.authoringNotes`, sent at `ready` |
| a tool call | a function call | `call` / `result` messages |
| revision and diagnostics notifications | calls on the connection | `EngineEvents`, forwarded |

`createHeadlessMcpServer` still exists and still puts both halves in one process
(`createHelperFront` around `createHeadlessEngine`). Every existing test drives it, so the
front and the engine are each tested through the same code the product runs; only the
process join differs, and `helper-reload.test.ts` covers that with real processes.

## Child process or worker thread

A child process.

- **The GPU.** Dawn is a native addon. A worker that is terminated with a live device
  depends on the addon's teardown being right; a process that exits gives the device and
  its memory back to the operating system whatever the addon does. And a Dawn crash now
  ends an engine, where it used to end the MCP connection.
- **The loader.** The alias hooks (`module.registerHooks`) and node's type stripping are
  per thread and are set up by `--import`. `fork` with that flag is exactly how the helper
  itself starts; a worker would need the loader re-registered inside it.
- **A source file that does not parse.** In a child it is a process that says
  `bootFailed` and exits. Nothing of it is left in the front.
- **The bridge does not need it close.** The bridge reads the engine through
  `McpToolSource` (two methods); with a page attached it does not read it at all.

Cost: results are JSON over the fork channel. A full-resolution preview is a few MB of
base64, sent once more than before. Measured below; not visible.

## When the engine is replaced

1. **On demand**: the tool `reload_helper`, next to `bridge_status` (the helper's own
   tools, not catalogue tools). No grant: it loads code that is already on disk in the
   checkout the helper was started from, which the agent could edit anyway.
2. **Automatically**, before an answer that depends on the engine: inside the engine
   host's `callTool` (so a proxying sibling's call is covered too) and before `tools/list`.
   Not per message: a call that an attached tab answers waits for nothing.

**The staleness test** is `readSourceState`: every file under `src/` and `examples/`
(the library catalogue reads those), test files left out, reduced to
`newest mtime : file count : hash of the file names`. The engine is stale when that key is
not the one read just before it was started. Measured: 11 ms for 1829 files, once per call.

The row suggested comparing the build commit with HEAD as well. The commit is read at
every load and reported (`from`, `to`), but it is not the trigger: a checkout or merge that
changes an engine file rewrites that file, so the mtime key already moves, and a commit
that touches no file under `src/` (a SPEC row) needs no reload. The key also sees what the
commit cannot: uncommitted edits, which is the usual case while an agent works.

**Debounce**: the newest file must be at least 300 ms old (`quietMs`). A call that arrives
sooner waits for the remainder and reads again. A source that never goes quiet for 5 s is
served by the engine that is there.

**Off switch**: `--no-auto-reload` (`HELPER_NO_AUTO_RELOAD_FLAG`). Only `reload_helper`
replaces the engine then.

## The reload itself

1. Wait for calls in flight. New calls wait for the reload.
2. Ask the serving engine for `snapshot()`: the project text from the same function
   `serialize_project` uses (`buildProjectFile`), the frame index, and the saved revision.
   Taking it is not a save. An engine that is alive and cannot write its document out is
   not replaced.
3. Start the new engine with that as `restore`. It opens the text through `loadProject`
   (parse, migrate, validate: the path `open_project` uses), waits for the GPU decision and
   renders the frame that was showing.
4. Only when it says `ready` is the old one ended. If it says `bootFailed`, exits, or
   cannot open the document, it is ended instead, the old one keeps serving, and the error
   is attached to every result (`helper.reload.bootFailed`, `helper: {reloaded: false}`)
   until the source key changes. The same broken source is not started twice.
5. The tool lists are compared by name, description and schema. Any difference sends
   `notifications/tools/list_changed`, and the report lists `toolsAdded`, `toolsRemoved`,
   `toolsChanged`. A call to a tool the client was never shown is routed anyway: the front
   does not check names against a list.

The call that waited carries the report as `helper` on its result.

## What survives, and what does not

| | |
| --- | --- |
| MCP connection, pairing code, paired tab, device role, grants, bridge port | kept: they are the front's |
| the headless document: graph, node ids, revision, settings, assets, `dirty` | kept |
| the clock (frame index) | kept; the frame that was showing is rendered again |
| undo history | lost: it lives in the store's memory |
| state carried from frame to frame (feedback, particles) | starts over; `seek` warms it from frame 0. Not warmed automatically: the clock counts every edit, so a warm-up could be thousands of frames |
| the GPU device and compiled pipelines | new |
| measured meshes | read again from disk by the loader |
| embedded components | the helper cannot hold any yet (T1494b). The snapshot uses the serialize path, so they cross when that lands |

An engine process that ends by itself (a Dawn crash) loses the document. The call in
flight is answered `helper.engine.ended`, the next call starts another engine, and its
report says the document is gone.

## Other helpers on the port

A helper that loses the bind proxies the holder, and `incumbentMismatch` called the holder
a STALE HELPER whenever its start commit differed. A holder that reloads is not stale for
its commit, so the identity a holder states now carries `reloads` and `checkout`:

- holder reloads: commit not compared. A different `checkout` is reported (`OTHER HELPER`),
  because that is the one thing a reload does not change.
- holder does not reload (an older build, or `--no-auto-reload`) under a newcomer that
  does: `STALE HELPER`, as before, on a different commit or the same one.
- grants are compared as before; a grant is a command-line flag and no reload adds one.

`reload_helper` is listed to a proxying sibling too, and its call reloads the HOLDER's
engine, since that is the engine that answers the sibling's calls.

## Alternatives considered

- **Reload modules in place** (`import()` with a query string). Every module in a
  428-module graph would need the query, old copies are never collected, and Dawn would be
  loaded twice in one process. Rejected.
- **Restart the whole helper and re-exec.** The stdio pipe can be inherited, but the
  pairing code, the paired tab's socket, the device role and a streaming laser cannot. It
  also needs the port twice at once or a gap. Rejected: it is the reconnect, automated.
- **Worker thread.** See above.
- **`fs.watch` in place of the scan.** Cheaper per call, but an event may arrive after the
  call that follows the write, so "edit, then call" would sometimes be answered by old
  code. The scan is read at the moment the answer depends on it.
- **Keep the entry point's imports and fork from there.** No file move, but the front
  would import 428 modules it never uses and would not start when one of them does not
  parse, which is when it is most needed.

## What still needs a person

- **Once**: the helper a session is running now predates this. Reconnect the MCP server
  one last time to get a front that reloads.
- A change to the front itself (`serve.ts`, `helper-front.ts`, `bridge-host.ts`,
  `server.ts`, `engine-host.ts`, `src/devices/**`). The reload report names the changed
  files in `reconnect`.
- New grants: they are flags.
- New or removed tools, only if the client ignores `tools/list_changed`.

## Measured (M-series Mac, Dawn on Metal, this checkout)

- front start to first answer (`initialize`), engine boot included: 510–550 ms
- reload (`reload_helper`, a two-node document): 400–420 ms
- a call that triggers an automatic reload right after a write: ~720 ms (300 ms of it the debounce)
- a call with nothing to reload: 13 ms, of which the source read is 11 ms
