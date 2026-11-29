// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import type { Agent, AgentRuntime } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";

vi.mock("./agent-detail-inspector", () => ({ AgentDetailInspector: () => null }));
vi.mock("./agent-access-settings", () => ({ AgentAccessSettings: () => null }));
vi.mock("./tabs/skills-tab", () => ({ SkillsTab: () => null }));
vi.mock("./tabs/env-tab", () => ({ EnvTab: () => null }));
vi.mock("./tabs/custom-args-tab", () => ({ CustomArgsTab: () => null }));
vi.mock("./tabs/mcp-config-tab", () => ({ McpConfigTab: () => null }));
vi.mock("./tabs/agent-apps-tab", () => ({ AgentAppsTab: () => null }));
vi.mock("./tabs/qoder-agent-tab", () => ({ QoderAgentTab: () => null }));
vi.mock("./tabs/runtime-config-tab", () => ({ RuntimeConfigTab: () => null }));

import { AgentAdvancedSettings } from "./agent-advanced-settings";

const agent = {
  id: "agent-1",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "Agent",
  description: "",
  instructions: "",
  avatar_url: null,
  runtime_mode: "local",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "public_to",
  invocation_targets: [{ target_type: "workspace", target_id: null }],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "",
  owner_id: "user-1",
  skills: [],
  created_at: "2026-05-28T00:00:00Z",
  updated_at: "2026-05-28T00:00:00Z",
  archived_at: null,
  archived_by: null,
} as Agent;

const runtime = {
  id: "runtime-1",
  workspace_id: "ws-1",
  daemon_id: null,
  name: "Runtime",
  runtime_mode: "local",
  provider: "antigravity",
  launch_header: "",
  status: "online",
  device_info: "",
  metadata: {},
  owner_id: null,
  visibility: "private",
  last_seen_at: null,
  created_at: "2026-05-28T00:00:00Z",
  updated_at: "2026-05-28T00:00:00Z",
} satisfies AgentRuntime;

describe("AgentAdvancedSettings Antigravity", () => {
  it("offers MCP when the agent runs on Antigravity", () => {
    renderWithI18n(
      <AgentAdvancedSettings
        agent={agent}
        runtime={runtime}
        runtimes={[runtime]}
        members={[]}
        onUpdate={vi.fn().mockResolvedValue(undefined)}
        currentUserId="user-1"
        canEdit
        section="general"
        onSectionChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("tab", { name: /^MCP$/i })).toBeInTheDocument();
  });
});
