import { expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, setApiInstance, type ApiClient } from "@multica/core/api";
import type { WikiAgent } from "@multica/core/projects/queries";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { renderWithI18n } from "../../../test/i18n";
import type { ComposerVoiceOptions } from "../../../voice";
import { readRecentLeadAgentIds } from "../lead-agent-selector-list";
import { WikiMaintainer, WikiSettingsContext } from "./engineering-wiki-maintainer";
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
vi.mock("../../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("../../../modals/issue-picker-modal", () => ({
  IssuePickerModal: ({ open, onSelect, onOpenChange }: { open: boolean; onSelect: (item: object) => void; onOpenChange: (open: boolean) => void }) =>
    open ? <button onClick={() => { onSelect({ id: "issue", identifier: "EX-4" }); onOpenChange(false); }}>EX-4</button> : null,
}));

it.each([false, true])("pins the section and preserves the draft, target and sources across filters (check %s)", async check => {
  const askWikiAgent = vi.fn(async () => ({ task_id: "task" }));
  const createComment = vi.fn(async () => ({ id: "comment" }));
  const getWikiAgent = vi.fn(async () => ({
    wiki_agent_id: "agent", binding_epoch: 1, fact_sync_scope: [], turns: [{
      id: "turn", check, question: "Private question", answer: "Full answer", status: "completed",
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
  const select = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const expectDraft = () => {
    expect(screen.getByLabelText("Conclusion")).toHaveValue("Only this");
    expect(screen.getByRole("button", { name: "EX-4" })).toBeVisible();
    expect(screen.getByText("Sources · rules#BR-4@v2 · shop.ledger")).toBeVisible();
  };
  select(check ? "Automatic checks" : "My questions");
  expectDraft();
  select(check ? "My questions" : "Automatic checks");
  expect(screen.queryByLabelText("Conclusion")).toBeNull();
  select("All");
  expectDraft();
  expect(askWikiAgent).toHaveBeenCalledOnce();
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

const project = { id: "shop", workspace_id: "ws", title: "Shop" };

const scan = "2026-01-01T10:30:00Z";
const investigation = {
  id: "retry", input_id: "input", check: true, status: "completed", created_at: "2026-01-01T10:15:00Z",
  question: "Review changes", answer: "Broken link in policy", sources: ["rules#BR-4@v2", "delivery"],
};
const question = { ...investigation, id: "ask", input_id: "ask", check: false, question: "My question", answer: "Private reply", sources: ["project:shop"] };
const binding = { wiki_agent_id: "atlas", can_manage: false, binding_epoch: 2, last_checked_at: scan, checkin_enabled: false };

function renderRecords(getWikiAgent: ApiClient["getWikiAgent"], request?: { page_slug: string; to_revision: number }) {
  const write = vi.fn();
  setApiInstance({ getWikiAgent, askWikiAgent: write, setWikiAgent: write, wikiAgentProposals: async () => [],
    listAgents: async () => [{ id: "atlas", name: "Atlas" }], listMembers: async () => [], listAgentNames: async () => [],
    listSquads: async () => [], listRuntimes: async () => [],
  } as unknown as ApiClient);
  const records = <WikiAgentPanel projectId="shop" records />;
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WorkspaceSlugProvider slug="shop">
      <WikiSettingsContext.Provider value={{ project, open: write, records }}>
        {request ? <WikiAgentPanel projectId="shop" request={request} /> : <WikiMaintainer />}
      </WikiSettingsContext.Provider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
  return write;
}

it.each([true, false])("filters checks from any source without broadening private questions (Wiki page %s)", async page => {
  const get = vi.fn().mockResolvedValue({ ...binding, turns: [question, investigation,
    { ...question, id: "other", input_id: "other", question: "Page question", sources: ["rules@v2"] }] });
  const write = renderRecords(get, page ? { page_slug: "rules", to_revision: 2 } : undefined);
  if (!page) {
    await screen.findByText(investigation.answer);
    expect(screen.queryByText(question.answer)).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
  }
  fireEvent.click(await screen.findByRole("button", { name: page ? "Ask Wiki Agent" : "View records" }));
  const log = within(await screen.findByRole("dialog"));
  expect(await log.findByText(investigation.answer)).toBeVisible();
  expect(log.getByText("Sources · rules#BR-4@v2 · delivery")).toBeVisible();
  expect(!!log.queryByText("My question")).toBe(page);
  const select = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  select("My questions");
  expect(log.queryByText(investigation.answer)).toBeNull();
  expect(log.getByText("My question")).toBeVisible();
  expect(!!log.queryByText("Page question")).toBe(page);
  select("Automatic checks");
  expect(log.queryByText(question.answer)).toBeNull();
  expect(log.getByText(investigation.answer)).toBeVisible();
  select("All");
  expect(log.getByText("My question")).toBeVisible();
  expect(log.getByText(investigation.answer)).toBeVisible();
  expect(write).not.toHaveBeenCalled();
});

const fullPage = Array.from({ length: 40 }, (_, i) => ({ ...question, id: "attempt-" + i, input_id: "input-" + i }));

it("shows a scan with history off and loads older checks past a full page of questions", async () => {
  const get = vi.fn().mockImplementation(async (_ws, _project, _signal, before) => ({
    ...binding, turns: before ? [investigation] : fullPage,
  }));
  const write = renderRecords(get);
  expect((await screen.findByText(text => text.includes("Last system scan"))).querySelector("time")).toHaveAttribute("dateTime", scan);
  expect(screen.getByText("No automatic investigations visible in these records.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "View records" }));
  fireEvent.click(await screen.findByRole("button", { name: "Load older records" }));
  await screen.findByText(investigation.answer);
  expect(get).toHaveBeenLastCalledWith("ws", "shop", expect.any(AbortSignal), "input-39");
  expect(screen.queryByRole("button", { name: "Load older records" })).toBeNull();
  expect(screen.queryByText("Private reply")).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("refreshes the current binding instead of appending history from a different epoch", async () => {
  let latest = { ...binding, turns: fullPage };
  const get = vi.fn().mockImplementation(async (_ws, _project, _signal, before) => {
    if (!before) return latest;
    latest = { ...binding, binding_epoch: 3, turns: [] };
    return { ...latest, turns: [investigation] };
  });
  renderRecords(get);
  fireEvent.click(await screen.findByRole("button", { name: "View records" }));
  fireEvent.click(await screen.findByRole("button", { name: "Load older records" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Load older records" })).toBeNull());
  expect(within(await screen.findByRole("log")).queryByText(investigation.answer)).toBeNull();
  expect(get).toHaveBeenLastCalledWith("ws", "shop", expect.any(AbortSignal));
});

it("does not substitute an older conclusion when the tracked check is outside the current window", async () => {
  renderRecords(vi.fn().mockResolvedValue({ ...binding, check_task_id: "other", turns: [question, investigation] }));
  await screen.findByText("The current check is outside the recent records.");
  expect(screen.queryByText(investigation.answer)).toBeNull();
  expect(screen.queryByText(question.answer)).toBeNull();
});

it("keeps a completed task without an answer distinct from a conclusion", async () => {
  renderRecords(vi.fn().mockResolvedValue({ ...binding, turns: [{ ...investigation, answer: "" }] }));
  await screen.findByText("No answer received");
  expect(screen.getByText("Finished")).toBeVisible();
});

it("shows paused checks and a failed retry without publishing a partial answer as the conclusion", async () => {
  renderRecords(vi.fn().mockResolvedValue({ ...binding, check_task_id: "input", failures: 3, needs_attention: true,
    turns: [question, { ...investigation, status: "failed", attempt: 2 }] }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Checks paused after three consecutive failures.");
  expect(screen.getByText("Failed")).toBeVisible();
  expect(screen.queryByText(investigation.answer)).toBeNull();
  expect(screen.queryByText(question.answer)).toBeNull();
});

const agents = Array.from({ length: 45 }, (_, i) => ({
  id: String(i), name: i === 44 ? "Zenith" : "Atlas " + i, owner_id: "member",
}));
const assigned: WikiAgent = {
  ...binding, wiki_agent_id: "44", can_manage: true, fact_sync_scope: ["rules#BR-4", "API-*"],
  checkin_interval_seconds: 3600, turns: [], failures: 0, needs_attention: false,
};
const button = (name: string) => screen.getByRole("button", { name });

function renderEditor(initial = assigned, withReferences = false) {
  const getWikiAgent = vi.fn().mockResolvedValue(initial);
  const setWikiAgent = vi.fn();
  setApiInstance({
    getWikiAgent, setWikiAgent, listAgents: async () => agents, listRuntimes: async () => [],
    getProjectWikiTree: async () => ({ pages: [
      { title: "Orders", slug: "rules", sections: [{ title: "Returns", anchor: "BR-4", level: 2 }, { title: "Refund notice", anchor: "BR-5", level: 3 }] },
      { title: "Integration", slug: "integrations", sections: [{ title: "Public endpoints", anchor: "API-2", level: 2 }] },
      ...(withReferences ? [{ title: "References", slug: "references", sections: [
        { title: "rules#BR-4", anchor: "rules#BR-4", level: 2 },
        { title: "Orders", anchor: "Orders", level: 2 }, { title: "Notes", anchor: "Orders / Notes", level: 3 },
        { title: "Refunds", anchor: "Refunds", level: 2 }, { title: "Notes", anchor: "Refunds / Notes", level: 3 },
      ] }] : []),
    ] }),
    listAgentNames: async () => [], listMembers: async () => [], listSquads: async () => [],
  } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiSettingsContext.Provider value={{ project, open: vi.fn() }}>
      <WikiMaintainer><WikiAgentPanel projectId={project.id} /></WikiMaintainer>
      <WikiMaintainer settings />
    </WikiSettingsContext.Provider>
  </QueryClientProvider>);
  return { getWikiAgent, setWikiAgent };
}

it("keeps the current maintainer visible and sends only the edited schedule with its binding epoch", async () => {
  const { getWikiAgent, setWikiAgent } = renderEditor();
  const trigger = await screen.findByRole("button", { name: "Change · Zenith" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(button("Save")).toBeDisabled();
  fireEvent.click(trigger);
  const list = await screen.findByRole("listbox", { name: "Wiki maintainer" });
  const rows = within(list).getAllByRole("option");
  expect(rows).toHaveLength(45);
  expect(rows[44]).toHaveAttribute("aria-selected", "true");
  fireEvent.click(rows[0]!);
  const dialog = await screen.findByRole("alertdialog");
  expect(dialog).toHaveTextContent("Shop");
  expect(dialog).toHaveTextContent("Zenith → Atlas 0");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(readRecentLeadAgentIds("ws")).toEqual([]);
  fireEvent.click(await screen.findByRole("checkbox", { name: "Orders · Returns" }));
  fireEvent.click(button("Cancel"));
  expect(setWikiAgent).not.toHaveBeenCalled();
  const saved = { ...assigned, checkin_enabled: true, checkin_interval_seconds: 1800 };
  getWikiAgent.mockResolvedValue(saved);
  setWikiAgent.mockResolvedValue(saved);
  fireEvent.click(button("30 min"));
  fireEvent.click(button("Save"));
  await waitFor(() => expect(setWikiAgent).toHaveBeenCalledWith("ws", "shop", {
    binding_epoch: 2, checkin_enabled: true, checkin_interval_seconds: 1800,
  }));
  await waitFor(() => expect(button("Save")).toBeDisabled());
  expect(screen.getByRole("checkbox", { name: "Orders · Returns" })).toBeChecked();
});

it("selects one exact section and preserves unmatched, cross-page and prefix rules until explicitly cleared", async () => {
  const base = ["API-*", "gone#old", "a,b", " BR-4 ", "BR-4"];
  const { getWikiAgent, setWikiAgent } = renderEditor({ ...assigned, fact_sync_scope: base });
  expect(await screen.findByText("gone#old")).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "BR-4 · All pages with this anchor" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: name => name.startsWith("Integration · Public endpoints") })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: name => name.startsWith("Orders · Returns") })).toBeChecked();
  const add = screen.getByRole("checkbox", { name: "Orders · Refund notice" });
  expect(add).not.toBeChecked();
  fireEvent.click(add);
  const next = [...base, "rules#BR-5"];
  const saved = { ...assigned, fact_sync_scope: next };
  getWikiAgent.mockResolvedValue(saved);
  setWikiAgent.mockResolvedValue(saved);
  fireEvent.click(button("Save"));
  await waitFor(() => expect(setWikiAgent).toHaveBeenCalledWith("ws", "shop", {
    binding_epoch: 2, base_fact_sync_scope: base, fact_sync_scope: next,
  }));
  await waitFor(() => expect(button("Save")).toBeDisabled());
  fireEvent.click(button("Clear selection"));
  fireEvent.click(button("Save"));
  await waitFor(() => expect(setWikiAgent).toHaveBeenLastCalledWith("ws", "shop", {
    binding_epoch: 2, base_fact_sync_scope: next, fact_sync_scope: [],
  }));
});

it("blocks a new ambiguous selection even when search hides the second match", async () => {
  renderEditor({ ...assigned, fact_sync_scope: [] }, true);
  fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "Returns" } });
  const returns = screen.getByRole("checkbox", { name: name => name.startsWith("Orders · Returns") });
  expect(returns).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(returns);
  expect(button("Save")).toBeDisabled();
});

it("shows both matches of an existing rule and retains the selected Notes parent after search", async () => {
  const base = ["rules#BR-4"];
  const { setWikiAgent } = renderEditor({ ...assigned, fact_sync_scope: base }, true);
  const search = await screen.findByRole("searchbox");
  expect(screen.getByRole("checkbox", { name: "References · rules#BR-4 · Matches multiple sections" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: name => name.startsWith("Orders · Returns") })).toBeChecked();
  fireEvent.change(search, { target: { value: "Notes" } });
  expect(screen.getByRole("checkbox", { name: "References · Orders / Notes" })).not.toBeChecked();
  fireEvent.click(screen.getByRole("checkbox", { name: "References · Refunds / Notes" }));
  const next = [...base, "references#Refunds / Notes"];
  setWikiAgent.mockResolvedValue({ ...assigned, fact_sync_scope: next });
  fireEvent.click(button("Save"));
  await waitFor(() => expect(setWikiAgent).toHaveBeenCalledWith("ws", "shop", {
    binding_epoch: 2, base_fact_sync_scope: base, fact_sync_scope: next,
  }));
});

it("drops a conflicting draft on cancel without restoring permissions cleared by another editor", async () => {
  const { getWikiAgent, setWikiAgent } = renderEditor();
  fireEvent.click(await screen.findByRole("checkbox", { name: "Orders · Refund notice" }));
  getWikiAgent.mockResolvedValue({ ...assigned, fact_sync_scope: [] });
  setWikiAgent.mockRejectedValueOnce(new ApiError("Conflict", 409, "Conflict", { code: "wiki_settings_conflict" }));
  fireEvent.click(button("Save"));
  await screen.findByRole("alert");
  expect(button("Save")).toBeDisabled();
  fireEvent.click(button("Cancel"));
  expect(await screen.findByRole("checkbox", { name: "Orders · Returns" })).not.toBeChecked();
  expect(setWikiAgent).toHaveBeenCalledTimes(1);
});

it("retries a paused scan without resending the binding, scope or cadence", async () => {
  const { getWikiAgent, setWikiAgent } = renderEditor({ ...assigned, needs_attention: true, failures: 3 });
  const save = await screen.findByRole("button", { name: "Save" });
  getWikiAgent.mockResolvedValue(assigned);
  setWikiAgent.mockResolvedValue(assigned);
  fireEvent.click(save);
  await waitFor(() => expect(setWikiAgent).toHaveBeenCalledWith("ws", "shop", { binding_epoch: 2 }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(save).toBeDisabled();
});

it("confirms each binding separately and refreshes both entries on a concurrent replacement", async () => {
  const unbound = { ...assigned, wiki_agent_id: null, fact_sync_scope: [], binding_epoch: 0 };
  const { getWikiAgent, setWikiAgent } = renderEditor(unbound);
  const choose = async (label: string, name: string) => {
    fireEvent.click(await screen.findByRole("button", { name: label, expanded: false }));
    fireEvent.click(within(await screen.findByRole("listbox")).getByText(name));
    return within(await screen.findByRole("alertdialog"));
  };
  const first = await choose("Assign maintainer", "Zenith");
  expect(setWikiAgent).not.toHaveBeenCalled();
  const bound = { ...assigned, fact_sync_scope: [], binding_epoch: 1 };
  getWikiAgent.mockResolvedValue(bound);
  setWikiAgent.mockResolvedValue(bound);
  fireEvent.click(first.getByRole("button", { name: "Assign maintainer" }));
  await screen.findByRole("button", { name: "Ask Wiki Agent" });
  expect(setWikiAgent).toHaveBeenCalledWith("ws", "shop", { binding_epoch: 0, wiki_agent_id: "44" });
  const swap = await choose("Change · Zenith", "Atlas 1");
  expect(setWikiAgent).toHaveBeenCalledTimes(1);
  getWikiAgent.mockResolvedValue({ ...assigned, wiki_agent_id: "3" });
  setWikiAgent.mockRejectedValueOnce(new ApiError("Conflict", 409, "Conflict", { code: "wiki_settings_conflict" }));
  fireEvent.click(swap.getByRole("button", { name: "Change" }));
  await waitFor(() => expect(screen.getAllByTitle("Atlas 3")).toHaveLength(2));
  expect(setWikiAgent).toHaveBeenLastCalledWith("ws", "shop", { binding_epoch: 1, wiki_agent_id: "1" });
  fireEvent.click(button("Unassign"));
  expect(setWikiAgent).toHaveBeenCalledTimes(2);
  getWikiAgent.mockResolvedValue({ ...unbound, binding_epoch: 3 });
  setWikiAgent.mockResolvedValue({ ...unbound, binding_epoch: 3 });
  fireEvent.click(button("Confirm removal"));
  await screen.findByText("Unassigned");
  expect(setWikiAgent).toHaveBeenLastCalledWith("ws", "shop", { binding_epoch: 2, wiki_agent_id: null });
});

it("shows a maintainer outside the reader's picker without exposing project controls", async () => {
  setApiInstance({
    getWikiAgent: async () => ({ wiki_agent_id: "other", can_manage: false, binding_epoch: 3, turns: [] }),
    listAgents: async () => [], listAgentNames: async () => [{ id: "other", name: "Atlas" }],
    listMembers: async () => [], listSquads: async () => [],
  } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiSettingsContext.Provider value={{ project, open: vi.fn() }}>
      <WikiMaintainer><WikiAgentPanel projectId={project.id} /></WikiMaintainer>
      <WikiMaintainer settings />
    </WikiSettingsContext.Provider>
  </QueryClientProvider>);
  await waitFor(() => expect(screen.getAllByText("Atlas")).toHaveLength(2));
  expect(screen.getByRole("button", { name: "Ask Wiki Agent" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Change · Atlas" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(screen.queryByRole("listbox")).toBeNull();
});

it("shows failed check sources without presenting partial text as the conclusion", async () => {
  const getWikiAgent = vi.fn().mockResolvedValue({ ...binding, turns: [{ ...investigation, status: "failed" }] });
  setApiInstance({ getWikiAgent } as unknown as ApiClient);
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WikiAgentPanel projectId="shop" records checkInput="input" />
  </QueryClientProvider>);
  await screen.findByText("Sources · rules#BR-4@v2 · delivery");
  expect(screen.queryByText(investigation.answer)).toBeNull();
});

it("deep links to the requested automatic input even when an older server returns other turns", async () => {
  const getWikiAgent = vi.fn().mockResolvedValue({ ...binding, turns: [question, investigation] });
  setApiInstance({ getWikiAgent } as unknown as ApiClient);
  const client = new QueryClient();
  const panel = (input: string) => <QueryClientProvider client={client}>
    <WikiAgentPanel projectId="shop" records checkInput={input} />
  </QueryClientProvider>;
  const view = renderWithI18n(panel("input"));
  await screen.findByText(investigation.answer);
  expect(getWikiAgent).toHaveBeenCalledWith("ws", "shop", expect.anything(), { checkInput: "input" });
  expect(screen.queryByText(question.answer)).toBeNull();
  view.rerender(panel("ask"));
  await screen.findByRole("alert");
  expect(screen.queryByText(investigation.answer)).toBeNull();
  expect(screen.queryByText(question.answer)).toBeNull();
});
