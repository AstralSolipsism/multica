"use client";

import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { ApiError } from "@multica/core/api";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { c4ComponentOptions, type C4CanvasModel, type C4Component } from "@multica/core/projects/c4-queries";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Copy, Search, X } from "@multica/ui/icons";
import { copyText } from "@multica/ui/lib/clipboard";
import { Markdown } from "@multica/ui/markdown";
import { useT } from "../../../i18n";
import { AppLink } from "../../../navigation";
import { wikiAnchorHref } from "./engineering-baseline-issue-links";
import { ImpactPreviewDrawer } from "./engineering-impact-preview-drawer";
import { WikiAgentPanel } from "./engineering-wiki-agent-panel";

export function C4Lookup({ value, onSearch }: { value?: string; onSearch: (value: string) => void }) {
  const { t } = useT("engineering");
  const label = t(($) => $.wiki.c4.lookup);
  return <form className="ml-auto flex min-w-0 items-center gap-1" role="search" onSubmit={(event) => {
    event.preventDefault();
    event.stopPropagation();
    onSearch(String(new FormData(event.currentTarget).get("lookup")).trim());
  }}>
    <Input type="search" name="lookup" defaultValue={value} aria-label={label} placeholder={label}
      className="h-7 w-52 text-caption md:text-caption" onChange={event => { if (!event.target.value) onSearch(""); }} />
    <IconButton type="submit" label={label} size="icon-xs"><Search /></IconButton>
  </form>;
}

const row = "grid grid-cols-[34%_minmax(0,1fr)] items-start gap-x-2 @[760px]:block";

function ComponentDetails({ item, projectId, prefix, locate }: {
  item: C4Component; projectId: string; prefix: string; locate?: () => void;
}) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const tone = { active: "success", renamed: "warning", deleted: "destructive", unknown: "neutral" } as const;
  async function copyTest(entry: string) {
    if (await copyText(entry)) toast.success(t(($) => $.wiki.c4.testCopied));
    else toast.error(t(($) => $.wiki.c4.copyFailed));
  }
  const changed = item.paths.length !== item.current_paths.length || item.paths.some(path => !item.current_paths.includes(path));
  return <section className="space-y-2 border-b pb-2 last:border-b-0 last:pb-0">
    <div className="flex flex-wrap items-center gap-1.5">
      <strong className="break-words">{item.title}</strong>
      <Badge size="sm" variant={tone[item.status]}>{t(($) => $.wiki.c4[item.status])}</Badge>
      {item.contract && <Badge size="sm" variant="info">{"#contract"}</Badge>}
    </div>
    <div className="break-all font-mono text-micro">{item.fqn}{item.status === "renamed" && <> → {item.current_fqn}</>}</div>
    <div className="text-micro text-muted-foreground">{item.kind} · {t(($) => $.wiki.c4.verified, { number: item.last_verified_revision_number })}</div>
    {locate && <Button type="button" variant="outline" size="xs" onClick={locate}>{t(($) => $.wiki.c4.locate)}</Button>}
    <div className="flex flex-wrap gap-1">
      <ImpactPreviewDrawer projectId={projectId} request={{ page_slug: item.page_slug, component_fqn: item.fqn, to_revision: item.revision_number }} />
      <WikiAgentPanel projectId={projectId} request={{ page_slug: item.page_slug, component_fqn: item.fqn, to_revision: item.revision_number }} />
    </div>
    <div className={row}>
      <div className="text-muted-foreground">{t(($) => $.wiki.c4.owner)} · {`r${item.latest_revision_number}`}</div>
      <div className="break-all font-mono">{item.current_paths.join(", ") || "—"}</div>
    </div>
    {changed && item.paths.length > 0 && <div className={row}>
      <div className="text-muted-foreground">{`metadata.path · r${item.revision_number}`}</div>
      <div className="break-all font-mono">{item.paths.join(", ")}</div>
    </div>}
    <div className={row}>
      <div className="text-muted-foreground">{t(($) => $.clauseBindings.title)}</div>
      <div>{item.clauses.length ? item.clauses.map(c => c.page_slug && !c.retired
        ? <AppLink key={c.clause_id} className="block break-words text-info hover:underline"
            href={wikiAnchorHref(paths.projectDetail(projectId), c.page_slug, c.section_anchor)}>
            {c.section_anchor} · {c.title}
          </AppLink>
        : <div key={c.clause_key} className="break-all text-warning">{c.clause_key} · {c.retired ? t(($) => $.clauseBindings.stateRetired) : t(($) => $.wiki.c4.unregistered)}</div>)
        : t(($) => $.wiki.c4.unregistered)}</div>
    </div>
    <div className={row}>
      <div className="text-muted-foreground">{t(($) => $.wiki.c4.tests)} · {`r${item.revision_number}`}</div>
      <div>{item.tests.length ? item.tests.map(entry => <div key={entry} className="flex items-start gap-1">
        <code className="min-w-0 flex-1 wrap-anywhere text-micro">{entry}</code>
        <IconButton type="button" size="icon-xs" label={t(($) => $.wiki.c4.copyTest)} onClick={() => void copyTest(entry)}><Copy /></IconButton>
      </div>) : t(($) => $.wiki.c4.unregistered)}</div>
    </div>
    <div className={row}>
      <div className="text-muted-foreground">{t(($) => $.wiki.c4.history)}</div>
      <div>{item.historical_prs.length ? item.historical_prs.map(pr => {
        const identifier = `${prefix}-${pr.issue_number}`;
        return <div key={pr.id+pr.issue_id+pr.clause_id} className="flex flex-wrap items-baseline gap-x-2">
          <AppLink href={paths.issueDetail(issueRouteRef({ id: pr.issue_id, identifier }))} className="hover:underline">{identifier}</AppLink>
          <a href={pr.html_url} title={pr.title} target="_blank" rel="noreferrer noopener" className="break-all text-info hover:underline">
            {pr.repo_owner}/{pr.repo_name}#{pr.pr_number} ↗
          </a>
        </div>;
      }) : "—"}</div>
    </div>
  </section>;
}

type Props = {
  wsId: string; projectId: string; model: C4CanvasModel; revision: number; query: string;
  element?: C4CanvasModel["elements"][number]; links: C4CanvasModel["views"][number]["edges"];
  drill?: () => void; locate: (fqn: string) => (() => void) | undefined; close: () => void;
};

export function C4ComponentPanel({ wsId, projectId, model, revision, query, element, links, drill, locate, close }: Props) {
  const { t } = useT("engineering");
  const result = useQuery(c4ComponentOptions(wsId, projectId, model.page_id ?? model.page_slug, revision,
    model.latest_revision_number, query, element ? "component" : undefined));
  const denied = result.error instanceof ApiError && [403, 404].includes(result.error.status);
  return <aside aria-label={t(($) => $.wiki.c4.details)} className="max-h-96 min-w-0 space-y-2 overflow-y-auto break-words border-t p-3 @[760px]:w-72 @[760px]:border-t-0 @[760px]:border-l">
    <div className="flex items-center justify-between gap-1">
      <span className="text-muted-foreground">{t(($) => $.wiki.c4.details)}</span>
      {drill && <Button type="button" size="xs" variant="outline" className="ml-auto" onClick={drill}>{t(($) => $.wiki.c4.drill)} ↘</Button>}
      <IconButton type="button" size="icon-xs" label={t(($) => $.wiki.c4.close)} onClick={close}><X /></IconButton>
    </div>
    {element?.summary?.md
      ? <Markdown renderImage={({ alt }) => alt}>{element.summary.md}</Markdown>
      : element?.summary?.txt}
    {result.isError ? <div role="alert">
      {denied ? t(($) => $.wiki.pageUnavailable) : t(($) => $.wiki.c4.error)}
      <Button type="button" size="xs" variant="ghost" onClick={() => void result.refetch()}>{t(($) => $.actions.retry)}</Button>
    </div> : !result.data || result.isFetching ? <Skeleton aria-busy="true" className="h-24 w-full" /> :
      result.data.items.length === 0 ? <div role="status">{t(($) => $.wiki.c4.noMatch)}</div> :
        result.data.items.map(item => <ComponentDetails key={item.fqn} item={item} projectId={projectId}
          prefix={result.data.issue_prefix} locate={!element ? locate(item.fqn) : undefined} />)}
    {element && <>
      {element.tags.filter(tag => tag !== "contract").map(tag => <Badge key={tag} variant="neutral">#{tag}</Badge>)}
      {Object.entries(element.metadata).filter(([key]) => !["clause", "clauses", "path", "test"].includes(key)).map(([name, value]) =>
        <div key={name}><span className="text-muted-foreground">{`metadata.${name}`}</span>
          <div className="break-all font-mono text-micro">{[value].flat().join(", ")}</div>
        </div>)}
      {links.map((e, i) =>
        <div key={i} className="border-t pt-1 text-muted-foreground">
          <ImpactPreviewDrawer compact projectId={projectId} request={{
            page_slug: model.page_slug, edge_source: e.source, edge_target: e.target, to_revision: revision,
          }} />
          <span className="break-all font-mono text-micro">{e.source === element.id ? "→ " + e.target : "← " + e.source}</span>
          {(e.relations ?? [e.label]).map((label, j) => <div key={j}>{label}</div>)}
        </div>)}
    </>}
  </aside>;
}
