import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, screen } from "@testing-library/react";
import { Toaster } from "sonner";
import { expect, it } from "vitest";
import { issueWriteMutationKey } from "@multica/core/issues/mutations";
import { renderWithI18n } from "../../test/i18n";
import { ReleaseWarnings } from "./issue-engineering";

it("only shows warnings for single and batch writes in the active workspace", async () => {
  renderWithI18n(<ReleaseWarnings workspaceId="ws" />).unmount();
  const qc = new QueryClient();
  const view = (workspaceId?: string) => (
    <QueryClientProvider client={qc}>
      <ReleaseWarnings workspaceId={workspaceId} />
      <Toaster />
    </QueryClientProvider>
  );
  const { rerender } = renderWithI18n(view());
  const write = (workspace: string, data: unknown) => act(async () => {
    await qc.getMutationCache().build(qc, {
      mutationKey: issueWriteMutationKey(workspace),
      mutationFn: async () => data,
    }).execute(undefined);
  });
  const release_check = {
    release_gate_mode: "warn", allowed: true, platform_merge_boundary_notice: "",
    missing_items: [{ code: "open_question", detail: "Pending.", recovery_action: "Answer it." }],
  };
  await write("ws", { identifier: "OL-1", release_check });
  rerender(view("ws"));
  await write("other", { identifier: "OL-2", release_check });
  await write("ws", { identifier: "OL-3", release_check });
  await write("ws", { results: [
    { identifier: "OL-4", release_check: { ...release_check, release_gate_mode: "observe" } },
    { identifier: "OL-5", release_check },
  ] });
  expect(await screen.findByText("OL-3 Pending. Answer it.")).toBeInTheDocument();
  expect(await screen.findByText("OL-5 Pending. Answer it.")).toBeInTheDocument();
  expect(screen.getAllByText("Pending. Answer it.", { exact: false })).toHaveLength(2);
});
