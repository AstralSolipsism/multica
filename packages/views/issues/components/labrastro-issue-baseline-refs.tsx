"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import type { EngineeringStage, WikiIssueRef } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { useIsGuest } from "@multica/core/permissions";
import { useSetProjectIssueMilestones } from "@multica/core/projects/mutations";
import { projectEngineeringConfigOptions, wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { BookOpen, Flag } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { PillButton } from "../../common/pill-button";
import { PropRow } from "../../common/prop-row";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { wikiAnchorHref } from "../../projects/components/engineering-baseline-issue-links";
import {
  IssueSidebarCollapsible,
  IssueSidebarPropertyGrid,
  IssueSidebarSectionHeader,
} from "./issue-sidebar-section";
import { PickerItem, PropertyPicker } from "./pickers/property-picker";

export function BaselineRefs({ projectId, items, className }: {
  projectId: string; items: WikiIssueRef[]; className?: string;
}) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  if (!items.length) return null;

  return <section className={cn("space-y-1 p-2", className)} aria-label={t(($) => $.wikiIssues.references)} data-issue-baseline-refs>
    <h3 className="px-1 text-caption font-medium">{t(($) => $.wikiIssues.references)}</h3>
    {items.map((ref) => (
      <AppLink key={ref.threadId || `revision:${ref.issueId}:${ref.pageId}`}
        href={wikiAnchorHref(paths.projectDetail(projectId), ref.pageSlug, ref.sectionAnchor || undefined, ref.threadId || undefined)}
        className="flex min-w-0 gap-2 rounded-md p-1 text-caption hover:bg-muted focus-visible:outline-ring"
      >
        <BookOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0">
          <span className="line-clamp-2 break-words">{[ref.pageTitle, ref.sectionTitle].filter(Boolean).join(" § ")}</span>
          {ref.quoteExact ? <span className="line-clamp-2 break-words text-muted-foreground">{ref.quoteExact}</span> : null}
        </span>
      </AppLink>
    ))}
  </section>;
}

function ProjectMilestonePicker({
  milestone,
  currentStage,
  configuredStages,
  issueMilestones,
  pending,
  onSelect,
  triggerRender,
  tooltip,
  align = "start",
}: {
  milestone: number | null;
  currentStage: number;
  configuredStages: readonly EngineeringStage[];
  issueMilestones: Readonly<Record<string, number>>;
  pending: boolean;
  onSelect: (next: number | null) => void;
  triggerRender?: React.ReactElement;
  tooltip?: React.ReactNode;
  align?: "start" | "center" | "end";
}) {
  const { t } = useT("engineering");
  const [open, setOpen] = useState(false);

  const configuredByNumber = useMemo(
    () => new Map(configuredStages.map((stage) => [stage.stage, stage])),
    [configuredStages],
  );
  const options = useMemo(() => {
    const maxConfigured = configuredStages.reduce((max, item) => Math.max(max, item.stage), 0);
    const maxBound = Object.values(issueMilestones).reduce((max, item) => Math.max(max, item), 0);
    const top = Math.max(milestone ?? 0, currentStage, maxConfigured, maxBound, 1) + 1;
    return Array.from({ length: top }, (_, index) => index + 1);
  }, [configuredStages, currentStage, issueMilestones, milestone]);

  const formatMilestone = (num: number) => {
    const code = t(($) => $.stage.label, { number: num });
    const title = configuredByNumber.get(num)?.title.trim();
    return title ? `${code} · ${title}` : code;
  };

  return (
    <PropertyPicker
      open={open}
      onOpenChange={setOpen}
      width="w-56"
      align={align}
      triggerRender={triggerRender}
      tooltip={tooltip}
      trigger={
        <>
          <Flag className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className={cn("truncate", milestone == null && "text-muted-foreground")}>
            {milestone == null ? t(($) => $.milestone.none) : formatMilestone(milestone)}
          </span>
        </>
      }
    >
      <PickerItem
        emptyValue
        selected={milestone === null}
        disabled={pending}
        onClick={() => {
          onSelect(null);
          setOpen(false);
        }}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5 text-caption text-muted-foreground">
          <Flag className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{t(($) => $.milestone.none)}</span>
        </span>
      </PickerItem>
      {options.map((num) => {
        const label = formatMilestone(num);
        const hasTitle = Boolean(configuredByNumber.get(num)?.title.trim());
        return (
          <PickerItem
            key={num}
            selected={num === milestone}
            disabled={pending}
            truncationTooltip={hasTitle ? label : undefined}
            onClick={() => {
              onSelect(num);
              setOpen(false);
            }}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 text-caption">
              <Flag className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </span>
          </PickerItem>
        );
      })}
    </PropertyPicker>
  );
}

export function IssueBaselineRefsSection({ projectId, issueId, variant }: {
  projectId: string | null; issueId: string; variant?: "page" | "peek";
}) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const guest = useIsGuest(wsId);
  const [sectionOpen, setSectionOpen] = useState(true);
  const project = projectId ?? "";
  const config = useQuery({ ...projectEngineeringConfigOptions(wsId, project), enabled: !!projectId && !guest });
  const enabled = !!projectId && !guest && config.data?.engineering.enabled === true;
  const setMilestones = useSetProjectIssueMilestones();
  const shared = useQuery({
    ...wikiIssueRefsOptions(wsId, project),
    staleTime: Infinity,
    // Observe fresh project data without starting a project-wide fetch from the sidebar.
    enabled: (query) => enabled && !!query.state.data && !query.state.isInvalidated,
  });
  const scoped = useQuery({
    ...wikiIssueRefsOptions(wsId, project, issueId),
    enabled: enabled && !shared.isEnabled && !shared.isFetching,
  });
  if (!enabled) return null;

  const engineering = config.data?.engineering;
  const issueMilestones = config.data?.issueMilestones ?? {};
  const currentMilestone = issueMilestones[issueId] ?? null;
  const items = shared.isEnabled
    ? shared.data?.items.filter((ref) => ref.issueId === issueId)
    : scoped.data?.items;

  const handleSelectMilestone = (next: number | null) => {
    if (next === currentMilestone) return;
    void setMilestones.mutateAsync({ projectId: project, issueIds: [issueId], milestone: next })
      .then((result) => {
        if (!result) toast.error(t(($) => $.milestone.updateFailed));
      })
      .catch(() => {
        toast.error(t(($) => $.milestone.updateFailed));
      });
  };

  const picker = (
    <ProjectMilestonePicker
      milestone={currentMilestone}
      currentStage={engineering?.currentStage ?? 1}
      configuredStages={engineering?.stages ?? []}
      issueMilestones={issueMilestones}
      pending={setMilestones.isPending}
      onSelect={handleSelectMilestone}
      triggerRender={variant === "peek" ? <PillButton /> : undefined}
      tooltip={variant === "peek" ? t(($) => $.milestone.tooltip) : undefined}
      align="start"
    />
  );

  if (variant === "peek") {
    return (
      <div className="mt-2 space-y-2" data-issue-engineering-section>
        <div className="flex flex-wrap items-center gap-1.5">{picker}</div>
        {items?.length ? <BaselineRefs projectId={project} items={items} /> : null}
      </div>
    );
  }

  return (
    <div className="mt-4" data-issue-engineering-section>
      <IssueSidebarSectionHeader
        title={t(($) => $.title)}
        open={sectionOpen}
        onOpenChange={setSectionOpen}
      />
      <IssueSidebarCollapsible open={sectionOpen}>
        <IssueSidebarPropertyGrid>
          <PropRow label={t(($) => $.milestone.label)}>
            {picker}
          </PropRow>
        </IssueSidebarPropertyGrid>
        {items?.length ? <BaselineRefs projectId={project} items={items} className="mt-1" /> : null}
      </IssueSidebarCollapsible>
    </div>
  );
}
