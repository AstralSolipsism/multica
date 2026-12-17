"use client";

import { useEffect, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronUp, FileText, LoaderCircle } from "@multica/ui/icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { cn } from "@multica/ui/lib/utils";
import type { IssueGraphNode } from "@multica/core/api";
import { useIssueStatuses } from "@multica/core/issue-statuses/hooks";
import { statusCategoryOfKey } from "@multica/core/issues";
import { issueRouteRef, paths } from "@multica/core/paths";
import type { Issue } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace/hooks";
import { ActorAvatar } from "../../common/actor-avatar";
import { useT } from "../../i18n";
import { StatusIcon } from "../../issues/components/status-icon";
import { useStatusLabel } from "../../issues/utils/status-label";
import { AppLink, useNavigation } from "../../navigation";
import { EngineeringDecisions, type EngineeringDecisionTimeline } from "./engineering-decisions";
import { engineeringTaskGroup, isClosedEngineeringNode, type EngineeringRoadmap } from "./engineering-utils";
import { useFormatRelativeDate } from "./labels";

function EngineeringTaskRow({ node, workspaceSlug, workspaceId }: {
  node: IssueGraphNode;
  workspaceSlug: string;
  workspaceId: string;
}) {
  const statusLabel = useStatusLabel(workspaceId);
  const { colorOf: statusColorOf, iconOf: statusIconOf } = useIssueStatuses(workspaceId);
  const { getActorName } = useActorName();
  return (
    <li className="grid h-10 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-border/70 py-0 last:border-b-0" data-engineering-task={node.identifier}>
      <AppLink href={paths.workspace(workspaceSlug).issueDetail(issueRouteRef(node))} className="min-w-0 truncate text-body hover:underline">
        <span className="mr-2 font-mono text-caption text-muted-foreground">{node.identifier}</span>
        <span className={isClosedEngineeringNode(node) ? "text-muted-foreground" : undefined}>{node.title}</span>
      </AppLink>
      <span className="flex shrink-0 items-center gap-2 text-caption text-muted-foreground">
        {node.assignee ? (
          <span className="hidden items-center gap-1 sm:inline-flex">
            <ActorAvatar actorType={node.assignee.type} actorId={node.assignee.id} size="xs" profileLink={false} />
            {getActorName(node.assignee.type, node.assignee.id)}
          </span>
        ) : null}
        <span className="inline-flex items-center gap-1">
          <StatusIcon status={node.status} category={statusCategoryOfKey(node.statusCategory)} color={statusColorOf(node.status)} icon={statusIconOf(node.status)} className="size-3.5 shrink-0" />
          {statusLabel(node.status)}
        </span>
      </span>
    </li>
  );
}

interface EngineeringBoardProps {
  workspaceSlug: string;
  workspaceId: string;
  projectId: string;
  roadmap: EngineeringRoadmap;
  currentStage: number;
  modeSummary: string;
  canDecide: boolean;
  saving: boolean;
  onSummarySave: (summary: string) => Promise<boolean>;
  onAdvanceStage: (nextStage: number) => Promise<boolean>;
  issues: readonly Issue[];
  issueMilestones?: Readonly<Record<string, number>>;
  timelines: Readonly<Record<string, EngineeringDecisionTimeline>>;
  reviewStage: number | null;
  decisionLoading: boolean;
  decisionError: boolean;
  onRetryDecisions: () => void;
  onDecisionSubmitted: (commentId: string) => void;
  wikiPageCount: number;
  latestWikiPage: { title: string; slug: string; updatedAt: string } | null;
  wikiLoading: boolean;
  onOpenIssues: (milestone?: number, statuses?: string[]) => void;
  onOpenWiki: () => void;
}

export function EngineeringBoard({
  workspaceSlug,
  workspaceId,
  projectId,
  roadmap,
  currentStage,
  modeSummary,
  canDecide,
  saving,
  onSummarySave,
  onAdvanceStage,
  issues,
  issueMilestones,
  timelines,
  reviewStage,
  decisionLoading,
  decisionError,
  onRetryDecisions,
  onDecisionSubmitted,
  wikiPageCount,
  latestWikiPage,
  wikiLoading,
  onOpenIssues,
  onOpenWiki,
}: EngineeringBoardProps) {
  const { t } = useT("engineering");
  const formatRelativeDate = useFormatRelativeDate();
  const linkedStage = Number(useNavigation().searchParams.get("milestone")) || null;
  const [previewStage, setPreviewStage] = useState(linkedStage);
  const [strategyOpen, setStrategyOpen] = useState(false);
  const [strategyEditing, setStrategyEditing] = useState(false);
  const [strategyDraft, setStrategyDraft] = useState(modeSummary);
  const [reviewOpen, setReviewOpen] = useState(false);
  useEffect(() => setPreviewStage(linkedStage), [currentStage, linkedStage]);
  useEffect(() => setStrategyDraft(modeSummary), [modeSummary]);

  const current = roadmap.stages.find((stage) => stage.stage === currentStage);
  const next = roadmap.stages.find((stage) => stage.stage > currentStage);
  const first = roadmap.stages[0];
  const last = roadmap.stages.at(-1);
  const finished = last && currentStage > last.stage;
  const selected = roadmap.stages.find((stage) => stage.stage === previewStage) ?? current;
  const showingAllComplete = finished && !selected;
  const stageNumber = selected?.stage;
  const showingCurrent = selected === current;
  const closed = selected?.closed ?? 0;
  const total = selected?.total ?? 0;
  const percent = total ? Math.round((closed / total) * 100) : 0;
  const inSelectedStage = (milestone: number | undefined) =>
    showingCurrent ? milestone === undefined || milestone <= currentStage : milestone === stageNumber;
  const stageIssues = issues.filter((issue) => inSelectedStage(issueMilestones?.[issue.id]));
  const stageReview = showingCurrent ? reviewStage : null;
  const hasWaiting = stageIssues.length > 0 || stageReview !== null;
  const awaitingStageDecisions = showingCurrent
    || (selected?.blocked ?? 0) > 0
    || roadmap.outside.some((task) => task.status === "blocked" && issueMilestones?.[task.id] === stageNumber);
  const showDecisionLoading = awaitingStageDecisions && decisionLoading;
  const showDecisionError = awaitingStageDecisions && decisionError;
  const activeTasks = [...(selected?.tasks ?? [])]
    .filter((task) => !isClosedEngineeringNode(task))
    .sort((a, b) => (b.runSummary?.running ?? 0) - (a.runSummary?.running ?? 0) || (b.runSummary?.dispatched ?? 0) - (a.runSummary?.dispatched ?? 0))
    .slice(0, 3);
  const buckets = [
    { key: "in_review" as const, label: t(($) => $.progress.reviewGroup), count: selected?.inReview ?? 0 },
    { key: "in_progress" as const, label: t(($) => $.progress.progressGroup), count: selected?.inProgress ?? 0 },
    { key: "todo" as const, label: t(($) => $.progress.todoGroup), count: selected?.todo ?? 0 },
    { key: "completed" as const, label: t(($) => $.progress.completedGroup), count: closed },
  ];
  const openBucket = (key: typeof buckets[number]["key"]) => {
    const statuses = selected?.tasks.filter((task) => engineeringTaskGroup(task) === key).map((task) => task.status) ?? [];
    onOpenIssues(stageNumber, statuses.length ? [...new Set(statuses)] : key === "completed" ? ["done", "cancelled"] : [key]);
  };

  const badgeTone = showingCurrent
    ? cn(!hasWaiting && !showDecisionLoading && !showDecisionError && "text-success", showDecisionError && "text-destructive")
    : cn(showDecisionError ? "text-destructive" : selected?.status === "completed" && "text-success");
  const badgeText = showDecisionError
    ? t(($) => $.errors.title)
    : showingCurrent
      ? t(($) => hasWaiting ? $.stage.status[selected?.status ?? "current"] : showDecisionLoading ? $.decisions.loading : $.board.healthy)
      : t(($) => $.stage.status[selected?.status ?? "locked"]);

  const currentTitle = current?.title || t(($) => $.stage.default, { number: current?.stage ?? currentStage });
  const latestWikiLabel = latestWikiPage
    ? (latestWikiPage.updatedAt
      ? `${latestWikiPage.title || latestWikiPage.slug} · ${formatRelativeDate(latestWikiPage.updatedAt)}`
      : latestWikiPage.title || latestWikiPage.slug)
    : t(($) => $.wiki.activityEmpty);

  return (
    <div className="flex flex-col" data-engineering-board data-preview-stage={stageNumber}>
      <div className="relative h-[46px] shrink-0 border-b">
        <div className="flex h-full items-center justify-between gap-4 px-4 md:px-5">
          <div className="flex min-w-0 items-center gap-3 text-caption">
            {!first ? <span className="truncate font-medium">{t(($) => $.board.maintenance)}</span> : showingAllComplete ? (
              <>
                <span className="truncate font-medium text-success">{t(($) => $.hero.allComplete)}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  M{first.stage}{first !== last && `–M${last.stage}`} · {t(($) => $.stage.completedCount, {
                    closed: roadmap.stages.reduce((sum, item) => sum + item.closed, 0),
                    total: roadmap.stages.reduce((sum, item) => sum + item.total, 0),
                  })}
                </span>
                <Badge variant="secondary" className="hidden text-success @[560px]:inline-flex">{t(($) => $.stage.status.completed)}</Badge>
              </>
            ) : (
              <>
                <span className="shrink-0 font-medium">{t(($) => $.stage.label, { number: stageNumber })}</span>
                <span className="min-w-0 truncate text-muted-foreground">{selected?.title || t(($) => $.stage.default, { number: stageNumber })}</span>
                <div className="h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={closed}>
                  <div className="h-full bg-foreground" style={{ width: `${percent}%` }} />
                </div>
                <span className="shrink-0 text-muted-foreground tabular-nums">{t(($) => $.stage.completedCount, { closed, total })}</span>
                <Badge variant="secondary" className={cn("hidden @[560px]:inline-flex", badgeTone)}>{badgeText}</Badge>
              </>
            )}
          </div>
          <Button type="button" variant="ghost" size="sm" className="shrink-0" aria-expanded={strategyOpen} onClick={() => setStrategyOpen((value) => !value)}>
            {t(($) => $.stage.summaryLabel)}{strategyOpen ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
          </Button>
        </div>
        {strategyOpen ? (
          <div className="absolute right-4 top-full z-30 w-[560px] max-w-[calc(100vw-2rem)] rounded-b-md border border-t-0 bg-surface-raised px-4 py-3 text-body text-muted-foreground shadow-menu" data-strategy-popover>
            {strategyEditing ? (
              <>
                <Textarea aria-label={t(($) => $.stage.summaryLabel)} value={strategyDraft} onChange={(event) => setStrategyDraft(event.target.value)} maxLength={280} rows={3} disabled={saving} autoFocus />
                <div className="mt-2 flex justify-end gap-2">
                  <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => { setStrategyDraft(modeSummary); setStrategyEditing(false); }}>{t(($) => $.actions.cancel)}</Button>
                  <Button type="button" size="sm" disabled={saving} onClick={async () => { if (await onSummarySave(strategyDraft.trim())) setStrategyEditing(false); }}>{t(($) => $.actions.save)}</Button>
                </div>
              </>
            ) : (
              <>
                <div className="mb-2 flex items-center justify-between text-caption">
                  <span>{t(($) => $.stage.summaryLabel)}</span>
                  <div className="flex items-center gap-1">
                    {canDecide ? <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => setStrategyEditing(true)}>{t(($) => $.stage.editSummary)}</Button> : null}
                    <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => setStrategyOpen(false)}>{t(($) => $.actions.collapse)}</Button>
                  </div>
                </div>
                <p className="whitespace-pre-wrap leading-6">{modeSummary || t(($) => $.stage.summaryEmpty)}</p>
              </>
            )}
          </div>
        ) : null}
      </div>

      {showingAllComplete ? (
        <div className="flex items-center justify-between gap-3 px-4 py-3 text-caption text-muted-foreground md:px-5">
          {t(($) => $.hero.allCompleteHint)}
          <Button variant="link" size="sm" className="h-auto shrink-0 p-0" onClick={() => onOpenIssues()}>{t(($) => $.board.viewAll)}</Button>
        </div>
      ) : !first && !stageIssues.length ? null : showDecisionLoading ? (
        <div className="flex items-center justify-center py-8 text-body text-muted-foreground">{t(($) => $.decisions.loading)}</div>
      ) : showDecisionError ? (
        <div className="flex items-center justify-center gap-3 py-8 text-body text-destructive">
          <span>{t(($) => $.errors.decisionIssues)}</span><Button type="button" variant="outline" size="sm" onClick={onRetryDecisions}>{t(($) => $.actions.retry)}</Button>
        </div>
      ) : hasWaiting ? (
        <EngineeringDecisions workspaceSlug={workspaceSlug} projectId={projectId} issues={stageIssues} issueMilestones={issueMilestones} activeStage={stageNumber} timelines={timelines} reviewStage={stageReview} finalReview={showingCurrent && !next} canDecide={canDecide} onSubmitted={onDecisionSubmitted} onReview={() => setReviewOpen(true)} />
      ) : (
        <div className="flex flex-col p-4 md:px-5">
          <div className="grid shrink-0 grid-cols-2 overflow-hidden rounded-md border @[560px]:grid-cols-4" data-board-buckets>
            {buckets.map((bucket) => (
              <button key={bucket.key} type="button" className="border-b border-r px-4 py-2.5 text-left even:border-r-0 [&:nth-last-child(-n+2)]:border-b-0 hover:bg-muted/40 @[560px]:border-b-0 @[560px]:even:border-r @[560px]:last:border-r-0" onClick={() => openBucket(bucket.key)} data-board-bucket={bucket.key}>
                <span className="block text-h2 font-semibold tabular-nums">{bucket.count}</span>
                <span className="mt-0.5 block text-caption text-muted-foreground">{bucket.label}</span>
              </button>
            ))}
          </div>
          {!finished && <section className="mt-4">
            <div className="mb-2 flex items-center justify-between gap-3">
              <h2 className="text-caption font-medium text-muted-foreground">{t(($) => $.board.activeTasks)}</h2>
              <Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => onOpenIssues(stageNumber)}>{t(($) => $.board.viewStages)}</Button>
            </div>
            {activeTasks.length ? <ul className="border-t">{activeTasks.map((task) => <EngineeringTaskRow key={task.id} node={task} workspaceSlug={workspaceSlug} workspaceId={workspaceId} />)}</ul> : <p className="border-t py-4 text-center text-caption text-muted-foreground">{t(($) => $.board.noActiveTasks)}</p>}
          </section>}
        </div>
      )}

      <div className="grid shrink-0 grid-cols-1 border-t @[1024px]:grid-cols-[1.25fr_1fr]" data-board-routing>
        <div className="flex min-h-10 min-w-0 items-center gap-2 overflow-x-auto border-b px-4 py-1.5 @[1024px]:border-b-0 @[1024px]:border-r">
          {!first && <span className="text-caption text-muted-foreground">{t(($) => $.board.planHint)}</span>}
          {roadmap.stages.map((stage) => (
            <Button
              key={stage.stage}
              type="button"
              variant={stage.stage === stageNumber ? "secondary" : "outline"}
              size="sm"
              className="h-8 shrink-0 text-caption"
              aria-pressed={stage.stage === stageNumber}
              data-stage-pill={stage.stage}
              onClick={() => setPreviewStage(stage.stage === previewStage ? null : stage.stage)}
            >
              {t(($) => $.stage.label, { number: stage.stage })}
              {stage.status === "completed" ? <Check className="size-3.5 text-success" aria-hidden="true" /> : <span className="text-muted-foreground tabular-nums">{stage.closed}/{stage.total}</span>}
            </Button>
          ))}
          {(!first || roadmap.outside.length > 0) && (
            <Button type="button" variant="link" size="sm" className="shrink-0 px-1 text-caption"
              onClick={() => onOpenIssues(0, [...new Set(roadmap.outside.map((task) => task.status))])}>
              {t(($) => first ? $.board.outside : $.board.activeTasks)} ({roadmap.outside.length}) <ArrowRight aria-hidden="true" />
            </Button>
          )}
        </div>
        <div className="flex min-h-10 min-w-0 items-center gap-3 px-4 py-1.5">
          <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <Button type="button" variant="link" size="sm" className="h-auto shrink-0 p-0" onClick={onOpenWiki} data-testid="wiki-enter">{t(($) => $.wiki.summaryPageCount, { count: wikiPageCount })}</Button>
          <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground" data-board-latest-activity>
            {wikiLoading ? "…" : latestWikiLabel}
          </span>
          <Button type="button" variant="ghost" size="sm" className="shrink-0 px-2" onClick={onOpenWiki} aria-label={t(($) => $.wiki.enter)}><span className="hidden @[1280px]:inline">{t(($) => $.wiki.enter)}</span><ArrowRight aria-hidden="true" /></Button>
        </div>
      </div>

      {current ? (
        <AlertDialog open={reviewOpen} onOpenChange={setReviewOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t(($) => $.stage.reviewDialogTitle, { stage: current.stage })}</AlertDialogTitle>
              <AlertDialogDescription>{next ? t(($) => $.stage.reviewDialogDescription, { title: currentTitle, count: current.total, next: next.stage }) : t(($) => $.stage.finishDescription)}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex items-center gap-2 rounded-md border p-3 text-body"><Check className="size-4 text-success" aria-hidden="true" />{t(($) => $.stage.reviewTasksComplete, { closed: current.closed, total: current.total })}</div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={saving}>{t(($) => $.actions.cancel)}</AlertDialogCancel>
              <AlertDialogAction
                disabled={saving}
                onClick={(event) => {
                  event.preventDefault();
                  void onAdvanceStage(next?.stage ?? current.stage + 1).then((saved) => {
                    if (saved) setReviewOpen(false);
                  });
                }}
              >
                {saving ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                {next ? t(($) => $.stage.confirmAdvance, { next: next.stage }) : t(($) => $.stage.confirmFinish)}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}
