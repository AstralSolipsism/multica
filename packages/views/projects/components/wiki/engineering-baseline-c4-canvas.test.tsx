import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient, setApiInstance } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { NavigationProvider } from "../../../navigation";
import { RichContent } from "../../../rich-content";
import { renderWithI18n } from "../../../test/i18n";
import { C4Surface, C4WikiPage } from "./engineering-baseline-c4-host";
import { C4Draft } from "./engineering-baseline-c4-draft";
import { BaselineC4Canvas } from "./engineering-baseline-c4-canvas";
import { WikiMarkdown } from "./engineering-baseline-markdown";
import { layout, overlay } from "./engineering-baseline-c4-graph";

const projectId = "6dcbfaf4-51da-4647-bd85-91fe73623161";
const page = "d90d8701-7516-4b6c-91a6-f446430403e8";
const ref = { projectId, page, revision: 2, view: "index" };
const node = { id: "shop", element: "shop", title: "Shop", navigate_to: "inside" };
const child = { id: "shop.api", element: "shop.api", title: "Orders" };
const index = { id: "index", title: "Overview", nodes: [node], edges: [] };
const inside = { id: "inside", title: "Inside", nodes: [child], edges: [] };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("validates a section with the page specification and maps the Wiki line back into the editor", async () => {
  const prefix = "```c4\nspecification { element system }\n```\n";
  const initial = "## Model\n```c4\nmodel { api = system }\n```\n";
  const markdown = initial.replace("system", "unknown");
  const input = document.createElement("textarea");
  input.value = markdown;
  let sent: string | undefined;
  vi.stubGlobal("fetch", async (_path: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body)).content_markdown;
    return Response.json({
      revision_number: 0, latest_revision_number: 0, is_stale_render: false, page_slug: "map",
      elements: [], edges: [], views: [], source_sha256: "sha",
      diagnostics: [{ page_slug: "map", line: 6, column: 15, code: "likec4.error", message: "Unknown element" }],
    });
  });
  setApiInstance(new ApiClient("https://wiki.test"));
  renderWithI18n(<C4Draft projectId={projectId} page="map" wsId="ws" markdown={markdown}
    initial={initial} pageMarkdown={prefix + initial} editor={{ current: input }} />);
  fireEvent.click(await screen.findByRole("button", { name: "map 6:15" }));
  expect(sent).toBe(prefix + markdown);
  expect(input.selectionStart).toBe(markdown.indexOf("unknown"));
});

it("renders the same pinned revision offline from repositories, drills down and refreshes one card independently", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(workspaceKeys.list(), [{ slug: "acme", id: "ws" }]);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    const url = new URL(path);
    if (url.pathname === `/api/projects/${projectId}/baseline/c4/components`) {
      requests.push(url.searchParams.get("revision") + ":" + url.searchParams.get("query"));
      return Response.json({ issue_prefix: "AC", items: [] });
    }
    requests.push(path);
    const revision = Number(url.searchParams.get("revision"));
    return Response.json({
      revision_number: revision, latest_revision_number: 3, is_stale_render: revision === 2,
      page_id: page, page_slug: "map", source_sha256: "sha",
      elements: [
        { ...node, tags: [], metadata: {}, kind: "system", summary: { md: "**Checkout** ![logo](https://repo.test/logo.png)" } },
        { ...child, tags: [], metadata: {}, kind: "container", summary: { txt: "**Literal**" } },
      ],
      edges: [], views: [index, { ...inside, nodes: [{ ...child, navigate_to: "missing" }] }], diagnostics: [],
    });
  });
  setApiInstance(new ApiClient("https://wiki.test"));
  const content = "```c4-view\n" + JSON.stringify(ref) + "\n```";
  const { container } = renderWithI18n(
    <QueryClientProvider client={qc}>
      <WorkspaceSlugProvider slug="acme">
        <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/", hash: "", searchParams: new URLSearchParams(), getShareableUrl: path => path }}>
          <C4WikiPage.Provider value={{ ...ref, wsId: "ws" }}><WikiMarkdown markdown={"```likec4\nmodel {}\n```"} /></C4WikiPage.Provider>
          <RichContent content={content} />
          <C4Surface.Provider value="chat"><RichContent content={content} /></C4Surface.Provider>
        </NavigationProvider>
      </WorkspaceSlugProvider>
    </QueryClientProvider>,
  );
  const refresh = await screen.findAllByRole("button", { name: "Show latest" });
  const cards = [...container.querySelectorAll<HTMLElement>("[data-c4]")];
  expect(cards.map(el => el.dataset.c4)).toEqual(["wiki", "issue", "chat"]);
  for (const card of cards) {
    const ui = within(card);
    const shop = await ui.findByText("Shop");
    expect(ui.getByText("↘")).toBeInTheDocument();
    fireEvent.click(shop);
    const details = ui.getByRole("complementary");
    expect(within(details).getByText("Checkout").tagName).toBe("STRONG");
    expect(details.querySelector("img")).toBeNull();
    const drill = ui.getByRole("button", { name: "Drill down ↘" });
    if (card.dataset.c4 === "issue") fireEvent.click(drill);
    else fireEvent.doubleClick(shop);
    const orders = await ui.findByText("Orders");
    fireEvent.click(orders);
    expect(ui.queryByText("↘")).toBeNull();
    expect(ui.queryByRole("button", { name: "Drill down ↘" })).toBeNull();
    fireEvent.doubleClick(orders);
    expect(ui.getByRole("combobox", { name: "View" })).toHaveValue("inside");
    expect(ui.getByRole("complementary")).toHaveTextContent("**Literal**");
    fireEvent.click(ui.getByRole("button", { name: "index ›" }));
    expect(await ui.findByText("Shop")).toBeInTheDocument();
  }
  fireEvent.click(refresh[2]!);
  await waitFor(() => expect(screen.getAllByRole("button", { name: "Show latest" })).toHaveLength(2));
  const canvas = `https://wiki.test/api/projects/${projectId}/baseline/pages/${page}/c4?revision=`;
  expect(requests).toEqual([canvas + "2", ...cards.flatMap(() => ["2:shop", "2:shop.api"]), canvas + "3"]);
  qc.clear();
});

it("keeps removed relationships and marks changed and added nodes in the computed view", async () => {
  const edge = { source: node.id, target: child.id, label: "calls" };
  const before = { ...index, nodes: [node, child], edges: [edge] };
  const added = { id: "stock", element: "stock", title: "Stock" };
  const nextEdge = { ...edge, target: added.id };
  const after = { ...index, nodes: [node, added], edges: [nextEdge] };
  const shop = { ...node, kind: "system", tags: [], metadata: {} };
  const revision = { page_slug: "map", revision_number: 1, latest_revision_number: 1, source_sha256: "", is_stale_render: false };
  const scene = overlay(after, { from: revision, to: revision, views: [{ before, after }],
    elements: [{ before: { ...shop, title: "Store" }, after: shop }], edges: [{ before: edge }, { after: nextEdge }] });
  expect(scene.nodes.get(node.id)?.mark).toBe("~");
  expect(scene.nodes.get(added.id)?.mark).toBe("+");
  expect(scene.nodes.get(child.id)?.mark).toBe("−");
  expect(scene.edges).toMatchObject([{ ...edge, mark: "−" }, { ...nextEdge, mark: "+" }]);
  const graph = await layout(scene, false);
  expect(graph.edges[0]?.data?.path.startsWith("M")).toBe(true);
  expect(graph.nodes[0]?.position).not.toEqual(graph.nodes[1]?.position);
});

it("looks up a pinned owner by path, navigates to the node and hides prior PRs after access is lost", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(workspaceKeys.list(), [{ slug: "acme", id: "ws" }]);
  const revision = { page_id: page, page_slug: "map", revision_number: 2, latest_revision_number: 3,
    is_stale_render: true, source_sha256: "sha" };
  const queries: [string | null, string | null][] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    const url = new URL(path);
    if (url.pathname.endsWith("/components")) {
      queries.push([url.searchParams.get("kind"), url.searchParams.get("query")]);
      if (url.searchParams.get("kind") === "component") return Response.json({}, { status: 403 });
      return Response.json({ issue_prefix: "AC", items: [{
        ...revision, fqn: child.id, title: child.title, kind: "component", contract: true, paths: ["api/orders"],
        current_paths: [], tests: ["orders_test.go::TestOrder"], status: "deleted", last_verified_revision_number: 2,
        clauses: [{ clause_id: "c1", clause_key: "BR-4", page_slug: "rules", section_anchor: "BR-4", title: "Dispatch" }],
        historical_prs: [{ id: "pr1", issue_id: "i1", issue_number: 7, clause_id: "c1", repo_owner: "acme",
          repo_name: "store", pr_number: 12, title: "Order processing", html_url: "https://example.test/store/pull/12" }],
      }] });
    }
    return Response.json({ ...revision, elements: [node, child].map(n => ({ ...n, tags: [], metadata: {}, kind: "system" })),
      edges: [], views: [index, inside], diagnostics: [] });
  });
  setApiInstance(new ApiClient("https://wiki.test"));
  renderWithI18n(<QueryClientProvider client={qc}>
    <WorkspaceSlugProvider slug="acme">
      <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/", hash: "", searchParams: new URLSearchParams(), getShareableUrl: path => path }}>
        <BaselineC4Canvas variant="wiki" {...ref} />
      </NavigationProvider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
  const input = await screen.findByRole("searchbox");
  input.focus();
  fireEvent.change(input, { target: { value: "api/orders/form.ts" } });
  fireEvent.submit(screen.getByRole("search"));
  expect(await screen.findByText("Deleted")).toBeInTheDocument();
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "" } });
  expect(input).toHaveFocus();
  expect(screen.queryByText("Deleted")).toBeNull();
  fireEvent.change(input, { target: { value: "api/orders/form.ts" } });
  fireEvent.submit(screen.getByRole("search"));
  await screen.findByText("Deleted");
  expect(screen.getByText("orders_test.go::TestOrder")).toBeInTheDocument();
  expect(screen.getByText("BR-4 · Dispatch")).toHaveAttribute("href", expect.stringContaining("page=rules&section=BR-4"));
  expect(screen.getByText("AC-7")).toHaveAttribute("href", expect.stringContaining("/issues/AC-7"));
  fireEvent.click(screen.getByRole("button", { name: "Show in view" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("unavailable");
  expect(queries).toEqual([[null, "api/orders/form.ts"], [null, "api/orders/form.ts"], ["component", "shop.api"]]);
  expect(screen.queryByText("AC-7")).toBeNull();
  qc.clear();
});
