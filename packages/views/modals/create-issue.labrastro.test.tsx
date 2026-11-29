import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useLabrastroCreateIssueBlockers } from "./labrastro-create-issue-blockers";

const draft = vi.hoisted(() => ({ blockedBy: [] as string[] }));
const setManual = vi.hoisted(() => vi.fn());
const copy = vi.hoisted(() => ({
  waiting: {
    remove: ({ identifier }: { identifier: string }) => `Remove ${identifier}`,
    picker_hint: "Select an issue",
  },
  relations: { wait_title: "Waiting on" },
}));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-test" }));
vi.mock("@multica/core/issues/stores/draft-store", () => ({
  useIssueDraftStore: (selector: (state: unknown) => unknown) => selector({
    draft: { manual: { blocked_by: draft.blockedBy } },
    setManual,
  }),
}));
vi.mock("@multica/core/issues/queries", () => ({
  issueDetailOptions: (_workspaceId: string, id: string) => ({
    queryKey: ["issue", id],
    queryFn: () => Promise.resolve({ identifier: `TES-${id.at(-1)?.toUpperCase()}` }),
  }),
}));
vi.mock("../i18n", () => ({
  useT: () => ({
    t: (
      select: (messages: typeof copy) => string | ((params: { identifier: string }) => string),
      params?: { identifier: string },
    ) => {
      const message = select(copy);
      return typeof message === "function" ? message(params!) : message;
    },
  }),
}));
vi.mock("@multica/ui/components/ui/dropdown-menu", () => ({
  DropdownMenuItem: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));
vi.mock("./issue-picker-modal", () => ({
  IssuePickerModal: ({
    open,
    excludeIds,
    onSelect,
  }: {
    open: boolean;
    excludeIds: string[];
    onSelect: (issue: { id: string }) => void;
  }) => (
    <div data-testid="issue-picker" data-open={open} data-exclude={excludeIds.join(",")}>
      <button type="button" onClick={() => onSelect({ id: "blocker-b" })}>Pick blocker B</button>
    </div>
  ),
}));

function Blockers({
  anchorCommentId = null,
  parentIssueId = "parent",
}: {
  anchorCommentId?: string | null;
  parentIssueId?: string;
}) {
  const blockers = useLabrastroCreateIssueBlockers({
    anchorCommentId,
    parentIssueId,
    childIssueIds: ["child"],
  });
  return (
    <>
      {blockers.menuItem}
      {blockers.chips}
      {blockers.picker}
      <button type="button" onClick={blockers.reset}>Reset blockers</button>
    </>
  );
}

function renderBlockers(props: Parameters<typeof Blockers>[0] = {}) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <Blockers {...props} />
    </QueryClientProvider>,
  );
}

describe("useLabrastroCreateIssueBlockers", () => {
  beforeEach(() => {
    draft.blockedBy = [];
    setManual.mockReset();
  });

  it("shows drafted blockers and updates them through the menu, picker, and chips", async () => {
    const user = userEvent.setup();
    draft.blockedBy = ["blocker-z", "blocker-a"];
    renderBlockers();

    expect(await screen.findByText("TES-Z")).toBeInTheDocument();
    expect(screen.getByText("TES-A")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Waiting on" }));
    expect(screen.getByTestId("issue-picker")).toHaveAttribute("data-open", "true");
    expect(screen.getByTestId("issue-picker")).toHaveAttribute(
      "data-exclude",
      "blocker-z,blocker-a,child,parent",
    );

    await user.click(screen.getByRole("button", { name: "Pick blocker B" }));
    expect(setManual).toHaveBeenLastCalledWith({
      blocked_by: ["blocker-z", "blocker-a", "blocker-b"],
    });
    await user.click(screen.getByRole("button", { name: "Pick blocker B" }));
    expect(await screen.findAllByText("TES-B")).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Remove TES-Z" }));
    expect(setManual).toHaveBeenLastCalledWith({ blocked_by: ["blocker-a", "blocker-b"] });
    expect(screen.queryByText("TES-Z")).not.toBeInTheDocument();
  });

  it("resets drafted blockers and hides the menu for comment-anchored creation", async () => {
    const user = userEvent.setup();
    draft.blockedBy = ["blocker-a"];
    renderBlockers({ anchorCommentId: "comment", parentIssueId: undefined });

    expect(screen.queryByRole("button", { name: "Waiting on" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset blockers" }));
    expect(setManual).toHaveBeenCalledWith({ blocked_by: [] });
    expect(screen.queryByRole("button", { name: "Remove blocker-a" })).not.toBeInTheDocument();
  });
});
