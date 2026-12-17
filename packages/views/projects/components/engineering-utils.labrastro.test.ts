// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EngineeringConfig, EngineeringStage, IssueGraphNode } from "@multica/core/api";
import type { Agent, Member, Project, TimelineEntry } from "@multica/core/types";
import {
  buildEngineeringRoadmap,
  engineeringPermissions,
  resolveEngineeringIssueMilestones,
  selectEngineeringComment,
  strixnovaSkillBindings,
} from "./engineering-utils";

const comment = (
  id: string,
  content: string,
  createdAt: string,
  options: { parentId?: string | null; resolvedAt?: string | null } = {},
): TimelineEntry => ({
  id,
  type: "comment",
  actor_type: "member",
  actor_id: "user-1",
  created_at: createdAt,
  content,
  parent_id: options.parentId ?? null,
  resolved_at: options.resolvedAt ?? null,
});
const config = (deciderMemberIds: string[] = []) => ({ deciderMemberIds }) as EngineeringConfig;
const members = [
  { user_id: "owner-1", role: "owner" },
  { user_id: "member-1", role: "member" },
  { user_id: "lead-1", role: "member" },
] as Member[];
const node = (
  id: string,
  stage: number | null,
  status = "todo",
  statusCategory = "unstarted",
  parentIssueId: string | null = null,
) => ({
  id,
  identifier: `OL-${id}`,
  title: `Task ${id}`,
  stage,
  status,
  statusCategory,
  parentIssueId,
}) as IssueGraphNode;

describe("selectEngineeringComment", () => {
  it("prefers an unresolved HTML decision card over every other format", () => {
    const entries = [
      comment("html", "preface\n```html title=\"决策卡：交付方案\"\ncontent", "2026-01-01T00:00:00Z"),
      comment("markdown", "```markdown title=\"决策卡：交付方案\"\ncontent", "2026-01-03T00:00:00Z"),
      comment("plain", "Anything can be the first line", "2026-01-04T00:00:00Z"),
      comment("reply", "```html title=\"决策卡：回复\"\ncontent", "2026-01-05T00:00:00Z", { parentId: "html" }),
    ];
    expect(selectEngineeringComment(entries)?.id).toBe("reply");
  });

  it("selects v3 attachment cards inside unresolved replies and ignores resolved threads", () => {
    const entries = [
      comment("root", "delegate", "2026-01-01T00:00:00Z"),
      comment("reply", "```html src=\"decision.html\" title=\"决策：OL-1474\"\ncontent", "2026-01-02T00:00:00Z", { parentId: "root" }),
      comment("resolved-root", "done", "2026-01-03T00:00:00Z", { resolvedAt: "2026-01-04T00:00:00Z" }),
      comment("resolved-reply", "```html src=\"decision.html\" title=\"决策：old\"\ncontent", "2026-01-05T00:00:00Z", { parentId: "resolved-root" }),
    ];
    expect(selectEngineeringComment(entries)?.id).toBe("reply");
  });

  it("uses Markdown decision cards as the next structured fallback", () => {
    const entries = [
      comment("old", "plain", "2026-01-01T00:00:00Z"),
      comment("card", "任意首行\n```markdown title=\"决策卡 v2\"\ncontent", "2026-01-02T00:00:00Z"),
      comment("new", "newest unresolved", "2026-01-03T00:00:00Z"),
    ];
    expect(selectEngineeringComment(entries)?.id).toBe("card");
  });

  it("supports structured decider mentions without inspecting a fixed first line", () => {
    const entries = [
      comment("mention", "Arbitrary prose\n[@Master](mention://member/decider-1)", "2026-01-01T00:00:00Z"),
      comment("new", "newest unresolved", "2026-01-03T00:00:00Z"),
    ];
    expect(selectEngineeringComment(entries, ["decider-1"])?.id).toBe("mention");
  });

  it("falls back to the newest unresolved root and returns null when every root is resolved", () => {
    const unresolved = [
      comment("old", "plain", "2026-01-01T00:00:00Z"),
      comment("new", "latest root", "2026-01-03T00:00:00Z"),
      comment("reply", "latest reply", "2026-01-04T00:00:00Z", { parentId: "new" }),
    ];
    expect(selectEngineeringComment(unresolved)?.id).toBe("new");
    const resolved = [
      comment("old", "plain", "2026-01-01T00:00:00Z", { resolvedAt: "2026-01-02T00:00:00Z" }),
      comment("resolved-card", "```html title=\"决策卡\"\ncontent", "2026-01-02T00:00:00Z", { resolvedAt: "2026-01-03T00:00:00Z" }),
      comment("resolved-new", "resolved root", "2026-01-04T00:00:00Z", { resolvedAt: "2026-01-05T00:00:00Z" }),
    ];
    expect(selectEngineeringComment(resolved)).toBeNull();
    expect(selectEngineeringComment([])).toBeNull();
  });

  it("selects the newest card at nanosecond precision", () => {
    const card = "```html title=\"决策卡\"\ncontent";
    const entries = [
      comment("newer", card, "2026-01-01T00:00:00.123000001Z"),
      comment("older", card, "2026-01-01T00:00:00.123Z"),
    ];
    expect(selectEngineeringComment(entries)?.id).toBe("newer");
  });

  it("walks the full ancestor chain before treating a nested card as unresolved", () => {
    const resolvedThread = [
      comment("resolved-root", "done", "2026-01-01T00:00:00Z", { resolvedAt: "2026-01-02T00:00:00Z" }),
      comment("middle", "reply", "2026-01-02T00:00:00Z", { parentId: "resolved-root" }),
      comment("nested-card", "```html src=\"decision.html\" title=\"决策：old\"\ncontent", "2026-01-03T00:00:00Z", { parentId: "middle" }),
    ];
    expect(selectEngineeringComment(resolvedThread)).toBeNull();
    expect(selectEngineeringComment([
      ...resolvedThread,
      comment("active", "current discussion", "2026-01-04T00:00:00Z"),
    ])?.id).toBe("active");
  });
});

describe("engineeringPermissions", () => {
  it("includes admins and the human project lead by default", () => {
    const project = { lead_type: "member", lead_id: "lead-1" } as Project;
    expect(engineeringPermissions("lead-1", members, project, config())).toEqual({ isAdmin: false, isDecider: true, deciderIds: ["lead-1", "owner-1"] });
    expect(engineeringPermissions("member-1", members, project, config()).isDecider).toBe(false);
  });

  it("uses the explicit decider list while retaining admins", () => {
    const result = engineeringPermissions("member-1", members, undefined, config(["member-1"]));
    expect(result).toEqual({ isAdmin: false, isDecider: true, deciderIds: ["member-1", "owner-1"] });
    expect(engineeringPermissions("lead-1", members, undefined, config(["member-1"])).isDecider).toBe(false);
  });
});

describe("buildEngineeringRoadmap", () => {
  it("supports dynamic milestones beyond five and keeps every explicitly bound task", () => {
    const tasks = Array.from({ length: 7 }, (_, index) => node(String(index + 1), null));
    const milestones = Object.fromEntries(tasks.map((task) => [task.id, 7]));
    const configured: EngineeringStage[] = [
      { stage: 2, title: "Foundation", goal: "Contracts" },
      { stage: 7, title: "Frontend", goal: "All views" },
    ];
    const roadmap = buildEngineeringRoadmap([...tasks, node("outside", null)], configured, 7, milestones);
    expect(roadmap.stages.map((stage) => stage.stage)).toEqual([2, 7]);
    expect(roadmap.stages[1]).toMatchObject({ title: "Frontend", total: 7, todo: 7, status: "current" });
    expect(roadmap.stages[1]?.tasks).toHaveLength(7);
    expect(roadmap.outside.map((task) => task.id)).toEqual(["outside"]);
  });

  it("omits empty and post-finish pointers and excludes Wiki carriers from active work", () => {
    const tasks = [node("real", null), { ...node("wiki", null), title: "Wiki 讨论 · Plan" }];
    expect(buildEngineeringRoadmap([], [], 1).stages).toEqual([]);
    const empty = buildEngineeringRoadmap(tasks, [], 3);
    expect(empty.stages).toEqual([]);
    expect(empty.outside.map((task) => task.id)).toEqual(["real"]);
    const finished = buildEngineeringRoadmap(tasks, [], 4, { real: 3 });
    expect(finished.stages.map(({ stage, status }) => [stage, status])).toEqual([[3, "completed"]]);
  });

  it("includes sparse task and current milestones and derives gate states", () => {
    const roadmap = buildEngineeringRoadmap([
      node("done-1", null, "done", "done"),
      node("review-1", null, "in_review", "started"),
      node("blocked-6", null, "blocked", "started"),
    ], [], 6, { "done-1": 1, "review-1": 6, "blocked-6": 6 });
    expect(roadmap.stages.map((stage) => [stage.stage, stage.status])).toEqual([[1, "completed"], [6, "current"]]);
    expect(roadmap.stages[1]).toMatchObject({ blocked: 1, inReview: 1, total: 2 });
    const review = buildEngineeringRoadmap([node("done-6", null, "done", "done")], [], 6, { "done-6": 6 });
    expect(review.stages[0]?.status).toBe("review");
    const emptyCurrent = buildEngineeringRoadmap([], [{ stage: 6, title: "Empty", goal: "" }], 6);
    expect(emptyCurrent.stages[0]?.status).toBe("current");
  });

  it("counts progress and queued issues from the graph's wire categories", () => {
    const roadmap = buildEngineeringRoadmap([
      node("active", null, "in_progress", "in_progress"),
      node("queued", null, "todo", "todo"),
    ], [], 1, { active: 1, queued: 1 });
    expect(roadmap.stages[0]).toMatchObject({ total: 2, inProgress: 1, todo: 1 });
  });

  it("counts custom started statuses in progress just like the task grouping", () => {
    const roadmap = buildEngineeringRoadmap([
      node("qa", null, "qa", "started"),
      node("blocked", null, "blocked", "started"),
      node("review", null, "in_review", "started"),
    ], [], 1, { qa: 1, blocked: 1, review: 1 });
    expect(roadmap.stages[0]).toMatchObject({ inProgress: 1, blocked: 1, inReview: 1 });
  });

  it("ignores sub-issue stage barriers and counts only explicitly bound milestone nodes (2A)", () => {
    const roadmap = buildEngineeringRoadmap([
      node("bound-parent", null, "in_progress", "started"),
      node("sub-stage-1", 1, "todo", "unstarted", "bound-parent"),
      node("sub-stage-2", 2, "done", "done", "bound-parent"),
      node("closed-unbound", null, "done", "done"),
      node("open-unbound", null),
    ], [], 1, { "bound-parent": 1 });
    expect(roadmap.stages.map((s) => s.stage)).toEqual([1]);
    expect(roadmap.stages[0]?.tasks.map((task) => task.id)).toEqual(["bound-parent"]);
    expect(roadmap.outside.map((task) => task.id)).toEqual(["sub-stage-1", "open-unbound"]);
  });

  it("resolves effective issue milestones across parent chains with cycle protection", () => {
    const nodes = [
      node("m4-root", null, "blocked", "started"),
      node("m4-child", 2, "backlog", "unstarted", "m4-root"),
      node("m4-grandchild", 3, "blocked", "started", "m4-child"),
      node("m2-root", null, "in_progress", "started"),
      node("m2-child", 1, "blocked", "started", "m2-root"),
      node("override-child", 1, "blocked", "started", "m2-root"),
      node("cycle-a", null, "blocked", "started", "cycle-b"),
      node("cycle-b", null, "blocked", "started", "cycle-a"),
    ];
    const resolved = resolveEngineeringIssueMilestones(
      [
        { id: "m4-root" },
        { id: "m4-grandchild" },
        { id: "m2-child" },
        { id: "override-child" },
        { id: "unbound-root", parent_issue_id: null },
        { id: "cycle-a" },
      ],
      nodes,
      { "m4-root": 4, "m2-root": 2, "override-child": 3 },
    );
    expect(resolved).toEqual({
      "m4-root": 4,
      "m4-grandchild": 4,
      "m2-child": 2,
      "override-child": 3,
    });
  });
});

describe("strixnovaSkillBindings", () => {
  it("lists only active agents and enabled core engineering skills", () => {
    const agents = [
      {
        id: "agent-1",
        name: "Frontend",
        archived_at: null,
        skills: [
          { name: "strixnova-deck", enabled: true },
          { name: "strixnova-discovery" },
          { name: "other-skill", enabled: true },
        ],
      },
      {
        id: "agent-2",
        name: "Archived",
        archived_at: "2026-01-01T00:00:00Z",
        skills: [{ name: "strixnova-deck" }],
      },
      {
        id: "agent-3",
        name: "Disabled",
        archived_at: null,
        skills: [{ name: "strixnova-tdd-and-debugging", enabled: false }],
      },
    ] as Agent[];
    expect(strixnovaSkillBindings(agents)).toEqual([{
      agent: agents[0],
      skills: ["strixnova-discovery", "strixnova-deck"],
    }]);
  });
});
