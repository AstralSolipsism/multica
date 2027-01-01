// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EngineeringStage, IssueGraphNode } from "@multica/core/api";
import type { Agent, Member, Project } from "@multica/core/types";
import {
  buildEngineeringRoadmap,
  engineeringPermissions,
  resolveEngineeringIssueMilestones,
  strixnovaSkillBindings,
} from "./wiki/engineering-utils";

const members = [
  { user_id: "owner-1", role: "owner" },
  { user_id: "admin", role: "admin" },
  { user_id: "guest", role: "guest" },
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

describe("engineeringPermissions", () => {
  const project = { lead_type: "member", lead_id: "lead-1", creator_type: "member", creator_id: "member-1" } as Project;
  it("reserves decisions for the lead and owner while the creator can transfer leadership", () => {
    expect(engineeringPermissions("lead-1", members, project, []).isDecider).toBe(true);
    expect(engineeringPermissions("owner-1", members, project, []).isDecider).toBe(true);
    expect(engineeringPermissions("admin", members, project, [])).toEqual({ isDecider: false, canChangeLead: false });
    expect(engineeringPermissions("member-1", members, project, [])).toEqual({ isDecider: false, canChangeLead: true });
  });

  it.each([null, "guest", "departed"])("falls back to the creator for lead %s", (lead_id) => {
    expect(engineeringPermissions("member-1", members, { ...project, lead_id }, []).isDecider).toBe(true);
  });

  it("uses the creating agent's owner when an agent leads", () => {
    const agentLed = { ...project, lead_type: "agent", creator_type: "agent", creator_id: "agent" } as Project;
    expect(engineeringPermissions("admin", members, agentLed, [{ id: "agent", owner_id: "admin" }]).isDecider).toBe(true);
    expect(engineeringPermissions("guest", members, agentLed, [{ id: "agent", owner_id: "guest" }]).isDecider).toBe(false);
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
      nodes,
      { "m4-root": 4, "m2-root": 2, "override-child": 3 },
      [{ id: "extra-child", parent_issue_id: "m4-child" }, { id: "unbound-root", parent_issue_id: null }],
    );
    expect(resolved).toEqual({
      "m4-root": 4,
      "m4-child": 4,
      "m4-grandchild": 4,
      "extra-child": 4,
      "m2-root": 2,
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
          { name: "strixnova-tdd-and-debugging", enabled: true },
          { name: "strixnova-discovery" },
          { name: "other-skill", enabled: true },
        ],
      },
      {
        id: "agent-2",
        name: "Archived",
        archived_at: "2026-01-01T00:00:00Z",
        skills: [{ name: "strixnova-tdd-and-debugging" }],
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
      skills: ["strixnova-discovery", "strixnova-tdd-and-debugging"],
    }]);
  });
});
