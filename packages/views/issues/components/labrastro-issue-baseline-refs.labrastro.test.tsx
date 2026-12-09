import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setApiInstance, WikiIssueRefSchema, type ApiClient } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { wikiIssueRefsOptions } from "@multica/core/projects/queries";
import { createQueryClient } from "@multica/core/query-client";
import { NavigationProvider } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { IssueBaselineRefsSection } from "./labrastro-issue-baseline-refs";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));

const ref = WikiIssueRefSchema.parse({
  issue_id: "task", thread_id: "thread", page_id: "page-id", page_slug: "guide",
  page_title: "Guide", section_anchor: "Release plan", section_title: "Release plan",
  quote_exact: "Release steps", anchor_kind: "text", anchor_state: "anchored",
  resolved_at: null, updated_at: "now",
});
const sharedKey = wikiIssueRefsOptions("ws", "project").queryKey;
const config = vi.fn(), refs = vi.fn();
let client: ReturnType<typeof createQueryClient>;

beforeEach(() => {
  client = createQueryClient();
  config.mockReset().mockResolvedValue({ engineering: { enabled: true } });
  refs.mockReset().mockResolvedValue({ items: [] });
  setApiInstance({ getProjectEngineeringConfig: config, getProjectWikiIssueRefs: refs } as unknown as ApiClient);
});

afterEach(() => { cleanup(); client.clear(); });

function renderRefs(projectId: string | null) {
  renderWithI18n(<QueryClientProvider client={client}>
    <WorkspaceSlugProvider slug="dev">
      <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(),
        pathname: "/", searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path }}>
        <IssueBaselineRefsSection projectId={projectId} issueId="task" />
      </NavigationProvider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
}

it.each([null, "project"])("skips references when engineering is unavailable for project %s", async (projectId) => {
  config.mockResolvedValue({ engineering: { enabled: false } });
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs(projectId);
  if (projectId) await waitFor(() => expect(config).toHaveBeenCalledWith("ws", projectId));
  else expect(config).not.toHaveBeenCalled();
  expect(refs).not.toHaveBeenCalled();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("drops an unlinked reference when the mounted sidebar's shared cache is invalidated", async () => {
  client.setQueryData(sharedKey, { items: [ref] });
  renderRefs("project");
  const link = await screen.findByRole("link", { name: /Release steps/ });
  expect(link).toHaveAttribute("href", "/dev/projects/project?tab=wiki&page=guide&section=Release+plan&thread=thread");
  expect(refs).not.toHaveBeenCalled();

  await act(() => client.invalidateQueries({ queryKey: sharedKey }));
  await waitFor(() => expect(refs.mock.calls).toEqual([["ws", "project", "task"]]));
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("fetches the new binding when opened with an already invalidated empty project snapshot", async () => {
  client.setQueryData(sharedKey, { items: [] });
  await client.invalidateQueries({ queryKey: sharedKey });
  refs.mockResolvedValue({ items: [ref] });
  renderRefs("project");

  expect(await screen.findByRole("link", { name: /Release steps/ })).toBeVisible();
  expect(refs.mock.calls).toEqual([["ws", "project", "task"]]);
});

it("renders multiple source-issue revision refs with distinct keys and clean wiki page hrefs", async () => {
  const revA = WikiIssueRefSchema.parse({
    issue_id: "task", thread_id: "", page_id: "page-a", page_slug: "overview",
    page_title: "Overview", section_anchor: "", section_title: "",
    quote_exact: "Updated architecture", anchor_kind: "section", anchor_state: "anchored",
    resolved_at: null, updated_at: "2026-11-02T00:00:00Z",
  });
  const revB = WikiIssueRefSchema.parse({
    issue_id: "task", thread_id: "", page_id: "page-b", page_slug: "rules",
    page_title: "Rules", section_anchor: "", section_title: "",
    quote_exact: "", anchor_kind: "section", anchor_state: "anchored",
    resolved_at: null, updated_at: "2026-11-01T00:00:00Z",
  });
  client.setQueryData(sharedKey, { items: [revA, revB, ref] });
  renderRefs("project");

  expect(await screen.findByRole("link", { name: /Overview/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=overview",
  );
  expect(screen.getByRole("link", { name: /Rules/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=rules",
  );
  expect(screen.getByRole("link", { name: /Release steps/ })).toHaveAttribute(
    "href",
    "/dev/projects/project?tab=wiki&page=guide&section=Release+plan&thread=thread",
  );
});
