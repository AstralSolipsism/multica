"use client";

import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorCode, type IssueClauseBinding, type IssueClauseBindingVersion, type WikiClause, type WikiIssueRef } from "@multica/core/api";
import { useIssueRouteRef } from "@multica/core/issues/canonical-id";
import { useWorkspaceId } from "@multica/core/hooks";
import type { Issue, IssueStatusCategory, TimelineEntry } from "@multica/core/types";
import { useWorkspacePaths } from "@multica/core/paths";
import { useIsGuest } from "@multica/core/permissions";
import { isImeComposing } from "@multica/core/utils";
import { useDeleteIssueClauseBinding, useSaveIssueClauseBinding, useSetProjectIssueMilestones } from "@multica/core/projects/mutations";
import { clauseOptions, issueClauseBindingsOptions, issueContractReceiptsOptions, projectEngineeringConfigOptions, projectKeys, projectListOptions, traceabilityOptions, wikiAnchorTarget, wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { ArrowRight, BookOpen, Lock, Plus, X } from "@multica/ui/icons";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@multica/ui/components/ui/dialog";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@multica/ui/components/ui/popover";
import { cn } from "@multica/ui/lib/utils";
import { EvidenceNavigation, TestEvidenceList } from "../../common/test-evidence-list";
import { useDialogReturnFocus } from "../../common/use-dialog-return-focus";
import { PillButton } from "../../common/pill-button";
import { PropRow } from "../../common/prop-row";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { IssueImpactPreview } from "./issue-engineering";
import {
  IssueSidebarCollapsible,
  IssueSidebarPropertyGrid,
  IssueSidebarSectionHeader,
} from "./issue-sidebar-section";
import { ProjectMilestonePicker } from "./engineering-milestone-picker";
import { clauseVersions, IssueReviewVerdicts, ReviewSummary, useVerdicts } from "./issue-review-verdicts";
import { DeliveryDisclosure } from "./delivery-disclosure";
import { IssueReleaseCheck } from "./issue-release-check";
import { BoundarySummary, IssueBoundaryCheckCard, useBoundaryReports } from "./issue-boundary-check-card";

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
        href={paths.projectDetail(projectId, wikiAnchorTarget(ref.pageSlug, ref.sectionAnchor, ref.threadId ?? undefined))}
        className="flex min-w-0 gap-2 rounded-md p-1 text-caption hover:bg-muted focus-visible:outline-ring"
      >
        <BookOpen className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0">
          <span className="line-clamp-2 break-words">{[ref.pageTitle, ref.sectionTitle].filter(Boolean).join(" § ")}</span>
          {ref.quoteExact ? <span className="line-clamp-2 break-words text-muted-foreground">{ref.quoteExact}</span> : null}
          {!ref.threadId ? <span className="mt-0.5 block text-micro text-muted-foreground">{t(($) => $.clauseBindings.revisionSource)}</span> : null}
        </span>
      </AppLink>
    ))}
  </section>;
}

export function currentHandoff(issue: Pick<Issue, "status" | "assignee_type" | "assignee_id">, timeline: TimelineEntry[]) {
  const { assignee_type: type, assignee_id: id } = issue;
  if (!type || !id) return;
  const last = timeline.findLast(e => e.type === "activity" &&
    (e.action === "status_changed" || e.action === "project_changed" || e.action === "assignee_changed"));
  return last?.action === "status_changed" && last.details?.to === issue.status &&
    last.details.handoff_to_id === id && last.details.handoff_to_type === type ? { type, id } : undefined;
}

type IssueContext = {
  issue: Pick<Issue, "id" | "project_id" | "status" | "assignee_type" | "assignee_id">;
  category: IssueStatusCategory;
  timeline?: TimelineEntry[];
  resolveStatusLabel: (status: string) => string;
  getActorName: (type: string, id: string) => string;
  question?: TimelineEntry; onQuestion?: (commentId: string) => void;
};

export function IssueBaselineRefsSection({ variant, ...context }: IssueContext & { variant?: "page" | "peek" }) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const { project_id: projectId, id: issueId } = context.issue;
  const guest = useIsGuest(wsId);
  const [sectionOpen, setSectionOpen] = useState(true);
  const project = projectId ?? "";
  const config = useQuery({ ...projectEngineeringConfigOptions(wsId, project), enabled: !!projectId && !guest });
  const enabled = !!projectId && !guest && config.isSuccess && config.data?.engineering.enabled === true;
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
  if (!enabled) {
    if (guest || (projectId && config.isPending)) return null;
    if (projectId && config.isError) return <Button size="xs" variant="ghost" onClick={() => void config.refetch()}>
      {t(($) => $.errors.title)} · {t(($) => $.actions.retry)}
    </Button>;
    // Reopening or leaving a project does not erase a previous delivery.
    return <IssueDelivery {...context} readOnly />;
  }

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

  const delivery = <IssueDelivery {...context} refs={items} />;
  if (variant === "peek") {
    return (
      <div className="mt-2 space-y-2" data-issue-engineering-section>
        <div className="flex flex-wrap items-center gap-1.5">{picker}</div>
        {delivery}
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
        {delivery}
      </IssueSidebarCollapsible>
    </div>
  );
}

const relationVariants = { follows: "info", changes: "warning", verifies: "success" } as const;
type RelationKind = keyof typeof relationVariants;
type VersionOption = { id: string; revisionNumber: number; versionState: string };
type WikiClauseVersion = NonNullable<WikiClause["effective"]>;

function collectVersionOptions(clause: WikiClause | undefined, binding?: IssueClauseBinding): VersionOption[] {
  const versions = new Map<string, VersionOption>();
  const addClauseVersion = (version: WikiClauseVersion | null | undefined) => {
    if (!version?.id) return;
    versions.set(version.id, { id: version.id, revisionNumber: version.revision_number, versionState: version.version_state });
  };
  for (const version of clause?.versions ?? []) addClauseVersion(version);
  addClauseVersion(clause?.effective);
  addClauseVersion(clause?.approved_pending);
  const addBindingVersion = (version: IssueClauseBindingVersion | null) => {
    if (!version) return;
    versions.set(version.id, { id: version.id, revisionNumber: version.revisionNumber, versionState: version.versionState });
  };
  addBindingVersion(binding?.basis ?? null);
  addBindingVersion(binding?.target ?? null);
  addBindingVersion(binding?.latestEffective ?? null);
  return [...versions.values()].sort((a, b) => b.revisionNumber - a.revisionNumber);
}


function VersionTags({ binding }: { binding: IssueClauseBinding }) {
  const { t } = useT("engineering");
  const stateLabel = (version: IssueClauseBindingVersion) => {
    if (version.versionState === "effective") return binding.historical ? null : t(($) => $.clauseBindings.stateEffective);
    if (version.versionState === "approved_pending") return t(($) => $.clauseBindings.statePending);
    if (version.versionState === "retired") return t(($) => $.clauseBindings.stateRetired);
    return t(($) => $.clauseBindings.stateHistory);
  };
  const stale = !binding.historical && binding.basisSuperseded;
  const same = binding.basis && binding.target && binding.basis.id === binding.target.id;
  if (!binding.basis && !binding.target) return null;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
      {same && binding.basis ? (
        <Badge size="sm" variant={stale ? "destructive" : binding.basis.versionState === "approved_pending" ? "warning" : "neutral"}>
          {stale ? `${t(($) => $.clauseBindings.superseded)} ` : ""}{t(($) => $.wiki.versionPill, { number: binding.basis.revisionNumber })} {stateLabel(binding.basis)}
        </Badge>
      ) : (
        <>
          {binding.basis ? <Badge size="sm" variant={stale ? "destructive" : "info"}>
            {stale ? t(($) => $.clauseBindings.superseded) : t(($) => $.clauseBindings.basis)} {t(($) => $.wiki.versionPill, { number: binding.basis.revisionNumber })} {stateLabel(binding.basis)}
          </Badge> : null}
          {binding.basis && binding.target ? <ArrowRight className="size-3 text-muted-foreground" aria-hidden="true" /> : null}
          {binding.target ? <Badge size="sm" variant={binding.target.versionState === "approved_pending" ? "warning" : "outline"}>
            {t(($) => $.clauseBindings.target)} {t(($) => $.wiki.versionPill, { number: binding.target.revisionNumber })} {stateLabel(binding.target)}
          </Badge> : null}
        </>
      )}
    </span>
  );
}

function DeliveryReceipts({ issueId }: { issueId: string }) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const [open, setOpen] = useState(false);
  const receipts = useQuery({ ...issueContractReceiptsOptions(wsId, issueId), enabled: open });
  const projects = useQuery({ ...projectListOptions(wsId), enabled: open });
  const title = t(($) => $.clauseBindings.receipts);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button type="button" variant="ghost" size="xs">{title}</Button>} />
      <PopoverContent align="start" className="max-h-(--available-height) w-80 overflow-y-auto text-caption wrap-anywhere">
        <PopoverTitle className="text-caption">{title}</PopoverTitle>
        {receipts.isPending || receipts.isFetching ? <Skeleton className="h-12" aria-busy="true" />
          : receipts.isError ? <Button variant="outline" size="xs" onClick={() => void receipts.refetch()}>{t(($) => $.actions.retry)}</Button>
          : !receipts.data.length ? <span className="text-muted-foreground">{t(($) => $.clauseBindings.noReceipts)}</span>
          : receipts.data.map((r) => (
            <div key={r.id} className="space-y-1 border-t pt-2">
              {r.issue_project_id && <AppLink href={paths.projectDetail(r.issue_project_id)} className="font-medium hover:underline">
                {t(($) => $.clauseBindings.deliveryProject, { project: projects.data?.find(p => p.id === r.issue_project_id)?.title ?? r.issue_project_id })}
              </AppLink>}
              <p className="flex flex-wrap gap-x-2 text-muted-foreground">
                <span>{r.workflow_step}</span>
                <span title={t(($) => $.clauseBindings.receiptDetails, { task: r.task_id, hash: r.snapshot_sha256 })}>
                  {t(($) => $.clauseBindings.receiptDetails, { task: r.task_id.slice(0, 8), hash: r.snapshot_sha256.slice(0, 8) })}
                </span>
              </p>
              {r.assembled_clauses.length > 0 && <p>{t(($) => $.traceability.assembled)} · {clauseVersions(r.assembled_clauses)}</p>}
              {r.omitted_clauses.length > 0 && <p>{t(($) => $.traceability.omitted)} · {clauseVersions(r.omitted_clauses)}</p>}
            </div>
          ))}
      </PopoverContent>
    </Popover>
  );
}

function DeliveryDesign({ bindings, refs }: { bindings: IssueClauseBinding[]; refs?: WikiIssueRef[] }) {
  const { t } = useT("engineering");
  const first = bindings.find(b => !b.historical) ?? bindings[0];
  const design = first ? first.title || first.pageTitle || first.clauseKey : refs?.[0]?.pageTitle;
  if (!design) return null;
  return (
    <p className="line-clamp-2 font-medium">
      {first && <>{first.historical ? t(($) => $.clauseBindings.historical) : t(($) => $.clauseBindings[first.relationKind])} · </>}
      {design}
    </p>
  );
}

function DeliveryDialog({ open, setOpen, children, wide }: {
  open: boolean; setOpen: (open: boolean) => void; children: ReactNode; wide: boolean;
}) {
  const { t } = useT("engineering");
  const title = t(($) => $.delivery.title);
  const navigating = useRef(false);
  const finalFocus = useDialogReturnFocus(open, { suppress: () => navigating.current });
  const followEvidence = () => {
    navigating.current = true;
    setOpen(false);
  };
  return (
    <Dialog open={open} onOpenChange={next => { navigating.current = false; setOpen(next); }}>
      <DialogTrigger render={<Button variant="ghost" size="xs" className="mt-1 w-full justify-between text-info" />}>
        {title}<ArrowRight aria-hidden="true" />
      </DialogTrigger>
      <DialogContent className={cn("min-w-0 grid-cols-1 gap-3", wide ? "sm:max-w-4xl" : "sm:max-w-2xl")} finalFocus={finalFocus}>
        <DialogTitle className="px-2 pr-8">{title}</DialogTitle>
        <EvidenceNavigation.Provider value={followEvidence}>{children}</EvidenceNavigation.Provider>
      </DialogContent>
    </Dialog>
  );
}

function IssueDelivery({ issue: task, category, timeline, resolveStatusLabel, getActorName, question: openQuestion, onQuestion, refs, readOnly }: IssueContext & {
  refs?: WikiIssueRef[]; readOnly?: boolean;
}) {
  const { project_id: projectId, id: issueId, status } = task;
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const issue = paths.issueDetail(useIssueRouteRef(wsId, issueId));
  const [open, setOpen] = useState(false);
  const project = projectId ?? "";
  const query = useQuery(issueClauseBindingsOptions(wsId, issueId));
  const closed = category === "done" || category === "closed";
  const verdicts = useVerdicts(wsId, project, issueId, category === "done", status);
  const { t: issues } = useT("issues");
  const boundary = useBoundaryReports(wsId, project, issueId, !readOnly);
  const verifying = query.isPending || query.isFetching;
  const items = query.isSuccess && !verifying ? query.data.items : [];
  const bindings = readOnly ? items.filter(binding => binding.historical) : items;
  const restrictedCount = query.isSuccess && !verifying ? query.data.restrictedCount : 0;
  const reviews = verdicts.data;
  const hasBindings = bindings.length || restrictedCount || query.isError;
  const hasReviews = reviews?.items.length || reviews?.restricted_cross_project_count || verdicts.deliveries.length || verdicts.query.isError;
  if (readOnly && !open && !hasBindings && !hasReviews) return null;
  const recipient = !closed && timeline && currentHandoff(task, timeline);
  const handoff = recipient && `${resolveStatusLabel(status)} · ${issues(($) => $.workflows.timeline.handed_to)} ${getActorName(recipient.type, recipient.id)}`;
  const question = timeline && openQuestion;
  const pending = !closed && question?.question?.questions.map(q => q.title).join(" · ");
  const showOverview = !closed && (!readOnly || !!pending || !!handoff);
  const cancelled = category === "closed" && <p className="text-muted-foreground">
    {status === "cancelled" ? issues(($) => $.status.cancelled) : issues(($) => $.status_category.closed)}
  </p>;
  return <div className="mx-2 my-2 min-w-0 space-y-1 rounded-lg border bg-card p-3 text-caption wrap-anywhere">
    <DeliveryDesign bindings={bindings} refs={refs} />
    {query.isError && <p>{t(($) => $.errors.title)}</p>}
    {restrictedCount > 0 && <p>{t(($) => $.reviews.hidden, { count: restrictedCount })}</p>}
    {cancelled}
    {!closed && handoff && <p className="font-medium">{handoff}</p>}
    <ReviewSummary result={verdicts} boundary={boundary} closed={closed} />
    {!readOnly && !closed && <BoundarySummary result={boundary} />}
    {question && pending && <button type="button" onClick={() => onQuestion?.(question.id)} className="line-clamp-2 text-left text-info hover:underline">
      {t(($) => $.delivery.question)} · {pending}
    </button>}
    <DeliveryDialog open={open} setOpen={setOpen} wide={showOverview}>
      <div className={cn("grid min-w-0 grid-cols-1 gap-4 wrap-anywhere", showOverview && "md:grid-cols-[minmax(0,1fr)_17rem]")}>
        <div className="min-w-0 divide-y">
          {cancelled}
          <IssueReviewVerdicts wsId={wsId} result={verdicts} issue={issue} boundary={boundary} closed={closed} />
          {!readOnly && <IssueBoundaryCheckCard wsId={wsId} projectId={project} result={boundary}
            snapshots={verdicts.completed ? verdicts.deliveries.flatMap(d => d.results.map(r => r.snapshot)) : undefined} />}
          <IssueClauseBindings issueId={issueId} projectId={projectId} query={query}
            bindings={bindings} restrictedCount={restrictedCount} verifying={verifying} readOnly={readOnly} />
          {refs && <BaselineRefs projectId={project} items={refs} />}
        </div>
        {showOverview && <aside className="min-w-0 space-y-3 self-start rounded-lg bg-muted/40 p-3 text-caption">
          <h3 className="font-medium">{t(($) => $.title)}</h3>
          {handoff && <p>{handoff}</p>}
          {!readOnly && <BoundarySummary result={boundary} />}
          {pending && <p>{t(($) => $.delivery.question)} · {pending}</p>}
          {!readOnly && reviews && <IssueReleaseCheck
            key={[status, question?.id, query.dataUpdatedAt, verdicts.query.dataUpdatedAt, boundary.query.dataUpdatedAt].join(":")}
            wsId={wsId} projectId={project} issueId={issueId} issue={issue} patches={reviews.patches} status={status} />}
        </aside>}
      </div>
    </DeliveryDialog>
  </div>;
}

function IssueClauseBindings({ projectId, issueId, readOnly, query, bindings, restrictedCount, verifying }: {
  projectId: string | null; issueId: string; readOnly?: boolean;
  query: { isError: boolean; refetch: () => Promise<unknown> };
  bindings: IssueClauseBinding[]; restrictedCount: number; verifying: boolean;
}) {
  const { t } = useT("engineering");
  if (readOnly && !bindings.length && !restrictedCount && !query.isError) return null;
  return (
    <section className="space-y-1.5 p-2" aria-label={t(($) => $.clauseBindings.title)} data-issue-clause-bindings>
      <div className="flex items-center gap-1.5 px-1">
        <h3 className="text-caption font-medium">{t(($) => $.clauseBindings.title)}</h3>
        {bindings.length ? <Badge size="sm" variant="neutral" count={bindings.length} /> : null}
        <span className="flex-1" />
        {!readOnly && projectId && <ClauseBindingEditor
          issueId={issueId}
          initialProjectId={projectId}
          trigger={<Button type="button" variant="ghost" size="xs"><Plus aria-hidden="true" />{t(($) => $.clauseBindings.add)}</Button>}
        />}
      </div>
      {verifying ? <div className="h-16 animate-pulse rounded-md bg-muted motion-reduce:animate-none" aria-busy="true" aria-label={t(($) => $.clauseBindings.loading)} /> : null}
      {query.isError && !verifying ? (
        <div className="space-y-1 rounded-md border border-dashed p-2 text-caption text-muted-foreground" role="alert">
          <p>{t(($) => $.clauseBindings.loadFailed)}</p>
          <Button type="button" variant="ghost" size="xs" onClick={() => void query.refetch()}>{t(($) => $.actions.retry)}</Button>
        </div>
      ) : null}
      {!verifying && !query.isError && !bindings.length && !restrictedCount ? (
        <p className="rounded-md border border-dashed p-2 text-caption text-muted-foreground">{t(($) => $.clauseBindings.empty)}</p>
      ) : null}
      <div className="space-y-1.5">
        {bindings.map((binding) => <ClauseBindingRow key={binding.id} binding={binding} issueId={issueId}
          disabled={!!readOnly && binding.issueProjectId === projectId} />)}
      </div>
      {bindings.length > 0 && <DeliveryReceipts issueId={issueId} />}
      {restrictedCount ? (
        <div className="flex items-center gap-2 rounded-md border border-dashed p-2 text-caption text-muted-foreground">
          <Lock className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t(($) => $.clauseBindings.restricted, { count: restrictedCount })}</span>
        </div>
      ) : null}
    </section>
  );
}

function ClauseBindingRow({ binding, issueId, disabled }: { binding: IssueClauseBinding; issueId: string; disabled: boolean }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const remove = useDeleteIssueClauseBinding();
  const ImpactPreviewDrawer = useContext(IssueImpactPreview);
  const title = [binding.pageTitle, binding.title || binding.clauseKey].filter(Boolean).join(" § ");
  const href = (binding.historical || binding.pinnedRevision) && binding.target
    ? paths.projectDetail(binding.targetProjectId, { tab: "wiki", page: binding.pageSlug, section: binding.sectionAnchor || undefined, history: true, rev: binding.target.revisionNumber })
    : paths.projectDetail(binding.targetProjectId, wikiAnchorTarget(binding.pageSlug, binding.sectionAnchor));
  const tags = <>
    <Badge size="sm" variant={relationVariants[binding.relationKind]}>{t(($) => $.clauseBindings[binding.relationKind])}</Badge>
    <VersionTags binding={binding} />
  </>;
  return (
    <article className="rounded-md border p-2 text-caption transition-colors hover:bg-muted/40">
      <div className="flex items-start gap-1">
        <span className="min-w-0 flex-1">
          {binding.pageSlug && !binding.targetDisabled ? (
            <AppLink className="line-clamp-2 break-words hover:underline focus-visible:outline-ring" href={href}>
              {title}
            </AppLink>
          ) : <span className="line-clamp-2 break-words">{title}</span>}
          <span className="block text-micro text-muted-foreground">{binding.clauseKey}</span>
        </span>
        {binding.historical ? <Badge size="sm" variant="neutral">{t(($) => $.clauseBindings.historical)}</Badge> : <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`${t(($) => $.clauseBindings.unbind)} ${binding.clauseKey}`}
          disabled={remove.isPending}
          onClick={() => void remove.mutateAsync({ issueId, bindingId: binding.id }).catch((error) => toast.error(
            errorCode(error) === "engineering_disabled" ? t(($) => $.clauseBindings.disabled) : t(($) => $.clauseBindings.unbindFailed),
          ))}
        ><X aria-hidden="true" /></Button>}
      </div>
      <DeliveryDisclosure label={<>
        {t(($) => $.delivery.versions)}
        {!binding.historical && binding.basisSuperseded && <span className="ml-1 text-warning">{t(($) => $.clauseBindings.superseded)}</span>}
      </>}>
        {binding.historical ? <div className="mt-1.5 flex flex-wrap items-center gap-1">{tags}</div> : <ClauseBindingEditor
          issueId={issueId}
          initialProjectId={binding.issueProjectId}
          binding={binding}
          trigger={<button type="button" className="mt-1.5 flex max-w-full flex-wrap items-center gap-1 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring" aria-label={`${t(($) => $.clauseBindings.editTitle)}: ${binding.clauseKey}`}>
            {tags}
          </button>}
        />}
        {(disabled || binding.targetDisabled) && <p className="mt-1 text-micro text-muted-foreground">{t(($) => $.clauseBindings.disabled)}</p>}
        {!binding.historical && binding.relationKind === "changes" && ImpactPreviewDrawer && <ImpactPreviewDrawer projectId={binding.targetProjectId}
          request={{ page_slug: binding.pageSlug, issue_id: issueId, clause_id: binding.clauseId }} />}
        {!binding.historical && binding.basisSuperseded ? (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-md bg-destructive-soft p-1.5 text-micro text-destructive" role="status">
            <span className="min-w-0 flex-1">{t(($) => $.clauseBindings.staleHint, { number: binding.latestEffective?.revisionNumber ?? "?" })}</span>
            <ClauseBindingEditor
              issueId={issueId}
              initialProjectId={binding.issueProjectId}
              binding={binding}
              preferLatest
              trigger={<Button type="button" variant="ghost" size="xs">{t(($) => $.clauseBindings.adjust)}</Button>}
            />
          </div>
        ) : null}
      </DeliveryDisclosure>
      {!disabled && !binding.targetDisabled && <DeliveryDisclosure label={t(($) => $.traceability.tests)}>
        <ClauseTests binding={binding} />
      </DeliveryDisclosure>}
    </article>
  );
}

function ClauseTests({ binding }: { binding: IssueClauseBinding }) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const issue = useIssueRouteRef(wsId, binding.issueId);
  const query = useQuery(traceabilityOptions(wsId, binding.targetProjectId, binding.clauseId));
  if (query.isFetching) return <Skeleton className="h-6" />;
  const trace = query.isSuccess && query.data.items.flatMap(row => row.bindings).find(b => b.id === binding.id);
  if (!trace) return <Button variant="ghost" size="xs" onClick={() => void query.refetch()}>{t(($) => $.clauseBindings.loadFailed)}</Button>;
  return <>
    <p>{t(($) => $.traceability[trace.cells.tests])}</p>
    <TestEvidenceList wsId={wsId} issue={paths.issueDetail(issue)} patches={trace.patches} />
  </>;
}

const formControlClass = "h-7 w-full rounded-md border border-input bg-background px-2 text-caption text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";

function ClauseBindingEditor({ issueId, initialProjectId, binding, trigger, preferLatest = false }: {
  issueId: string;
  initialProjectId: string;
  binding?: IssueClauseBinding;
  trigger: React.ReactElement;
  preferLatest?: boolean;
}) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const id = useId();
  const save = useSaveIssueClauseBinding();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [clauseId, setClauseId] = useState("");
  const [relation, setRelation] = useState<RelationKind>("follows");
  const [basisVersion, setBasisVersion] = useState("");
  const [targetVersion, setTargetVersion] = useState("");
  const [search, setSearch] = useState("");
  const projects = useQuery({ ...projectListOptions(wsId), enabled: open });
  const clauses = useQuery({ ...clauseOptions(wsId, projectId, ""), enabled: open && !!projectId });
  const refetchClauses = clauses.refetch;
  const clausesVerified = clauses.isSuccess && !clauses.isFetching && !clauses.isError;
  const projectsVerified = projects.isSuccess && !projects.isFetching && !projects.isError;
  const availableClauses = clausesVerified ? clauses.data : [];
  const selectedClause = availableClauses.find((clause) => clause.id === clauseId);
  const versionOptions = collectVersionOptions(selectedClause, binding);
  const filteredClauses = availableClauses.filter((clause) => `${clause.clause_key} ${clause.title}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  const projectChoices = projectsVerified ? projects.data : [];
  const accessRevalidating = projects.isFetching || projects.isError || clauses.isFetching || clauses.isError;
  const versionsConflict = relation === "changes" && !!basisVersion && basisVersion === targetVersion;
  const missingVersion = !targetVersion || (relation === "changes" && !basisVersion);
  const saveCode = errorCode(save.error);
  const disabled = saveCode === "engineering_disabled" || errorCode(clauses.error) === "engineering_disabled";
  const historicalConflict = saveCode === "baseline_binding_historical"
    && save.variables?.data.clauseId === clauseId && save.variables.data.relationKind === relation;
  const saveMessage = (error: unknown) => {
    switch (errorCode(error)) {
      case "engineering_disabled": return t(($) => $.clauseBindings.disabled);
      case "baseline_binding_historical": return t(($) => $.clauseBindings.historyConflict);
      default: return t(($) => $.clauseBindings.saveFailed);
    }
  };
  const cannotSave = save.isPending || disabled || historicalConflict || !clauseId || missingVersion || versionsConflict
    || (!binding && (!selectedClause || !projectsVerified));

  useEffect(() => {
    if (binding || !open || !projectId) return;
    const accessKey = projectKeys.list(wsId);
    // Clause reads live under engineeringRoot; bridge the separate project
    // access invalidation while this permission-sensitive picker is open.
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "invalidate") return;
      const key = event.query.queryKey;
      if (key.length !== accessKey.length || key[0] !== accessKey[0] || key[1] !== accessKey[1] || key[2] !== accessKey[2]) return;
      void refetchClauses();
    });
  }, [binding, open, projectId, queryClient, refetchClauses, wsId]);

  useEffect(() => {
    if (binding || !open || !accessRevalidating) return;
    setClauseId("");
    setBasisVersion("");
    setTargetVersion("");
  }, [accessRevalidating, binding, open]);

  useEffect(() => {
    if (binding || !open || !projectsVerified || projects.data.some((project) => project.id === projectId)) return;
    setProjectId(initialProjectId);
    setClauseId("");
    setBasisVersion("");
    setTargetVersion("");
  }, [binding, initialProjectId, open, projectId, projects.data, projectsVerified]);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      save.reset();
      setProjectId(binding?.targetProjectId ?? initialProjectId);
      const initialBasis = binding?.basisVersionId ?? binding?.basis?.id ?? "";
      const initialTarget = binding?.targetVersionId ?? binding?.target?.id ?? "";
      const latest = preferLatest ? binding?.latestEffective?.id : undefined;
      const changes = binding?.relationKind === "changes";
      // A change keeps its target. A revision with the same meaning cannot be its new basis.
      const keepBasis = changes && (binding.targetMatchesEffective || initialTarget === latest);
      setClauseId(binding?.clauseId ?? "");
      setRelation(binding?.relationKind ?? "follows");
      setBasisVersion(latest && initialBasis && !keepBasis ? latest : initialBasis);
      setTargetVersion(latest && !changes ? latest : initialTarget);
      setSearch("");
    }
    setOpen(next);
  };

  const selectClause = (clause: WikiClause) => {
    if (save.isError && clause.id !== clauseId) save.reset();
    const options = collectVersionOptions(clause);
    const basis = options.find((version) => version.versionState === "effective") ?? options[0];
    const target = relation === "changes" ? options.find((version) => version.versionState === "approved_pending") ?? options[0] : basis;
    setClauseId(clause.id);
    setBasisVersion(relation === "verifies" ? "" : basis?.id ?? "");
    setTargetVersion(target?.id ?? "");
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (cannotSave) return;
    try {
      await save.mutateAsync({
        issueId,
        bindingId: binding?.id,
        data: {
          projectId,
          clauseId,
          relationKind: relation,
          basisVersionId: basisVersion || null,
          targetVersionId: targetVersion || basisVersion || null,
        },
      });
      setOpen(false);
    } catch (error) {
      // Refreshing the binding list unmounts the row editor.
      if (binding) toast.error(saveMessage(error));
    }
  };

  const versionSelect = (kind: "basis" | "target") => {
    const value = kind === "basis" ? basisVersion : targetVersion;
    const setValue = kind === "basis" ? setBasisVersion : setTargetVersion;
    const label = kind === "basis" ? t(($) => $.clauseBindings.basis) : t(($) => $.clauseBindings.target);
    return (
      <label className="block min-w-0 flex-1 space-y-1 text-caption text-muted-foreground" htmlFor={`${id}-${kind}`}>
        {label}
        <select id={`${id}-${kind}`} className={formControlClass} value={value} disabled={!versionOptions.length || save.isPending} onChange={(event) => setValue(event.target.value)}>
          <option value="">{t(($) => $.clauseBindings.versionRequired)}</option>
          {versionOptions.map((version) => <option key={version.id} value={version.id}>
            {t(($) => $.wiki.versionPill, { number: version.revisionNumber })} {version.versionState === "effective" ? t(($) => $.clauseBindings.stateEffective) : version.versionState === "approved_pending" ? t(($) => $.clauseBindings.statePending) : t(($) => $.clauseBindings.stateHistory)}
          </option>)}
        </select>
      </label>
    );
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger render={trigger} />
      <PopoverContent align="start" className="max-h-(--available-height) w-84 gap-3 overflow-y-auto p-3" aria-label={binding ? t(($) => $.clauseBindings.editTitle) : t(($) => $.clauseBindings.dialogTitle)}>
        <PopoverTitle className="text-caption">{binding ? t(($) => $.clauseBindings.editTitle) : t(($) => $.clauseBindings.dialogTitle)}</PopoverTitle>
        <form className="space-y-3" onSubmit={submit}>
          <label className="block space-y-1 text-caption text-muted-foreground" htmlFor={`${id}-project`}>
            {t(($) => $.clauseBindings.project)}
            <select id={`${id}-project`} className={formControlClass} value={projectId} disabled={!!binding || save.isPending} onChange={(event) => {
              save.reset();
              setProjectId(event.target.value);
              setClauseId("");
              setBasisVersion("");
              setTargetVersion("");
            }}>
              {!projectChoices.some((project) => project.id === projectId) ? <option value={projectId}>{projectId}</option> : null}
              {projectChoices.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}
            </select>
          </label>
          {binding ? (
            <div className="space-y-1 text-caption">
              <span className="text-muted-foreground">{t(($) => $.clauseBindings.clause)}</span>
              <p className="rounded-md bg-muted p-2">{binding.clauseKey} · {binding.title}</p>
            </div>
          ) : (
            <div className="space-y-1">
              <label className="block text-caption text-muted-foreground" htmlFor={`${id}-search`}>{t(($) => $.clauseBindings.clause)}</label>
              <input
                id={`${id}-search`}
                className={formControlClass}
                value={search}
                placeholder={t(($) => $.clauseBindings.search)}
                autoFocus
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeComposing(event)) return;
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
                  if (!filteredClauses.length) return;
                  event.preventDefault();
                  const index = filteredClauses.findIndex((clause) => clause.id === clauseId);
                  if (event.key === "Enter") {
                    if (index >= 0) selectClause(filteredClauses[index]!);
                    return;
                  }
                  const next = event.key === "ArrowUp" ? Math.max(0, index < 0 ? 0 : index - 1) : Math.min(filteredClauses.length - 1, index + 1);
                  selectClause(filteredClauses[next]!);
                }}
              />
              <div className="max-h-36 overflow-y-auto rounded-md border p-1" role="listbox" aria-label={t(($) => $.clauseBindings.clause)}>
                {filteredClauses.map((clause) => <button key={clause.id} type="button" role="option" data-clause-id={clause.id} aria-selected={clause.id === clauseId} className="flex w-full items-start justify-between gap-2 rounded-sm p-1.5 text-left text-caption hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-selected:bg-muted" onClick={() => selectClause(clause)}>
                  <span className="min-w-0"><span className="block break-words">{clause.title || clause.clause_key}</span><span className="text-micro text-muted-foreground">{clause.clause_key}</span></span>
                  <span className="flex shrink-0 gap-1 text-micro text-muted-foreground">
                    {clause.effective ? <span>{t(($) => $.wiki.versionPill, { number: clause.effective.revision_number })}</span> : null}
                    {clause.approved_pending ? <span>{t(($) => $.wiki.versionPill, { number: clause.approved_pending.revision_number })}</span> : null}
                  </span>
                </button>)}
                {clauses.isError ? (
                  <p className="p-2 text-caption text-muted-foreground">{disabled ? t(($) => $.disabled.title) : t(($) => $.clauseBindings.loadFailed)}</p>
                ) : !clauses.isPending && !filteredClauses.length ? <p className="p-2 text-caption text-muted-foreground">{t(($) => $.clauseBindings.noMatches)}</p> : null}
              </div>
            </div>
          )}
          <fieldset className="space-y-1">
            <legend className="text-caption text-muted-foreground">{t(($) => $.clauseBindings.relation)}</legend>
            <div className="flex gap-1">
              {(["follows", "changes", "verifies"] as const).map((kind) => <Button key={kind} type="button" size="xs" variant={relation === kind ? "default" : "outline"} aria-pressed={relation === kind} onClick={() => {
                setRelation(kind);
                if (kind === "verifies") {
                  if (!targetVersion) setTargetVersion(basisVersion);
                  if (!binding) setBasisVersion("");
                }
                if (kind === "changes") {
                  if (!basisVersion) setBasisVersion(targetVersion);
                  if (!targetVersion || targetVersion === basisVersion) setTargetVersion((versionOptions.find((version) => version.versionState === "approved_pending") ?? versionOptions[0])?.id ?? "");
                }
              }}>{t(($) => $.clauseBindings[kind])}</Button>)}
            </div>
          </fieldset>
          <div className="flex items-end gap-2">
            {relation !== "verifies" || basisVersion ? versionSelect("basis") : null}
            {relation === "changes" ? <ArrowRight className="mb-2 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
            {versionSelect("target")}
          </div>
          {versionsConflict ? <p className="text-caption text-destructive" role="alert">{t(($) => $.clauseBindings.versionDistinct)}</p> : null}
          {save.isError && (saveCode !== "baseline_binding_historical" || historicalConflict) ?
            <p className="text-caption text-destructive" role="alert">{saveMessage(save.error)}</p>
            : binding && disabled && <p className="text-caption text-muted-foreground" role="alert">{t(($) => $.clauseBindings.disabled)}</p>}
          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="ghost" size="xs" disabled={save.isPending} onClick={() => setOpen(false)}>{t(($) => $.actions.cancel)}</Button>
            <Button type="submit" size="xs" disabled={cannotSave}>{t(($) => $.actions.save)}</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
