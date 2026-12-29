"use client";

import { useState } from "react";
import { ApiError } from "@multica/core/api";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { useApplyWikiImpact } from "@multica/core/projects/mutations";
import type { ImpactPreview } from "@multica/core/projects/queries";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@multica/ui/components/ui/sheet";
import { useT } from "../../../i18n";
import { ApprovalScope } from "./engineering-approval-scope";
import { AppLink } from "../../../navigation";

type Props = { projectId: string; range: string; data: ImpactPreview; selected: ImpactPreview["actions"]; onSelect: (key?: string) => void };

export function ImpactReceiptRow({ item }: { item: ImpactPreview["recorded_actions"][number] }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const href = paths.issueDetail(issueRouteRef({ id: item.issueId, identifier: item.identifier }));
  return <div className="flex flex-wrap items-center gap-2 px-3 py-2">
    <Badge size="sm" variant={item.replayed ? "neutral" : "success"}>
      {item.replayed ? t(($) => $.impactApply.replayed) : item.kind === "notify_in_flight"
        ? t(($) => $.impactApply.delivered) : t(($) => $.impactApply.applied)}
    </Badge>
    {t(($) => $.impactApply[item.kind])}
    <AppLink className="ml-auto font-medium text-info hover:underline" href={item.commentId ? `${href}#comment-${item.commentId}` : href}>
      {item.identifier}
    </AppLink>
  </div>;
}

export function ImpactApplyConfirm({ projectId, range, data, selected, onSelect }: Props) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const [titles, setTitles] = useState<Record<string, string>>({});
  const apply = useApplyWikiImpact(projectId);
  const { source_revision_id: source, basis_revision_id: basis } = data;
  if (!source || !basis || (!data.actions.length && apply.isIdle)) return null;
  const error = apply.error;
  const denied = error instanceof ApiError && [403, 404].includes(error.status);
  const duplicate = error instanceof ApiError && error.status === 409;
  const actions = selected.map(a => ({
    ...a,
    title: a.kind === "create_gap_issue" ? titles[a.key] ?? t(($) => $.impactApply.defaultTitle, {
      ref: a.ref, component: a.component, version: data.to_revision,
    }) : undefined,
  }));
  const issues = new Map(data.in_flight_issues.map(issue => [issue.issue_id, issue]));
  const result = apply.data;
  return <Sheet onOpenChangeComplete={open => {
    if (open || apply.isPending) return;
    apply.reset();
    if (apply.isSuccess) {
      setTitles({});
      onSelect();
    }
  }}>
    <div className="flex items-center justify-between gap-2 border-t px-4 py-3">
      <span className="text-caption text-muted-foreground" aria-live="polite">
        {t(($) => $.impactApply.selection, { selected: actions.length, total: data.actions.length })}
      </span>
      <SheetTrigger render={<Button type="button" size="sm" disabled={!actions.length && !result} />}>
        {result ? t(($) => $.impactApply.results) : t(($) => $.impactApply.review)}
      </SheetTrigger>
    </div>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-sm">
      <SheetHeader className="gap-2 border-b pr-12">
        <SheetTitle>{result ? t(($) => $.impactApply.results) : t(($) => $.impactApply.review)}</SheetTitle>
        <SheetDescription className="text-caption">{t(($) => $.impactApply.once)}</SheetDescription>
      </SheetHeader>
      <div className="min-h-0 space-y-3 overflow-y-auto p-4 text-caption wrap-anywhere" aria-busy={apply.isPending}>
        <p className="flex flex-wrap items-center gap-2 font-medium">
          {data.page_slug}
          <span className="font-mono text-micro text-muted-foreground">{range}</span>
        </p>
        {result ? <div role="status" className="space-y-3">
          {result.approvals?.map(approval => <div key={approval.id} className="space-y-1">
            {approval.clause_id && data.semantic_changes.find(change => change.clause_id === approval.clause_id)?.ref}
            <ApprovalScope approval={approval} />
          </div>)}
          {result.results.map(item => <div className="rounded-md border" key={item.key}><ImpactReceiptRow item={item} /></div>)}
          {result.skippedActions?.map(item => {
            if (item.status === "inapplicable" || !issues.has(item.target_issue_id)) {
              return <p key={item.action_index} className="text-muted-foreground">
                {t(($) => $.impactApply.inapplicable, { number: item.action_index + 1 })}
              </p>;
            }
            return <div key={item.idempotency_key} className="space-y-2 rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge size="sm" variant="warning">{t(($) => $.impactApply.undelivered)}</Badge>
                {t(($) => $.impactApply.notify_in_flight)}
                <span className="ml-auto font-medium">{item.identifier}</span>
              </div>
              <p className="text-muted-foreground">{t(($) => $.impactApply.restoreDiscussion)}</p>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <AppLink target="_blank" rel="noopener noreferrer" className="text-info hover:underline"
                  href={paths.issueDetail(issueRouteRef({ id: item.target_issue_id, identifier: item.identifier }))}>
                  {t(($) => $.impactApply.openDiscussion, { identifier: item.identifier })}
                </AppLink>
                {data.actions.some(a => a.key === item.idempotency_key) && <Button type="button" variant="outline" size="xs" onClick={() => {
                  onSelect(item.idempotency_key);
                  apply.reset();
                }}>{t(($) => $.impactApply.retryReminder)}</Button>}
              </div>
            </div>;
          })}
          {!result.skippedActions && result.noThread > 0 && <p>{t(($) => $.impactApply.noThread, { total: result.noThread })}</p>}
          {!result.skippedActions && result.skipped > result.noThread && <p>{t(($) => $.impactApply.skipped, { total: result.skipped - result.noThread })}</p>}
        </div> : actions.map(a => {
          const issue = a.issueId ? issues.get(a.issueId) : undefined;
          const relation = issue?.links.find(link => link.binding_id === a.bindingId)?.relation_kind;
          return <div key={a.key} className="space-y-2 rounded-md border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={a.kind === "notify_in_flight" ? "warning" : "info"}>{t(($) => $.impactApply[a.kind])}</Badge>
              <span className="font-medium">{a.ref}</span>
              {a.kind === "rebind_unstarted" && relation && <span className="text-muted-foreground">{t(($) => $.clauseBindings[relation])}</span>}
            </div>
            <p>{issue ? <><span className="text-muted-foreground">{issue.identifier}</span> {issue.title}</> : a.component}</p>
            {a.title !== undefined && <label className="block space-y-1.5 text-muted-foreground">
              {t(($) => $.impactApply.title)}
              <Input className="mt-1.5 text-foreground" value={a.title} disabled={apply.isPending}
                onChange={event => setTitles({ ...titles, [a.key]: event.target.value })} />
            </label>}
          </div>;
        })}
        {error && <p role="alert" className="text-destructive">
          {denied ? t(($) => $.wiki.pageUnavailable) : duplicate ? t(($) => $.impactApply.conflict) : t(($) => $.impactApply.error)}
        </p>}
      </div>
      <SheetFooter className="flex-row justify-end border-t">
        <SheetClose render={<Button type="button" variant="outline" size="sm" />}>
          {result ? t(($) => $.impactApply.close) : t(($) => $.actions.cancel)}
        </SheetClose>
        {!result && <Button type="button" size="sm"
          disabled={apply.isPending || !actions.length || actions.some(a => a.title !== undefined && !a.title.trim())}
          onClick={() => apply.mutate({ sourceRevisionId: source, basisRevisionId: basis, actions })}>
          {apply.isPending ? t(($) => $.impactApply.pending) : t(($) => $.impactApply.confirm)}
        </Button>}
      </SheetFooter>
    </SheetContent>
  </Sheet>;
}
