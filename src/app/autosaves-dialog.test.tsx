// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import type { SnapshotMeta } from "@domain/project/index.ts";
import { AutosavesDialog } from "./autosaves-dialog.tsx";

afterEach(cleanup);

const meta = (key: string, revision: number, savedAt: number): SnapshotMeta => ({ key, revision, savedAt, pinned: false });

it("offers every stored snapshot, not only the newest, and opens the one chosen (T1884b)", async () => {
  // The case that lost a night's work from sight: the newest snapshot is the open document,
  // and the one worth having is older.
  const list = vi.fn(async () => [meta("today", 2059, 2_000_000), meta("last-night", 2360, 1_000_000)]);
  const onOpenSnapshot = vi.fn();
  const onOpenChange = vi.fn();
  render(<AutosavesDialog open onOpenChange={onOpenChange} list={list} onOpenSnapshot={onOpenSnapshot} />);

  const older = await screen.findByRole("button", { name: /revision 2360/ });
  expect(screen.getByRole("button", { name: /revision 2059/ })).toBeTruthy();
  fireEvent.click(older);

  expect(onOpenSnapshot).toHaveBeenCalledWith("last-night");
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("says so when nothing is stored, and when the store cannot be read", async () => {
  const { rerender } = render(<AutosavesDialog open onOpenChange={vi.fn()} list={async () => []} onOpenSnapshot={vi.fn()} />);
  expect(await screen.findByText("No autosave of this project is stored yet.")).toBeTruthy();

  const broken = async (): Promise<readonly SnapshotMeta[]> => {
    throw new Error("storage is blocked");
  };
  rerender(<AutosavesDialog open onOpenChange={vi.fn()} list={broken} onOpenSnapshot={vi.fn()} />);
  expect(await screen.findByText(/could not be read: storage is blocked/)).toBeTruthy();
});
