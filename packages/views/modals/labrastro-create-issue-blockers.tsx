import { useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Flag, X as XIcon } from "@multica/ui/icons";
import { DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueDetailOptions } from "@multica/core/issues/queries";
import { useIssueDraftStore } from "@multica/core/issues/stores/draft-store";
import { useT } from "../i18n";
import { IssuePickerModal } from "./issue-picker-modal";

export function useLabrastroCreateIssueBlockers({
  anchorCommentId,
  parentIssueId,
  childIssueIds,
}: {
  anchorCommentId: string | null;
  parentIssueId: string | undefined;
  childIssueIds: string[];
}) {
  const { t } = useT("issues");
  const initialBlockedBy = useIssueDraftStore((state) => state.draft.manual.blocked_by);
  const setManual = useIssueDraftStore((state) => state.setManual);
  const [blockedByIds, setBlockedByIds] = useState<string[]>(() => initialBlockedBy ?? []);
  const [pickerOpen, setPickerOpen] = useState(false);
  const workspaceId = useWorkspaceId();
  const details = useQueries({
    queries: blockedByIds.map((id) => issueDetailOptions(workspaceId, id)),
  });
  const update = (ids: string[]) => {
    setBlockedByIds(ids);
    setManual({ blocked_by: ids });
  };

  return {
    blockedByIds,
    reset: () => update([]),
    chips: blockedByIds.map((id, index) => (
      <div
        key={id}
        className="inline-flex items-center rounded-full border text-caption transition-colors hover:bg-accent/60"
      >
        <div className="flex items-center gap-1.5 py-1 pl-2.5">
          <Flag className="size-3 text-muted-foreground" />
          <span>{details[index]?.data?.identifier ?? id}</span>
        </div>
        <button
          type="button"
          onClick={() => update(blockedByIds.filter((blockedId) => blockedId !== id))}
          className="p-1 pr-2 text-muted-foreground hover:text-foreground cursor-pointer"
          aria-label={t(($) => $.waiting.remove, { identifier: details[index]?.data?.identifier ?? id })}
        >
          <XIcon className="size-3" />
        </button>
      </div>
    )),
    menuItem: !anchorCommentId && (
      <DropdownMenuItem onClick={() => setPickerOpen(true)}>
        <Flag className="size-3.5" />
        {t(($) => $.relations.wait_title)}
      </DropdownMenuItem>
    ),
    picker: (
      <IssuePickerModal
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        title={t(($) => $.relations.wait_title)}
        description={t(($) => $.waiting.picker_hint)}
        excludeIds={[
          ...blockedByIds,
          ...childIssueIds,
          ...(parentIssueId ? [parentIssueId] : []),
        ]}
        onSelect={(selected) => {
          update(
            blockedByIds.includes(selected.id)
              ? blockedByIds
              : [...blockedByIds, selected.id],
          );
        }}
      />
    ),
  };
}
