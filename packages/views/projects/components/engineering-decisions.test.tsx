import { fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Issue, TimelineEntry } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { EngineeringDecisions } from "./engineering-decisions";

const mutateAsync = vi.fn().mockResolvedValue({ agent_started: true });
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/issues/mutations", () => ({ useAnswerCommentQuestion: () => ({ mutateAsync }) }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Agent" }) }));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("../../editor", () => ({ ReadonlyContent: ({ content }: { content: string }) => <p>{content}</p> }));

const issue = {
  id: "issue-1",
  identifier: "OL-1",
  title: "Choose the delivery contract",
  status: "blocked",
  assignee_type: "squad",
  assignee_id: "squad-1",
} as Issue;
const comment = {
  id: "comment-1",
  type: "comment",
  actor_type: "agent",
  actor_id: "member-1",
  question: {
    questions: [{
      id: "scope", title: "Scope?", type: "single", allow_other: false,
      options: [{ id: "all", label: "All orders" }, { id: "current", label: "Current filter" }],
    }],
  },
  parent_id: null,
  resolved_at: null,
  deleted_at: null,
  created_at: "2026-11-01T00:00:00Z",
  attachments: [],
} as TimelineEntry;
const navigation = {
  push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/acme/projects/p/engineering",
  searchParams: new URLSearchParams(), hash: "", openInNewTab: vi.fn(), getShareableUrl: (path: string) => path,
} as unknown as NavigationAdapter;

function renderDecisions(reviewStage: number | null = null, includeSecond = false) {
  const otherIssue = { ...issue, id: "issue-2", identifier: "OL-2", title: "Review the history fallback" };
  const otherComment = { ...comment, question: undefined, id: "comment-2", content: "Second decision context" };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWithI18n(
    <QueryClientProvider client={qc}>
      <NavigationProvider value={navigation}>
        <EngineeringDecisions
          workspaceSlug="acme"
          issues={includeSecond ? [issue, otherIssue] : [issue]}
          timelines={{ [issue.id]: { comment, loading: false, error: false }, ...(includeSecond ? { [otherIssue.id]: { comment: otherComment, loading: false, error: false } } : {}) }}
          reviewStage={reviewStage}
          onReview={vi.fn()}
        />
      </NavigationProvider>
    </QueryClientProvider>,
  );
}

describe("EngineeringDecisions", () => {
  it("submits the selected native question through its answer mutation", () => {
    renderDecisions();
    fireEvent.click(screen.getByRole("radio", { name: /All orders/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(mutateAsync).toHaveBeenCalledWith({
      commentId: comment.id, answers: [{ question_id: "scope", option_ids: ["all"] }],
    });
  });

  it("switches between issue details and a coexisting stage review", async () => {
    renderDecisions(2, true);
    await screen.findByRole("radio", { name: /All orders/ });

    fireEvent.click(document.querySelector("[data-review-todo]")!);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review M2 and unlock the next milestone" })).toBeInTheDocument();

    fireEvent.click(document.querySelector('[data-decision-issue="OL-2"]')!);
    expect(screen.getByText("Second decision context")).toBeInTheDocument();
  });
});
