"use client";

import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Layers } from "@multica/ui/icons";
import type { SkillFolder, SkillFolderTree } from "@multica/core/api/schemas";
import { api, errorCode } from "@multica/core/api";
import { invalidateSkillPackageQueries } from "@multica/core/skills/package-queries";
import { useT } from "../../i18n";
import {
  FolderDeleteDialog,
  FolderFormDialog,
  FolderMoveDialog,
  folderErrorMessage,
  type FolderExplorerFolder,
  type FolderFormState,
} from "../../common/folder-explorer";
import {
  folderMoveDestinations,
  skillExplorerFolders,
} from "../lib/skill-folder-tree";

export type SkillFolderFormState = FolderFormState<SkillFolder>;

// The server's error message is English-only; coded failures use fork copy.
function useFolderErrorMessage() {
  const { t } = useT("skill-packages");
  return (err: unknown, fallback: string): string =>
    folderErrorMessage(
      errorCode(err),
      {
        nameConflict: t(($) => $.folder_errors.name_conflict),
        folderCycle: t(($) => $.folder_errors.folder_cycle),
        invalidName: t(($) => $.folder_errors.invalid_name),
        forbidden: t(($) => $.folder_errors.forbidden),
        notFound: t(($) => $.folder_errors.not_found),
      },
      fallback,
      (code) => {
        switch (code) {
          case "managed_folder":
            return t(($) => $.folder_errors.managed_folder);
          case "preview_stale":
            return t(($) => $.folder_errors.preview_stale);
          case "permission_changed":
            return t(($) => $.folder_errors.permission_changed);
          default:
            return undefined;
        }
      },
    );
}

export function SkillFolderFormDialog({
  wsId,
  state,
  onCreated,
  onClose,
}: {
  wsId: string;
  state: SkillFolderFormState;
  onCreated?: (parentId: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useT("skill-packages");
  const qc = useQueryClient();
  const folderError = useFolderErrorMessage();
  return (
    <FolderFormDialog
      state={state}
      inputId="skill-folder-name"
      copy={{
        createTitle: t(($) => $.folder_form.create_title),
        renameTitle: t(($) => $.folder_form.rename_title),
        nameLabel: t(($) => $.folder_form.name_label),
        namePlaceholder: t(($) => $.folder_form.name_placeholder),
        cancel: t(($) => $.folder_form.cancel),
        saving: t(($) => $.folder_form.saving),
        create: t(($) => $.folder_form.create),
        save: t(($) => $.folder_form.save),
        unconfirmed: t(($) => $.folder_form.unconfirmed),
      }}
      validateName={(name) => {
        // The server accepts at most 255 UTF-8 bytes and rejects NUL/line breaks.
        const invalid =
          new TextEncoder().encode(name).length > 255 ||
          name.includes("\0") ||
          name.includes("\n") ||
          name.includes("\r");
        return invalid ? t(($) => $.folder_errors.invalid_name) : null;
      }}
      onSave={(name) =>
        state.mode === "create"
          ? api.createSkillFolder(wsId, { name, parent_id: state.parentId ?? "" })
          : api.updateSkillFolder(wsId, state.folder.id, { name })
      }
      onSettled={() => invalidateSkillPackageQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_form.failed))}
      onCreated={onCreated}
      onClose={onClose}
    />
  );
}

export function SkillFolderMoveDialog({
  wsId,
  tree,
  folder,
  onClose,
}: {
  wsId: string;
  tree: SkillFolderTree;
  folder: SkillFolder;
  onClose: () => void;
}) {
  const { t } = useT("skill-packages");
  const qc = useQueryClient();
  const folderError = useFolderErrorMessage();
  const folders = useMemo<FolderExplorerFolder[]>(
    () => skillExplorerFolders(tree.folders),
    [tree.folders],
  );
  const destinations = useMemo(
    () => folderMoveDestinations(tree.folders, folder.id),
    [tree.folders, folder.id],
  );
  const destinationIds = new Set(destinations.map((item) => item.id));
  return (
    <FolderMoveDialog
      folders={folders}
      destinations={folders
        .filter((item) => destinationIds.has(item.id))
        .sort((a, b) => a.name.localeCompare(b.name))}
      copy={{
        title: t(($) => $.folder_move.title),
        description: t(($) => $.folder_move.description, { name: folder.name }),
        rootOption: t(($) => $.folder_move.root_option),
        cancel: t(($) => $.folder_move.cancel),
        moving: t(($) => $.folder_move.moving),
        confirm: t(($) => $.folder_move.confirm),
        unconfirmed: t(($) => $.folder_move.unconfirmed),
      }}
      rootIcon={<Layers className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
      destinationLabel={(destination) => destination.name}
      onMove={(target) => api.updateSkillFolder(wsId, folder.id, { parent_id: target })}
      onSettled={() => invalidateSkillPackageQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_move.failed))}
      onClose={onClose}
    />
  );
}

export function SkillFolderDeleteDialog({
  wsId,
  folder,
  onDeleted,
  onClose,
}: {
  wsId: string;
  folder: SkillFolder;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { t } = useT("skill-packages");
  const qc = useQueryClient();
  const folderError = useFolderErrorMessage();
  return (
    <FolderDeleteDialog
      copy={{
        title: t(($) => $.folder_delete.title),
        description: t(($) => $.folder_delete.description, { name: folder.name }),
        cancel: t(($) => $.folder_delete.cancel),
        deleting: t(($) => $.folder_delete.deleting),
        confirm: t(($) => $.folder_delete.confirm),
        unconfirmed: t(($) => $.folder_delete.unconfirmed),
      }}
      onDelete={() => api.deleteSkillFolder(wsId, folder.id)}
      onSettled={() => invalidateSkillPackageQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_delete.failed))}
      onDeleted={onDeleted}
      onClose={onClose}
    />
  );
}
