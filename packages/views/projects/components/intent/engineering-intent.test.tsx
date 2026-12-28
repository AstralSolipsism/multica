import { expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance, type ApiClient } from "@multica/core/api";
import type { WikiProposal } from "@multica/core/projects/queries";
import { renderWithI18n } from "../../../test/i18n";
import { EngineeringIntent } from "./engineering-intent";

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

function setup(finished = false) {
  const client = new QueryClient();
  const askWikiAgent = vi.fn(async () => ({ task_id: "task" }));
  const preview = vi.fn(() => <button>Preview</button>);
  const receipt = { check_id: "check", phase: finished ? "finished" : "pending_confirmation", can_confirm: !finished,
    input_sha256: "digest", scene: "investigation" };
  const listIntentChecks = vi.fn(async () => ({ items: [receipt] }));
  const confirmIntentCheck = vi.fn(async () => receipt);
  const getIntentCheck = vi.fn(async () => ({ receipt, contract: { origin: { ...request, revision_number: 3 } }, validity: [],
    results: finished ? [{ id: "result", attempt: 1, findings: [
      { source: "observed", lane: "implementation", policy: "wait", status: "in_scope_pass" },
      { source: "injected", lane: "implementation", policy: "now", status: "mismatch" },
    ] }] : [] }));
  setApiInstance({ askWikiAgent, listIntentChecks, getIntentCheck, confirmIntentCheck,
    getIntentModel: async () => ({ origin: { clause_id: "clause" } }),
  } as unknown as ApiClient);
  const view = (epoch: number, bound = true, proposals: WikiProposal[] = [], viewer = "me") =>
    <QueryClientProvider client={client}>
      <EngineeringIntent scope={{ wsId: "ws", projectId: "shop", viewer, epoch }} bound={bound}
        leads={[{ id: "t", discussion }, { id: "other", discussion: { ...discussion, sources: ["Review"],
          question: "Wake again?", check_ids: [], scenarios: [{ id: "wave", label: "Second batch", source: "discussion_only", values: [0, 1] }] } }]}
        request={request} proposals={proposals} preview={preview} refresh={vi.fn()} discuss={vi.fn()} />
    </QueryClientProvider>;
  const { rerender } = renderWithI18n(view(1));
  return { update: (...args: Parameters<typeof view>) => rerender(view(...args)),
    askWikiAgent, preview, confirmIntentCheck, getIntentCheck, listIntentChecks };
}

function click(text: string) { fireEvent.click(screen.getByText(text)); }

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
  click("Propose a lasting contract");
  const [body, reason] = screen.getAllByRole("textbox");
  fireEvent.change(body!, { target: { value: "Shared" } });
  fireEvent.change(reason!, { target: { value: "💡".repeat(501) } });
  expect(screen.getByText("Request proposal")).toBeDisabled();
  fireEvent.change(reason!, { target: { value: "Published" } });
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

it("labels only a policy with a matching platform observation as measured", async () => {
  const { getIntentCheck } = setup(true);
  await screen.findByText("● Measured");
  expect(screen.getAllByText("◇ Projected")).toHaveLength(1);
  expect(getIntentCheck).toHaveBeenCalledOnce();
  click("Investigate · Review");
  expect(screen.queryByText("● Measured")).toBeNull();
});
