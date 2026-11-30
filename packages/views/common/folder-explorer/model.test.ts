// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  entryPathHints,
  flattenFolderExplorerRows,
  folderEntryCounts,
  folderMoveCandidates,
  folderPath,
  folderPathLabel,
  sortFoldersByPath,
  type FolderExplorerEntry,
  type FolderExplorerFolder,
} from "./model";

function folder(
  id: string,
  name = id,
  parentId: string | null = null,
  managed = false,
): FolderExplorerFolder {
  return { id, name, parentId, managed };
}

function entry(id: string, ...folderIds: string[]): FolderExplorerEntry {
  return { id, folderIds };
}

const folders = [
  folder("z", "Zeta"),
  folder("a", "Alpha"),
  folder("b", "Beta", "a"),
  folder("managed", "Package", null, true),
  folder("inside", "Inside", "managed"),
];

describe("folder paths and move destinations", () => {
  it("builds a root-to-leaf path and a flat-view hint", () => {
    expect(folderPath(folders, "b").map((item) => item.id)).toEqual(["a", "b"]);
    expect(folderPathLabel(folders, "b")).toBe("Alpha / Beta");
    expect(folderPathLabel(folders, "missing")).toBe("");
  });

  it("returns every non-root path for multi-folder entries", () => {
    expect(entryPathHints(folders, entry("many", "b", "managed"))).toEqual([
      "Alpha / Beta",
      "Package",
    ]);
    expect(entryPathHints(folders, entry("loose"))).toEqual([]);
  });

  it("excludes a moving folder, its descendants, and ineligible destinations", () => {
    const destinations = folderMoveCandidates(
      folders,
      "a",
      (item) => item.parentId,
      (item) => !item.managed,
    );
    expect(destinations.map((item) => item.id)).toEqual(["z", "inside"]);
    expect(folderMoveCandidates(folders, "missing", (item) => item.parentId, () => true)).toEqual(folders);
  });

  it("sorts destination candidates by their full path", () => {
    expect(sortFoldersByPath(folders, [folders[4]!, folders[2]!, folders[0]!]).map((item) => item.id)).toEqual([
      "b",
      "inside",
      "z",
    ]);
  });
});

describe("subtree entry counts", () => {
  it("counts entries throughout the subtree without double-counting memberships", () => {
    const counts = folderEntryCounts(folders, [
      entry("loose"),
      entry("alpha", "a"),
      entry("beta", "b"),
      entry("twice", "a", "b"),
    ]);
    expect(counts.get("a")).toBe(3);
    expect(counts.get("b")).toBe(2);
    expect(counts.get("z")).toBe(0);
  });
});

describe("in-place folder explorer rows", () => {
  const entries = [
    entry("loose"),
    entry("one", "a"),
    entry("many", "a", "managed"),
    entry("beta", "b"),
  ];

  it("starts collapsed and keeps root folders before root entries", () => {
    const rows = flattenFolderExplorerRows({
      folders,
      entries,
      expandedFolderIds: new Set(),
    });
    expect(rows.map((row) => row.kind === "folder" ? row.folder.id : row.entry.id)).toEqual([
      "a", "managed", "z", "loose",
    ]);
    expect(rows.every((row) => row.depth === 0)).toBe(true);
  });

  it("flattens expanded descendants depth-first with parent-scoped keys", () => {
    const rows = flattenFolderExplorerRows({
      folders,
      entries,
      expandedFolderIds: new Set(["a", "b", "managed"]),
      entryKeyPrefix: "agent",
    });
    expect(rows.map((row) => [row.kind, row.kind === "folder" ? row.folder.id : row.entry.id, row.depth])).toEqual([
      ["folder", "a", 0],
      ["folder", "b", 1],
      ["entry", "beta", 2],
      ["entry", "one", 1],
      ["entry", "many", 1],
      ["folder", "managed", 0],
      ["folder", "inside", 1],
      ["entry", "many", 1],
      ["folder", "z", 0],
      ["entry", "loose", 0],
    ]);
    const repeated = rows.filter((row) => row.kind === "entry" && row.entry.id === "many");
    expect(repeated.map((row) => row.key)).toEqual(["agent-a-many", "agent-managed-many"]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
  });

  it("surfaces orphan folders and ignores unreachable cycles", () => {
    const rows = flattenFolderExplorerRows({
      folders: [folder("orphan", "Orphan", "missing"), folder("cycle", "Cycle", "cycle")],
      entries: [],
      expandedFolderIds: new Set(["orphan", "cycle"]),
    });
    expect(rows.map((row) => row.kind === "folder" && row.folder.id)).toEqual(["orphan"]);
  });

  it("keeps repeated membership ids from duplicating a row", () => {
    const rows = flattenFolderExplorerRows({
      folders: [folder("a")],
      entries: [entry("one", "a", "a")],
      expandedFolderIds: new Set(["a"]),
    });
    expect(rows.filter((row) => row.kind === "entry").map((row) => row.key)).toEqual(["entry-a-one"]);
  });
});
