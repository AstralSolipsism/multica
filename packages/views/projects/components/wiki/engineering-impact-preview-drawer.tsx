"use client";

import { type ReactNode, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { impactPreviewOptions, type ImpactPreview, type ImpactRequest } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Button } from "@multica/ui/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@multica/ui/components/ui/sheet";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Copy, Network } from "@multica/ui/icons";
import { copyText } from "@multica/ui/lib/clipboard";
import { useT } from "../../../i18n";
import { EngineeringIssueStatus } from "./engineering-issue-status";
import { ImpactApplyConfirm, ImpactReceiptRow } from "./engineering-impact-apply-confirm";
import { ApprovalScope } from "./engineering-approval-scope";
import { AppLink } from "../../../navigation";
import { WikiAgentPanel } from "./engineering-wiki-agent-panel";

type Props = { projectId: string; request: ImpactRequest };

export function ImpactPreviewDrawer({ compact, ...props }: Props & { compact?: boolean }) {
  const { t } = useT("engineering");
  const title = t(($) => $.impactPreview.title);
  return <Sheet>
    <SheetTrigger render={<Button type="button" variant={compact ? "ghost" : "outline"} size={compact ? "icon-xs" : "xs"} aria-label={title} title={title} />}>
      <Network aria-hidden="true" />{!compact && title}
    </SheetTrigger>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
      <SheetHeader className="border-b pr-12">
        <SheetTitle>{t(($) => $.impactPreview.title)}</SheetTitle>
        <SheetDescription>{t(($) => $.impactPreview.readOnly)}</SheetDescription>
      </SheetHeader>
      <Preview {...props} />
    </SheetContent>
  </Sheet>;
}

function Preview({ projectId, request }: Props) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const query = useQuery(impactPreviewOptions(wsId, projectId, request));
  if (query.isError) {
    const denied = query.error instanceof ApiError && [403, 404].includes(query.error.status);
    return <div className="space-y-2 p-4 text-caption" role="alert">
      <p>{denied ? t(($) => $.wiki.pageUnavailable) : t(($) => $.impactPreview.error)}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>{t(($) => $.actions.retry)}</Button>
    </div>;
  }
  if (!query.data || !query.isFetchedAfterMount && query.isFetching) return <Skeleton aria-busy="true" className="m-4 h-32" />;
  const { basis_revision_id, source_revision_id } = query.data;
  return <Report key={`${basis_revision_id}:${source_revision_id}`} request={request} wsId={wsId} projectId={projectId} data={query.data} />;
}

function Group({ title, children }: { title: string; children: ReactNode[] }) {
  if (!children.length) return null;
  return <section className="overflow-hidden rounded-lg border">
    <h3 className="flex items-center justify-between gap-2 bg-muted/50 px-3 py-2 font-medium">
      {title}<span className="tabular-nums text-muted-foreground">{children.length}</span>
    </h3>
    <ul className="divide-y border-t">{children}</ul>
  </section>;
}

const row = "space-y-1 px-3 py-2";
const detail = "text-micro text-muted-foreground";

function Change({ change }: { change: ImpactPreview["semantic_changes"][number] }) {
  const { t } = useT("engineering");
  const edit = change.edit_kind;
  const op = change.operation;
  const edge = change.edge?.after ?? change.edge?.before;
  return <div className="space-y-1 border-t px-3 py-2">
    <div className="flex flex-wrap items-center gap-1.5">
      <strong className="font-medium">{change.ref}</strong>{edge?.label}
      {change.element && (change.element.after ?? change.element.before)?.title}
      {op !== "inspect" && <span className={detail}>{op === "added" ? t(($) => $.wiki.diffAdded) :
        op === "removed" ? t(($) => $.wiki.diffRemoved) : t(($) => $.wiki.diffModified)}</span>}
      {edit && <Badge size="sm" variant={edit === "contract_change" ? "info" : "neutral"}>
        {edit === "editorial" ? t(($) => $.wiki.clauseEditorial) : edit === "fact_sync" ?
          t(($) => $.wiki.clauseFact) : t(($) => $.wiki.clauseChange)}
      </Badge>}
    </div>
    {change.lineage.length > 0 && <p className={detail}>{change.lineage.join(" · ")}</p>}
    {change.element && (["path", "test"] as const).map(key => {
      const before = [change.element?.before?.metadata[key]].flat().join(", ");
      const after = [change.element?.after?.metadata[key]].flat().join(", ");
      return before !== after && op !== "inspect" && <div key={key} className="font-mono text-micro">
        <span className="text-muted-foreground">{`metadata.${key} `}</span>{before || "—"} → {after || "—"}
      </div>;
    })}
  </div>;
}

function Report({ data, wsId, projectId, request }: Props & { data: ImpactPreview; wsId: string }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const [picked, setPicked] = useState(new Set<string>());
  const selected = data.actions.filter(a => picked.has(a.key));
  const byTarget = new Map<string, ImpactPreview["actions"]>();
  for (const a of data.actions) {
    const key = a.bindingId ?? a.component;
    if (key) {
      const group = byTarget.get(key) ?? [];
      group.push(a);
      byTarget.set(key, group);
    }
  }
  const options = (key: string, name: string) => byTarget.get(key)?.map(action => (
    <label key={action.key} className="flex w-fit cursor-pointer items-center gap-2 py-1 text-caption text-foreground">
      <Checkbox checked={picked.has(action.key)} onCheckedChange={checked => {
        const next = new Set(picked);
        if (checked) next.add(action.key);
        else next.delete(action.key);
        setPicked(next);
      }} />
      {t(($) => $.impactApply[action.kind])}
      <span className="text-micro text-muted-foreground">{action.ref}</span>
      {action.noThread && <Badge size="sm" variant="warning">{t(($) => $.impactApply.noOpenThread)}</Badge>}
      <span className="sr-only">{name}</span>
    </label>
  ));
  const u = data.uncertainties;
  const version = (n: number) => t(($) => $.wiki.versionPill, { number: n });
  const range = [data.from_revision ? version(data.from_revision) : "", data.to_revision ? version(data.to_revision) : t(($) => $.wiki.clauseDraft)].filter(Boolean).join(" → ");
  const tone = { affected: "info", insufficient_coverage: "warning", confirmed_no_impact: "success", no_links_found: "neutral" } as const;
  const refs = [projectId, data.page_slug, range, ...u.unregistered].join(" · ");
  const prompt = t(($) => $.impactPreview.prompt, { refs });
  async function investigate() {
    if (await copyText(prompt)) toast.success(t(($) => $.impactPreview.copied));
    else toast.error(t(($) => $.impactPreview.copyFailed));
  }
  const issueRow = (issue: ImpactPreview["in_flight_issues"][number]) => <li key={issue.issue_id} className={row}>
    <div className="flex flex-wrap items-baseline gap-x-2">
      <AppLink className="min-w-0 flex-1 font-medium hover:underline" href={paths.issueDetail(issueRouteRef({ id: issue.issue_id, identifier: issue.identifier }))}>
        <span className="text-muted-foreground">{issue.identifier}</span> {issue.title}
      </AppLink>
      <span className={detail}><EngineeringIssueStatus wsId={wsId} status={issue.status} /></span>
    </div>
    {issue.links.map((link, i) => <div className={detail} key={i}>
      {link.path.join(" → ")} · {link.relation_kind ? t(($) => $.clauseBindings[link.relation_kind!]) : t(($) => $.traceability.revision_source)}
      {link.basis_revision && ` ${version(link.basis_revision)} →`}{link.target_revision && ` ${version(link.target_revision)}`}
      {link.patches.map(pr => <a key={pr.pull_request_id} className="ml-2 text-info hover:underline" href={pr.html_url} target="_blank" rel="noopener noreferrer">#{pr.number} ↗</a>)}
      {link.binding_id && options(link.binding_id, issue.identifier)}
    </div>)}
  </li>;
  const report = <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-caption wrap-anywhere">
    <section className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="font-medium">{data.page_slug}</span><span className={detail}>{range}</span>
        <Badge className="ml-auto" variant={tone[data.outcome]}>{t(($) => $.impactPreview[data.outcome])}</Badge>
      </div>
      {data.semantic_changes.map((change, i) => <Change key={i} change={change} />)}
      {!data.semantic_changes.length && <p className="px-3 pb-2 text-muted-foreground">{t(($) => $.wiki.diffNoChanges)}</p>}
    </section>
    {data.approvals?.map(approval => <section key={approval.id ?? request.proposal_id} className="space-y-1 rounded-lg border px-3 py-2">
      {approval.clause_id && data.semantic_changes.find(change => change.clause_id === approval.clause_id)?.ref}
      <ApprovalScope approval={approval} />
    </section>)}
    {(data.outcome === "insufficient_coverage" || u.unregistered.length > 0) && <section role="status" className="space-y-1.5 rounded-lg border border-dashed bg-muted/30 px-3 py-2">
      <h3 className="font-medium">{t(($) => $.impactPreview.uncertainties)}</h3>
      {u.restricted_cross_project_count > 0 && <p>{t(($) => $.reviews.hidden, { count: u.restricted_cross_project_count })}</p>}
      {u.pagination_truncated && <p>{t(($) => $.impactPreview.truncated)}</p>}
      {u.unmapped_paths.length > 0 && <p>{t(($) => $.impactPreview.unmapped)} · {u.unmapped_paths.join(", ")}</p>}
      {u.unregistered.length > 0 && <>
        <p>{t(($) => $.impactPreview.unregistered)} · {u.unregistered.join(", ")}</p>
        <Button type="button" variant="outline" size="xs" onClick={() => void investigate()}><Copy />{t(($) => $.impactPreview.investigate)}</Button>
      </>}
      <WikiAgentPanel projectId={projectId} request={request.proposal_id ? { page_slug: request.page_slug, to_revision: data.from_revision } : request} initialQuestion={prompt} />
    </section>}
    <Group title={t(($) => $.impactPreview.unstarted)}>{data.in_flight_issues.filter(v => v.status_category === "unstarted").map(issueRow)}</Group>
    <Group title={t(($) => $.impactPreview.started)}>{data.in_flight_issues.filter(v => v.status_category !== "unstarted").map(issueRow)}</Group>
    <Group title={t(($) => $.impactApply.results)}>{data.recorded_actions.map(item =>
      <li key={item.key}><ImpactReceiptRow item={item} /></li>)}</Group>
    <Group title={t(($) => $.impactPreview.implementations)}>{data.existing_implementations.map(item =>
      <li key={item.page_slug + "#" + item.fqn} className={row}>
        <AppLink className="font-medium hover:underline" href={paths.projectDetail(projectId, { tab: "wiki", page: item.page_slug })}>
          {item.title} · {item.fqn}
        </AppLink>
        <p className={detail}>{item.path.join(" → ")} · {version(item.revision_number)}</p>
        {item.paths.map(path => <code className="block text-micro" key={path}>{path}</code>)}
        {options(item.page_slug + "#" + item.fqn, item.title)}
      </li>)}</Group>
    <Group title={t(($) => $.wiki.c4.tests)}>{data.verification_entries.map((v, i) =>
      <li key={i} className={row}><code>{v.entry}</code><p className={detail}>{v.path.join(" → ")}</p></li>)}</Group>
    <Group title={t(($) => $.impactPreview.historical)}>{data.historical_issues.map(issueRow)}</Group>
    <Group title={t(($) => $.impactPreview.paths)}>{data.paths.map((path, i) =>
      <li className={row} key={i}>{path.join(" → ")}</li>)}</Group>
  </div>;
  return <>
    {report}
    <ImpactApplyConfirm range={range} projectId={projectId} data={data} selected={selected} onSelect={key => setPicked(new Set(key ? [key] : []))} />
  </>;
}
