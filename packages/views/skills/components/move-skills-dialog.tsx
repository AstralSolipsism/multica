"use client";

import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { SkillFolderTree } from "@multica/core/api/schemas";
import { api } from "@multica/core/api";
import { invalidateSkillPackageQueries } from "@multica/core/skills/package-queries";
import { useT } from "../../i18n";
import {
  MoveEntitiesDialog,
  type FolderExplorerFolder,
} from "../../common/folder-explorer";
import {
  skillExplorerFolders,
  skillMoveDestinations,
} from "../lib/skill-folder-tree";
import type { SkillRow } from "./skill-list-filter";

/** Package folders refuse custom content; moves tolerate per-item failures. */
export function MoveSkillsDialog({
  wsId,
  tree,
  rows,
  open,
  onOpenChange,
  onMoved,
}: {
  wsId: string;
  tree: SkillFolderTree;
  rows: SkillRow[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Partial failures keep the selection. */
  onMoved?: () => void;
}) {
  const { t } = useT("skill-packages");
  const qc = useQueryClient();
  const destinations = useMemo(() => skillMoveDestinations(tree.folders), [tree.folders]);
  const folders = useMemo<FolderExplorerFolder[]>(
    () => skillExplorerFolders(tree.folders),
    [tree.folders],
  );
  const destinationIds = new Set(destinations.map((folder) => folder.id));
  return (
    <MoveEntitiesDialog
      entities={rows}
      folders={folders}
      destinations={folders
        .filter((folder) => destinationIds.has(folder.id))
        .sort((a, b) => a.name.localeCompare(b.name))}
      copy={{
        title: t(($) => $.move_skills.title, { count: rows.length }),
        destination: t(($) => $.move_skills.destination),
        rootOption: t(($) => $.move_skills.root_option),
        cancel: t(($) => $.move_skills.cancel),
        moving: t(($) => $.move_skills.moving),
        confirm: t(($) => $.move_skills.confirm),
      }}
      messages={{
        success: (count) => t(($) => $.move_skills.done, { count }),
        unconfirmed: ({ done, total, count }) =>
          t(($) => $.move_skills.unconfirmed, { done, total, count }),
        partial: ({ done, total }) => t(($) => $.move_skills.partial, { done, total }),
        failed: () => t(($) => $.move_skills.failed),
      }}
      destinationLabel={(folder) => folder.name}
      open={open}
      onOpenChange={onOpenChange}
      onMoveEntity={(row, target) => api.setSkillPlacement(wsId, row.skill.id, target)}
      onSettled={() => invalidateSkillPackageQueries(qc, wsId)}
      onMoved={onMoved}
    />
  );
}
