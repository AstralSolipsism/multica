import { expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, setApiInstance } from "@multica/core/api";
import { projectKeys } from "@multica/core/projects/queries";
import type { ApiClient } from "@multica/core/api/client";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { renderWithI18n } from "../../../test/i18n";
import { ClauseSelection, ClauseVersions, draftClauseKeys } from "./engineering-baseline-clause-panel";

it("shows only current explicit Wiki keys, including indented and Unicode headings", () => {
  const keys = draftClauseKeys([
    "---", "title: Rules", "# [META-1] hidden", "---",
    "   ## [BR-1] One", "### [条款_2-乙] Two", "## [WIP - Draft]",
    "## [BR-]", "## [BR-" + "x".repeat(65) + "]", "~~~", "# [CODE-1]", "~~~",
  ].join("\n"));
  expect([...keys]).toEqual(["BR-1", "条款_2-乙"]);
  const { container } = renderWithI18n(
    <ClauseSelection keys={keys} selected={["BR-1", "REMOVED-1"]} onSelect={() => {}} kind="" onKind={() => {}} />,
    { locale: "zh-Hans" },
  );
  expect(container.textContent).not.toContain("REMOVED-1");
  expect(container.querySelectorAll('[aria-checked="true"]')).toHaveLength(1);
});

it("refreshes an open clause panel after disable and re-enable without retrying the conflict", async () => {
  const client = new QueryClient();
  const listWikiClauses = vi.fn().mockResolvedValue([{ id: "c", clause_key: "BR-4", versions: [] }]);
  setApiInstance({ listWikiClauses } as unknown as ApiClient);
  renderWithI18n(<WorkspaceSlugProvider slug="example"><QueryClientProvider client={client}>
    <ClauseVersions wsId="ws" projectId="shop" page="rules" />
  </QueryClientProvider></WorkspaceSlugProvider>);
  fireEvent.click(await screen.findByRole("button", { name: name => name.includes("Clause versions") }));
  expect(await screen.findByText("BR-4")).toBeVisible();
  const refresh = () => client.invalidateQueries({ queryKey: projectKeys.wikiClauses("ws", "shop") });
  listWikiClauses.mockRejectedValueOnce(new ApiError("disabled", 409, "Conflict", { code: "engineering_disabled" }));
  await act(refresh);
  expect(await screen.findByText("Engineering is not enabled")).toBeVisible();
  expect(screen.queryByText("BR-4")).toBeNull();
  await act(refresh);
  expect(await screen.findByText("BR-4")).toBeVisible();
  expect(listWikiClauses).toHaveBeenCalledTimes(3);
});

it("only lets a decider confirm the saved pending version and blocks unfinished automatic changes", async () => {
  const activateWikiClause = vi.fn();
  const pending = {
    id: "v2", version_state: "approved_pending", revision_number: 2,
    applies_to_scope: { kind: "new_issues" }, activation_rule: "manual_decider",
  };
  const clause = { id: "c", clause_key: "BR-4", approved_pending: pending, versions: [] };
  setApiInstance({
    activateWikiClause,
    listWikiClauses: async () => [
      { ...clause, can_decide: true },
      { ...clause, id: "c2", clause_key: "BR-5", can_decide: false },
      { ...clause, id: "c3", clause_key: "BR-6", can_decide: true, approved_pending: {
        ...pending, activation_rule: "on_bound_issues_done",
        applies_to_scope: { kind: "bound_issues", issue_ids: ["A", "C"], required_issue_ids: ["A", "C"] },
        activation_progress: { done: 1, changes: 1, bound_issue_done: { A: true }, missing: 1, can_activate: false },
      } },
    ],
  } as unknown as ApiClient);
  renderWithI18n(<WorkspaceSlugProvider slug="example"><QueryClientProvider client={new QueryClient()}>
    <ClauseVersions wsId="ws" projectId="shop" page="rules" />
  </QueryClientProvider></WorkspaceSlugProvider>);
  fireEvent.click(await screen.findByRole("button", { name: name => name.includes("Clause versions") }));
  await screen.findByText("Applicable changes completed · 1 / 2");
  expect(screen.getByText("No change bound to this version").parentElement).toHaveTextContent("C");
  fireEvent.click(screen.getByRole("button", { name: "Activate" }));
  const dialog = await screen.findByRole("alertdialog", { name: "BR-4 · v2" });
  expect(activateWikiClause).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Activate" }));
  await waitFor(() => expect(activateWikiClause).toHaveBeenCalledWith("ws", "shop", "c", "v2"));
});
