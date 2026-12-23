import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type {
  TaskMessagePayload,
  TaskMessageThinkingMetadata,
} from "@multica/core/types/events";
import { renderWithI18n } from "../test/i18n";
import {
  ThinkingLevelBadge,
  ThinkingRunSummaryBadge,
} from "./thinking-level-badge";

function message(
  seq: number,
  thinking?: TaskMessageThinkingMetadata,
  type: TaskMessagePayload["type"] = "thinking",
): TaskMessagePayload {
  return {
    task_id: "task",
    issue_id: "issue",
    seq,
    type,
    metadata: thinking ? { thinking } : undefined,
  };
}

const fixed = (level: string): TaskMessageThinkingMetadata => ({ level, mode: "fixed" });

function chip(label: string | RegExp) {
  return screen.getByText(label).closest<HTMLElement>('[data-slot="tooltip-trigger"]')!;
}

async function tooltipOf(label: string | RegExp) {
  await userEvent.hover(chip(label));
  const content = await screen.findByText((_, node) =>
    node?.getAttribute?.("data-slot") === "tooltip-content" &&
    (node.textContent?.length ?? 0) > 0,
  );
  return content;
}

afterEach(cleanup);

describe("ThinkingLevelBadge", () => {
  it("renders nothing for runs without metadata", () => {
    const { container } = renderWithI18n(<ThinkingLevelBadge messages={[message(1), message(2)]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the level, including while a tool runs, and explains it on hover", async () => {
    renderWithI18n(
      <ThinkingLevelBadge messages={[message(1, fixed("xhigh"), "tool_use")]} />,
    );
    const tooltip = await tooltipOf("xhigh");
    expect(tooltip).toHaveTextContent("Fixed level");
  });

  it("exposes the level to keyboard users", async () => {
    renderWithI18n(
      <ThinkingLevelBadge messages={[message(1, fixed("high"))]} />,
    );
    await userEvent.tab();
    expect(chip("high")).toHaveFocus();
    expect(await screen.findByText("Fixed level")).toBeInTheDocument();
  });
});

describe("ThinkingRunSummaryBadge", () => {
  it("renders nothing for runs without metadata", () => {
    const { container } = renderWithI18n(<ThinkingRunSummaryBadge messages={[message(1)]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("summarizes a fixed run", () => {
    renderWithI18n(
      <ThinkingRunSummaryBadge messages={[message(1, fixed("ultra"))]} />,
    );
    expect(screen.getByText("Fixed · ultra")).toBeInTheDocument();
  });
});
