"use client";

import { useQuery } from "@tanstack/react-query";
import { issueBoundaryCheckOptions } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { useT } from "../../i18n";

const variants = { passed: "success", passed_with_unknowns: "warning", violated: "destructive", unknown: "neutral" } as const;
const kinds = ["forbidden", "unknown", "uncovered"] as const;

export function IssueBoundaryCheckCard({ wsId, projectId, issueId }: {
  wsId: string; projectId: string; issueId: string;
}) {
  const { t } = useT("engineering");
  const { data, isError } = useQuery(issueBoundaryCheckOptions(wsId, projectId, issueId));
  if (isError) return <p className="p-2 text-caption text-muted-foreground">{t(($) => $.boundary.failed)}</p>;
  if (!data || data.status === "no_model") return null;

  const status = data.status;
  const stale = data.stale_patch || data.stale_model;
  const title = t(($) => $.boundary.title);
  return (
    <section aria-label={title} className="mx-2 my-2 min-w-0 space-y-2 rounded-lg border bg-card p-3 text-caption">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">{title}</h3>
        <Badge size="sm" variant={stale ? "neutral" : variants[status]}>{t(($) => $.boundary.status[status])}</Badge>
      </div>
      <div className="space-y-0.5 break-words text-muted-foreground">
        <div className="flex flex-wrap gap-x-1.5">
          {data.pull_request_id ? t(($) => $.boundary.pr) : t(($) => $.boundary.worktree)}
          <code title={[data.base_sha, data.head_sha].filter(Boolean).join(" → ")}>
            {data.base_sha && `${data.base_sha.slice(0, 8)} → `}{data.head_sha.slice(0, 8)}
          </code>
        </div>
        <p>{t(($) => $.boundary.model, { page: data.c4_page_slug, version: data.c4_revision_number })}</p>
        {data.stale_patch && <p className="text-warning">{t(($) => $.boundary.stalePatch)}</p>}
        {data.stale_model && <p className="text-warning">{t(($) => $.boundary.staleModel)}</p>}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
        {(["allowed", ...kinds] as const).map((kind) => (
          <span key={kind}>{t(($) => $.boundary.kind[kind])} <b className="font-medium">{data[`${kind}_count`]}</b></span>
        ))}
      </div>
      <ul className="max-h-80 divide-y overflow-y-auto empty:hidden">
        {kinds.flatMap((kind) => data.findings.filter((f) => f.kind === kind).map((f, i) => (
          <li key={`${kind}-${i}`} className="space-y-1 py-2 break-words last:pb-0">
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1">
              <Badge size="sm" variant={kind === "forbidden" ? "destructive" : "warning"}>{t(($) => $.boundary.kind[kind])}</Badge>
              <code className="break-all">{f.file}{f.line ? `:${f.line}` : ""}</code>
            </div>
            {(f.source || f.target || f.dependency) && (
              <code className="block break-all">{[f.source, f.target ?? f.dependency].filter(Boolean).join(" → ")}</code>
            )}
            <p className="text-muted-foreground">{t(($) => $.boundary.rule[f.rule])}</p>
          </li>
        )))}
      </ul>
    </section>
  );
}
