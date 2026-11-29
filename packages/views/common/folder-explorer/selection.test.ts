// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { createFolderExplorerSelection } from "./selection";

type Row = { key: string; entryId: string | null };
const getEntryId = (row: Row) => row.entryId;

describe("createFolderExplorerSelection", () => {
  it("deduplicates repeated entities and excludes non-entry rows", () => {
    const rows: Row[] = [
      { key: "folder-a", entryId: null },
      { key: "entry-a-one", entryId: "one" },
      { key: "entry-b-one", entryId: "one" },
      { key: "entry-root-two", entryId: "two" },
    ];
    const selection = createFolderExplorerSelection({
      rows,
      selectedIds: new Set(["one"]),
      onChange: vi.fn(),
      getEntryId,
    });
    expect([...selection.selectedIds].sort()).toEqual(["entry-a-one", "entry-b-one"]);
    expect(selection.isSelectable?.(rows[0]!)).toBe(false);

    const onChange = vi.fn();
    const next = createFolderExplorerSelection({
      rows,
      selectedIds: new Set(),
      onChange,
      getEntryId,
    });
    next.onChange(new Set(rows.filter((row) => row.entryId).map((row) => row.key)));
    expect(onChange).toHaveBeenCalledWith(new Set(["one", "two"]));
  });

  it("preserves hidden selections for partial changes and clears all on an empty projection", () => {
    const rows: Row[] = [
      { key: "entry-flat-one", entryId: "one" },
      { key: "entry-root-two", entryId: "two" },
    ];
    const onChange = vi.fn();
    const selection = createFolderExplorerSelection({
      rows,
      selectedIds: new Set(["hidden", "one", "two"]),
      onChange,
      getEntryId,
    });
    selection.onChange(new Set(["entry-root-two"]));
    expect(onChange).toHaveBeenCalledWith(new Set(["hidden", "two"]));

    onChange.mockClear();
    selection.onChange(new Set());
    expect(onChange).toHaveBeenCalledWith(new Set());
  });
});
