/** Deterministic, schema-shaped graphs shared by DAG tests and E2E fixtures. */

export type IssueGraphFixtureDatasetName =
  | "accept-5000" | "stress-5000" | "1000" | "2500" | "10000" | "big-line" | "empty";

export interface IssueGraphFixtureProfile {
  doneLineShare: number;
  lineDoneRatio: [number, number];
  frontierShare: number;
  cancelledShare: number;
  crossLineShare: number;
}
export interface IssueGraphFixtureConfig {
  name: string;
  totalTasks: number;
  singleLine?: boolean;
  profile: IssueGraphFixtureProfile;
  seed: string;
}

const STRESS_PROFILE: IssueGraphFixtureProfile = {
  doneLineShare: 0.1, lineDoneRatio: [0.3, 0.65], frontierShare: 0.14,
  cancelledShare: 0.02, crossLineShare: 0.21,
};
const ACCEPT_PROFILE: IssueGraphFixtureProfile = {
  doneLineShare: 0.58, lineDoneRatio: [0.55, 0.85], frontierShare: 0.18,
  cancelledShare: 0.02, crossLineShare: 0.21,
};
const dataset = (name: IssueGraphFixtureDatasetName, totalTasks: number, profile = STRESS_PROFILE, singleLine?: boolean): IssueGraphFixtureConfig =>
  ({ name, totalTasks, profile, seed: `dag-${name}`, singleLine });
export const ISSUE_GRAPH_FIXTURE_DATASETS: Record<IssueGraphFixtureDatasetName, IssueGraphFixtureConfig> = {
  "accept-5000": dataset("accept-5000", 5_000, ACCEPT_PROFILE),
  "stress-5000": dataset("stress-5000", 5_000),
  "1000": dataset("1000", 1_000),
  "2500": dataset("2500", 2_500),
  "10000": dataset("10000", 10_000),
  "big-line": dataset("big-line", 1_000, STRESS_PROFILE, true),
  empty: dataset("empty", 0),
};

export interface SyntheticGraphRunSummary {
  queued: number; dispatched: number; running: number; waiting_local_directory: number; captured_at: string;
}
export interface SyntheticGraphNode {
  id: string; identifier: string; title: string; status: string; status_category: string; revision: number;
  parent_issue_id: string | null; has_restricted_parent: boolean; project_id: string | null;
  stage: number | null; priority: string; assignee: { id: string; type: string } | null;
  role: "match" | "context"; run_summary: SyntheticGraphRunSummary | null;
  dependency_summary: { visible_unsatisfied_count: number; has_restricted_blockers: boolean; dependency_version: string } | null;
}
export interface SyntheticGraphEdge {
  source_edge_id: string; source: string; target: string; type: "blocked_by";
}
export interface SyntheticIssueGraph {
  schema_version: 1; snapshot_id: string; topology_id: string; captured_at: string; complete: true;
  scope: { type: "workspace" | "project"; project_id: string | null }; focus_issue_id: string | null;
  matched_count: number; context_count: number; nodes: SyntheticGraphNode[]; edges: SyntheticGraphEdge[];
  projects: { id: string; title: string }[]; has_restricted_context: boolean;
}

const CATEGORIES: Record<string, string> = {
  backlog: "unstarted", todo: "unstarted", in_progress: "started", done: "done", cancelled: "closed",
};
 
export function buildIssueGraphFixture(input: IssueGraphFixtureDatasetName | IssueGraphFixtureConfig): SyntheticIssueGraph {
  const config = typeof input === "string" ? ISSUE_GRAPH_FIXTURE_DATASETS[input] : input;
  const graph: SyntheticIssueGraph = {
    schema_version: 1, snapshot_id: `${config.seed}-snapshot`, topology_id: `${config.seed}-topology`,
    captured_at: "2026-10-01T00:00:00.000Z", complete: true,
    scope: { type: "workspace", project_id: null }, focus_issue_id: null,
    matched_count: config.totalTasks, context_count: 0, nodes: [], edges: [],
    projects: config.totalTasks ? [{ id: "project-1", title: "Synthetic project" }] : [],
    has_restricted_context: false,
  };
  if (!config.totalTasks) return graph;

  const nodes = graph.nodes;
  const makeNode = (title: string, parent: SyntheticGraphNode | null): SyntheticGraphNode => {
    const node: SyntheticGraphNode = {
      id: `00000000-0000-4000-8000-${String(nodes.length + 1).padStart(12, "0")}`,
      identifier: `GAME-${nodes.length + 1}`, title,
      status: "todo", status_category: "unstarted", revision: 1,
      parent_issue_id: parent?.id ?? null, has_restricted_parent: false,
      project_id: "project-1", stage: parent ? 1 + (nodes.length % 6) : null,
      priority: "none", assignee: null, role: "match", run_summary: null, dependency_summary: null,
    };
    nodes.push(node);
    return node;
  };
  const lineCount = config.singleLine ? 1 : Math.max(6, Math.round(config.totalTasks / 35));
  const lines: { root: SyntheticGraphNode; members: SyntheticGraphNode[]; leaves: SyntheticGraphNode[] }[] = [];
  for (let line = 0; line < lineCount; line++) {
    const root = makeNode(`Line ${line + 1}`, null);
    const phase = config.singleLine ? null : makeNode(`Phase ${line + 1}`, root);
    const size = Math.floor(config.totalTasks / lineCount) + (line < config.totalTasks % lineCount ? 1 : 0);
    const leaves = Array.from({ length: size - (config.singleLine ? 1 : 2) }, (_, i) => makeNode(`Task ${line + 1}.${i + 1}`, phase ?? root));
    lines.push({ root, members: [...(phase ? [root, phase] : [root]), ...leaves], leaves });
  }
  const edge = (source: SyntheticGraphNode, target: SyntheticGraphNode) => graph.edges.push({
    source_edge_id: `manual:${target.id}:${source.id}`, source: source.id, target: target.id, type: "blocked_by",
  });
  const hiddenLines = config.singleLine ? 0 : Math.min(lineCount - 1, Math.max(1, Math.round(lineCount * config.profile.doneLineShare)));
  lines.forEach(({ root, members, leaves }, line) => {
    if (line < hiddenLines) {
      for (const node of members) node.status = "done";
      leaves[Math.min(2, leaves.length - 1)]!.status = "cancelled";
    } else {
      const { lineDoneRatio: [low, high], frontierShare, cancelledShare } = config.profile;
      const done = Math.floor(leaves.length * (low + (high - low) * (line / Math.max(1, lineCount - 1))));
      const frontier = Math.max(1, Math.round(leaves.length * frontierShare));
      leaves.forEach((leaf, i) => {
        leaf.status = i < done ? "done" : i < done + frontier ? "in_progress" : i % Math.max(2, Math.round(1 / cancelledShare)) === 0 ? "cancelled" : i % 2 ? "todo" : "backlog";
      });
      root.status = "in_progress";
      if (!config.singleLine) nodes.find((node) => node.id === leaves[0]!.parent_issue_id)!.status = "in_progress";
    }
    for (let i = 1; i < leaves.length; i++) {
      edge(leaves[i - 1]!, leaves[i]!);
      if (i > 1) edge(leaves[i - 2]!, leaves[i]!);
    }
    if (line > 0) {
      const earlier = lines.slice(0, line);
      const stride = Math.max(1, Math.round(1 / config.profile.crossLineShare));
      leaves.forEach((leaf, i) => {
        if (i % stride !== 0) return;
        const source = earlier[(i + line) % earlier.length]!.leaves;
        edge(source[(i * 3) % source.length]!, leaf);
      });
    }
  });
  if (hiddenLines) edge(lines[0]!.leaves[Math.min(2, lines[0]!.leaves.length - 1)]!, lines[hiddenLines]!.leaves[0]!);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const unsatisfied = new Map<string, number>();
  for (const edge of graph.edges) {
    if (!["done", "cancelled"].includes(byId.get(edge.source)!.status))
      unsatisfied.set(edge.target, (unsatisfied.get(edge.target) ?? 0) + 1);
  }
  for (const node of nodes) {
    node.status_category = CATEGORIES[node.status]!;
    node.dependency_summary = { visible_unsatisfied_count: unsatisfied.get(node.id) ?? 0, has_restricted_blockers: false, dependency_version: `${config.seed}-${node.id}` };
  }
  return graph;
}
