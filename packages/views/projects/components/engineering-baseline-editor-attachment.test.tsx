import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setApiInstance } from "@multica/core/api";
import type { ApiClient } from "@multica/core/api/client";
import { buildWikiLinkIndex } from "@multica/core/projects/wikilink-resolution";
import { renderWithI18n } from "../../test/i18n";
import { WikiEditor } from "./engineering-baseline-editor";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("../../rich-content/rich-code-block", () => ({
  isRichFenceLanguage: () => false,
  shouldUpgradeFence: () => false,
  RichFenceBlock: () => null,
  CodeBlockShell: ({ children }: { children?: React.ReactNode }) => <pre>{children}</pre>,
  StaticCodeBody: ({ body }: { body: string }) => <code>{body}</code>,
}));
vi.mock("../../issues/hooks", () => ({ useResolveIssueIdentifier: () => null }));

const uploadProjectWikiAttachment = vi.fn();
const onAttachmentUploaded = vi.fn();

function renderEditor() {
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
