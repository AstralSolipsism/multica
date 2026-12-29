import { useEffect, useMemo, useState } from "react";
import { Background, BaseEdge, Controls, MarkerType, Position, ReactFlow, useReactFlow, useStore, type Edge, type EdgeProps, type Node } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import type { C4CanvasModel, C4ModelDiff } from "@multica/core/projects/c4-queries";
import { useTheme } from "@multica/ui/components/common/theme-provider";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../../i18n";

type View = C4CanvasModel["views"][number];
type Link = View["edges"][number];
type Mark = "+" | "−" | "~" | "";
const elk = new ELK({ algorithms: ["layered"] });
const width = 202, height = 64;
const edgeKey = (e: Link) => JSON.stringify([e.source, e.target, e.label]);

function overlayItems<T>(before: T[] | undefined, after: T[] | undefined, key: (item: T) => string) {
  const items = new Map<string, { item: T; mark: Mark }>();
  for (const item of before ?? []) items.set(key(item), { item, mark: "−" });
  for (const item of after ?? []) {
    const id = key(item);
    items.set(id, { item, mark: items.has(id) ? "" : "+" });
  }
  return items;
}

// LikeC4 expands includes and rolls up relationships to the visible ancestors.
// Overlay the computed views, not all global relationships between their nodes.
export function overlay(view: View, diff?: C4ModelDiff) {
  const change = diff?.views.find(c => (c.after ?? c.before)?.id === view.id);
  const previous = change ? change.before : view;
  const current = change ? change.after : view;
  const nodes = overlayItems(previous?.nodes, current?.nodes, n => n.id);
  const links = overlayItems(previous?.edges, current?.edges, edgeKey);
  const edges = Array.from(links, ([id, { item, mark }]) => ({ ...item, id, mark }));
  const changed = new Set(diff?.elements.map(c => c.after?.id));
  for (const [id, node] of nodes) {
    if (!node.mark && changed.has(node.item.element)) node.mark = "~";
    // The enclosing scope is already the breadcrumb, not a disconnected box.
    if (node.item.element === view.scope && !edges.some(e => e.source === id || e.target === id)) nodes.delete(id);
  }
  return { nodes, edges };
}

type Route = Edge<{ path: string; x?: number; y?: number }, "route">;
function Relation({ data, style, markerEnd, label }: EdgeProps<Route>) {
  return data && <BaseEdge path={data.path} style={style} markerEnd={markerEnd} label={label}
    labelX={data.x} labelY={data.y} labelStyle={{ fill: "var(--muted-foreground)" }}
    labelBgStyle={{ fill: "var(--background)" }} />;
}
const edgeTypes = { route: Relation };

export async function layout(scene: ReturnType<typeof overlay>, compact: boolean) {
  const graph: ElkNode = await elk.layout({
    id: "c4:root",
    layoutOptions: { "elk.algorithm": "layered", "elk.direction": compact ? "DOWN" : "RIGHT", "elk.spacing.nodeNode": "32",
      "elk.layered.spacing.nodeNodeBetweenLayers": "42", "elk.edgeRouting": "ORTHOGONAL" },
    children: [...scene.nodes.keys()].map(id => ({ id, width, height })),
    edges: scene.edges.map(e => ({
      id: e.id, sources: [e.source], targets: [e.target],
      labels: !compact && scene.nodes.size <= 5 && e.label && !e.relations ? [{ text: e.label, width: Math.min(e.label.length, 12) * 12, height: 18 }] : [],
    })),
  });
  const nodes = graph.children!.map(n => {
    const data = scene.nodes.get(n.id)!;
    const { item, mark } = data;
    return {
      id: n.id, position: { x: n.x!, y: n.y! }, width, height,
      sourcePosition: compact ? Position.Bottom : Position.Right, targetPosition: compact ? Position.Top : Position.Left,
      ariaLabel: item.title,
      className: cn("!rounded-lg !bg-background !text-foreground !text-left !border-border [&.selected]:!ring-2 [&.selected]:!ring-brand",
        mark === "+" && "!border-success", mark === "−" && "!border-dashed !border-destructive", mark === "~" && "!border-warning"),
      data,
    } satisfies Node;
  });
  const edges: Route[] = graph.edges!.map((edge, i) => {
    const e = scene.edges[i]!;
    const route = edge.sections![0]!;
    const points = [route.startPoint, ...route.bendPoints ?? [], route.endPoint];
    const label = edge.labels?.[0];
    const color = e.mark === "+" ? "var(--success)" : e.mark === "−" ? "var(--destructive)" : "var(--muted-foreground)";
    return {
      id: e.id, source: e.source, target: e.target, type: "route",
      label: label && (e.label.length > 12 ? e.label.slice(0, 11) + "..." : e.label),
      ariaLabel: e.relations?.join(", ") ?? e.label, markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      style: { stroke: color, strokeWidth: 1.5, strokeDasharray: e.mark === "−" ? "5 3" : undefined },
      data: { path: "M" + points.map(p => p.x + "," + p.y).join(" L"),
        x: label && label.x! + label.width! / 2, y: label && label.y! + label.height! / 2 },
    };
  });
  return { nodes, edges };
}

// Keep a row clear for the zoom controls even when the inspector narrows the graph.
const fitOptions = { padding: { x: 0.08, top: "16px", bottom: "48px" }, maxZoom: 1.15 } as const;

// React Flow's initial fit does not rerun when opening the inspector.
function FitOnResize() {
  const width = useStore(state => state.width);
  const { fitView } = useReactFlow();
  useEffect(() => { if (width) void fitView(fitOptions); }, [width, fitView]);
  return null;
}

export default function C4Graph({ view, diff, compact, selected, select, drill }: {
  view: View; compact: boolean; diff?: C4ModelDiff; selected?: string;
  select: (id?: string) => void; drill: (target?: string) => (() => void) | undefined;
}) {
  const { t } = useT("engineering");
  const { resolvedTheme } = useTheme();
  const scene = useMemo(() => overlay(view, diff), [view, diff]);
  const [graph, setGraph] = useState<Awaited<ReturnType<typeof layout>> | null>();
  useEffect(() => {
    let active = true;
    setGraph(undefined);
    void layout(scene, compact).then(result => { if (active) setGraph(result); }, () => { if (active) setGraph(null); });
    return () => { active = false; };
  }, [scene, compact]);
  if (graph === null) return <div role="alert">{t(($) => $.wiki.c4.error)}</div>;
  if (!graph) return <div aria-busy="true" />;
  const nodes = graph.nodes.map(n => {
    const { item, mark } = n.data;
    const navigate = drill(item.navigate_to);
    const label = <div className="flex h-full flex-col justify-center gap-1" title={item.title}>
      <div className="flex items-center gap-1 text-caption font-medium">
        {mark}<span className="truncate">{item.title}</span>{navigate && <span className="ml-auto">↘</span>}
      </div>
      <span className="truncate font-mono text-micro text-muted-foreground">{item.element}</span>
    </div>;
    return { ...n, selected: n.id === selected, data: { label, navigate } };
  });
  return <ReactFlow nodes={nodes} edges={graph.edges.map(e => selected && e.source !== selected && e.target !== selected
      ? { ...e, style: { ...e.style, opacity: 0.25 } } : e)}
    colorMode={resolvedTheme === "dark" ? "dark" : "light"}
    edgeTypes={edgeTypes} fitView fitViewOptions={fitOptions} minZoom={0.05}
    nodesDraggable={false} nodesConnectable={false} deleteKeyCode={null} zoomOnDoubleClick={false}
    onPaneClick={() => select()} onNodeClick={(_, node) => select(node.id)}
    onNodeDoubleClick={(_, node) => node.data.navigate?.()}>
    <FitOnResize />
    <Background gap={18} color="var(--border)" />
    <Controls showInteractive={false} orientation="horizontal" fitViewOptions={fitOptions} />
  </ReactFlow>;
}
