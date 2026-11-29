// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_AGENT_DRAFT,
  useManualAgentDraftStore,
} from "@multica/core/agents";
import { useCreateAgentForm } from "./use-create-agent-form";

const api = vi.hoisted(() => ({
  listRuntimes: vi.fn(),
  listMembers: vi.fn(),
  listSkills: vi.fn(),
  saveAgentBuilderDraft: vi.fn(),
}));

vi.mock("@multica/core/api", async () => ({
  ...await vi.importActual<Record<string, unknown>>("@multica/core/api"),
  api,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector: (state: { user: null }) => unknown) => selector({ user: null }),
    { getState: () => ({ user: null }) },
  ),
}));

describe("useCreateAgentForm OMP validation", () => {
  let queryClient: QueryClient;

  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    vi.clearAllMocks();
    api.listRuntimes.mockResolvedValue([{
      id: "runtime-omp",
      provider: "omp",
      status: "online",
      owner_id: "user-1",
      visibility: "public",
    }]);
    api.listMembers.mockResolvedValue([]);
    api.listSkills.mockResolvedValue([]);
    api.saveAgentBuilderDraft.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    useManualAgentDraftStore.getState().clearDraft();
  });

  it("blocks OMP creation until a collaborative mode has a handoff model", async () => {
    const { result } = renderHook(() => useCreateAgentForm(), { wrapper: Wrapper });
    act(() => result.current.setDraft({
      ...EMPTY_AGENT_DRAFT,
      name: "OMP agent",
      runtimeId: "runtime-omp",
      ompRuntimeConfig: { executionMode: "plan_yolo" },
    }));

    await waitFor(() => expect(result.current.selectedRuntime?.provider).toBe("omp"));
    expect(result.current.draftReady).toBe(false);

    act(() => result.current.setDraft((current) => ({
      ...current,
      ompRuntimeConfig: {
        executionMode: "plan_yolo",
        handoffModel: "zai/glm-5.3",
      },
    })));
    await waitFor(() => expect(result.current.draftReady).toBe(true));
  });
});
