"use client";

import { useQuery } from "@tanstack/react-query";
import { type BoundaryComparison, issueBoundaryCheckOptions } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { useT } from "../../i18n";

const variants = { missing: "warning", passed: "success", passed_with_unknowns: "warning", violated: "destructive", unknown: "neutral" } as const;
const kinds = ["forbidden", "unknown", "uncovered"] as const;

export function IssueBoundaryCheckCard({ wsId, projectId, issueId }: {
  wsId: string; projectId: string; issueId: string;
}) {
  const { t } = useT("engineering");
  const { data, isError } = useQuery(issueBoundaryCheckOptions(wsId, projectId, issueId));
  if (isError) return <p className="p-2 text-caption text-muted-foreground">{t(($) => $.boundary.failed)}</p>;
  if (!data) return null;
  const reports = [data, ...(data.additional_reports ?? [])].filter(
    (report) => report.status !== "no_model" || report.missing_basis,
  );
  if (!reports.length) return null;
  const candidates = data.binding_candidates;
  return (
    <section aria-label={t(($) => $.boundary.title)} className="mx-2 my-2 min-w-0 space-y-3 rounded-lg border bg-card p-3 text-caption">
      {reports.map((report) => <Comparison key={report.pull_request_id ?? "worktree"} data={report} />)}
      {!!candidates?.length && (
        <div className="space-y-2 border-t pt-2">
          <h4 className="font-medium">{t(($) => $.boundary.candidates)}</h4>
          {candidates.map((candidate) => (
            <div className="space-y-1 break-words" key={candidate.target_project_id + candidate.clause_id}>
              <p><code>{`${candidate.page_slug}#${candidate.section_anchor}@v${candidate.revision_number}`}</code> {candidate.title}</p>
              {candidate.hits.map((hit) => (
                <div key={hit.pull_request_id + hit.path} className="text-muted-foreground">
                  <code className="block break-all text-foreground">{hit.path} → {hit.component_fqn}</code>
                  {t(($) => $.boundary.pr)} {`#${hit.pr_number} · ${hit.c4_page_slug}@v${hit.c4_revision_number}`}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Comparison({ data }: { data: BoundaryComparison }) {
  const { t } = useT("engineering");
  const status = data.status === "no_model" ? "missing" : data.status;
  const stale = data.stale_patch || data.stale_model;
  const title = t(($) => $.boundary.title);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">{title}</h3>
        <Badge size="sm" variant={stale ? "neutral" : variants[status]}>{t(($) => $.boundary.status[status])}</Badge>
      </div>
      <div className="space-y-0.5 break-words text-muted-foreground">
        <div className="flex flex-wrap gap-x-1.5">
          {data.pull_request_id || data.missing_basis === "comparison" ? t(($) => $.boundary.pr) : t(($) => $.boundary.worktree)}
          {data.pr_number && <span>#{data.pr_number}</span>}
          <code title={[data.base_sha, data.head_sha].filter(Boolean).join(" → ")}>
            {data.base_sha && `${data.base_sha.slice(0, 8)} → `}{data.head_sha.slice(0, 8)}
          </code>
        </div>
        {data.c4_page_slug && <p>{t(($) => $.boundary.model, { page: data.c4_page_slug, version: data.c4_revision_number })}</p>}
        {data.stale_patch && <p className="text-warning">{t(($) => $.boundary.stalePatch)}</p>}
        {data.stale_model && <p className="text-warning">{t(($) => $.boundary.staleModel)}</p>}
      </div>
      {data.missing_basis && (
        <div className="space-y-1 text-muted-foreground">
          <p>{data.missing_basis === "comparison" ? t(($) => $.boundary.comparison)
            : data.missing_basis === "patch" ? t(($) => $.boundary.patch) : t(($) => $.boundary.selectModel)}</p>
          {data.missing_basis === "patch" && <code className="block break-all rounded-md bg-muted p-2">{data.recovery_action}</code>}
        </div>
      )}
      {status !== "missing" && <div className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
        {(["allowed", ...kinds] as const).map((kind) => (
          <span key={kind}>{t(($) => $.boundary.kind[kind])} <b className="font-medium">{data[`${kind}_count`]}</b></span>
        ))}
      </div>}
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
    </div>
  );
}
