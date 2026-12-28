import { expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, type ApiClient } from "@multica/core/api";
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

async function reviewProposal(canManage = true, currentRevisionNumber = 1) {
  const decideWikiProposal = vi.fn(async () => ({ id: "proposal" }));
  setApiInstance({
    getWikiAgent: async () => ({ wiki_agent_id: "agent", can_manage: canManage, binding_epoch: 1, fact_sync_scope: [], turns: [] }),
    wikiAgentProposals: async () => [{
      id: "proposal", status: "pending", page_slug: "rules", section: "BR-4", base_revision_number: 1,
      reason: "Update policy", content_markdown: "Require a shipment number",
    }],
    listWikiClauses: async () => [],
    getProjectWikiTree: async () => ({ pages: [{ slug: "rules", currentRevisionNumber }] }),
    getProjectEngineeringConfig: async () => ({ engineering: { currentStage: 1, stages: [{ stage: 2, title: "Release" }] }, issueMilestones: {} }),
    decideWikiProposal, listAgents: async () => [], listRuntimes: async () => [],
  } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiAgentPanel projectId="shop" request={{ page_slug: "rules", section: "BR-4", to_revision: 1 }} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Ask Wiki Agent" }));
  fireEvent.click(await screen.findByRole("button", { name: name => name.includes("rules#BR-4") }));
  await screen.findByText("Require a shipment number");
  return decideWikiProposal;
}

it("requires selected issues and submits only the chosen scope and activation rule", async () => {
  const decide = await reviewProposal();
  const scope = screen.getByRole("combobox", { name: "Applies to" });
  const rule = screen.getByRole("combobox", { name: "Activation" });
  const submit = screen.getByRole("button", { name: "Approve for later" });
  expect(scope).toHaveValue("new_issues");
  expect(rule).toHaveValue("manual_decider");
  fireEvent.change(scope, { target: { value: "bound_issues" } });
  expect(submit).toBeDisabled();
  fireEvent.click(await screen.findByRole("button", { name: "Choose project issue" }));
  fireEvent.click(screen.getByText("EX-4"));
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByRole("combobox", { name: "EX-4" }), { target: { value: "required" } });
  fireEvent.change(rule, { target: { value: "on_bound_issues_done" } });
  fireEvent.click(submit);
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", {
    decision: "approved_pending", applies_to_scope: { kind: "bound_issues", issue_ids: ["issue"], required_issue_ids: ["issue"] }, activation_rule: "on_bound_issues_done",
  }));
});

it("submits the selected project milestone for pending approval", async () => {
  const decide = await reviewProposal();
  fireEvent.change(screen.getByRole("combobox", { name: "Applies to" }), { target: { value: "milestone" } });
  const milestone = await screen.findByRole("combobox", { name: "Milestone" });
  await within(milestone).findByRole("option", { name: "M2 · Release" });
  fireEvent.change(milestone, { target: { value: "2" } });
  fireEvent.click(screen.getByRole("button", { name: "Approve for later" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", {
    decision: "approved_pending", applies_to_scope: { kind: "milestone", milestone: "2" }, activation_rule: "manual_decider",
  }));
});

it("drops pending-only fields on immediate approval", async () => {
  const decide = await reviewProposal();
  fireEvent.change(screen.getByRole("combobox", { name: "Applies to" }), { target: { value: "milestone" } });
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeDisabled();
  const option = await screen.findByRole("option", { name: "M2 · Release" });
  fireEvent.change(option.parentElement!, { target: { value: "2" } });
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeEnabled();
  fireEvent.click(screen.getByRole("radio", { name: "Approve and activate" }));
  fireEvent.click(screen.getByRole("button", { name: "Approve and activate" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", { decision: "effective" }));
});

it("keeps outdated proposals rejectable without publishing over a new revision", async () => {
  const decide = await reviewProposal(true, 2);
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Reject" }));
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", { decision: "rejected" }));
});

it("shows proposals to readers without decision controls", async () => {
  await reviewProposal(false);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve for later" })).toBeNull();
});
