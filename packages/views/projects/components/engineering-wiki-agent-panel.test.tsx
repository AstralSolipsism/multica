import { expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { renderWithI18n } from "../../test/i18n";
import { WikiAgentPanel } from "./engineering-wiki-agent-panel";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("../../modals/issue-picker-modal", () => ({
  IssuePickerModal: ({ open, onSelect }: { open: boolean; onSelect: (item: object) => void }) =>
    open ? <button onClick={() => onSelect({ id: "issue", identifier: "EX-4" })}>EX-4</button> : null,
}));

it("pins the selected section and posts only the confirmed conclusion with its original sources", async () => {
  const askWikiAgent = vi.fn(async () => ({ task_id: "task" }));
  const createComment = vi.fn(async () => ({ id: "comment" }));
  const getWikiAgent = vi.fn(async () => ({
    wiki_agent_id: "agent", binding_epoch: 1, fact_sync_scope: [], turns: [{
      id: "turn", question: "Private question", answer: "Full answer", status: "completed",
      created_at: new Date().toISOString(), sources: ["rules#BR-4@v2", "shop.ledger"],
    }],
  }));
  setApiInstance({
    getWikiAgent, askWikiAgent, createComment, wikiAgentProposals: async () => [],
    listAgents: async () => [], listRuntimes: async () => [],
  } as unknown as ApiClient);
  const request = { page_slug: "rules", section: "BR-4", to_revision: 3 };
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiAgentPanel projectId="shop" request={request} initialQuestion="What changed?" />
  </QueryClientProvider>);
  expect(getWikiAgent).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Ask Wiki Agent" }));
  fireEvent.click(await screen.findByRole("button", { name: "Send" }));
  await waitFor(() => expect(askWikiAgent).toHaveBeenCalledWith("ws", "shop", { ...request, question: "What changed?" }));
  fireEvent.click(screen.getByRole("button", { name: "Share conclusion" }));
  fireEvent.change(screen.getByLabelText("Conclusion"), { target: { value: "Only this" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose project issue" }));
  fireEvent.click(screen.getByRole("button", { name: "EX-4" }));
  expect(createComment).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await waitFor(() => expect(createComment).toHaveBeenCalledOnce());
  expect(createComment.mock.calls[0]?.slice(0, 2)).toEqual(["issue", "Only this\n\nSources · rules#BR-4@v2 · shop.ledger"]);
});
