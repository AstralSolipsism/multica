import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { setApiInstance, WikiThreadSchema, type ApiClient } from "@multica/core/api";
import type { Workspace } from "@multica/core/types";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { workspaceListOptions } from "@multica/core/workspace/queries";
import { renderWithI18n } from "../../../test/i18n";
import { WikiIssueDialog, type WikiIssueMode } from "./engineering-baseline-issue-actions";

const { searchIssuesLite } = vi.hoisted(() => ({ searchIssuesLite: vi.fn() }));
vi.mock("@multica/core/search-index", () => ({
  searchIssuesLite,
  resolveSearchIssue: async (issue: unknown) => issue,
  isLocalSearchReady: () => true,
}));

const bound = WikiThreadSchema.parse({
  id: "thread", page_id: "page", issue_id: "issue",
  anchor: { kind: "text", section_anchor: "Chapter §", section_title: "Chapter", exact: "The source text", revision_number: 3 },
  location: { state: "anchored", section_anchor: "Chapter §" }, comments: [], created_at: "now", updated_at: "now",
});
const own = { id: "issue", identifier: "DEV-12", title: "Issue in this project", project_id: "project", status: "todo" };
const workspace: Workspace = {
  slug: "dev", id: "ws", name: "Dev", context: null, description: null,
  settings: {}, repos: [], issue_prefix: "DEV", avatar_url: null, created_at: "", updated_at: "",
};
const createIssue = vi.fn(), createThread = vi.fn(), bindThread = vi.fn(), setMilestones = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  createIssue.mockResolvedValue(own);
  createThread.mockResolvedValue({ thread: bound, woke: [] });
  bindThread.mockResolvedValue({ thread: bound, deleted: false });
  setMilestones.mockResolvedValue({ issueIds: [own.id], milestone: 3, updated: 1 });
  setApiInstance({
    createIssue,
    createProjectWikiThread: createThread,
    bindProjectWikiThreadIssue: bindThread,
    setProjectIssueMilestones: setMilestones,
    getProjectEngineeringConfig: async () => ({ engineering: { enabled: true, currentStage: 3 }, issueMilestones: {} }),
    listWorkspaces: async () => [workspace],
    listIssueStatuses: async () => [],
  } as unknown as ApiClient);
});

function renderDialog(mode: WikiIssueMode, threadId?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(workspaceListOptions().queryKey, [workspace]);
  const onBound = vi.fn();
  renderWithI18n(<QueryClientProvider client={client}><WorkspaceSlugProvider slug="dev">
    <WikiIssueDialog mode={mode} target={{ anchor: bound.anchor, threadId }}
      workspaceId="ws" projectId="project" pageId="page" pageSlug="guide" pageTitle="Guide"
      quote={bound.anchor.exact} onClose={vi.fn()} onBound={onBound} />
  </WorkspaceSlugProvider></QueryClientProvider>);
  return onBound;
}

it("creates an unstaged issue, binds it to the current project milestone, and retries only the wiki binding", async () => {
  createThread.mockRejectedValueOnce(new Error("offline"));
  const onBound = renderDialog("create");
  const submit = screen.getByRole("button", { name: "Create issue from this passage" });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.change(screen.getByRole("textbox", { name: "Issue title" }), { target: { value: "Verify the passage" } });
  fireEvent.click(submit);
  expect(await screen.findByRole("alert")).toHaveTextContent("Issue created");
  expect(createIssue).toHaveBeenCalledWith({
    title: "Verify the passage", project_id: "project",
  });
  expect(setMilestones).toHaveBeenCalledExactlyOnceWith("ws", "project", { issueIds: [own.id], milestone: 3 });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(onBound).toHaveBeenCalledWith(bound));
  expect(createIssue).toHaveBeenCalledTimes(1);
  expect(setMilestones).toHaveBeenCalledTimes(1);
  expect(createThread).toHaveBeenLastCalledWith("ws", "project", "page", bound.anchor, "", own.id);
});

it("filters the native picker to this project and binds the existing thread without touching its milestone", async () => {
  searchIssuesLite.mockResolvedValue({ issues: [
    { ...own, id: "foreign", title: "Issue in another project", project_id: "other" },
    own,
  ] });
  const onBound = renderDialog("link", "thread");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "Issue" } });
  const matchingIssue = await screen.findByText(own.title);
  expect(screen.queryByText("Issue in another project")).not.toBeInTheDocument();
  fireEvent.click(matchingIssue);
  await waitFor(() => expect(onBound).toHaveBeenCalledWith(bound));
  expect(bindThread).toHaveBeenCalledWith("ws", "project", "thread", own.id);
  expect(setMilestones).not.toHaveBeenCalled();
});
