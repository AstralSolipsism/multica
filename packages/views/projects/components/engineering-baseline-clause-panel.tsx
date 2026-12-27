"use client";

import { useState } from "react";
import { toast } from "sonner";
import { errorCode, type WikiClause } from "@multica/core/api";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { useActivateWikiClause } from "@multica/core/projects/mutations";
import { Button } from "@multica/ui/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@multica/ui/components/ui/alert-dialog";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { AppLink } from "../../navigation";
import { parseWikiFrontmatter } from "@multica/core/projects/wiki-frontmatter";
import { ChevronRight } from "@multica/ui/icons";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useQuery } from "@tanstack/react-query";
import { clauseOptions, splitCommentSections } from "@multica/core/projects/queries";
import { parseWikiMarkdown } from "@multica/core/projects/wiki-markdown";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@multica/ui/components/ui/collapsible";
import { TraceabilityGroup } from "./engineering-traceability-matrix";
import { useT } from "../../i18n";

// Use the Wiki's canonical Unicode anchors and accept only explicit keys
// on root ATX headings. This excludes examples inside HTML and code blocks.
export function draftClauseKeys(markdown: string) {
  const { body } = parseWikiFrontmatter(markdown);
  const anchors = new Set(splitCommentSections(body, 0).map((section) => section.anchor));
  const keys = new Set<string>();
  for (const node of parseWikiMarkdown(body).children) {
    if (node.type !== "heading" || node.depth > 3 || !node.position) continue;
    const heading = body.slice(node.position.start.offset, node.position.end.offset).trimStart();
    if (!heading.startsWith("#")) continue;
    const title = heading.slice(node.depth).trimStart();
    const end = title.indexOf("]");
    if (!title.startsWith("[") || end < 2) continue;
    const key = title.slice(1, end);
    if (key.includes("-") && anchors.has(key)) keys.add(key);
  }
  return keys;
}

export function ClauseSelection({ keys, selected, onSelect, kind, onKind }: {
  keys: ReadonlySet<string>;
  selected: string[];
  onSelect: (keys: string[]) => void;
  kind: string;
  onKind: (kind: string) => void;
}) {
  const { t } = useT("engineering");
  return (
    <div className="flex flex-wrap items-center gap-2 text-caption">
      <select className="rounded-md border bg-background px-2 py-1" value={kind} onChange={(e) => onKind(e.target.value)} aria-label={t(($) => $.wiki.clauseAuto)}>
        <option value="">{t(($) => $.wiki.clauseAuto)}</option>
        <option value="editorial">{t(($) => $.wiki.clauseEditorial)}</option>
        <option value="fact_sync">{t(($) => $.wiki.clauseFact)}</option>
        <option value="contract_change">{t(($) => $.wiki.clauseChange)}</option>
      </select>
      {keys.size ? <span className="text-muted-foreground">{t(($) => $.wiki.clauseReview)}</span> : null}
      {Array.from(keys, (key) => (
        <label key={key} className="inline-flex items-center gap-1">
          <Checkbox checked={selected.includes(key)} onCheckedChange={(checked) => onSelect(checked ? [...selected, key] : selected.filter((k) => k !== key))} />
          {key}
        </label>
      ))}
    </div>
  );
}

const tones = { ok: "oklch(.62 .15 150)", warn: "oklch(.72 .15 75)", info: "oklch(.6 .15 250)" };

function Badge({ tone, label, revision }: { tone: keyof typeof tones; label: string; revision: number }) {
  const { t } = useT("engineering");
  const color = tones[tone];
  return <span className="rounded-md px-2 py-0.5 text-micro" style={{
    background: `color-mix(in oklab, ${color} 14%, transparent)`,
    color: `color-mix(in oklab, ${color} 62%, var(--foreground))`,
  }}>{label} {t(($) => $.wiki.versionPill, { number: revision })}</span>;
}

type Version = NonNullable<WikiClause["approved_pending"]>;

function ApprovalDetails({ clause, version, activate }: {
  clause: WikiClause; version: Version; activate: ReturnType<typeof useActivateWikiClause>;
}) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const { id, applies_to_scope: scope, activation_rule: rule, activation_progress: progress } = version;
  const pending = version.version_state === "approved_pending";
  const revision = t(($) => $.wiki.versionPill, { number: version.revision_number });
  const name = clause.clause_key.includes("#") ? clause.title : clause.clause_key;
  const ready = progress && progress.changes > 0 && progress.done === progress.changes;
  const canActivate = pending && clause.can_decide && id && (rule === "manual_decider" || ready);

  if (!scope || !rule) return pending ? <p className="px-3 pb-2 text-warning">{t(($) => $.approval.unavailable)}</p> : null;
  return <div className="mx-3 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-muted/40 px-3 py-2 wrap-anywhere">
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium">{revision}</span>
        <span className="text-muted-foreground">{t(($) => $.approval.scope)}</span>
        {scope.kind === "milestone" ? t(($) => $.stage.label, { number: scope.milestone.startsWith("M") ? scope.milestone.slice(1) : scope.milestone }) : t(($) => $.approval[scope.kind])}
        {scope.kind === "bound_issues" && scope.issue_ids.map((issueId, i) => {
          const identifier = version.issue_identifiers?.[i];
          return identifier ? <AppLink key={issueId} className="text-info hover:underline"
            href={paths.issueDetail(issueRouteRef({ id: issueId, identifier }))}>{identifier}</AppLink> : <span key={issueId}>{issueId}</span>;
        })}
        {!!version.restricted_count && <span className="text-muted-foreground">{t(($) => $.reviews.hidden, { count: version.restricted_count })}</span>}
      </div>
      <div className="flex flex-wrap gap-x-2">
        <span className="text-muted-foreground">{t(($) => $.approval.rule)}</span>
        {t(($) => $.approval[rule])}
      </div>
      {pending && rule === "on_bound_issues_done" && <p role="status" className="text-muted-foreground">
        {!progress ? t(($) => $.approval.unavailable) : progress.changes === 0 ? t(($) => $.approval.binding)
          : t(($) => $.approval.progress, { done: progress.done, total: progress.changes })}
      </p>}
    </div>
    {canActivate && <AlertDialog>
      <AlertDialogTrigger render={<Button size="xs" variant="outline" disabled={activate.isPending} />}>
        {t(($) => $.approval.activate)}
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{name} · {revision}</AlertDialogTitle>
          <AlertDialogDescription>{t(($) => $.approval.confirm, { revision })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t(($) => $.actions.cancel)}</AlertDialogCancel>
          <AlertDialogAction disabled={activate.isPending} onClick={() => {
            void activate.mutateAsync({ clauseId: clause.id, versionId: id }).then(
              () => toast.success(`${name} · ${t(($) => $.wiki.clauseEffective)} ${revision}`),
              () => toast.error(t(($) => $.wikiAgent.error)));
          }}>{t(($) => $.approval.activate)}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </div>;
}

export function ClauseVersions({ wsId, projectId, page }: { wsId: string; projectId: string; page: string }) {
  const { t } = useT("engineering");
  const [open, setOpen] = useState(false);
  const activate = useActivateWikiClause(wsId, projectId);
  const query = useQuery({
    ...clauseOptions(wsId, projectId, page),
    refetchInterval: q => open && q.state.status === "success" && q.state.data?.some(c => c.approved_pending) ? 15000 : false,
  });
  if (query.isPending) return <Skeleton className="my-2 h-8" aria-busy="true" />;
  if (errorCode(query.error) === "engineering_disabled") return <p className="text-caption text-muted-foreground">{t(($) => $.disabled.title)}</p>;
  if (query.isError) return <Button size="xs" variant="ghost" onClick={() => void query.refetch()}>{t(($) => $.approval.unavailable)} · {t(($) => $.actions.retry)}</Button>;
  const data = query.data;
  if (!data.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="my-2 rounded-md border text-caption">
      <CollapsibleTrigger className="group flex w-full items-center gap-2 rounded-md px-3 py-2 hover:bg-muted/50">
        <ChevronRight className="size-3.5 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        <span>{t(($) => $.wiki.clauseVersions)} · {data.length}</span>
        <span className="ml-auto text-muted-foreground">{t(($) => $.traceability.title)}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        {data.map((row) => {
          const draft = row.versions.find((v) => v.version_state === "draft");
          return (
            <div key={row.id}>
              <TraceabilityGroup wsId={wsId} projectId={projectId} clause={row.id}>
                <span className="min-w-0 flex-1 truncate">{row.clause_key.includes("#") ? row.title : row.clause_key}</span>
                {row.effective && <Badge tone="ok" label={t(($) => $.wiki.clauseEffective)} revision={row.effective.revision_number} />}
                {row.approved_pending && <Badge tone="warn" label={t(($) => $.wiki.clausePending)} revision={row.approved_pending.revision_number} />}
                {draft && <Badge tone="info" label={t(($) => $.wiki.clauseDraft)} revision={draft.revision_number} />}
              </TraceabilityGroup>
              {[row.effective, row.approved_pending].map(v => v &&
                <ApprovalDetails key={v.id ?? v.version_state} clause={row} version={v} activate={activate} />)}
            </div>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
}
