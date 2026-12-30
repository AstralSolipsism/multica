import { expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, setApiInstance, type ApiClient } from "@multica/core/api";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { renderWithI18n } from "../../../test/i18n";
import type { ComposerVoiceOptions } from "../../../voice";
import { WikiAgentPanel } from "./engineering-wiki-agent-panel";

let dictation: ComposerVoiceOptions;
vi.mock("../../../voice", async (load) => {
  const voice = await load<typeof import("../../../voice")>();
  return { ...voice, useComposerVoice(options: ComposerVoiceOptions) {
    dictation = options;
    return voice.useComposerVoice(options);
  } };
});

vi.mock("@multica/core/permissions", async (load) => ({
  ...await load<typeof import("@multica/core/permissions")>(),
  useCurrentMember: () => ({ userId: "member", role: "admin", isLoading: false }),
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("../../../modals/issue-picker-modal", () => ({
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
  await waitFor(() => expect(askWikiAgent).toHaveBeenCalledWith("ws", "shop", { ...request, binding_epoch: 1, question: "What changed?" }));
  fireEvent.click(screen.getByRole("button", { name: "Share conclusion" }));
  fireEvent.change(screen.getByLabelText("Conclusion"), { target: { value: "Only this" } });
  fireEvent.click(screen.getByRole("button", { name: "Choose project issue" }));
  fireEvent.click(screen.getByRole("button", { name: "EX-4" }));
  expect(createComment).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Post comment" }));
  await waitFor(() => expect(createComment).toHaveBeenCalledOnce());
  expect(createComment.mock.calls[0]?.slice(0, 2)).toEqual(["issue", "Only this\n\nSources · rules#BR-4@v2 · shop.ledger"]);
});

async function reviewProposal({ canManage = true, currentRevisionNumber = 1, section = "BR-4", listWikiClauses = async () => [] }: {
  canManage?: boolean; currentRevisionNumber?: number; section?: string; listWikiClauses?: () => Promise<unknown[]>;
} = {}) {
  const decideWikiProposal = vi.fn(async () => ({ id: "proposal" }));
  setApiInstance({
    getWikiAgent: async () => ({ wiki_agent_id: "agent", can_manage: canManage, binding_epoch: 1, fact_sync_scope: [], turns: [] }),
    wikiAgentProposals: async () => [{
      id: "proposal", status: "pending", page_slug: "rules", section, base_revision_number: 1,
      reason: "Update policy", content_markdown: "Require a shipment number",
    }],
    listWikiClauses,
    getProjectWikiTree: async () => ({ pages: [{ id: "page", slug: "rules", currentRevisionNumber }] }),
    getProjectEngineeringConfig: async () => ({ engineering: { currentStage: 1, stages: [{ stage: 2, title: "Release" }] }, issueMilestones: {} }),
    decideWikiProposal, listAgents: async () => [], listRuntimes: async () => [],
  } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WorkspaceSlugProvider slug="shop">
      <WikiAgentPanel projectId="shop" request={{ page_slug: "rules", section, to_revision: 1 }} />
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Ask Wiki Agent" }));
  fireEvent.click(await screen.findByRole("button", { name: name => name.includes("rules#" + section) }));
  await screen.findByText("Require a shipment number");
  return decideWikiProposal;
}

const pending = {
  id: "v1", revision_number: 1, activation_rule: "manual_decider",
  applies_to_scope: { kind: "bound_issues", issue_ids: ["refund"], required_issue_ids: ["refund"] },
  activation_progress: { required: 1, missing: 1 },
};

it.each([["Refund Policy", "page#Refund Policy"], ["BR-4", "BR-4"]])("waits for %s before replacing a required approval", async (section, key) => {
  const rows = Promise.withResolvers<unknown[]>();
  const decide = await reviewProposal({ section, listWikiClauses: () => rows.promise });
  const approve = screen.getByRole("button", { name: "Approve for later" });
  expect(approve).toBeDisabled();
  rows.resolve([{ clause_key: key, approved_pending: pending }]);
  await screen.findByText("refund");
  fireEvent.click(approve);
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", expect.objectContaining({
    decision: "approved_pending", replaces_pending_version_id: "v1",
  })));
});

it("blocks approval on lookup failure and restricted replacement after retry, but allows rejection", async () => {
  const list = vi.fn().mockRejectedValueOnce(new ApiError("Missing", 404, "Not Found"))
    .mockResolvedValueOnce([{ clause_key: "page#Refund Policy", approved_pending: {
      ...pending, restricted_count: 1, applies_to_scope: { kind: "bound_issues", issue_ids: [] },
    } }]);
  const decide = await reviewProposal({ section: "Refund Policy", listWikiClauses: list });
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeDisabled();
  fireEvent.click(retry);
  await screen.findByText(text => text.includes("Ask someone with access"));
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Approve and activate" }));
  expect(screen.getByRole("button", { name: "Approve and activate" })).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Reject" }));
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", { decision: "rejected" }));
});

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
  const decide = await reviewProposal({ currentRevisionNumber: 2 });
  await screen.findByRole("alert");
  expect(screen.getByRole("button", { name: "Approve for later" })).toBeDisabled();
  fireEvent.click(screen.getByRole("radio", { name: "Reject" }));
  fireEvent.click(screen.getByRole("button", { name: "Reject" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("ws", "shop", "proposal", { decision: "rejected" }));
});

it("shows proposals to readers without decision controls", async () => {
  await reviewProposal({ canManage: false });
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("button", { name: "Approve for later" })).toBeNull();
});

it("submits only the corrected project question through the same text and dictation path", async () => {
  const askWikiAgent = vi.fn(async () => ({ task_id: "task" }));
  setApiInstance({
    getWikiAgent: async () => ({ wiki_agent_id: "agent", binding_epoch: 4, fact_sync_scope: [], turns: [] }),
    askWikiAgent, listAgents: async () => [], listRuntimes: async () => [],
  } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiAgentPanel projectId="shop" projectTitle="Refunds" />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Ask Wiki Agent" }));
  const field = await screen.findByRole<HTMLTextAreaElement>("textbox");
  act(() => { dictation.insert("Wait ten minutes"); });
  expect(askWikiAgent).not.toHaveBeenCalled();
  field.setSelectionRange(5, field.value.length);
  act(() => {
    dictation.insert("one hour");
    dictation.submit?.();
  });
  await waitFor(() => expect(field).toHaveValue(""));
  fireEvent.change(field, { target: { value: "Wait one hour" } });
  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(askWikiAgent).toHaveBeenCalledOnce();
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(askWikiAgent).toHaveBeenCalledTimes(2));
  for (const call of askWikiAgent.mock.calls) {
    expect(call).toEqual(["ws", "shop", { binding_epoch: 4, question: "Wait one hour" }]);
  }
});
