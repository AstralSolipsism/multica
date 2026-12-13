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

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Application, Circle, Container, Graphics, Text } from "pixi.js";
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { drag } from "d3-drag";
import { select } from "d3-selection";
import { zoom, zoomIdentity } from "d3-zoom";
import { Group as TweenGroup, Tween } from "@tweenjs/tween.js";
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
import type { WikiGraph, WikiGraphEdge, WikiGraphNode } from "@multica/core/api";
import { useT } from "../../i18n";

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
  edgeFilter: (edge: WikiGraphEdge) => boolean = (edge) => edge.kind === "wikilink",
): WikiGraph {
  const nodes = new Map(graph.nodes.map((node) => [node.slug, node]));
  if (!nodes.has(centerSlug)) return { nodes: [], edges: [] };
  const edges = graph.edges.filter(edgeFilter);
  const selected = new Set([centerSlug]);
  const queue: { slug: string; depth: number }[] = [{ slug: centerSlug, depth: 0 }];
  for (let index = 0; index < queue.length; index++) {
    const current = queue[index]!;
    if (current.depth >= hops) continue;
    for (const edge of edges) {
      const neighbour = edge.source === current.slug
        ? edge.target
        : edge.target === current.slug ? edge.source : null;
      if (!neighbour || selected.has(neighbour) || !nodes.has(neighbour)) continue;
      selected.add(neighbour);
      queue.push({ slug: neighbour, depth: current.depth + 1 });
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

type SimulationNode = DisplayNode & SimulationNodeDatum & {
  __initialDragPos?: { x: number; y: number; fx: number | null; fy: number | null };
};
type SimulationLink = SimulationLinkDatum<SimulationNode>;
type NodeRenderData = {
  data: SimulationNode;
  gfx: Graphics;
  label: Text;
  radius: number;
  active: boolean;
};
type LinkRenderData = {
  data: SimulationLink;
  gfx: Graphics;
  alpha: number;
  color: string;
  active: boolean;
};

type GraphConfig = {
  repelForce: number;
  centerForce: number;
  linkDistance: number;
  opacityScale: number;
  groups: boolean;
};

type GraphCallbacks = {
  onSelect: (id: string) => void;
  onBlank: () => void;
};

type GraphInstance = {
  destroy: () => void;
  fit: () => void;
  zoomBy: (factor: number) => void;
  focusNode: (id: string) => void;
  setSelected: (id: string | null) => void;
  setSearch: (matches: ReadonlySet<string> | null) => void;
  setConfig: (config: GraphConfig) => void;
};

const GROUP_COLORS = {
  light: ["#5064c4", "#258c7a", "#8255bf", "#b88028", "#a34d68", "#687285"],
  dark: ["#7c8ee6", "#4eb8a6", "#b28be8", "#d9a959", "#d57c94", "#8a94a6"],
} as const;

function endpointId(endpoint: string | number | SimulationNode): string {
  return typeof endpoint === "object" ? endpoint.id : String(endpoint);
}

async function renderGraph(
  container: HTMLElement,
  graph: DisplayGraph,
  currentSlug: string | null,
  local: boolean,
  initialConfig: GraphConfig,
  theme: "light" | "dark",
  callbacks: GraphCallbacks,
  disposed: () => boolean,
): Promise<GraphInstance | null> {
  let config = initialConfig;
  const nodes: SimulationNode[] = graph.nodes.map((node) => ({ ...node }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links: SimulationLink[] = graph.edges.flatMap((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    return source && target ? [{ source, target }] : [];
  });
  const degrees = new Map(nodes.map((node) => [node.id, 0]));
  for (const link of links) {
    degrees.set(endpointId(link.source), (degrees.get(endpointId(link.source)) ?? 0) + 1);
    degrees.set(endpointId(link.target), (degrees.get(endpointId(link.target)) ?? 0) + 1);
  }
  const radiusOf = (node: SimulationNode) => (local ? 3.2 : 2.8) + Math.sqrt(degrees.get(node.id) ?? 0) * 1.15;
  const simulation: Simulation<SimulationNode, SimulationLink> = forceSimulation<SimulationNode>(nodes)
    .force("charge", forceManyBody().strength(-100 * config.repelForce))
    .force("center", forceCenter(0, 0).strength(0.3))
    .force("x", forceX(0).strength(config.centerForce))
    .force("y", forceY(0).strength(config.centerForce))
    .force("link", forceLink<SimulationNode, SimulationLink>(links).distance(config.linkDistance))
    .force("collide", forceCollide<SimulationNode>((node) => radiusOf(node) + (local ? 8 : 14)).iterations(3));
  const center = local ? byId.get(currentSlug ?? "") : undefined;
  if (center) { center.fx = 0; center.fy = 0; }
  simulation.stop();
  for (let tick = 0; tick < 180; tick++) simulation.tick();

  const style = getComputedStyle(container);
  const css = (name: string) => style.getPropertyValue(name).trim();
  const palette = {
    background: css("--wiki-graph-bg"),
    node: css("--wiki-graph-node"),
    orphan: css("--wiki-graph-orphan"),
    focused: css("--wiki-graph-focused"),
    tag: css("--wiki-graph-tag"),
    line: css("--wiki-graph-line"),
    text: css("--wiki-graph-text"),
    textActive: css("--wiki-graph-text-active"),
    font: css("--wiki-graph-font"),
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
    return (degrees.get(node.id) ?? 0) === 0 ? palette.orphan : palette.node;
  };

  let width = Math.max(container.clientWidth, 1);
  let height = Math.max(container.clientHeight, 1);
  const app = new Application();
  await app.init({
    width,
    height,
    antialias: true,
    autoStart: false,
    autoDensity: true,
    backgroundAlpha: 0,
    preference: "webgl",
    resolution: Math.min(2, window.devicePixelRatio || 1),
    eventMode: "static",
  });
  if (disposed()) {
    app.destroy(true, { children: true });
    return null;
  }
  app.canvas.style.touchAction = "none";
  app.canvas.tabIndex = 0;
  container.appendChild(app.canvas);

  const stage = app.stage;
  stage.eventMode = "passive";
  const linkContainer = new Container<Graphics>();
  const nodeContainer = new Container<Graphics>();
  const labelContainer = new Container<Text>();
  stage.addChild(linkContainer, nodeContainer, labelContainer);

  const nodeRenderData: NodeRenderData[] = [];
  const linkRenderData: LinkRenderData[] = [];
  let hovered: string | null = null;
  let selected: string | null = null;
  let searchMatches: ReadonlySet<string> | null = null;
  let dragging = false;
  let transform = zoomIdentity;
  let tweenGroup = new TweenGroup();
  let raf = 0;
  let destroyed = false;
  let currentTransform = transform;

  const labelOpacity = () => Math.min(1, Math.max((currentTransform.k * config.opacityScale - 1) / 3.75, 0));
  const focusId = () => hovered ?? selected;

  const drawNode = (render: NodeRenderData) => {
    const id = render.data.id;
    const focused = id === focusId() || id === selected;
    const color = focused ? palette.focused : nodeColor(render.data);
    render.gfx.clear();
    if (render.data.page === null) {
      render.gfx.circle(0, 0, render.radius)
        .fill({ color: palette.background })
        .stroke({ width: 2, color });
    } else {
      render.gfx.circle(0, 0, render.radius).fill({ color });
    }
  };

  const visualTargets = () => {
    const focus = focusId();
    const neighbours = new Set<string>();
    if (focus) {
      neighbours.add(focus);
      for (const link of linkRenderData) {
        const source = endpointId(link.data.source);
        const target = endpointId(link.data.target);
        link.active = source === focus || target === focus;
        if (link.active) { neighbours.add(source); neighbours.add(target); }
      }
    } else {
      for (const link of linkRenderData) link.active = false;
    }
    for (const node of nodeRenderData) node.active = neighbours.has(node.data.id);
    return { focus, neighbours };
  };

  const renderVisuals = (animate = true) => {
    tweenGroup.getAll().forEach((tween) => tween.stop());
    tweenGroup = new TweenGroup();
    const { focus } = visualTargets();
    const baseOpacity = labelOpacity();
    for (const link of linkRenderData) {
      const alpha = focus ? (link.active ? 1 : 0.2)
        : searchMatches && !(searchMatches.has(endpointId(link.data.source)) && searchMatches.has(endpointId(link.data.target))) ? 0.15 : 1;
      link.color = link.active ? palette.focused : palette.line;
      if (animate) tweenGroup.add(new Tween(link).to({ alpha }, 200).start());
      else link.alpha = alpha;
    }
    for (const node of nodeRenderData) {
      drawNode(node);
      const alpha = focus ? (node.active ? 1 : 0.2)
        : searchMatches && !searchMatches.has(node.data.id) ? 0.18 : 1;
      if (animate) tweenGroup.add(new Tween(node.gfx).to({ alpha }, 200).start());
      else node.gfx.alpha = alpha;

      const isFocus = focus === node.data.id;
      const matches = searchMatches?.has(node.data.id) ?? true;
      const alphaLabel = isFocus ? 1
        : focus ? (node.active ? Math.max(0.92, baseOpacity) : Math.min(baseOpacity, 0.15))
          : searchMatches ? (matches ? 1 : Math.min(baseOpacity, 0.12))
            : node.data.id === currentSlug ? Math.max(0.95, baseOpacity) : baseOpacity;
      const scale = isFocus ? 1.1 : 1;
      node.label.style.fill = isFocus || node.active || matches && !!searchMatches || node.data.id === currentSlug
        ? palette.textActive : palette.text;
      if (animate) tweenGroup.add(new Tween(node.label).to({ alpha: alphaLabel, scale: { x: scale, y: scale } }, 120).start());
      else { node.label.alpha = alphaLabel; node.label.scale.set(scale); }
    }
    requestDraw();
  };

  const updateHover = (id: string | null) => {
    if (dragging) return;
    hovered = id;
    renderVisuals();
  };

  for (const node of nodes) {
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
    const gfx = new Graphics({
      eventMode: "static",
      label: node.id,
      hitArea: new Circle(0, 0, Math.max(radius + 4, 9)),
      cursor: "pointer",
    })
      .on("pointerover", () => updateHover(node.id))
      .on("pointerleave", () => { if (hovered === node.id) updateHover(null); });
    const render = { data: node, gfx, label, radius, active: false };
    drawNode(render);
    nodeContainer.addChild(gfx);
    labelContainer.addChild(label);
    nodeRenderData.push(render);
  }
  for (const link of links) {
    const gfx = new Graphics({ eventMode: "none" });
    linkContainer.addChild(gfx);
    linkRenderData.push({ data: link, gfx, alpha: 1, color: palette.line, active: false });
  }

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
    for (const link of linkRenderData) {
      const source = link.data.source as SimulationNode;
      const target = link.data.target as SimulationNode;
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
  const zoomBehavior = zoom<HTMLCanvasElement, SimulationNode | undefined>()
    .filter((event) => {
      if (event.type === "touchstart" && event.touches.length === 1) {
        const touch = event.touches[0]!;
        const bounds = app.canvas.getBoundingClientRect();
        return !hitTest(touch.clientX - bounds.left, touch.clientY - bounds.top);
      }
      return event.type !== "mousedown" || hovered === null;
    })
    .extent([[0, 0], [width, height]])
    .scaleExtent([0.25, 4])
    .on("zoom", ({ transform: next }) => {
      currentTransform = next;
      transform = next;
      stage.scale.set(next.k);
      stage.position.set(next.x, next.y);
      renderVisuals(false);
    });
  canvasSelection.call(zoomBehavior);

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

  let dragOrigin = { x: 0, y: 0 };
  const dragBehavior = drag<HTMLCanvasElement, SimulationNode | undefined>()
    .container(() => app.canvas)
    .filter(() => hovered !== null)
    .subject((event) => hitTest(event.x, event.y))
    .touchable(() => false)
    .on("start", (event) => {
      if (!event.subject) return;
      if (!event.active) simulation.alphaTarget(0.3).restart();
      event.subject.fx = event.subject.x ?? 0;
      event.subject.fy = event.subject.y ?? 0;
      event.subject.__initialDragPos = { x: event.subject.x ?? 0, y: event.subject.y ?? 0, fx: event.subject.fx, fy: event.subject.fy };
      dragOrigin = { x: event.x, y: event.y };
      dragging = true;
      hovered = event.subject.id;
      renderVisuals();
    })
    .on("drag", (event) => {
      const initial = event.subject?.__initialDragPos;
      if (!event.subject || !initial) return;
      event.subject.fx = initial.x + (event.x - dragOrigin.x) / transform.k;
      event.subject.fy = initial.y + (event.y - dragOrigin.y) / transform.k;
    })
    .on("end", (event) => {
      if (!event.subject) return;
      if (!event.active) simulation.alphaTarget(0);
      if (event.subject.id === currentSlug && local) { event.subject.fx = 0; event.subject.fy = 0; }
      else { event.subject.fx = null; event.subject.fy = null; }
      dragging = false;
      hovered = null;
      renderVisuals();
    });
  canvasSelection.call(dragBehavior);

  const fit = () => {
    if (!nodes.length) {
      canvasSelection.call(zoomBehavior.transform, zoomIdentity);
      return;
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const node of nodes) {
      minX = Math.min(minX, (node.x ?? 0) - 30);
      maxX = Math.max(maxX, (node.x ?? 0) + 30);
      minY = Math.min(minY, (node.y ?? 0) - 26);
      maxY = Math.max(maxY, (node.y ?? 0) + 42);
    }
    const padding = local ? 20 : 48;
    const scale = Math.max(0.25, Math.min(
      (width - padding * 2) / Math.max(80, maxX - minX),
      (height - padding * 2) / Math.max(80, maxY - minY),
      1.05,
    ));
    const next = zoomIdentity
      .translate(width / 2 - ((minX + maxX) / 2 + width / 2) * scale, height / 2 - ((minY + maxY) / 2 + height / 2) * scale)
      .scale(scale);
    canvasSelection.call(zoomBehavior.transform, next);
  };
  const zoomBy = (factor: number) => canvasSelection.call(zoomBehavior.scaleBy, factor);
  const focusNode = (id: string) => {
    const node = byId.get(id);
    if (!node) return;
    const scale = Math.max(currentTransform.k, 1.12);
    canvasSelection.call(zoomBehavior.transform, zoomIdentity
      .translate(width / 2 - ((node.x ?? 0) + width / 2) * scale, height / 2 - ((node.y ?? 0) + height / 2) * scale)
      .scale(scale));
  };
  const canvasClick = (event: MouseEvent) => {
    const bounds = app.canvas.getBoundingClientRect();
    const node = hitTest(event.clientX - bounds.left, event.clientY - bounds.top);
    if (node) callbacks.onSelect(node.id);
    else callbacks.onBlank();
  };
  const keyboard = (event: KeyboardEvent) => {
    if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(1.25); }
    else if (event.key === "-") { event.preventDefault(); zoomBy(0.8); }
    else if (event.key === "0") { event.preventDefault(); fit(); }
    else if (event.key === "Escape") callbacks.onBlank();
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
  renderVisuals(false);
  simulation.alpha(0.08).restart();
  requestDraw();

  return {
    fit,
    zoomBy,
    focusNode,
    setSelected(id) { selected = id; renderVisuals(); },
    setSearch(matches) { searchMatches = matches; renderVisuals(); },
    setConfig(next) {
      const forcesChanged = next.repelForce !== config.repelForce || next.centerForce !== config.centerForce || next.linkDistance !== config.linkDistance;
      config = next;
      if (forcesChanged) {
        simulation.force("charge", forceManyBody().strength(-100 * next.repelForce));
        simulation.force("x", forceX(0).strength(next.centerForce));
        simulation.force("y", forceY(0).strength(next.centerForce));
        simulation.force("link", forceLink<SimulationNode, SimulationLink>(links).distance(next.linkDistance));
        simulation.alpha(0.45).restart();
      }
      renderVisuals(false);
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
      canvasSelection.on(".drag", null).on(".zoom", null);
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

const WikiGraphCanvas = forwardRef<WikiGraphCanvasHandle, WikiGraphCanvasProps>(function WikiGraphCanvas({
  graph,
  currentSlug,
  local = false,
  config,
  selectedSlug = null,
  searchMatches = null,
  ariaLabel,
  onSelect,
  onBlank,
  onError,
}, ref) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<GraphInstance | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const selectedRef = useRef(selectedSlug);
  selectedRef.current = selectedSlug;
  const searchRef = useRef(searchMatches);
  searchRef.current = searchMatches;
  const callbacksRef = useRef({ onSelect, onBlank, onError });
  callbacksRef.current = { onSelect, onBlank, onError };
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === "dark" ? "dark" : "light";

  useImperativeHandle(ref, () => ({
    fit: () => instanceRef.current?.fit(),
    zoomBy: (factor) => instanceRef.current?.zoomBy(factor),
    focusNode: (id) => instanceRef.current?.focusNode(id),
  }), []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || graph.nodes.length === 0) return;
    let cancelled = false;
    void renderGraph(
      container,
      graph,
      currentSlug,
      local,
      config,
      theme,
      {
        onSelect: (id) => callbacksRef.current.onSelect(id),
        onBlank: () => callbacksRef.current.onBlank?.(),
      },
      () => cancelled,
    ).then((instance) => {
      if (cancelled || !instance) { instance?.destroy(); return; }
      instanceRef.current = instance;
      instance.setConfig(configRef.current);
      instance.setSelected(selectedRef.current);
      instance.setSearch(searchRef.current);
    }).catch(() => { if (!cancelled) callbacksRef.current.onError(); });
    return () => {
      cancelled = true;
      instanceRef.current?.destroy();
      instanceRef.current = null;
      container.replaceChildren();
    };
    // Config and selection have live setters below; only topology and theme rebuild WebGL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, currentSlug, local, theme]);

  useEffect(() => { instanceRef.current?.setSelected(selectedSlug); }, [selectedSlug, graph]);
  useEffect(() => { instanceRef.current?.setSearch(searchMatches); }, [searchMatches, graph]);
  useEffect(() => { instanceRef.current?.setConfig(config); }, [config]);

  return <div ref={containerRef} className="h-full w-full [&>canvas]:block [&>canvas]:size-full [&>canvas]:outline-none [&>canvas]:focus-visible:ring-2 [&>canvas]:focus-visible:ring-ring" role="img" aria-label={ariaLabel} data-wiki-graph-canvas />;
});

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

function rootGroups(nodes: WikiGraphNode[]): Map<string, string> {
  const bySlug = new Map(nodes.map((node) => [node.slug, node]));
  const roots = new Map<string, string>();
  for (const node of nodes) {
    let current = node;
    let topLevel = node;
    const seen = new Set<string>();
    while (current.parentSlug && bySlug.has(current.parentSlug) && !seen.has(current.slug)) {
      seen.add(current.slug);
      topLevel = current;
      current = bySlug.get(current.parentSlug)!;
    }
    roots.set(node.slug, current.slug === node.slug || current.parentSlug !== null ? current.slug : topLevel.slug);
  }
  return roots;
}

function displayGraph(graph: WikiGraph, showTags: boolean, showOrphans: boolean): DisplayGraph {
  const roots = rootGroups(graph.nodes);
  const nodes: DisplayNode[] = graph.nodes.map((node) => ({
    id: node.slug,
    title: node.title || node.slug,
    tags: node.tags,
    group: roots.get(node.slug) ?? node.slug,
    page: node,
  }));
  const edges: DisplayEdge[] = graph.edges
    .filter((edge) => edge.kind === "wikilink")
    .map((edge) => ({ source: edge.source, target: edge.target }));
  if (showTags) {
    const tags = new Set<string>();
    for (const node of graph.nodes) for (const tag of node.tags) tags.add(tag);
    for (const tag of tags) nodes.push({ id: `tag:${tag}`, title: `#${tag}`, tags: [tag], group: "", page: null });
    for (const node of graph.nodes) for (const tag of node.tags) edges.push({ source: node.slug, target: `tag:${tag}` });
  }
  if (!showOrphans) {
    const connected = new Set(edges.flatMap((edge) => [edge.source, edge.target]));
    const visible = new Set(nodes.filter((node) => connected.has(node.id)).map((node) => node.id));
    return {
      nodes: nodes.filter((node) => visible.has(node.id)),
      edges: edges.filter((edge) => visible.has(edge.source) && visible.has(edge.target)),
    };
  }
  return { nodes, edges };
}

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
  const [config, setConfig] = useState({ repelForce: 1.5, centerForce: 0.08, linkDistance: 44, opacityScale: 4.75 });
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
      if (edge.kind !== "wikilink") continue;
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
  const config = useMemo(() => ({ repelForce: 2.2, centerForce: 0.05, linkDistance: depth === 1 ? 58 : 44, opacityScale: 4.75, groups: false }), [depth]);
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
        {display.nodes.length && !failed ? <WikiGraphCanvas graph={display} currentSlug={currentSlug} local config={config} ariaLabel={t(($) => $.wiki.graph.localCanvasLabel, { count: display.nodes.length })} onSelect={onNavigate} onError={() => setRenderError(true)} /> : null}
        {loading ? <GraphMessage loading title={t(($) => $.wiki.graph.loading)} /> : null}
        {!loading && failed ? <GraphMessage title={t(($) => $.wiki.graph.error)} error onRetry={() => { setRenderError(false); onRetry(); }} retryLabel={t(($) => $.actions.retry)} /> : null}
        {!loading && !failed && !display.nodes.length ? <GraphMessage title={t(($) => $.wiki.graph.localEmpty)} /> : null}
      </div>
      <div className="mt-1.5 text-micro text-muted-foreground">{t(($) => $.wiki.graph.localStats, { hops: depth, count: display.nodes.length })}</div>
    </section>
  );
}
