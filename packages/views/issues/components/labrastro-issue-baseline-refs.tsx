"use client";

import { useQuery } from "@tanstack/react-query";
import type { WikiIssueRef } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { projectEngineeringConfigOptions, wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { BookOpen } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { wikiAnchorHref } from "../../projects/components/engineering-baseline-issue-links";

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

export function IssueBaselineRefsSection({ projectId, issueId, variant }: {
  projectId: string | null; issueId: string; variant?: "page" | "peek";
}) {
  const wsId = useWorkspaceId();
  const project = projectId ?? "";
  const config = useQuery({ ...projectEngineeringConfigOptions(wsId, project), enabled: !!projectId });
  const enabled = !!projectId && config.data?.engineering.enabled === true;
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
  const items = shared.isEnabled
    ? shared.data?.items.filter((ref) => ref.issueId === issueId)
    : scoped.data?.items;
  return items?.length ? <BaselineRefs projectId={project} items={items} className={variant === "peek" ? "mt-2" : undefined} /> : null;
}
