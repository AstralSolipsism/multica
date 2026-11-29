// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { RuntimeModelThinkingLevel } from "@multica/core/types";
import { I18nProvider } from "@multica/core/i18n/react";
import enCommon from "../../../locales/en/common.json";
import enAgents from "../../../locales/en/agents.json";
import enIssues from "../../../locales/en/issues.json";
import enForkUi from "../../../locales/en/fork-ui.json";
import enQuota from "../../../locales/en/quota.json";
import { renderWithI18n } from "../../../test/i18n";
import { ThinkingPicker } from "./thinking-picker";

const TEST_RESOURCES = {
  en: {
    common: enCommon,
    agents: enAgents,
    issues: enIssues,
    "fork-ui": enForkUi,
    quota: enQuota,
  },
};

const CODEX_LEVELS: RuntimeModelThinkingLevel[] = [
  { value: "minimal", label: "Minimal", description: "Fast, light reasoning" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

function renderPicker(
  props: Partial<React.ComponentProps<typeof ThinkingPicker>> = {},
) {
  const onChange = vi.fn();
  const utils = render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <ThinkingPicker
        value=""
        levels={CODEX_LEVELS}
        onChange={onChange}
        {...props}
      />
    </I18nProvider>,
  );
  return { ...utils, onChange };
}

describe("ThinkingPicker Adapt", () => {
  beforeEach(cleanup);
  afterEach(cleanup);

  it("offers Adapt at the top when at least two candidates remain", () => {
    renderPicker({ adaptSupported: true });
    fireEvent.click(screen.getByRole("button"));

    const items = document.querySelectorAll("button[data-picker-item]");
    expect(items[0]).toHaveTextContent("Adapt");
    expect(
      screen.getByText(
        /run summary including raw tool output is sent to an external decision service configured on this machine, such as OpenCode Zen or Alibaba Cloud Model Studio/,
      ),
    ).toBeInTheDocument();
  });

  it("omits Adapt when fewer than two candidates remain", () => {
    renderPicker({
      levels: [
        { value: "auto", label: "Auto" },
        { value: "off", label: "Off" },
        { value: "high", label: "High" },
      ],
    });
    fireEvent.click(screen.getByRole("button"));

    expect(screen.queryByText("Adapt")).not.toBeInTheDocument();
    expect(screen.getByText("Auto")).toBeInTheDocument();
    expect(screen.getByText("High")).toBeInTheDocument();
  });

  it("disables Adapt and explains the required daemon upgrade without the capability", () => {
    renderPicker({ adaptSupported: false });
    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText("Adapt").closest("button")).toBeDisabled();
    expect(screen.getByText(/daemon is too old for Adapt/)).toBeInTheDocument();
  });

  it("submits the reserved Adapt value", () => {
    const { onChange } = renderPicker({ adaptSupported: true });
    fireEvent.click(screen.getByRole("button"));
    fireEvent.click(screen.getByText("Adapt"));

    expect(onChange).toHaveBeenCalledWith("_adapt");
  });

  it("shows Adapt instead of its reserved value in read-only mode", () => {
    renderPicker({ value: "_adapt", canEdit: false });

    expect(screen.getByText("Adapt")).toBeInTheDocument();
    expect(screen.queryByText("_adapt")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps a runtime-native Auto level distinct from Adapt", () => {
    renderPicker({
      value: "auto",
      adaptSupported: true,
      levels: [
        { value: "auto", label: "Auto" },
        { value: "high", label: "High" },
        { value: "max", label: "Max" },
      ],
    });
    fireEvent.click(screen.getByRole("button"));

    expect(screen.getAllByText("Auto").length).toBeGreaterThan(0);
    expect(screen.getByText("Adapt")).toBeInTheDocument();
    expect(screen.queryByText("_adapt")).not.toBeInTheDocument();
  });

  it.each([
    ["opencode", "OpenCode Zen"],
    ["opencode-free", "OpenCode Zen (free)"],
    ["dashscope", "Alibaba Cloud Model Studio"],
    ["self-hosted", "Self-hosted"],
    ["decision.internal", "decision.internal"],
  ])("shows the %s decision source in the subtitle", (source, label) => {
    renderPicker({
      adaptSupported: true,
      adaptSnapshot: {
        status: "available",
        active_source: source,
        last_latency_ms: 290,
        decisions_ok: 12,
        decisions_fallback: 3,
        since: "2026-10-21T00:00:00Z",
        updated_at: "2026-10-21T01:00:00Z",
      },
    });
    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText(`Available · ${label} · 290ms`)).toBeInTheDocument();
  });

  it.each([
    ["opencode", "OpenCode Zen"],
    ["opencode-free", "OpenCode Zen 免费通道"],
    ["dashscope", "阿里云百炼"],
    ["self-hosted", "自部署"],
  ])("shows the %s decision source in the zh-Hans subtitle", (source, label) => {
    renderWithI18n(
      <ThinkingPicker
        value=""
        levels={CODEX_LEVELS}
        canEdit
        adaptSupported
        adaptSnapshot={{
          status: "available",
          active_source: source,
          last_latency_ms: 290,
          decisions_ok: 12,
          decisions_fallback: 3,
          since: "2026-10-21T00:00:00Z",
          updated_at: "2026-10-21T01:00:00Z",
        }}
        onChange={vi.fn()}
      />,
      { locale: "zh-Hans" },
    );
    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText(`可用 · ${label} · 290ms`)).toBeInTheDocument();
  });

  it("shows the zh-Hans disclosure naming the possible destinations", () => {
    renderWithI18n(
      <ThinkingPicker
        value=""
        levels={CODEX_LEVELS}
        canEdit
        adaptSupported
        onChange={vi.fn()}
      />,
      { locale: "zh-Hans" },
    );
    fireEvent.click(screen.getByRole("button"));

    expect(
      screen.getByText(
        "选中后，会将运行摘要（包括工具输出原文）发送给本机配置的外部决策服务，例如 OpenCode Zen、阿里云百炼。",
      ),
    ).toBeInTheDocument();
  });

  it("uses a neutral status when no snapshot is available", () => {
    renderPicker({ adaptSupported: true, adaptSnapshot: null });
    fireEvent.click(screen.getByRole("button"));

    expect(screen.getByText("Status unknown")).toBeInTheDocument();
  });
});
