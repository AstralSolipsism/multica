import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setApiInstance, type ApiClient } from "@multica/core/api";
import { parseCurrentContextRoute, useChatContextItems } from "./use-chat-context-items";

const navState = {
  pathname: "/acme/projects/11111111-1111-4111-8111-111111111111",
  searchParams: new URLSearchParams("tab=wiki&page=arch"),
};

vi.mock("../../navigation", () => ({
  useNavigation: () => navState,
}));

vi.mock("@multica/core/chat", () => ({
  selectRecentContexts: () => () => [],
  useRecentContextStore: Object.assign(() => [], { getState: () => ({}) }),
}));

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

describe("parseCurrentContextRoute & useChatContextItems for wiki and docs", () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setApiInstance({
      getProject: vi.fn().mockResolvedValue({ id: PROJECT_ID, title: "Labrastro" }),
      getProjectWikiTree: vi.fn().mockResolvedValue({
        pages: [
          {
            id: "p0",
            slug: "archived",
            title: "Old",
            parentId: null,
            position: 0,
            archivedAt: "2026-10-01T00:00:00Z",
            currentRevisionNumber: 1,
            createdAt: "",
            updatedAt: "",
            depth: 1,
            revisionCount: 1,
            sections: [],
            current: null,
          },
          {
            id: "p1",
            slug: "overview",
            title: "项目概览",
            parentId: null,
            position: 1,
            archivedAt: null,
            currentRevisionNumber: 1,
            createdAt: "",
            updatedAt: "",
            depth: 1,
            revisionCount: 1,
            sections: [],
            current: null,
          },
          {
            id: "p2",
            slug: "arch",
            title: "架构设计",
            parentId: null,
            position: 2,
            archivedAt: null,
            currentRevisionNumber: 1,
            createdAt: "",
            updatedAt: "",
            depth: 1,
            revisionCount: 1,
            sections: [],
            current: null,
          },
        ],
        limits: { maxDepth: 6, maxPages: 500 },
      }),
      listDocTree: vi.fn().mockResolvedValue({
        folders: [],
        docs: [{ id: "doc-1", title: "Release Runbook", folderId: null, updatedAt: "2026-11-01T00:00:00Z" }],
      }),
    } as unknown as ApiClient);
  });

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );

  it("identifies explicit wiki page, default first unarchived wiki page, and doc detail routes", async () => {
    expect(
      parseCurrentContextRoute(`/acme/projects/${PROJECT_ID}`, new URLSearchParams("tab=wiki&page=arch")),
    ).toEqual({ type: "wiki", id: PROJECT_ID, pageSlug: "arch" });
    expect(parseCurrentContextRoute("/acme/docs/doc-1", new URLSearchParams())).toEqual({
      type: "doc",
      id: "doc-1",
    });

    navState.pathname = `/acme/projects/${PROJECT_ID}`;
    navState.searchParams = new URLSearchParams("tab=wiki&page=arch");
    const { result, rerender } = renderHook(() => useChatContextItems("ws-1", true), { wrapper });
    await waitFor(() =>
      expect(result.current[0]).toEqual({
        id: `${PROJECT_ID}/arch`,
        label: "架构设计",
        type: "wiki",
        description: "Labrastro",
        group: "current",
      }),
    );

    navState.searchParams = new URLSearchParams("tab=wiki");
    rerender();
    await waitFor(() =>
      expect(result.current[0]).toMatchObject({
        id: `${PROJECT_ID}/overview`,
        label: "项目概览",
        type: "wiki",
        group: "current",
      }),
    );

    navState.pathname = "/acme/docs/doc-1";
    navState.searchParams = new URLSearchParams();
    rerender();
    await waitFor(() =>
      expect(result.current[0]).toEqual({
        id: "doc-1",
        label: "Release Runbook",
        type: "doc",
        group: "current",
      }),
    );
  });
});
