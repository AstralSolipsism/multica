// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import type {
  Agent,
  AgentRuntime,
  RuntimeModelListRequest,
} from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";

const mockInitiateListModels = vi.hoisted(() => vi.fn());
const mockGetListModelsResult = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/api", () => ({
  api: {
    initiateListModels: (...args: unknown[]) => mockInitiateListModels(...args),
    getListModelsResult: (...args: unknown[]) => mockGetListModelsResult(...args),
  },
}));
vi.mock("../../common/avatar-upload-control", () => ({
  AvatarUploadControl: () => <div data-testid="avatar-upload" />,
}));
vi.mock("./inspector/runtime-picker", () => ({
  RuntimePicker: () => <div data-testid="runtime-picker" />,
}));

import { AgentDetailInspector } from "./agent-detail-inspector";

const agent = {
  id: "agent-1",
  workspace_id: "workspace-1",
  name: "Lambda",
  description: "Test agent",
  runtime_id: "runtime-1",
  model: "gpt-5.6-sol",
} as Agent;

const privateRuntime = {
  id: "runtime-1",
  workspace_id: "workspace-1",
  daemon_id: "daemon-1",
  name: "Private runtime",
  runtime_mode: "local",
  provider: "codex",
  launch_header: "",
  status: "online",
  device_info: "Mac",
  metadata: {},
  owner_id: "user-2",
  visibility: "private",
  last_seen_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
} satisfies AgentRuntime;

const adaptModelRequest = {
  id: "request-1",
  runtime_id: privateRuntime.id,
  status: "completed",
  models: [
    {
      id: "gpt-5.6-sol",
      label: "GPT-5.6 Sol",
      thinking: {
        supported_levels: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
      },
    },
  ],
  supported: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
} satisfies RuntimeModelListRequest;

const adaptSnapshot = {
  status: "available",
  active_source: "self-hosted",
  last_latency_ms: 290,
  decisions_ok: 12,
  decisions_fallback: 3,
  since: "2026-10-21T00:00:00Z",
  updated_at: "2026-10-21T01:00:00Z",
};

let queryClient: QueryClient;

function renderInspector(runtime: AgentRuntime = privateRuntime) {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <AgentDetailInspector
        agent={agent}
        runtime={runtime}
        runtimes={[runtime]}
        members={[]}
        currentUserId={privateRuntime.owner_id}
        canEdit
        onUpdate={vi.fn(async () => {})}
      />
    </QueryClientProvider>,
  );
}

describe("AgentDetailInspector Adapt runtime access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInitiateListModels.mockResolvedValue(adaptModelRequest);
    mockGetListModelsResult.mockResolvedValue(adaptModelRequest);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it("uses the runtime snapshot in the Adapt picker", async () => {
    renderInspector({
      ...privateRuntime,
      metadata: { capabilities: ["thinking-adapt-v1"] },
      thinking_adapt: adaptSnapshot,
    });

    await screen.findByText("Thinking");
    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    expect(
      await screen.findByText("Available · Self-hosted · 290ms"),
    ).toBeInTheDocument();
  });

  it("disables Adapt on an older daemon and shows the upgrade reason", async () => {
    renderInspector();

    await screen.findByText("Thinking");
    fireEvent.click(screen.getByRole("button", { name: /thinking/i }));

    expect(screen.getByText("Adapt").closest("button")).toBeDisabled();
    expect(screen.getByText(/daemon is too old for Adapt/)).toBeInTheDocument();
  });
});
