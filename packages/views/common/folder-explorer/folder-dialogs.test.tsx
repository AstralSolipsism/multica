// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  FolderDeleteDialog,
  FolderFormDialog,
  FolderMoveDialog,
  MoveEntitiesDialog,
  folderErrorMessage,
  type FolderExplorerFolder,
} from ".";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const folders: FolderExplorerFolder[] = [
  { id: "a", parentId: null, name: "Alpha", managed: false },
  { id: "b", parentId: "a", name: "Beta", managed: false },
];

const formCopy = {
  createTitle: "New folder",
  renameTitle: "Rename folder",
  nameLabel: "Name",
  namePlaceholder: "Folder name",
  cancel: "Cancel",
  saving: "Saving",
  create: "Create",
  save: "Save",
  unconfirmed: "Unconfirmed",
};

const errorCopy = {
  nameConflict: "localized conflict",
  folderCycle: "localized cycle",
  invalidName: "localized name",
  forbidden: "localized forbidden",
  notFound: "localized missing",
};

beforeEach(() => vi.clearAllMocks());

describe("FolderFormDialog", () => {
  it("creates and renames through the injected mutation", async () => {
    const onSave = vi.fn().mockResolvedValue({ id: "new" });
    const onSettled = vi.fn().mockResolvedValue(undefined);
    const onCreated = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <FolderFormDialog
        state={{ mode: "create", parentId: "a" }}
        inputId="folder-name"
        copy={formCopy}
        onSave={onSave}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onCreated={onCreated}
        onClose={onClose}
      />,
    );
    await userEvent.type(screen.getByLabelText("Name"), "  Research  ");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSave).toHaveBeenCalledWith("Research");
    expect(onCreated).toHaveBeenCalledWith("a");
    expect(onSettled).toHaveBeenCalled();
    unmount();

    render(
      <FolderFormDialog
        state={{ mode: "rename", folder: folders[0]! }}
        inputId="folder-name"
        copy={formCopy}
        onSave={onSave}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onClose={onClose}
      />,
    );
    const input = screen.getByLabelText("Name");
    expect(input).toHaveValue("Alpha");
    await userEvent.clear(input);
    await userEvent.type(input, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("Renamed"));
  });

  it("keeps unconfirmed and failed writes open and refreshes after both", async () => {
    const onSave = vi.fn().mockResolvedValue(null);
    const onSettled = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const { unmount } = render(
      <FolderFormDialog
        state={{ mode: "create", parentId: null }}
        inputId="folder-name"
        copy={formCopy}
        onSave={onSave}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onClose={onClose}
      />,
    );
    await userEvent.type(screen.getByLabelText("Name"), "Ghost");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unconfirmed");
    expect(onSettled).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    unmount();

    onSave.mockRejectedValue(new Error("raw server text"));
    render(
      <FolderFormDialog
        state={{ mode: "create", parentId: null }}
        inputId="folder-name"
        copy={formCopy}
        onSave={onSave}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onClose={onClose}
      />,
    );
    await userEvent.type(screen.getByLabelText("Name"), "Ghost");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Failed");
    expect(screen.queryByText("raw server text")).toBeNull();
    expect(onSettled).toHaveBeenCalledTimes(2);
  });
});

describe("folderErrorMessage", () => {
  it.each([
    ["name_conflict", "localized conflict"],
    ["folder_cycle", "localized cycle"],
    ["invalid_name", "localized name"],
    ["forbidden", "localized forbidden"],
    ["not_found", "localized missing"],
  ])("maps %s to shared copy", (code, expected) => {
    expect(folderErrorMessage(code, errorCopy, "Fallback")).toBe(expected);
  });

  it("supports domain codes and a generic fallback", () => {
    expect(
      folderErrorMessage("managed_folder", errorCopy, "Fallback", (code) =>
        code === "managed_folder" ? "Managed" : undefined,
      ),
    ).toBe("Managed");
    expect(folderErrorMessage(undefined, errorCopy, "Fallback")).toBe("Fallback");
  });
});

describe("FolderMoveDialog", () => {
  const copy = {
    title: "Move folder",
    description: "Choose a destination",
    rootOption: "Root",
    cancel: "Cancel",
    moving: "Moving",
    confirm: "Move",
    unconfirmed: "Unconfirmed",
  };

  it("moves to Root or a full-path destination", async () => {
    const onMove = vi.fn().mockResolvedValue({ id: "b" });
    const onSettled = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const { unmount } = render(
      <FolderMoveDialog
        folders={folders}
        destinations={[folders[0]!]}
        copy={copy}
        onMove={onMove}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onMove).toHaveBeenCalledWith("a");
    expect(onSettled).toHaveBeenCalled();
    unmount();

    render(
      <FolderMoveDialog
        folders={folders}
        destinations={[folders[0]!]}
        copy={copy}
        onMove={onMove}
        onSettled={onSettled}
        errorMessage={() => "Failed"}
        onClose={onClose}
      />,
    );
    const root = screen.getByRole("button", { name: "Root" });
    expect(root).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(onMove).toHaveBeenCalledWith(""));
  });

  it("keeps an unreadable move open", async () => {
    render(
      <FolderMoveDialog
        folders={folders}
        destinations={[]}
        copy={copy}
        onMove={vi.fn().mockResolvedValue(null)}
        onSettled={vi.fn()}
        errorMessage={() => "Failed"}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unconfirmed");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("FolderDeleteDialog", () => {
  const copy = {
    title: "Delete folder",
    description: "Contents move up; nothing else is deleted.",
    cancel: "Cancel",
    deleting: "Deleting",
    confirm: "Delete",
    unconfirmed: "Unconfirmed",
  };

  it("confirms deletion and preserves unreadable-result semantics", async () => {
    const onDelete = vi.fn().mockResolvedValue({ deleted: true });
    const onDeleted = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <FolderDeleteDialog
        copy={copy}
        onDelete={onDelete}
        onSettled={vi.fn()}
        errorMessage={() => "Failed"}
        onDeleted={onDeleted}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    unmount();

    onDelete.mockResolvedValue(null);
    render(
      <FolderDeleteDialog
        copy={copy}
        onDelete={onDelete}
        onSettled={vi.fn()}
        errorMessage={() => "Failed"}
        onDeleted={onDeleted}
        onClose={onClose}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unconfirmed");
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });
});

describe("MoveEntitiesDialog", () => {
  const copy = {
    title: "Move entries",
    destination: "Destination",
    rootOption: "Root",
    cancel: "Cancel",
    moving: "Moving",
    confirm: "Move",
  };
  const messages = {
    success: (count: number) => `Moved ${count}`,
    unconfirmed: ({ done, total, count }: { done: number; total: number; count: number }) =>
      `${done}/${total}; ${count} unconfirmed`,
    partial: ({ done, total }: { done: number; total: number }) => `${done}/${total} failed`,
    failed: () => "All failed",
  };

  function renderMove(onMoveEntity: Mock, onMoved = vi.fn()) {
    const onOpenChange = vi.fn();
    const onSettled = vi.fn().mockResolvedValue(undefined);
    render(
      <MoveEntitiesDialog
        entities={[{ id: "one" }, { id: "two" }]}
        folders={folders}
        destinations={[folders[0]!]}
        copy={copy}
        messages={messages}
        open
        onOpenChange={onOpenChange}
        onMoveEntity={onMoveEntity}
        onSettled={onSettled}
        onMoved={onMoved}
      />,
    );
    return { onMoved, onOpenChange, onSettled };
  }

  it("moves sequentially, reports success, and clears selection only on full success", async () => {
    const onMoveEntity = vi.fn().mockResolvedValue({ updated: true });
    const { onMoved, onOpenChange, onSettled } = renderMove(onMoveEntity);
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(onMoved).toHaveBeenCalled());
    expect(onMoveEntity).toHaveBeenCalledTimes(2);
    expect(onMoveEntity).toHaveBeenNthCalledWith(1, { id: "one" }, "a");
    expect(onMoveEntity).toHaveBeenNthCalledWith(2, { id: "two" }, "a");
    expect(onSettled).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Moved 2");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("uses an empty target for Root", async () => {
    const onMoveEntity = vi.fn().mockResolvedValue({ updated: true });
    renderMove(onMoveEntity);
    await userEvent.click(screen.getByRole("button", { name: "Root" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(onMoveEntity).toHaveBeenCalledWith({ id: "one" }, ""));
  });

  it("reports a partial failure without claiming success", async () => {
    const onMoveEntity = vi.fn()
      .mockResolvedValueOnce({ updated: true })
      .mockRejectedValueOnce(new Error("no"));
    const partial = renderMove(onMoveEntity);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("1/2 failed"));
    expect(partial.onMoved).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports mixed confirmed and unconfirmed writes without success", async () => {
    const onMoveEntity = vi.fn()
      .mockResolvedValueOnce({ updated: true })
      .mockResolvedValueOnce(null);
    const unconfirmed = renderMove(onMoveEntity);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("1/2; 1 unconfirmed"));
    expect(unconfirmed.onMoved).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("uses the total-failure message when no entity moves", async () => {
    const onMoveEntity = vi.fn().mockRejectedValue(new Error("no"));
    const failed = renderMove(onMoveEntity);
    await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
    await userEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("All failed"));
    expect(failed.onMoved).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
