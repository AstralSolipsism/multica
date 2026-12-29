import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  ChevronDown,
  LoaderCircle,
  LocateFixed,
  Maximize2,
  Minus,
  Network,
  Plus,
  Search,
  Settings2,
  X,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Switch } from "@multica/ui/components/ui/switch";
import { useTheme } from "@multica/ui/components/common/theme-provider";
import { cn } from "@multica/ui/lib/utils";
import type { WikiGraph, WikiGraphNode } from "@multica/core/api";
import { isImeComposing } from "@multica/core/utils";
import { useT } from "../../../i18n";
import {
  displayGraph, GROUP_COLORS, sliceLocalWikiGraph, WikiGraphCanvas, type WikiGraphCanvasHandle,
} from "./engineering-baseline-graph-canvas";

export { sliceLocalWikiGraph, type WikiGraphCanvasHandle };

const GRAPH_VARIABLES = `
[data-wiki-graph] {
  --wiki-graph-bg: #ffffff;
  --wiki-graph-node: #6e6e6e;
  --wiki-graph-orphan: #a0a0a0;
  --wiki-graph-focused: #705dcf;
  --wiki-graph-tag: #2b9e7a;
  --wiki-graph-line: #dedede;
  --wiki-graph-text: #555555;
  --wiki-graph-text-active: #1a1a1a;
  --wiki-graph-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.dark [data-wiki-graph] {
  --wiki-graph-bg: #1e1e1e;
  --wiki-graph-node: #9e9e9e;
  --wiki-graph-orphan: #6c6c6c;
  --wiki-graph-focused: #8a7cf5;
  --wiki-graph-tag: #54b689;
  --wiki-graph-line: #363636;
  --wiki-graph-text: #bdbdbd;
  --wiki-graph-text-active: #f2f2f2;
}
`;

function pagePath(node: WikiGraphNode, graph: WikiGraph): string {
  const bySlug = new Map(graph.nodes.map((page) => [page.slug, page]));
  const titles: string[] = [];
  let current: WikiGraphNode | undefined = node;
  while (current) {
    titles.unshift(current.title || current.slug);
    current = current.parentSlug ? bySlug.get(current.parentSlug) : undefined;
  }
  return titles.join(" / ");
}

type GraphDataProps = {
  graph: WikiGraph | null;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  currentSlug: string | null;
  onNavigate: (slug: string) => void;
};

export function WikiGlobalGraph({ graph, loading, error, onRetry, currentSlug, onNavigate }: GraphDataProps) {
  const { t } = useT("engineering");
  const { resolvedTheme } = useTheme();
  const canvasRef = useRef<WikiGraphCanvasHandle>(null);
  const [query, setQuery] = useState("");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showTags, setShowTags] = useState(false);
  const [showOrphans, setShowOrphans] = useState(true);
  const [groups, setGroups] = useState(false);
  const [renderError, setRenderError] = useState(false);
  const [config, setConfig] = useState({ repelForce: 1.8, centerForce: 0.08, linkDistance: 72, opacityScale: 1.5 });
  const canvasConfig = useMemo(() => ({ ...config, groups }), [config, groups]);
  const display = useMemo(() => displayGraph(graph ?? { nodes: [], edges: [] }, showTags, showOrphans), [graph, showTags, showOrphans]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const results = useMemo(() => {
    if (!normalizedQuery) return [];
    const tagQuery = normalizedQuery.startsWith("#") ? normalizedQuery.slice(1) : null;
    return display.nodes.filter((node) => tagQuery !== null
      ? node.tags.some((tag) => tag.toLocaleLowerCase().includes(tagQuery))
      : node.title.toLocaleLowerCase().includes(normalizedQuery) || node.id.toLocaleLowerCase().includes(normalizedQuery));
  }, [display.nodes, normalizedQuery]);
  const searchMatches = useMemo(() => normalizedQuery ? new Set(results.map((node) => node.id)) : null, [normalizedQuery, results]);
  const selected = graph?.nodes.find((node) => node.slug === selectedSlug) ?? null;
  const neighbours = useMemo(() => {
    if (!graph || !selectedSlug) return [];
    const linked = new Map<string, "in" | "out">();
    for (const edge of graph.edges) {
      if (edge.source === selectedSlug) linked.set(edge.target, "out");
      else if (edge.target === selectedSlug && !linked.has(edge.source)) linked.set(edge.source, "in");
    }
    return [...linked].flatMap(([slug, direction]) => {
      const node = graph.nodes.find((page) => page.slug === slug);
      return node ? [{ node, direction }] : [];
    });
  }, [graph, selectedSlug]);
  const groupLegend = useMemo(() => {
    if (!groups) return [];
    const seen = new Set<string>();
    return display.nodes.flatMap((node) => {
      if (!node.page || seen.has(node.group)) return [];
      seen.add(node.group);
      const root = graph?.nodes.find((page) => page.slug === node.group);
      return [{ slug: node.group, title: root?.title || node.group }];
    });
  }, [display.nodes, graph, groups]);

  useEffect(() => {
    if (selectedSlug && !display.nodes.some((node) => node.id === selectedSlug)) setSelectedSlug(null);
  }, [display.nodes, selectedSlug]);
  useEffect(() => setRenderError(false), [graph, resolvedTheme]);

  const selectNode = useCallback((id: string, focus = false) => {
    if (id.startsWith("tag:")) {
      setQuery(`#${id.slice(4)}`);
      setSelectedSlug(null);
      return;
    }
    setSelectedSlug(id);
    if (focus) canvasRef.current?.focusNode(id);
  }, []);
  const updateConfig = (key: keyof typeof config, value: number) => setConfig((current) => ({ ...current, [key]: value }));
  const hasGraph = !!graph && graph.nodes.length > 0;
  const failed = error || renderError;

  return (
    <section className="relative h-full min-h-0 w-full overflow-hidden bg-[var(--wiki-graph-bg)]" data-wiki-graph data-wiki-global-graph>
      <style>{GRAPH_VARIABLES}</style>
      {hasGraph && !failed ? (
        <WikiGraphCanvas
          ref={canvasRef}
          graph={display}
          currentSlug={currentSlug}
          config={canvasConfig}
          selectedSlug={selectedSlug}
          searchMatches={searchMatches}
          ariaLabel={t(($) => $.wiki.graph.canvasLabel, { nodes: display.nodes.length, edges: display.edges.length })}
          onSelect={(id) => selectNode(id)}
          onBlank={() => setSelectedSlug(null)}
          onError={() => setRenderError(true)}
        />
      ) : null}

      <div className="absolute left-3 top-3 z-10 w-[min(288px,calc(100%-88px))]">
        <div className="relative rounded-md border bg-popover shadow-surface">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "Enter" && results[0]) { event.preventDefault(); selectNode(results[0].id, true); }
            }}
            placeholder={t(($) => $.wiki.graph.searchPlaceholder)}
            aria-label={t(($) => $.wiki.graph.searchPlaceholder)}
            className="h-9 border-0 bg-transparent pl-8 pr-16 shadow-none focus-visible:ring-0"
            data-wiki-graph-search
          />
          <span className="pointer-events-none absolute right-2.5 top-2.5 text-micro text-muted-foreground tabular-nums">{display.nodes.length} · {display.edges.length}</span>
        </div>
        {normalizedQuery && !selected ? (
          <div className="mt-1 max-h-56 overflow-y-auto rounded-md border bg-popover p-1 shadow-menu">
            {results.length ? results.slice(0, 8).map((node) => (
              <button key={node.id} type="button" className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-caption hover:bg-muted" onClick={() => selectNode(node.id, true)}>
                {node.page === null ? <span className="size-2 rounded-full border-2 border-[var(--wiki-graph-tag)]" /> : <span className="size-2 rounded-full bg-[var(--wiki-graph-node)]" />}
                <span className="min-w-0 flex-1 truncate">{node.title}</span>
              </button>
            )) : <p className="px-2 py-3 text-caption text-muted-foreground">{t(($) => $.wiki.graph.noResults)}</p>}
          </div>
        ) : null}
      </div>

      <div className={cn("absolute right-3 top-3 z-20 w-56 transition-[right] duration-200", selected && "right-[294px]")}>
        <button type="button" className="ml-auto flex h-9 w-full items-center justify-between rounded-md border bg-popover px-2.5 text-caption shadow-surface hover:bg-muted" onClick={() => setSettingsOpen((open) => !open)} aria-expanded={settingsOpen} data-wiki-graph-settings>
          <span className="flex items-center gap-2"><Settings2 className="size-4" aria-hidden="true" />{t(($) => $.wiki.graph.settings)}</span>
          <ChevronDown className={cn("size-3.5 transition-transform", settingsOpen && "rotate-180")} aria-hidden="true" />
        </button>
        {settingsOpen ? (
          <div className="mt-1 space-y-3 rounded-md border bg-popover p-3 shadow-menu">
            {[
              { checked: showTags, change: setShowTags, label: t(($) => $.wiki.graph.showTags) },
              { checked: showOrphans, change: setShowOrphans, label: t(($) => $.wiki.graph.showOrphans) },
              { checked: groups, change: setGroups, label: t(($) => $.wiki.graph.groupByFolder) },
            ].map((item) => (
              <label key={item.label} className="flex min-h-6 items-center justify-between gap-3 text-caption">
                <span>{item.label}</span><Switch size="sm" checked={item.checked} onCheckedChange={item.change} />
              </label>
            ))}
            {([
              ["opacityScale", 1, 5, 0.1, t(($) => $.wiki.graph.textFade)],
              ["centerForce", 0.01, 0.14, 0.005, t(($) => $.wiki.graph.centerForce)],
              ["repelForce", 0.6, 4.5, 0.1, t(($) => $.wiki.graph.repelForce)],
              ["linkDistance", 25, 80, 1, t(($) => $.wiki.graph.linkDistance)],
            ] as const).map(([key, min, max, step, label]) => (
              <label key={key} className="block space-y-1 text-caption">
                <span className="flex justify-between gap-2 text-muted-foreground"><span>{label}</span><output className="tabular-nums text-foreground">{key === "centerForce" ? config[key].toFixed(3) : key === "linkDistance" ? config[key].toFixed(0) : config[key].toFixed(1)}</output></span>
                <input type="range" className="h-4 w-full accent-[var(--wiki-graph-focused)]" min={min} max={max} step={step} value={config[key]} onChange={(event) => updateConfig(key, Number(event.target.value))} aria-label={label} />
              </label>
            ))}
          </div>
        ) : null}
      </div>

      {groups || showTags ? (
        <div className="absolute bottom-3 left-3 z-10 flex max-w-64 flex-col gap-1 rounded-md border bg-popover px-2.5 py-2 text-micro text-muted-foreground shadow-surface">
          {groupLegend.map((group, index) => {
            const colors = GROUP_COLORS[resolvedTheme === "dark" ? "dark" : "light"];
            return <span key={group.slug} className="flex items-center gap-2"><span className="size-2 rounded-full" style={{ backgroundColor: colors[index % colors.length] }} />{group.title}</span>;
          })}
          {showTags ? <span className="flex items-center gap-2"><span className="size-2 rounded-full border-2 border-[var(--wiki-graph-tag)]" />{t(($) => $.wiki.graph.tagLegend)}</span> : null}
        </div>
      ) : null}

      <div className={cn("absolute bottom-3 right-3 z-10 flex rounded-md border bg-popover p-0.5 shadow-surface transition-[right] duration-200", selected && "right-[294px]")}>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.wiki.graph.zoomIn)} onClick={() => canvasRef.current?.zoomBy(1.3)}><Plus aria-hidden="true" /></Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.wiki.graph.zoomOut)} onClick={() => canvasRef.current?.zoomBy(0.77)}><Minus aria-hidden="true" /></Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.wiki.graph.fit)} onClick={() => canvasRef.current?.fit()}><LocateFixed aria-hidden="true" /></Button>
      </div>

      {selected && graph ? (
        <aside className="absolute inset-y-0 right-0 z-30 flex w-[min(282px,86%)] flex-col gap-3 overflow-y-auto border-l bg-popover p-3 shadow-floating" aria-label={t(($) => $.wiki.graph.details)} data-wiki-graph-details>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0"><p className="truncate text-micro text-muted-foreground">{pagePath(selected, graph)}</p><h2 className="mt-1 text-title-sm font-medium">{selected.title || selected.slug}</h2></div>
            <Button type="button" variant="ghost" size="icon-sm" className="shrink-0" aria-label={t(($) => $.wiki.graph.closeDetails)} onClick={() => setSelectedSlug(null)}><X aria-hidden="true" /></Button>
          </div>
          {selected.tags.length ? <div className="flex flex-wrap gap-1">{selected.tags.map((tag) => <button key={tag} type="button" className="rounded-md bg-brand/10 px-2 py-0.5 text-micro text-brand hover:bg-brand/15" onClick={() => { setShowTags(true); setQuery(`#${tag}`); }}>#{tag}</button>)}</div> : null}
          <div className="grid grid-cols-3 gap-1.5">
            {[[selected.inboundCount, t(($) => $.wiki.graph.inbound)], [selected.outboundCount, t(($) => $.wiki.graph.outbound)], [neighbours.length, t(($) => $.wiki.graph.neighbours)]].map(([value, label]) => (
              <div key={label} className="rounded-md border px-1 py-2 text-center"><strong className="block text-title-sm tabular-nums">{value}</strong><span className="text-micro text-muted-foreground">{label}</span></div>
            ))}
          </div>
          <p className="text-caption text-muted-foreground">{t(($) => $.wiki.graph.relations, { issues: selected.relatedIssueCount, threads: selected.hasOpenThreads ? t(($) => $.wiki.graph.openThreads) : t(($) => $.wiki.graph.noOpenThreads) })}</p>
          {selected.excerpt ? <p className="text-caption leading-relaxed text-muted-foreground">{selected.excerpt}</p> : null}
          <Button type="button" size="sm" onClick={() => onNavigate(selected.slug)} data-wiki-graph-open-page><BookOpen aria-hidden="true" />{t(($) => $.wiki.graph.openPage)}</Button>
          {neighbours.length ? <div className="space-y-0.5 border-t pt-2"><h3 className="mb-1 text-caption font-medium">{t(($) => $.wiki.graph.neighbours)}</h3>{neighbours.map(({ node, direction }) => <button key={`${node.slug}-${direction}`} type="button" className="flex w-full items-center gap-2 rounded-sm px-1.5 py-1.5 text-left text-caption hover:bg-muted" onClick={() => selectNode(node.slug, true)}><Network className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{node.title || node.slug}</span><span className="text-micro text-muted-foreground">{direction === "in" ? t(($) => $.wiki.graph.inbound) : t(($) => $.wiki.graph.outbound)}</span></button>)}</div> : null}
        </aside>
      ) : null}

      {loading ? <GraphMessage loading title={t(($) => $.wiki.graph.loading)} /> : null}
      {!loading && failed ? <GraphMessage title={t(($) => $.wiki.graph.error)} error onRetry={() => { setRenderError(false); onRetry(); }} retryLabel={t(($) => $.actions.retry)} /> : null}
      {!loading && !failed && !hasGraph ? <GraphMessage title={t(($) => $.wiki.graph.empty)} /> : null}
    </section>
  );
}

function GraphMessage({ title, loading = false, error = false, onRetry, retryLabel }: { title: string; loading?: boolean; error?: boolean; onRetry?: () => void; retryLabel?: string }) {
  return <div className="absolute inset-0 z-40 grid place-items-center bg-[var(--wiki-graph-bg)]"><div className="flex flex-col items-center gap-2 text-caption text-muted-foreground">{loading ? <LoaderCircle className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : error ? <AlertCircle className="size-5 text-destructive" aria-hidden="true" /> : <Network className="size-5" aria-hidden="true" />}<p>{title}</p>{onRetry ? <Button type="button" variant="outline" size="sm" onClick={onRetry}>{retryLabel}</Button> : null}</div></div>;
}

export function WikiLocalGraph({ graph, loading, error, onRetry, currentSlug, onNavigate, onExpand }: GraphDataProps & { onExpand: () => void }) {
  const { t } = useT("engineering");
  const [depth, setDepth] = useState<1 | 2>(1);
  const [renderError, setRenderError] = useState(false);
  const sliced = useMemo(() => graph && currentSlug ? sliceLocalWikiGraph(graph, currentSlug, depth) : { nodes: [], edges: [] }, [graph, currentSlug, depth]);
  const display = useMemo(() => displayGraph(sliced, false, true), [sliced]);
  const config = useMemo(() => ({ repelForce: 2.6, centerForce: 0.05, linkDistance: depth === 1 ? 72 : 60, opacityScale: 1.8, groups: false }), [depth]);
  const failed = error || renderError;
  useEffect(() => setRenderError(false), [graph, depth]);

  return (
    <section className="shrink-0 border-b p-3" data-wiki-graph data-wiki-local-graph>
      <style>{GRAPH_VARIABLES}</style>
      <div className="mb-2 flex items-center gap-1">
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-caption font-medium"><Network className="size-3.5" aria-hidden="true" /><span className="truncate">{t(($) => $.wiki.graph.localTitle)}</span></h2>
        <div className="flex rounded-sm bg-muted p-0.5" role="group" aria-label={t(($) => $.wiki.graph.depthLabel)}>
          {([1, 2] as const).map((value) => <button key={value} type="button" aria-pressed={depth === value} className={cn("rounded-xs px-1.5 py-0.5 text-micro", depth === value ? "bg-background text-foreground shadow-surface" : "text-muted-foreground")} onClick={() => setDepth(value)}>{value}</button>)}
        </div>
        <Button type="button" variant="ghost" size="icon-sm" className="size-6" aria-label={t(($) => $.wiki.graph.expandGlobal)} onClick={onExpand} data-wiki-local-expand><Maximize2 aria-hidden="true" /></Button>
      </div>
      <div className="relative h-[210px] overflow-hidden rounded-md border bg-[var(--wiki-graph-bg)]">
        {display.edges.length > 0 && !failed ? <WikiGraphCanvas graph={display} currentSlug={currentSlug} local config={config} ariaLabel={t(($) => $.wiki.graph.localCanvasLabel, { count: display.nodes.length })} onSelect={onNavigate} onError={() => setRenderError(true)} /> : null}
        {loading ? <GraphMessage loading title={t(($) => $.wiki.graph.loading)} /> : null}
        {!loading && failed ? <GraphMessage title={t(($) => $.wiki.graph.error)} error onRetry={() => { setRenderError(false); onRetry(); }} retryLabel={t(($) => $.actions.retry)} /> : null}
        {!loading && !failed && display.edges.length === 0 ? <GraphMessage title={t(($) => $.wiki.graph.localEmpty)} /> : null}
      </div>
      <div className="mt-1.5 text-micro text-muted-foreground">{t(($) => $.wiki.graph.localStats, { hops: depth, count: display.nodes.length })}</div>
    </section>
  );
}
