"use client";

import { useState } from "react";
import { ArrowRight, CheckCircle2 } from "@multica/ui/icons";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import { issueRouteRef, paths } from "@multica/core/paths";
import type { EngineeringPendingIssue } from "@multica/core/api";
import { issueStatusCategory } from "@multica/core/issues";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { useWorkspaceId } from "@multica/core/hooks";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { CommentBodyContent } from "../../issues/components/agent-question-card";
import { StatusIcon } from "../../issues/shared/components/status-icon";

interface EngineeringDecisionsProps {
  workspaceSlug: string;
  issues: readonly EngineeringPendingIssue[];
  issueMilestones?: Readonly<Record<string, number>>;
  activeStage?: number;
  reviewStage: number | null;
  finalReview?: boolean;
  onReview: () => void;
}

function EngineeringDecisionDetail({ workspaceSlug, issue }: {
  workspaceSlug: string;
  issue: EngineeringPendingIssue;
}) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const { colorOf: statusColorOf, iconOf: statusIconOf } = useIssueStatuses(wsId);
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" data-decision-content={issue.identifier}>
      <header className="flex shrink-0 items-center gap-3 border-b px-5 py-3">
        <StatusIcon status={issue.status} category={issueStatusCategory(issue) ?? undefined} color={statusColorOf(issue.status)} icon={statusIconOf(issue.status)} className="size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{issue.title}</div>
          <div className="font-mono text-caption text-muted-foreground">{issue.identifier}</div>
        </div>
      </header>
      <div className="max-h-[420px] min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {issue.comment ? (
          <CommentBodyContent key={issue.comment.id} issueId={issue.id} entry={issue.comment} />
        ) : <p className="text-caption text-muted-foreground">{t(($) => $.decisions.noComment)}</p>}
      </div>
      <footer className="flex shrink-0 justify-end border-t px-5 py-2">
        <AppLink href={paths.workspace(workspaceSlug).issueDetail(issueRouteRef(issue))} className="inline-flex h-8 items-center gap-1 rounded-md px-3 text-caption hover:bg-muted">
          {t(($) => $.decisions.openIssue, { identifier: issue.identifier })}<ArrowRight aria-hidden="true" />
        </AppLink>
      </footer>
    </section>
  );
}

export function EngineeringDecisions({ workspaceSlug, issues, issueMilestones, activeStage, reviewStage, finalReview, onReview }: EngineeringDecisionsProps) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const { colorOf: statusColorOf, iconOf: statusIconOf } = useIssueStatuses(wsId);
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const reviewTitle = t(($) => finalReview ? $.stage.finishAction : $.decisions.reviewPending, { stage: reviewStage });
  const reviewSelected = selectedIssueId === "review" && reviewStage !== null;
  const selectedIssue = reviewSelected ? undefined : issues.find((issue) => issue.id === selectedIssueId) ?? issues[0];
  const showReview = reviewStage !== null && (reviewSelected || !selectedIssue);
  const count = issues.length + (reviewStage === null ? 0 : 1);
  if (!count) return null;

  return (
    <section className="grid min-w-0 grid-cols-1 @[640px]:grid-cols-[240px_minmax(0,1fr)] @[1024px]:grid-cols-[300px_minmax(0,1fr)]" aria-label={t(($) => $.decisions.title)} data-engineering-region="decisions">
      <div className="flex min-h-0 flex-col border-b @[640px]:border-b-0 @[640px]:border-r">
        <div className="flex h-9 shrink-0 items-center justify-between border-b px-3 text-caption font-medium text-muted-foreground">
          <span>{t(($) => $.decisions.title)}</span><span className="tabular-nums">{count}</span>
        </div>
        <div className="max-h-[420px] min-h-0 flex-1 overflow-y-auto">
          {issues.map((issue) => {
            const selected = selectedIssue?.id === issue.id;
            const milestone = issueMilestones?.[issue.id];
            const milestoneLabel = issueMilestones && activeStage !== undefined && milestone !== activeStage
              ? (milestone !== undefined ? t(($) => $.stage.label, { number: milestone }) : t(($) => $.milestone.none))
              : null;
            return (
              <button
                key={issue.id}
                type="button"
                className={cn("relative block w-full border-b px-3 py-3 text-left hover:bg-muted/50", selected && "bg-muted/60 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-foreground")}
                aria-pressed={selected}
                data-decision-issue={issue.identifier}
                onClick={() => setSelectedIssueId(issue.id)}
              >
                <span className="flex items-center gap-2 text-caption text-muted-foreground">
                  <StatusIcon status={issue.status} category={issueStatusCategory(issue) ?? undefined} color={statusColorOf(issue.status)} icon={statusIconOf(issue.status)} className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="font-mono">{issue.identifier}</span>
                  {milestoneLabel ? <Badge variant="secondary" className="ml-auto shrink-0" data-decision-milestone>{milestoneLabel}</Badge> : null}
                </span>
                <span className="mt-1 line-clamp-2 block text-label font-medium">{issue.title}</span>
                <span className="mt-1 block truncate text-caption text-muted-foreground">
                  {issue.comment?.question?.questions[0]?.title ?? t(($) => $.decisions.blockedHint)}
                </span>
              </button>
            );
          })}
          {reviewStage !== null ? (
            <button type="button" className={cn("block w-full border-b px-3 py-3 text-left hover:bg-muted/50", showReview && "bg-muted/60")} onClick={() => setSelectedIssueId("review")} data-review-todo>
              <span className="flex items-center gap-2 text-caption text-muted-foreground"><CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />{t(($) => $.stage.label, { number: reviewStage })}</span>
              <span className="mt-1 block text-label font-medium">{reviewTitle}</span>
              <span className="mt-1 block text-caption text-muted-foreground">{t(($) => $.decisions.reviewHint)}</span>
            </button>
          ) : null}
        </div>
      </div>
      {selectedIssue ? (
        <EngineeringDecisionDetail
          workspaceSlug={workspaceSlug}
          issue={selectedIssue}
        />
      ) : showReview ? (
        <div className="flex min-h-0 flex-col items-center justify-center gap-4 p-6 text-center">
          <CheckCircle2 className="size-8 text-success" aria-hidden="true" />
          <div><h2 className="font-medium">{reviewTitle}</h2><p className="mt-1 text-body text-muted-foreground">{t(($) => $.decisions.reviewHint)}</p></div>
          <Button onClick={onReview}>{t(($) => finalReview ? $.stage.finishAction : $.stage.reviewAction, { stage: reviewStage })}</Button>
        </div>
      ) : null}
    </section>
  );
}
