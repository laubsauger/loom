# Panel board tabs (T2031b, 2026-12-05)

Owner, operating a show from a Panel board of about 40 groups: *"still not getting things
grouped in tabs and shit its too long"*, and earlier *"could be useful to patch the controls
to use tabs etc for better organization"*.

## How the others do it

The TouchDesigner and Notch notes are from memory of the products, not checked against a
running install on this machine.

**TouchDesigner, parameter pages.** A component's custom parameters are sorted into pages.
A page is a name on the parameter (`par.page`), made with `appendCustomPage`; it is not an
operator. The parameter dialog shows the pages as a row of tabs, and which page is open
belongs to that dialog: two parameter dialogs on one component can show two pages, nothing
cooks when a page is chosen, and a parameter on a page that is not open keeps its value and
stays exported, bound and scriptable. The lesson taken: **a page is a label on the thing it
holds, and the open page is the viewer's.**

**TouchDesigner, control panels.** A built panel has no page concept. The idiom is one
Container COMP per page, stacked, and a tab bar (a radio Button group, the palette's
`folderTabs` or a Widget tab bar) whose value drives each container's `display`. Controls
in a container that is not displayed keep their panel values and go on driving what they
drive. Two things differ from parameter pages and are worth avoiding: the selection is a
value in the network, so every viewer of the panel is on the same page, and controls that
must be visible on every page have to live in a container outside the stack, which is a
second layout to maintain.

**Notch.** Exposed properties carry a group name. Notch's own exposed list and a media
server's layer editor (disguise and others) show them under those group headings, and some
hosts show the groups as pages. Again a string on the property, not a node, and the host
decides how to present it.

**Phone control apps (TouchOSC and similar).** A pager's current page is local to each
device. Two tablets on one show sit on different pages.

## The Loom shape

A Loom board already has **groups**: `{"group": title, "rect"}` is a titled area, and what
lies inside the area belongs to it (T1866b). Tabs are one optional field on that item:

```json
{"group": "Looks A", "rect": {"x": 0, "y": 6, "w": 8, "h": 4}, "tab": "Looks A-M"}
```

- **A tab is a name on a group.** The group and everything inside its area show only while a
  surface has that tab chosen. No new node, no new item kind, no second list.
- **Everything else is always visible:** a group without `tab`, and every control outside a
  group. That is the strip the owner needs on every tab (the looks bank, blackout). It is
  not a separate container: it is simply what no tab claimed, drawn in its board order with
  the chosen tab's groups.
- **A tab exists while a group names it.** Tabs are listed in reading order (top row first,
  then left to right) of where each tab's first group starts, so the order is arranged by
  moving groups, where everything else on a board is arranged.
- **A board with no `tab` anywhere has no tab bar** and is parsed, stored and drawn exactly
  as before: the field is written only when present, so an old board's text is byte-stable
  and no migration exists.
- **The chosen tab is each surface's own state.** The Controls tab keeps it per Panel in
  React state; the phone page keeps it per Panel in memory. Neither writes it anywhere, the
  desk and the phone can be on different tabs, and the compiler never sees it: `tab` lives
  in the Panel's `board` text, which no pass reads.
- **A hidden control is only not drawn.** It is a node in the document like before: it
  keeps its value, presets and cues recall it, expressions read its channel, an agent or
  the phone can write it. On the phone every item is built and tabs only show and hide, so
  a held gesture survives a tab change.

### Where each surface draws it

| Surface | With tabs |
| --- | --- |
| Controls tab, play | A tab bar above the board (`role="tablist"`, one tab stop, Left/Right/Home/End). The flow (`board-flow.ts`) lays out the chosen tab's groups plus the always-visible ones. |
| Controls tab, edit | The whole board on its one grid, every tab at once, as today. A selected group's inspector has a **Tab** field (empty = every tab; existing tabs offered). |
| Phone | A tab bar above the board inside the Panel's section. Items of other tabs are hidden and the rows only they held are closed up. |
| Panel node body on the canvas | Unchanged: the whole board. Deferred, see the SPEC row. |

### Rejected

- **A top-level `tabs: [{title, groups: [...]}]` list.** Groups have no identity but their
  title and place, so the list would name them by title (ambiguous, breaks on rename) or by
  index (breaks on reorder). A field on the group moves with it.
- **A `tab` on every item.** A control would then be on a tab its group is not on. Putting a
  loose control on a tab is done by putting it in a group.
- **Tab as a node, or the selection as a parameter** (the TouchDesigner container idiom).
  It would put view state in the document, force the desk and the phone onto one tab, and
  make choosing a tab an undo step.

### What an author writes

Tabs "Show", "Looks A-M", "Looks N-Z" and one always-visible group:

```json
{
  "columns": 8,
  "items": [
    {"group": "Always", "rect": {"x": 0, "y": 0, "w": 8, "h": 2}},
    {"member": "presets_looks", "rect": {"x": 0, "y": 1, "w": 8, "h": 1}},
    {"group": "Master", "rect": {"x": 0, "y": 2, "w": 8, "h": 2}, "tab": "Show"},
    {"member": "slider_master", "rect": {"x": 0, "y": 3, "w": 4, "h": 1}},
    {"group": "Aurora", "rect": {"x": 0, "y": 4, "w": 8, "h": 2}, "tab": "Looks A-M"},
    {"member": "slider_aurora", "rect": {"x": 0, "y": 5, "w": 4, "h": 1}},
    {"group": "Nebula", "rect": {"x": 0, "y": 6, "w": 8, "h": 2}, "tab": "Looks N-Z"},
    {"member": "slider_nebula", "rect": {"x": 0, "y": 7, "w": 4, "h": 1}}
  ]
}
```

The only change to an existing board is `"tab": "<name>"` on each group that should not be
on every tab. Rects stay as they are.
