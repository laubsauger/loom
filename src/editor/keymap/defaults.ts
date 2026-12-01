import type { KeyBinding } from "./types.ts";

/**
 * Default keymap (T77), verified against docs.derivative.ca/Application_Shortcuts.
 *
 * TouchDesigner's network editor is single-key, no modifier, and case is semantic:
 * uppercase acts on everything, lowercase on the selection (`H`/`h` home, `F`/`f`
 * frame). We adopt that: modifier-heavy graph bindings do not feel like TD. Internally
 * `H` is stored as `shift+h` — one spelling per physical chord — and rendered back as
 * "H" (see `formatKeys`).
 *
 * Bare letters in the `graph` context are exactly why §V53 is load-bearing rather than
 * theoretical: `b` must toggle bypass on the canvas and must type a "b" in a text
 * field, never both.
 *
 * COMMAND NAMES: most of these name commands no track has registered yet. That is
 * deliberate — a binding is data naming a command (§V52), the palette renders an
 * unregistered one as unavailable, and the engine reports `unresolved` instead of
 * throwing. Nothing here is stubbed onto the bus.
 *
 * NOT IN THIS TABLE — and deliberately so (T443, §V354): `mod+f` / `ui.findInGraph`. A
 * planned command is honestly absent while the feature is unbuilt, and stops being
 * honest once the SURFACE it names is on screen: the graph is right there, so a `mod+f`
 * that does nothing reads as a broken app rather than a missing one. Finding existing
 * nodes and jumping to one is a surface that does not exist — `mod+k` searches COMMANDS
 * and `tab` adds an OPERATOR, neither of which is this — so the key is unbound until it
 * ships rather than left promising something no key press can deliver. It leaves
 * `PLANNED_COMMANDS` with the binding, because that list's own rule is that a planned
 * command must be NAMED by a binding or a menu — a promise nothing shows is a promise to
 * nobody. The task keeps the promise (T443); re-adding the binding is what puts it back.
 *
 * `e` (`ui.openShaderEditor`) stays BOUND by the same rule read the other way: the shader
 * pane already follows the selection and T436's dock-reveal seam has landed, so it is
 * imminent rather than hypothetical.
 *
 * NOT IN THIS TABLE: pan/zoom mouse gestures (middle-drag / space-drag pan, scroll
 * zoom, alt+drag zoom). Those are pointer gestures on the canvas and belong to the
 * graph-canvas track, not to a key binding table. They are still unconfirmed vs a real
 * TD install (§I defaults, "mouse").
 */

/** Verified TD network-editor bindings. Single key, case-significant. */
const TD_GRAPH_BINDINGS: readonly KeyBinding[] = [
  {
    id: "graph.addOperator",
    keys: "tab",
    context: "graph",
    command: "ui.openNodeSearch",
    label: "Add operator",
    description: "Open the node search at the cursor.",
  },
  {
    // OURS, not a transcription (T430). §I read TD's `H` as "default view", which could
    // equally have meant fit-all — and fit-all is already `F`. Here it means 1:1 zoom
    // centred on the content: the one thing fit cannot give you, because fit picks
    // whatever zoom fills the window and so hides how big the graph actually is.
    //
    // `h` (home selected) is DELIBERATELY absent beside it: "home selected" has no
    // meaning once `H` is about scale rather than extent. A key taught a wrong meaning
    // costs more to un-teach than an absent one costs to add (T430, §V354). `o` was
    // absent for the same reason until T1257 gave it TD's meaning — see `view.toggleMinimap`.
    id: "view.home",
    keys: "H",
    context: "graph",
    command: "view.home",
    label: "Home — 1:1 zoom",
  },
  {
    // TD: "A scale 'overview' representation of the Network can be toggled on and off
    // with the 'o' key" (Network_Editor; Application_Shortcuts row `network.overview | o`).
    // Loom's overview is the corner map rather than TD's separate pane, and the key is the
    // same because it does the same thing (T1257).
    id: "view.toggleMinimap",
    keys: "o",
    context: "graph",
    command: "view.toggleMinimap",
    label: "Overview map",
    description: "Show or hide the network overview map.",
  },
  {
    id: "view.frame",
    keys: "F",
    context: "graph",
    command: "view.frameAll",
    label: "Frame — fit content",
  },
  {
    id: "view.frameSelected",
    keys: "f",
    context: "graph",
    command: "view.frameSelected",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Frame selected",
  },
  {
    // T380 — the viewer camera's TD-analog binds, in the keymap so they rebind and
    // show in the shortcut editor (§V78/§V307) with hover-help, never painted on the
    // canvas (§V90). `h` mirrors the tile gesture; `f` mirrors the graph's frame keys.
    id: "viewer.cameraHome",
    keys: "h",
    context: "viewer",
    command: "viewer.cameraHome",
    // §T970: it is also the way OUT of a camera lock, and the label did not say so.
    label: "Home camera — baked framing, or leave a camera lock",
    description:
      "Returns the viewer's own camera to its baked framing. While the viewer is locked to a camera it leaves the lock instead and edits nothing: the flown pose stands, and undo is the way back.",
  },
  {
    id: "viewer.frameContent",
    keys: "f",
    context: "viewer",
    command: "viewer.frameContent",
    label: "Frame content — fit measured bounds",
  },
  {
    // §T970 — the lock: the viewer's gestures move the camera its picture is drawn through.
    // A row, so it rebinds and shows in the shortcut editor; the bar's button names the camera.
    id: "viewer.flyCamera",
    keys: "c",
    context: "viewer",
    command: "viewer.flyCamera",
    // "Lock to camera", not "Fly camera": the shortcut list sorts by label, and that put
    // this row in the middle of Fly back / Fly down / Fly forward as if it were a seventh way.
    label: "Lock to camera — fly the camera this picture is drawn through",
    description:
      "Locks the viewer to the camera that frames its picture: drag orbits it, shift-drag trucks, the wheel dollies, and the fly keys fly it. Every move is an edit and undo steps back. Press again, or Home, to leave.",
  },
  /*
   * §T1311b(b) — FLY, and it is HERE rather than in the viewer component for §V52's
   * reason: which key means "forward" is DATA. A `if (event.key === "w")` in the pane
   * would be unrebindable, invisible in the shortcut editor, and a second answer to a
   * question this table already answers for every other key in the app.
   *
   * The pane reads THESE ROWS to build its held-key map — so rebinding forward to `i`
   * rebinds the held gesture too, not just the discrete step. What the pane owns is the
   * INTEGRATION (a held key is a gesture, like a drag, and gestures are not bindings);
   * what the table owns is the meaning of the key. Shift is the throttle and is
   * deliberately not six more rows: it modifies the gesture, exactly as shift modifies
   * the orbit drag into a pan.
   *
   * WASD + E/Q is Blender's and every FPS's, which is what the owner asked for by name
   * ("a proper blender thing with the proper control so that we can fly around"). All six
   * are free in the `viewer` context — `d`, `e` and `r` are bound in `graph`, which is a
   * SIBLING context and never active at the same time (§V53, `contextsOverlap`).
   */
  ...(
    [
      { id: "viewer.flyForward", keys: "w", direction: "forward", label: "Fly forward" },
      { id: "viewer.flyBack", keys: "s", direction: "back", label: "Fly back" },
      { id: "viewer.flyLeft", keys: "a", direction: "left", label: "Fly left" },
      { id: "viewer.flyRight", keys: "d", direction: "right", label: "Fly right" },
      { id: "viewer.flyUp", keys: "e", direction: "up", label: "Fly up" },
      { id: "viewer.flyDown", keys: "q", direction: "down", label: "Fly down" },
    ] as const
  ).map(
    (row): KeyBinding => ({
      id: row.id,
      keys: row.keys,
      context: "viewer",
      command: "viewer.fly",
      input: { direction: row.direction },
      label: row.label,
      description: "Hold to fly the viewer's inspection camera; shift flies faster.",
    }),
  ),
  {
    // §T1536b (viewer slice) — the perform window's `M`, in the viewer: Corner Pin / Grid
    // Warp handles over the picture. Escape leaves the mode, answered by the pane while it is
    // on (a `viewer` row on Escape would shadow `ui.cancel`; see `viewer-commands.ts`).
    id: "viewer.editMapping",
    keys: "m",
    context: "viewer",
    command: "viewer.editMapping",
    label: "Edit mapping — Corner Pin / Grid Warp handles",
    description: "Draw the handles of the Corner Pin or Grid Warp the viewer shows (or that feeds it) over the picture. Escape leaves.",
  },
  {
    id: "node.toggleBypass",
    keys: "b",
    context: "graph",
    command: "node.toggleBypass",
    when: "hasSelection",
    inputFrom: { from: "selectionOrHovered", as: "nodeIds" },
    label: "Toggle bypass",
  },
  {
    id: "node.toggleDisplay",
    keys: "d",
    context: "graph",
    command: "node.toggleDisplay",
    when: "hasSelection",
    inputFrom: { from: "selectionOrHovered", as: "nodeIds" },
    label: "Toggle preview",
  },
  {
    id: "node.toggleRender",
    keys: "r",
    context: "graph",
    command: "node.toggleRender",
    when: "hasSelection",
    inputFrom: { from: "selectionOrHovered", as: "nodeIds" },
    label: "Toggle render",
  },
  {
    /*
     * T1102 — bring to front, on the bracket every layered editor uses for it.
     *
     * There is no matching send-to-back binding because there is no send-to-back command:
     * going below the floor means negative z-indexes (which fall behind React Flow's edge
     * layer) or renumbering the whole document. `node.bringToFront`'s docblock carries the
     * reasoning; raising the other node is the same arrangement.
     */
    id: "node.bringToFront",
    keys: "]",
    context: "graph",
    command: "node.bringToFront",
    when: "hasSelection",
    inputFrom: { from: "selectionOrHovered", as: "nodeIds" },
    label: "Bring to front",
  },
  {
    id: "node.openViewer",
    keys: "v",
    context: "graph",
    command: "node.openViewer",
    when: "hasSelection",
    inputFrom: { from: "selectionOrHovered", as: "nodeIds" },
    label: "Open viewer",
  },
  {
    id: "graph.diveIn",
    keys: "i",
    context: "graph",
    command: "graph.diveIn",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Dive in",
  },
  {
    id: "graph.jumpUp",
    keys: "u",
    context: "graph",
    command: "graph.jumpUp",
    label: "Jump up",
  },
  {
    // TD lists "Enter — jump down" beside "i — dive in"; both descend into the
    // current operator, so they name one command with two keys.
    id: "graph.diveIn.enter",
    keys: "enter",
    context: "graph",
    command: "graph.diveIn",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Jump down",
  },
  {
    /**
     * T423 — the third door for "save the selection as a component" (§V307, §V78).
     *
     * `C` is OURS and says so, the way `H` is (§V354's rule): bare `c` is the colour
     * palette, and `mod+g` is on the list of shortcuts that turned out not to be prior
     * art and must not come back. So this is a chosen key, not a transcribed one.
     *
     * It names the command that OPENS the naming prompt, never `component.saveSelection`
     * itself: that one needs a NAME, and a key press cannot carry one — B60's exact
     * shape, and T415's answer applied again (§V342).
     */
    id: "ui.createComponent",
    keys: "shift+c",
    context: "graph",
    command: "ui.createComponent",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Save as component",
  },
  {
    id: "node.rename",
    keys: "n",
    context: "graph",
    // B60/T415: this named `node.rename` — the DOCUMENT command, which needs a `label`
    // nothing on this route could supply, so pressing `n` fired a rename with no name and
    // did nothing. It names the OPENING now; the editor it opens runs `node.rename` with
    // what the user typed (§V342). The binding id is unchanged so a user's override of it
    // survives (§V54).
    command: "ui.beginRename",
    when: "hasSingleSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Name",
  },
  {
    id: "node.colorPalette",
    keys: "c",
    context: "graph",
    command: "node.openColorPalette",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Color palette",
  },
  {
    id: "node.editExpose",
    keys: "e",
    context: "graph",
    command: "ui.openShaderEditor",
    when: "hasSingleSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Edit / expose",
    description: "Open the node's shader source in the dock.",
  },
  {
    // §I lists `L layout` and `l layout all` — the reverse of the H/h and F/f case
    // convention. Transcribed literally from the spec table rather than "corrected"
    // to match the pattern; `unconfirmed` stays until a real TD install settles it.
    //
    // B84/T440: both were PLANNED commands until the layout commands landed, so the
    // engine answered `unresolved` and the keys did nothing while the canvas they tidy
    // filled the window (§V354). `L` carries the selection because "layout" without a
    // target is "layout all", which is what `l` is for.
    id: "graph.layout",
    keys: "L",
    context: "graph",
    command: "graph.layout",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Layout",
    description: "Move the selected nodes to where the whole-graph layout would put them.",
    unconfirmed: true,
  },
  {
    id: "graph.layoutAll",
    keys: "l",
    context: "graph",
    command: "graph.layoutAll",
    label: "Layout all",
    description: "Arrange every node in reading order: data flows left to right.",
    unconfirmed: true,
  },
  {
    id: "graph.delete",
    keys: "delete",
    context: "graph",
    command: "graph.removeNodes",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Delete selection",
  },
  {
    // Not a second TD binding: the key labelled "delete" on every Apple keyboard
    // emits Backspace, so without this the verified `Del` binding is unreachable on
    // the hardware most of this tool's users have.
    id: "graph.delete.backspace",
    keys: "backspace",
    context: "graph",
    command: "graph.removeNodes",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Delete selection (Backspace)",
  },
  {
    id: "graph.selectAll",
    keys: "mod+a",
    context: "graph",
    command: "graph.selectAll",
    label: "Select all",
  },
  {
    id: "graph.copy",
    keys: "mod+c",
    context: "graph",
    command: "graph.copySelection",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Copy",
  },
  {
    id: "graph.cut",
    keys: "mod+x",
    context: "graph",
    command: "graph.cutSelection",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Cut",
  },
  {
    id: "graph.paste",
    keys: "mod+v",
    context: "graph",
    command: "graph.paste",
    label: "Paste",
  },
];

/** Ours: app-level, not part of TD's network-editor list. */
const APP_BINDINGS: readonly KeyBinding[] = [
  {
    // Node info (T145). TouchDesigner opens this with the middle mouse button and binds
    // no key to it, so the key is ours to choose. "?" reads as "what is this", and the
    // obvious alternative — `i` for info — is TD's dive-in.
    //
    // Written as `shift+/`, not `?`, because the engine matches on `event.code` (§T76):
    // pressing the key labelled `?` on a US layout produces code `Slash` with Shift, and
    // a binding spelled `?` would never fire. `formatKeys` renders it back for the UI.
    id: "ui.showNodeInfo",
    keys: "shift+/",
    context: "graph",
    command: "ui.showNodeInfo",
    label: "Node info",
    description: "Resolution, format, estimated bytes, GPU time and pass count for a node.",
  },
  {
    // T950/G7 — the laser's emergency stop, from the keyboard, in every context. A
    // bus command, so it does not depend on the render loop; harmless when no laser
    // session exists (the command reports fired and the session does nothing).
    id: "laser.estop",
    keys: "shift+escape",
    context: "global",
    command: "laser.estop",
    label: "Laser E-stop",
  },
  {
    id: "ui.cancel",
    keys: "escape",
    context: "global",
    command: "ui.cancel",
    label: "Cancel / close",
  },
  {
    id: "graph.undo",
    keys: "mod+z",
    context: "global",
    command: "graph.undo",
    label: "Undo",
  },
  {
    id: "graph.redo",
    keys: "mod+shift+z",
    context: "global",
    command: "graph.redo",
    label: "Redo",
  },
  {
    id: "project.save",
    keys: "mod+s",
    context: "global",
    command: "project.save",
    label: "Save project",
  },
  {
    id: "graph.duplicate",
    keys: "mod+d",
    context: "graph",
    command: "graph.duplicateSelection",
    when: "hasSelection",
    inputFrom: { from: "selection", as: "nodeIds" },
    label: "Duplicate",
  },
  {
    id: "ui.commandPalette",
    keys: "mod+k",
    context: "global",
    command: "ui.openCommandPalette",
    label: "Command palette",
    description: "Search every command on the bus and run it.",
  },
  {
    // Help (T200). `?` — spelled `shift+/` — is already the graph context's node info,
    // and TouchDesigner has no shortcut of its own here, so help takes `mod+/`: the
    // same physical key, one modifier apart, and global rather than graph-only because
    // a shortcut you can only reach from the canvas is not a way to learn the canvas.
    id: "ui.help",
    keys: "mod+/",
    context: "global",
    command: "ui.openHelp",
    label: "Help",
    description: "Shortcuts, node reference and expression reference.",
  },
  {
    id: "ui.settings",
    keys: "mod+,",
    context: "global",
    command: "ui.openSettings",
    label: "Settings",
  },
  {
    /**
     * T1188. `p` alone is free but single letters belong to the graph context, and this
     * is a global question — "what is the GPU actually running" is asked from the viewer
     * and the shader editor as often as from the canvas. `mod+shift+p` is the free chord
     * beside `mod+k`'s palette.
     */
    id: "ui.pipeline",
    keys: "mod+shift+p",
    context: "global",
    command: "ui.showPipeline",
    label: "Pipeline",
    description: "The passes, resources and decisions of the plan the backend installed.",
  },
  {
    id: "transport.playPause",
    keys: "space",
    context: "global",
    command: "transport.togglePlay",
    label: "Play / pause",
  },
  {
    id: "transport.stepFrame",
    keys: ".",
    context: "global",
    command: "transport.stepFrame",
    input: { frames: 1 },
    label: "Step one frame",
  },
  {
    /**
     * T1785b — tap tempo. `t` was free in every context, and a tap key has to be one
     * bare key: nobody taps a chord in time. A bare letter stays out of `global` (it would
     * fire in every pane), so it is bound twice, where a tap is tapped: the graph and the
     * viewer.
     */
    id: "tempo.tap",
    keys: "t",
    context: "graph",
    command: "tempo.tap",
    label: "Tap tempo",
    description: "Tap the project tempo: the latest tap sets the beat, the last taps set the rate.",
  },
  {
    id: "tempo.tap.viewer",
    keys: "t",
    context: "viewer",
    command: "tempo.tap",
    label: "Tap tempo",
    description: "Tap the project tempo: the latest tap sets the beat, the last taps set the rate.",
  },
  {
    /**
     * T433. `L` is the loop key everywhere that has one, and both `l` and `L` are already
     * spent on the graph's reference lines — so this is the free chord one modifier out,
     * the same reasoning `mod+shift+f` records below. `global`, not `viewer`: looping is
     * something you turn on while working in the graph.
     */
    id: "transport.toggleLoop",
    keys: "mod+shift+l",
    context: "global",
    command: "transport.toggleLoop",
    label: "Loop the range",
    description: "Cycle playback over the timeline's in and out points.",
  },
  {
    /**
     * T433 — rendering the range out. `mod+shift+e` for export; `mod+e` is left alone
     * because `e` alone already names the shader editor and the two would read as a pair
     * that does not exist.
     */
    id: "export.renderRange",
    keys: "mod+shift+e",
    context: "global",
    command: "export.renderRange",
    label: "Render the range",
    description: "Render the timeline's in/out range to a video file.",
  },
  {
    // Fullscreen the viewer (T394). `global`, not `viewer`: filling the screen with the
    // render is something you ask for while working in the graph or the shader editor,
    // and a shortcut that only fires once the picture already has focus is the one you
    // cannot use. `mod+shift+f` because the whole `f` family is taken — TD's `F`/`f`
    // frame the graph, `mod+f` finds in it — and this is the free key one modifier out.
    id: "view.fullscreen",
    keys: "mod+shift+f",
    context: "global",
    command: "view.toggleFullscreen",
    label: "Fullscreen viewer",
    description: "Fill the screen with the viewer's output. Escape returns.",
  },
  {
    // T551: the whole APP, browser chrome gone — the owner's "use the whole screen
    // without the browser bar in the way". `mod+alt+f` sits beside the viewer's
    // `mod+shift+f`; F11 stays the browser's own key and is not rebindable reliably.
    id: "view.fullscreenApp",
    keys: "mod+alt+f",
    context: "global",
    command: "view.toggleFullscreen",
    input: { target: "app" },
    label: "Fullscreen app",
    description: "Fill the screen with the whole app. Escape returns.",
  },
  {
    // §T1391b: TouchDesigner's perform key, as a chord a browser leaves alone (F1 opens the
    // browser's help). Global: it must also work from inside a perform window.
    id: "perform.toggle",
    keys: "mod+alt+p",
    context: "global",
    command: "perform.toggle",
    // Never blocks: with nothing selected the command gets `[]`, which means every Window
    // Out (the owner's ruling); with Window Outs selected, only those.
    when: "always",
    inputFrom: { from: "selectionIfAny", as: "nodeIds" },
    label: "Perform windows",
    description: "Open the selected Window Out nodes' windows — every Window Out when none is selected — or close them if they are all open.",
  },
  {
    // T1919b: Perform, the MODE: the editor stops drawing its own pictures (preview tiles
    // hold, no graph background) while the viewer and the outputs go on. Beside the
    // perform windows' chord and not on it: that one opens a window, this one makes the
    // editor behind it free. `o` for "outputs only"; a chord a browser leaves alone.
    id: "perform.mode",
    keys: "mod+alt+o",
    context: "global",
    command: "perform.mode",
    label: "Perform (hold previews)",
    description: "Hold every node preview at the picture it has and stop the graph background, while the viewer and the outputs keep presenting. Press again to draw them again.",
  },
  {
    // T1500b: the cue list's GO and BACK. Global, because the performer's hands are on the
    // show and not on a pane, and chords a browser leaves alone, beside `perform.toggle`.
    // No node travels with a key: the command acts on the ONE cue list whose Keys switch is
    // on, and refuses — naming the lists — when there is none or more than one.
    id: "cue.go",
    keys: "mod+alt+g",
    context: "global",
    command: "cue.go",
    label: "Cue list: GO",
    description: "Fire the standby cue of the cue list whose Keys switch is on, and move its standby on.",
  },
  {
    id: "cue.back",
    keys: "mod+alt+b",
    context: "global",
    command: "cue.back",
    label: "Cue list: BACK",
    description: "Fire the cue before the current one, on the cue list whose Keys switch is on.",
  },
  {
    // T1619b: the selected controls back to their defaults; a selected Panel stands for the
    // controls on it. A chord beside GO and BACK, not a bare letter: a reset in the middle
    // of a show is seen by the room, so it is not a key a resting hand can brush. Never
    // "everything when nothing is selected": with no selection the binding does not fire.
    id: "control.reset",
    keys: "mod+alt+r",
    context: "global",
    command: "control.reset",
    inputFrom: { from: "selection", as: "nodeIds" },
    when: "hasSelection",
    label: "Reset selected controls",
    description: "Send the selected Sliders, Toggles and XY Pads back to their defaults. A selected Panel resets the controls on it.",
  },
  {
    id: "runtime.resetFeedback",
    keys: "mod+shift+r",
    context: "global",
    command: "runtime.resetFeedback",
    label: "Reset feedback history",
  },
];

export const DEFAULT_BINDINGS: readonly KeyBinding[] = [...TD_GRAPH_BINDINGS, ...APP_BINDINGS];
