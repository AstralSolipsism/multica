"use client";

import { useQuery } from "@tanstack/react-query";
import { type BoundaryComparison, issueBoundaryCheckOptions } from "@multica/core/projects/queries";
import { useWorkspacePaths } from "@multica/core/paths";
import { c4Options } from "@multica/core/projects/c4-queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { ArrowRight } from "@multica/ui/icons";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { DeliveryDisclosure } from "./delivery-disclosure";

const variants = { not_applicable: "neutral", missing: "warning", passed: "success", passed_with_unknowns: "warning", violated: "destructive", unknown: "neutral" } as const;
const kinds = ["forbidden", "unknown", "uncovered"] as const;

type Location = { wsId: string; projectId: string };

function outdated(report: BoundaryComparison) {
  return report.stale_patch || report.stale_model;
}

export function useBoundaryReports(wsId: string, projectId: string, issueId: string, enabled: boolean) {
  const query = useQuery({ ...issueBoundaryCheckOptions(wsId, projectId, issueId), enabled });
  const data = enabled && query.isSuccess && !query.isFetching ? query.data : null;
  const reports = data ? [data, ...(data.additional_reports ?? [])].filter(
    report => report.status !== "no_model" || report.missing_basis,
  ) : [];
  const current = reports.filter(r => !outdated(r) && !r.missing_basis && r.status !== "missing" && r.status !== "unknown");
  const conflicts = current.reduce((n, r) => n + r.forbidden_count, 0);
  const uncertain = current.reduce((n, r) => n + r.unknown_count + r.uncovered_count, 0);
  return { query, reports, candidates: data?.binding_candidates, conflicts, uncertain, current };
}

type Reports = ReturnType<typeof useBoundaryReports>;

export function BoundarySummary({ result }: { result: Reports }) {
  const { t } = useT("engineering");
  const { t: common } = useT("common");
  const { query, reports, conflicts, uncertain, current } = result;
  if (query.isFetching) return <span aria-busy="true">{common(($) => $.loading)}</span>;
  if (query.isError) return <p>{t(($) => $.boundary.failed)}</p>;
  return <>
    {conflicts > 0 && <>
      <p className="font-medium text-destructive">{t(($) => $.delivery.conflicts, { total: conflicts })}</p>
      <p>{t(($) => $.delivery.impact)}</p>
    </>}
    {uncertain > 0 && <p className="text-warning">{t(($) => $.delivery.uncertain, { total: uncertain })}</p>}
    {reports.some(outdated) && <p>{t(($) => $.delivery.outdated)}</p>}
    {(!reports.length || reports.some(r => r.missing_basis || r.status === "missing" || r.status === "unknown")) &&
      <p>{t(($) => $.delivery.unverified)}</p>}
    {!!current.length && current.length === reports.length && current.every(r => r.status === "not_applicable") && <p>{t(($) => $.boundary.status.not_applicable)}</p>}
    {!!reports.length && current.length === reports.length && current.some(r => r.status === "passed")
      && current.every(r => r.status === "passed" || r.status === "not_applicable") &&
      <p>{t(($) => $.boundary.title)} · {t(($) => $.boundary.status.passed)}</p>}
  </>;
}

export function IssueBoundaryCheckCard({ result, ...location }: Location & { result: Reports }) {
  const { t } = useT("engineering");
  const { reports, candidates, query } = result;
  if (query.isError) return <button className="p-2 text-caption" onClick={() => void query.refetch()}>
    {t(($) => $.boundary.failed)} {t(($) => $.actions.retry)}
  </button>;
  if (!reports.length) return null;
  const priority = (r: BoundaryComparison) => outdated(r) || r.status === "not_applicable" ? 2 : r.forbidden_count ? 0 : 1;
  return (
    <section aria-label={t(($) => $.boundary.title)} className="min-w-0 divide-y px-2 text-caption wrap-anywhere">
      {reports.toSorted((a, b) => priority(a) - priority(b)).map(report => (
        <div className="py-2" key={report.pull_request_id ?? "worktree"}>
          <Comparison data={report} {...location} />
        </div>
      ))}
      {!!candidates?.length && (
        <div className="space-y-2 border-t pt-2">
          <DeliveryDisclosure label={t(($) => $.boundary.candidates)}>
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
          </DeliveryDisclosure>
        </div>
      )}
    </section>
  );
}

function ReportDetails({ data, projectId }: { data: BoundaryComparison; projectId: string }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const scope = data.boundary_scope;
  const reason = scope?.reason;
  // Whole-comparison exclusions keep their paths on the report. Mixed reports list only the excluded subset.
  const excluded = reason ? data.changed_paths ?? scope?.excluded_paths : scope?.excluded_paths;
  return (
    <div className="space-y-1 text-muted-foreground">
      {reason && <p>{t(($) => $.boundary.scope[reason])}</p>}
      {scope?.repository && <code className="block">{scope.repository}</code>}
      <code className="block">{[data.base_sha, data.head_sha].filter(Boolean).join(" → ")}</code>
      {data.c4_page_slug && <AppLink className="text-info hover:underline"
        href={paths.projectDetail(projectId, { tab: "wiki", page: data.c4_page_slug, history: true, rev: data.c4_revision_number })}>
        {t(($) => $.boundary.model, { page: data.c4_page_slug, version: data.c4_revision_number })}
      </AppLink>}
      {data.recovery_action && <code className="block rounded-md bg-muted p-2">{data.recovery_action}</code>}
      {!!excluded?.length && (
        <DeliveryDisclosure label={`${t(($) => $.boundary.scope.excluded)} · ${excluded.length}`}>
          <ul className="max-h-48 overflow-y-auto">
            {excluded.map(path => <li key={path}><code>{path}</code></li>)}
          </ul>
        </DeliveryDisclosure>
      )}
    </div>
  );
}

function Comparison({ data, wsId, projectId }: Location & { data: BoundaryComparison }) {
  const { t } = useT("engineering");
  const stale = outdated(data);
  const status = data.status === "no_model" ? "missing" : data.status;
  const current = data.missing_basis ? "missing" : status;
  const details = <ReportDetails data={data} projectId={projectId} />;
  const comparison = <>
    {data.pull_request_id || data.missing_basis === "comparison" ? t(($) => $.boundary.pr) : t(($) => $.boundary.worktree)}
    {data.pr_number && <> <span>#{data.pr_number}</span></>}
  </>;
  if (current === "not_applicable" && !stale) {
    return <DeliveryDisclosure label={<>{comparison} · {t(($) => $.boundary.status[current])}</>}>{details}</DeliveryDisclosure>;
  }
  const findings = <div className="divide-y empty:hidden">
    {kinds.map(kind => {
      const groups = Map.groupBy(data.findings.filter(f => f.kind === kind),
        f => JSON.stringify([f.kind, f.rule, f.missing_basis, f.recovery_action, kind === "forbidden" && [f.source, f.target]]));
      return Array.from(groups, ([key, items]) =>
        <FindingGroup key={key} items={items} data={data} wsId={wsId} projectId={projectId} />);
    })}
  </div>;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{t(($) => $.boundary.title)} · {comparison}</h3>
        <Badge size="sm" variant={stale ? "neutral" : variants[current]}>
          {stale ? t(($) => $.delivery.outdated) : t(($) => $.boundary.status[current])}
        </Badge>
      </div>
      {data.stale_patch && <p>{t(($) => $.boundary.stalePatch)}</p>}
      {data.stale_model && <p>{t(($) => $.boundary.staleModel)}</p>}
      {data.missing_basis && <p>{data.missing_basis === "comparison" ? t(($) => $.boundary.comparison)
        : data.missing_basis === "patch" ? t(($) => $.boundary.patch) : t(($) => $.boundary.selectModel)}</p>}
      {!stale && !data.missing_basis && findings}
      <DeliveryDisclosure label={t(($) => $.delivery.report)}>
        {details}
        {stale && <>
          <p>{t(($) => $.reviews.history)} · {t(($) => $.boundary.status[status])}</p>
          {findings}
        </>}
        {data.allowed_count > 0 && <p>{t(($) => $.boundary.kind.allowed)} · {data.allowed_count}</p>}
      </DeliveryDisclosure>
    </div>
  );
}

function Dependency({ data, wsId, projectId, finding }: Location & {
  data: BoundaryComparison; finding: BoundaryComparison["findings"][number];
}) {
  const { t } = useT("engineering");
  const { data: model, isSuccess } = useQuery({
    ...c4Options(wsId, projectId, data.c4_page_slug, data.c4_revision_number),
    enabled: !!data.c4_page_slug && data.c4_revision_number > 0,
  });
  const title = (id?: string) => isSuccess && model.revision_number === data.c4_revision_number
    && (!data.c4_revision_id || model.revision_id === data.c4_revision_id)
    && model.elements.find(e => e.id === id)?.title;
  return <div className="my-2 flex items-center gap-2 font-medium">
    <span className="flex-1 rounded-md border p-2 text-center">{title(finding.source) || finding.source}</span>
    <span className="flex flex-col items-center text-destructive">{t(($) => $.delivery.depends)}<ArrowRight className="size-4" /></span>
    <span className="flex-1 rounded-md border p-2 text-center">{title(finding.target) || finding.target}</span>
  </div>;
}

function FindingGroup({ items, ...location }: Location & { data: BoundaryComparison; items: BoundaryComparison["findings"] }) {
  const { t } = useT("engineering");
  const first = items[0]!;
  const { kind, rule, missing_basis, recovery_action } = first;
  const summary = <>
    <Badge size="sm" variant={kind === "forbidden" ? "destructive" : "warning"}>
      {t(($) => $.boundary.kind[kind])} · {items.length}
    </Badge>{" "}
    {t(($) => $.boundary.rule[rule])}
  </>;
  const conflict = kind === "forbidden";
  return (
    <div className="py-1">
      {conflict && <>
        {first.source && first.target && <Dependency {...location} finding={first} />}
        <p>{summary}</p>
      </>}
      <DeliveryDisclosure label={conflict ? t(($) => $.delivery.evidence) : summary}>
        {missing_basis && <p className="font-medium">{missing_basis}</p>}
        {recovery_action && <p className="text-muted-foreground">{recovery_action}</p>}
        <FindingLocations items={items} />
      </DeliveryDisclosure>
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
