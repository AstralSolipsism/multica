"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import type { EngineeringStage } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useIsGuest } from "@multica/core/permissions";
import { useSetProjectIssueMilestones } from "@multica/core/projects/mutations";
import { projectEngineeringConfigOptions } from "@multica/core/projects/queries";
import { Flag } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import { MilestoneSubmenu, useMilestoneOptions } from "./engineering-milestone-filter";
import { PickerItem, PropertyPicker } from "../shared/components/pickers/property-picker";

export function ProjectMilestonePicker({
  milestone,
  currentStage,
  configuredStages,
  issueMilestones,
  pending,
  onSelect,
  triggerRender,
  trigger,
  tooltip,
  align = "start",
}: {
  milestone: number | null | undefined;
  currentStage: number;
  configuredStages: readonly EngineeringStage[];
  issueMilestones: Readonly<Record<string, number>>;
  pending: boolean;
  onSelect: (next: number | null) => void;
  trigger?: React.ReactNode;
  triggerRender?: React.ReactElement | "submenu";
  tooltip?: React.ReactNode;
  align?: "start" | "center" | "end";
}) {
  const { t } = useT("engineering");
  const [open, setOpen] = useState(false);

  const options = useMilestoneOptions(configuredStages, issueMilestones, currentStage, true);
  if (triggerRender === "submenu") {
    return (
      <MilestoneSubmenu
        options={options}
        value={milestone === null ? 0 : milestone}
        disabled={pending}
        onChange={(value) => onSelect(value || null)}
      />
    );
  }
  const selected = options.find(({ value }) => value === (milestone ?? 0));

  return (
    <PropertyPicker
      open={open}
      onOpenChange={setOpen}
      width="w-56"
      align={align}
      triggerRender={triggerRender}
      tooltip={tooltip}
      trigger={trigger ?? (
        <>
          <Flag className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className={cn("truncate", milestone == null && "text-muted-foreground")}>
            {selected?.label ?? t(($) => $.milestone.none)}
          </span>
        </>
      )}
    >
      {options.map(({ value, label }) => (
        <PickerItem
          key={value}
          emptyValue={value === 0}
          selected={milestone !== undefined && value === (milestone ?? 0)}
          disabled={pending}
          truncationTooltip={label}
          onClick={() => {
            onSelect(value || null);
            setOpen(false);
          }}
        >
          <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-caption", !value && "text-muted-foreground")}>
            <Flag className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{label}</span>
          </span>
        </PickerItem>
      ))}
    </PropertyPicker>
  );
}

export function LabrastroBatchMilestoneAction({ projectId, issueIds, triggerRender, onSaved }: {
  projectId: string;
  issueIds: string[];
  triggerRender: React.ReactElement | "submenu";
  onSaved: () => void;
}) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const guest = useIsGuest(wsId);
  const { data } = useQuery({ ...projectEngineeringConfigOptions(wsId, projectId), enabled: !guest });
  const mutation = useSetProjectIssueMilestones();
  if (guest || !data?.engineering.enabled) return null;
  const { engineering, issueMilestones } = data;
  const first = issueMilestones[issueIds[0]!] ?? null;
  const shared = issueIds.every((id) => (issueMilestones[id] ?? null) === first) ? first : undefined;
  return (
    <ProjectMilestonePicker
      milestone={shared}
      currentStage={engineering.currentStage}
      configuredStages={engineering.stages}
      issueMilestones={issueMilestones}
      pending={mutation.isPending}
      triggerRender={triggerRender}
      trigger={t(($) => $.milestone.label)}
      align="center"
      onSelect={async (milestone) => {
        if (shared === milestone) return;
        try {
          const result = await mutation.mutateAsync({ projectId, issueIds, milestone });
          if (result) onSaved();
          else toast.error(t(($) => $.milestone.updateFailed));
        } catch {
          toast.error(t(($) => $.milestone.updateFailed));
        }
      }}
    />
  );
}
