import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TaskMessagePayload } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { ChatThinkingStream } from "./chat-thinking-stream";

function tagged(seq: number, level: string): TaskMessagePayload {
  return {
    task_id: "task",
    issue_id: "",
    seq,
    type: "thinking",
    metadata: { thinking: { level, mode: "fixed" } },
  };
}

function renderStream(taskMessages: TaskMessagePayload[]) {
  return renderWithI18n(
    <ChatThinkingStream
      pendingTask={{ task_id: "task", status: "running", created_at: "2026-10-21T00:00:00Z" }}
      foldKey="task"
      items={[]}
      isActivePhase
      isStreaming
      rawTaskMessages={taskMessages}
      availability={undefined}
    />,
  );
}

afterEach(cleanup);

describe("ChatThinkingStream thinking-level badge", () => {
  it("shows the current level between the stage label and the elapsed time", () => {
    const { container } = renderStream([tagged(1, "xhigh")]);
    expect(screen.getByText("xhigh")).toBeInTheDocument();
    expect(container.textContent).toContain("Thinkingxhigh");
  });

  it("renders no badge for streams without metadata", () => {
    const { container } = renderStream([
      { task_id: "task", issue_id: "", seq: 1, type: "thinking", content: "planning" },
    ]);
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
    expect(container.textContent).toContain("Thinking");
  });
});
