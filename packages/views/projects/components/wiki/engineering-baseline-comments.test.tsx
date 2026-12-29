import { useState, useImperativeHandle, type Ref } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, type WikiThread } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { WikiCommentsPanel, type WikiDiscussion } from "./engineering-baseline-comments";
import type { OpenWikiIssue } from "./engineering-baseline-issue-actions";
import { NavigationProvider, type NavigationAdapter } from "../../../navigation";
import { renderWithI18n } from "../../../test/i18n";

vi.mock("@multica/core/auth", () => ({ useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: "me" } }) }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: (_type: string, id: string) => id, getActorInitials: () => "ME" }) }));
vi.mock("../../../editor", () => ({
  ContentEditor: ({ ref, defaultValue, onUpdate }: { ref: Ref<unknown>; defaultValue: string; onUpdate: (s: string) => void }) => {
    const [body, setBody] = useState(defaultValue), [locked, setLocked] = useState(false);
    useImperativeHandle(ref, () => ({ getMarkdown: () => body, clearContent: () => setBody(""), setInputLocked: setLocked }));
    return <textarea aria-label="Draft" value={body} disabled={locked} onChange={(e) => { setBody(e.target.value); onUpdate(e.target.value); }} />;
  },
  ReadonlyContent: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("../../../common/actor-avatar", () => ({
  ActorAvatar: ({ actorType, actorId }: { actorType: string; actorId: string }) => (
    <span data-testid="actor-avatar">{`${actorType}:${actorId}`}</span>
  ),
}));
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return {
    ...actual,
    useWorkspacePaths: () => ({
      projectDetail: (id: string) => `/dev/projects/${id}`,
      issueDetail: (ref: string) => `/dev/issues/${ref}`,
    }),
  };
});
vi.mock("../../../issues/shared/components/issue-mention-card", () => ({
  IssueMentionCard: ({ issueId, fallbackLabel }: { issueId: string; fallbackLabel?: string }) => (
    <a data-testid="issue-mention-card" href={`/dev/issues/${fallbackLabel ?? issueId}`}>{fallbackLabel ?? issueId}</a>
  ),
}));

const anchor = { kind: "text" as const, sectionAnchor: "A", sectionTitle: "A", exact: "needle", prefix: "", suffix: "", revisionNumber: 4, start: undefined };
const thread: WikiThread = { id: "thread", pageId: "page", anchor, location: { state: "section_only", sectionAnchor: "A", start: undefined }, issueId: null, identifier: "", resolvedAt: null, resolvedByType: null, resolvedById: null, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", section: null, comments: [{ id: "comment", authorType: "member", authorId: "me", bodyMarkdown: "Original body", authorTaskId: null, createdAt: "2026-11-01T00:00:00Z", editedAt: null }] };
const create = vi.fn(), reply = vi.fn(), edit = vi.fn(), remove = vi.fn(), resolve = vi.fn();
let admin = false;
beforeEach(() => {
  vi.resetAllMocks(); admin = false;
  for (const fn of [create, reply]) fn.mockResolvedValue({ thread, woke: [] });
  for (const fn of [edit, remove, resolve]) fn.mockResolvedValue({ ok: true });
  setApiInstance({ createProjectWikiThread: create, replyProjectWikiThread: reply, editProjectWikiComment: edit, deleteProjectWikiComment: remove, resolveProjectWikiThread: resolve, listMembers: async () => [{ user_id: "me", role: admin ? "owner" : "member" }] } as unknown as ApiClient);
});
const navigation = {
  push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/dev/projects/project",
  searchParams: new URLSearchParams(), hash: "", openInNewTab: vi.fn(), getShareableUrl: (path: string) => path,
} as unknown as NavigationAdapter;
function renderPanel(
  initial: WikiDiscussion,
  threads = [thread],
  extra: { onIssue?: OpenWikiIssue; onUnlink?: (id: string) => void } = {},
) {
  function Harness() {
    const [discussion, onDiscussion] = useState(initial);
    return <WikiCommentsPanel workspaceId="ws" projectId="project" pageId="page" pageSlug="page" threads={threads} discussion={discussion} onDiscussion={onDiscussion} onIssue={extra.onIssue} onUnlink={extra.onUnlink} loading={false} loadError={false} />;
  }
  return renderWithI18n(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <NavigationProvider value={navigation}><Harness /></NavigationProvider>
    </QueryClientProvider>,
    { locale: "en" },
  );
}
it("keeps a failed draft and retries the original selector", async () => {
  create.mockRejectedValueOnce(new Error("offline"));
  renderPanel({ mode: "compose", anchor });
  fireEvent.change(screen.getByLabelText("Draft"), { target: { value: "Retry me" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.getByLabelText("Draft")).toHaveValue("Retry me");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expect(create).toHaveBeenLastCalledWith("ws", "project", "page", anchor, "Retry me");
  expect(await screen.findByText("Original body")).toBeVisible();
});
it("edits only the author's comment and deletes an empty thread back to the list", async () => {
  renderPanel({ mode: "thread", id: "thread" });
  expect(screen.getByText(/Original text has changed/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getAllByLabelText("Draft")[0]!, { target: { value: "Edited body" } });
  fireEvent.click(screen.getAllByRole("button", { name: "Send" })[0]!);
  await waitFor(() => expect(edit).toHaveBeenCalledWith("ws", "project", "comment", "Edited body"));
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Delete this comment?" }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith("ws", "project", "comment"));
  expect(await screen.findByRole("button", { name: "Open (1)" })).toBeVisible();
});
it("allows members to resolve and admins to delete but not edit another author", async () => {
  admin = true;
  renderPanel({ mode: "thread", id: "thread" }, [{ ...thread, comments: [{ ...thread.comments[0]!, authorType: "agent", authorId: "agent" }] }]);
  expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Delete" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Resolve" }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith("ws", "project", "thread", true));
});
it("reopens a resolved thread without a reply composer", async () => {
  renderPanel({ mode: "thread", id: "thread" }, [{ ...thread, resolvedAt: "2026-11-02T00:00:00Z", resolvedByType: "agent", resolvedById: "agent" }]);
  expect(screen.queryByLabelText("Draft")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith("ws", "project", "thread", false));
});

it("cleans Markdown and mention syntax in section-comment previews", () => {
  const { container } = renderPanel({ mode: "list" }, [{
    ...thread,
    anchor: { ...anchor, kind: "section", exact: "" },
    comments: [{ ...thread.comments[0]!, bodyMarkdown: "> __重点__ 和 _强调_，请 [@Owner](mention://member/me) 看 [[page|说明]]" }],
  }]);
  expect(screen.getByText("重点 和 强调，请 @Owner 看 说明")).toBeVisible();
  expect(container.textContent).not.toMatch(/mention:\/\/|__|\[\[/);
});

it("deduplicates bound thread issue actions into one row, shows labeled actions when unbound, and nests list chips inside the card", () => {
  const onIssue = vi.fn();
  const onUnlink = vi.fn();
  const boundThread: WikiThread = { ...thread, issueId: "issue-1", identifier: "OL-1569" };
  const bound = renderPanel({ mode: "thread", id: "thread" }, [boundThread], { onIssue, onUnlink });
  expect(screen.getByTestId("issue-mention-card")).toHaveTextContent("OL-1569");
  expect(screen.getByRole("link", { name: "Locate in Star Map" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Change linked issue" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Unlink issue" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Create issue from this passage" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Change linked issue" }));
  expect(onIssue).toHaveBeenCalledWith("link", { anchor: boundThread.anchor, threadId: boundThread.id });
  fireEvent.click(screen.getByRole("button", { name: "Unlink issue" }));
  expect(onUnlink).toHaveBeenCalledWith(boundThread.id);
  bound.unmount();

  const unbound = renderPanel({ mode: "thread", id: "thread" }, [thread], { onIssue });
  expect(screen.getByRole("button", { name: "Link existing issue" })).toHaveTextContent("Link existing issue");
  expect(screen.getByRole("button", { name: "Create issue from this passage" })).toHaveTextContent("Create issue from this passage");
  unbound.unmount();

  const listed = renderPanel({ mode: "list" }, [boundThread]);
  const card = listed.container.querySelector('[data-wiki-thread-card="thread"]');
  expect(card?.querySelector('[data-testid="issue-mention-card"]')).not.toBeNull();
});
