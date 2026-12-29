import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { buildWikiLinkIndex } from "@multica/core/projects/wikilink-resolution";
import { renderWithI18n } from "../../../test/i18n";
import { WikiEditor, type WikiEditorProps } from "./engineering-baseline-editor";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("../../../rich-content/rich-code-block", () => ({
  isRichFenceLanguage: () => false,
  shouldUpgradeFence: () => false,
  RichFenceBlock: () => null,
  CodeBlockShell: ({ children }: { children?: React.ReactNode }) => <pre>{children}</pre>,
  StaticCodeBody: ({ body }: { body: string }) => <code>{body}</code>,
}));
vi.mock("../../../issues/hooks", () => ({ useResolveIssueIdentifier: () => null }));

const uploadProjectWikiAttachment = vi.fn();
const onAttachmentUploaded = vi.fn();

function renderEditor(overrides: Partial<WikiEditorProps> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <WikiEditor
        scope="page"
        baseRevisionNumber={1}
        initialMarkdown=""
        saving={false}
        actorName={() => "Actor"}
        onSave={async () => ({ status: "saved" })}
        fetchCurrentContent={async () => ""}
        linkIndex={buildWikiLinkIndex([])}
        pageSlug="page"
        onNavigate={() => {}}
        onCancel={() => {}}
        pageId="page-id"
        onAttachmentUploaded={onAttachmentUploaded}
        {...overrides}
      />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  uploadProjectWikiAttachment.mockReset();
  uploadProjectWikiAttachment.mockImplementation(async (_ws, file: File) => ({ filename: file.name }));
  onAttachmentUploaded.mockReset();
  setApiInstance({ uploadProjectWikiAttachment } as unknown as ApiClient);
});

describe("WikiEditor attachments", () => {
  it("uploads selected image and HTML files and inserts their references", async () => {
    renderEditor();
    const input = document.querySelector<HTMLInputElement>("[data-wiki-attachment-input]")!;
    const image = new File(["image"], "diagram.png", { type: "image/png" });
    const html = new File(["<p>canvas</p>"], "canvas.html", { type: "text/html" });
    fireEvent.change(input, { target: { files: [image, html] } });
    await waitFor(() => expect(screen.getByTestId("wiki-editor-source")).toHaveValue("![[diagram.png]]\n```html src=\"canvas.html\" title=\"canvas\"\nInteractive canvas attached.\n```\n"));
    expect(uploadProjectWikiAttachment).toHaveBeenCalledTimes(2);
    expect(uploadProjectWikiAttachment).toHaveBeenCalledWith("ws", image, { baselinePageId: "page-id" });
    expect(onAttachmentUploaded).toHaveBeenCalledTimes(1);
  });

  it("does not upload image formats that the embed grammar cannot render", () => {
    renderEditor();
    const input = document.querySelector<HTMLInputElement>("[data-wiki-attachment-input]")!;
    fireEvent.change(input, { target: { files: [new File(["image"], "photo.tiff", { type: "image/tiff" })] } });
    expect(uploadProjectWikiAttachment).not.toHaveBeenCalled();
    expect(screen.getByTestId("wiki-editor-source")).toHaveValue("");
  });

  it("keeps save and conflict overwrite closed until a delayed upload is inserted", async () => {
    const conflict = { revisionNumber: 2, kind: "content", createdAt: "", createdByType: "agent", createdById: "agent-1", changeSummary: "Other edit" };
    const onSave = vi.fn<WikiEditorProps["onSave"]>()
      .mockResolvedValueOnce({ status: "conflict", conflict })
      .mockResolvedValue({ status: "saved" });
    const pending = Promise.withResolvers<{ filename: string }>();
    uploadProjectWikiAttachment.mockReturnValue(pending.promise);
    renderEditor({ initialMarkdown: "Before", onSave });
    const source = screen.getByTestId<HTMLTextAreaElement>("wiki-editor-source");
    fireEvent.change(source, { target: { value: "Before\nDraft" } });
    source.setSelectionRange(source.value.length, source.value.length);
    fireEvent.click(screen.getByTestId("wiki-editor-save"));
    const conflictPanel = await screen.findByTestId("wiki-editor-conflict");
    const overwrite = within(conflictPanel).getByRole("button", { name: /overwrite/i });
    fireEvent.change(document.querySelector("[data-wiki-attachment-input]")!, {
      target: { files: [new File(["image"], "delayed.png", { type: "image/png" })] },
    });
    expect(screen.getByTestId("wiki-editor-save")).toBeDisabled();
    expect(overwrite).toBeDisabled();
    fireEvent.keyDown(source, { key: "Enter", ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);

    pending.resolve({ filename: "delayed.png" });
    await waitFor(() => expect(source).toHaveValue("Before\nDraft![[delayed.png]]"));
    expect(screen.getByTestId("wiki-editor-save")).toBeEnabled();
    expect(overwrite).toBeEnabled();
    fireEvent.click(overwrite);
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      markdown: "Before\nDraft![[delayed.png]]",
      baseRevisionNumber: 2,
    }));
  });

  it.each(["paste", "drop"])("uploads an image from %s", async (kind) => {
    renderEditor();
    const source = screen.getByTestId("wiki-editor-source");
    const file = new File(["image"], `${kind}.png`, { type: "image/png" });
    if (kind === "paste") fireEvent.paste(source, { clipboardData: { files: [file] } });
    else fireEvent.drop(source, { dataTransfer: { files: [file], types: ["Files"] } });
    await waitFor(() => expect(source).toHaveValue(`![[${kind}.png]]\n`));
    expect(uploadProjectWikiAttachment).toHaveBeenCalledExactlyOnceWith("ws", file, { baselinePageId: "page-id" });
  });
});
