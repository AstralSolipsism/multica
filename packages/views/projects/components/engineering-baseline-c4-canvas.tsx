"use client";

import { lazy, Suspense, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { c4DiffOptions, c4Options, type C4CanvasModel, type C4ModelDiff, type C4Reference } from "@multica/core/projects/c4-queries";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { copyText } from "@multica/ui/lib/clipboard";
import { cn } from "@multica/ui/lib/utils";
import { toast } from "sonner";
import { downloadBlob } from "../../editor/utils/mermaid-export";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { WikiDiffLegend } from "./engineering-baseline-diff-legend";
import { wikiAnchorHref } from "./engineering-baseline-issue-links";

const Graph = lazy(() => import("./engineering-baseline-c4-graph"));
type View = C4CanvasModel["views"][number];
type Props = Omit<C4Reference, "view"> & { view?: string; variant: "wiki" | "issue" | "chat" };
const selectStyle = "h-7 max-w-full min-w-0 rounded-md border bg-background px-1.5 text-caption";

export function Diagnostics({ model, editor, offset = 0, lines = 0 }: {
  model: C4CanvasModel; editor?: RefObject<HTMLTextAreaElement | null>; offset?: number; lines?: number;
}) {
  function jump(line: number, column: number) {
    const input = editor?.current;
    if (!input) return;
    const start = input.value.split("\n").slice(0, line - 1).reduce((total, row) => total + row.length + 1, 0) + column - 1;
    input.focus();
    input.setSelectionRange(start, start + 1);
  }
  return <div role="alert" className="max-h-48 overflow-auto rounded-md border border-destructive/40 bg-destructive/5 p-2 text-caption">
    {model.diagnostics.map((d, i) => <div key={i} className="break-words">
      <button type="button" className="font-mono text-destructive enabled:underline"
        disabled={!editor || d.line <= offset || d.line > offset + lines} onClick={() => jump(d.line - offset, d.column)}>
        {d.page_slug} {d.line}:{d.column}
      </button> · {d.code} · {d.message}
    </div>)}
  </div>;
}

function Changes({ diff }: { diff: C4ModelDiff }) {
  const { t } = useT("engineering");
  const changes = [...diff.elements, ...diff.edges, ...diff.views];
  const added = changes.filter(c => !c.before).length;
  const removed = changes.filter(c => !c.after).length;
  if (!changes.length) return <div>{t(($) => $.wiki.diffNoChanges)}</div>;
  return <details className="border-t p-2">
    <summary className="cursor-pointer">{t(($) => $.wiki.diffSummary, { added, removed, modified: changes.length - added - removed })}</summary>
    <div className="max-h-56 overflow-auto font-mono text-micro">
      {changes.map(({ before, after }, i) => {
        const item = (after ?? before)!;
        return <details key={i}>
          <summary className="cursor-pointer">{!before ? "+" : !after ? "−" : "~"} {"id" in item ? String(item.id) : `${item.source} → ${item.target} · ${item.label}`}</summary>
          {before && <div className="break-all text-destructive">− {JSON.stringify(before)}</div>}
          {after && <div className="break-all text-success">+ {JSON.stringify(after)}</div>}
        </details>;
      })}
    </div>
  </details>;
}

function Inspector({ element, projectId, page, drill, links }: {
  element: C4CanvasModel["elements"][number]; links: View["edges"]; projectId: string; page: string; drill?: () => void;
}) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const clauses = [element.metadata.clause ?? element.metadata.clauses ?? []].flat();
  return <aside className="max-h-96 space-y-2 overflow-y-auto break-words border-t p-3 @[760px]:w-56 @[760px]:border-t-0 @[760px]:border-l">
    <strong>{element.title}</strong>
    <div className="break-all font-mono text-micro text-muted-foreground">{element.id}</div>
    {element.summary?.txt}
    <div>{element.kind} {element.tags.map(tag => "#" + tag).join(" ")}</div>
    {Object.entries(element.metadata).filter(([key]) => key !== "clause" && key !== "clauses").map(([name, value]) =>
      <div key={name}><span className="text-muted-foreground">{`metadata.${name}`}</span>
        <div className="break-all font-mono text-micro">{[value].flat().join(", ")}</div>
      </div>)}
    {clauses.map(clause => {
      const [slug, anchor] = clause.includes("#") ? clause.split("#") : [page, clause];
      return <AppLink key={clause} href={wikiAnchorHref(paths.projectDetail(projectId), slug || page, anchor)} className="block underline">{clause}</AppLink>;
    })}
    {links.map((e, i) =>
      <div key={i} className="border-t pt-1 text-muted-foreground">
        <span className="break-all font-mono text-micro">{e.source === element.id ? "→ " + e.target : "← " + e.source}</span>
        {(e.relations ?? [e.label]).map((label, j) => <div key={j}>{label}</div>)}
      </div>)}
    {drill && <Button type="button" size="sm" variant="outline" onClick={drill}>{t(($) => $.wiki.c4.drill)} ↘</Button>}
  </aside>;
}

export function BaselineC4Canvas({ projectId, page, revision, view: initial, variant }: Props) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const [number, setNumber] = useState(revision);
  const [trail, setTrail] = useState<string[]>(initial ? [initial] : []);
  const [selected, select] = useState<string>();
  const [base, compare] = useState(0);
  const query = useQuery(c4Options(wsId, projectId, page, number));
  const comparison = useQuery(c4DiffOptions(wsId, projectId, page, base, number));
  if (query.isError) return <div role="alert">{t(($) => $.wiki.c4.error)}</div>;
  if (!query.data) return <Skeleton className="h-56 w-full" />;
  const model = query.data;
  const latest = model.latest_revision_number;
  const diff = comparison.isSuccess ? comparison.data : undefined;
  const views: View[] = [...model.views];
  for (const change of diff?.views ?? []) if (change.before && !change.after) views.push(change.before);
  const view = views.find(v => v.id === trail.at(-1)) ?? views.find(v => v.id === "index") ?? views[0];
  const old = diff?.views.find(c => c.before?.id === view?.id)?.before;
  const node = view?.nodes.find(n => n.id === selected) ?? old?.nodes.find(n => n.id === selected);
  const item = model.elements.find(e => e.id === node?.element) ?? diff?.elements.find(c => c.before?.id === node?.element)?.before;
  function go(ids: string[]) { select(undefined); setTrail(ids); }
  function drill(target: string) { if (view) go([...trail.slice(0, -1), view.id, target]); }
  function switchRevision(value: number) { setNumber(value); compare(0); go(view ? [view.id] : []); }
  const revisions = Array.from({ length: latest }, (_, i) => latest - i);
  async function copy() {
    const ref = { projectId, page: model.page_id, revision: number, view: view?.id };
    if (await copyText("```c4-view\n" + JSON.stringify(ref) + "\n```")) toast.success(t(($) => $.wiki.linkCopied));
    else toast.error(t(($) => $.wiki.linkCopyFailed));
  }
  async function download() {
    try {
      const blob = await api.exportWikiC4(wsId, projectId, page, number);
      downloadBlob(blob, `${model.page_slug}-r${number}.c4`);
    } catch {
      toast.error(t(($) => $.wiki.c4.error));
    }
  }

  return <div data-c4={variant} className="@container not-prose my-2 min-w-0 overflow-hidden rounded-lg border bg-background text-caption text-foreground" onClick={e => e.stopPropagation()}>
    <div className="flex flex-wrap items-center gap-1.5 border-b bg-muted/40 p-2">
      <strong title={model.source_sha256}>{"LikeC4"}</strong>
      <select value={number} onChange={e => switchRevision(Number(e.target.value))} aria-label={t(($) => $.wiki.c4.revision)} className={selectStyle}>
        {revisions.map(n => <option key={n} value={n}>{`r${n}`}</option>)}
      </select>
      {view && <select value={view.id} className={cn(selectStyle, "max-w-60")} aria-label={t(($) => $.wiki.c4.view)} onChange={e => go([e.target.value])}>
        {views.map(v => <option key={v.id} value={v.id}>{v.title}</option>)}
      </select>}
      {latest > 1 && <select className={selectStyle} value={base} aria-label={t(($) => $.wiki.historyBaseLabel)} onChange={e => { compare(Number(e.target.value)); select(undefined); }}>
        <option value={0}>{t(($) => $.wiki.c4.diff)}</option>
        {revisions.filter(n => n !== number).map(n => <option key={n} value={n}>{`r${n} → r${number}`}</option>)}
      </select>}
      <div className="ml-auto flex items-center gap-1">
        {view && <Button type="button" variant="ghost" size="sm" onClick={() => void copy()}>{t(($) => $.wiki.c4.copy)}</Button>}
        {variant === "wiki" && model.source_sha256 && <Button type="button" size="sm" variant="outline" onClick={() => void download()}>{t(($) => $.wiki.obsidian.export)} {".c4"}</Button>}
        {variant !== "wiki" && <AppLink href={wikiAnchorHref(paths.projectDetail(projectId), model.page_slug)} className="underline">{t(($) => $.views.wiki)} ↗</AppLink>}
      </div>
    </div>
    {model.is_stale_render && <div role="status" className="flex flex-wrap items-center justify-between gap-2 bg-warning/10 px-3 py-1">
      {t(($) => $.wiki.c4.stale, { number, latest })}
      <Button type="button" size="sm" variant="outline" onClick={() => switchRevision(latest)}>{t(($) => $.wiki.c4.refresh)}</Button>
    </div>}
    {base > 0 && !diff && <div role="status" className="p-2">{t(($) => comparison.isError ? $.wiki.c4.error : $.wiki.conflictDiffLoading)}</div>}
    {model.diagnostics.length ? <Diagnostics model={model} /> : !view ? <div className="p-8 text-center">{t(($) => $.wiki.c4.empty)}</div> :
      <>
        <div className="flex flex-wrap items-center gap-2 px-3 pt-2 text-muted-foreground">
          {trail.slice(0, -1).map((id, i) => <button type="button" key={i} className="hover:underline" onClick={() => go(trail.slice(0, i + 1))}>{id} ›</button>)}
          <span className="font-mono text-micro">{view.scope ?? view.id}</span>
          {diff && <WikiDiffLegend />}
        </div>
        <div className="@[760px]:flex">
          <div className={cn("min-w-0 flex-1", variant === "wiki" ? "h-96" : "h-80")}>
            <Suspense fallback={<Skeleton className="h-full w-full" />}>
              <Graph key={view.id} compact={variant !== "wiki"} view={view} diff={diff} selected={selected} select={select} drill={drill} />
            </Suspense>
          </div>
          {item && <Inspector element={item} projectId={projectId} page={model.page_slug}
            links={view.edges.filter(e => e.source === selected || e.target === selected)}
            drill={node?.navigate_to && views.some(v => v.id === node.navigate_to) ? () => drill(node.navigate_to!) : undefined} />}
        </div>
      </>}
    {diff && <Changes diff={diff} />}
  </div>;
}
