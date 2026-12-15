/*
 * Ported from jackyzha0/quartz v4.4.0:
 * quartz/components/scripts/graph.inline.ts
 *
 * MIT License
 * Copyright (c) 2021 Jacky Zhao
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Application, Container, Graphics, Text } from "pixi.js";
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation,
  forceX, forceY, type SimulationNodeDatum } from "d3-force";
import { drag } from "d3-drag";
import { pointer, select } from "d3-selection";
import { zoom, zoomIdentity } from "d3-zoom";
import { Group as TweenGroup, Tween } from "@tweenjs/tween.js";
import { useTheme } from "@multica/ui/components/common/theme-provider";
import type { WikiGraph, WikiGraphNode } from "@multica/core/api";

// Pixi adds a literal WebGPU overload after lib.dom's generic canvas overload.
// Restate the generic DOM contract so canvas mocks retain their usual inference.
declare global {
  interface HTMLCanvasElement {
    getContext(contextId: string): RenderingContext | null;
  }
}

export function sliceLocalWikiGraph(
  graph: WikiGraph,
  centerSlug: string,
  hops: 1 | 2,
): WikiGraph {
  const nodes = new Set(graph.nodes.map((node) => node.slug));
  if (!nodes.has(centerSlug)) return { nodes: [], edges: [] };
  const { edges } = graph;
  const selected = new Set([centerSlug]);
  for (let depth = 0; depth < hops; depth++) {
    const previous = new Set(selected);
    for (const { source, target } of edges) {
      if (previous.has(source) && nodes.has(target)) selected.add(target);
      if (previous.has(target) && nodes.has(source)) selected.add(source);
    }
  }
  return {
    nodes: graph.nodes.filter((node) => selected.has(node.slug)),
    edges: edges.filter((edge) => selected.has(edge.source) && selected.has(edge.target)),
  };
}

type DisplayNode = {
  id: string;
  title: string;
  tags: string[];
  group: string;
  page: WikiGraphNode | null;
};
type DisplayEdge = { source: string; target: string };
type DisplayGraph = { nodes: DisplayNode[]; edges: DisplayEdge[] };

export function displayGraph(graph: WikiGraph, showTags: boolean, showOrphans: boolean): DisplayGraph {
  const pages = new Map(graph.nodes.map((node) => [node.slug, node]));
  const nodes: DisplayNode[] = graph.nodes.map((page) => {
    let current = page;
    while (current.parentSlug && pages.has(current.parentSlug)) {
      current = pages.get(current.parentSlug)!;
    }
    const group = current.slug;
    return { id: page.slug, title: page.title || page.slug, tags: page.tags, group, page };
  });
  const edges: DisplayEdge[] = [...graph.edges];
  if (showTags) {
    const tags = new Set<string>();
    for (const node of graph.nodes) for (const tag of node.tags) tags.add(tag);
    for (const tag of tags) nodes.push({ id: `tag:${tag}`, title: `#${tag}`, tags: [tag], group: "", page: null });
    for (const node of graph.nodes) for (const tag of node.tags) edges.push({ source: node.slug, target: `tag:${tag}` });
  }
  if (!showOrphans) {
    const connected = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    return { nodes: nodes.filter((node) => connected.has(node.id)), edges };
  }
  return { nodes, edges };
}

type SimulationNode = DisplayNode & SimulationNodeDatum & { degree: number };
type SimulationLink = { source: SimulationNode; target: SimulationNode };

export function graphLabelText(title: string, reveal = false): string {
  return !reveal && title.length > 14 ? `${title.slice(0, 14)}…` : title;
}

export function graphLabelScale(zoom: number, local: boolean): number {
  return local ? 1 / zoom : zoom ** -0.75;
}

type LabelCollision = {
  id: string;
  degree: number;
  focused: boolean;
  hovered: boolean;
  current: boolean;
  searchMatch: boolean;
  bounds: { left: number; top: number; right: number; bottom: number };
};

export function cullGraphLabels(labels: readonly LabelCollision[]): Set<string> {
  const rank = (label: LabelCollision) => label.focused ? 3 : label.current ? 2 : label.searchMatch ? 1 : 0;
  const ordered = [...labels].sort((a, b) => rank(b) - rank(a) || Number(b.hovered) - Number(a.hovered) || b.degree - a.degree || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const visible: LabelCollision[] = [];
  for (const label of ordered) {
    const overlaps = visible.some((other) => label.bounds.left < other.bounds.right && label.bounds.right > other.bounds.left
      && label.bounds.top < other.bounds.bottom && label.bounds.bottom > other.bounds.top);
    if (!overlaps) visible.push(label);
  }
  return new Set(visible.map((label) => label.id));
}

type GraphConfig = {
  repelForce: number;
  centerForce: number;
  linkDistance: number;
  opacityScale: number;
  groups: boolean;
};

type GraphInput = WikiGraphCanvasProps & { theme: keyof typeof GROUP_COLORS };

type GraphInstance = WikiGraphCanvasHandle & {
  update: (props: GraphInput) => void;
  destroy: () => void;
};

export const GROUP_COLORS = {
  light: ["#5064c4", "#258c7a", "#8255bf", "#b88028", "#a34d68", "#687285"],
  dark: ["#7c8ee6", "#4eb8a6", "#b28be8", "#d9a959", "#d57c94", "#8a94a6"],
} as const;

async function renderGraph(
  container: HTMLElement,
  latest: { current: GraphInput },
  disposed: () => boolean,
): Promise<GraphInstance | null> {
  const { graph, currentSlug, local } = latest.current;
  let { theme, config, selectedSlug: selected = null, searchMatches = null } = latest.current;
  const nodes: SimulationNode[] = graph.nodes.map((node) => ({ ...node, degree: 0 }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links: SimulationLink[] = graph.edges.flatMap((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target) return [];
    source.degree++;
    target.degree++;
    return [{ source, target }];
  });
  const radiusOf = (node: SimulationNode) => (local ? 3.2 : 2.8) + Math.sqrt(node.degree) * 1.15;
  const simulation = forceSimulation<SimulationNode>(nodes)
    .force("charge", forceManyBody().strength(-100 * config.repelForce))
    .force("center", forceCenter(0, 0).strength(0.3))
    .force("x", forceX(0).strength(config.centerForce))
    .force("y", forceY(0).strength(config.centerForce))
    .force("link", forceLink<SimulationNode, SimulationLink>(links).distance(config.linkDistance))
    .force("collide", forceCollide<SimulationNode>((node) => radiusOf(node) + (local ? 12 : 18)).iterations(3));
  const center = local ? byId.get(currentSlug ?? "") : undefined;
  if (center) { center.fx = 0; center.fy = 0; }
  simulation.stop().tick(180);

  const readPalette = () => {
    const style = getComputedStyle(container);
    const css = (name: string) => style.getPropertyValue(name).trim();
    return {
      background: css("--wiki-graph-bg"), node: css("--wiki-graph-node"), orphan: css("--wiki-graph-orphan"),
      focused: css("--wiki-graph-focused"), tag: css("--wiki-graph-tag"), line: css("--wiki-graph-line"),
      text: css("--wiki-graph-text"), textActive: css("--wiki-graph-text-active"), font: css("--wiki-graph-font"),
    };
  };
  const groups = new Map<string, number>();
  for (const node of nodes) {
    if (!groups.has(node.group)) groups.set(node.group, groups.size);
  }
  const nodeColor = (node: SimulationNode) => {
    if (node.id === currentSlug) return palette.focused;
    if (node.page === null) return palette.tag;
    if (config.groups) {
      const colors = GROUP_COLORS[theme];
      return colors[(groups.get(node.group) ?? 0) % colors.length]!;
    }
    return node.degree === 0 ? palette.orphan : palette.node;
  };

  let width = Math.max(container.clientWidth, 1);
  let height = Math.max(container.clientHeight, 1);
  const app = new Application();
  await app.init({
    width, height, antialias: true, autoStart: false, autoDensity: true,
    backgroundAlpha: 0, preference: "webgl",
    resolution: Math.min(2, window.devicePixelRatio || 1),
    eventMode: "none",
  });
  if (disposed()) {
    app.destroy(true, { children: true });
    return null;
  }
  let palette = readPalette();
  app.canvas.style.touchAction = "none";
  app.canvas.tabIndex = 0;
  container.appendChild(app.canvas);

  const stage = app.stage;
  stage.eventMode = "none";
  const linkContainer = new Container<Graphics>();
  const nodeContainer = new Container<Graphics>();
  const labelContainer = new Container<Text>();
  stage.addChild(linkContainer, nodeContainer, labelContainer);

  let hovered: string | null = null;
  let dragging = false;
  let transform = zoomIdentity;
  let tweenGroup = new TweenGroup();
  let raf = 0;
  let destroyed = false;
  const renderVisuals = (animate = true) => {
    tweenGroup.getAll().forEach((tween) => tween.stop());
    tweenGroup = new TweenGroup();
    const focus = hovered ?? selected;
    const neighbours = new Set([focus]);
    const baseOpacity = Math.min(1, Math.max(transform.k * config.opacityScale - 0.5, 0));
    for (const link of linkRenderData) {
      const { source, target } = link;
      const active = source.id === focus || target.id === focus;
      if (active) { neighbours.add(source.id); neighbours.add(target.id); }
      const alpha = focus ? (active ? 1 : 0.2)
        : searchMatches && !(searchMatches.has(source.id) && searchMatches.has(target.id)) ? 0.15 : 1;
      link.color = active ? palette.focused : palette.line;
      if (animate) tweenGroup.add(new Tween(link).to({ alpha }, 200).start());
      else link.alpha = alpha;
    }
    for (const node of nodeRenderData) {
      const { data, gfx, radius } = node;
      const active = neighbours.has(data.id);
      const color = data.id === focus || data.id === selected ? palette.focused : nodeColor(data);
      gfx.clear().circle(0, 0, radius);
      if (data.page) gfx.fill({ color });
      else gfx.fill({ color: palette.background }).stroke({ width: 2, color });
      const alpha = focus ? (active ? 1 : 0.2)
        : searchMatches && !searchMatches.has(node.data.id) ? 0.18 : 1;
      if (animate) tweenGroup.add(new Tween(node.gfx).to({ alpha }, 200).start());
      else node.gfx.alpha = alpha;

      const isFocus = focus === node.data.id;
      node.label.text = graphLabelText(node.data.title, hovered === node.data.id || selected === node.data.id);
      const matches = searchMatches?.has(node.data.id) ?? true;
      const alphaLabel = isFocus ? 1
        : focus ? (active ? Math.max(0.92, baseOpacity) : Math.min(baseOpacity, 0.15))
          : searchMatches ? (matches ? 1 : Math.min(baseOpacity, 0.12))
            : node.data.id === currentSlug ? Math.max(0.95, baseOpacity) : baseOpacity;
      const scale = (isFocus ? 1.1 : 1) * graphLabelScale(transform.k, local ?? false);
      node.label.style.fill = isFocus || active || matches && !!searchMatches || node.data.id === currentSlug
        ? palette.textActive : palette.text;
      if (animate) tweenGroup.add(new Tween(node.label).to({ alpha: alphaLabel, scale: { x: scale, y: scale } }, 120).start());
      else { node.label.alpha = alphaLabel; node.label.scale.set(scale); }
    }
    requestDraw();
  };

  const updateHover = (id: string | null) => {
    if (dragging || hovered === id) return;
    app.canvas.style.cursor = id ? "pointer" : "";
    hovered = id;
    renderVisuals();
  };

  const nodeRenderData = nodes.map((node) => {
    const radius = radiusOf(node);
    const label = new Text({
      eventMode: "none",
      text: node.title,
      anchor: { x: 0.5, y: 0 },
      style: {
        fontSize: local ? 10 : 11,
        fill: node.id === currentSlug ? palette.textActive : palette.text,
        fontFamily: palette.font,
        fontWeight: "400",
      },
      resolution: Math.min(3, Math.max(2, window.devicePixelRatio || 1)) * 2,
    });
    const gfx = new Graphics({ eventMode: "none", label: node.id });
    nodeContainer.addChild(gfx);
    labelContainer.addChild(label);
    return { data: node, gfx, label, radius };
  });
  const linkRenderData = links.map((link) => ({
    ...link, gfx: linkContainer.addChild(new Graphics({ eventMode: "none" })), alpha: 1, color: palette.line,
  }));

  function requestDraw() {
    if (!destroyed && raf === 0) raf = requestAnimationFrame(draw);
  }
  function draw(time: number) {
    raf = 0;
    if (destroyed) return;
    tweenGroup.update(time);
    for (const node of nodeRenderData) {
      const { x = 0, y = 0 } = node.data;
      node.gfx.position.set(x + width / 2, y + height / 2);
      node.label.position.set(x + width / 2, y + height / 2 + node.radius + 4);
    }
    const visibleLabels = cullGraphLabels(nodeRenderData.map(({ data, label }) => {
      const labelWidth = label.width * transform.k;
      const labelHeight = label.height * transform.k;
      const x = label.x * transform.k + transform.x;
      const y = label.y * transform.k + transform.y;
      return {
        id: data.id,
        degree: data.degree,
        focused: data.id === hovered || data.id === selected,
        hovered: data.id === hovered,
        current: data.id === currentSlug,
        searchMatch: searchMatches?.has(data.id) ?? false,
        bounds: { left: x - labelWidth / 2, top: y, right: x + labelWidth / 2, bottom: y + labelHeight },
      };
    }));
    for (const node of nodeRenderData) node.label.visible = visibleLabels.has(node.data.id);
    for (const link of linkRenderData) {
      const { source, target } = link;
      link.gfx.clear()
        .moveTo((source.x ?? 0) + width / 2, (source.y ?? 0) + height / 2)
        .lineTo((target.x ?? 0) + width / 2, (target.y ?? 0) + height / 2)
        .stroke({ alpha: link.alpha, width: 1, color: link.color });
    }
    app.renderer.render(stage);
    if (!tweenGroup.allStopped()) requestDraw();
  }
  simulation.on("tick", requestDraw);

  const canvasSelection = select<HTMLCanvasElement, SimulationNode | undefined>(app.canvas);
  const hitTest = (x: number, y: number) => {
    const worldX = (x - transform.x) / transform.k - width / 2;
    const worldY = (y - transform.y) / transform.k - height / 2;
    let nearest: SimulationNode | undefined;
    let distance = Infinity;
    for (const node of nodes) {
      const next = Math.hypot((node.x ?? 0) - worldX, (node.y ?? 0) - worldY);
      if (next < Math.max(radiusOf(node) + 4, 10 / transform.k) && next < distance) {
        nearest = node;
        distance = next;
      }
    }
    return nearest;
  };

  const hitEvent = (event: MouseEvent | Touch) => hitTest(...pointer(event, app.canvas));
  canvasSelection
    .on("pointermove.hover", (event) => updateHover(hitEvent(event)?.id ?? null))
    .on("pointerleave.hover", () => updateHover(null));
  const zoomBehavior = zoom<HTMLCanvasElement, SimulationNode | undefined>()
    .filter((event) => {
      if (event.type === "touchstart" && event.touches.length === 1) return !hitEvent(event.touches[0]);
      return event.type !== "mousedown" || !hitEvent(event);
    })
    .extent([[0, 0], [width, height]])
    .scaleExtent([0.25, 4])
    .on("zoom", ({ transform: next }) => {
      transform = next;
      stage.scale.set(next.k);
      stage.position.set(next.x, next.y);
      renderVisuals(false);
    });
  canvasSelection.call(zoomBehavior);

  const dragBehavior = drag<HTMLCanvasElement, SimulationNode | undefined>()
    .container(() => app.canvas)
    .subject((event) => hitTest(event.x, event.y))
    .touchable(() => false)
    .on("start", (event) => {
      if (!event.active) simulation.alphaTarget(0.3).restart();
      event.subject.fx = event.subject.x ?? 0;
      event.subject.fy = event.subject.y ?? 0;
      dragging = true;
      hovered = event.subject.id;
      renderVisuals();
    })
    .on("drag", (event) => {
      event.subject.fx += event.dx / transform.k;
      event.subject.fy += event.dy / transform.k;
    })
    .on("end", (event) => {
      if (!event.active) simulation.alphaTarget(0);
      if (event.subject.id === currentSlug && local) { event.subject.fx = 0; event.subject.fy = 0; }
      else { event.subject.fx = null; event.subject.fy = null; }
      dragging = false;
      updateHover(hitEvent(event.sourceEvent)?.id ?? null);
    });
  canvasSelection.call(dragBehavior);

  const centerView = (x: number, y: number, scale: number) => {
    canvasSelection.call(zoomBehavior.transform, zoomIdentity
      .translate(width / 2 - (x + width / 2) * scale, height / 2 - (y + height / 2) * scale)
      .scale(scale));
  };
  const fit = () => {
    const xs = nodes.map((node) => node.x ?? 0);
    const ys = nodes.map((node) => node.y ?? 0);
    const minX = Math.min(...xs) - 30, maxX = Math.max(...xs) + 30;
    const minY = Math.min(...ys) - 26, maxY = Math.max(...ys) + 42;
    const padding = local ? 20 : 48;
    const scale = Math.max(0.25, Math.min(
      (width - padding * 2) / Math.max(80, maxX - minX),
      (height - padding * 2) / Math.max(80, maxY - minY),
      local ? 1.05 : 1.35,
    ));
    centerView((minX + maxX) / 2, (minY + maxY) / 2, scale);
  };
  const zoomBy = (factor: number) => canvasSelection.call(zoomBehavior.scaleBy, factor);
  const focusNode = (id: string) => {
    const node = byId.get(id);
    if (node) centerView(node.x ?? 0, node.y ?? 0, Math.max(transform.k, 1.12));
  };
  const canvasClick = (event: MouseEvent) => {
    const node = hitEvent(event);
    if (node) latest.current.onSelect(node.id);
    else latest.current.onBlank?.();
  };
  const keyboard = (event: KeyboardEvent) => {
    if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(1.25); }
    else if (event.key === "-") { event.preventDefault(); zoomBy(0.8); }
    else if (event.key === "0") { event.preventDefault(); fit(); }
    else if (event.key === "Escape") latest.current.onBlank?.();
  };
  app.canvas.addEventListener("click", canvasClick);
  app.canvas.addEventListener("keydown", keyboard);

  const resizeObserver = new ResizeObserver(() => {
    const nextWidth = Math.max(container.clientWidth, 1);
    const nextHeight = Math.max(container.clientHeight, 1);
    if (nextWidth === width && nextHeight === height) return;
    width = nextWidth;
    height = nextHeight;
    app.renderer.resize(width, height);
    zoomBehavior.extent([[0, 0], [width, height]]);
    fit();
  });
  resizeObserver.observe(container);
  fit();
  simulation.alpha(0.08).restart();

  return {
    fit,
    zoomBy,
    focusNode,
    update({ theme: nextTheme, config: next, selectedSlug = null, searchMatches: matches = null }) {
      const animate = next === config && theme === nextTheme;
      if (theme !== nextTheme) {
        theme = nextTheme;
        palette = readPalette();
      }
      selected = selectedSlug;
      searchMatches = matches;
      const forcesChanged = next.repelForce !== config.repelForce || next.centerForce !== config.centerForce || next.linkDistance !== config.linkDistance;
      config = next;
      if (forcesChanged) {
        simulation.force("charge", forceManyBody().strength(-100 * next.repelForce));
        simulation.force("x", forceX(0).strength(next.centerForce));
        simulation.force("y", forceY(0).strength(next.centerForce));
        simulation.force("link", forceLink<SimulationNode, SimulationLink>(links).distance(next.linkDistance));
        simulation.alpha(0.45).restart();
      }
      renderVisuals(animate);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      cancelAnimationFrame(raf);
      simulation.stop();
      tweenGroup.getAll().forEach((tween) => tween.stop());
      resizeObserver.disconnect();
      app.canvas.removeEventListener("click", canvasClick);
      app.canvas.removeEventListener("keydown", keyboard);
      canvasSelection.on(".hover", null).on(".drag", null).on(".zoom", null);
      app.destroy(true, { children: true });
    },
  };
}

export interface WikiGraphCanvasHandle {
  fit: () => void;
  zoomBy: (factor: number) => void;
  focusNode: (id: string) => void;
}

type WikiGraphCanvasProps = {
  graph: DisplayGraph;
  currentSlug: string | null;
  local?: boolean;
  config: GraphConfig;
  selectedSlug?: string | null;
  searchMatches?: ReadonlySet<string> | null;
  ariaLabel: string;
  onSelect: (id: string) => void;
  onBlank?: () => void;
  onError: () => void;
};

export const WikiGraphCanvas = forwardRef<WikiGraphCanvasHandle, WikiGraphCanvasProps>(function WikiGraphCanvas(props, ref) {
  const { graph, currentSlug, local, ariaLabel, config, selectedSlug, searchMatches } = props;
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<GraphInstance | null>(null);
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "dark" ? "dark" : "light";
  const input: GraphInput = { ...props, theme };
  const latest = useRef(input);
  latest.current = input;

  useImperativeHandle(ref, () => ({
    fit: () => instanceRef.current?.fit(),
    zoomBy: (factor) => instanceRef.current?.zoomBy(factor),
    focusNode: (id) => instanceRef.current?.focusNode(id),
  }), []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || graph.nodes.length === 0) return;
    let cancelled = false;
    const initial = latest.current;
    void renderGraph(container, latest, () => cancelled).then((instance) => {
      if (cancelled || !instance) { instance?.destroy(); return; }
      instanceRef.current = instance;
      const next = latest.current;
      if (next.theme !== initial.theme || next.config !== initial.config ||
          next.selectedSlug !== initial.selectedSlug || next.searchMatches !== initial.searchMatches) {
        instance.update(next);
      }
    }).catch(() => { if (!cancelled) latest.current.onError(); });
    return () => {
      cancelled = true;
      instanceRef.current?.destroy();
      instanceRef.current = null;
      container.replaceChildren();
    };
  }, [graph, currentSlug, local]);

  useEffect(() => {
    const instance = instanceRef.current;
    if (!instance) return;
    // The parent theme provider applies its CSS class in a passive effect.
    const frame = requestAnimationFrame(() => instance.update(latest.current));
    return () => cancelAnimationFrame(frame);
  }, [graph, currentSlug, local, selectedSlug, searchMatches, config, theme]);

  return <div ref={containerRef} className="h-full w-full [&>canvas]:block [&>canvas]:size-full [&>canvas]:outline-none [&>canvas]:focus-visible:ring-2 [&>canvas]:focus-visible:ring-ring" role="img" aria-label={ariaLabel} data-wiki-graph-canvas />;
});
