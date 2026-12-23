import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskMessagePayload } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { TaskStatusPill } from "./task-status-pill";

function tagged(seq: number, level: string): TaskMessagePayload {
  return {
    task_id: "task",
    issue_id: "",
    seq,
    type: "thinking",
    metadata: { thinking: { level, mode: "fixed" } },
  };
}

function renderPill(taskMessages: TaskMessagePayload[]) {
  return renderWithI18n(
    <TaskStatusPill
      pendingTask={{ task_id: "task", status: "running", created_at: "2026-10-21T00:00:00Z" }}
      taskMessages={taskMessages}
      availability={undefined}
    />,
  );
}

afterEach(cleanup);

describe("TaskStatusPill thinking-level badge", () => {
  it("shows the current level between the stage label and the elapsed time", () => {
    const { container } = renderPill([tagged(1, "xhigh")]);
    expect(screen.getByText("xhigh")).toBeInTheDocument();
    expect(container.textContent).toContain("Thinking · xhigh · ");
  });

  it("renders no badge for streams without metadata", () => {
    const { container } = renderPill([
      { task_id: "task", issue_id: "", seq: 1, type: "thinking", content: "planning" },
    ]);
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
    expect(container.textContent).toContain("Thinking · ");
    expect(container.textContent).not.toContain("Thinking · ·");
  });
});
