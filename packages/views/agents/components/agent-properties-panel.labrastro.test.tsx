// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, screen } from "@testing-library/react";
import { configStore } from "@multica/core/config";
import { COMPOSIO_MCP_APPS_FLAG } from "@multica/core/feature-flags";
import type { Agent, AgentRuntime } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";

vi.mock("@multica/core/api", () => ({
  api: {
    initiateListModels: vi.fn(),
    getListModelsResult: vi.fn(),
    listAgentApps: vi.fn(),
    getAppsOverview: vi.fn(),
    listAppCatalog: vi.fn(),
  },
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/agents", async () => ({
  ...await vi.importActual<Record<string, unknown>>("@multica/core/agents"),
  useWorkspaceActivityMap: () => ({ byAgent: new Map(), loading: false }),
}));
vi.mock("../../common/actor-avatar", () => ({ ActorAvatar: () => null }));
vi.mock("./agent-presence-indicator", () => ({ AgentPresenceIndicator: () => null }));
vi.mock("./inspector/runtime-picker", () => ({ RuntimePicker: () => null }));
vi.mock("./inspector/model-picker", () => ({ ModelPicker: () => null }));

import { AgentPropertiesPanel } from "./agent-properties-panel";

function runtime(id: string, provider: string): AgentRuntime {
  return {
    id,
    workspace_id: "workspace-1",
    daemon_id: null,
    name: id,
    runtime_mode: "local",
    provider,
    launch_header: "",
    status: "online",
    device_info: "",
    metadata: {},
    owner_id: "user-1",
    visibility: "public",
    last_seen_at: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

const claude = runtime("rt-claude", "claude");
const omp = runtime("rt-omp", "omp");

function agentOn(bound: AgentRuntime, runtimeConfig: Agent["runtime_config"] = {}): Agent {
  return {
    id: "agent-1",
    workspace_id: "workspace-1",
    name: "Lambda",
    description: "",
    runtime_id: bound.id,
    runtime_config: runtimeConfig,
    model: "",
    permission_mode: "public_to",
    invocation_targets: [{ target_type: "workspace", target_id: null }],
    created_at: "2026-05-28T00:00:00Z",
  } as Agent;
}

function renderPanel(bound: AgentRuntime, agent = agentOn(bound)) {
  renderWithI18n(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AgentPropertiesPanel
        agent={agent}
        runtime={bound}
        runtimes={[bound]}
        presence={null}
        owner={null}
        members={[]}
        currentUserId="user-1"
        canEdit
        onUpdate={vi.fn(async () => {})}
        onEditAccess={vi.fn()}
        onOpenSettings={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

describe("AgentPropertiesPanel OMP collaboration", () => {
  beforeEach(() => {
    configStore.getState().setFeatureFlags({ [COMPOSIO_MCP_APPS_FLAG]: false });
  });
  afterEach(cleanup);

  it("summarizes saved OMP collaboration strategies in the inspector", () => {
    renderPanel(omp, agentOn(omp, {
      smol_model: "zai/glm-5.3-flash",
      advisor_enabled: true,
      slow_model: "openai-codex/gpt-6-astra",
      advisor_review_mode: "agent-end",
      execution_mode: "plan_yolo",
      plan_model: "openai-codex/gpt-6.1-sol",
      handoff_model: "zai/glm-5.3",
    }));

    expect(screen.getByText("Collaboration")).toBeInTheDocument();
    expect(screen.getByText("Smol: glm-5.3-flash")).toBeInTheDocument();
    expect(screen.getByText("Advisor: gpt-6-astra · Before delivery")).toBeInTheDocument();
    expect(screen.getByText("Plan-Yolo → glm-5.3")).toBeInTheDocument();
    expect(screen.getByText("Plan: gpt-6.1-sol")).toBeInTheDocument();
  });

  it("keeps the OMP summary empty by default and hides it for other runtimes", () => {
    renderPanel(omp);
    expect(screen.getByText("No collaboration settings selected")).toBeInTheDocument();

    cleanup();
    renderPanel(claude);
    expect(screen.queryByText("Collaboration")).toBeNull();
  });
});
