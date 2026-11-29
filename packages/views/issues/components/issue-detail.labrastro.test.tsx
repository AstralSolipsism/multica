import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { useIssueSidebarSectionsStore } from "@multica/core/issues/stores/issue-sidebar-sections-store";
import {
  archiveSectionProps,
  hasHighlightedCommentBackground,
  mockApiObj,
  mockIssue,
  mockTimeline,
  renderedHtmlActions,
  renderIssueDetail,
  scrollIntoViewSpy,
  scrollToIndexSpy,
  setCommentDraft,
} from "./issue-detail.test-harness";
import type { CommentInputRef } from "./comment-input";
import { useLabrastroHtmlCommentActions } from "./labrastro-html-comment-actions";

beforeEach(() => {
  vi.clearAllMocks();
  archiveSectionProps.current = null;
  renderedHtmlActions.current = null;
  mockApiObj.getIssue.mockResolvedValue(mockIssue);
  mockApiObj.listTimeline.mockResolvedValue(mockTimeline);
  mockApiObj.listAttachments.mockResolvedValue([]);
  mockApiObj.listComments.mockResolvedValue([]);
  mockApiObj.listIssueReactions.mockResolvedValue([]);
  mockApiObj.listIssueSubscribers.mockResolvedValue([]);
  mockApiObj.listChildIssues.mockResolvedValue({ issues: [] });
  mockApiObj.getChildIssueProgress.mockResolvedValue({ progress: [] });
  mockApiObj.getAgentTaskSnapshot.mockResolvedValue([]);
  mockApiObj.getWorkspaceWorkingAgents.mockResolvedValue([]);
  mockApiObj.listProperties.mockResolvedValue({ properties: [], total: 0 });
  mockApiObj.listIssues.mockResolvedValue({ issues: [], total: 0 });
  mockApiObj.listTasksByIssue.mockResolvedValue([]);
  mockApiObj.listTaskMessages.mockResolvedValue([]);
  mockApiObj.listMembers.mockResolvedValue([
    { user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" },
  ]);
  mockApiObj.listAgents.mockResolvedValue([]);
  useIssueSidebarSectionsStore.getState().reset();
});

describe("IssueDetail Labrastro integrations", () => {
  it("observes the issue list without fetching it", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    renderIssueDetail("issue-1", { queryClient });
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(mockApiObj.getIssue).toHaveBeenCalledTimes(1));
    expect(mockApiObj.listIssues).not.toHaveBeenCalled();
  });

  it("submits decision-card answers as top-level comments and reports failures", async () => {
    const created = { ...mockTimeline[0]!, id: "html-answer", content: "answer" };
    mockApiObj.createComment.mockResolvedValue(created);
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(renderedHtmlActions.current?.submitComment).toBeDefined());
    let ok: boolean | undefined;
    await act(async () => { ok = await renderedHtmlActions.current!.submitComment!("answer", "card"); });
    expect(ok).toBe(true);
    expect(mockApiObj.createComment).toHaveBeenCalledWith(mockIssue.id, "answer", undefined, undefined, undefined, undefined, undefined);
    await waitFor(() => expect(scrollToIndexSpy).toHaveBeenCalled());
    scrollToIndexSpy.mockClear();
    mockApiObj.createComment.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { ok = await renderedHtmlActions.current!.submitComment!("retry", "card"); });
    expect(ok).toBe(false);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });

  it("writes decision-card answers to this issue's draft and scrolls to its composer", async () => {
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    await waitFor(() => expect(renderedHtmlActions.current?.fillComment).toBeDefined());
    act(() => renderedHtmlActions.current!.fillComment!("answer"));
    expect(setCommentDraft).toHaveBeenCalledWith(`new:${mockIssue.id}`, "answer");
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "end" });
  });

  it("consumes a cold Peek draft request after the detail and composer mount", async () => {
    const coldRead = Promise.withResolvers<typeof mockIssue>();
    mockApiObj.getIssue.mockReturnValueOnce(coldRead.promise);
    const onHandled = vi.fn();
    renderIssueDetail("issue-1", {
      commentDraftRequest: { content: "cold answer", token: 1 },
      onCommentDraftRequestHandled: onHandled,
    });
    expect(onHandled).not.toHaveBeenCalled();
    act(() => coldRead.resolve(mockIssue));
    const editor = await screen.findByPlaceholderText("Leave a comment...");
    await waitFor(() => expect(onHandled).toHaveBeenCalled());
    expect(editor).toHaveValue("cold answer");
    await waitFor(() => expect(editor).toHaveFocus());
  });

  it("consumes each comment draft request token only once", () => {
    const adoptContent = vi.fn();
    const input = { adoptContent, focus: vi.fn() } as unknown as CommentInputRef;
    const scrollIntoView = vi.fn();
    const composer = document.createElement("div");
    composer.scrollIntoView = scrollIntoView;
    const onHandled = vi.fn();
    const initialProps = {
      issueId: "issue-1",
      submitComment: vi.fn(async () => false as const),
      scrollToTimelineBottom: vi.fn(),
      commentInputRef: { current: input },
      composerRef: { current: composer },
      commentDraftRequest: { content: "first", token: 1 },
      loading: false,
      landingChromeHeld: false,
      onCommentDraftRequestHandled: onHandled,
    };
    const { rerender } = renderHook(
      (props: typeof initialProps) => useLabrastroHtmlCommentActions(props),
      { initialProps },
    );
    expect(adoptContent).toHaveBeenCalledWith("first");
    expect(onHandled).toHaveBeenCalledTimes(1);

    rerender({ ...initialProps, commentDraftRequest: { content: "ignored", token: 1 } });
    expect(adoptContent).toHaveBeenCalledTimes(1);
    expect(onHandled).toHaveBeenCalledTimes(1);

    rerender({ ...initialProps, commentDraftRequest: { content: "second", token: 2 } });
    expect(adoptContent).toHaveBeenCalledWith("second");
    expect(onHandled).toHaveBeenCalledTimes(2);
  });

  it("explicitly adopts a filled decision-card answer in an already edited composer", async () => {
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    fireEvent.click(screen.getByTestId("comment-composer-shell"));
    const editor = await screen.findByPlaceholderText("Leave a comment...");
    fireEvent.change(editor, { target: { value: "existing draft" } });
    act(() => renderedHtmlActions.current!.fillComment!("panel answer"));
    expect(editor).toHaveValue("panel answer");
  });

  it("passes the timeline jump helper and creation times to the YSK archive", async () => {
    const reply = {
      ...mockTimeline[1]!, id: "archive-reply", parent_id: "comment-1",
      content: "Reply the archive points at", created_at: "2026-01-18T00:00:00Z",
      updated_at: "2026-01-18T05:00:00Z",
    };
    mockApiObj.listTimeline.mockResolvedValue([mockTimeline[0]!, reply]);
    renderIssueDetail();
    await screen.findByText("Started working on this");
    const props = archiveSectionProps.current as {
      issueId: string;
      identifier: string;
      onJumpToComment: (commentId: string) => void;
      commentTime: (commentId: string) => string | undefined;
    };
    expect(props.issueId).toBe("issue-1");
    expect(props.identifier).toBe("TES-1");
    expect(props.commentTime("archive-reply")).toBe("2026-01-18T00:00:00Z");
    expect(props.commentTime("not-in-timeline")).toBeUndefined();
    scrollToIndexSpy.mockClear();
    act(() => props.onJumpToComment("archive-reply"));
    await waitFor(() => expect(scrollToIndexSpy).toHaveBeenCalledWith({ index: 0, align: "start", offset: -16 }));
    await waitFor(() => expect(
      hasHighlightedCommentBackground(document.getElementById("comment-archive-reply")),
    ).toBe(true));
  });
});
