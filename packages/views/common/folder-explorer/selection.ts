import type { CollectionSelection } from "../../layout/collection-list";

/** Project stable entity selection onto parent-scoped visible row keys. */
export function createFolderExplorerSelection<R extends { key: string }>({
  rows,
  selectedIds,
  onChange,
  getEntryId,
}: {
  rows: readonly R[];
  selectedIds: ReadonlySet<string>;
  onChange: (next: ReadonlySet<string>) => void;
  getEntryId: (row: R) => string | null;
}): CollectionSelection<R> {
  const entryIdByRowKey = new Map<string, string>();
  const selectedRowKeys = new Set<string>();
  for (const row of rows) {
    const entryId = getEntryId(row);
    if (entryId === null) continue;
    entryIdByRowKey.set(row.key, entryId);
    if (selectedIds.has(entryId)) selectedRowKeys.add(row.key);
  }
  return {
    selectedIds: selectedRowKeys,
    onChange: (nextRowKeys) => {
      if (nextRowKeys.size === 0) {
        onChange(new Set());
        return;
      }
      const nextSelectedIds = new Set(selectedIds);
      for (const [rowKey, entryId] of entryIdByRowKey) {
        const wasSelected = selectedRowKeys.has(rowKey);
        const isSelected = nextRowKeys.has(rowKey);
        if (wasSelected === isSelected) continue;
        if (isSelected) nextSelectedIds.add(entryId);
        else nextSelectedIds.delete(entryId);
      }
      onChange(nextSelectedIds);
    },
    isSelectable: (row) => getEntryId(row) !== null,
  };
}
