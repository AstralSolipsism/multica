import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import { ApiClient } from "@multica/core/api/client";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { NavigationProvider } from "../../../navigation";
import { renderWithI18n } from "../../../test/i18n";
import { ImpactPreviewDrawer } from "./engineering-impact-preview-drawer";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
afterEach(() => vi.unstubAllGlobals());

it("requires confirmation again and submits only the selected undelivered reminder", async () => {
  const actions = ["first", "second"].map(id => ({
    idempotency_key: id, action_kind: "notify_in_flight", ref: "BR-4", issue_id: id, binding_id: id,
  }));
  const receipt = {
    idempotency_key: "first", action_kind: "notify_in_flight", target_issue_id: "first",
    identifier: "EX-1", comment_id: "reply", replayed: false, status: "applied",
  };
  const missed = {
    action_index: 1, idempotency_key: "second", action_kind: "notify_in_flight", target_issue_id: "second",
    identifier: "EX-2", status: "undelivered", reason: "no_thread", recovery_action: "open_or_reopen_discussion_then_retry",
  };
  const plans: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/impact-apply")) {
      plans.push(JSON.parse(String(init.body)));
      if (plans.length === 2) {
        // The retry has one result, but it belongs to a different action.
        const stale = { ...missed, action_index: 0, idempotency_key: "first", target_issue_id: "first", identifier: "EX-1" };
        return Response.json({ results: [], skipped: 1, no_thread: 1, skipped_actions: [stale] });
      }
      return Response.json({ results: [receipt], skipped: 1, no_thread: 1, skipped_actions: [missed] });
    }
    if (!url.endsWith("/impact-preview")) return Response.json({ statuses: [] });
    return Response.json({
      page_slug: "rules", from_revision: 1, to_revision: 2, source_revision_id: "new", basis_revision_id: "old",
      actions: actions.slice(plans.length), recorded_actions: plans.length ? [receipt] : [], outcome: "affected",
      semantic_changes: [], historical_issues: [], existing_implementations: [], verification_entries: [],
      uncertainties: { restricted_cross_project_count: 0, pagination_truncated: false },
      in_flight_issues: actions.map((a, i) => ({
        issue_id: a.issue_id, identifier: "EX-" + (i + 1), title: a.issue_id, status: "in_progress", status_category: "started",
        links: [{ path: ["rules#BR-4"], origin: "clause_binding", binding_id: a.binding_id }],
      })),
    });
  });
  setApiInstance(new ApiClient("https://example.test"));
  renderWithI18n(<QueryClientProvider client={new QueryClient()}>
    <WorkspaceSlugProvider slug="shop">
      <NavigationProvider value={{ push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/shop", searchParams: new URLSearchParams(), hash: "", getShareableUrl: path => path }}>
        <ImpactPreviewDrawer projectId="project" request={{ page_slug: "rules", from_revision: 1, to_revision: 2 }} />
      </NavigationProvider>
    </WorkspaceSlugProvider>
  </QueryClientProvider>);
  const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
  await click("Preview impact");
  for (const box of await screen.findAllByRole("checkbox")) fireEvent.click(box);
  await click("Review actions");
  await click("Confirm and apply");
  expect((await screen.findByRole("link", { name: "Open EX-2" })).getAttribute("href")).toBe("/shop/issues/EX-2");
  expect(screen.getByRole("link", { name: "EX-1" }).getAttribute("href")).toBe("/shop/issues/EX-1#comment-reply");
  await click("Retry reminder");
  expect(plans).toHaveLength(1);
  await click("Confirm and apply");
  await waitFor(() => expect(plans[1]).toEqual({
    basis_revision_id: "old", source_revision_id: "new", actions: [{ idempotency_key: "second" }],
  }));
  await screen.findByRole("alert");
  expect(screen.queryByRole("link", { name: "Open EX-1" })).toBeNull();
});
