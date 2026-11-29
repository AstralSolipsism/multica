// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent } from "@multica/core/types";
import { toast } from "sonner";
import { renderWithI18n } from "../../test/i18n";
import type { FolderExplorerFolder } from "../../common/folder-explorer";
import {
  AgentFolderFormDialog,
  AgentFolderDeleteDialog,
  AgentFolderMoveDialog,
  MoveAgentsDialog,
} from "./agent-folder-dialogs";

const apiMock = vi.hoisted(() => ({
  createAgentFolder: vi.fn(),
  updateAgentFolder: vi.fn(),
  deleteAgentFolder: vi.fn(),
  setAgentPlacement: vi.fn(),
  setAgentSquadPlacement: vi.fn(),
}));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/api")>()),
  api: apiMock,
}));
vi.mock("@multica/core/agents/folder-queries", () => ({
  invalidateAgentFolderQueries: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const folders: FolderExplorerFolder[] = [
  { id: "custom", parentId: null, name: "Custom", managed: false },
  { id: "squad", parentId: null, name: "Squad", managed: true },
];

function renderDialog(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.createAgentFolder.mockResolvedValue({ id: "new" });
  apiMock.updateAgentFolder.mockResolvedValue({ id: "custom" });
  apiMock.deleteAgentFolder.mockResolvedValue({ deleted: true });
  apiMock.setAgentPlacement.mockResolvedValue({ updated: true });
  apiMock.setAgentSquadPlacement.mockResolvedValue({ updated: true });
});

describe("Agent folder dialog adapters", () => {
  it("uses camelCase create, rename, and custom-folder move payloads", async () => {
    const first = renderDialog(
      <AgentFolderFormDialog
        wsId="ws-1"
        state={{ mode: "create", parentId: "custom" }}
        onClose={vi.fn()}
      />,
    );
    await userEvent.type(screen.getByLabelText("Name"), "Research");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(apiMock.createAgentFolder).toHaveBeenCalledWith("ws-1", {
        name: "Research",
        parentId: "custom",
      }),
    );
    first.unmount();

    const rename = renderDialog(
      <AgentFolderFormDialog
        wsId="ws-1"
        state={{ mode: "rename", folder: folders[0]! }}
        onClose={vi.fn()}
      />,
    );
    const input = screen.getByLabelText("Name");
    await userEvent.clear(input);
    await userEvent.type(input, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(apiMock.updateAgentFolder).toHaveBeenCalledWith("ws-1", "custom", { name: "Renamed" }),
    );
    rename.unmount();

    renderDialog(
      <AgentFolderMoveDialog
        wsId="ws-1"
        folders={folders}
        destinations={[folders[0]!]}
        folder={folders[0]!}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.updateAgentFolder).toHaveBeenCalledWith("ws-1", "custom", { parentId: "" }),
    );
  });

  it("deletes through the Agent folder endpoint", async () => {
    renderDialog(
      <AgentFolderDeleteDialog
        wsId="ws-1"
        folder={folders[0]!}
        onDeleted={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(apiMock.deleteAgentFolder).toHaveBeenCalledWith("ws-1", "custom"));
  });

  it("uses squad placement for managed folder moves", async () => {
    renderDialog(
      <AgentFolderMoveDialog
        wsId="ws-1"
        folders={folders}
        destinations={[folders[0]!]}
        folder={folders[1]!}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Custom" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(apiMock.setAgentSquadPlacement).toHaveBeenCalledWith("ws-1", "squad", "custom"),
    );
    expect(apiMock.updateAgentFolder).not.toHaveBeenCalled();
  });

  it("keeps place-variant wording, squad notes, and result copy", async () => {
    const onMoved = vi.fn();
    renderDialog(
      <MoveAgentsDialog
        wsId="ws-1"
        folders={folders}
        destinations={[folders[0]!]}
        agents={[{ id: "a1" } as Agent]}
        hasSquadMembers
        variant="place"
        open
        onOpenChange={vi.fn()}
        onMoved={onMoved}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(
      screen.getByText("Squad members stay in their squad folders; this only sets their custom folder placement."),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Place" }));
    await waitFor(() =>
      expect(apiMock.setAgentPlacement).toHaveBeenCalledWith("ws-1", "a1", "custom"),
    );
    expect(toast.success).toHaveBeenCalledWith("Agent placed.");
    expect(onMoved).toHaveBeenCalled();
  });

  it("explains Root for squad members and clears only custom placement", async () => {
    renderDialog(
      <MoveAgentsDialog
        wsId="ws-1"
        folders={folders}
        destinations={[folders[0]!]}
        agents={[{ id: "a1" } as Agent]}
        hasSquadMembers
        variant="move"
        open
        onOpenChange={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Root" }));
    expect(
      screen.getByText("Squad members stay in their squad folders. Without a placement they appear only there, not at the root."),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(apiMock.setAgentPlacement).toHaveBeenCalledWith("ws-1", "a1", ""));
  });
});
