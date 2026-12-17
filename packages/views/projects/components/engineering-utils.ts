import type { EngineeringConfig, EngineeringStage, IssueGraphNode } from "@multica/core/api";
import { normalizeIssueStatusCategory } from "@multica/core/issue-statuses/queries";
import { compareRfc3339Nano } from "@multica/core/projects/queries";
import type { Agent, Member, Project, TimelineEntry } from "@multica/core/types";

export const STRIXNOVA_ENGINEERING_SKILLS = [
  "strixnova-discovery",
  "strixnova-architecture-and-slicing",
  "strixnova-tdd-and-debugging",
  "strixnova-deck",
] as const;

function decisionCard(content: string, language: "html" | "markdown"): boolean {
  const legacy = language === "html"
    ? /^ {0,3}```html[^\n]*title="决策卡[^"]*"/m
    : /^ {0,3}```markdown[^\n]*title="决策卡[^"]*"/m;
  if (legacy.test(content)) return true;
  return language === "html"
    && /^ {0,3}```html(?=[^\n]*\bsrc="[^"]+\.html")(?=[^\n]*\btitle="决策：[^"]*")[^\n]*/m.test(content);
}

export function engineeringDecisionKind(
  entry: TimelineEntry | null,
  deciderIds: readonly string[] = [],
): "card" | "mention" | null {
  if (!entry?.content || entry.resolved_at || entry.deleted_at) return null;
  if (decisionCard(entry.content, "html") || decisionCard(entry.content, "markdown")) return "card";
  return deciderIds.some((id) => entry.content?.includes(`mention://member/${id}`)) ? "mention" : null;
}

export function selectEngineeringComment(
  entries: readonly TimelineEntry[],
  deciderIds: readonly string[] = [],
  excludedIds?: ReadonlySet<string>,
): TimelineEntry | null {
  const comments = entries.filter((entry) => entry.type === "comment");
  const byId = new Map(comments.map((entry) => [entry.id, entry]));
  const hasResolvedAncestor = (entry: TimelineEntry) => {
    const visited = new Set<string>();
    let ancestorId = entry.parent_id;
    while (ancestorId && !visited.has(ancestorId)) {
      visited.add(ancestorId);
      const ancestor = byId.get(ancestorId);
      if (!ancestor) break;
      if (ancestor.resolved_at) return true;
      ancestorId = ancestor.parent_id;
    }
    return false;
  };
  const unresolved = comments
    .filter((entry) => !entry.resolved_at && !hasResolvedAncestor(entry))
    .filter((entry) => !entry.deleted_at && entry.content?.trim() && !excludedIds?.has(entry.id))
    .sort((a, b) => compareRfc3339Nano(b.created_at, a.created_at) || b.id.localeCompare(a.id));
  return unresolved.find((entry) => decisionCard(entry.content!, "html"))
    ?? unresolved.find((entry) => decisionCard(entry.content!, "markdown"))
    ?? unresolved.find((entry) => engineeringDecisionKind(entry, deciderIds) === "mention")
    ?? unresolved.find((entry) => !entry.parent_id)
    ?? null;
}

export interface EngineeringPermissions {
  isAdmin: boolean;
  isDecider: boolean;
  deciderIds: string[];
}

export function engineeringPermissions(
  userId: string | undefined,
  members: readonly Member[],
  project: Project | undefined,
  config: EngineeringConfig,
): EngineeringPermissions {
  const adminIds = members.filter((member) => member.role === "owner" || member.role === "admin").map((member) => member.user_id);
  const deciderIds = new Set(adminIds);
  if (config.deciderMemberIds.length > 0) {
    for (const id of config.deciderMemberIds) deciderIds.add(id);
  } else if (project?.lead_type === "member" && project.lead_id) {
    deciderIds.add(project.lead_id);
  }
  return {
    isAdmin: !!userId && adminIds.includes(userId),
    isDecider: !!userId && deciderIds.has(userId),
    deciderIds: [...deciderIds].sort(),
  };
}

export type EngineeringStageStatus = "completed" | "review" | "current" | "locked";

export interface EngineeringStageSummary {
  stage: number;
  title: string;
  goal: string;
  status: EngineeringStageStatus;
  total: number;
  closed: number;
  blocked: number;
  inReview: number;
  inProgress: number;
  todo: number;
  tasks: IssueGraphNode[];
}

export interface EngineeringRoadmap {
  stages: EngineeringStageSummary[];
  outside: IssueGraphNode[];
}

export function isClosedEngineeringNode(node: IssueGraphNode): boolean {
  const category = normalizeIssueStatusCategory(node.statusCategory);
  return category === "done" || category === "closed";
}

type EngineeringTaskGroup = "blocked" | "in_review" | "in_progress" | "todo" | "completed";

export function engineeringTaskGroup(node: IssueGraphNode): EngineeringTaskGroup {
  if (isClosedEngineeringNode(node)) return "completed";
  if (node.status === "blocked" || node.status === "in_review") return node.status;
  return normalizeIssueStatusCategory(node.statusCategory) === "started" ? "in_progress" : "todo";
}

export function engineeringStageNumbers(configured: Iterable<number>, bound: Iterable<number>, current: number) {
  const numbers = new Set([...configured, ...bound]);
  if (current <= Math.max(0, ...numbers)) numbers.add(current);
  return [...numbers].sort((a, b) => a - b);
}

export function resolveEngineeringIssueMilestones(
  issues: readonly { id: string; parent_issue_id?: string | null }[],
  nodes: readonly Pick<IssueGraphNode, "id" | "parentIssueId">[],
  issueMilestones: Readonly<Record<string, number>> = {},
): Readonly<Record<string, number>> {
  const parentById = new Map<string, string | null>();
  for (const node of nodes) parentById.set(node.id, node.parentIssueId ?? null);
  for (const issue of issues) {
    if (!parentById.has(issue.id)) parentById.set(issue.id, issue.parent_issue_id ?? null);
  }
  const resolved: Record<string, number> = {};
  for (const issue of issues) {
    let currentId: string | null | undefined = issue.id;
    const visited = new Set<string>();
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const bound = issueMilestones[currentId];
      if (bound !== undefined) {
        resolved[issue.id] = bound;
        break;
      }
      currentId = parentById.get(currentId) ?? null;
    }
  }
  return resolved;
}

export function buildEngineeringRoadmap(
  nodes: readonly IssueGraphNode[],
  configuredStages: readonly EngineeringStage[],
  currentStage: number,
  issueMilestones: Readonly<Record<string, number>> = {},
): EngineeringRoadmap {
  const tasksByStage = new Map<number, IssueGraphNode[]>();
  const outside: IssueGraphNode[] = [];
  for (const node of nodes) {
    const milestone = issueMilestones[node.id];
    if (milestone !== undefined) {
      const tasks = tasksByStage.get(milestone) ?? [];
      tasks.push(node);
      tasksByStage.set(milestone, tasks);
    } else if (!isClosedEngineeringNode(node) && !node.title.startsWith("Wiki 讨论 · ")) {
      outside.push(node);
    }
  }

  const configuredByStage = new Map(configuredStages.map((stage) => [stage.stage, stage]));
  const stageNumbers = engineeringStageNumbers(configuredByStage.keys(), tasksByStage.keys(), currentStage);
  const stages = stageNumbers.map((stage) => {
    const configured = configuredByStage.get(stage);
    const tasks = tasksByStage.get(stage) ?? [];
    const counts = { completed: 0, blocked: 0, in_review: 0, in_progress: 0, todo: 0 };
    for (const task of tasks) counts[engineeringTaskGroup(task)]++;
    const closed = counts.completed;
    const status: EngineeringStageStatus = stage < currentStage
      ? "completed"
      : stage > currentStage
        ? "locked"
        : tasks.length > 0 && closed === tasks.length ? "review" : "current";
    return {
      stage,
      title: configured?.title ?? "",
      goal: configured?.goal ?? "",
      status,
      total: tasks.length,
      closed,
      blocked: counts.blocked,
      inReview: counts.in_review,
      inProgress: counts.in_progress,
      todo: counts.todo,
      tasks,
    };
  });
  return { stages, outside };
}

export interface StrixnovaSkillBinding {
  agent: Agent;
  skills: string[];
}

export function strixnovaSkillBindings(agents: readonly Agent[]): StrixnovaSkillBinding[] {
  const coreSkills = new Set<string>(STRIXNOVA_ENGINEERING_SKILLS);
  return agents.flatMap((agent) => {
    if (agent.archived_at) return [];
    const skills = (agent.skills ?? [])
      .filter((skill) => skill.enabled !== false && coreSkills.has(skill.name))
      .map((skill) => skill.name)
      .sort((a, b) => STRIXNOVA_ENGINEERING_SKILLS.indexOf(a as typeof STRIXNOVA_ENGINEERING_SKILLS[number]) - STRIXNOVA_ENGINEERING_SKILLS.indexOf(b as typeof STRIXNOVA_ENGINEERING_SKILLS[number]));
    return skills.length ? [{ agent, skills }] : [];
  });
}

export type WikiActivityKindKey = "create" | "content" | "rename" | "move" | "archive" | "restore" | "rollback" | "unknown";

/** Map a wiki revision kind to the i18n activityKind key; unknown kinds degrade to "unknown". */
export function wikiActivityKindKey(kind: string): WikiActivityKindKey {
  const known: readonly string[] = ["create", "content", "rename", "move", "archive", "restore", "rollback"];
  return known.includes(kind) ? (kind as WikiActivityKindKey) : "unknown";
}
