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
pixel access, but cannot inspect rendered frames. With `--grant-export` a paired tab
gives pictures up to the output's own size (at most 2048 pixels); point data and exports
still come from the helper's headless runtime only.

`--grant-preview` is the narrower flag: preview-size images and an output's numbers
(`render_preview`, `describe_output`, `measure_output`), and no full-resolution readback
or point data.

A picture that depends on a live capture (a Webcam, Screen In, Syphon In, NDI In or Spout
In node anywhere upstream) is at most 128 pixels, whatever else was granted. To let an
agent see those larger, add `--grant-live-sources`:

```bash
pnpm helper --grant-export --grant-live-sources
```

No other flag includes it. While it is active, **agent → Connections** in the tab says
that an attached agent can see camera and screen-capture pictures. A bounded result
carries `liveSourceBounded: true` and a warning that names the flag. `measure_output` and
`describe_output` return numbers and are not affected.

Keep the helper running to reuse the pairing code across chats. Additional clients
attach to that process. If it stops, those connections report an error.

### After a change to Loom's source

The helper keeps its connection, pairing code and grants, and replaces the engine behind
them (node catalogue, commands, tool handlers, the headless project's session) from the
source on disk. It does this by itself before a tool call or a tool listing when a file
under `src/` or `examples/` has changed and has been unchanged for 300 ms, and an agent
can ask for it with `reload_helper`. The result of the call that waited carries a `helper`
field: the commit before and after, the time it took, whether the open project was kept,
and the tools that were added, removed or changed.

- The open headless project is kept (it is serialized and opened again). Its undo history
  is not, and nodes that carry state from frame to frame start over: `seek` warms them.
- A source that does not load (a syntax error in a half-finished edit) leaves the engine
  that was running in place. Every result then carries a `helper.reload.bootFailed`
  diagnostic with the error, until the source changes again.
- An attached Loom tab is not touched: it serves its own tools.
- Reconnect the MCP server only for what the result's `reconnect` field names: tools your
  client does not list after a `tools/list_changed`, new grants (they are command-line
  flags), or a change to the helper's own front (`src/mcp/serve.ts`, the bridge, the device
  doors).

`pnpm helper --no-auto-reload` keeps the engine the helper started with until
`reload_helper` is called.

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

`render_preview`, `describe_output` and `measure_output` accept the node id `"master"`
for the project's output (the active Output node's picture).

## Looking at the picture

`render_preview` returns a PNG, small by default.

- `quality: "thumb"` (the default) is at most 128 pixels on its long side; `"view"` is 512.
  Both work while the transport plays. `"full"` (the output's own size, at most 2048,
  needs `--grant-export`) is read when paused; while playing it is refused and the
  refusal says to pause. Without the export grant a picture is at most 384 pixels; with
  it, a paired tab gives `full` too.
- `region: { x, y, w, h }` (0..1 from the top-left) is cropped before scaling, so a detail
  comes back sharp at thumb cost.
- `frames: 6` (at most 12, with `every`) returns one contact sheet of successive rendered
  frames, each with its frame number under it. A paused document gives one frame.
- `nodes: ["blur_soft", "grade_final"]` lays further outputs beside `nodeId` at the same
  frame, numbered from 1.
- `difference: true`, with `frames: 2` or one id in `nodes`, returns the absolute
  difference of the two pictures multiplied by `amplification`.
- The result states `width`, `height`, `byteLength`, `playing`, `frame`, `time` and `cells`
  (what each picture is: node id, name, frame, time).

For a look you can repeat, `pause`, then `seek { frame }`, `seek { time }` (seconds, the
nearest frame at the project's rate) or `step { frames }`. A seek renders the target frame
and nothing else: feedback, caches and point simulations keep the state they hold. To see
what playback gives at a frame, call `reset_feedback`, seek to the start and step forward.

`get_viewers` lists the viewer tabs on screen: each one's key, the output it shows and
whether somebody pinned it there. `set_viewer_output { viewer, nodeId, portId }` points
the viewer with that key at an output (`portId` is optional). `show_in_viewer { nodeId }`
does the same for whichever viewer opened last. `show_pane { role }` brings a pane's tab
to the front: `controls`, `problems`, `timeline`, `inspector`, `viewer`, `graph`,
`performance`, `shader`, `library`, `components`, `examples` or `agent`. These change what
is on screen, not the document, and exist only in a paired tab.

To switch a node off or on in a patch, use `setNodeUi { nodeId, ui: { bypassed: true } }`.

`measure_output` and `describe_output` work while the transport plays. `measure_output`
takes `{ "nodeId": "master", "frames": 30 }` and returns numbers for each sampled frame:
the mean, min and max of each channel, the mean absolute difference to the previous
sample, and the share of pixels above `level` (default 0.5). Use it to judge flicker, a
frozen picture or a mask that dropped out, without pausing. `every` takes every k-th
frame and `region` (`x`, `y`, `w`, `h` in 0..1) restricts the numbers to part of the
picture. While playing, both tools read a tile of at most 128 pixels on its long side,
so a min or max is taken over averaged pixels.

## Input order

An input that takes several wires (a Switch, Over, a Custom WGSL · Multi, a Panel) consumes
them in an order, and the order is part of the picture: slot 2 of a shader may be its mask.

- `get_node` lists `incoming` port by port and in input order. Each edge carries `order`,
  its 0-based slot on that port. `get_graph` lists every edge the same way (by target node,
  then port, then slot); with `nodeIds` it returns those nodes and only the edges that
  start or end on one of them.
- In `apply_graph_patch`, `connect { order: N }` inserts at slot N and shifts the edges at
  and after it up one; without `order` it appends. `connect_ports` always appends.
- `replaceInput { edgeId, source }` puts another source in the slot that edge holds. The
  other edges keep their slots. Use it to swap one input; it needs no slot number.
- `reorderEdges { nodeId, portId, edgeIds }` states the port's complete new order. An entry
  may be the `$ref` a `connect` earlier in the same patch carried, so a new wire is
  connected and placed in one patch.
- The result of a patch that connects, disconnects, reorders or replaces on such a port
  carries `inputOrders`: the port's edges in their resulting order, each with its source
  node's id and name. A dry run and a refused patch carry none.

## Reading without paying for it

Results are small by default and say what they left out.

- `get_node` and `get_graph { includeParameters: true }` withhold a long parameter value
  (a shader's WGSL, a preset bank, a Panel board: anything over 256 characters). The node
  lists it under `withheld` with its `length` and `hash`. `include: ["source"]` returns
  WGSL whole. `parameters: ["gain", "presets"]` returns exactly the named parameters,
  whole, and restricts `get_node`'s `parameterSchema` to them.
- `get_bindings { nodeIds? }` lists every parameter that is not static, by node, with its
  mode and what it reads (an expression's source, a bind's ref) and no values. Use it to
  see what the controls on a desk drive.
- `get_project_summary` reports `textureOutputCount`; `include: ["outputs"]` lists them.
- `recall_preset`, `cue_go`, `cue_back` and `cue_fire` report `applied` as a count;
  `verbose: true` lists the keys. `skipped` is always a list.
- Every result carries `bridge.attached` and, when a tab is attached, `bridge.target`. The
  sentence saying the live tab was edited is sent on the first call and when the target
  changes. A headless result always carries its warning.

## Shader edits

A shader is edited by its parts, and neither the edit nor its result carries the text.

- `set_shader_source { nodeId, edits: [{ old, new }] }` replaces each `old` with its `new`,
  in order, all or nothing. Each `old` must occur exactly once in the text when its edit is
  reached; one that is missing or occurs more than once refuses the whole call and names
  the edit (`edits[1]`). `source` sends the whole text instead. `parameter` names another
  code parameter, for example a point kernel's `kernel`.
- The result carries `source` (`length` and `hash` of the stored text) and `compile`:
  whether this node's shaders compile at the new revision, asked of the device's compiler
  after the edit. `compile.ok` is true, or `compile.errors` lists each message with the
  `parameter`, `line` and `column` in your text. `compile.checked: false` means no compiler
  was asked: `reason` is `notInPlan` when the node reaches no output. `get_diagnostics`
  can still list an error that has since been fixed; this verdict cannot.
- `get_shader_source { nodeId, range: { from, to } }` returns those lines, numbered.
  `grep` returns only the lines containing that exact string, with `context` lines around
  each. Copy an edit's `old` from these lines.

## Preset banks

A bank is edited by its parts. Each tool is one undo step and none resends the bank.

- `update_preset { nodeId, name, values: { "blur_soft.radius": 12 } }` merges values into
  one preset. A value is a stored form: a bare value or a mode envelope. `morph` sets the
  preset's own morph and `morph: null` removes it; `on: { node: true }` merges on/off rows
  and `on: { node: null }` removes one.
- `rename_preset { nodeId, name, to }` also points every cue and shot that names the
  preset at the new name, and reports those nodes in `rewritten`.
- `reorder_presets { nodeId, names }` states the whole order. `copy_preset { nodeId, from,
  to }` places the copy after the original.
- `set_preset_targets { nodeId, add, remove }` changes the bank's targets and keeps the
  presets in step. An added target's current value is written into every preset that does
  not hold it. A removed target's values are dropped from every preset.
- `list_presets` reports each preset's `keyCount` and morph. `{ nodeId, preset }` returns
  that one preset's stored `values`.

A component instance's bank is refused by these five: its presets live in the component.

## Preset morphs and choices

A preset recalled with a morph fades numbers, vectors and colours. A value with no
in-between cuts at the start of the morph: a structural setting, an enum, a toggle, and a
number declared a choice. A Custom WGSL or Point Kernel field is a choice when its type is
`i32` or `u32`, or when an `f32` field says so beside its default:

```wgsl
struct Params {
  kind: f32, // @default 0 @choice  Which scene is drawn.
  gain: f32, // @default 1  How bright.
};
```

A Switch's `index` is a choice while its Crossfade is off. Timed cues follow the same rule.

[Claude MCP configuration](https://code.claude.com/docs/en/mcp)

## Browser WebMCP

1. Enable `chrome://flags/#enable-webmcp-testing` and relaunch Chrome.
2. Open Loom with a WebMCP-capable browser agent or extension.
3. Check **agent → Connections**. Tools register automatically, with no pairing code.

[Chrome WebMCP setup](https://developer.chrome.com/docs/ai/webmcp)
