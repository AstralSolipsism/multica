"use client";

import { useQuery } from "@tanstack/react-query";
import { Plus } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { Button } from "@multica/ui/components/ui/button";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { agentListOptions } from "@multica/core/workspace/queries";
import type { Project } from "@multica/core/types";
import { useNavigation } from "../../navigation";
import { useT } from "../../i18n";
import type { TourAnchor } from "@multica/core/layout-tour";
import {
  LeadAgentLoadError,
  LeadAgentSelectorList,
  ProjectAgentPicker,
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
