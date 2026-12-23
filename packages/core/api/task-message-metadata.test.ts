// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseWithFallback } from "./schema";
import { TaskMessageListSchema } from "./schemas";
import type { TaskMessagePayload } from "../types/events";

const row = { task_id: "task", issue_id: "issue", seq: 1, type: "thinking", content: "planning" };
const parse = (metadata: unknown) => parseWithFallback<TaskMessagePayload[]>(
  [{ ...row, metadata }, { ...row, seq: 2 }],
  TaskMessageListSchema, [], { endpoint: "GET /api/tasks/:id/messages" },
);

describe("task message metadata", () => {
  it("preserves a fixed-level tag and unknown fields", () => {
    const metadata = { thinking: { level: "ultra", mode: "fixed", future: { extra: true } }, future: ["opaque"] };
    expect(parse(metadata)[0]?.metadata).toEqual(metadata);
    expect(parse({ thinking: { level: "custom-variant", mode: "fixed" } })[0]?.metadata?.thinking?.level).toBe("custom-variant");
  });

  it.each([undefined, null, [], "bad", 42, false])("degrades invalid metadata %j without losing the transcript", (value) => {
    const result = parse(value);
    expect(result).toHaveLength(2);
    expect(result[0]?.content).toBe("planning");
    expect(result[0]?.metadata).toBeUndefined();
    expect(result[1]?.metadata).toBeUndefined();
  });

  // "adapt" is the retired adaptive mode: its old transcripts carry no badge.
  it.each([null, [], "bad", {}, { mode: "fixed" }, { level: 42, mode: "fixed" }, { level: "high", mode: "adapt" }, { level: "high", mode: "future" }])(
    "degrades invalid thinking %j while retaining other metadata", (value) => {
      const result = parse({ thinking: value, future: true });
      expect(result).toHaveLength(2);
      expect(result[0]?.metadata?.thinking).toBeUndefined();
      expect(result[0]?.metadata?.future).toBe(true);
    },
  );

  it("accepts empty metadata and missing thinking", () => {
    expect(parse({})[0]?.metadata).toEqual({});
  });
});
