// @vitest-environment node

import { describe, expect, it } from "vitest";
import { mergeBuilderDraft } from "./builder-protocol";
import type { AgentDraft } from "./draft";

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

describe("agent builder protocol", () => {
  it("keeps Adapt across builder model changes only with enough candidates", () => {
    const current = { ...draft(), thinkingLevel: "_adapt" };
    const catalog = [
      {
        id: "model-2",
        label: "Model 2",
        thinking: {
          supported_levels: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
        },
      },
      {
        id: "model-3",
        label: "Model 3",
        thinking: {
          supported_levels: [{ value: "high", label: "High" }],
        },
      },
    ];

    expect(
      mergeBuilderDraft(
        current,
        { model: "model-2" },
        new Set(),
        new Set(),
        new Set(["model-1", "model-2", "model-3"]),
        catalog,
      ).thinkingLevel,
    ).toBe("_adapt");
    expect(
      mergeBuilderDraft(
        current,
        { model: "model-3" },
        new Set(),
        new Set(),
        new Set(["model-1", "model-2", "model-3"]),
        catalog,
      ).thinkingLevel,
    ).toBe("");
  });
});
