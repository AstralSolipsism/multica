// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import type { Agent } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";

const mockAgents = vi.hoisted(() => ({ current: [] as Agent[] }));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({ agentDetail: (id: string) => `/test/agents/${id}` }),
}));
vi.mock("@multica/core/api", () => ({
  api: { getBaseUrl: () => "http://127.0.0.1:8080" },
}));
vi.mock("../../navigation", () => ({
  AppLink: ({ href, children, ...rest }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => <a href={href} {...rest}>{children}</a>,
}));
vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "@tanstack/react-query",
  );
  return {
    ...actual,
    useQuery: (options: { queryKey: readonly unknown[] }) => {
      const key = options.queryKey;
      if (key[0] === "workspaces" && key[2] === "agents") {
        return { data: mockAgents.current, isLoading: false };
      }
      return { data: [], isLoading: false };
    },
  };
});
vi.mock("@multica/core/agents", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "@multica/core/agents",
  );
  return {
    ...actual,
    useAgentPresenceDetail: () => ({
      availability: "online",
      workload: "idle",
      runningCount: 0,
      queuedCount: 0,
      capacity: 1,
    }),
  };
});

import { AgentProfileCard } from "./agent-profile-card";

const agent = {
  id: "agent-1",
  workspace_id: "ws-1",
  runtime_id: "rt-1",
  name: "Lambda",
  description: "A coding agent.",
  instructions: "",
  avatar_url: null,
  runtime_mode: "cloud",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "public_to",
  invocation_targets: [],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "",
  thinking_level: "_adapt",
  owner_id: null,
  skills: [],
  created_at: "2026-04-01T00:00:00Z",
  updated_at: "2026-04-01T00:00:00Z",
  archived_at: null,
  archived_by: null,
} as Agent;

describe("AgentProfileCard Adapt", () => {
  afterEach(cleanup);

  it("labels the reserved Adapt value without exposing its wire token", () => {
    mockAgents.current = [agent];
    renderWithI18n(<AgentProfileCard agentId="agent-1" />);

    expect(screen.getByText("Adapt")).toBeInTheDocument();
    expect(screen.queryByText("_adapt")).not.toBeInTheDocument();
  });
});
