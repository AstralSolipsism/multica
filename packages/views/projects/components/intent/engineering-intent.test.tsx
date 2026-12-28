import { expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, setApiInstance, type ApiClient } from "@multica/core/api";
import type { ImpactRequest, WikiProposal, WikiTurn } from "@multica/core/projects/queries";
import { renderWithI18n } from "../../../test/i18n";
import { Comparison } from "./engineering-intent-comparison";
import { EngineeringIntent, intentConversation } from "./engineering-intent";

const request = { page_slug: "rules", section: "BR-4", to_revision: 3 };
const discussion = {
  question: "Switch at approval?", context: ["A completed", "Approve A", "B completed"],
  options: [{ id: "wait", label: "Wait", benefit: "Stable", cost: "Delay" },
    { id: "now", label: "Activate", benefit: "Immediate", cost: "Review" }],
  scenarios: [{ id: "APB", label: "Early completion", source: "derived", values: ["000", "011"] }],
  sources: ["Rule 4"], test_gap: "Ordering", open_points: ["Which?"], check_ids: ["check"],
};
const proposal = { id: "proposal", task_id: "task", page_slug: "rules", section: "BR-4",
  status: "pending", base_revision_number: 3, reason: "Published", content_markdown: "Shared" };

const answer = (lead: typeof discussion) => JSON.stringify({ schema: "intent.v1", discussion: lead });
const turn: WikiTurn = { id: "t", question: "What changes?", answer: answer(discussion), status: "completed",
  check: false, attempt: 1, created_at: "2026-01-01", sources: ["rules#BR-4@v3"] };
const theory = { ...turn, id: "other", answer: answer({ ...discussion, sources: ["Review"],
  question: "Wake again?", check_ids: [], scenarios: [{ id: "wave", label: "Second batch", source: "discussion_only", values: ["0", "1"] }] }) };

function setup({ finished = false, scene = "investigation", source = request, turns = [turn, theory], canConfirm = !finished }: {
  finished?: boolean; scene?: string; source?: ImpactRequest; turns?: WikiTurn[]; canConfirm?: boolean;
} = {}) {
  const client = new QueryClient();
  const askWikiAgent = vi.fn(async () => ({ task_id: "task" }));
  const preview = vi.fn(() => <button>Preview</button>);
  const receipt = { check_id: "check", phase: finished ? "finished" : "pending_confirmation", can_confirm: canConfirm,
    input_sha256: "digest", scene };
  const items = finished ? [{ ...receipt, check_id: "design" }, receipt] : [receipt];
  const listIntentChecks = vi.fn(async () => ({ items }));
  const confirmIntentCheck = vi.fn(async () => receipt);
  const getIntentCheck = vi.fn(async (_ws: string, _project: string, check_id: string) => {
    const lane = check_id === "design" ? "design" : "implementation";
    const observed = { source: "observed", lane, policy: "wait", status: "in_scope_pass" };
    return { receipt: { ...receipt, check_id }, contract: { origin: { ...request, revision_number: 3 } }, validity: [],
      results: finished ? [
        { id: "latest", attempt: 2, findings: lane === "design" ? [{ ...observed, policy: "now" }] :
          [observed, { ...observed, source: "injected", policy: "now", status: "mismatch" }] },
        { id: "previous", attempt: 1, findings: [{ ...observed, policy: "now" }] },
      ] : [] };
  });
  setApiInstance({ askWikiAgent, listIntentChecks, getIntentCheck, confirmIntentCheck,
    getWikiC4Components: async () => ({ items: [{ fqn: "shop.orders", clauses: [
      { page_slug: "rules", section_anchor: "BR-4", clause_id: "clause" },
    ] }] }),
    getProjectWikiTree: async () => ({ pages: [{ slug: "rules", currentRevisionNumber: 3 }] }),
    getIntentModel: async () => ({ origin: { clause_id: "clause" } }),
  } as unknown as ApiClient);
  const view = (epoch: number, bound = true, proposals: WikiProposal[] = [], viewer = "me") =>
    <QueryClientProvider client={client}>
      <EngineeringIntent scope={{ wsId: "ws", projectId: "shop", viewer, epoch }} bound={bound}
        leads={intentConversation(source, turns).leads} request={source} proposals={proposals} preview={preview} refresh={vi.fn()} discuss={vi.fn()} />
    </QueryClientProvider>;
  const { rerender } = renderWithI18n(view(1));
  return { update: (...args: Parameters<typeof view>) => rerender(view(...args)),
    askWikiAgent, preview, confirmIntentCheck, getIntentCheck, listIntentChecks };
}

function click(text: string) { fireEvent.click(screen.getByText(text)); }

function fillCard() {
  click("Propose a lasting contract");
  const [body, reason] = screen.getAllByRole("textbox");
  fireEvent.change(body!, { target: { value: "Shared" } });
  fireEvent.change(reason!, { target: { value: "Published" } });
  return reason!;
}

it("clears preferences, drafts and old confirmation controls across users and binding epochs", async () => {
  const { update, confirmIntentCheck } = setup();
  click("Prefer · Wait");
  expect(screen.getByText("Prefer · Wait")).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("tab")).toBeNull();
  click("View verification evidence");
  expect(screen.getByText("2 · Compare options")).toHaveAttribute("aria-selected", "true");
  click("1 · Scope risk");
  click("Propose a lasting contract");
  fireEvent.change(screen.getAllByRole("textbox")[0]!, { target: { value: "Private" } });
  click("3 · Findings");
  await screen.findByText("Allow once");
  update(2);
  expect(screen.queryByText("Allow once")).toBeNull();
  expect(screen.getByText("Prefer · Wait")).toHaveAttribute("aria-pressed", "false");
  click("Investigate · Rule 4");
  expect(screen.queryByRole("textbox")).toBeNull();
  click("Propose a lasting contract");
  expect(screen.queryByDisplayValue("Private")).toBeNull();
  update(2, true, [], "someone-else");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(confirmIntentCheck).not.toHaveBeenCalled();
});

it("preserves only shared history after unbinding, including when a stale turn is supplied", () => {
  const { update, preview } = setup();
  update(3, false, [proposal]);
  expect(screen.queryByText("Switch at approval?")).toBeNull();
  expect(screen.queryByText("Investigate · Rule 4")).toBeNull();
  click("View verification evidence");
  expect(screen.getByText("Shared")).toBeInTheDocument();
  click("5 · Preview and follow up");
  expect(preview).not.toHaveBeenCalled();
  update(0, false);
  expect(screen.queryByText("Prefer · Wait")).toBeNull();
});

it("isolates discussion-only scenarios from platform records and follow-up", async () => {
  const { getIntentCheck, listIntentChecks, askWikiAgent } = setup();
  click("Investigate · Review");
  click("Tests only");
  expect(screen.queryByRole("textbox")).toBeNull();
  click("Propose a lasting contract");
  expect(screen.getByText("Request proposal")).toBeDisabled();
  for (const title of ["3 · Findings", "4 · Evidence reuse", "5 · Preview and follow up"]) {
    click(title);
    await screen.findByText(value => value.includes("This lead is excluded"));
    expect(screen.queryByText("Second batch")).toBeNull();
    expect(screen.queryByText("Allow once")).toBeNull();
  }
  expect(listIntentChecks.mock.calls.flat()).not.toContainEqual({ task_id: "other" });
  expect(getIntentCheck).not.toHaveBeenCalled();
  expect(askWikiAgent).not.toHaveBeenCalled();
});

it("confirms the displayed input independently of proposals", async () => {
  const { confirmIntentCheck, askWikiAgent } = setup();
  click("View verification evidence");
  click("3 · Findings");
  fireEvent.click(await screen.findByText("Allow once"));
  await waitFor(() => expect(confirmIntentCheck).toHaveBeenCalledWith("ws", "shop", "check",
    { action: "approve", input_sha256: "digest" }));
  expect(askWikiAgent).not.toHaveBeenCalled();
});

it("waits for a matching task, page, revision and clause after queuing", async () => {
  const { update, preview, askWikiAgent } = setup();
  click("Investigate · Rule 4");
  const reason = fillCard();
  fireEvent.change(reason, { target: { value: "💡".repeat(501) } });
  expect(screen.getByText("Request proposal")).toBeDisabled();
  fireEvent.change(reason, { target: { value: "💡".repeat(500) } });
  expect(screen.getByText("Request proposal")).toBeEnabled();
  fireEvent.change(reason, { target: { value: "Published" } });
  await waitFor(() => expect(screen.getByText("Request proposal")).toBeEnabled());
  click("Request proposal");
  await screen.findByText("Queued. Awaiting a matching proposal.");
  expect(askWikiAgent).toHaveBeenCalledWith("ws", "shop", { ...request, question: "Propose a lasting contract",
    intent_proposal: { binding_epoch: 1, content_markdown: "Shared", reason: "Published" } });
  update(1, true, [{ ...proposal, task_id: "another" }, { ...proposal, page_slug: "other" },
    { ...proposal, section: "X" }, { ...proposal, base_revision_number: 2 }].map((p, i) => ({ ...p, id: String(i) })));
  expect(preview).not.toHaveBeenCalled();
  update(1, true, [proposal]);
  expect(preview).toHaveBeenCalledWith({ page_slug: "rules", proposal_id: "proposal" });
});

it("uses only the latest observed implementation across design and replay checks", async () => {
  const { getIntentCheck } = setup({ finished: true, turns: [
    { ...turn, answer: answer({ ...discussion, check_ids: ["design", "check"] }) }, theory,
  ] });
  await screen.findByText("● Measured");
  expect(screen.getAllByText("◇ Projected")).toHaveLength(1);
  expect(getIntentCheck).toHaveBeenCalledTimes(2);
  click("Investigate · Review");
  expect(screen.queryByText("● Measured")).toBeNull();
});

it("allows an authorized delivery confirmation after unbinding", async () => {
  const { update, confirmIntentCheck, listIntentChecks } = setup({ scene: "delivery" });
  update(2, false);
  click("View verification evidence");
  click("3 · Findings");
  fireEvent.click(await screen.findByText("Deny"));
  expect(listIntentChecks).toHaveBeenCalledWith("ws", "shop", { clause_id: "clause" }, expect.anything());
  await waitFor(() => expect(confirmIntentCheck).toHaveBeenCalledWith("ws", "shop", "check",
    { action: "deny", input_sha256: "digest" }));
});

it("allows explicit sharing without a check and reports an unsupported session service", async () => {
  const { askWikiAgent } = setup();
  askWikiAgent.mockRejectedValueOnce(new ApiError("Not supported", 400, "Bad Request"));
  click("Investigate · Review");
  fillCard();
  click("Request proposal");
  expect(await screen.findByRole("alert")).toHaveTextContent("Verification unavailable");
  expect(askWikiAgent).toHaveBeenCalledWith("ws", "shop", { ...request, question: "Propose a lasting contract",
    intent_proposal: { binding_epoch: 1, content_markdown: "Shared", reason: "Published" } });
  expect(screen.queryByText("Queued. Awaiting a matching proposal.")).toBeNull();
});

it("requires an explicit C4 clause before sending the shared fields at its revision", async () => {
  const { askWikiAgent } = setup({
    source: { page_slug: "map", component_fqn: "shop.orders", to_revision: 5 },
    turns: [{ ...turn, sources: ["map@v5", "shop.orders"] }],
  });
  click("Investigate · Rule 4");
  fillCard();
  expect(screen.getByText("Request proposal")).toBeDisabled();
  fireEvent.click(await screen.findByText("rules#BR-4"));
  await screen.findByText("Investigate · Rule 4");
  click("Investigate · Rule 4");
  fillCard();
  click("Request proposal");
  await waitFor(() => expect(askWikiAgent).toHaveBeenCalledWith("ws", "shop", expect.objectContaining(request)));
});

it("focuses the first divergent row for a strict prefix after equal non-BMP characters", () => {
  const scenario = discussion.scenarios[0]!;
  renderWithI18n(<Comparison theory={false} discussion={{ ...discussion, scenarios: [
    { ...scenario, values: ["💡", "💡"] },
    { ...scenario, id: "AB", label: "Prefix", values: ["1", "10"] },
  ] }} />);
  expect(screen.getByText("AB · Prefix")).toHaveAttribute("aria-pressed", "true");
});

it("opens a pending proposal from history after a reload and switches to clause delivery checks", async () => {
  const { update, preview, listIntentChecks } = setup();
  update(1, true, [proposal]);
  click("View verification evidence");
  click("5 · Preview and follow up");
  expect(preview).toHaveBeenCalledWith({ page_slug: "rules", proposal_id: "proposal" });
  click("3 · Findings");
  click("Delivery");
  await waitFor(() => expect(listIntentChecks).toHaveBeenCalledWith("ws", "shop", { clause_id: "clause" }, expect.anything()));
  expect(screen.queryByText("Allow once")).toBeNull();
});

it("shows authorized investigation receipts without an Agent citation or private report", async () => {
  const { update, confirmIntentCheck, getIntentCheck, listIntentChecks } = setup({ turns: [{ ...turn, answer: "Still investigating" }] });
  fireEvent.click(await screen.findByText("Awaiting confirmation"));
  expect(listIntentChecks).toHaveBeenCalledWith("ws", "shop", { clause_id: "clause" }, expect.anything());
  click("Allow once");
  await waitFor(() => expect(confirmIntentCheck).toHaveBeenCalledWith("ws", "shop", "check",
    { action: "approve", input_sha256: "digest" }));
  expect(getIntentCheck).not.toHaveBeenCalled();
  update(2, false);
  click("View verification evidence");
  click("3 · Findings");
  await screen.findByText("No platform evidence available.");
  expect(screen.queryByText("Deny")).toBeNull();
});

it("keeps an authorized pending check accessible when a structured answer cites no checks", async () => {
  const { getIntentCheck, listIntentChecks } = setup({ turns: [{ ...turn, answer: answer({ ...discussion, check_ids: [] }) }] });
  fireEvent.click(await screen.findByText("Awaiting confirmation"));
  expect(screen.getByText("Deny")).toBeEnabled();
  expect(listIntentChecks).toHaveBeenCalledWith("ws", "shop", { task_id: "t" }, expect.anything());
  expect(getIntentCheck).not.toHaveBeenCalled();
});

it("does not expose another investigation without platform confirmation rights", async () => {
  const { getIntentCheck } = setup({ turns: [], canConfirm: false });
  click("View verification evidence");
  click("3 · Findings");
  await screen.findByText("No platform evidence available.");
  expect(screen.queryByText("Awaiting confirmation")).toBeNull();
  expect(getIntentCheck).not.toHaveBeenCalled();
});

it("matches a draft by its exact base source without treating it as a published target", () => {
  const source = { page_slug: "rules", section: "BR-4", base_revision_number: 3, draft_markdown: "Draft" };
  const { listIntentChecks, preview } = setup({ source, turns: [
    { ...theory, sources: ["rules#BR-5@v3"] }, { ...theory, sources: ["rules#BR-4@v2"] }, turn,
  ] });
  expect(screen.getByText("What changes?")).toBeInTheDocument();
  expect(screen.getByText("Switch at approval?")).toBeInTheDocument();
  expect(screen.queryByText("Investigate · Review")).toBeNull();
  click("Investigate · Rule 4");
  fillCard();
  expect(screen.getByText("Request proposal")).toBeDisabled();
  click("5 · Preview and follow up");
  expect(preview).not.toHaveBeenCalled();
  expect(listIntentChecks).not.toHaveBeenCalled();
});
