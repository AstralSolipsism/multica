// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillSummary } from "@multica/core/types";
import type { SkillFolderTree } from "@multica/core/api/schemas";
import { renderWithI18n } from "../../test/i18n";
import type { SkillRow } from "./skill-list-filter";
import { MoveSkillsDialog } from "./move-skills-dialog";

const apiMock = vi.hoisted(() => ({ setSkillPlacement: vi.fn() }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@multica/core/skills/package-queries", () => ({
  invalidateSkillPackageQueries: vi.fn(),
}));

const tree: SkillFolderTree = {
  folders: [
    {
      id: "custom",
      workspace_id: "ws-1",
      parent_id: null,
      name: "Custom",
      package_id: null,
      package_path: null,
      created_at: "",
      updated_at: "",
    },
    {
      id: "pkg-root",
      workspace_id: "ws-1",
      parent_id: null,
      name: "o/r",
      package_id: "p1",
      package_path: "",
      created_at: "",
      updated_at: "",
    },
    {
      id: "managed",
      workspace_id: "ws-1",
      parent_id: "pkg-root",
      name: "deep",
      package_id: "p1",
      package_path: "deep",
      created_at: "",
      updated_at: "",
    },
  ],
  placements: [],
  packages: [],
};

function makeRow(id: string): SkillRow {
  const skill: SkillSummary = {
    id,
    workspace_id: "ws-1",
    name: id,
    description: "",
    config: {},
    created_by: "u1",
    created_at: "",
    updated_at: "",
  };
  return { skill, agents: [], creator: null, runtime: null, originType: "manual", canEdit: true };
}

function renderDialog(rows: SkillRow[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(
    <QueryClientProvider client={qc}>
      <MoveSkillsDialog wsId="ws-1" tree={tree} rows={rows} open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.setSkillPlacement.mockResolvedValue({ updated: true });
});

describe("MoveSkillsDialog adapter", () => {
  it("offers custom folders only, never package roots or managed internals", async () => {
    renderDialog([makeRow("s1")]);
    expect(await screen.findByText("Custom")).toBeTruthy();
    expect(screen.getByText("Root")).toBeTruthy();
    expect(screen.queryByText("o/r")).toBeNull();
    expect(screen.queryByText("deep")).toBeNull();
  });

  it("uses the Skill placement payload and clears it for Root", async () => {
    const first = renderDialog([makeRow("s1")]);
    await userEvent.click(await screen.findByText("Custom"));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.setSkillPlacement).toHaveBeenCalledWith("ws-1", "s1", "custom"),
    );
    first.unmount();

    renderDialog([makeRow("s2")]);
    await userEvent.click(await screen.findByText("Root"));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.setSkillPlacement).toHaveBeenCalledWith("ws-1", "s2", ""),
    );
  });
});
