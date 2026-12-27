"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import { useIssueRouteRef } from "@multica/core/issues/canonical-id";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueVerdictsOptions } from "@multica/core/projects/queries";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { RefreshCw } from "@multica/ui/icons";
import { useDownloadAttachment } from "../../editor/use-download-attachment";
import { useT, useTimeAgo } from "../../i18n";
import { IssueReleaseCheck } from "./issue-release-check";
import { AppLink } from "../../navigation";

const tones = {
  approved: "success", changes_requested: "destructive", blocked: "destructive", exempted: "info", unknown: "neutral",
} as const;

export function clauseVersions(clauses: { clause_key: string; revision_number: number }[]) {
  return [...new Set(clauses.map(c => `${c.clause_key} v${c.revision_number}`))].join(" · ");
}

export function IssueReviewVerdicts({ wsId, projectId, issueId, checkRelease }: {
  wsId: string; projectId: string; issueId: string; checkRelease?: boolean;
}) {
  const { t } = useT("engineering");
  const timeAgo = useTimeAgo();
  const download = useDownloadAttachment();
  const paths = useWorkspacePaths();
  const issue = useIssueRouteRef(wsId, issueId);
  const { data, isPending, isFetching, error, refetch } = useQuery(issueVerdictsOptions(wsId, projectId, issueId));
  const title = t(($) => $.reviews.title);
  if (isPending) return <Skeleton className="mx-2 h-6" aria-label={title} />;
  if (error) {
    const denied = error instanceof ApiError && [403, 404].includes(error.status);
    return <div className="flex items-center justify-between gap-2 p-2 text-caption text-muted-foreground" role="status">
      {denied ? t(($) => $.reviews.restricted) : t(($) => $.reviews.failed)}
      <Button size="xs" variant="outline" onClick={() => void refetch()}>{t(($) => $.actions.retry)}</Button>
    </div>;
  }
  const check = checkRelease && <IssueReleaseCheck
    key={JSON.stringify([issueId, data.patches, data.items[0]?.id])}
    wsId={wsId} issueId={issueId} patches={data.patches} />;
  if (!data.items.length && !data.patches.length && !data.restricted_cross_project_count) return check;

  const columns = "grid grid-cols-2 items-start gap-x-2";
  const badge = "h-auto min-h-4.5 max-w-full whitespace-normal leading-tight";
  return (
    <>
    {check}
    <section aria-label={title} className="mx-2 my-2 min-w-0 rounded-lg border bg-card px-3 py-2 text-caption">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        <IconButton size="icon-xs" label={t(($) => $.reviews.refresh)} onClick={() => void refetch()} disabled={isFetching}>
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
          const state = v.historical ? "unknown" : !v.latest && v.validity === "valid" ? "superseded" : v.validity;
          const stale = state === "stale_patch" || state === "stale_contract";
          const recheck = state === "valid" && v.source_mismatch;
          const scope = [clauseVersions(v.affected_clauses), ...v.affected_components, ...v.incremental_recheck_paths].filter(Boolean);
          return <li key={v.id} className="space-y-1 py-2 break-words last:pb-1">
            <div className={columns}>
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <span className="font-medium">{t(($) => $.reviews.stage[v.stage_kind])}</span>
                <Badge variant={tones[v.verdict]} size="sm" className={badge}>{t(($) => $.reviews.outcome[v.verdict])}</Badge>
              </div>
              <Badge variant={stale || recheck ? "warning" : state === "valid" ? "info" : "neutral"} size="sm" className={badge}>
                {recheck ? t(($) => $.reviews.recheck) : t(($) => $.reviews.validity[state])}
              </Badge>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-1.5 text-micro text-muted-foreground">
              <span title={v.pull_request_id}>PR {pr ? `#${pr.number}` : v.pull_request_id.slice(0, 8)}</span>
              <code title={`${v.base_sha} → ${v.head_sha}`}>{v.base_sha.slice(0, 8)} → {v.head_sha.slice(0, 8)}</code>
              <time dateTime={v.created_at} title={v.created_at}>{timeAgo(v.created_at)}</time>
            </div>
            {v.clause_versions.length > 0 && <p className="text-muted-foreground">{clauseVersions(v.clause_versions)}</p>}
            {v.summary && <p className="whitespace-pre-wrap">{v.summary}</p>}
            {scope.length > 0 && <div className="space-y-0.5 border-l-2 border-warning pl-2">
              <p className="font-medium">{t(($) => $.reviews.recheck)}</p>
              {scope.map((part, index) => <code className="block break-all text-micro" key={index}>{part}</code>)}
              {v.scope_incomplete && <p className="text-micro text-muted-foreground">{t(($) => $.reviews.partial)}</p>}
            </div>}
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-micro empty:hidden">
              {v.evidence_refs.map(ref => {
                const role = ref.test_passed && `${t(($) => $.traceability.tests)} · `;
                if (ref.unavailable) return <span key={ref.id} className="text-warning">{role}{t(($) => $.traceability.unavailable)}</span>;
                return ref.kind === "comment" ? (
                  <AppLink className="text-info hover:underline" key={ref.id} href={`${paths.issueDetail(issue)}#comment-${ref.id}`}>
                    {role}{t(($) => $.reviews.comment)} {ref.id.slice(0, 6)}{ref.revision != null && ` · v${ref.revision}`}
                  </AppLink>
                ) : ref.kind === "attachment" && (
                  <button className="text-info hover:underline" key={ref.id} type="button" onClick={() => void download(ref.id, wsId)}>
                    {role}{t(($) => $.reviews.attachment)} {ref.id.slice(0, 6)}
                  </button>
                );
              })}
            </div>
          </li>;
        })}
      </ol>
    </section>
    </>
  );
}
