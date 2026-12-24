// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactFlowProvider } from "@xyflow/react";
import { createStore } from "zustand/vanilla";
import type { StoreApi } from "zustand/vanilla";
import { viewStoreSlice, type IssueViewState } from "@multica/core/issues/stores/view-store";
import { ViewStoreProvider } from "@multica/core/issues/stores/view-store-context";
import { computeDagLine, computeDagOverview, createDagModelIndex } from "@multica/core/issues/dag";
import { renderWithI18n } from "../../test/i18n";
import { DagSceneCanvasInner, type DagSceneCanvasProps } from "./dag-scene-canvas";
import { dagLineLayoutInput, dagOverviewLayoutInput } from "./dag-scene-inputs";
import type { DagSceneGeometry } from "./dag-scene";
import { graphNode as makeNode, issueGraph as makeGraph } from "./dag-test-fixtures";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.style.width.endsWith("px") ? parseFloat(this.style.width) : 1400;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.style.height.endsWith("px") ? parseFloat(this.style.height) : 900;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(parseFloat(this.style.left) || 0, parseFloat(this.style.top) || 0, this.offsetWidth, this.offsetHeight);
  });
  vi.stubGlobal("DOMMatrixReadOnly", class {
    m22: number;
    constructor(transform: string) { this.m22 = Number(/scale\(([^)]+)\)/.exec(transform)?.[1] ?? 1); }
  });
  vi.stubGlobal("ResizeObserver", class {
    private active = new Set<Element>();
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) {
      this.active.add(target);
      queueMicrotask(() => {
        if (this.active.has(target)) this.callback(
          [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      });
    }
    unobserve(target: Element) { this.active.delete(target); }
    disconnect() { this.active.clear(); }
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BUNDLE = JSON.stringify(["issue:r1", "issue:r2"]);
const SATISFIED = JSON.stringify(["issue:r4", "issue:r2"]);
const nodeOf = (id: string) => document.querySelector(`.react-flow__node[data-id="${id}"]`)!;
const litEdgeIds = () => [...document.querySelectorAll("[data-dag-lit-edge]")].map((el) => el.getAttribute("data-dag-lit-edge"));

function overviewFixture() {
  const graph = makeGraph([
    makeNode("r1", { title: "Line one" }),
    makeNode("a1", { parentIssueId: "r1" }),
    makeNode("a2", { parentIssueId: "r1" }),
    makeNode("r2", { title: "Line two" }),
    makeNode("b1", { parentIssueId: "r2" }),
  ], [
    { id: "e-1", source: "a1", target: "b1" },
    { id: "e-2", source: "a2", target: "b1" },
  ]);
  const overview = computeDagOverview(createDagModelIndex(graph), { showCompleted: false, showSatisfiedDependencies: true })!;
  const geometry: DagSceneGeometry = {
    nodes: {
      "issue:r1": { x: 0, y: 0, width: 280, height: 140 },
      "issue:r2": { x: 500, y: 60, width: 280, height: 140 },
    },
    frames: {},
    ports: {
      "issue:r1": { input: { x: 0, y: 70 }, output: { x: 280, y: 70 } },
      "issue:r2": { input: { x: 500, y: 130 }, output: { x: 780, y: 130 } },
    },
    routes: { [BUNDLE]: [{ x: 280, y: 70 }, { x: 390, y: 70 }, { x: 390, y: 130 }, { x: 500, y: 130 }] },
    segments: [
      { id: "s0", start: { x: 280, y: 70 }, end: { x: 390, y: 70 }, edgeIds: [BUNDLE] },
      { id: "s1", start: { x: 390, y: 70 }, end: { x: 390, y: 130 }, edgeIds: [BUNDLE] },
      { id: "s2", start: { x: 390, y: 130 }, end: { x: 500, y: 130 }, edgeIds: [BUNDLE] },
    ],
    junctions: [], width: 780, height: 200, quality: "elk",
  };
  return { model: { kind: "overview" as const, overview }, plan: dagOverviewLayoutInput(overview), geometry };
}

function lineFixture() {
  const graph = makeGraph([
    makeNode("r1", { title: "Line one" }),
    makeNode("t1", { parentIssueId: "r1", stage: 1 }),
    makeNode("sub", { parentIssueId: "r1", title: "Sub line" }),
    makeNode("s1", { parentIssueId: "sub", stage: 2 }),
    makeNode("r2", { title: "Line two" }),
    makeNode("u1", { parentIssueId: "r2" }),
  ], [{ id: "e-u1", source: "u1", target: "t1" }]);
  const line = computeDagLine(createDagModelIndex(graph), "r1")!;
  const externalId = JSON.stringify(["external", "upstream", "r2"]);
  const geometry: DagSceneGeometry = {
    nodes: {
      t1: { x: 60, y: 150, width: 248, height: 116 },
      s1: { x: 380, y: 300, width: 248, height: 116 },
      [externalId]: { x: -220, y: 150, width: 184, height: 76 },
    },
    frames: {
      r1: { x: 0, y: 0, width: 760, height: 500, bands: [], stageMode: "labels" },
      sub: { x: 340, y: 220, width: 380, height: 240, bands: [], stageMode: "labels" },
    },
    ports: {
      t1: { input: { x: 60, y: 208 }, output: { x: 308, y: 208 } },
      s1: { input: { x: 380, y: 358 }, output: { x: 628, y: 358 } },
      [externalId]: { input: { x: -220, y: 188 }, output: { x: -36, y: 188 } },
    },
    routes: { "e-u1": [{ x: -36, y: 188 }, { x: 0, y: 188 }, { x: 0, y: 208 }, { x: 60, y: 208 }] },
    segments: [
      { id: "s0", start: { x: -36, y: 188 }, end: { x: 0, y: 188 }, edgeIds: ["e-u1"] },
      { id: "s1", start: { x: 0, y: 188 }, end: { x: 0, y: 208 }, edgeIds: ["e-u1"] },
      { id: "s2", start: { x: 0, y: 208 }, end: { x: 60, y: 208 }, edgeIds: ["e-u1"] },
    ],
    junctions: [], width: 760, height: 500, quality: "elk",
  };
  return { model: { kind: "line" as const, line }, plan: dagLineLayoutInput(line), geometry };
}

function busFixture() {
  const graph = makeGraph([
    makeNode("r1", { title: "Line one" }),
    ...["a", "b", "x", "y"].map((id) => makeNode(id, { parentIssueId: "r1" })),
  ], [
    { id: "a-x", source: "a", target: "x" },
    { id: "a-y", source: "a", target: "y" },
    { id: "b-y", source: "b", target: "y" },
  ]);
  const line = computeDagLine(createDagModelIndex(graph), "r1")!;
  const box = (x: number, y: number) => ({ x, y, width: 248, height: 116 });
  const port = (x: number, y: number) => ({ input: { x, y: y + 58 }, output: { x: x + 248, y: y + 58 } });
  const geometry: DagSceneGeometry = {
    nodes: { a: box(60, 40), b: box(60, 300), x: box(500, 40), y: box(500, 300) },
    frames: { r1: { x: 0, y: 0, width: 820, height: 480, bands: [], stageMode: "labels" } },
    ports: { a: port(60, 40), b: port(60, 300), x: port(500, 40), y: port(500, 300) },
    routes: {
      "a-x": [{ x: 308, y: 98 }, { x: 404, y: 98 }, { x: 500, y: 98 }],
      "a-y": [{ x: 308, y: 98 }, { x: 404, y: 98 }, { x: 404, y: 358 }, { x: 500, y: 358 }],
      "b-y": [{ x: 308, y: 358 }, { x: 404, y: 358 }, { x: 500, y: 358 }],
    },
    segments: [
      { id: "s0", start: { x: 308, y: 98 }, end: { x: 404, y: 98 }, edgeIds: ["a-x", "a-y"] },
      { id: "s1", start: { x: 404, y: 98 }, end: { x: 500, y: 98 }, edgeIds: ["a-x"] },
      { id: "s2", start: { x: 404, y: 98 }, end: { x: 404, y: 358 }, edgeIds: ["a-y"] },
      { id: "s3", start: { x: 308, y: 358 }, end: { x: 404, y: 358 }, edgeIds: ["b-y"] },
      { id: "s4", start: { x: 404, y: 358 }, end: { x: 500, y: 358 }, edgeIds: ["a-y", "b-y"] },
    ],
    junctions: [], width: 820, height: 480, quality: "elk",
  };
  return { model: { kind: "line" as const, line }, plan: dagLineLayoutInput(line), geometry };
}

function satisfiedFixture() {
  const graph = makeGraph([
    makeNode("r1", { title: "Line one" }),
    makeNode("a1", { parentIssueId: "r1", status: "done", statusCategory: "done" }),
    makeNode("a2", { parentIssueId: "r1" }),
    makeNode("r2", { title: "Line two" }),
    makeNode("b1", { parentIssueId: "r2" }),
    makeNode("r4", { title: "Line four" }),
    makeNode("c1", { parentIssueId: "r4", status: "done", statusCategory: "done" }),
  ], [
    { id: "e-a1", source: "a1", target: "b1" },
    { id: "e-a2", source: "a2", target: "b1" },
    { id: "e-c1", source: "c1", target: "b1" },
  ]);
  const overview = computeDagOverview(createDagModelIndex(graph), { showCompleted: false, showSatisfiedDependencies: false })!;
  const geometry: DagSceneGeometry = {
    nodes: {
      "issue:r1": { x: 0, y: 0, width: 280, height: 140 },
      "issue:r2": { x: 500, y: 60, width: 280, height: 140 },
      "issue:r4": { x: 0, y: 300, width: 280, height: 140 },
    },
    frames: {},
    ports: {
      "issue:r1": { input: { x: 0, y: 70 }, output: { x: 280, y: 70 } },
      "issue:r2": { input: { x: 500, y: 130 }, output: { x: 780, y: 130 } },
      "issue:r4": { input: { x: 0, y: 370 }, output: { x: 280, y: 370 } },
    },
    routes: { [BUNDLE]: [{ x: 280, y: 70 }, { x: 390, y: 70 }, { x: 390, y: 130 }, { x: 500, y: 130 }] },
    segments: [], junctions: [], width: 780, height: 440, quality: "elk",
  };
  return { model: { kind: "overview" as const, overview }, plan: dagOverviewLayoutInput(overview), geometry };
}

function harness(
  fixture: { model: DagSceneCanvasProps["model"]; plan: DagSceneCanvasProps["plan"]; geometry: DagSceneGeometry },
  seed?: (store: StoreApi<IssueViewState>) => void,
) {
  const store = createStore<IssueViewState>()(viewStoreSlice);
  seed?.(store);
  const props: DagSceneCanvasProps = {
    level: fixture.model.kind === "overview" ? { kind: "overview" } : { kind: "line", lineId: "r1" },
    ...fixture, statusColorOf: () => null, projectNames: new Map(), showSatisfied: true,
    focusRequest: null, locateRequest: null, onEnterLine: vi.fn(), onOpenIssue: vi.fn(),
    onExternalJump: vi.fn(), registerCanvasApi: vi.fn(),
  };
  renderWithI18n(
    <QueryClientProvider client={queryClient}><ViewStoreProvider store={store}><ReactFlowProvider>
      <DagSceneCanvasInner {...props} />
    </ReactFlowProvider></ViewStoreProvider></QueryClientProvider>,
  );
  return { store, props };
}

describe("DagSceneCanvas contracts", () => {
  it("renders line cards and the bundled dependency with its count", async () => {
    harness(overviewFixture());
    await screen.findByText("Line one");
    expect(screen.getByText("Line two")).toBeInTheDocument();
    const layer = document.querySelector("[data-dag-edge-layer]")!;
    const segments = [...layer.querySelectorAll("[data-dag-segments]")].flatMap((el) =>
      (el.getAttribute("data-dag-segments") ?? "").split(" ").filter(Boolean));
    expect(segments).toHaveLength(3);
    expect(layer.querySelector("text")).toHaveTextContent("2");
  });

  it("double-click enters a line; single click selects; pane clears", async () => {
    const { store, props } = harness(overviewFixture());
    const node = (await screen.findByText("Line one")).closest(".react-flow__node")!;
    fireEvent.click(node);
    expect(store.getState().dagSelectedNodeId).toBe("issue:r1");
    fireEvent.doubleClick(node);
    expect(props.onEnterLine).toHaveBeenCalledWith("r1");
    fireEvent.click(document.querySelector(".react-flow__pane")!);
    expect(store.getState().dagSelectedNodeId).toBeNull();
  });

  it("restores the remembered overview viewport", async () => {
    harness(overviewFixture(), (store) => store.setState({ dagViewports: { overview: { x: 33, y: -44, zoom: 1.25 } } }));
    await waitFor(() => {
      const transform = (document.querySelector(".react-flow__viewport") as HTMLElement).style.transform;
      expect(transform).toContain("scale(1.25)");
      expect(transform).toContain("translate(33px,-44px)");
    });
  });

  it("renders nested frames, tasks and the external card; clicking it jumps", async () => {
    const { props } = harness(lineFixture());
    await screen.findByText("T-T1");
    expect(document.querySelectorAll("[data-dag-frame]")).toHaveLength(2);
    expect(screen.getByText("Sub line")).toBeInTheDocument();
    expect(screen.getByText("T-S1")).toBeInTheDocument();
    const external = document.querySelector("[data-dag-external='r2']")!;
    expect(external).toHaveTextContent("Line two");
    fireEvent.click(external);
    expect(props.onExternalJump).toHaveBeenCalledWith(expect.objectContaining({ id: "r2", kind: "line" }), "upstream");
  });

  it("selects a frame from its header and opens tasks on double-click", async () => {
    const { store, props } = harness(lineFixture());
    await screen.findByText("T-T1");
    fireEvent.click(document.querySelector("[data-dag-frame-header='sub']")!);
    expect(store.getState().dagSelectedNodeId).toBe("sub");
    fireEvent.doubleClick(screen.getByText("T-T1").closest(".react-flow__node")!);
    expect(props.onOpenIssue).toHaveBeenCalledWith("t1");
  });

  it("clicking a bus segment selects its deduplicated original dependencies", async () => {
    const { store } = harness(busFixture());
    await waitFor(() => expect(nodeOf("y")).toBeTruthy());
    fireEvent.click(document.querySelector('[data-dag-bus-hit="s0"]')!);
    expect(store.getState().dagSelectedDependencyIds).toEqual(["a-x", "a-y"]);
    expect(store.getState().dagSelectedNodeId).toBeNull();
    fireEvent.click(document.querySelector('[data-dag-bus-hit="s4"]')!);
    expect(store.getState().dagSelectedDependencyIds).toEqual(["a-y", "b-y"]);
    fireEvent.click(document.querySelector(".react-flow__pane")!);
    expect(store.getState().dagSelectedDependencyIds).toBeNull();
  });

  it("activates bus segments with Enter and Space and exposes their dependency count", async () => {
    const { store } = harness(busFixture());
    await waitFor(() => expect(nodeOf("y")).toBeTruthy());
    const first = document.querySelector('[data-dag-bus-hit="s0"]')!;
    expect(first).toHaveAttribute("role", "button");
    expect(first).toHaveAttribute("tabindex", "0");
    expect(first).toHaveAttribute("aria-label", "2 dependencies");
    expect(first.closest("svg")).not.toHaveAttribute("aria-hidden");
    fireEvent.keyDown(first, { key: "Enter" });
    expect(store.getState().dagSelectedDependencyIds).toEqual(["a-x", "a-y"]);

    const second = document.querySelector('[data-dag-bus-hit="s4"]')!;
    fireEvent.keyDown(second, { key: " " });
    expect(store.getState().dagSelectedDependencyIds).toEqual(["a-y", "b-y"]);
  });

  it("selecting a card whose only cross-line dependencies are satisfied still overlays them", async () => {
    harness(satisfiedFixture(), (store) => store.setState({ dagSelectedNodeId: "issue:r4" }));
    await waitFor(() => expect(nodeOf("issue:r4")).toBeTruthy());
    await waitFor(() => expect(litEdgeIds()).toContain(SATISFIED));
    expect(litEdgeIds()).not.toContain(BUNDLE);
  });
});
