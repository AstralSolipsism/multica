// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SkillSummary } from "@multica/core/types";
import { EMPTY_SKILL_FILTERS } from "@multica/core/skills/stores";
import {
  matchesSkillSearch,
  rowMatchesFilters,
  type SkillRow,
} from "./skill-list-filter";

function makeRow(overrides: Partial<SkillSummary> = {}): SkillRow {
  return {
    skill: {
      id: "skill-1",
      workspace_id: "ws-1",
      name: "review-helper",
      description: "",
      config: {},
      created_by: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      ...overrides,
    },
    agents: [],
    creator: null,
    runtime: null,
    originType: "manual",
    canEdit: true,
  };
}

describe("matchesSkillSearch Labrastro regressions", () => {
  it("matches trimmed, case-insensitive names and descriptions", () => {
    const row = makeRow({
      name: "Review Helper",
      description: "Pull request review",
    });
    expect(matchesSkillSearch(row, "")).toBe(true);
    expect(matchesSkillSearch(row, "  review helper ")).toBe(true);
    expect(matchesSkillSearch(row, "pull request")).toBe(true);
    expect(matchesSkillSearch(row, "deploy")).toBe(false);
  });

  it("matches Chinese names by pinyin without changing row filters", () => {
    const row = makeRow({ name: "审核助手" });
    expect(matchesSkillSearch(row, "shenhe")).toBe(true);
    expect(matchesSkillSearch(row, "shzs")).toBe(true);
    expect(rowMatchesFilters(row, EMPTY_SKILL_FILTERS)).toBe(true);
  });
});
