# A mode bank scoped to its look

Row: §T1959b. Written 2026-12-02, before the build; §6 records what was built and measured.

## 1. The problem

In the pom-pom show (`projects/pom-pom-mirror/pom-pom-mirror-show.loom.json`), `presets_looks` switches whole looks. Each of its presets carries an `on` row covering 19 geometry nodes. The Cables look has a mode bank of its own, `presets_cables` (Hanging / Tethered), whose presets switch the two cable branches. Recalled while another look is shown, from the Panel, a cue or an agent, the mode bank switches its branch on over that look. Measured on the show as it is: Leaves is 121 passes, and Leaves followed by `presets_cables: Tethered` is 144 passes, with the tethered cables drawn over the leaves.

The fault is in the model, not the show. A bank's `on` row writes the one bypass flag of each node it names (§T1770b). Nothing tells a bank that it is a mode *inside* another bank's look. The rule this row adds: **a mode switch inside a look never switches a look on.**

## 2. How other tools hold a mode inside a scene

Facts are from the official documentation at each link. *Inference* marks my own reading.

**TouchDesigner.**
- "TouchDesigner is a 'pull system'" and "almost all operators will only cook when something is interested in their data" ([Cook](https://docs.derivative.ca/Cook)).
- A scene is a COMP, and its mode is an index inside it. A scene nobody pulls costs nothing, so a change to its mode shows nothing and stays set until the scene is pulled again (*inference* from the pull rule; the Switch pages do not say so).
- A COMP's Cooking flag off means "none of the nodes will cook", for the whole network inside ([Cooking Flag](https://docs.derivative.ca/Cooking_Flag)).
- For 3D, an object renders only when three things hold: its SOP's Render flag is on, the Geometry COMP's Render flag is on, and the Render TOP lists that COMP ([Render Flag](https://docs.derivative.ca/Render_Flag)). The COMP's Render parameter "works in conjunction (logical AND)" with its flag ([COMP Render page](https://docs.derivative.ca/COMP_Render_Page)).
- So visibility in TD is a conjunction: the scene is shown AND the mode picks the object.

**Notch.**
- By default Notch shows one layer (in 2026, one composition) at a time ([Timeline](https://manual.notch.one/2026.1/en/docs/reference/user-interface/timeline/)).
- "Inactive/Disabled nodes do not run, and do not contribute to the scene" (same page).
- A mode inside a layer is a Select Child Node, where "only one child node can be active at a time" ([Select Child Node](https://manual.notch.one/2026.1/en/docs/reference/nodes/logic/select-child-node/)).
- A mode lives inside its layer's tree, so changing it cannot make another layer render.

**Resolume.**
- "Only one clip from each layer can play at a time" ([Vocabulary](https://resolume.com/support/en/vocabulary)).
- "Clip effects are applied to the individual clip when it is playing" ([Effects](https://resolume.com/support/en/effects)).
- A clip can be selected and edited without being triggered ([Clips](https://resolume.com/support/en/clips)). A clip's mode is therefore stored on the clip and comes back with it.
- Groups have "their own master bypass" ([Groups](https://resolume.com/support/en/groups)).

**grandMA3 and Eos.** These desks make the same split most sharply.
- Intensity is HTP and attributes are LTP: "Non-intensity parameters are always LTP" ([Eos concepts](https://www.etcconnect.com/WebDocs/Controls/EosFamilyOnlineHelp/en/Content/04_System_Basics/Important_Concepts.htm), [MA3 priorities](https://help.malighting.com/grandMA3/2.5/HTML/dmx_priorities.html)).
- An attribute change on a fixture at zero shows nothing. Move in Black and Mark exist to *pre-set* attributes while the fixture is dark ([MA3 MIB](https://help.malighting.com/grandMA3/2.4/HTML/cue_mib.html), [Eos Mark](https://www.etcconnect.com/webdocs/Controls/IonOnlineHelp/en-us/Content/10_Mark/About_Mark.htm)).
- A group master scales a group's intensity: a fixture at 50 % under a master at 50 % outputs 25 % ([MA3 group master](https://help.malighting.com/grandMA3/2.5/HTML/group_master.html)).
- Tracking stores only changes, and Block hard-stores values ([MA3 tracking](https://help.malighting.com/grandMA3/2.4/HTML/cue_tracking.html)). Palettes are references, scoped to fixtures ([MA3 presets](https://help.malighting.com/grandMA3/2.4/HTML/presets.html)).

**What they share.** Whether something is shown is a product of levels: the scene's state AND the mode's state. The scene is the ceiling, and the mode can only choose underneath it. A mode changed while its scene is dark is kept and shows up when the scene does. None of these tools lets a mode raise a dark scene.

## 3. The candidates in Loom terms

**(a) A bank's `scope`, gated by another bank's current preset.** For example, "only while `presets_looks` is Cables".
- This gives the relation, but not what the mode's row does in scope or what happens when the look returns.
- Naming a preset also ties the scope to a preset name, which a rename then has to follow.

**(b) The mode's `on` ANDed with the look's `on`.** This is the TD conjunction and the desk's master × level.
- As a stored second flag per node (an effective on = own on AND its scope's on), every reader of `ui.bypassed` would have to learn the derived state. That means the compiler, flatten, prune, recompile regions, the canvas, warm-up, the Panel switch and the phone.
- It also needs a node to stand for "the Cables look", and the show has none.

**(c) Layers.** The look is a `layer`, and its bypass prunes everything under it. This is TD's pull model exactly, and in a 2D stack Loom already does it.
- The show's looks are not pictures in a stack. They are geometry that one Render (`render_stage`, Scenes by name) draws with shared lights and shadows.
- A bypassed node *passes its first input*, so no group node can gate geometry.
- (c) would mean a render per look (more passes on every cut) or a new 3D gating node, plus restructuring the show.

## 4. The shape chosen: (a) declares, (b) composes, at recall time

- **Declaration.** A Presets bank gets a `scope` parameter that names another bank: `presets_cables.scope = presets_looks`. It names a bank, not a preset, so a mode bank shared by several looks works and a preset rename cannot break it. It is a node name, so the rename clause for banks moves it.
- **Rule.** A scoped bank switches a node on only where its scope's current preset switches that node on. Its row is ANDed with the look's, so the look is the ceiling (the group master), and the mode picks beneath it. This is evaluated in the recall planner and written into the bypass flags a recall already writes.
  - **Recalled while another look is shown,** the mode switches nothing on (that look's row holds the nodes off) and becomes its bank's `current`, so it is remembered. The recall says so (`preset.scope.held`).
  - **Recalled while its look is shown,** it switches as before.
  - **When the look bank recalls a look,** every bank scoped to it lays its *current* preset's row in the same patch, ANDed with the new look. The look comes up in the mode it was left in, or was set to while away.
  - **A look that does not switch a mode's node on switches it off.**
  - **A chain is followed:** a mode of a mode is bounded by both.
  - **A broken scope** (no such node, not a bank, itself, a circle) leaves the bank unscoped, and its recall says why.
- **Values are not gated.** A mode's values reach nodes inside its look, which draw nothing while it is off. That is Move in Black, and they land as they always have.

Against the criteria:
- **A cut stays cheap.** There is no second flag and no compiler change. A recall is still one patch, one revision, one undo, one audit entry, and the plan is whatever the bypass flags say, as before.
- **Visible.** Scope is a parameter in the inspector and in `get_node`. A Panel strip draws a held mode's lit button dashed, with a title that says why. `list_presets` reports `scope` and `held`.
- **Survives save and reopen.** It is one string parameter with default `""`, so there is no migration and no version bump, as when `morph` was added. A document without it recalls exactly as before.
- **No special case in the show.** The show declares its scopes. Each look's row must switch on every branch its modes choose between, because the look is the ceiling. A look that recalls its own mode bank (Cables recalled `presets_cables: Hanging`) resets the mode each time. That is the author's choice, and the scratch patch drops it so the mode is remembered.

Store follows the same rule. On a scoped bank, a node its scope holds off shows the look's switch, not the mode's, so its on/off is not captured (`preset.scope.store`), and the preset being overwritten keeps what it held.

## 5. What this does not do

- **A cue list that follows the timeline.** It composes a scoped bank with its scope's preset as the *document* holds it, not the one the timeline has reached at the cue, and says so (`cue.timeline.scope`). Folding scopes along the timeline is a follow-up row. The timeline switches Layers only anyway (§T1772b).
- **A look's instance (a component page bank).** It has no on/off row, so it takes no Scope.

## 6. Built and measured (2026-12-02)

`src/domain/presets/bank-scope.ts` holds the rule. The planner, Store, the Panel strip, `list_presets` and the timeline warning call into it.

On the show, with the scratch patch, pass counts are as follows:
- All 15 looks have the same pass count before and after (106 to 132).
- Leaves followed by Tethered: 144 before, 121 after (the same as Leaves).
- Leaves, then Tethered, then Cables: 127 before (Hanging, forced by the look's recall), 123 after (Tethered, remembered).
