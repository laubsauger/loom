import { findRestoreCandidate } from "@domain/project/index.ts";
import type { SnapshotRecord, SnapshotStore } from "@domain/project/index.ts";

/**
 * WHAT THIS PAGE SESSION HAD OPEN — so a reload of the same session reopens it (§T1872b).
 *
 * The report: while engine files were edited, the dev server reloaded the page three times
 * in one day and each time the app came back on an empty project. The open document, its
 * file name and the unsaved edits were gone from view, although the autosave held them.
 *
 * Two things were missing, and neither is a second place for documents to live:
 *
 *  1. A POINTER, in `sessionStorage`: which project id was open, since when, under which
 *     file name, dirty or not, paused or not. No document bytes. `sessionStorage` is the
 *     platform's own definition of "the same page session": it survives a reload of the
 *     tab (a dev full reload, a renderer reload in the desktop app) and does not survive
 *     the tab or the app closing, so a cold start never sees it and keeps today's boot
 *     ladder (`use-starter-project.ts`: an autosave is OFFERED, then where the user was,
 *     then the starter).
 *
 *  2. THE BYTES OF A DOCUMENT NOBODY EDITED YET. Autosave writes from a committed mutation
 *     only, on purpose (§T1123: a document autosaved because it was OPENED becomes the
 *     user's work on the next boot). So a file opened and not edited had no snapshot, and
 *     the bytes of a file from disk exist nowhere else. They go into the SAME snapshot
 *     store, written by the same serializer, under one slot no boot looks in
 *     (`SESSION_SLOT`), keyed by the session. It cannot become anybody's work: only the
 *     session that wrote it holds the pointer that names it.
 *
 * Edits made after the open are the autosave's, unchanged: the newest snapshot of the
 * pointer's project id written SINCE the document was opened wins over the at-open bytes.
 */

/** `sessionStorage` key. Named after the product (§V813 covers only the older addresses). */
export const SESSION_POINTER_KEY = "loom.session.open.v1";

/** The snapshot store's project-id slot for at-open bytes. No project id can equal it. */
export const SESSION_SLOT = "@session";

/** At-open bytes of sessions that never came back are dropped after this long. */
const SESSION_SLOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface SessionPointer {
  /** This page session's own id: the key of its at-open bytes in `SESSION_SLOT`. */
  readonly session: string;
  readonly projectId: string;
  /** When the open document was opened (or the page booted on it). */
  readonly openedAt: number;
  /** At-open bytes were written for this document (a deliberate open, not a boot's own). */
  readonly snapshot: boolean;
  /** The file name the top bar showed. A name only: no build of the app holds a handle. */
  readonly fileName: string | null;
  readonly dirty: boolean;
  /** The transport was paused by hand, at this frame. Null while playing. */
  readonly pausedAt: number | null;
}

export interface SessionArea {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultSessionArea(): SessionArea | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    // Blocked storage reads as "no session memory": a reload then boots as a cold start.
    return null;
  }
}

export function readSessionPointer(area: SessionArea | null): SessionPointer | null {
  try {
    const raw = area?.getItem(SESSION_POINTER_KEY) ?? null;
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<SessionPointer> | null;
    if (
      value === null ||
      typeof value.session !== "string" ||
      typeof value.projectId !== "string" ||
      typeof value.openedAt !== "number"
    ) {
      return null;
    }
    return {
      session: value.session,
      projectId: value.projectId,
      openedAt: value.openedAt,
      snapshot: value.snapshot === true,
      fileName: typeof value.fileName === "string" ? value.fileName : null,
      dirty: value.dirty === true,
      pausedAt: typeof value.pausedAt === "number" ? value.pausedAt : null,
    };
  } catch {
    return null;
  }
}

export function writeSessionPointer(area: SessionArea | null, pointer: SessionPointer): void {
  try {
    area?.setItem(SESSION_POINTER_KEY, JSON.stringify(pointer));
  } catch {
    // Quota or a blocked store: the next reload boots cold. Never a reason to fail an edit.
  }
}

/**
 * The at-open bytes of the document this session just opened. One record per session,
 * overwritten by the next open; records of sessions long gone are dropped on the way.
 */
export async function writeSessionSnapshot(
  store: SnapshotStore,
  input: { session: string; openedAt: number; revision: number; body: string },
): Promise<void> {
  await store.put({
    projectId: SESSION_SLOT,
    key: input.session,
    revision: input.revision,
    savedAt: input.openedAt,
    pinned: false,
    body: input.body,
  });
  for (const meta of await store.list(SESSION_SLOT)) {
    if (meta.key !== input.session && meta.savedAt < input.openedAt - SESSION_SLOT_MAX_AGE_MS) {
      await store.delete(SESSION_SLOT, meta.key);
    }
  }
}

export interface SessionRestore {
  readonly record: SnapshotRecord;
  /** `autosave`: edits made since the open. `open`: the document as it was opened. */
  readonly source: "autosave" | "open";
}

/**
 * What the pointer's document looks like NOW: the newest autosave of its project written
 * since it was opened, else its at-open bytes, else nothing (a boot's own document nobody
 * edited, or File → New: the ordinary boot reproduces both).
 */
export async function findSessionRestore(
  store: SnapshotStore,
  pointer: SessionPointer,
): Promise<SessionRestore | undefined> {
  const edited = await findRestoreCandidate(store, pointer.projectId);
  if (edited !== undefined && edited.meta.savedAt >= pointer.openedAt) {
    return { record: edited.record, source: "autosave" };
  }
  if (!pointer.snapshot) return undefined;
  const opened = await store.get(SESSION_SLOT, pointer.session);
  // The slot holds one record per session; one from an earlier open is not this document.
  if (opened === undefined || opened.savedAt !== pointer.openedAt) return undefined;
  return { record: opened, source: "open" };
}
