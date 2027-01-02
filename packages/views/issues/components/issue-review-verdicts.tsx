"use client";

import { useQuery } from "@tanstack/react-query";
import { ApiError, type ApiClient } from "@multica/core/api";
import { issueReleaseHistoryOptions, issueVerdictsOptions } from "@multica/core/projects/queries";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { RefreshCw } from "@multica/ui/icons";
import { EvidenceLink, TestEvidenceList } from "../../common/test-evidence-list";
import { useT, useTimeAgo } from "../../i18n";
import { ReleaseBoundary, type Reports } from "./issue-boundary-check-card";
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
    const state = v.historical || (!current && v.validity === "valid") ? "superseded" : v.validity;
    const requestId = v.qa_record?.request_recheck ? v.id : v.qa_record?.recheck_of;
    const stage = v.stage_kind === "qa" && (requestId || v.qa_recheck_restricted) ? "scoped_qa" : v.stage_kind;
    return { ...v, current, state, stage, requestId } as const;
  });
  return { ...data, items };
}

type Timeline = ReturnType<typeof selectVerdicts>;
type Patch = Timeline["patches"][number];
type Audit = Awaited<ReturnType<ApiClient["getIssueReleaseHistory"]>>[number];

function samePatch(patch: Patch, other: Pick<Audit, "pull_request_id" | "head_sha" | "base_sha">) {
  return patch.pull_request_id === other.pull_request_id && patch.head_sha === other.head_sha && patch.base_sha === other.base_sha;
}

// History is newest first. A workflow decision may cover several PRs. A managed
// merge also pins its own comparison, unlike a preflight or a webhook observation.
function snapshotFor(patch: Patch, audit?: Audit) {
  if (!audit || !patch.head_sha || !patch.base_sha || patch.state === "closed") return;
  if (audit.pull_request_id && !samePatch(patch, audit)) return;
  return audit.patches.find(p => samePatch(patch, p));
}

// A terminal issue with no verdict rows also has no comparison list. Only
// visible operation snapshots can supply it. Completion pins the final version.
function deliveryPatches(data: Timeline, history: Audit[], completion?: Audit): Patch[] {
  if (data.patches.length || data.items.length) return data.patches;
  const patches = new Map<string, Patch>();
  for (const patch of completion?.patches ?? []) {
    if (snapshotFor(patch, completion)) patches.set(patch.pull_request_id, patch);
  }
  for (const audit of history) {
    if (audit.operation !== "managed_merge" || !audit.allowed) continue;
    const patch = audit.patches.find(p => samePatch(p, audit));
    if (!patch?.head_sha || !patch.base_sha) continue;
    const current = patches.get(patch.pull_request_id);
    if (!current || samePatch(current, patch)) patches.set(patch.pull_request_id, { ...patch, state: "merged" });
  }
  return [...patches.values()];
}

function acceptedFor(patch: Patch, items: Timeline["items"], audit?: Audit) {
  const snapshot = snapshotFor(patch, audit);
  if (!audit || !snapshot) return;
  const accepted = snapshot.contract_snapshot_sha256 !== undefined && audit.allowed ? items.filter(v =>
    samePatch(patch, v) && v.verdict === "approved" && v.contract_snapshot_sha256 === snapshot.contract_snapshot_sha256 &&
    (v.stage === "primary_review" || v.stage === "re_review" || v.stage === "qa") &&
    snapshot.test_evidence.some(e => e.source === "review_attested" && e.accepted &&
      e.verdict_id === v.id && e.stage_kind === v.stage)) : [];
  return { audit, snapshot, accepted: accepted.toReversed() };
}

function deliveryFor(patch: Patch, items: Timeline["items"], history: Audit[], completion?: Audit) {
  const merge = patch.state === "merged" ? history.find(a => a.operation === "managed_merge" && samePatch(patch, a)) : undefined;
  const merged = acceptedFor(patch, items, merge);
  const completed = acceptedFor(patch, items, completion);
  // Keep both receipts. Only repeat the result if completion accepted a new decision.
  const results = merged ? [merged] : [];
  if (completed && (!merged || completed.accepted.some(v => !merged.accepted.includes(v)))) results.push(completed);
  return { patch, results, merged, completed };
}

export function useVerdicts(wsId: string, projectId: string, issueId: string, completed: boolean, status: string) {
  const query = useQuery({ ...issueVerdictsOptions(wsId, projectId, issueId), select: selectVerdicts });
  const data = query.isSuccess && !query.isFetching ? query.data : undefined;
  const enabled = completed && !!projectId && query.isSuccess;
  const history = useQuery({ ...issueReleaseHistoryOptions(wsId, projectId, issueId), enabled });
  const audits = enabled && history.isSuccess && !history.isFetching ? history.data : undefined;
  const completion = audits?.find(a => a.operation === status);
  const deliveries = data && audits ? deliveryPatches(data, audits, completion).map(p => deliveryFor(p, data.items, audits, completion)) : [];
  return { query, data, history, deliveries, completed, completion, loading: enabled && (history.isPending || history.isFetching) };
}

type Verdicts = ReturnType<typeof useVerdicts>;
type Location = { wsId: string; issue: string };

function VerdictError({ error }: { error: Error }) {
  const { t } = useT("engineering");
  return error instanceof ApiError && [403, 404].includes(error.status)
    ? t(($) => $.reviews.restricted) : t(($) => $.reviews.failed);
}

function ReleaseRecord({ audit, patches, location }: { audit: Audit; patches: Audit["patches"]; location: Location }) {
  const { t } = useT("engineering");
  const action = audit.operation === "managed_merge" ? t(($) => $.delivery.atMerge) : t(($) => $.delivery.atCompletion);
  return <DeliveryDisclosure label={`${action} · ${t(($) => $.delivery.audit)}`}>
    <div className="space-y-1 text-micro text-muted-foreground">
      <time dateTime={audit.created_at}>{audit.created_at}</time> · {audit.operation} · {t(($) => $.release.mode[audit.release_gate_mode])}
      {" · "}{audit.allowed ? t(($) => $.delivery.allowed) : t(($) => $.reviews.outcome.blocked)}
      {patches.map(p => <div key={p.pull_request_id}>
        <code className="block">#{p.number} · {p.base_sha} → {p.head_sha}</code>
        {p.check_id && <code className="block">{p.check_id} · {p.boundary_status}</code>}
      </div>)}
      {audit.missing_items.map((item, i) => <p key={i}>{item.detail}</p>)}
    </div>
    <TestEvidenceList {...location} patches={patches} />
  </DeliveryDisclosure>;
}

function DeliveryResults({ result, boundary, location }: { result: Verdicts; boundary: Reports; location?: Location }) {
  const { t } = useT("engineering");
  const { t: issues } = useT("issues");
  const { deliveries, history, loading, completion } = result;
  if (loading) return <Skeleton className="h-6" aria-busy="true" />;
  if (history.isEnabled && history.isError) {
    const denied = history.error instanceof ApiError && [403, 404].includes(history.error.status);
    return <p role="status">{denied ? t(($) => $.delivery.restricted) : t(($) => $.delivery.failed)}</p>;
  }
  const completedPatches = deliveries.flatMap(d => d.completed?.snapshot ?? []);
  return <>
    {deliveries.map(({ patch, results }) => {
      const state = patch.state;
      const label = state === "merged" || state === "closed" || state === "open" || state === "draft"
        ? issues(($) => $.detail[`pull_request_state_${state}`]) : null;
      return <div key={patch.pull_request_id} className="space-y-1 py-1">
        <div className="flex flex-wrap items-center gap-x-1.5 font-medium">
          <span title={patch.repository}>{t(($) => $.boundary.pr)} #{patch.number}</span>
          {label}
          <code className="text-micro text-muted-foreground">{patch.head_sha.slice(0, 8)}</code>
          {location && <span className="font-normal text-muted-foreground">{patch.repository}</span>}
        </div>
        {!results.length && state !== "closed" && <p className="text-muted-foreground">{t(($) => $.delivery.noRecord)}</p>}
        {results.map(({ audit, snapshot, accepted }) => <div key={audit.operation} className="space-y-1">
          <p className="text-muted-foreground">
            {audit.operation === "managed_merge" ? t(($) => $.delivery.atMerge) : t(($) => $.delivery.atCompletion)} · {t(($) => $.release.mode[audit.release_gate_mode])}
            {" · "}{audit.allowed ? t(($) => $.delivery.allowed) : t(($) => $.reviews.outcome.blocked)}
          </p>
          {location ? <ReviewRows {...location} items={accepted} patches={[patch]} mode="accepted" />
            : accepted.map(v => <p key={v.id}>{t(($) => $.reviews.stage[v.stage])} · {t(($) => $.reviews.outcome.approved)}</p>)}
          {!accepted.length && <p>{t(($) => $.delivery.unconfirmed)}</p>}
          <ReleaseBoundary snapshot={snapshot} result={boundary} compact={!location} />
          {audit.operation === "managed_merge" && location && <ReleaseRecord audit={audit} patches={[snapshot]} location={location} />}
        </div>)}
      </div>;
    })}
    <ReleaseGaps deliveries={deliveries} completion={completedPatches.length ? completion : undefined} />
    {location && completion && completedPatches.length > 0 &&
      <ReleaseRecord audit={completion} patches={completedPatches} location={location} />}
  </>;
}

function ReleaseGaps({ deliveries, completion }: Pick<Verdicts, "deliveries" | "completion">) {
  const { t } = useT("engineering");
  const audits = deliveries.flatMap(d => d.merged?.audit ?? []);
  if (completion) audits.push(completion);
  const gaps = audits.flatMap(audit => {
    const action = audit.operation === "managed_merge" ? t(($) => $.delivery.atMerge) : t(($) => $.delivery.atCompletion);
    // Multi-PR gaps only carry their scope in the server's detail. Keep it intact.
    const patch = audit.patches.find(p => p.pull_request_id === audit.pull_request_id);
    const shown = deliveries.find(d => d.patch.pull_request_id === audit.pull_request_id)?.results;
    return audit.missing_items.flatMap(({ code, detail }) => {
      const risk = code === "boundary_uncertain" ? "passed_with_unknowns" : code === "boundary_violated" ? "violated" : null;
      if (risk && patch?.check_id && patch.boundary_status === risk &&
        shown?.some(({ snapshot }) => patch.check_id === snapshot.check_id && snapshot.boundary_status === risk)) return [];
      const stage = code === "review_missing" ? t(($) => $.traceability.review)
        : code === "qa_missing" ? t(($) => $.traceability.qa)
        : code === "tests_missing" ? t(($) => $.release.require_tests) : null;
      const reason = patch && risk ? `#${patch.number} · ${t(($) => $.boundary.title)} · ${t(($) => $.boundary.status[risk])}`
        : patch && stage ? `#${patch.number} · ${stage} · ${t(($) => $.reviews.validity.missing)}` : detail;
      return [{ action, reason, risk, key: JSON.stringify([audit.pull_request_id, code, detail]) }];
    });
  });
  return Array.from(Map.groupBy(gaps, gap => gap.key), ([key, items]) =>
    <p className={items[0]!.risk === "violated" ? "font-medium text-destructive" : "text-warning"} key={key}>
      {items.map(i => i.action).join(" / ")} · {items[0]!.reason}
    </p>);
}

export function ReviewSummary({ result, boundary, closed }: { result: Verdicts; boundary: Reports; closed: boolean }) {
  const { t } = useT("engineering");
  const { query, data } = result;
  if (query.isError) return <p><VerdictError error={query.error} /></p>;
  if (!data) return <Skeleton className="h-4" aria-busy="true" />;
  const { items, patches, restricted_cross_project_count } = data;
  const latest = items.filter(v => v.current && !closed);
  const attention = latest.filter(v => v.state !== "valid" || v.source_mismatch ||
    v.verdict === "changes_requested" || v.verdict === "blocked");
  return <>
    {result.completed && <DeliveryResults result={result} boundary={boundary} />}
    {(attention.length ? attention : latest).map(v => {
      const pr = patches.find(p => p.pull_request_id === v.pull_request_id);
      return <p key={v.id} className={attention.length ? "font-medium text-warning" : undefined}>
        {pr && `#${pr.number} · `}{t(($) => $.reviews.stage[v.stage])} · {v.state !== "valid" ? t(($) => $.reviews.validity[v.state])
          : v.source_mismatch ? t(($) => $.reviews.recheck) : t(($) => $.reviews.outcome[v.verdict])}
      </p>;
    })}
    {!latest.length && !result.deliveries.length && !result.loading && items.length > 0 && <p>{t(($) => $.delivery.history)} · {items.length}</p>}
    {restricted_cross_project_count > 0 && <p>{t(($) => $.reviews.hidden, { count: restricted_cross_project_count })}</p>}
  </>;
}

export function IssueReviewVerdicts({ wsId, result, issue, boundary, closed }: Location & { result: Verdicts; boundary: Reports; closed: boolean }) {
  const { query, deliveries, history, completed, loading } = result;
  const { t } = useT("engineering");
  const { data, isPending, isFetching, error, refetch } = query;
  const title = t(($) => $.reviews.title);
  if (isPending || isFetching || loading) return <Skeleton className="mx-2 h-6" aria-label={title} />;
  if (error) {
    return <div className="flex items-center justify-between gap-2 p-2 text-caption text-muted-foreground" role="status">
      <VerdictError error={error} />
      <Button size="xs" variant="outline" onClick={() => void refetch()}>{t(($) => $.actions.retry)}</Button>
    </div>;
  }
  const current = closed ? deliveries.flatMap(d => d.results.flatMap(r => r.accepted)) : data.items.filter(v => v.current);
  const visible = new Set(current);
  const previous = data.items.filter(v => !visible.has(v));
  return (
    <section aria-label={title} className="min-w-0 px-2 py-2 text-caption">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        <IconButton size="icon-xs" label={t(($) => $.reviews.refresh)} onClick={() => { void refetch(); if (history.isEnabled) void history.refetch(); }}>
          <RefreshCw />
        </IconButton>
      </div>
      {data.restricted_cross_project_count > 0 && (
        <p className="text-muted-foreground">{t(($) => $.reviews.hidden, { count: data.restricted_cross_project_count })}</p>
      )}
      {!data.items.length && !data.restricted_cross_project_count && !deliveries.length && (
        <p className="text-muted-foreground">{t(($) => $.reviews.empty)}</p>
      )}
      {completed && <DeliveryResults result={result} boundary={boundary} location={{ wsId, issue }} />}
      {!closed && <ReviewRows wsId={wsId} issue={issue} items={current} patches={data.patches} mode="current" />}
      {!!previous.length && <DeliveryDisclosure label={`${t(($) => $.delivery.history)} · ${previous.length}`}>
        <ReviewRows wsId={wsId} issue={issue} items={previous} patches={data.patches} mode="archived" />
      </DeliveryDisclosure>}
    </section>
  );
}

function ReviewRows({ items, patches, mode, wsId, issue }: Location & {
  items: Timeline["items"]; patches: Patch[]; mode: "accepted" | "current" | "archived";
}) {
  const { t } = useT("engineering");
  const timeAgo = useTimeAgo();
  const archived = mode === "archived";
  const badge = "h-auto min-h-4.5 max-w-full whitespace-normal leading-tight";
  return (
    <ol className="max-h-96 divide-y overflow-y-auto empty:hidden">
      {items.map((v) => {
        const pr = patches.find(p => p.pull_request_id === v.pull_request_id);
        const state = archived && pr?.head_sha && pr.base_sha && !samePatch(pr, v) ? "stale_patch" : v.state;
        const stale = state === "stale_patch" || state === "stale_contract";
        const recheck = state === "valid" && v.source_mismatch;
        const scope = [clauseVersions(v.affected_clauses), ...v.affected_components, ...v.incremental_recheck_paths].filter(Boolean);
        return <li key={v.id} className="space-y-1 py-2 break-words last:pb-1">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <span className="font-medium">{t(($) => $.reviews.stage[v.stage])}</span>
              <Badge variant={archived || stale || recheck ? "neutral" : tones[v.verdict]} size="sm" className={badge}>{t(($) => $.reviews.outcome[v.verdict])}</Badge>
            </div>
            {mode === "accepted" ? <span className="text-muted-foreground">{t(($) => $.delivery.attested)}</span> :
              <Badge variant={stale || recheck ? "warning" : state === "valid" ? "info" : "neutral"} size="sm" className={badge}>
                {recheck ? t(($) => $.reviews.recheck) : t(($) => $.reviews.validity[state])}
              </Badge>}
          </div>
          <div className="flex flex-wrap items-baseline gap-x-1.5 text-micro text-muted-foreground">
            <span title={v.pull_request_id}>{t(($) => $.boundary.pr)} {pr ? `#${pr.number}` : v.pull_request_id.slice(0, 8)}</span>
            <code>{v.head_sha.slice(0, 8)}</code>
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
  );
}
