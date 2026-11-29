// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import type { SkillFolder, SkillFolderTree } from "@multica/core/api/schemas";
import { renderWithI18n } from "../../test/i18n";
import {
  SkillFolderFormDialog,
  SkillFolderDeleteDialog,
  SkillFolderMoveDialog,
} from "./skill-folder-dialogs";

const apiMock = vi.hoisted(() => ({
  createSkillFolder: vi.fn(),
  updateSkillFolder: vi.fn(),
  deleteSkillFolder: vi.fn(),
}));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));
vi.mock("@multica/core/skills/package-queries", () => ({
  invalidateSkillPackageQueries: vi.fn(),
}));

const custom: SkillFolder = {
  id: "custom",
  workspace_id: "ws-1",
  parent_id: null,
  name: "Custom",
  package_id: null,
  package_path: null,
  created_at: "",
  updated_at: "",
};
const other: SkillFolder = { ...custom, id: "other", name: "Other" };
const tree: SkillFolderTree = { folders: [custom, other], placements: [], packages: [] };

function renderDialog(ui: React.ReactElement, locale?: "zh-Hans") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>, { locale });
}

function renderCreate() {
  return renderDialog(
    <SkillFolderFormDialog
      wsId="ws-1"
      state={{ mode: "create", parentId: "custom" }}
      onClose={vi.fn()}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.createSkillFolder.mockResolvedValue({ id: "new" });
  apiMock.updateSkillFolder.mockResolvedValue({ id: "custom" });
  apiMock.deleteSkillFolder.mockResolvedValue({ deleted: true });
});

describe("Skill folder dialog adapters", () => {
  it("uses snake_case create and move payloads", async () => {
    const first = renderCreate();
    await userEvent.type(screen.getByLabelText("Name"), "Research");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(apiMock.createSkillFolder).toHaveBeenCalledWith("ws-1", {
        name: "Research",
        parent_id: "custom",
      }),
    );
    first.unmount();

    renderDialog(
      <SkillFolderMoveDialog wsId="ws-1" tree={tree} folder={custom} onClose={vi.fn()} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Other" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.updateSkillFolder).toHaveBeenCalledWith("ws-1", "custom", {
        parent_id: "other",
      }),
    );
  });

  it("deletes through the Skill folder endpoint", async () => {
    renderDialog(
      <SkillFolderDeleteDialog
        wsId="ws-1"
        folder={custom}
        onDeleted={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(apiMock.deleteSkillFolder).toHaveBeenCalledWith("ws-1", "custom"));
  });

  it("enforces the 255-byte UTF-8 name limit before the API", async () => {
    renderCreate();
    await userEvent.type(screen.getByLabelText("Name"), "文".repeat(86));
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("1–255 bytes");
    expect(apiMock.createSkillFolder).not.toHaveBeenCalled();
  });

  it.each([
    ["managed_folder", "Managed package folders follow the package and can't be changed here."],
    ["preview_stale", "The folder tree changed. The list was refreshed — try again."],
    ["permission_changed", "Your permissions changed. The list was refreshed — try again."],
  ])("localizes Skill-only %s failures", async (code, expected) => {
    apiMock.createSkillFolder.mockRejectedValue(
      new ApiError(`raw ${code}`, 409, "Conflict", { code, error: `raw ${code}` }),
    );
    renderCreate();
    await userEvent.type(screen.getByLabelText("Name"), "Research");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.queryByText(`raw ${code}`)).toBeNull();
  });

  it("renders translated shared errors through the domain adapter", async () => {
    apiMock.createSkillFolder.mockRejectedValue(
      new ApiError("raw conflict", 409, "Conflict", {
        code: "name_conflict",
        error: "raw conflict",
      }),
    );
    renderDialog(
      <SkillFolderFormDialog
        wsId="ws-1"
        state={{ mode: "create", parentId: null }}
        onClose={vi.fn()}
      />,
      "zh-Hans",
    );
    await userEvent.type(screen.getByLabelText("名称"), "Research");
    await userEvent.click(screen.getByRole("button", { name: "创建" }));
    expect(await screen.findByText("目标位置已存在同名文件夹，请换一个名称。")).toBeTruthy();
    expect(screen.queryByText("raw conflict")).toBeNull();
  });
});
