"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useCreateComment } from "@multica/core/issues/mutations";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { traceabilityOptions, type TraceBinding, type TraceRow } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { ChevronRight } from "@multica/ui/icons";
import { useDownloadAttachment } from "../../editor/use-download-attachment";
import { useT, useTimeAgo } from "../../i18n";
import { EngineeringIssueStatus } from "./engineering-issue-status";
import { PanelDisclosure } from "../../layout/panel-nav";
import { AppLink } from "../../navigation";

const columns = ["implementation", "tests", "review", "qa"] as const;
type Column = typeof columns[number];
const tones = {
  unregistered: "neutral", unverified: "warning", verified: "success", needs_confirmation: "info", unknown: "neutral",
} as const;
const link = "text-info hover:underline";
const chevron = "size-3.5 shrink-0 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none";

function StateBadge({ state }: { state: TraceRow["current_applicability"] }) {
  const { t } = useT("engineering");
  return <Badge variant={tones[state]} size="sm">{t(($) => $.traceability[state])}</Badge>;
}

type Props = { wsId: string; projectId: string; clause: string };

export function TraceabilityGroup({ children, ...props }: Props & { children: React.ReactNode }) {
  return <Collapsible className="border-t">
    <CollapsibleTrigger className="group flex w-full flex-wrap items-center gap-2 rounded-sm px-2 py-2 text-left hover:bg-muted/50">
      <ChevronRight className={chevron} aria-hidden="true" />
      {children}
    </CollapsibleTrigger>
    <CollapsibleContent><TraceabilityMatrix {...props} /></CollapsibleContent>
  </Collapsible>;
}

function TraceabilityMatrix({ wsId, projectId, clause }: Props) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const query = useQuery(traceabilityOptions(wsId, projectId, clause));
  const row = query.data?.items[0];
  if (query.isPending) return <Skeleton className="mb-2 h-16" aria-busy="true" />;
  if (query.isError || !row) return <Button size="xs" variant="ghost" onClick={() => void query.refetch()}>{t(($) => $.clauseBindings.loadFailed)}</Button>;
  const restricted = query.data.restricted_cross_project_count;
  return <div className="space-y-2 px-2 pb-3 pt-1">
    <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
      {t(($) => $.reviews.current)} <StateBadge state={row.current_applicability} />
      {restricted > 0 && <span>{t(($) => $.reviews.hidden, { count: restricted })}</span>}
    </div>
    {row.components.map(c => <div key={c.page_id + c.fqn} className="flex flex-wrap items-baseline gap-x-2 break-all">
      <AppLink className={link} href={paths.projectDetail(projectId, { tab: "wiki", page: c.page_slug })}>{c.fqn}</AppLink>
      <span className="text-muted-foreground">{t(($) => $.wiki.c4[c.status])} · {t(($) => $.wiki.versionPill, { number: c.revision_number })}</span>
      <code className="text-micro">{c.current_paths.join(", ")}</code>
      {c.tests.map(test => <code key={test} className="text-micro text-muted-foreground">{test}</code>)}
    </div>)}
    {row.bindings.length > 0 ? <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-96 table-fixed text-left" aria-label={t(($) => $.traceability.title)}>
        <thead className="bg-muted/60 text-muted-foreground"><tr>{columns.map(column =>
          <th key={column} scope="col" className="px-2 py-1.5 font-medium">{t(($) => $.traceability[column])}</th>)}</tr></thead>
        {row.bindings.map(b => <BindingRows key={b.id} wsId={wsId} binding={b} history={row.historical_verifications} refresh={query.refetch} />)}
      </table>
    </div> : !restricted && <p className="text-muted-foreground">{t(($) => $.traceability.empty)}</p>}
    {row.revision_sources.map(s => <div key={s.issue_id+s.revision_number} className="flex flex-wrap gap-x-2 text-muted-foreground">
      <span>{t(($) => $.traceability.revision_source)} · {t(($) => $.wiki.versionPill, { number: s.revision_number })}</span>
      <AppLink className={link} href={paths.issueDetail(issueRouteRef({ id: s.issue_id, identifier: s.issue_identifier }))}>
        {s.issue_identifier} {s.issue_title}
      </AppLink>
    </div>)}
  </div>;
}

function inColumn(v: TraceBinding["verdicts"][number], column: Column) {
  if (column === "tests") return v.evidence_refs.some(e => e.test_passed);
  if (column === "review") return v.stage_kind !== "qa";
  if (column === "qa") return v.stage_kind === "qa";
  return true;
}

type BindingProps = { wsId: string; binding: TraceBinding; refresh: () => void };

function BindingRows({ wsId, binding: b, history, refresh }: BindingProps & { history: TraceRow["historical_verifications"] }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const [selected, select] = useState<Column>();
  const id = useId();
  const issue = paths.issueDetail(issueRouteRef({ id: b.issueId, identifier: b.issue_identifier }));
  const target = paths.projectDetail(b.targetProjectId, { tab: "wiki", page: b.pageSlug, history: true, rev: b.target?.revisionNumber });
  return <tbody className="border-t">
    <tr><th colSpan={4} scope="rowgroup" className="px-2 pt-2 font-normal">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <AppLink href={issue} className="break-words font-medium hover:underline"><span className="text-muted-foreground">{b.issue_identifier}</span> {b.issue_title}</AppLink>
        <span className="text-micro text-muted-foreground"><EngineeringIssueStatus wsId={wsId} status={b.issue_status} /></span>
        <span className="ml-auto text-micro">{t(($) => $.clauseBindings[b.relationKind])}</span>
        <AppLink className={link} href={target}>
          {b.basis && <>{t(($) => $.clauseBindings.basis)} {t(($) => $.wiki.versionPill, { number: b.basis.revisionNumber })} → </>}
          {t(($) => $.clauseBindings.target)} {t(($) => $.wiki.versionPill, { number: b.target?.revisionNumber })}
        </AppLink>
        {b.historical && <Badge size="sm" variant="neutral">{t(($) => $.clauseBindings.historical)}</Badge>}
      </div>
    </th></tr>
    <tr>{columns.map(column => {
      const previous = history.find(h => h.issue_id === b.issueId
        && b.verdicts.some(v => v.id === h.verdict_id && inColumn(v, column)));
      const note = b.cells[column] !== "verified" && b.notes.some(n => n.column === column);
      return <td key={column} className="p-1 align-top">
        <button type="button" className="group flex w-full flex-col items-start gap-1 rounded-sm p-1 text-left hover:bg-muted aria-expanded:bg-muted"
          aria-label={`${b.issue_identifier} · ${t(($) => $.traceability[column])} · ${t(($) => $.traceability[note ? "note" : b.cells[column]])}`}
          aria-expanded={selected === column} aria-controls={selected === column ? id : undefined}
          onClick={() => select(selected === column ? undefined : column)}>
          <span className="flex items-center gap-1">
            {note ? <Badge variant="outline" size="sm">{t(($) => $.traceability.note)}</Badge> : <StateBadge state={b.cells[column]} />}
            <ChevronRight className={chevron} aria-hidden="true" />
          </span>
          <span className="text-micro text-muted-foreground">{previous ? `${t(($) => $.reviews.history)} · v${previous.revision_number}` : "—"}</span>
        </button>
      </td>;
    })}</tr>
    <tr><td colSpan={4} className="p-0">
      <PanelDisclosure id={id} open={!!selected}>
        {selected && <CellDetail key={selected} wsId={wsId} issue={issue} binding={b} column={selected} refresh={refresh} />}
      </PanelDisclosure>
    </td></tr>
  </tbody>;
}

function CellDetail({ wsId, binding: b, column, issue, refresh }: BindingProps & { column: Column; issue: string }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const timeAgo = useTimeAgo();
  const download = useDownloadAttachment();
  const validity = (v: TraceBinding["verdicts"][number]) => {
    if (!v.latest) return t(($) => $.reviews.history);
    if (v.validity !== "valid") return t(($) => $.reviews.validity[v.validity]);
    const missingResult = column === "tests" && v.evidence_refs.some(e => e.test_passed && e.unavailable);
    return v.source_mismatch || missingResult ? t(($) => $.reviews.recheck) : t(($) => $.reviews.validity.valid);
  };
  const pullRequest = (p: TraceBinding["patches"][number]) =>
    <a key={p.pull_request_id} className={link} href={p.html_url} target="_blank" rel="noopener noreferrer">{t(($) => $.boundary.pr)} #{p.number} ↗</a>;
  const revision = (c: { page_slug: string; revision_number: number; section_anchor: string }) =>
    <AppLink className={link} href={paths.projectDetail(b.targetProjectId, { tab: "wiki", page: c.page_slug, history: true, rev: c.revision_number })}>
      {c.page_slug}#{c.section_anchor} · {t(($) => $.wiki.versionPill, { number: c.revision_number })}
    </AppLink>;
  return <div className="space-y-2 border-t bg-muted/30 p-2 wrap-anywhere">
    <div className="flex items-center gap-2 font-medium">{t(($) => $.traceability[column])}<StateBadge state={b.cells[column]} /></div>
    {column === "implementation" && <>
      {b.patches.map(p => {
        const boundary = p.boundary_status;
        return <div key={p.pull_request_id} className="flex flex-wrap gap-x-2">
          {pullRequest(p)}
          <code title={`${p.base_sha} → ${p.head_sha}`}>{p.base_sha.slice(0, 8)} → {p.head_sha.slice(0, 8)}</code>
          {boundary !== "no_model" && <span>{t(($) => $.boundary.title)} · {p.stale_model ? t(($) => $.boundary.staleModel) : t(($) => $.boundary.status[boundary])}</span>}
        </div>;
      })}
      {b.receipts.map(r => <div key={r.id} className="flex flex-wrap gap-x-2 text-muted-foreground">
        <code title={r.snapshot_sha256}>{r.snapshot_sha256.slice(0, 8)}</code>
        {r.workflow_step} · {r.omitted ? t(($) => $.traceability.omitted) : t(($) => $.traceability.assembled)} {revision(r.clause)}
      </div>)}
    </>}
    {column !== "implementation" && b.verdicts.filter(v => inColumn(v, column)).map(v =>
      <div key={v.id} className="space-y-1 border-t pt-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span>{t(($) => $.reviews.stage[v.stage_kind])} · {t(($) => $.reviews.outcome[v.verdict])}</span>
          {b.patches.filter(p => p.pull_request_id === v.pull_request_id).map(pullRequest)}
          {revision(v.clause)}
          <code title={`${v.base_sha} → ${v.head_sha}`}>{v.head_sha.slice(0, 8)}</code>
          <span className="text-muted-foreground">{validity(v)}</span>
          <time title={v.created_at} dateTime={v.created_at} className="ml-auto text-muted-foreground">{timeAgo(v.created_at)}</time>
        </div>
        {v.summary && <p>{v.summary}</p>}
        <div className="flex flex-wrap gap-x-3 empty:hidden">
          {v.evidence_refs.filter(e => column !== "tests" || e.test_passed).map(e => e.unavailable ? <span key={e.id} className="text-warning">{t(($) => $.traceability.unavailable)}</span>
            : e.kind === "comment" ? <AppLink key={e.id} className={link} href={`${issue}#comment-${e.id}`}>{t(($) => $.reviews.comment)} · {t(($) => $.wiki.versionPill, { number: e.revision })}</AppLink>
            : e.kind === "attachment" && <button key={e.id} type="button" className={link} onClick={() => void download(e.id, wsId)}>{t(($) => $.reviews.attachment)} {e.id.slice(0, 6)}</button>)}
        </div>
      </div>)}
    {b.notes.filter(n => n.column === column).map(n => <p key={n.comment_id}>
      <AppLink className={link} href={`${issue}#comment-${n.comment_id}`}>{t(($) => $.traceability.note)}</AppLink> · {n.reason}
    </p>)}
    {!b.historical && b.cells[column] !== "verified" && b.target && <NoteEditor key={b.targetVersionId} binding={b} column={column} refresh={refresh} />}
  </div>;
}

function NoteEditor({ binding, column, refresh }: Pick<BindingProps, "binding" | "refresh"> & { column: Column }) {
  const { t } = useT("engineering");
  const [reason, setReason] = useState("");
  const save = useCreateComment(binding.issueId);
  return <Collapsible>
    <CollapsibleTrigger className="group flex items-center gap-1 text-muted-foreground hover:text-foreground">
      <ChevronRight className={chevron} aria-hidden="true" />{t(($) => $.traceability.note)}
    </CollapsibleTrigger>
    <CollapsibleContent>
      <form className="space-y-2 pt-2" onSubmit={async event => {
        event.preventDefault();
        const content = `/note N/A ${column} ${binding.id} ${binding.targetVersionId}\n${reason.trim()}`;
        try {
          await save.mutateAsync({ content, optimistic: false });
          setReason("");
          refresh();
        } catch { toast.error(t(($) => $.traceability.failed)); }
      }}>
        <label className="block space-y-1 text-muted-foreground">
          <span>{t(($) => $.traceability.reason)}</span>
          <Textarea required value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        <Button type="submit" size="xs" disabled={!reason.trim() || save.isPending}>{t(($) => $.traceability.save)}</Button>
      </form>
    </CollapsibleContent>
  </Collapsible>;
}
