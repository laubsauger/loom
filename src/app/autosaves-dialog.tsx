import { useEffect, useState } from "react";

import type { SnapshotMeta } from "@domain/project/index.ts";
import { Button } from "@ui/primitives/button.tsx";
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from "@ui/primitives/dialog.tsx";
import styles from "./autosaves-dialog.module.css";

export interface AutosavesDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Every snapshot kept for the open project, newest first (`AutosaveWiring.snapshots`). */
  readonly list: () => Promise<readonly SnapshotMeta[]>;
  /** Opens that snapshot in place of the open project. */
  readonly onOpenSnapshot: (key: string) => void;
}

/**
 * T1884b — THE AUTOSAVES OF THE OPEN PROJECT, each one openable.
 *
 * The launch prompt offers the newest snapshot once. Dismissed, it was gone in practice:
 * the next edit wrote a newer snapshot (the open document), and the one from the night
 * before, still in storage, had no door. This lists what the ring holds: the last twenty
 * writes and one kept every ten minutes.
 */
export function AutosavesDialog({ open, onOpenChange, list, onOpenSnapshot }: AutosavesDialogProps) {
  const [snapshots, setSnapshots] = useState<readonly SnapshotMeta[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSnapshots(null);
    setFailure(null);
    list().then(
      (found) => {
        if (!cancelled) setSnapshots(found);
      },
      (error: unknown) => {
        if (!cancelled) setFailure(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, list]);

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="autosaves-dialog" aria-describedby="autosaves-description">
        <DialogTitle>Autosaves</DialogTitle>
        <DialogDescription id="autosaves-description">
          Snapshots of this project kept on this computer. Opening one replaces the open project.
        </DialogDescription>
        {failure !== null ? (
          <p className={styles.note}>The autosaves could not be read: {failure}</p>
        ) : snapshots === null ? (
          <p className={styles.note}>Reading…</p>
        ) : snapshots.length === 0 ? (
          <p className={styles.note}>No autosave of this project is stored yet.</p>
        ) : (
          <ul className={styles.list} aria-label="Autosaves, newest first">
            {snapshots.map((snapshot) => (
              <li key={snapshot.key}>
                <Button
                  className={styles.row}
                  onClick={() => {
                    onOpenChange(false);
                    onOpenSnapshot(snapshot.key);
                  }}
                >
                  <span>{new Date(snapshot.savedAt).toLocaleString()}</span>
                  <span className={styles.revision}>revision {snapshot.revision}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </DialogRoot>
  );
}
