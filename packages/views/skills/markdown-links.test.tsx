// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRef, useState, type ReactElement } from "react";
import type * as CorePaths from "@multica/core/paths";
import type * as EditorLinkHoverCard from "../editor/link-hover-card";
import { NavigationProvider, type NavigationAdapter } from "../navigation";
import { renderWithI18n } from "../test/i18n";
import { RichContent } from "../rich-content";
import { LinkHoverCard } from "../editor/link-hover-card";
import { FileViewer } from "./components/file-viewer";
import {
  resolveSkillMarkdownLink,
  skillMarkdownFileHref,
  SkillMarkdownLinkProvider,
} from "./markdown-links";

vi.mock("../issues/hooks", () => ({ useResolveIssueIdentifier: () => null }));
vi.mock("../editor/link-hover-card", async (importOriginal) => ({
  ...(await importOriginal<typeof EditorLinkHoverCard>()),
  useLinkHover: () => ({}),
}));
vi.mock("@multica/core/api", () => ({
  api: { getAttachmentTextContent: vi.fn() },
  PreviewTooLargeError: class extends Error {},
  PreviewUnsupportedError: class extends Error {},
}));
vi.mock("@multica/core/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof CorePaths>()),
  useWorkspacePaths: () => ({
    issueDetail: (id: string) => `/acme/issues/${id}`,
    projectDetail: (id: string) => `/acme/projects/${id}`,
  }),
  useWorkspaceSlug: () => "acme",
}));
vi.mock("mermaid", () => ({
  default: { initialize: vi.fn(), render: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";

const files = new Map([
  ["SKILL.md", "# Main"],
  ["references/current.md", "# Current"],
  ["references/guide.md", "# Guide"],
]);

function navigation(): NavigationAdapter {
  return {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    pathname: "/acme/skills/skill-1",
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path) => `https://app.test${path}`,
  };
}

function renderSkillMarkdown(
  content: string,
  options: {
    currentPath?: string;
    onNavigate?: (path: string, anchor?: string) => void;
    onSameFileAnchor?: (anchor: string) => void;
  } = {},
) {
  const currentPath = options.currentPath ?? "SKILL.md";
  return renderWithI18n(
    <NavigationProvider value={navigation()}>
      <QueryClientProvider client={new QueryClient()}>
        <SkillMarkdownLinkProvider
          currentPath={currentPath}
          fileMap={files}
          hrefFor={(path, anchor) =>
            skillMarkdownFileHref("/acme/skills/skill-1", path, anchor)
          }
          onNavigate={options.onNavigate}
          onSameFileAnchor={options.onSameFileAnchor}
        >
          <RichContent content={content} />
        </SkillMarkdownLinkProvider>
      </QueryClientProvider>
    </NavigationProvider>,
  );
}

let navigatedPaths: string[];
const openSpy = vi.fn();
function captureNavigate(event: Event) {
  const path = (event as CustomEvent<{ path?: string }>).detail?.path;
  if (path) navigatedPaths.push(path);
}

beforeEach(() => {
  vi.clearAllMocks();
  navigatedPaths = [];
  window.addEventListener("multica:navigate", captureNavigate);
  vi.spyOn(window, "open").mockImplementation(openSpy);
});

afterEach(() => {
  window.removeEventListener("multica:navigate", captureNavigate);
  vi.restoreAllMocks();
});

describe("resolveSkillMarkdownLink", () => {
  it.each([
    ["references/guide.md", "SKILL.md", { path: "references/guide.md", anchor: undefined }],
    ["./guide.md", "references/current.md", { path: "references/guide.md", anchor: undefined }],
    ["../SKILL.md", "references/current.md", { path: "SKILL.md", anchor: undefined }],
    ["../skill.md", "references/current.md", { path: "SKILL.md", anchor: undefined }],
    ["guide.md#落盘为项目工程规范", "references/current.md", { path: "references/guide.md", anchor: "落盘为项目工程规范" }],
    ["#Deep%20dive", "references/current.md", { path: "references/current.md", anchor: "Deep dive" }],
  ])("resolves %s from %s", (href, currentPath, expected) => {
    expect(resolveSkillMarkdownLink(href, currentPath)).toEqual(expected);
  });

  it.each(["../../SKILL.md", "../../../SKILL.md"])(
    "rejects root escape %s",
    (href) => {
      expect(resolveSkillMarkdownLink(href, "references/current.md")).toBe("out-of-bounds");
    },
  );

  it.each(["references/%2F.md", "references/%5C.md", "references/%00.md", "references/%GG.md", "guide.md?raw=1", "references/"])(
    "rejects unsafe or non-file target %s",
    (href) => {
      expect(resolveSkillMarkdownLink(href, "SKILL.md")).toBe("invalid");
    },
  );

  it.each(["https://example.com/a.md", "mailto:docs@example.com", "/acme/issues", "?q=1", ""])(
    "leaves non-package destination %s to shared routing",
    (href) => {
      expect(resolveSkillMarkdownLink(href, "SKILL.md")).toBeNull();
    },
  );
});

describe("Skill Markdown rendering", () => {
  it("emits a real deep link and deterministic Unicode heading hooks", () => {
    const onNavigate = vi.fn();
    const anchor = "落盘为项目工程规范";
    const expected = `/acme/skills/skill-1?view=files&file=references%2Fguide.md#${encodeURIComponent(anchor)}`;
    renderSkillMarkdown(
      `[Guide](references/guide.md#${anchor})\n\n# 中文 标题\n\n# 中文 标题`,
      { onNavigate },
    );

    const link = screen.getByRole("link", { name: "Guide" });
    expect(link).toHaveAttribute("href", expected);
    const headings = screen.getAllByRole("heading", { name: "中文 标题", level: 1 });
    expect(headings[0]).toHaveAttribute("data-heading-slug", "中文-标题");
    expect(headings[1]).toHaveAttribute("data-heading-slug", "中文-标题-1");
    expect(headings[0]).not.toHaveAttribute("id");

    fireEvent.click(link, { ctrlKey: true });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(navigatedPaths).toEqual([]);

    fireEvent.click(link);
    expect(onNavigate).toHaveBeenCalledWith("references/guide.md", anchor);
    expect(navigatedPaths).toEqual([expected]);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("opens a managed link through the real hover-card action", async () => {
    const onNavigate = vi.fn();
    const anchor = "guide";
    const href = skillMarkdownFileHref(
      "/acme/skills/skill-1",
      "references/guide.md",
      anchor,
    );
    renderSkillMarkdown(`[Guide](references/guide.md#${anchor})`, { onNavigate });
    const link = screen.getByRole("link", { name: "Guide" }) as HTMLAnchorElement;

    renderWithI18n(
      <LinkHoverCard
        visible
        href={href}
        anchorEl={link}
        cardRef={createRef<HTMLDivElement>()}
        onCardEnter={() => {}}
        onCardLeave={() => {}}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open link" }));

    expect(onNavigate).toHaveBeenCalledWith("references/guide.md", anchor);
    expect(navigatedPaths).toEqual([href]);
  });

  it("blocks missing and out-of-bounds targets without exposing their raw href", () => {
    renderSkillMarkdown(
      "[Missing](missing.md)\n\n[Outside](../../SKILL.md)",
      { currentPath: "references/current.md" },
    );

    for (const name of ["Missing", "Outside"]) {
      const link = screen.getByText(name).closest("a")!;
      expect(link).not.toHaveAttribute("href");
      fireEvent.click(link);
    }
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(navigatedPaths).toEqual([]);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("keeps a same-file overview anchor as an in-page action", () => {
    const onSameFileAnchor = vi.fn();
    renderSkillMarkdown("[Jump](#使用方式)\n\n# 使用方式", { onSameFileAnchor });

    const link = screen.getByText("Jump").closest("a")!;
    expect(link).not.toHaveAttribute("href");
    fireEvent.click(link);
    fireEvent.keyDown(link, { key: "Enter" });
    expect(onSameFileAnchor).toHaveBeenNthCalledWith(1, "使用方式");
    expect(onSameFileAnchor).toHaveBeenNthCalledWith(2, "使用方式");
    expect(navigatedPaths).toEqual([]);
  });

  it("scrolls a Unicode heading inside FileViewer's own scroll container", () => {
    const client = new QueryClient();
    const onAnchorHandled = vi.fn();
    const viewer = (anchor?: string): ReactElement => (
      <QueryClientProvider client={client}>
        <FileViewer
          path="guide.md"
          content={"# English Heading\n\n# 中文 标题"}
          mode="preview"
          readOnly
          anchor={anchor}
          onChange={() => {}}
          onAnchorHandled={onAnchorHandled}
        />
      </QueryClientProvider>
    );
    const result = renderWithI18n(viewer());
    const scroller = result.container.querySelector<HTMLElement>(".overflow-y-auto")!;
    scroller.style.overflowY = "auto";
    scroller.scrollTop = 5;
    const scrollTo = vi.fn();
    Object.assign(scroller, { scrollTo });
    scroller.getBoundingClientRect = () => ({ top: 20 }) as DOMRect;
    const target = screen.getByRole("heading", { name: "中文 标题" });
    expect(target).toHaveAttribute("data-heading-slug", "中文-标题");
    target.getBoundingClientRect = () => ({ top: 120 }) as DOMRect;
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView");

    result.rerender(viewer("中文-标题"));

    expect(scrollTo).toHaveBeenCalledWith({ top: 105, behavior: "auto" });
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(onAnchorHandled).toHaveBeenCalledOnce();
  });

  it("repeats local scrolling for a second activation of the same URL", () => {
    const client = new QueryClient();
    const adapter = navigation();
    const content = "[Details](#details)\n\n# Details";

    function RepeatedAnchorPreview() {
      const [anchorRevision, setAnchorRevision] = useState(0);
      return (
        <NavigationProvider value={adapter}>
          <QueryClientProvider client={client}>
            <SkillMarkdownLinkProvider
              currentPath="references/guide.md"
              fileMap={files}
              hrefFor={(path, anchor) =>
                skillMarkdownFileHref("/acme/skills/skill-1", path, anchor)
              }
              onNavigate={(_path, anchor) => {
                if (anchor) setAnchorRevision((revision) => revision + 1);
              }}
            >
              <FileViewer
                path="references/guide.md"
                content={content}
                mode="preview"
                readOnly
                anchor="details"
                anchorRevision={anchorRevision}
                onChange={() => {}}
              />
            </SkillMarkdownLinkProvider>
          </QueryClientProvider>
        </NavigationProvider>
      );
    }

    const result = renderWithI18n(<RepeatedAnchorPreview />);
    const scroller = result.container.querySelector<HTMLElement>(".overflow-y-auto")!;
    scroller.style.overflowY = "auto";
    scroller.getBoundingClientRect = () => ({ top: 20 }) as DOMRect;
    screen.getByRole("heading", { name: "Details" }).getBoundingClientRect = () =>
      ({ top: 120 }) as DOMRect;
    const scrollTo = vi.fn();
    Object.assign(scroller, { scrollTo });
    const link = screen.getByRole("link", { name: "Details" });

    fireEvent.click(link);
    scroller.scrollTop = 0;
    fireEvent.click(link);

    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(navigatedPaths).toHaveLength(2);
    expect(navigatedPaths[0]).toBe(navigatedPaths[1]);
  });
});
