import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Attachment as AttachmentRecord } from "@multica/core/types";
import { configStore } from "@multica/core/config";
import { renderWithI18n } from "../test/i18n";

const { getBaseUrlMock, downloadMock, openByUrlMock } = vi.hoisted(() => ({
  getBaseUrlMock: vi.fn(() => ""),
  downloadMock: vi.fn(),
  openByUrlMock: vi.fn(),
}));

vi.mock("@multica/core/api", () => ({
  api: {
    getAttachmentTextContent: vi.fn(),
    getAttachment: vi.fn(),
    getAttachmentBlob: vi.fn(),
    getBaseUrl: getBaseUrlMock,
  },
  PreviewTooLargeError: class extends Error {},
  PreviewUnsupportedError: class extends Error {},
}));
vi.mock("./use-download-attachment", () => ({ useDownloadAttachment: () => downloadMock }));
vi.mock("../platform", () => ({ openExternal: vi.fn() }));
vi.mock("../navigation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../navigation")>();
  return {
    ...actual,
    useNavigation: () => ({
      push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/acme/issues",
      searchParams: new URLSearchParams(), hash: "", openInNewTab: vi.fn(),
      getShareableUrl: (path: string) => `https://app.example${path}`,
    }),
  };
});
vi.mock("@multica/core/paths", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@multica/core/paths")>();
  return { ...actual, useWorkspaceSlug: () => "acme", useWorkspacePaths: () => actual.paths.workspace("acme") };
});
vi.mock("./attachment-download-context", () => ({
  useAttachmentDownloadResolver: () => ({
    resolveAttachmentId: () => undefined,
    resolveAttachment: () => undefined,
    openByUrl: openByUrlMock,
  }),
  AttachmentDownloadProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { Attachment } from "./attachment";
import { RichContent } from "../rich-content";

function makeRecord(overrides: Partial<AttachmentRecord> = {}): AttachmentRecord {
  return {
    id: "att-1", workspace_id: "ws-1", issue_id: null, comment_id: null,
    chat_session_id: null, chat_message_id: null, uploader_type: "member", uploader_id: "u-1",
    filename: "shot.png", url: "https://cdn.example.test/att-1.png",
    download_url: "https://cdn.example.test/att-1.png?Signature=s",
    markdown_url: "https://cdn.example.test/api/attachments/att-1/download",
    content_type: "image/png", size_bytes: 1024, created_at: "2026-05-13T00:00:00Z",
    ...overrides,
  };
}

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return renderWithI18n(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  configStore.setState({ cdnDomain: "", cdnSigned: false });
  getBaseUrlMock.mockReturnValue("");
});
afterEach(() => vi.restoreAllMocks());

describe("Labrastro attachment image errors", () => {
  it("drops reserved dimensions, pending box, and readonly toolbar when an image fails to load", () => {
    const att = makeRecord({ width: 1170, height: 2532 });
    renderWithQuery(<Attachment attachment={{ kind: "record", attachment: att }} />);
    const img = document.querySelector("img")!;
    const figure = img.closest(".image-figure") as HTMLElement;
    expect(figure.hasAttribute("data-sized")).toBe(true);
    expect(figure.hasAttribute("data-clickable")).toBe(true);
    expect(img.getAttribute("width")).toBe("1170");
    expect(img.getAttribute("height")).toBe("2532");
    fireEvent.error(img);
    expect(figure.hasAttribute("data-pending")).toBe(false);
    expect(figure.hasAttribute("data-sized")).toBe(false);
    expect(figure.hasAttribute("data-clickable")).toBe(false);
    expect(figure.hasAttribute("data-error")).toBe(true);
    expect(img.hasAttribute("data-loaded")).toBe(false);
    expect(img.hasAttribute("width")).toBe(false);
    expect(img.hasAttribute("height")).toBe(false);
    expect(figure.querySelector(".image-error-fallback")?.textContent).toBe("shot.png");
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
  });

  it("marks an image that already failed before ref mount as error without waiting for onError", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(0);
    const att = makeRecord({ width: 1170, height: 2532 });
    renderWithQuery(<Attachment attachment={{ kind: "record", attachment: att }} />);
    const img = document.querySelector("img")!;
    const figure = img.closest(".image-figure") as HTMLElement;
    expect(figure.hasAttribute("data-pending")).toBe(false);
    expect(figure.hasAttribute("data-sized")).toBe(false);
    expect(figure.hasAttribute("data-clickable")).toBe(false);
    expect(figure.hasAttribute("data-error")).toBe(true);
    expect(img.hasAttribute("width")).toBe(false);
    expect(img.hasAttribute("height")).toBe(false);
    expect(figure.querySelector(".image-error-fallback")?.textContent).toBe("shot.png");
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();
  });

  it("marks an image with an empty src as error immediately instead of holding a placeholder", () => {
    const onDelete = vi.fn();
    renderWithQuery(<Attachment attachment={{ kind: "url", url: "", filename: "missing.png", forceKind: "image" }} editable onDelete={onDelete} />);
    const figure = document.querySelector(".image-figure") as HTMLElement;
    expect(figure.hasAttribute("data-pending")).toBe(false);
    expect(figure.hasAttribute("data-clickable")).toBe(false);
    expect(figure.hasAttribute("data-error")).toBe(true);
    expect(figure.querySelector(".image-error-fallback")?.textContent).toBe("missing.png");
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalled();
  });

  it("renders a sanitized file:// markdown image in RichContent as error instead of a pending box", () => {
    renderWithQuery(<RichContent content="![x](file:///workspaces/secret.png)" />);
    const figure = document.querySelector(".image-figure") as HTMLElement;
    expect(figure).toBeTruthy();
    expect(figure.hasAttribute("data-pending")).toBe(false);
    expect(figure.hasAttribute("data-clickable")).toBe(false);
    expect(figure.hasAttribute("data-error")).toBe(true);
    expect(figure.querySelector(".image-error-fallback")?.textContent).toBe("x");
  });

  it("omits the error text label when both alt and url are empty", () => {
    renderWithQuery(<RichContent content="![](file:///workspaces/secret.png)" />);
    const figure = document.querySelector(".image-figure") as HTMLElement;
    expect(figure.hasAttribute("data-error")).toBe(true);
    expect(figure.querySelector(".image-error-label")).toBeNull();
  });

  it("keeps the Delete button available on a broken image in editable mode", () => {
    const onDelete = vi.fn();
    renderWithQuery(<Attachment attachment={{ kind: "record", attachment: makeRecord() }} editable onDelete={onDelete} />);
    fireEvent.error(document.querySelector("img")!);
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalled();
  });

  it("drops resize handles and display width on a broken image while keeping caption editing", () => {
    const onResize = vi.fn();
    const onCaptionChange = vi.fn();
    renderWithQuery(
      <Attachment
        attachment={{
          kind: "url",
          url: "https://cdn.example.test/broken.png",
          filename: "diagram.png",
          displayWidth: 480,
          caption: "Before",
          forceKind: "image",
        }}
        editable
        selected
        onResize={onResize}
        onCaptionChange={onCaptionChange}
      />,
    );

    fireEvent.error(document.querySelector("img")!);
    const figure = document.querySelector(".image-figure") as HTMLElement;
    expect(figure.dataset.error).toBe("true");
    expect(figure.hasAttribute("data-display-sized")).toBe(false);
    expect(figure.style.getPropertyValue("--image-display-width")).toBe("");
    expect(figure.querySelector(".image-error-fallback")).not.toBeNull();
    expect(screen.queryByLabelText("Resize image from left edge")).toBeNull();
    expect(screen.queryByLabelText("Resize image from right edge")).toBeNull();

    const caption = screen.getByLabelText("Image caption");
    fireEvent.change(caption, { target: { value: "  After  " } });
    fireEvent.blur(caption);
    expect(onCaptionChange).toHaveBeenCalledWith("After");
  });
});
