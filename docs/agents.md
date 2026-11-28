# Connect an agent

Loom exposes editing, validation and preview tools through desktop MCP and browser
WebMCP. Networks, shaders and parameter changes use the editor's command system and
remain undoable. Save authored networks as `.loom.json` files with their media.

## Desktop MCP

Loom's **Agents** help tab generates a config with the local paths filled in. Use
it as `.mcp.json` for Claude Code, or merge `mcpServers` into the Claude Desktop
configuration:

```json
{
  "mcpServers": {
    "loom": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--import",
        "/ABSOLUTE/PATH/TO/loom/src/tooling/alias-hooks.ts",
        "/ABSOLUTE/PATH/TO/loom/src/mcp/serve.ts"
      ]
    }
  }
}
```

Launch `node` directly in this config. A pnpm script banner shares stdout with the
MCP protocol and can interfere with the connection.

Restart the client and ask it to call `bridge_status` for the pairing code.

## Edit the visible tab

1. Run `pnpm dev` and open the local Loom URL.
2. When the top bar shows **Agent helper found**, click **Allow**. The browser remembers
   this, so later loads and helper restarts attach without a click. The desktop app
   asks once in the same way.
3. Check that the top bar shows **Agent attached**.

If the top bar shows **No agent** (a preview build, or a static server), click it and
enter the helper's pairing code there, or under **agent → Connections**. Devices and
terminal panes always use the pairing code.

One Loom window at a time holds the agent link. A second window shows **Agent in another
window**; **Take over** moves the link to it.

Until you link a tab, the MCP server edits its own headless document. Hosted Loom
tabs cannot attach to the local helper.

For previews, start the helper with pixel access:

```bash
pnpm helper --grant-export
```

Use `--all` if you also need terminal panes. Agents can compile and validate without
pixel access, but cannot inspect rendered frames. A paired tab exposes preview-size
images; full-resolution readbacks and point data come from the helper's headless
runtime.

Keep the helper running to reuse the pairing code across chats. Additional clients
attach to that process. If it stops, those connections report an error.

## Project files and settings

A project crosses the tool surface as the text of its `.loom.json` file, never as a path.

- `get_project_summary` reports the project name, its settings (output resolution, fps,
  frame range, working format), its assets and whether there are unsaved edits.
- `set_project_settings` changes settings in one undoable step, for example
  `{ "settings": { "outputResolution": { "width": 1080, "height": 1920 }, "fps": 30 } }`.
- `serialize_project` returns the text Save would write, with settings and embedded
  components. It writes nothing; the agent writes the file. `save_project` writes a file
  itself and stays refused for agents.
- `open_project` takes `{ "text": "…", "fileName": "name.loom.json" }` and replaces the
  open document through the app's own open path. `new_project` starts an empty one.

Opening or starting a project is not undoable. If the open project has unsaved edits, a
linked tab holds the call and shows an **Allow / Deny** card under **agent → Pending
changes**; the call runs once on Allow. The headless document refuses instead, until
`serialize_project` has returned its text. No tool input discards unsaved work.

The headless document has no component catalogue: it refuses a file that embeds
components and names the reason. Open such a file in a linked tab.

`render_preview` and `describe_output` accept the node id `"master"` for the project's
output (the active Output node's picture). Both are refused while the transport is
playing, and the refusal says to pause.

[Claude MCP configuration](https://code.claude.com/docs/en/mcp)

## Browser WebMCP

1. Enable `chrome://flags/#enable-webmcp-testing` and relaunch Chrome.
2. Open Loom with a WebMCP-capable browser agent or extension.
3. Check **agent → Connections**. Tools register automatically, with no pairing code.

[Chrome WebMCP setup](https://developer.chrome.com/docs/ai/webmcp)
