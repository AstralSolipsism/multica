"use client";

import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { type BoundaryComparison, issueBoundaryCheckOptions } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { ChevronRight } from "@multica/ui/icons";
import { useT } from "../../i18n";

const variants = { not_applicable: "neutral", missing: "warning", passed: "success", passed_with_unknowns: "warning", violated: "destructive", unknown: "neutral" } as const;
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
    <section aria-label={t(($) => $.boundary.title)} className="mx-2 my-2 min-w-0 space-y-2 rounded-lg border bg-card px-3 py-2 text-caption wrap-anywhere">
      {reports.map((report) => <Comparison key={report.pull_request_id ?? "worktree"} data={report} />)}
      {reports.some(r => r.status === "violated" || r.status === "passed_with_unknowns") && (
        <p className="text-muted-foreground">{t(($) => $.boundary.release)}</p>
      )}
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

function Disclosure({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex w-full items-start gap-1 rounded-sm py-1 text-left hover:bg-muted focus-visible:outline-ring">
        <ChevronRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" />
        <span className="min-w-0">{label}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}

function Comparison({ data }: { data: BoundaryComparison }) {
  const { t } = useT("engineering");
  const status = data.status === "no_model" ? "missing" : data.status;
  const stale = data.stale_patch || data.stale_model;
  const scope = data.boundary_scope;
  const reason = scope?.reason;
  const result = t(($) => $.boundary.status[status]);
  const compact = status === "not_applicable" && !stale && !data.missing_basis;
  const comparison = <>
    {data.pull_request_id || data.missing_basis === "comparison" ? t(($) => $.boundary.pr) : t(($) => $.boundary.worktree)}
    {data.pr_number && <> <span>#{data.pr_number}</span></>}
  </>;
  const details = (
    <div className="space-y-0.5 text-muted-foreground">
      {reason && <p>{t(($) => $.boundary.scope[reason])}</p>}
      {reason && scope?.repository && <code className="block">{scope.repository}</code>}
      <div className="flex flex-wrap gap-x-1.5">
        {!compact && comparison}
        <code title={[data.base_sha, data.head_sha].filter(Boolean).join(" → ")}>
          {data.base_sha && `${data.base_sha.slice(0, 8)} → `}{data.head_sha.slice(0, 8)}
        </code>
      </div>
      {data.c4_page_slug && <p>{t(($) => $.boundary.model, { page: data.c4_page_slug, version: data.c4_revision_number })}</p>}
      {data.stale_patch && <p className="text-warning">{t(($) => $.boundary.stalePatch)}</p>}
      {data.stale_model && <p className="text-warning">{t(($) => $.boundary.staleModel)}</p>}
    </div>
  );
  if (compact) return <Disclosure label={<>{comparison} · {result}</>}>{details}</Disclosure>;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-medium">{t(($) => $.boundary.title)}</h3>
        <Badge size="sm" variant={stale ? "neutral" : variants[status]} className="h-auto min-h-4.5 max-w-full whitespace-normal leading-tight">
          {stale && status !== "missing" && `${t(($) => $.reviews.history)} · `}{result}
        </Badge>
      </div>
      {details}
      {data.missing_basis && (
        <div className="space-y-1 text-muted-foreground">
          <p>{data.missing_basis === "comparison" ? t(($) => $.boundary.comparison)
            : data.missing_basis === "patch" ? t(($) => $.boundary.patch) : t(($) => $.boundary.selectModel)}</p>
          {data.missing_basis === "patch" && <code className="block break-all rounded-md bg-muted p-2">{data.recovery_action}</code>}
        </div>
      )}
      {status !== "missing" && status !== "not_applicable" && <div className="flex flex-wrap gap-x-2 gap-y-1 tabular-nums">
        {(["allowed", ...kinds] as const).map((kind) => (
          <span key={kind}>{t(($) => $.boundary.kind[kind])} <b className="font-medium">{data[`${kind}_count`]}</b></span>
        ))}
      </div>}
      <div className="divide-y empty:hidden">
        {kinds.map(kind => {
          const groups = Map.groupBy(data.findings.filter(f => f.kind === kind),
            f => JSON.stringify([f.kind, f.rule, f.missing_basis, f.recovery_action]));
          return Array.from(groups, ([key, items]) => <FindingGroup key={key} items={items} />);
        })}
      </div>
      {!!scope?.excluded_paths.length && (
        <Disclosure label={`${t(($) => $.boundary.scope.excluded)} · ${scope.excluded_paths.length}`}>
          {scope.repository && <code>{scope.repository}</code>}
          <ul className="max-h-48 overflow-y-auto text-muted-foreground">
            {scope.excluded_paths.map(path => <li key={path}><code>{path}</code></li>)}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}

function FindingGroup({ items }: { items: BoundaryComparison["findings"] }) {
  const { t } = useT("engineering");
  const { kind, rule, missing_basis, recovery_action } = items[0]!;
  const summary = <>
    <Badge size="sm" variant={kind === "forbidden" ? "destructive" : "warning"}>
      {t(($) => $.boundary.kind[kind])} · {items.length}
    </Badge>{" "}
    {t(($) => $.boundary.rule[rule])}
  </>;
  const locations = <FindingLocations items={items} />;
  return (
    <div className="py-1">
      {items.length > 1 || missing_basis || recovery_action ? (
        <Disclosure label={summary}>
          {missing_basis && <p className="font-medium">{missing_basis}</p>}
          {recovery_action && <p className="text-muted-foreground">{recovery_action}</p>}
          {items.length > 1 && locations}
        </Disclosure>
      ) : summary}
      {items.length === 1 && locations}
    </div>
  );
}

function FindingLocations({ items }: { items: BoundaryComparison["findings"] }) {
  return <ul className="max-h-48 divide-y overflow-y-auto">
    {items.map((f, i) => (
      <li key={i} className="py-1 font-mono empty:hidden">
        {f.file && <code className="block">{[f.file, f.line, f.column].filter(Boolean).join(":")}</code>}
        {(f.source || f.target) && <code className="block text-muted-foreground">{[f.source, f.target].filter(Boolean).join(" → ")}</code>}
        {f.dependency && <code className="block text-muted-foreground">{f.dependency}</code>}
      </li>
    ))}
  </ul>;
}
