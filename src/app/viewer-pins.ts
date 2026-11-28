import { defaultLayoutStorage, readJson } from "./layout-storage.ts";
import type { LayoutStorage } from "./layout-storage.ts";
import type { PaneKey } from "./pane-tree.ts";

/**
 * Which output each viewer TAB shows, remembered per PROJECT (§T1865b).
 *
 * The owner, using the app: "our layouts are not saving the node outputs pulled into the
 * different viewers; it reopens with all of them pointing to output1:$target". The pin was
 * component state in `ViewerPane`, and the stored pane tree holds `{key, role}` per tab and
 * nothing else, so a reload returned every viewer to the declared sink.
 *
 * It lives in local storage BESIDE the layout, not in the `.loom.json` (§V18: how the
 * panes are arranged is the person's, not the document's), and not inside the layout record
 * either: a pin names a node, and a node belongs to one project, while the arrangement is
 * shared by every project this browser opens.
 *
 * ## What "a project" is here
 *
 * `projectId` AND the project's name. The id alone is not enough: every shipped example is
 * restamped to the browser's own id when it is opened (`exampleProjectText`), and so is
 * every new project, so E2 and E24 arrive under ONE id while sharing eleven node ids. Keyed
 * on the id, a pin made in one would bind itself in the other, which is B106 through a
 * different door (§T726). `documentIdentity` cannot be the key at all: it is minted per
 * load and does not survive a reopen, which is the case this exists for.
 *
 * ## Two windows
 *
 * Every write re-reads the record and changes ONE entry, so two windows sharing this
 * storage cannot erase each other's pins; nothing listens for the other window's writes, so
 * neither moves the other's picture. Two windows showing the same project and the same tab
 * key share that one entry: the last pick is what the next open restores.
 */

// §V813: the `shaderloom` prefix is a STORAGE ADDRESS, not a name — kept so it sits beside the layout keys it belongs with (§T899).
export const VIEWER_PINS_STORAGE_KEY = "shaderloom.shell.viewerPins.v1";

/** Projects remembered. The oldest written is dropped beyond this. */
export const VIEWER_PIN_PROJECT_CAP = 24;

/** Tabs remembered per project. A layout restore can leave entries no close removed. */
export const VIEWER_PIN_TAB_CAP = 16;

interface ProjectPins {
  readonly project: string;
  /** Pane key → `${nodeId}:${portId}`. */
  readonly pins: Readonly<Record<PaneKey, string>>;
}

/** The storage address of one project: its file id and its name (see the note above). */
export function viewerPinProject(project: { readonly projectId: string; readonly name: string }): string {
  return JSON.stringify([project.projectId, project.name]);
}

/** Oldest first; a write moves its project to the end. Never throws on a corrupt record. */
function readProjects(storage: LayoutStorage): ProjectPins[] {
  const parsed = readJson(storage, VIEWER_PINS_STORAGE_KEY);
  if (typeof parsed !== "object" || parsed === null) return [];
  const list = (parsed as Record<string, unknown>)["projects"];
  if (!Array.isArray(list)) return [];
  const projects: ProjectPins[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const project = record["project"];
    const rawPins = record["pins"];
    if (typeof project !== "string" || typeof rawPins !== "object" || rawPins === null) continue;
    if (projects.some((known) => known.project === project)) continue;
    const pins: Record<PaneKey, string> = {};
    for (const [key, value] of Object.entries(rawPins as Record<string, unknown>)) {
      if (typeof value === "string" && value !== "") pins[key] = value;
    }
    if (Object.keys(pins).length > 0) projects.push({ project, pins });
  }
  return projects;
}

function writeProjects(storage: LayoutStorage, projects: readonly ProjectPins[]): void {
  try {
    if (projects.length === 0) {
      storage.removeItem(VIEWER_PINS_STORAGE_KEY);
      return;
    }
    storage.setItem(VIEWER_PINS_STORAGE_KEY, JSON.stringify({ version: 1, projects }));
  } catch {
    // Quota or a blocked store: a remembered pin is a convenience, as the layout is.
  }
}

/** The output this tab was last pointed at in this project, or null. */
export function readViewerPin(
  project: string,
  paneKey: PaneKey,
  storage: LayoutStorage | null = defaultLayoutStorage(),
): string | null {
  if (!storage) return null;
  return readProjects(storage).find((entry) => entry.project === project)?.pins[paneKey] ?? null;
}

/** Remember (or, with null, forget) what one tab shows in one project. */
export function writeViewerPin(
  project: string,
  paneKey: PaneKey,
  output: string | null,
  storage: LayoutStorage | null = defaultLayoutStorage(),
): void {
  if (!storage) return;
  const projects = readProjects(storage);
  const existing = projects.find((entry) => entry.project === project);
  const pins: Record<PaneKey, string> = { ...(existing?.pins ?? {}) };
  // Re-inserted so the newest pick is last, which is what the tab cap keeps.
  delete pins[paneKey];
  if (output !== null) pins[paneKey] = output;
  const kept = Object.fromEntries(Object.entries(pins).slice(-VIEWER_PIN_TAB_CAP));
  const others = projects.filter((entry) => entry.project !== project);
  const next = Object.keys(kept).length === 0 ? others : [...others, { project, pins: kept }];
  writeProjects(storage, next.slice(-VIEWER_PIN_PROJECT_CAP));
}

/** A closed viewer tab is forgotten in every project: its key may be minted again. */
export function forgetViewerPins(
  paneKeys: readonly PaneKey[],
  storage: LayoutStorage | null = defaultLayoutStorage(),
): void {
  if (!storage || paneKeys.length === 0) return;
  const projects = readProjects(storage);
  if (!projects.some((entry) => paneKeys.some((key) => key in entry.pins))) return;
  writeProjects(
    storage,
    projects.flatMap((entry) => {
      const pins = Object.fromEntries(Object.entries(entry.pins).filter(([key]) => !paneKeys.includes(key)));
      return Object.keys(pins).length === 0 ? [] : [{ project: entry.project, pins }];
    }),
  );
}
