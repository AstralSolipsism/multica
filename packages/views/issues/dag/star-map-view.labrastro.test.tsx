import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import ELK from "elkjs/lib/elk.bundled.js";
import { setApiInstance, WikiIssueRefSchema, type ApiClient } from "@multica/core/api";
import { viewStoreSlice, type IssueViewState } from "@multica/core/issues/stores/view-store";
import { ViewStoreProvider } from "@multica/core/issues/stores/view-store-context";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { createQueryClient } from "@multica/core/query-client";
import { NavigationProvider } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { graphNode, issueGraph } from "./dag-test-fixtures";
import { layoutDagScene } from "./dag-scene-layout";
import type { DagSceneRunner } from "./dag-scene-runner";
import type { StarMapCanvasProps } from "./star-map-canvas";
import { StarMapDagView } from "./star-map-view";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
const canvas = vi.hoisted(() => vi.fn<(props: StarMapCanvasProps) => void>());
vi.mock("./star-map-canvas", () => ({
  StarMapCanvas: (props: StarMapCanvasProps) => {
    canvas(props);
    return <>
      <button onClick={() => props.onSelectIssue?.("b")}>Select B</button>
      <button onClick={() => props.onSelectIssue?.(null)}>Clear selection</button>
    </>;
  },
}));
vi.mock("./dag-scene-canvas", () => ({ default: () => <div>Linear canvas</div> }));

const project = "project";
const client = createQueryClient();
const graph = issueGraph([graphNode("a"), graphNode("b")]);
const refs = ["a", "b"].map((id) => WikiIssueRefSchema.parse({
  issue_id: id, thread_id: `thread-${id}`, page_id: "page-id", page_slug: "guide",
  page_title: "Guide", section_anchor: `Section ${id}`, section_title: `Section ${id}`,
  quote_exact: `Excerpt ${id}`, anchor_kind: "text", anchor_state: "anchored",
  resolved_at: null, updated_at: "now",
}));

function sceneRunner(): DagSceneRunner {
  const elk = new ELK();
  return {
    prepare() {}, cancel() {}, dispose() {},
    execute(input, done) {
      void layoutDagScene(input, elk).then((result) => done({ requestId: 0, result }));
    },
  };
}

function renderStarMap(enabled: boolean) {
  const getRefs = vi.fn().mockResolvedValue({ items: refs });
  const config = vi.fn().mockResolvedValue({ engineering: { enabled } });
  setApiInstance({
    getIssueGraph: async () => graph,
    listIssueStatuses: async () => [],
    getProjectEngineeringConfig: config,
    getProjectWikiIssueRefs: getRefs,
  } as unknown as ApiClient);
  const store = createStore<IssueViewState>()(viewStoreSlice);
  renderWithI18n(<QueryClientProvider client={client}>
    <WorkspaceSlugProvider slug="dev">
      <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(),
        pathname: "/", searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path }}>
        <ViewStoreProvider store={store}>
          <StarMapDagView spec={{ scope: { kind: "project", project_id: project }, filters: {}, sort: { field: "position", direction: "asc" } }}
            hasActiveFilters={false} onOpenLegacy={vi.fn()} sceneRunnerFactory={sceneRunner} />
        </ViewStoreProvider>
      </NavigationProvider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
  return { store, getRefs, config };
}

const lastCanvas = () => canvas.mock.lastCall![0];

afterEach(() => { cleanup(); client.clear(); canvas.mockClear(); });

it("selects graph nodes without requesting references when engineering is disabled", async () => {
  const { getRefs, config } = renderStarMap(false);
  fireEvent.click(await screen.findByRole("button", { name: "Select B" }));
  await waitFor(() => expect(config).toHaveBeenCalledWith("ws", project));
  expect(getRefs).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: "Baseline references" })).not.toBeInTheDocument();
});

it("locates a routed task and follows the orbital selection after returning from linear view", async () => {
  const { store, getRefs } = renderStarMap(true);
  const camera = { x: 0, y: 0, zoom: 1 };
  await screen.findByRole("button", { name: "Select B" });
  act(() => store.getState().setDagSelectedNodeId("a"));
  await waitFor(() => expect(lastCanvas().locateRequest).toMatchObject({ id: "a" }));
  act(() => {
    lastCanvas().onSelectIssue?.("a");
    lastCanvas().onRequestScene("a", "chain");
  });
  await waitFor(() => expect(lastCanvas().target).toBeTruthy());
  act(() => lastCanvas().onMorphComplete(camera));
  expect(await screen.findByText("Linear canvas")).toBeVisible();
  expect(await screen.findByRole("link", { name: /Excerpt a/ })).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "All systems" }));
  await waitFor(() => expect(lastCanvas().phase).toBe("exiting"));
  act(() => lastCanvas().onMorphComplete(camera));
  fireEvent.click(screen.getByRole("button", { name: "Select B" }));
  expect(screen.getByRole("link", { name: /Excerpt b/ })).toHaveAttribute(
    "href", "/dev/projects/project?tab=wiki&page=guide&section=Section+b&thread=thread-b",
  );
  expect(screen.queryByRole("link", { name: /Excerpt a/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  expect(screen.queryByRole("region", { name: "Baseline references" })).not.toBeInTheDocument();
  expect(getRefs.mock.calls).toEqual([["ws", project, undefined]]);
});
