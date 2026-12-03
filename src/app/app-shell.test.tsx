// @vitest-environment jsdom
import { StrictMode, useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createMemoryStorage, installDomStubs } from "@ui/testing/install-dom-stubs.ts";
import { AppShell } from "./app-shell.tsx";
import { TopBar } from "./top-bar.tsx";
import type { PaneWindow } from "./pane-window.tsx";
import { DEFAULT_LAYOUT_ID, DEFAULT_SHELL_LAYOUT, LAYOUT_STORAGE_KEY, readLayout } from "./layout-storage.ts";
import { PANE_TREE_STORAGE_KEY, readPaneTreeStore } from "./pane-tree-storage.ts";
import { allTabs, findLeaf, leavesOf } from "./pane-tree.ts";
import type { LayoutStorage, ShellLayout } from "./layout-storage.ts";

beforeAll(installDomStubs);
afterEach(cleanup);

function panelSize(id: string): string | null {
  return document.querySelector(`[data-panel-id="${id}"]`)?.getAttribute("data-panel-size") ?? null;
}

/** A v3 store entry holding one layout, which is what the shell mounts from. */
function storedLayout(overrides: Partial<ShellLayout> = {}): string {
  return JSON.stringify({
    version: 3,
    currentId: null,
    layouts: [],
    current: { ...DEFAULT_SHELL_LAYOUT, ...overrides },
  });
}

function zoneElement(zone: string): HTMLElement {
  // The migration skeleton names its leaves after the old zones (T404).
  const element = document.querySelector<HTMLElement>(`[data-pane-leaf="leaf-${zone}"]`);
  if (element === null) throw new Error(`no ${zone} dock rendered`);
  return element;
}

/**
 * The v5 TREE store is the truth. `readLayout` answers with the v3 PROJECTION, which is
 * absent whenever the arrangement is structural (it was for the whole T927/T932 default),
 * so a helper built on it would sometimes describe a stock default that has nothing to do
 * with what is on screen. These read the arrangement where it actually lives.
 */
function leafHolding(storage: LayoutStorage, role: string): string | null {
  const tree = readPaneTreeStore(storage).current;
  return leavesOf(tree.root).find((leaf) => leaf.tabs.some((tab) => tab.role === role))?.id ?? null;
}

function activeRoleOf(storage: LayoutStorage, leafId: string): string | null {
  const leaf = findLeaf(readPaneTreeStore(storage).current, leafId);
  return leaf?.tabs.find((tab) => tab.key === leaf.active)?.role ?? null;
}

function floatingRoles(storage: LayoutStorage): string[] {
  return readPaneTreeStore(storage).current.floating.map((tab) => tab.role);
}

/**
 * Empties the whole bottom REGION.
 *
 * One leaf under T1125 and two under T927/T932 (the tab dock plus the libraries beside
 * it). It still loops, because a stored layout from that era reaches this helper through
 * the same shell and closing only `leaf-bottom` would leave a bottom bar standing.
 */
async function closeBottomRegion(user: ReturnType<typeof userEvent.setup>) {
  for (const leafId of ["leaf-bottom", "leaf-libraries"]) {
    const leaf = document.querySelector<HTMLElement>(`[data-pane-leaf="${leafId}"]`);
    if (leaf === null) continue;
    await user.click(within(leaf).getByRole("button", { name: "Split or close this pane area" }));
    await user.click(screen.getByRole("button", { name: "Close area" }));
  }
}

/**
 * Moves a pane using the keyboard-reachable move menu.
 *
 * The move button belongs to the ACTIVE tab of a leaf, so the pane is fronted first —
 * which is what a person does anyway, and what keeps this helper from depending on which
 * tab the default arrangement happens to open on (the bottom dock's is `examples` since
 * the starter network landed, and was `shader editor` before it).
 */
async function movePaneVia(user: ReturnType<typeof userEvent.setup>, paneTitle: string, target: string) {
  const tab = screen.queryByRole("tab", { name: paneTitle });
  if (tab !== null && tab.getAttribute("aria-selected") !== "true") await user.click(tab);
  await user.click(screen.getByRole("button", { name: `Move ${paneTitle}` }));
  await user.click(screen.getByRole("button", { name: target }));
}

describe("app shell layout (§I.ui)", () => {
  it("renders every pane slot the spec names", () => {
    render(
      <AppShell
        storage={createMemoryStorage()}
        nodeLibrary={<div>library slot</div>}
        graphCanvas={<div>canvas slot</div>}
        inspector={<div>inspector slot</div>}
        viewer={<div>viewer slot</div>}
        shaderEditor={<div>editor slot</div>}
      />,
    );

    expect(screen.getByText("library slot")).toBeDefined();
    expect(screen.getByText("canvas slot")).toBeDefined();
    expect(screen.getByText("inspector slot")).toBeDefined();
    expect(screen.getByText("viewer slot")).toBeDefined();
    expect(screen.getByText("editor slot")).toBeDefined();
    // Top bar: transport + fps + GPU ms + capability tier.
    expect(screen.getByRole("group", { name: "Transport" })).toBeDefined();
    expect(screen.getByLabelText("Frames per second")).toBeDefined();
    expect(screen.getByLabelText("GPU time per frame")).toBeDefined();
  });

  it("names the STATE for a slot no track has filled yet, not the pane's purpose (§V91)", () => {
    render(<AppShell storage={createMemoryStorage()} />);
    expect(screen.getByText("No canvas")).toBeDefined();
    expect(screen.getByText("No library")).toBeDefined();
  });

  it("gives every divider a focusable separator with a name", () => {
    render(<AppShell storage={createMemoryStorage()} />);
    const separators = screen.getAllByRole("separator");
    // T932: graph | bottom, work | sidebar, the sidebar's own split (T426), and the
    // bottom region's own — tab dock | library column. (T927 had a fifth, splitting the
    // libraries vertically; they share a leaf now.)
    expect(separators.length).toBe(4);
    for (const separator of separators) {
      expect(separator.getAttribute("tabindex")).toBe("0");
      expect(separator.getAttribute("aria-label")).toBeTruthy();
    }
  });

  /*
   * B265 — nothing that reports on the graph may move the graph.
   *
   * The notices were a row of the shell BETWEEN the top bar and the panes, so one arriving
   * or leaving moved every pane by its height. "Output stale" leaves when a node gets its
   * first input: the port slid 43 px from under the pointer as the wire landed.
   * `wire-snap.spec.ts` measures that in a browser. This is the cause, where jsdom can see
   * it: the shell's children are its grid rows in order, and nothing that can change
   * height stands before the panes.
   */
  it("puts the notices after the panes, so a notice cannot move a pane (B265)", () => {
    render(
      <AppShell
        storage={createMemoryStorage()}
        graphCanvas={<div data-testid="the-canvas">canvas</div>}
        notices={<div data-testid="a-notice">Output stale</div>}
      />,
    );
    const notice = screen.getByTestId("a-notice");
    const shell = screen.getByRole("banner").parentElement;
    if (shell === null) throw new Error("the top bar has no parent");
    const rows = [...shell.children];
    // Three rows: the top bar, the panes, the notices.
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe(screen.getByRole("banner"));
    expect(rows[2]?.contains(notice)).toBe(true);
    // The panes are the row between, and the notice is in none of them.
    expect(rows[1]?.querySelector("[data-pane-leaf]")).not.toBeNull();
    expect(rows[1]?.contains(notice)).toBe(false);
    // The legitimate case: with nothing to say the row is still there (the grid keeps its
    // three rows) and it is empty.
    cleanup();
    render(<AppShell storage={createMemoryStorage()} />);
    const empty = [...(screen.getByRole("banner").parentElement?.children ?? [])];
    expect(empty).toHaveLength(3);
    expect(empty[2]?.childElementCount).toBe(0);
  });
});

/**
 * V18 — pane sizes and the arrangement live in localStorage and never in the project
 * document. If this drifts, layouts start travelling inside `.loom.json` files.
 */
describe("V18 — layout persistence", () => {
  it("writes the v4 tree with its v3 projection beside it (V311/V385)", () => {
    /*
     * T927: mounted from a STORED FLAT LAYOUT, because the default arrangement is no
     * longer flat-expressible and would exercise the CLEAR branch instead of the
     * projection one. This is the case that still matters — an existing user, on the
     * arrangement they already had, whose old build must keep reading it.
     */
    // A layout they NUDGED: an untouched stock v3 record is the one case that upgrades
    // to the new default instead (`currentTreeFromFlat`), and it would test the wrong branch.
    const storage = createMemoryStorage({ [LAYOUT_STORAGE_KEY]: storedLayout({ mainColumns: [30, 70] }) });
    render(<AppShell storage={storage} />);

    expect(storage.keys().sort()).toEqual([PANE_TREE_STORAGE_KEY, LAYOUT_STORAGE_KEY].sort());
    // The projection is a faithful v3 store while the tree stays flat-expressible.
    expect(readLayout(storage).columns).toEqual(DEFAULT_SHELL_LAYOUT.columns);
    expect(readLayout(storage).zones.left).toEqual(["library", "components"]);
  });

  it("T1125: a FRESH shell opens with the libraries in the LEFT dock, sharing one leaf", () => {
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    // What a new user actually gets — read back off the shell that mounted, not off the
    // constant. T927/T932 put this pair in a second column of the bottom bar; the owner
    // called it squeezed, and a scan-and-drag list is bought in ROWS.
    expect(leafHolding(storage, "library")).toBe("leaf-left");
    expect(leafHolding(storage, "components")).toBe("leaf-left");
    expect(activeRoleOf(storage, "leaf-left")).toBe("library");
    // …and the bottom region is ONE dock: the vacated column was not backfilled.
    expect(leafHolding(storage, "shader")).toBe("leaf-bottom");
    expect(findLeaf(readPaneTreeStore(storage).current, "leaf-libraries")).toBeUndefined();
    // The default is five-zone again, so V385 writes the v3 projection rather than
    // clearing it — an old build opening this browser sees the same arrangement.
    expect(storage.keys().sort()).toEqual([PANE_TREE_STORAGE_KEY, LAYOUT_STORAGE_KEY].sort());
  });

  it("restores stored pane sizes on mount", () => {
    const storage = createMemoryStorage({
      [LAYOUT_STORAGE_KEY]: storedLayout({
        columns: [70, 30],
        mainColumns: [30, 70],
        rows: [60, 40],
        rightRows: [35, 65],
      }),
    });

    render(<AppShell storage={storage} />);

    expect(panelSize("panel-split-main-a")).toBe("30.0");
    expect(panelSize("panel-split-main-b")).toBe("70.0");
    expect(panelSize("panel-split-rows-b")).toBe("40.0");
    expect(panelSize("panel-split-columns-b")).toBe("30.0");
    expect(panelSize("panel-split-right-a")).toBe("35.0");
    expect(panelSize("panel-split-right-b")).toBe("65.0");
  });

  it("restores the stored active tab of a zone", () => {
    const storage = createMemoryStorage({
      [LAYOUT_STORAGE_KEY]: storedLayout({
        active: { ...DEFAULT_SHELL_LAYOUT.active, bottom: "performance" },
      }),
    });

    render(<AppShell storage={storage} />);
    expect(screen.getByRole("tab", { name: "performance" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("persists the active tab when it changes", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    await user.click(screen.getByRole("tab", { name: "problems" }));

    expect(activeRoleOf(storage, "leaf-bottom")).toBe("problems");
  });

  it("runs without persistence when no store is available", () => {
    render(<AppShell storage={null} />);
    expect(screen.getByRole("tab", { name: "shader editor" })).toBeDefined();
  });

  it("double-clicking a divider resets that group to its default split", () => {
    const storage = createMemoryStorage({
      [LAYOUT_STORAGE_KEY]: storedLayout({ mainColumns: [30, 70] }),
    });
    render(<AppShell storage={storage} />);
    expect(panelSize("panel-split-main-a")).toBe("30.0");

    fireEvent.doubleClick(screen.getByRole("separator", { name: "Resize left dock" }));

    // The stored split is the assertion that matters: it is what survives a
    // reload. Applying it to the live group needs a measured layout, which
    // jsdom cannot provide.
    expect(readLayout(storage).mainColumns).toEqual(DEFAULT_SHELL_LAYOUT.mainColumns);
  });

  it("resets sizes and the arrangement from the layout menu", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({
      [LAYOUT_STORAGE_KEY]: storedLayout({
        columns: [60, 40],
        rows: [50, 50],
        zones: { ...DEFAULT_SHELL_LAYOUT.zones, left: [], center: ["graph", "library"] },
      }),
    });
    render(<AppShell storage={storage} />);

    // "Reset layout" is now the Default PRESET: restoring it is the same operation, and
    // one control does the job of two (§V90).
    await user.click(screen.getByRole("button", { name: "Layout" }));
    await user.click(screen.getByRole("button", { name: /^Default/ }));

    const stored = readLayout(storage);
    expect(stored.rows).toEqual(DEFAULT_SHELL_LAYOUT.rows);
    expect(stored.columns).toEqual(DEFAULT_SHELL_LAYOUT.columns);
    expect(stored.rightRows).toEqual(DEFAULT_SHELL_LAYOUT.rightRows);
    expect(stored.zones).toEqual(DEFAULT_SHELL_LAYOUT.zones);
  });
});

/**
 * V95 — every pane relocatable between dock zones, and the arrangement survives a reload.
 * The shader editor being stuck in the bottom dock was the complaint; the general
 * capability is the fix.
 */
describe("V95 — relocatable panes", () => {
  it("moves a pane to another zone from the move menu and persists it across a reload", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const { unmount } = render(
      <AppShell storage={storage} shaderEditor={<div>editor slot</div>} />,
    );

    expect(zoneElement("bottom").contains(screen.getByText("editor slot"))).toBe(true);

    await movePaneVia(user, "shader editor", "Centre dock");

    expect(zoneElement("center").contains(screen.getByText("editor slot"))).toBe(true);
    expect(leafHolding(storage, "shader")).toBe("leaf-center");

    // A reload is a fresh mount reading the same store — the arrangement is not in the
    // React tree, so this is the only honest way to assert it persisted (§V18).
    unmount();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);
    expect(zoneElement("center").contains(screen.getByText("editor slot"))).toBe(true);
  });

  it("moves a pane by dragging its tab onto another leaf", () => {
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} inspector={<div>inspector slot</div>} />);

    const tab = screen.getByRole("tab", { name: "inspector" });
    let carried = "";
    const transfer = {
      setData: (_type: string, value: string) => {
        carried = value;
      },
      getData: () => carried,
      effectAllowed: "",
      dropEffect: "",
    };
    fireEvent.dragStart(tab, { dataTransfer: transfer });

    const target = document.querySelector<HTMLElement>('[data-drop-leaf="leaf-left"]');
    expect(target, "no drop target while a tab is being dragged").not.toBeNull();
    fireEvent.drop(target as HTMLElement, { dataTransfer: transfer });

    expect(leafHolding(storage, "inspector")).toBe("leaf-left");
    expect(zoneElement("left").contains(screen.getByText("inspector slot"))).toBe(true);
    // The targets are drag-only chrome and must not linger.
    expect(document.querySelector('[data-drop-leaf="leaf-left"]')).toBeNull();
  });
});

/**
 * T931 — the owner: "would be neat if we could actually drop different tabs from one
 * pane into another."
 *
 * Dropping onto a leaf already worked (above). What did not was saying WHERE: every
 * drop appended, so tab order was not something a drag could arrange. Same shape as
 * §T835/§T854 — `moveTab` already took an index and nothing on screen could supply one.
 *
 * These assert through the DOM the strip actually renders, because the model half is
 * pinned in `pane-tree.test.ts` and a second copy of it here would prove nothing about
 * the affordance.
 */
describe("T931 — dropping a tab into another pane's tab strip", () => {
  function dragTransfer() {
    let carried = "";
    return {
      setData: (_type: string, value: string) => {
        carried = value;
      },
      getData: () => carried,
      effectAllowed: "",
      dropEffect: "",
    };
  }

  /**
   * A gap in ONE named strip. Scoped to the leaf on purpose: every droppable leaf
   * renders a gap 0, so an unscoped query answers with whichever leaf happens to come
   * first in the DOM and the test would pass while asserting about the wrong pane.
   *
   * In jsdom every box is zero-sized and `clientX` defaults to 0, so the midpoint test
   * resolves to "before this tab" — which makes the slot's own index the drop index.
   */
  function slot(leafId: string, index: number): HTMLElement {
    const element = document.querySelector<HTMLElement>(
      `[data-pane-leaf="${leafId}"] [data-drop-slot="${index}"]`,
    );
    if (element === null) throw new Error(`no drop slot ${index} in ${leafId} while dragging`);
    return element;
  }

  it("lands the tab AT the gap it was dropped in, not appended to the end", () => {
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} inspector={<div>inspector slot</div>} />);

    const transfer = dragTransfer();
    fireEvent.dragStart(screen.getByRole("tab", { name: "inspector" }), { dataTransfer: transfer });
    // Gap 2 of the bottom dock: examples | shader | HERE | problems | performance | agent.
    fireEvent.dragOver(slot("leaf-bottom", 2), { dataTransfer: transfer });
    fireEvent.drop(slot("leaf-bottom", 2), { dataTransfer: transfer });

    const bottom = findLeaf(readPaneTreeStore(storage).current, "leaf-bottom");
    expect(bottom?.tabs.map((tab) => tab.role)).toEqual([
      "examples",
      "shader",
      "inspector",
      "problems",
      "performance",
      "agent",
      "timeline",
      "controls",
      "terminal",
    ]);
    // And it is the tab you are now looking at — a drop that lands behind another tab
    // looks like nothing happened.
    expect(bottom?.tabs.find((tab) => tab.key === bottom.active)?.role).toBe("inspector");
  });

  it("shows an insertion caret in the gap under the pointer, and only while dragging", () => {
    render(<AppShell storage={createMemoryStorage()} />);
    // Drag-only chrome: nothing on screen before the gesture starts.
    expect(document.querySelector("[data-drop-caret]")).toBeNull();
    expect(document.querySelector("[data-drop-slot]")).toBeNull();

    const transfer = dragTransfer();
    fireEvent.dragStart(screen.getByRole("tab", { name: "viewer" }), { dataTransfer: transfer });
    fireEvent.dragOver(slot("leaf-bottom", 1), { dataTransfer: transfer });

    const carets = document.querySelectorAll("[data-drop-caret]");
    expect(carets, "the drop position must be VISIBLE, not guessed at").toHaveLength(1);
    expect(carets[0]?.getAttribute("data-drop-caret")).toBe("1");
    // In the strip the pointer is over, not somewhere else on screen.
    expect(carets[0]?.closest("[data-pane-leaf]")?.getAttribute("data-pane-leaf")).toBe("leaf-bottom");

    fireEvent.dragEnd(screen.getByRole("tab", { name: "viewer" }));
    expect(document.querySelector("[data-drop-caret]")).toBeNull();
  });

  it("reorders WITHIN one strip — the tab lands in the gap, not one past it", () => {
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    const transfer = dragTransfer();
    fireEvent.dragStart(screen.getByRole("tab", { name: "shader editor" }), { dataTransfer: transfer });
    // Dragging RIGHTWARDS: the strip the user is aiming at still contains the dragged
    // tab, so an unadjusted index would land it one slot too far right.
    fireEvent.drop(slot("leaf-bottom", 3), { dataTransfer: transfer });

    expect(findLeaf(readPaneTreeStore(storage).current, "leaf-bottom")?.tabs.map((tab) => tab.role)).toEqual([
      "examples",
      "problems",
      "shader",
      "performance",
      "agent",
      "timeline",
      "controls",
      "terminal",
    ]);
  });

  it("COLLAPSES the leaf the move emptied, rather than leaving an empty picker behind", () => {
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} />);

    const transfer = dragTransfer();
    fireEvent.dragStart(screen.getByRole("tab", { name: "viewer" }), { dataTransfer: transfer });
    fireEvent.drop(slot("leaf-bottom", 0), { dataTransfer: transfer });

    // The sidebar's top half held only the viewer; dragging it out takes the area with
    // it and the inspector below takes the whole column. Leaving it behind would hand
    // the user a "What should this pane show?" picker to close by hand, per drag.
    expect(document.querySelector('[data-pane-leaf="leaf-right"]')).toBeNull();
    expect(document.querySelector('[data-pane-leaf="leaf-rightBottom"]')).not.toBeNull();
    expect(screen.queryByTestId("leaf-picker-leaf-right")).toBeNull();
    // The pane itself moved, it was not destroyed.
    expect(zoneElement("bottom").contains(screen.getByText("viewer slot"))).toBe(true);
    // A tab of the dragged pane's OWN leaf is never a drop target for itself: leaf-right
    // held only the viewer, so it offered no gaps at all.
    expect(document.querySelector('[data-pane-leaf="leaf-rightBottom"] [data-drop-slot]')).toBeNull();
  });
});

/**
 * V96 — relocating a pane does NOT remount its content.
 *
 * The assertions here are on IDENTITY and on state the content owns, never on "it still
 * renders": a remounted pane renders perfectly well, with an empty undo history at scroll
 * zero, which is exactly the failure this invariant exists to prevent.
 */
describe("V96 — moving a pane never remounts it", () => {
  let mounts = 0;

  function Probe() {
    const [text, setText] = useState("");
    useEffect(() => {
      mounts += 1;
    }, []);
    return (
      <input
        aria-label="probe"
        data-testid="probe"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    );
  }

  it("keeps the same DOM node, the same fiber and the typed state across a move", async () => {
    mounts = 0;
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<Probe />} />);

    const input = screen.getByTestId("probe") as HTMLInputElement;
    await user.type(input, "unsaved work");
    expect(mounts).toBe(1);

    await movePaneVia(user, "shader editor", "Right dock top");

    // Identity: the very same element, still carrying what was typed into it. A
    // remount would produce a NEW element with an empty value and mounts === 2.
    expect(screen.getByTestId("probe")).toBe(input);
    expect(input.value).toBe("unsaved work");
    expect(mounts, "the pane was remounted by the move").toBe(1);
    expect(zoneElement("right").contains(input)).toBe(true);
  });

  it("keeps focus and the caret in the moved pane", async () => {
    mounts = 0;
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<Probe />} />);

    const input = screen.getByTestId("probe") as HTMLInputElement;
    await user.type(input, "abcdef");
    input.setSelectionRange(2, 4);

    // The move menu takes focus while it is open and Radix restores it to the trigger,
    // so this asserts what the pane machinery is responsible for: the element the pane
    // had focused is refocused, with its selection, once it lands.
    await movePaneVia(user, "shader editor", "Left dock");

    expect(input.value).toBe("abcdef");
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(4);
    expect(mounts).toBe(1);
  });

  it("keeps a hidden tab mounted, so switching tabs is not a remount either (U3)", async () => {
    mounts = 0;
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<Probe />} />);

    const input = screen.getByTestId("probe") as HTMLInputElement;
    await user.type(input, "still here");
    await user.click(screen.getByRole("tab", { name: "problems" }));
    await user.click(screen.getByRole("tab", { name: "shader editor" }));

    expect(screen.getByTestId("probe")).toBe(input);
    expect(input.value).toBe("still here");
    expect(mounts).toBe(1);
  });
});

/**
 * V97 — a floated pane is the same pane: same tree, same bus, same store. Nothing about
 * it is re-created, which is what makes that true rather than merely intended.
 */
describe("V97 — floating a pane into its own window", () => {
  function fakeWindow() {
    const doc = document.implementation.createHTMLDocument("floating pane");
    const listeners = new Set<() => void>();
    const win: PaneWindow & { closed: boolean; fireClose: () => void } = {
      document: doc,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
      close: () => {
        win.closed = true;
      },
      closed: false,
      fireClose: () => {
        for (const listener of [...listeners]) listener();
      },
    };
    return win;
  }

  let mounts = 0;
  function Probe() {
    const [text, setText] = useState("");
    useEffect(() => {
      mounts += 1;
    }, []);
    return (
      <input
        aria-label="probe"
        data-testid="probe"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    );
  }

  it("moves the pane's live DOM into the child document without remounting it", async () => {
    mounts = 0;
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const child = fakeWindow();
    render(
      <AppShell
        storage={storage}
        shaderEditor={<Probe />}
        openPaneWindow={() => child}
      />,
    );

    const input = screen.getByTestId("probe") as HTMLInputElement;
    await user.type(input, "typed before floating");

    await movePaneVia(user, "shader editor", "Float in its own window");

    // The SAME element, now living in the other document — not a copy of it.
    expect(child.document.body.contains(input)).toBe(true);
    expect(input.ownerDocument).toBe(child.document);
    expect(input.value).toBe("typed before floating");
    expect(mounts, "floating remounted the pane").toBe(1);
    expect(floatingRoles(storage)).toEqual(["shader"]);
  });

  it("brings the pane back when the window is closed, still without a remount", async () => {
    mounts = 0;
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const child = fakeWindow();
    render(
      <AppShell storage={storage} shaderEditor={<Probe />} openPaneWindow={() => child} />,
    );

    const input = screen.getByTestId("probe") as HTMLInputElement;
    await user.type(input, "survives the round trip");
    await movePaneVia(user, "shader editor", "Float in its own window");

    // The user closes the window: the pane goes back to its home dock, intact.
    await act(child.fireClose);

    expect(document.body.contains(input)).toBe(true);
    expect(zoneElement("bottom").contains(input)).toBe(true);
    expect(input.value).toBe("survives the round trip");
    expect(mounts).toBe(1);
    expect(floatingRoles(storage)).toEqual([]);
  });

  it("docks the pane again rather than stranding it when the popup is blocked", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} openPaneWindow={() => null} />);

    await movePaneVia(user, "shader editor", "Float in its own window");

    expect(floatingRoles(storage)).toEqual([]);
    expect(zoneElement("bottom").contains(screen.getByText("editor slot"))).toBe(true);
  });

  /**
   * B51 / §V334 — the float survives StrictMode's DOUBLE MOUNT.
   *
   * The app runs under `<StrictMode>` (main.tsx), so every newly mounted effect runs
   * mount → cleanup → mount. Two individually-correct decisions collided there: the
   * window is opened by NAME so re-floating focuses rather than stacks, and the close is
   * DEFERRED to a microtask so the dock can adopt the pane back in the same commit. Mount
   * B reuses the window mount A opened, and cleanup A's queued close then killed it —
   * the flash the owner saw.
   *
   * The fake `open` here reuses by name exactly the way the browser does; without that it
   * is not this bug. A single-mount test passes against the broken code, which is why
   * this shipped.
   */
  it("keeps the window mount B adopted when StrictMode's cleanup A fires late", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const byName = new Map<string, ReturnType<typeof fakeWindow>>();
    const requested: string[] = [];
    // What `window.open("", name)` actually does: a live window with that name is
    // REUSED, and only a missing or closed one is created fresh.
    const open = ({ name }: { name: string }) => {
      requested.push(name);
      const existing = byName.get(name);
      if (existing !== undefined && !existing.closed) return existing;
      const created = fakeWindow();
      byName.set(name, created);
      return created;
    };

    render(
      <StrictMode>
        <AppShell storage={storage} shaderEditor={<Probe />} openPaneWindow={open} />
      </StrictMode>,
    );

    const probe = screen.getByTestId("probe");
    await movePaneVia(user, "shader editor", "Float in its own window");
    // The deferred close is a microtask; let it land before asserting.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requested.length, "StrictMode did not double-mount the float").toBeGreaterThan(1);
    // The window is named by the tab's minted KEY (T393): unique per pane instance.
    const child = byName.get(requested[0] ?? "");
    expect(requested[0]).toMatch(/^loom-shader-/);
    expect(child, "no window was opened for the floated pane").toBeDefined();
    expect(child?.closed, "cleanup A closed the window mount B is using").toBe(false);
    // And the pane really is living in it — a window that is merely open is not enough.
    expect(child?.document.body.contains(probe)).toBe(true);
    expect(floatingRoles(storage)).toEqual(["shader"]);
  });
});

/**
 * V19 — everything reachable from the keyboard. The shell is the frame every
 * other track hangs controls on, so its own chrome has to pass first.
 */
describe("V19 — keyboard reachability", () => {
  it("walks the top bar in visual order with Tab", async () => {
    const user = userEvent.setup();
    const noop = () => {};
    render(
      <AppShell
        storage={createMemoryStorage()}
        topBar={<TopBar onPlayPause={noop} onStep={noop} onResetTime={noop} />}
      />,
    );

    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Play" }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Step one frame" }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Reset time" }));
  });

  it("reaches the layout menu and its zone toggles with the keyboard alone", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);

    const trigger = screen.getByRole("button", { name: "Layout" });
    trigger.focus();
    await user.keyboard("{Enter}");

    const toggle = screen.getByRole("button", { name: "Bottom dock" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Save as…" })).toBeDefined();
  });

  it("moves a pane between zones with the keyboard alone (§V19)", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    // Keyboard only, and that includes FRONTING the pane: the move trigger belongs to the
    // active tab, and the bottom dock opens on `examples` since the starter network
    // landed. Arrow-right moves focus AND selection along the strip (see the arrow-key
    // test below), so no pointer is involved in getting there either.
    screen.getByRole("tab", { name: "examples" }).focus();
    await user.keyboard("{ArrowRight}");

    const trigger = screen.getByRole("button", { name: "Move shader editor" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const target = screen.getByRole("button", { name: "Right dock top" });
    target.focus();
    await user.keyboard("{Enter}");

    expect(leafHolding(storage, "shader")).toBe("leaf-right");
  });

  it("moves between dock tabs with the arrow keys", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    screen.getByRole("tab", { name: "shader editor" }).focus();
    await user.keyboard("{ArrowRight}");

    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "problems" }));
    expect(activeRoleOf(storage, "leaf-bottom")).toBe("problems");
  });

  it("keeps focus on a divider so it can be resized from the keyboard", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);

    const separator = screen.getByRole("separator", { name: "Resize bottom dock" });
    separator.focus();
    expect(document.activeElement).toBe(separator);

    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(separator);
  });
});

/**
 * T426 — the right sidebar runs the FULL height of the window.
 *
 * ## What this suite does NOT prove (§V339)
 *
 * jsdom paints nothing and computes no layout, so nothing here can show that the sidebar
 * is taller than it used to be. `getBoundingClientRect` is all zeroes and a "full height"
 * assertion against it would be green on a completely broken shell — that is exactly the
 * failure §B54 shipped for months.
 *
 * What IS checkable here is the STRUCTURE that produces the height: the sidebar is a
 * sibling of the whole work area rather than a child of the row above the bottom dock, so
 * there is nothing in the tree that could cut it short. The pixels are asserted in
 * `src/tests/e2e/layout.spec.ts`, in a real browser, by measuring boxes.
 */
describe("T426 — the right sidebar is a full-height column", () => {
  function panel(id: string): HTMLElement {
    const element = document.querySelector<HTMLElement>(`[data-panel-id="${id}"]`);
    if (element === null) throw new Error(`no ${id} panel rendered`);
    return element;
  }

  it("hangs the sidebar off the ROOT split, not off the row the bottom dock truncates", () => {
    render(<AppShell storage={createMemoryStorage()} />);

    const work = panel("panel-split-columns-a");
    // The bottom dock lives inside the work area…
    expect(work.contains(panel("panel-split-rows-b"))).toBe(true);
    // …and the sidebar does not, which is the whole of T426.
    expect(work.contains(panel("panel-split-columns-b"))).toBe(false);
  });

  it("splits the sidebar horizontally, viewer above inspector", () => {
    render(
      <AppShell
        storage={createMemoryStorage()}
        viewer={<div>viewer slot</div>}
        inspector={<div>inspector slot</div>}
      />,
    );

    expect(zoneElement("right").contains(screen.getByText("viewer slot"))).toBe(true);
    expect(zoneElement("rightBottom").contains(screen.getByText("inspector slot"))).toBe(true);
    // Two sections of one column: both are inside the sidebar panel, stacked.
    expect(panel("panel-split-columns-b").contains(zoneElement("right"))).toBe(true);
    expect(panel("panel-split-columns-b").contains(zoneElement("rightBottom"))).toBe(true);
  });

  it("leaves the bottom region spanning the whole work area, sidebar excluded", () => {
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<div>editor slot</div>} />);
    /*
     * The T426 property, asserted independently of whatever the default puts in the work
     * area (T927 moved the libraries into the bottom region, T1125 moved them back to a
     * left dock, and this held throughout): the bottom region lives INSIDE the work area,
     * so the sidebar it stops short of still runs full height.
     */
    const work = panel("panel-split-columns-a");
    expect(work.contains(zoneElement("bottom"))).toBe(true);
    expect(work.contains(zoneElement("left"))).toBe(true);
    expect(work.contains(panel("panel-split-columns-b"))).toBe(false);
  });

  it("gives the sidebar's own divider a name, so it can be resized from the keyboard", () => {
    render(<AppShell storage={createMemoryStorage()} />);
    const separator = screen.getByRole("separator", { name: "Resize sidebar split" });
    expect(separator.getAttribute("tabindex")).toBe("0");
  });
});

/**
 * T436 — named layouts: save, name, update, restore, delete.
 *
 * The assertion that carries the task is UPDATE ≠ SAVE AS. An "update" that appends is
 * how a layout list becomes forty near-duplicates, so the test that matters is the one
 * counting entries after an update.
 */
describe("T436 — named layouts", () => {
  /** Idempotent: the trigger TOGGLES, and clicking an entry leaves the menu open. */
  async function openMenu(user: ReturnType<typeof userEvent.setup>) {
    if (screen.queryByRole("button", { name: "Save as…" }) !== null) return;
    await user.click(screen.getByRole("button", { name: "Layout" }));
  }

  async function saveAs(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(screen.getByRole("button", { name: "Save as…" }));
    await user.type(screen.getByRole("textbox", { name: "New layout name" }), name);
    await user.click(screen.getByRole("button", { name: "Save" }));
  }

  it("lists the built-in presets, with the default selected on a fresh install", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);
    await openMenu(user);

    expect(screen.getByRole("button", { name: /^Default/ }).getAttribute("aria-current")).toBe(
      "true",
    );
    // T1125: exactly two ship — the patching shell and the playing one. By its exact name:
    // the top bar's Perform MODE toggle is a different control and must not share it (B326).
    expect(screen.getByRole("button", { name: "Perform" })).toBeDefined();
    // T470: Classic is gone.
    expect(screen.queryByRole("button", { name: /^Classic/ })).toBeNull();
  });

  it("T1125 — PERFORM puts the viewer on the work area and the parameters full height", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(
      <AppShell
        storage={storage}
        viewer={<div>viewer slot</div>}
        inspector={<div>inspector slot</div>}
        nodeLibrary={<div>library slot</div>}
      />,
    );

    await openMenu(user);
    await user.click(screen.getByRole("button", { name: "Perform" }));

    /*
     * The distinction the preset is FOR, read back off the shell: in Default the graph is
     * the biggest thing and the output is a sidebar tile; here the viewer has the work
     * area and the inspector has the whole sidebar, because the moment the patch is built
     * the two things you look at are the output and the parameter you are driving.
     */
    expect(zoneElement("center").contains(screen.getByText("viewer slot"))).toBe(true);
    expect(zoneElement("right").contains(screen.getByText("inspector slot"))).toBe(true);
    expect(document.querySelector('[data-pane-leaf="leaf-rightBottom"]')).toBeNull();
    // The graph is MINIMISED, not gone — Loom has no document-level exposed-parameter
    // surface, so the inspector is filled by SELECTING a node, and a Perform layout
    // without a graph would leave its own parameter pane permanently empty.
    expect(leafHolding(storage, "graph")).toBe("leaf-bottom");
    // Build-time surfaces are absent, which is the point of the mode.
    expect(leafHolding(storage, "library")).toBeNull();
    expect(screen.queryByText("library slot")).toBeNull();

    // …and the way back is the row above it. Reversible from the same menu it came from.
    await openMenu(user);
    await user.click(screen.getByRole("button", { name: /^Default/ }));
    expect(leafHolding(storage, "library")).toBe("leaf-left");
    expect(zoneElement("center").contains(screen.getByText("viewer slot"))).toBe(false);
  });

  it("a preset cannot be renamed, updated or deleted — a preset is CODE", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);

    await openMenu(user);
    await user.click(screen.getByRole("button", { name: "Perform" }));
    await openMenu(user);
    // The same rule the Default row has always had, asserted for the row T1125 added:
    // there is no store entry to edit, so the verbs are off.
    for (const verb of ["Update", "Rename", "Delete"]) {
      expect(screen.getByRole("button", { name: verb }).hasAttribute("disabled")).toBe(true);
    }
  });

  it("saves the live arrangement under a name and persists it across a reload", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const { unmount } = render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    await movePaneVia(user, "shader editor", "Centre dock");
    await openMenu(user);
    await saveAs(user, "Shader work");

    expect(readPaneTreeStore(storage).layouts.map((entry) => entry.name)).toEqual(["Shader work"]);

    unmount();
    render(<AppShell storage={storage} />);
    await openMenu(user);
    expect(screen.getByRole("button", { name: /^Shader work/ })).toBeDefined();
  });

  it("UPDATE overwrites the selected layout and does not add a second entry", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    await openMenu(user);
    await saveAs(user, "Mine");
    // Rearrange, then update: the entry changes, the list does not grow.
    await movePaneVia(user, "shader editor", "Left dock");
    await openMenu(user);
    await user.click(screen.getByRole("button", { name: "Update" }));

    const saved = readPaneTreeStore(storage).layouts;
    expect(saved, "Update appended instead of overwriting").toHaveLength(1);
    expect(
      leavesOf(saved[0]!.layout.root)
        .find((leaf) => leaf.id === "leaf-left")
        ?.tabs.map((tab) => tab.role),
    ).toContain("shader");
  });

  it("offers UPDATE only once the live arrangement has actually drifted", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<div>editor slot</div>} />);

    await openMenu(user);
    await saveAs(user, "Mine");
    await openMenu(user);
    // Nothing has changed since the save, so there is nothing to update.
    expect(screen.getByRole("button", { name: "Update" }).hasAttribute("disabled")).toBe(true);

    await user.keyboard("{Escape}");
    await movePaneVia(user, "shader editor", "Left dock");
    await openMenu(user);
    expect(screen.getByRole("button", { name: "Update" }).hasAttribute("disabled")).toBe(false);
  });

  it("cannot update, rename or delete a PRESET — a built-in is never lost", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);
    await openMenu(user);
    await user.click(screen.getByRole("button", { name: /^Default/ }));
    await openMenu(user);

    for (const verb of ["Update", "Rename", "Delete"]) {
      expect(
        screen.getByRole("button", { name: verb }).hasAttribute("disabled"),
        `${verb} is offered for a preset`,
      ).toBe(true);
    }
  });

  it("renames a saved layout in place", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    await openMenu(user);
    await saveAs(user, "First");
    await openMenu(user);
    await user.click(screen.getByRole("button", { name: "Rename" }));
    await user.clear(screen.getByRole("textbox", { name: "Layout name" }));
    await user.type(screen.getByRole("textbox", { name: "Layout name" }), "Second");
    await user.click(screen.getByRole("button", { name: "Rename" }));

    const saved = readPaneTreeStore(storage).layouts;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe("Second");
  });

  it("deletes a saved layout without rearranging the shell", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    await movePaneVia(user, "shader editor", "Left dock");
    await openMenu(user);
    await saveAs(user, "Doomed");
    await openMenu(user);
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(readPaneTreeStore(storage).layouts).toEqual([]);
    // The room is unchanged; only the bookmark went.
    expect(zoneElement("left").contains(screen.getByText("editor slot"))).toBe(true);
  });

  it("restores a saved layout, putting the panes back where that layout had them", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} shaderEditor={<div>editor slot</div>} />);

    await movePaneVia(user, "shader editor", "Left dock");
    await openMenu(user);
    await saveAs(user, "Editor left");
    await movePaneVia(user, "shader editor", "Centre dock");
    expect(zoneElement("center").contains(screen.getByText("editor slot"))).toBe(true);

    await openMenu(user);
    await user.click(screen.getByRole("button", { name: /^Editor left/ }));

    expect(zoneElement("left").contains(screen.getByText("editor slot"))).toBe(true);
  });

});

/**
 * V311 — an existing user's arrangement survives the reshape.
 *
 * This is the migration seen from the shell rather than from the record: the app boots
 * against a v2 entry and what is on screen is what they left there.
 */
describe("V311 — a v2 layout still opens on what the user arranged", () => {
  it("mounts the NEW DEFAULT and keeps a customised v2 arrangement as a named layout", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage({
      "shaderloom.shell.layout.v2": JSON.stringify({
        rows: [50, 50],
        columns: [20, 50, 30],
        zones: {
          left: ["library", "components", "shader"],
          center: ["graph"],
          right: ["inspector", "viewer"],
          bottom: ["problems", "performance", "examples", "agent"],
        },
        active: { left: "shader", center: "graph", right: "viewer", bottom: "problems" },
        floating: [],
      }),
    });

    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    // T466: the app opens on the NEW default — the owner reported twice that they never
    // saw it, because migrating and SELECTING their old arrangement made it unreachable.
    // The editor is where this build puts it, not where v2 left it.
    expect(leafHolding(storage, "shader")).toBe("leaf-bottom");

    // And nothing is lost: their arrangement is a row in the menu, one click away.
    await user.click(screen.getByRole("button", { name: "Layout" }));
    expect(screen.getByRole("button", { name: /^Saved layout/ })).toBeDefined();
    // And v2's own key is gone: it is read once, migrated, and removed. What remains is
    // v5 plus the v3 PROJECTION of it — faithful, because T1125's default is five-zone
    // again (under T927 it was structural and V385 removed the v3 key instead).
    expect(storage.keys().sort()).toEqual([PANE_TREE_STORAGE_KEY, LAYOUT_STORAGE_KEY].sort());
  });
});

/**
 * T405 — two tabs of ONE role are two INSTANCES: each holds its own state, which is
 * what makes a second viewer with its own output picker true by construction rather
 * than by plumbing. The backend side of the claim (two surfaces on one output are two
 * blits of one texture) is pinned in `present-parity.gpu.test.ts`.
 */
describe("T405 — a second pane of one role is its own instance", () => {
  function CounterProbe() {
    const [count, setCount] = useState(0);
    return (
      <button type="button" data-testid="counter" onClick={() => setCount(count + 1)}>
        {`count:${count}`}
      </button>
    );
  }

  it("splitting in a second viewer gives it INDEPENDENT state", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} viewer={<CounterProbe />} />);

    // One viewer to start; bump its counter.
    const first = screen.getByTestId("counter");
    await user.click(first);
    expect(first.textContent).toBe("count:1");

    // Split the right dock and put a SECOND viewer in the fresh leaf.
    const rightLeaf = zoneElement("right");
    await user.click(within(rightLeaf).getByRole("button", { name: "Split or close this pane area" }));
    await user.click(screen.getByRole("button", { name: "Split down" }));
    await user.click(screen.getByRole("button", { name: /^viewer$/ }));

    const counters = screen.getAllByTestId("counter");
    expect(counters).toHaveLength(2);
    // The first kept its state; the second starts fresh — two fibers, two states.
    expect(counters.map((counter) => counter.textContent).sort()).toEqual(["count:0", "count:1"]);

    await user.click(counters.find((counter) => counter.textContent === "count:0") as HTMLElement);
    expect(counters.map((counter) => counter.textContent).sort()).toEqual(["count:1", "count:1"]);
    // Still independent: bumping one did not move the other.
    const [a, b] = screen.getAllByTestId("counter");
    expect(a?.textContent).toBe("count:1");
    expect(b?.textContent).toBe("count:1");
  });
});

/**
 * V340 — the role picker on an EXISTING tab: the pane keeps its identity (place, size,
 * window name), only what it shows changes. The model half is pinned in pane-tree.test;
 * this is the control reaching it.
 */
describe("V340 — a pane can change what it shows without moving", () => {
  it("switching the viewer tab to problems keeps the leaf and the key", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} problems={<div>problems slot</div>} />);

    const rightLeaf = zoneElement("right");
    const before = rightLeaf.querySelector('[data-pane-tab]')?.getAttribute("data-pane-tab");
    await user.click(within(rightLeaf).getByRole("button", { name: "Move viewer" }));
    // T837: the "show instead" role buttons announce their intent now, so a screen reader
    // hears "Show problems here instead" rather than a bare "problems".
    await user.click(screen.getByRole("button", { name: "Show problems here instead" }));

    // Same leaf, same KEY — a different face on the same pane.
    const after = zoneElement("right").querySelector('[data-pane-tab]');
    expect(after?.getAttribute("data-pane-tab")).toBe(before);
    expect(after?.getAttribute("data-pane-role")).toBe("problems");
    // TWO problems panes now exist (the bottom dock's and this one) — legal by design.
    const instances = screen.getAllByText("problems slot");
    expect(instances).toHaveLength(2);
    expect(instances.some((element) => zoneElement("right").contains(element))).toBe(true);
  });
});

/**
 * T835 — the owner: "seems like we currently cant add a new tab to an existing pane,
 * only show instead but not add."
 *
 * `addTab` always worked; it was reachable through ONE control, the EMPTY-pane picker,
 * so a leaf that already had a tab could only SWAP (V340's `assignRole`, which keeps the
 * key). These pin the second door and, just as importantly, that it stayed a SECOND one:
 * adding must not quietly become a swap, and the swap must not start minting keys.
 */
describe("T835 — a pane that already has a tab can gain another", () => {
  /** The minimum `openPaneWindow` contract: a document to move the pane's DOM into. */
  function floatWindow(): PaneWindow {
    return {
      document: document.implementation.createHTMLDocument("floating pane"),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      close: () => undefined,
    };
  }

  it("adds a tab beside the existing one, whose key and role are untouched", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} problems={<div>problems slot</div>} />);

    const before = [...zoneElement("right").querySelectorAll("[data-pane-tab]")].map((tab) =>
      tab.getAttribute("data-pane-tab"),
    );
    expect(before).toHaveLength(1);

    await user.click(within(zoneElement("right")).getByRole("button", { name: "Add a tab to this area" }));
    await user.click(screen.getByRole("button", { name: "Add problems as a new tab" }));

    const after = [...zoneElement("right").querySelectorAll("[data-pane-tab]")];
    expect(after).toHaveLength(2);
    // ADDED, not swapped: the tab that was here keeps its key AND its face (§V340).
    expect(after[0]?.getAttribute("data-pane-tab")).toBe(before[0]);
    expect(after[0]?.getAttribute("data-pane-role")).toBe("viewer");
    expect(after[0]?.getAttribute("aria-selected")).toBe("false");
    // The new one is a fresh key and it is the one you are looking at.
    expect(after[1]?.getAttribute("data-pane-tab")).not.toBe(before[0]);
    expect(after[1]?.getAttribute("data-pane-role")).toBe("problems");
    expect(after[1]?.getAttribute("aria-selected")).toBe("true");
    expect(zoneElement("right").contains(screen.getAllByText("problems slot")[1] ?? null)).toBe(true);

    // And it survives the round trip through storage, not just this render.
    const leaf = findLeaf(readPaneTreeStore(storage).current, "leaf-right");
    expect(leaf?.tabs.map((tab) => tab.role)).toEqual(["viewer", "problems"]);
    expect(leaf?.active).toBe(leaf?.tabs[1]?.key);
  });

  it("leaves the EMPTY-pane picker as the only add control on an empty leaf", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} />);

    await user.click(
      within(zoneElement("right")).getByRole("button", { name: "Split or close this pane area" }),
    );
    await user.click(screen.getByRole("button", { name: "Split down" }));

    const picker = screen.getByTestId(/^leaf-picker-/);
    const emptyLeaf = picker.closest("[data-pane-leaf]") as HTMLElement;
    // One question, asked once: the strip's + would be a second copy of the picker.
    expect(within(emptyLeaf).queryByRole("button", { name: "Add a tab to this area" })).toBeNull();

    await user.click(within(picker).getByRole("button", { name: /^viewer$/ }));

    // The original path still assigns into the empty leaf — and now that it HAS a tab,
    // the + is how it gains a second one.
    const filled = screen.getAllByText("viewer slot")[1]?.closest("[data-pane-leaf]") as HTMLElement;
    expect(filled.querySelectorAll("[data-pane-tab]")).toHaveLength(1);
    expect(within(filled).getByRole("button", { name: "Add a tab to this area" })).toBeDefined();
  });

  it("adds a tab to a leaf whose pane is FLOATED, without unfloating it (§V97)", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    const child = floatWindow();
    render(
      <AppShell
        storage={storage}
        viewer={<div>viewer slot</div>}
        performance={<div>performance slot</div>}
        openPaneWindow={() => child}
      />,
    );

    const viewerSlot = screen.getByText("viewer slot");
    await movePaneVia(user, "viewer", "Float in its own window");
    expect(readPaneTreeStore(storage).current.floating.map((tab) => tab.role)).toEqual(["viewer"]);

    // T705(b): the floated tab STAYS in its leaf, so the strip — and its + — are there.
    const before = zoneElement("right").querySelector("[data-pane-tab]")?.getAttribute("data-pane-tab");
    await user.click(within(zoneElement("right")).getByRole("button", { name: "Add a tab to this area" }));
    await user.click(screen.getByRole("button", { name: "Add performance as a new tab" }));

    const after = [...zoneElement("right").querySelectorAll("[data-pane-tab]")];
    expect(after).toHaveLength(2);
    expect(after[0]?.getAttribute("data-pane-tab")).toBe(before);
    expect(after[1]?.getAttribute("data-pane-role")).toBe("performance");
    // The floated pane is still floated, still the same live DOM in the child window.
    // (Read from the TREE, not the v3 projection: a second tab in a leaf is exactly what
    // makes the layout unprojectable, so the v3 record is cleared by design — §V385.)
    expect(readPaneTreeStore(storage).current.floating.map((tab) => tab.role)).toEqual(["viewer"]);
    expect(child.document.body.contains(viewerSlot)).toBe(true);
  });
});

/**
 * T854 — the owner: "seems like we still cant close a tab in a pane individually."
 *
 * The same shape as T835. `closeTab` shipped and `onCloseTab` was wired, but only into
 * the move menu, which renders for the ACTIVE tab — so a background tab had no route out
 * at all without first being selected. These pin the door, and that it is still a
 * DIFFERENT door from the leaf's "Close area": one takes a tab, the other takes the area
 * and every tab in it (§V340).
 */
describe("T854 — every tab carries its own close", () => {
  it("closes a NON-ACTIVE tab without selecting it first", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    // The bottom leaf holds five tabs. Make one that is NOT first the active one, so
    // "did the click select before closing?" has a visible answer: a close that ran
    // through selection would hand active back to tabs[0] (examples).
    const bottom = zoneElement("bottom");
    await user.click(within(bottom).getByRole("tab", { name: "problems" }));
    expect(findLeaf(readPaneTreeStore(storage).current, "leaf-bottom")?.active).toBe(
      findLeaf(readPaneTreeStore(storage).current, "leaf-bottom")?.tabs[2]?.key,
    );

    await user.click(within(bottom).getByRole("button", { name: "Close examples" }));

    const leaf = findLeaf(readPaneTreeStore(storage).current, "leaf-bottom");
    expect(leaf?.tabs.map((tab) => tab.role)).toEqual(["shader", "problems", "performance", "agent", "timeline", "controls", "terminal"]);
    // Untouched: the tab you were looking at is still the tab you are looking at.
    expect(leaf?.active).toBe(leaf?.tabs[1]?.key);
    expect(within(zoneElement("bottom")).getByRole("tab", { name: "problems" }).getAttribute("aria-selected")).toBe("true");
    expect(within(zoneElement("bottom")).queryByRole("tab", { name: "examples" })).toBeNull();
  });

  it("closing the ACTIVE tab leaves a sensible active tab behind", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} problems={<div>problems slot</div>} />);

    const bottom = zoneElement("bottom");
    expect(within(bottom).getByRole("tab", { name: "examples" }).getAttribute("aria-selected")).toBe("true");
    await user.click(within(bottom).getByRole("button", { name: "Close examples" }));

    // `closeTab`'s own rule, reached through the strip: active falls to the first
    // remaining tab, never to null while tabs remain.
    const leaf = findLeaf(readPaneTreeStore(storage).current, "leaf-bottom");
    expect(leaf?.tabs.map((tab) => tab.role)).toEqual(["shader", "problems", "performance", "agent", "timeline", "controls", "terminal"]);
    expect(leaf?.active).toBe(leaf?.tabs[0]?.key);
    const after = zoneElement("bottom");
    expect(within(after).getByRole("tab", { name: "shader editor" }).getAttribute("aria-selected")).toBe("true");
    expect(after.contains(screen.getByText("editor slot"))).toBe(true);
  });

  it("closing the LAST tab empties the leaf and asks what it should show — it does not close the area", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} />);

    // The right leaf holds exactly one tab, so this is the "only tab" case.
    await user.click(within(zoneElement("right")).getByRole("button", { name: "Close viewer" }));

    // The AREA survives with no tabs — the leaf-stays policy `closeTab` already had,
    // not a second policy invented at the affordance. Closing the leaf is still its own,
    // explicit act, so the × can never strand a user in a vanished pane.
    const leaf = findLeaf(readPaneTreeStore(storage).current, "leaf-right");
    expect(leaf?.tabs).toEqual([]);
    expect(leaf?.active).toBeNull();
    expect(screen.getByTestId("leaf-picker-leaf-right")).toBeDefined();
    expect(screen.queryByText("viewer slot")).toBeNull();
  });

  it("keeps the tab's close and the LEAF's close as two different acts (§V340)", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    /*
     * T927: read on the bottom dock, which is where the multi-tab leaf of the default
     * lives now. The point is unchanged and needs two tabs to make: one × takes ONE tab
     * and the leaf plus its siblings stay.
     */
    await user.click(within(zoneElement("bottom")).getByRole("button", { name: "Close shader editor" }));
    expect(findLeaf(readPaneTreeStore(storage).current, "leaf-bottom")?.tabs.map((tab) => tab.role)).toEqual([
      "examples",
      "problems",
      "performance",
      "agent",
      "timeline",
      "controls",
      "terminal",
    ]);
    expect(document.querySelector('[data-pane-leaf="leaf-bottom"]')).not.toBeNull();

    // "Close area" still takes the whole area with the tabs still in it — unchanged.
    await user.click(
      within(zoneElement("bottom")).getByRole("button", { name: "Split or close this pane area" }),
    );
    await user.click(screen.getByRole("button", { name: "Close area" }));
    expect(findLeaf(readPaneTreeStore(storage).current, "leaf-bottom")).toBeUndefined();
    expect(document.querySelector('[data-pane-leaf="leaf-bottom"]')).toBeNull();
  });
});

/**
 * T486 (V423) — the owner's trap, walked in the shell: close the bottom AREA, then
 * bring it back from the layout menu. A control that lists what is PRESENT cannot
 * restore what is ABSENT, so the menu offers closed ROLES — the possibility space —
 * and restoring one re-splits the area it lived in.
 */
/**
 * T494 — creating an area that DOES NOT EXIST. Both owner reports were one gap through
 * two doors: the menu listed only what existed, and every drop target was a band on an
 * existing leaf, so a closed edge area was gone for good. The menu door is exercised
 * here end to end; the drag door shares the identical tree operation (pinned in
 * pane-tree.test.ts), so the two cannot disagree about ratios or anchors.
 */
describe("T494 — an absent edge area spawns back", () => {
  it("offers no edge rows while all three edges are held (V423)", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);
    await user.click(screen.getByRole("button", { name: "Layout" }));
    expect(screen.queryByRole("button", { name: /^New (left|right|bottom) pane$/ })).toBeNull();
  });

  it("door two: dragging a tab shows the absent edge's drop zone, and dropping spawns the area", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} viewer={<div>viewer slot</div>} />);

    // Make the bottom absent — T927: the whole REGION, both of its columns.
    await closeBottomRegion(user);
    // No strip while nothing drags — drag-only chrome.
    expect(document.querySelector('[data-edge="bottom"]')).toBeNull();

    let carried = "";
    const transfer = {
      setData: (_type: string, value: string) => {
        carried = value;
      },
      getData: () => carried,
      effectAllowed: "",
      dropEffect: "",
    };
    fireEvent.dragStart(screen.getByRole("tab", { name: "viewer" }), { dataTransfer: transfer });

    // Only the ABSENT edge offers itself.
    const strip = document.querySelector<HTMLElement>('[data-edge="bottom"]');
    expect(strip, "no bottom drop zone while a tab is being dragged").not.toBeNull();
    expect(document.querySelector('[data-edge="left"]')).toBeNull();
    fireEvent.drop(strip as HTMLElement, { dataTransfer: transfer });

    // The area exists, holding the dropped tab — the SAME operation the menu row runs.
    expect(document.querySelector('[data-edge="bottom"]')).toBeNull();
    const persisted = readPaneTreeStore(storage);
    const root = persisted.current.root;
    if (root.kind !== "split" || root.direction !== "column") throw new Error("no bottom area spawned");
    const fresh = root.second;
    if (fresh.kind !== "leaf") throw new Error("bottom is not a leaf");
    expect(fresh.tabs.map((tab) => tab.role)).toEqual(["viewer"]);
    expect(screen.getByText("viewer slot")).toBeDefined();
  });

  it("close the bottom area, bring it back empty from the menu, assign it a role", async () => {
    /*
     * T494's own menu row ("bottom area (none) → spawn") is gone and T936 took over its
     * job — the three shell edges ARE the three baseline docks, so the two rows were
     * about to say the same thing twice. The BEHAVIOUR this gate was written for is
     * unchanged and still asserted: an absent area comes back EMPTY, showing the picker,
     * and stops being offered once it exists.
     */
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} />);

    await closeBottomRegion(user);

    await user.click(screen.getByRole("button", { name: "Layout" }));
    // Absent is a STATE of an always-present row now, not a row that comes and goes.
    expect(screen.getByRole("button", { name: "Restore Bottom dock" }).textContent).toBe("absent");
    await user.click(screen.getByRole("button", { name: "Restore Bottom dock" }));

    // A fresh EMPTY leaf spans the bottom: the role picker renders (T406's empty state).
    expect(screen.getByText("What should this pane show?")).toBeDefined();

    /*
     * Reopened IDEMPOTENTLY. The version of this gate before T936 clicked "Layout" here
     * unconditionally and then asserted the spawn row was gone — but clicking the
     * trigger while the menu is open CLOSES it, so it was asserting that a button is
     * absent from a menu nobody can see, which is true of every button. The row is now
     * checked with the menu actually open.
     */
    if (screen.queryByRole("button", { name: "Save as\u2026" }) === null) {
      await user.click(screen.getByRole("button", { name: "Layout" }));
    }
    expect(screen.queryByRole("button", { name: "Restore Bottom dock" })).toBeNull();
    expect(screen.getByRole("button", { name: "Bottom dock" }).textContent).toBe("shown");
  });
});

/**
 * T936 — the layout menu carries the baseline docks ALWAYS, with their status.
 *
 * The owner: "it still only lets us show 3 panes that currently exist instead of always
 * allowing us to bring back or hide any." The cause was two mechanisms with two
 * different meanings of "absent" — the toggle list showed docks the tree HAS, T494's
 * spawn list showed EDGES that are free — and the left dock fell between them: T927 had
 * removed `leaf-left` from the tree, and the graph touching the left edge makes that
 * edge read as held. Neither list could name it.
 *
 * T931 turned that from untidy into urgent: dragging a leaf's last tab out collapses it,
 * so a dock can be destroyed and the only way back was a full reset.
 *
 * ⚑ T1125 put a left dock back in the DEFAULT, so "absent" has to be reached rather than
 * assumed: these DESTROY the dock the T931 way first — drag its last tabs out — which is
 * the situation the row exists for and is now the only one a user can be in.
 */
describe("T936 — every baseline dock is listed, whatever the tree holds", () => {
  async function openLayoutMenu(user: ReturnType<typeof userEvent.setup>) {
    if (screen.queryByRole("button", { name: "Save as\u2026" }) === null) {
      await user.click(screen.getByRole("button", { name: "Layout" }));
    }
  }

  /** T931's one-way door: move both of the left dock's tabs out and the leaf collapses. */
  async function destroyLeftDock(user: ReturnType<typeof userEvent.setup>) {
    await movePaneVia(user, "node library", "Bottom dock");
    await movePaneVia(user, "components", "Bottom dock");
    expect(document.querySelector('[data-pane-leaf="leaf-left"]')).toBeNull();
  }

  it("lists all three baseline docks, and the destroyed one reads ABSENT", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);

    // The stock shell has all three, so all three are ordinary shown/hidden toggles.
    await openLayoutMenu(user);
    for (const name of ["Right dock", "Bottom dock", "Left dock"]) {
      expect(screen.getByRole("button", { name }).textContent).toBe("shown");
    }
    await user.keyboard("{Escape}");

    // Destroy one and the row survives, in the third state. Before T936 it appeared in
    // NEITHER list, which is exactly what the owner was looking at.
    await destroyLeftDock(user);
    await openLayoutMenu(user);
    expect(screen.getByRole("button", { name: "Right dock" }).textContent).toBe("shown");
    expect(screen.getByRole("button", { name: "Bottom dock" }).textContent).toBe("shown");
    expect(screen.getByRole("button", { name: "Restore Left dock" }).textContent).toBe("absent");
  });

  it("restores the left dock BESIDE the graph, empty, with the picker (T853)", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} graphCanvas={<div>canvas slot</div>} />);

    await destroyLeftDock(user);
    await openLayoutMenu(user);
    await user.click(screen.getByRole("button", { name: "Restore Left dock" }));

    const dock = document.querySelector('[data-pane-leaf="leaf-left"]');
    expect(dock, "the left dock was not recreated").not.toBeNull();
    // EMPTY: restoring a DOCK must not reopen a PANE the user moved out of it.
    expect(screen.getByTestId("leaf-picker-leaf-left")).toBeDefined();
    expect(dock?.querySelectorAll('[role="tab"]')).toHaveLength(0);
    // Inside the work area, beside the graph — not wrapped around the whole shell.
    const work = document.querySelector('[data-panel-id="panel-split-columns-a"]');
    expect(work?.contains(dock as Node)).toBe(true);
  });

  it("INSERTS: the panes the user arranged are all still where they were", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(
      <AppShell
        storage={storage}
        shaderEditor={<div>editor slot</div>}
        viewer={<div>viewer slot</div>}
        nodeLibrary={<div>library slot</div>}
      />,
    );
    // Arrange something first, so "restore" has something it could destroy.
    await destroyLeftDock(user);
    await movePaneVia(user, "shader editor", "Centre dock");
    const before = readPaneTreeStore(storage).current;

    await openLayoutMenu(user);
    await user.click(screen.getByRole("button", { name: "Restore Left dock" }));

    // A reset would have put the shader editor back in the bottom dock and dragged the
    // node library back into the left dock — that is the bug this row exists to fix, not
    // to commit.
    expect(zoneElement("center").contains(screen.getByText("editor slot"))).toBe(true);
    expect(zoneElement("bottom").contains(screen.getByText("library slot"))).toBe(true);
    expect(zoneElement("right").contains(screen.getByText("viewer slot"))).toBe(true);
    const after = readPaneTreeStore(storage).current;
    expect(allTabs(after).map((tab) => tab.key).sort()).toEqual(
      allTabs(before).map((tab) => tab.key).sort(),
    );
  });

  it("closes T931's one-way door: destroy a dock by dragging, get it back from the menu", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} viewer={<div>viewer slot</div>} />);

    // The exact sequence: drag the sidebar's tabs away until its leaves collapse.
    for (const name of ["viewer", "inspector"]) {
      let carried = "";
      const transfer = {
        setData: (_type: string, value: string) => {
          carried = value;
        },
        getData: () => carried,
        effectAllowed: "",
        dropEffect: "",
      };
      fireEvent.dragStart(screen.getByRole("tab", { name }), { dataTransfer: transfer });
      fireEvent.drop(
        document.querySelector('[data-pane-leaf="leaf-bottom"] [data-drop-slot="0"]') as HTMLElement,
        { dataTransfer: transfer },
      );
    }
    expect(document.querySelector('[data-pane-leaf="leaf-right"]')).toBeNull();
    expect(document.querySelector('[data-pane-leaf="leaf-rightBottom"]')).toBeNull();

    await openLayoutMenu(user);
    await user.click(screen.getByRole("button", { name: "Restore Right dock" }));

    expect(document.querySelector('[data-pane-leaf="leaf-right"]')).not.toBeNull();
    // …and the panes they dragged away stayed where they put them.
    expect(zoneElement("bottom").contains(screen.getByText("viewer slot"))).toBe(true);
  });

  it("a restored dock is COLLAPSIBLE at once — not on the next reload", async () => {
    const user = userEvent.setup();
    render(<AppShell storage={createMemoryStorage()} />);

    await destroyLeftDock(user);
    await openLayoutMenu(user);
    await user.click(screen.getByRole("button", { name: "Restore Left dock" }));
    await openLayoutMenu(user);

    // The row has flipped from the restore action to the ordinary shown/hidden toggle:
    // §V399 says every shell panel is collapsible, and a freshly inserted one is a shell
    // panel. Its id has to be in COLLAPSIBLE_IDS for the panel to accept a handle at all.
    const toggle = screen.getByRole("button", { name: "Left dock" });
    expect(toggle.textContent).toBe("shown");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("T486 — a closed area comes back through the layout menu", () => {
  it("close every bottom tab's area, restore the shader from the menu, the bar returns", async () => {
    const user = userEvent.setup();
    const storage = createMemoryStorage();
    render(<AppShell storage={storage} shaderEditor={<div>editor slot</div>} />);

    // Close the bottom area from its own menu.
    const bottom = zoneElement("bottom");
    await user.click(within(bottom).getByRole("button", { name: "Split or close this pane area" }));
    await user.click(screen.getByRole("button", { name: "Close area" }));
    expect(document.querySelector('[data-pane-leaf="leaf-bottom"]')).toBeNull();
    expect(screen.queryByText("editor slot")).toBeNull();

    // The layout menu offers the closed roles — and ONLY the closed ones.
    await user.click(screen.getByRole("button", { name: "Layout" }));
    expect(screen.queryByRole("button", { name: "Restore graph" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Restore shader editor" }));

    // A fresh bottom area exists again, holding a live shader editor.
    const restored = document.querySelector('[data-pane-leaf^="leaf-"] [data-pane-role="shader"]');
    expect(restored).not.toBeNull();
    expect(screen.getByText("editor slot")).toBeDefined();
    // And it persisted: a reload reads the restored arrangement back.
    const persisted = readPaneTreeStore(storage);
    let hasShader = false;
    const walk = (node: (typeof persisted.current)["root"]): void => {
      if (node.kind === "leaf") {
        hasShader ||= node.tabs.some((tab) => tab.role === "shader");
        return;
      }
      walk(node.first);
      walk(node.second);
    };
    walk(persisted.current.root);
    expect(hasShader).toBe(true);
  });
});

/**
 * T1125 (§V813, §V311) — CHANGING THE DEFAULT MUST NOT TOUCH ANYBODY'S STORED LAYOUT.
 *
 * The one thing in this change that could annoy an existing user badly. Layouts persist
 * under `shaderloom.shell.layouts.v5`, and the only doors to a new default are a FRESH
 * profile and `layout.reset` / the menu's "Default" row. A migration would be the bug:
 * somebody who spent an evening arranging their shell does not want it rearranged because
 * we changed our minds about where the node library goes.
 *
 * The fixture is the literal record a profile that used the app during T927/T932 still
 * has in `localStorage` — the arrangement this task replaces — because "an arbitrary tree
 * round-trips" is a weaker statement than "the arrangement we just abandoned survives".
 */
const T932_STORED_TREE = {
  root: {
    kind: "split",
    id: "split-columns",
    direction: "row",
    ratio: 61, // dragged by the user, so this is THEIRS and not any default
    first: {
      kind: "split",
      id: "split-rows",
      direction: "column",
      ratio: 72,
      first: { kind: "leaf", id: "leaf-center", tabs: [{ key: "graph-1", role: "graph" }], active: "graph-1" },
      second: {
        kind: "split",
        id: "split-bottom",
        direction: "row",
        ratio: 50,
        first: {
          kind: "leaf",
          id: "leaf-bottom",
          tabs: [
            { key: "examples-5", role: "examples" },
            { key: "shader-2", role: "shader" },
            { key: "problems-3", role: "problems" },
            { key: "performance-4", role: "performance" },
            { key: "agent-6", role: "agent" },
          ],
          active: "shader-2",
        },
        second: {
          kind: "leaf",
          id: "leaf-libraries",
          tabs: [
            { key: "library-7", role: "library" },
            { key: "components-8", role: "components" },
          ],
          active: "components-8",
        },
      },
    },
    second: {
      kind: "split",
      id: "split-right",
      direction: "column",
      ratio: 50,
      first: { kind: "leaf", id: "leaf-right", tabs: [{ key: "viewer-9", role: "viewer" }], active: "viewer-9" },
      second: {
        kind: "leaf",
        id: "leaf-rightBottom",
        tabs: [{ key: "inspector-10", role: "inspector" }],
        active: "inspector-10",
      },
    },
  },
  floating: [],
  nextKey: 11,
} as const;

describe("T1125 — a stored layout is UNTOUCHED by the new default", () => {
  const storedRecord = (currentId: string | null) =>
    JSON.stringify({ version: 5, current: T932_STORED_TREE, currentId, layouts: [] });

  it("boots the arrangement the user left, not the new default", () => {
    const storage = createMemoryStorage({ [PANE_TREE_STORAGE_KEY]: storedRecord(null) });
    render(<AppShell storage={storage} nodeLibrary={<div>library slot</div>} />);

    // Their library column is still a library column, still open on COMPONENTS, and the
    // left dock the new default ships is nowhere on screen.
    expect(document.querySelector('[data-pane-leaf="leaf-libraries"]')).not.toBeNull();
    expect(document.querySelector('[data-pane-leaf="leaf-left"]')).toBeNull();
    expect(activeRoleOf(storage, "leaf-libraries")).toBe("components");
    expect(activeRoleOf(storage, "leaf-bottom")).toBe("shader");
    // Including the divider they dragged: 61, not the default's 74.
    expect((readPaneTreeStore(storage).current.root as { ratio: number }).ratio).toBe(61);
  });

  it("does not REWRITE it either — the stored bytes survive a mount", () => {
    // Not the same statement: a shell that mounted their tree and then persisted a
    // "repaired" version of it would pass the test above and still lose their layout on
    // the reload after next.
    const before = storedRecord(null);
    const storage = createMemoryStorage({ [PANE_TREE_STORAGE_KEY]: before });
    render(<AppShell storage={storage} />);
    expect(storage.getItem(PANE_TREE_STORAGE_KEY)).toBe(before);
  });

  it("even for a profile sitting ON the preset whose arrangement changed", () => {
    /*
     * The scariest case, and the one a naive "the default moved, so move them" would
     * break: `currentId` says `preset:default`, and the Default preset is now a different
     * arrangement than the one they are looking at. The furniture wins — the selection is
     * a bookmark, not an instruction — and the menu says "modified" rather than silently
     * rearranging the room (T470/T589's rule, arriving at a changed preset).
     */
    const storage = createMemoryStorage({ [PANE_TREE_STORAGE_KEY]: storedRecord(DEFAULT_LAYOUT_ID) });
    render(<AppShell storage={storage} />);

    expect(document.querySelector('[data-pane-leaf="leaf-libraries"]')).not.toBeNull();
    expect(document.querySelector('[data-pane-leaf="leaf-left"]')).toBeNull();
    expect(readPaneTreeStore(storage).current).toEqual(T932_STORED_TREE);
  });

  it("…and the DOOR to the new default is the menu's own Default row", () => {
    // The counterpart, and what makes the three gates above a choice rather than a trap:
    // the new arrangement is one click away, on demand, from the layout the user has.
    const storage = createMemoryStorage({ [PANE_TREE_STORAGE_KEY]: storedRecord(null) });
    render(<AppShell storage={storage} />);

    fireEvent.click(screen.getByRole("button", { name: "Layout" }));
    fireEvent.click(screen.getByRole("button", { name: /^Default/ }));

    expect(leafHolding(storage, "library")).toBe("leaf-left");
    expect(document.querySelector('[data-pane-leaf="leaf-libraries"]')).toBeNull();
  });
});
