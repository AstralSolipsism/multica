export interface FolderExplorerFolder {
  id: string;
  parentId: string | null;
  name: string;
  managed: boolean;
}

export interface FolderExplorerEntry {
  id: string;
  folderIds: readonly string[];
}

export function folderExplorerMap<F extends FolderExplorerFolder>(
  folders: readonly F[],
): ReadonlyMap<string, F> {
  return new Map(folders.map((folder) => [folder.id, folder]));
}

export function folderPath<F extends FolderExplorerFolder>(
  folders: readonly F[],
  folderId: string,
): F[] {
  const byId = folderExplorerMap(folders);
  const path: F[] = [];
  const visited = new Set<string>();
  let current = byId.get(folderId);
  while (current && !visited.has(current.id)) {
    path.unshift(current);
    visited.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path;
}

export function folderPathLabel<F extends FolderExplorerFolder>(
  folders: readonly F[],
  folderId: string,
): string {
  return folderPath(folders, folderId)
    .map((folder) => folder.name)
    .join(" / ");
}

export function sortFoldersByPath<F extends FolderExplorerFolder>(
  folders: readonly F[],
  candidates: readonly F[],
): F[] {
  return candidates
    .slice()
    .sort((a, b) =>
      folderPathLabel(folders, a.id).localeCompare(folderPathLabel(folders, b.id)),
    );
}

/** Cycle-free folder destinations for either adjacency shape used by callers. */
export function folderMoveCandidates<F extends { id: string }>(
  folders: readonly F[],
  movingId: string,
  parentId: (folder: F) => string | null,
  isDestination: (folder: F) => boolean,
): F[] {
  const byParent = new Map<string | null, F[]>();
  for (const folder of folders) {
    const parent = parentId(folder);
    const siblings = byParent.get(parent) ?? [];
    siblings.push(folder);
    byParent.set(parent, siblings);
  }
  const excluded = new Set<string>();
  const walk = (id: string) => {
    if (excluded.has(id)) return;
    excluded.add(id);
    for (const child of byParent.get(id) ?? []) walk(child.id);
  };
  if (folders.some((folder) => folder.id === movingId)) walk(movingId);
  return folders.filter((folder) => isDestination(folder) && !excluded.has(folder.id));
}

export function entryPathHints(
  folders: readonly FolderExplorerFolder[],
  entry: FolderExplorerEntry,
): string[] {
  return [...new Set(
    entry.folderIds
      .map((folderId) => folderPathLabel(folders, folderId))
      .filter((path) => path.length > 0),
  )].sort((a, b) => a.localeCompare(b));
}

export function folderEntryCounts(
  folders: readonly FolderExplorerFolder[],
  entries: readonly FolderExplorerEntry[],
): ReadonlyMap<string, number> {
  return new Map([...folderEntryIds(folders, entries)].map(([folderId, ids]) => [folderId, ids.size]));
}

/** Deduplicated subtree membership, shared by counts and member previews. */
export function folderEntryIds(
  folders: readonly FolderExplorerFolder[],
  entries: readonly FolderExplorerEntry[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const byId = folderExplorerMap(folders);
  const subtreeEntries = new Map<string, Set<string>>(
    folders.map((folder) => [folder.id, new Set<string>()]),
  );
  for (const entry of entries) {
    for (const folderId of new Set(entry.folderIds)) {
      const visited = new Set<string>();
      let current = byId.get(folderId);
      while (current && !visited.has(current.id)) {
        subtreeEntries.get(current.id)?.add(entry.id);
        visited.add(current.id);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
    }
  }
  return subtreeEntries;
}

export type FlattenedFolderExplorerRow<F, E> =
  | {
      kind: "folder";
      key: string;
      folder: F;
      parentFolderId: string | null;
      depth: number;
    }
  | {
      kind: "entry";
      key: string;
      entry: E;
      parentFolderId: string | null;
      depth: number;
    };

export function flattenFolderExplorerRows<
  F extends FolderExplorerFolder,
  E extends FolderExplorerEntry,
>({
  folders,
  entries,
  expandedFolderIds,
  entryKey = (entry) => entry.id,
  entryKeyPrefix = "entry",
}: {
  folders: readonly F[];
  entries: readonly E[];
  expandedFolderIds: ReadonlySet<string>;
  entryKey?: (entry: E) => string;
  entryKeyPrefix?: string;
}): FlattenedFolderExplorerRow<F, E>[] {
  const rows: FlattenedFolderExplorerRow<F, E>[] = [];
  const byId = folderExplorerMap(folders);
  const childrenByParent = new Map<string | null, F[]>();
  const entriesByFolder = new Map<string | null, E[]>();
  for (const folder of folders) {
    const parentId = folder.parentId !== null && byId.has(folder.parentId)
      ? folder.parentId
      : null;
    const siblings = childrenByParent.get(parentId) ?? [];
    siblings.push(folder);
    childrenByParent.set(parentId, siblings);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => a.name.localeCompare(b.name));
  }
  for (const entry of entries) {
    const folderIds = new Set(entry.folderIds);
    let placed = false;
    for (const folderId of folderIds) {
      if (!byId.has(folderId)) continue;
      const siblings = entriesByFolder.get(folderId) ?? [];
      siblings.push(entry);
      entriesByFolder.set(folderId, siblings);
      placed = true;
    }
    if (!placed) {
      const rootEntries = entriesByFolder.get(null) ?? [];
      rootEntries.push(entry);
      entriesByFolder.set(null, rootEntries);
    }
  }

  const visit = (parentFolderId: string | null, depth: number, ancestors: Set<string>) => {
    for (const folder of childrenByParent.get(parentFolderId) ?? []) {
      if (ancestors.has(folder.id)) continue;
      rows.push({
        kind: "folder",
        key: `folder-${folder.id}`,
        folder,
        parentFolderId,
        depth,
      });
      if (expandedFolderIds.has(folder.id)) {
        ancestors.add(folder.id);
        visit(folder.id, depth + 1, ancestors);
        ancestors.delete(folder.id);
      }
    }
    for (const entry of entriesByFolder.get(parentFolderId) ?? []) {
      rows.push({
        kind: "entry",
        key: `${entryKeyPrefix}-${parentFolderId ?? "root"}-${entryKey(entry)}`,
        entry,
        parentFolderId,
        depth,
      });
    }
  };

  visit(null, 0, new Set());
  return rows;
}
