// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import type { RuntimeModelsResult } from "@multica/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import enAgents from "../../locales/en/agents.json";
import enCommon from "../../locales/en/common.json";
import enIssues from "../../locales/en/issues.json";
import { ModelDropdown } from "./model-dropdown";

const levels = [
  { value: "low", label: "Low" },
  { value: "high", label: "High" },
];
const discovery: RuntimeModelsResult = {
  models: [
    {
      id: "adaptable-model",
      label: "Adaptable model",
      provider: "openai",
      thinking: { supported_levels: levels },
    },
  ],
  supported: true,
};

vi.mock("@multica/core/runtimes", () => ({
  runtimeModelsOptions: (runtimeId: string | null) => ({
    enabled: Boolean(runtimeId),
    queryKey: ["runtime-models", runtimeId],
    queryFn: async () => discovery,
  }),
  refreshRuntimeModels: vi.fn(),
}));

describe("ModelDropdown Adapt discovery", () => {
  afterEach(cleanup);

  it("passes the selected catalog model's thinking levels to the caller", async () => {
    const onChange = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { container } = render(
      <I18nProvider
        locale="en"
        resources={{ en: { common: enCommon, agents: enAgents, issues: enIssues } }}
      >
        <QueryClientProvider client={queryClient}>
          <ModelDropdown
            runtimeId="rt-codex"
            runtimeOnline
            value=""
            onChange={onChange}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-trigger="popover"]',
    );
    if (!trigger) throw new Error("model dropdown trigger not rendered");
    fireEvent.click(trigger);

    fireEvent.click(await screen.findByText("Adaptable model"));

    expect(onChange).toHaveBeenCalledWith("adaptable-model", levels);
    queryClient.clear();
  });
});
