"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { isImeComposing } from "@multica/core/utils";
import {
  ChevronDown,
  Plus,
} from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Button } from "@multica/ui/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@multica/ui/components/ui/popover";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { agentListOptions } from "@multica/core/workspace/queries";
import type { Project } from "@multica/core/types";
import { useNavigation } from "../../navigation";
import { useLocale, useT } from "../../i18n";
import type { TourAnchor } from "@multica/core/layout-tour";
import { ActorAvatar } from "../../common/actor-avatar";
import {
  LeadAgentLoadError,
  LeadAgentSelectorList,
  useProjectLeadAgents,
} from "./lead-agent-selector-list";

interface ProjectWorkbenchLeadPickerProps {
  project: Pick<Project, "id" | "visibility" | "lead_agent_id">;
  onSelect: (agentId: string) => void;
  compact?: boolean;
  disabled?: boolean;
}

/** Swaps the Lead Agent of this person's own project chat. */
export function ProjectWorkbenchLeadPicker({
  project,
  onSelect,
  compact = false,
  disabled = false,
}: ProjectWorkbenchLeadPickerProps) {
  const leadAgentId = project.lead_agent_id;
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const router = useNavigation();
  const { t } = useT("projects");
  // Named even when it can no longer be picked, e.g. its owner left the project.
  const { data: agents = [] } = useQuery(agentListOptions(wsId));
  return <ProjectAgentPicker
    wsId={wsId}
    project={project}
    current={agents.find((agent) => agent.id === leadAgentId)}
    label={t(($) => $.lead.agent)}
    hint={t(($) => $.workbench.lead_swap_hint)}
    disabled={disabled}
    onSelect={onSelect}
    personalLead={{ compact, create: () => router.push(wsPaths.newAgent()) }}
  />;
}

export function ProjectAgentPicker({
  wsId, project, current, label, hint, listLabel, disabled, onSelect, personalLead,
}: {
  wsId: string;
  project: Pick<Project, "id" | "visibility">;
  current?: { id: string; name: string };
  label: string;
  hint: string;
  listLabel?: string;
  disabled: boolean;
  onSelect: (agentId: string) => void;
  personalLead?: { compact: boolean; create: () => void };
}) {
  const { t } = useT("projects");
  const zh = useLocale().startsWith("zh");
  const { options, onlyOutsideProject, isLoading, isPending, retryLoad } = useProjectLeadAgents(wsId, project);
  const [open, setOpen] = useState(false);
  const compact = personalLead?.compact;
  if (personalLead && options.length === 0 && !onlyOutsideProject) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (
          !next &&
          details.reason === "escape-key" &&
          details.event instanceof KeyboardEvent &&
          isImeComposing(details.event)
        ) {
          details.cancel();
          return;
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        disabled={disabled}
        data-testid={personalLead && "project-lead-agent-trigger"}
        data-tour-anchor={personalLead && ("lead" satisfies TourAnchor)}
        aria-label={current ? `${label} · ${current.name}` : label}
        title={current?.name}
        render={
          <button
            type="button"
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-1 text-caption text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-50 cursor-pointer",
              personalLead ? "focus-visible:outline-none" : "min-w-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring",
              compact && "@min-[568px]:px-2",
            )}
          />
        }
      >
        {current ? (
          <>
            <ActorAvatar
              actorType="agent"
              actorId={current.id}
              size="xs"
              profileLink={personalLead ? undefined : false}
              showStatusDot
            />
            <span
              className={cn(
                "truncate font-medium text-foreground",
                personalLead && "hidden",
                // Single-pane headers use the workbench width, as before.
                compact && "max-w-[96px] @min-[568px]:max-w-[120px]",
                compact && (zh ? "@min-[485px]:inline" : "@min-[545px]:inline"),
                // Leave the compact check-in label (68/99px) and the
                // avatar, gaps and chevron (48px) in the same budget.
                personalLead && !compact && (zh
                  ? "@min-[160px]/tools:inline max-w-[min(120px,100cqw-116px)]"
                  : "@min-[191px]/tools:inline max-w-[min(120px,100cqw-147px)]"),
              )}
            >
              {current.name}
            </span>
            {!personalLead && <span className="shrink-0">{label}</span>}
          </>
        ) : (
          <span className="font-medium text-foreground">{label}</span>
        )}
        <ChevronDown className="size-3 text-faint-foreground @max-[66px]/tools:hidden" />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} collisionPadding={12} className="w-[min(320px,calc(100vw-24px))] max-h-[min(360px,var(--available-height))] gap-0 overflow-hidden p-0">
        <div className="shrink-0 border-b border-border/70 px-4 py-2 text-micro font-medium text-muted-foreground">
          {hint}
        </div>
        {retryLoad ? <LeadAgentLoadError onRetry={retryLoad} /> :
          !personalLead && (isPending || isLoading) ? <Skeleton className="h-16" aria-busy="true" /> :
          <LeadAgentSelectorList
            wsId={wsId}
            options={options}
            selectedId={current?.id}
            autoFocusSearch
            listLabel={listLabel}
            recentLeads={!!personalLead}
            emptyHint={t(($) => onlyOutsideProject ? $.workbench.lead_chooser_none_in_project : $.workbench.lead_chooser_no_agents)}
            listMaxHeightClassName="max-h-[240px]"
            onSelect={(id) => {
              setOpen(false);
              if (id !== current?.id) onSelect(id);
            }}
            onCreateAgent={personalLead && (() => {
              setOpen(false);
              personalLead.create();
            })}
          />}
      </PopoverContent>
    </Popover>
  );
}

/**
 * What a person sees where their project chat will be, until they pick the
 * Lead Agent for it. Nothing is preselected.
 */
export function ProjectLeadChooser({
  project,
  onSelect,
  disabled = false,
}: {
  project: Pick<Project, "id" | "visibility">;
  onSelect: (agentId: string) => void;
  disabled?: boolean;
}) {
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const router = useNavigation();
  const { t } = useT("projects");
  const { options, onlyOutsideProject, isLoading, isPending, retryLoad } = useProjectLeadAgents(wsId, project);
  const createAgent = () => router.push(wsPaths.newAgent());

  if (retryLoad) {
    return (
      <div className="max-w-md">
        <LeadAgentLoadError onRetry={retryLoad} />
      </div>
    );
  }
  if (isPending || isLoading) return null;
  const none = options.length === 0;

  return (
    <div data-testid="project-lead-chooser" data-tour-anchor={"lead-chooser" satisfies TourAnchor}>
      <h2 className="text-label font-medium text-foreground">
        {t(($) => $.workbench.lead_chooser_title)}
      </h2>
      <p className="mt-0.5 text-caption text-muted-foreground">
        {onlyOutsideProject
          ? t(($) => $.workbench.lead_chooser_none_in_project)
          : none
            ? t(($) => $.workbench.lead_chooser_no_agents)
            : t(($) => $.workbench.lead_chooser_hint)}
      </p>
      {none ? (
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={createAgent}>
          <Plus className="size-3.5" />
          {t(($) => $.workbench.lead_picker_create_agent)}
        </Button>
      ) : (
        <div
          aria-busy={disabled}
          inert={disabled || undefined}
          className={cn(
            "mt-3 max-w-md overflow-hidden rounded-lg border border-border bg-surface",
            disabled && "opacity-60",
          )}
        >
          <LeadAgentSelectorList
            wsId={wsId}
            options={options}
            selectedId={null}
            onSelect={onSelect}
            onCreateAgent={createAgent}
          />
        </div>
      )}
    </div>
  );
}
