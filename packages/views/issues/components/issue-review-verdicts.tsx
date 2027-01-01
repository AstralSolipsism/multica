"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError, type ApiClient } from "@multica/core/api";
import { issueVerdictsOptions } from "@multica/core/projects/queries";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { RefreshCw } from "@multica/ui/icons";
import { EvidenceLink } from "../../common/test-evidence-list";
import { useT, useTimeAgo } from "../../i18n";
import { DeliveryDisclosure } from "./delivery-disclosure";

const tones = {
  approved: "success", changes_requested: "destructive", blocked: "destructive", exempted: "info", unknown: "neutral",
} as const;

export function clauseVersions(clauses: { clause_key: string; revision_number: number }[]) {
  return [...new Set(clauses.map(c => `${c.clause_key} v${c.revision_number}`))].join(" · ");
}

function selectVerdicts(data: Awaited<ReturnType<ApiClient["getIssueReviewVerdicts"]>>) {
  // The timeline is newest first. LatestReviews shares one review slot per PR,
  // while QA and each of its scoped requests already have separate latest flags.
  const reviewed = new Set<string>();
  const items = data.items.map(v => {
    const review = v.stage_kind === "primary_review" || v.stage_kind === "re_review";
    const current = v.latest && !v.historical && (!review || !reviewed.has(v.pull_request_id));
    if (review && current) reviewed.add(v.pull_request_id);
    const state = v.historical ? "unknown" : !current && v.validity === "valid" ? "superseded" : v.validity;
    const requestId = v.qa_record?.request_recheck ? v.id : v.qa_record?.recheck_of;
    const stage = v.stage_kind === "qa" && (requestId || v.qa_recheck_restricted) ? "scoped_qa" : v.stage_kind;
    return { ...v, current, state, stage, requestId } as const;
  });
  return { ...data, items };
}

export function useVerdicts(wsId: string, projectId: string, issueId: string) {
  return useQuery({ ...issueVerdictsOptions(wsId, projectId, issueId), select: selectVerdicts });
}

type Verdicts = ReturnType<typeof useVerdicts>;

function VerdictError({ error }: { error: Error }) {
  const { t } = useT("engineering");
  return error instanceof ApiError && [403, 404].includes(error.status)
    ? t(($) => $.reviews.restricted) : t(($) => $.reviews.failed);
}

export function ReviewSummary({ query }: { query: Verdicts }) {
  const { t } = useT("engineering");
  if (query.isError) return <p><VerdictError error={query.error} /></p>;
  if (!query.data || query.isFetching) return null;
  const { items, patches, restricted_cross_project_count } = query.data;
  const latest = items.filter(v => v.current);
  const attention = latest.filter(v => v.state !== "valid" || v.source_mismatch ||
    v.verdict === "changes_requested" || v.verdict === "blocked");
  return <>
    {(attention.length ? attention : latest).slice(0, 2).map(v => {
      const pr = patches.find(p => p.pull_request_id === v.pull_request_id);
      return <p key={v.id}>
        {pr && `#${pr.number} · `}{t(($) => $.reviews.stage[v.stage])} · {v.state !== "valid" ? t(($) => $.reviews.validity[v.state])
          : v.source_mismatch ? t(($) => $.reviews.recheck) : t(($) => $.reviews.outcome[v.verdict])}
      </p>;
    })}
    {!latest.length && items.length > 0 && <p>{t(($) => $.reviews.history)} · {items.length}</p>}
    {restricted_cross_project_count > 0 && <p>{t(($) => $.reviews.hidden, { count: restricted_cross_project_count })}</p>}
  </>;
}

export function IssueReviewVerdicts({ wsId, query, issue }: { wsId: string; query: Verdicts; issue: string }) {
  const { t } = useT("engineering");
  const timeAgo = useTimeAgo();
  const { data, isPending, isFetching, error, refetch } = query;
  const title = t(($) => $.reviews.title);
  if (isPending || isFetching) return <Skeleton className="mx-2 h-6" aria-label={title} />;
  if (error) {
    return <div className="flex items-center justify-between gap-2 p-2 text-caption text-muted-foreground" role="status">
      <VerdictError error={error} />
      <Button size="xs" variant="outline" onClick={() => void refetch()}>{t(($) => $.actions.retry)}</Button>
    </div>;
  }
  const columns = "grid grid-cols-2 items-start gap-x-2";
  const badge = "h-auto min-h-4.5 max-w-full whitespace-normal leading-tight";
  return (
    <section aria-label={title} className="min-w-0 px-2 py-2 text-caption">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        <IconButton size="icon-xs" label={t(($) => $.reviews.refresh)} onClick={() => void refetch()}>
          <RefreshCw />
        </IconButton>
      </div>
      {data.restricted_cross_project_count > 0 && (
        <p className="text-muted-foreground">{t(($) => $.reviews.hidden, { count: data.restricted_cross_project_count })}</p>
      )}
      {!data.items.length && !data.restricted_cross_project_count && (
        <p className="text-muted-foreground">{t(($) => $.reviews.empty)}</p>
      )}
      {data.items.length > 0 && <div className={`${columns} mt-1 text-micro text-muted-foreground`}>
        <span>{t(($) => $.reviews.history)}</span>
        <span>{t(($) => $.reviews.current)}</span>
      </div>}
      <ol className="max-h-96 divide-y overflow-y-auto empty:hidden">
        {data.items.map((v) => {
          const pr = data.patches.find(p => p.pull_request_id === v.pull_request_id);
          const { state } = v;
          const stale = state === "stale_patch" || state === "stale_contract";
          const recheck = state === "valid" && v.source_mismatch;
          const scope = [clauseVersions(v.affected_clauses), ...v.affected_components, ...v.incremental_recheck_paths].filter(Boolean);
          return <li key={v.id} className="space-y-1 py-2 break-words last:pb-1">
            <div className={columns}>
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <span className="font-medium">{t(($) => $.reviews.stage[v.stage])}</span>
                <Badge variant={tones[v.verdict]} size="sm" className={badge}>{t(($) => $.reviews.outcome[v.verdict])}</Badge>
              </div>
              <Badge variant={stale || recheck ? "warning" : state === "valid" ? "info" : "neutral"} size="sm" className={badge}>
                {recheck ? t(($) => $.reviews.recheck) : t(($) => $.reviews.validity[state])}
              </Badge>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-1.5 text-micro text-muted-foreground">
              <span title={v.pull_request_id}>PR {pr ? `#${pr.number}` : v.pull_request_id.slice(0, 8)}</span>
              <time dateTime={v.created_at} title={v.created_at}>{timeAgo(v.created_at)}</time>
            </div>
            <DeliveryDisclosure label={t(($) => $.delivery.evidence)}>
              <code className="block break-all text-micro text-muted-foreground">{v.base_sha} → {v.head_sha}</code>
              {v.clause_versions.length > 0 && <p className="text-muted-foreground">{clauseVersions(v.clause_versions)}</p>}
              {v.stage === "scoped_qa" && <div>
                <p className="font-medium">{t(($) => $.reviews.stage.scoped_qa)} {v.requestId}</p>
                {v.reviewed_paths.map(path => <code key={path} className="block break-all text-micro">{path}</code>)}
              </div>}
              {v.summary && <p className="whitespace-pre-wrap">{v.summary}</p>}
              {scope.length > 0 && <div className="space-y-0.5 border-l-2 border-warning pl-2">
                <p className="font-medium">{t(($) => $.reviews.recheck)}</p>
                {scope.map((part, index) => <code className="block break-all text-micro" key={index}>{part}</code>)}
                {v.scope_incomplete && <p className="text-micro text-muted-foreground">{t(($) => $.reviews.partial)}</p>}
              </div>}
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-micro empty:hidden">
                {v.evidence_refs.map(ref =>
                  <EvidenceLink key={ref.id} wsId={wsId} issue={issue} evidence={ref} showRole />)}
              </div>
            </DeliveryDisclosure>
          </li>;
        })}
      </ol>
    </section>
  );
}
