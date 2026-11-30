"use client";

import { useQueryClient } from "@tanstack/react-query";
import { api, errorCode } from "@multica/core/api";
import { invalidateAgentFolderQueries } from "@multica/core/agents/folder-queries";
import type { Agent } from "@multica/core/types";
import { useT } from "../../i18n";
import {
  FolderDeleteDialog,
  FolderFormDialog,
  FolderMoveDialog,
  MoveEntitiesDialog,
  folderErrorMessage,
  type FolderExplorerFolder,
  type FolderFormState,
} from "../../common/folder-explorer";

export type AgentFolderFormState = FolderFormState;

// The server's error message is English-only; coded failures use fork copy.
function useFolderErrorMessage() {
  const { t } = useT("agent-folders");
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
    );
}

export function AgentFolderFormDialog({
  wsId,
  state,
  onCreated,
  onClose,
}: {
  wsId: string;
  state: AgentFolderFormState;
  onCreated?: (parentId: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useT("agent-folders");
  const qc = useQueryClient();
  const folderError = useFolderErrorMessage();
  return (
    <FolderFormDialog
      state={state}
      inputId="agent-folder-name"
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
      onSave={(name) =>
        state.mode === "create"
          ? api.createAgentFolder(wsId, { name, parentId: state.parentId ?? "" })
          : api.updateAgentFolder(wsId, state.folder.id, { name })
      }
      onSettled={() => invalidateAgentFolderQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_form.failed))}
      onCreated={onCreated}
      onClose={onClose}
    />
  );
}

/** Squad folders use squad placement; custom folders PATCH their parent. */
export function AgentFolderMoveDialog({
  wsId,
  folders,
  destinations,
  folder,
  onClose,
}: {
  wsId: string;
  folders: readonly FolderExplorerFolder[];
  destinations: readonly FolderExplorerFolder[];
  folder: FolderExplorerFolder;
  onClose: () => void;
}) {
  const { t } = useT("agent-folders");
  const qc = useQueryClient();
  const folderError = useFolderErrorMessage();
  return (
    <FolderMoveDialog
      folders={folders}
      destinations={destinations}
      copy={{
        title: folder.managed
          ? t(($) => $.folder_move.squad_title)
          : t(($) => $.folder_move.title),
        description: t(($) => $.folder_move.description, { name: folder.name }),
        rootOption: t(($) => $.folder_move.root_option),
        cancel: t(($) => $.folder_move.cancel),
        moving: t(($) => $.folder_move.moving),
        confirm: t(($) => $.folder_move.confirm),
        unconfirmed: t(($) => $.folder_move.unconfirmed),
      }}
      onMove={(target) =>
        folder.managed
          ? api.setAgentSquadPlacement(wsId, folder.id, target)
          : api.updateAgentFolder(wsId, folder.id, { parentId: target })
      }
      onSettled={() => invalidateAgentFolderQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_move.failed))}
      onClose={onClose}
    />
  );
}

export function AgentFolderDeleteDialog({
  wsId,
  folder,
  onDeleted,
  onClose,
}: {
  wsId: string;
  folder: FolderExplorerFolder;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { t } = useT("agent-folders");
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
      onDelete={() => api.deleteAgentFolder(wsId, folder.id)}
      onSettled={() => invalidateAgentFolderQueries(qc, wsId)}
      errorMessage={(err) => folderError(err, t(($) => $.folder_delete.failed))}
      onDeleted={onDeleted}
      onClose={onClose}
    />
  );
}

/** Squad membership is retained; only the custom placement changes. */
export function MoveAgentsDialog({
  wsId,
  folders,
  destinations,
  agents,
  hasSquadMembers,
  variant,
  open,
  onOpenChange,
  onMoved,
}: {
  wsId: string;
  folders: readonly FolderExplorerFolder[];
  destinations: readonly FolderExplorerFolder[];
  agents: Agent[];
  hasSquadMembers: boolean;
  variant: "move" | "place";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMoved?: () => void;
}) {
  const { t } = useT("agent-folders");
  const qc = useQueryClient();
  return (
    <MoveEntitiesDialog
      entities={agents}
      folders={folders}
      destinations={destinations}
      copy={{
        title:
          variant === "place"
            ? t(($) => $.move_agents.place_title)
            : t(($) => $.move_agents.title, { count: agents.length }),
        destination: t(($) => $.move_agents.destination),
        rootOption: t(($) => $.move_agents.root_option),
        cancel: t(($) => $.move_agents.cancel),
        moving: t(($) => $.move_agents.moving),
        confirm:
          variant === "place"
            ? t(($) => $.move_agents.place_confirm)
            : t(($) => $.move_agents.confirm),
      }}
      messages={{
        success: (count) =>
          variant === "place"
            ? t(($) => $.move_agents.place_done, { count })
            : t(($) => $.move_agents.done, { count }),
        unconfirmed: ({ done, total, count }) =>
          variant === "place"
            ? t(($) => $.move_agents.place_unconfirmed, { done, total, count })
            : t(($) => $.move_agents.unconfirmed, { done, total, count }),
        partial: ({ done, total }) =>
          variant === "place"
            ? t(($) => $.move_agents.place_partial, { done, total })
            : t(($) => $.move_agents.partial, { done, total }),
        failed: () =>
          variant === "place"
            ? t(($) => $.move_agents.place_failed)
            : t(($) => $.move_agents.failed),
      }}
      note={
        hasSquadMembers
          ? (target) =>
              target === null
                ? t(($) => $.move_agents.squad_member_root_note)
                : t(($) => $.move_agents.squad_member_note)
          : undefined
      }
      open={open}
      onOpenChange={onOpenChange}
      onMoveEntity={(agent, target) => api.setAgentPlacement(wsId, agent.id, target)}
      onSettled={() => invalidateAgentFolderQueries(qc, wsId)}
      onMoved={onMoved}
    />
  );
}
