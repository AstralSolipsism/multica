// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { setCurrentWorkspace } from "@multica/core/platform";
import { renderWithI18n } from "../../test/i18n";

const mockImportSkillParsed = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", async () => ({
  ...await vi.importActual<Record<string, unknown>>("@multica/core/api"),
  api: {
    importSkillParsed: (...args: unknown[]) => mockImportSkillParsed(...args),
  },
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CreateSkillDialog } from "./create-skill-dialog";

describe("CreateSkillDialog URL import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCurrentWorkspace("workspace-a", "ws-1");
  });
  afterEach(() => {
    cleanup();
    setCurrentWorkspace(null, null);
  });

  it("pins URL imports to the current workspace", async () => {
    mockImportSkillParsed.mockResolvedValue({
      id: "skill-1",
      workspace_id: "ws-1",
      name: "review-helper",
      description: "Reviews code changes",
      content: "# Review Helper",
      config: {},
      files: [],
      created_by: "user-1",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });
    const onCreated = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <CreateSkillDialog onClose={vi.fn()} onCreated={onCreated} method="url" />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Skill URL"), {
      target: { value: "https://github.com/owner/repo" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Import$/i }));

    await waitFor(() => {
      expect(mockImportSkillParsed).toHaveBeenCalledWith("ws-1", {
        url: "https://github.com/owner/repo",
      });
      expect(onCreated).toHaveBeenCalled();
    });
    queryClient.clear();
  });
});
