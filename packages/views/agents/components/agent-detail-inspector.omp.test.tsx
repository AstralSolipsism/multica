// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, screen } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import type { Agent, AgentRuntime } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";

vi.mock("../../common/avatar-upload-control", () => ({
  AvatarUploadControl: () => <div />,
}));
vi.mock("./inspector/model-picker", () => ({
  ModelPicker: ({
    ariaLabel,
    onChange,
  }: {
    ariaLabel?: string;
    onChange: (value: string) => void;
  }) => ariaLabel ? (
    <button type="button" aria-label={ariaLabel} onClick={() => onChange("zai/glm-5.3")} />
  ) : <div />,
}));
vi.mock("./inspector/runtime-picker", () => ({ RuntimePicker: () => <div /> }));
vi.mock("./inspector/thinking-prop-row", () => ({ ThinkingSettingField: () => <div /> }));
vi.mock("./inspector/service-tier-setting-field", () => ({
  ServiceTierSettingField: () => <div />,
}));

import { AgentDetailInspector } from "./agent-detail-inspector";

const runtime = {
  id: "runtime-omp",
  workspace_id: "workspace-1",
  daemon_id: "daemon-1",
  name: "OMP",
  runtime_mode: "local",
  provider: "omp",
  launch_header: "",
  status: "offline",
  device_info: "host",
  metadata: {},
  owner_id: "user-1",
  visibility: "public",
  last_seen_at: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
} satisfies AgentRuntime;

const agent = {
  id: "agent-1",
  workspace_id: "workspace-1",
  name: "Lambda",
  description: "",
  runtime_id: runtime.id,
  runtime_config: { custom_key: "keep" },
  model: "openai-codex/gpt-6.1-sol",
  instructions: "",
  avatar_url: null,
  runtime_mode: "local",
  custom_args: [],
  visibility: "private",
  max_concurrent_tasks: 1,
  permission_mode: "private",
  invocation_targets: [],
  status: "idle",
  owner_id: "user-1",
  skills: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  archived_at: null,
  archived_by: null,
} as Agent;

async function selectSetting(
  user: UserEvent,
  label: string,
  option: string,
) {
  await user.click(screen.getByRole("combobox", { name: label }));
  const options = await screen.findAllByRole("option", { name: option });
  await user.click(options[options.length - 1]!);
}

async function waitForAutoSave(ms: number) {
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    await promise;
  });
}

describe("AgentDetailInspector OMP persistence", () => {
  afterEach(cleanup);

  it("saves explicit off values once and can clear them back to inheritance", async () => {
    const onUpdate = vi.fn(async () => {});
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const inspector = (current: Agent) => (
      <QueryClientProvider client={queryClient}>
        <AgentDetailInspector
          agent={current}
          runtime={runtime}
          runtimes={[runtime]}
          members={[]}
          currentUserId="user-1"
          canEdit
          onUpdate={onUpdate}
        />
      </QueryClientProvider>
    );
    const user = userEvent.setup({ delay: null });
    const { rerender } = renderWithI18n(inspector(agent));
    await selectSetting(user, "Enable Advisor", "Off");
    await user.click(screen.getByRole("radio", { name: /^Off/ }));
    await selectSetting(user, "Auto-learn managed skills", "Off");
    const saved = {
      custom_key: "keep",
      advisor_enabled: false,
      memory_backend: "off",
      autolearn_enabled: false,
    };
    await waitForAutoSave(650);
    expect(onUpdate).toHaveBeenCalledWith("agent-1", {
      runtime_config: saved,
    });
    rerender(inspector({ ...agent, runtime_config: saved }));
    await waitForAutoSave(750);
    expect(onUpdate).toHaveBeenCalledTimes(1);

    await selectSetting(user, "Enable Advisor", "Inherit local settings");
    await user.click(screen.getByRole("radio", { name: /^Inherit local settings/ }));
    await selectSetting(user, "Auto-learn managed skills", "Inherit local settings");
    await waitForAutoSave(650);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate).toHaveBeenLastCalledWith("agent-1", {
      runtime_config: { custom_key: "keep" },
    });
    queryClient.clear();
  });

  it("blocks an incomplete handoff and saves the completed config", async () => {
    const onUpdate = vi.fn(async () => {});
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const user = userEvent.setup({ delay: null });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <AgentDetailInspector
          agent={agent}
          runtime={runtime}
          runtimes={[runtime]}
          members={[]}
          currentUserId="user-1"
          canEdit
          onUpdate={onUpdate}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("omp-runtime-config")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /^Plan-Yolo/ }));
    await waitForAutoSave(750);
    expect(onUpdate).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Handoff model" }));
    await waitForAutoSave(650);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith("agent-1", {
      runtime_config: {
        custom_key: "keep",
        execution_mode: "plan_yolo",
        handoff_model: "zai/glm-5.3",
      },
    });
    queryClient.clear();
  });
});
