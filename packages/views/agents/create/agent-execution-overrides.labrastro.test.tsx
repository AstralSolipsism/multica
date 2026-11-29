// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import type {
  RuntimeDevice,
  RuntimeModel,
  RuntimeModelListRequest,
} from "@multica/core/types";
import type { AgentDraft } from "@multica/core/agents";
import { renderWithI18n } from "../../test/i18n";

const mockInitiateListModels = vi.hoisted(() => vi.fn());
const mockGetListModelsResult = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: {
    initiateListModels: (...args: unknown[]) => mockInitiateListModels(...args),
    getListModelsResult: (...args: unknown[]) => mockGetListModelsResult(...args),
  },
  ApiError: class ApiError extends Error {},
}));

import { AgentExecutionOverrides } from "./agent-configuration-panel";

const FAST_MODEL: RuntimeModel = {
  id: "gpt-5.6-sol",
  label: "GPT-5.6 Sol",
  thinking: {
    supported_levels: [
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ],
  },
};

const result: RuntimeModelListRequest = {
  id: "request-1",
  runtime_id: "runtime-1",
  status: "completed",
  models: [FAST_MODEL],
  supported: true,
  created_at: "2026-07-28T00:00:00Z",
  updated_at: "2026-07-28T00:00:00Z",
};

const runtime = {
  id: "runtime-1",
  workspace_id: "ws-1",
  daemon_id: null,
  name: "Codex laptop",
  custom_name: "Codex laptop",
  runtime_mode: "local",
  provider: "codex",
  launch_header: "",
  status: "online",
  device_info: "localhost",
  metadata: { capabilities: ["thinking-adapt-v1"] },
  owner_id: "user-1",
  visibility: "private",
  last_seen_at: null,
  created_at: "2026-10-15T00:00:00Z",
  updated_at: "2026-10-15T00:00:00Z",
  thinking_adapt: {
    status: "available",
    active_source: "self-hosted",
    last_latency_ms: 290,
    decisions_ok: 12,
    decisions_fallback: 3,
    since: "2026-10-21T00:00:00Z",
    updated_at: "2026-10-21T01:00:00Z",
  },
} satisfies RuntimeDevice;

const draft: AgentDraft = {
  qoderAgentId: "",
  ompRuntimeConfig: {},
  name: "Fast Codex",
  description: "",
  instructions: "",
  conversationStarters: [],
  avatarUrl: null,
  runtimeId: "runtime-1",
  model: "gpt-5.6-sol",
  thinkingLevel: "",
  serviceTier: "",
  skillIds: new Set(),
  permissionScope: "private",
  memberIds: new Set(),
  teamIds: new Set(),
};

describe("AgentExecutionOverrides Adapt", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInitiateListModels.mockResolvedValue(result);
    mockGetListModelsResult.mockResolvedValue(result);
  });
  afterEach(cleanup);

  it("shows the selected runtime's Adapt snapshot in the picker", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <AgentExecutionOverrides
          draft={draft}
          runtime={runtime}
          onChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    await screen.findByText("Thinking");
    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    expect(
      await screen.findByText("Available · Self-hosted · 290ms"),
    ).toBeInTheDocument();
    queryClient.clear();
  });
});
