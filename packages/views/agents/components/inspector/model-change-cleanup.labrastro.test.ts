// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { RuntimeModel } from "@multica/core/types";
import { buildModelChangeUpdate } from "./model-change-cleanup";

const CATALOG: RuntimeModel[] = [
  {
    id: "gpt-5.6-sol",
    label: "GPT-5.6 Sol",
    thinking: {
      supported_levels: [
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
      ],
    },
  },
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    thinking: { supported_levels: [{ value: "medium", label: "Medium" }] },
  },
];

describe("buildModelChangeUpdate Adapt", () => {
  it("keeps Adapt when the new model still has two candidates", () => {
    expect(
      buildModelChangeUpdate({
        provider: "codex",
        model: "gpt-5.6-sol",
        thinkingLevel: "_adapt",
        serviceTier: "",
        catalog: CATALOG,
      }),
    ).toEqual({ model: "gpt-5.6-sol" });
  });

  it("clears Adapt when the new model has fewer than two candidates", () => {
    expect(
      buildModelChangeUpdate({
        provider: "codex",
        model: "gpt-5.5",
        thinkingLevel: "_adapt",
        serviceTier: "",
        catalog: CATALOG,
      }),
    ).toEqual({ model: "gpt-5.5", thinking_level: "" });
  });
});
