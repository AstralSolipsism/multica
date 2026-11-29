import { describe, expect, it } from "vitest";
import type { Agent, RuntimeDevice } from "../types";
import {
  applyDraftModelChange,
  applyDraftRuntimeChange,
  buildCreateAgentRequest,
  buildDuplicateDraft,
  type AgentDraft,
} from "./draft";

const draft = (): AgentDraft => ({
  qoderAgentId: "",
  ompRuntimeConfig: {},
  name: "Old name",
  description: "Old description",
  instructions: "Old instructions",
  conversationStarters: [],
  avatarUrl: null,
  runtimeId: "runtime-1",
  model: "model-1",
  thinkingLevel: "",
  serviceTier: "",
  skillIds: new Set(["skill-1"]),
  permissionScope: "private",
  memberIds: new Set(),
  teamIds: new Set(),
});

const CODEX_RUNTIME: RuntimeDevice = {
  id: "runtime-1",
  workspace_id: "ws-1",
  name: "Codex laptop",
  provider: "codex",
  status: "online",
  owner_id: "user-1",
  visibility: "private",
} as RuntimeDevice;

const sourceAgent = (overrides: Partial<Agent> = {}): Agent =>
  ({
    id: "agent-1",
    workspace_id: "ws-1",
    runtime_id: "runtime-1",
    name: "Fast Codex",
    description: "Ships quickly",
    instructions: "Be quick",
    avatar_url: null,
    runtime_mode: "managed",
    runtime_config: {},
    custom_args: ["--verbose"],
    visibility: "private",
    permission_mode: "private",
    invocation_targets: [],
    status: "idle",
    max_concurrent_tasks: 9,
    model: "gpt-5.6-sol",
    thinking_level: "high",
    service_tier: "priority",
    owner_id: "user-1",
    skills: [{ id: "skill-1", name: "Review", description: "" }],
    created_at: "2026-07-28T00:00:00Z",
    updated_at: "2026-07-28T00:00:00Z",
    archived_at: null,
    archived_by: null,
    ...overrides,
  }) as Agent;

describe("agent draft execution overrides", () => {
  it("keeps Adapt only when the replacement model has enough candidates", () => {
    const current = { ...draft(), thinkingLevel: "_adapt" };
    const levels = [
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
    ];

    expect(
      applyDraftModelChange(current, "model-2", levels).thinkingLevel,
    ).toBe("_adapt");
    expect(
      applyDraftModelChange(current, "model-2", [levels[1]!]).thinkingLevel,
    ).toBe("");
  });

  it("copies Adapt when the duplicate stays on its runtime", () => {
    const duplicate = buildDuplicateDraft(
      sourceAgent({ thinking_level: "_adapt" }),
      {
        runtimes: [CODEX_RUNTIME],
        currentUserId: "user-1",
        fallbackRuntimeId: "runtime-1",
        nameSuffix: " copy",
      },
    );

    expect(duplicate.thinkingLevel).toBe("_adapt");
  });
});

it("serializes OMP runtime roles only for an OMP create target", () => {
  const current: AgentDraft = {
    ...draft(),
    ompRuntimeConfig: {
      smolModel: "zai/glm-5.3-flash",
      advisorEnabled: true,
      advisorReviewMode: "agent-end",
      slowModel: "openai-codex/gpt-6-astra",
      executionMode: "prewalk",
      planModel: "openai-codex/gpt-6.1-sol",
      handoffModel: "kimi-code/k2.5",
    },
  };

  expect(buildCreateAgentRequest({
    draft: current,
    runtimeId: "runtime-omp",
    runtimeProvider: "omp",
  }).runtime_config).toEqual({
    smol_model: "zai/glm-5.3-flash",
    advisor_enabled: true,
    advisor_review_mode: "agent-end",
    slow_model: "openai-codex/gpt-6-astra",
    execution_mode: "prewalk",
    plan_model: "openai-codex/gpt-6.1-sol",
    handoff_model: "kimi-code/k2.5",
  });
  expect(buildCreateAgentRequest({
    draft: current,
    runtimeId: "runtime-1",
    runtimeProvider: "codex",
  })).not.toHaveProperty("runtime_config");
  expect(applyDraftRuntimeChange(current, "runtime-1").ompRuntimeConfig).toEqual({});
});

it("copies OMP roles only when a duplicate keeps its OMP runtime", () => {
  const ompRuntime = { ...CODEX_RUNTIME, provider: "omp" };
  const source = {
    ...sourceAgent(),
    runtime_config: { smol_model: "zai/glm-5.3-flash", advisor_enabled: true },
  };
  const options = {
    currentUserId: "user-1",
    fallbackRuntimeId: "fallback",
    nameSuffix: " copy",
  };

  expect(buildDuplicateDraft(source, { ...options, runtimes: [ompRuntime] }).ompRuntimeConfig)
    .toEqual({ smolModel: "zai/glm-5.3-flash", advisorEnabled: true });
  expect(buildDuplicateDraft(source, { ...options, runtimes: [CODEX_RUNTIME] }).ompRuntimeConfig)
    .toEqual({});
});

it("keeps explicit OMP off values when duplicating and creating an agent", () => {
  const runtimeConfig = {
    advisor_enabled: false,
    memory_backend: "off",
    autolearn_enabled: false,
  };
  const duplicate = buildDuplicateDraft(sourceAgent({ runtime_config: runtimeConfig }), {
    runtimes: [{ ...CODEX_RUNTIME, provider: "omp" }],
    currentUserId: "user-1",
    fallbackRuntimeId: "fallback",
    nameSuffix: " copy",
  });
  expect(buildCreateAgentRequest({
    draft: duplicate,
    runtimeId: duplicate.runtimeId,
    runtimeProvider: "omp",
  }).runtime_config).toEqual(runtimeConfig);
});
