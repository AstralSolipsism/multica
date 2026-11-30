// @vitest-environment jsdom

/**
 * Summary-level tip anchor registration (OL-193), parametrized over the two
 * working-agent chip surfaces. Both render the real AgentAvatarStack inside a
 * real TipAnchorRegistryProvider; only their data source and props differ.
 */

import { cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkingAgentSummary, WorkspaceWorkingAgent } from "@multica/core/types";
import {
  createTipAnchorRegistry,
  type TipAnchorRegistry,
} from "@multica/core/you-should-know/anchors";
import { TipAnchorRegistryProvider } from "../../you-should-know/anchors/tip-anchor-context";

const mockState = vi.hoisted(() => ({
  agents: [] as WorkspaceWorkingAgent[],
}));

vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

vi.mock("@multica/core/agents", () => ({
  agentTaskSnapshotOptions: (...args: unknown[]) => ({
    queryKey: ["agent-task-snapshot", ...args],
  }),
  workspaceWorkingAgentsOptions: (...args: unknown[]) => ({
    queryKey: ["working-agents", ...args],
  }),
}));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getActorName: (_type: string, id: string) => `Agent ${id}`,
    getActorInitials: () => "AG",
    getActorAvatarUrl: () => null,
  }),
}));

vi.mock("../../i18n", () => ({
  useT: () => ({
    t: (
      selector: (keys: Record<string, Record<string, string>>) => string,
      options?: { count?: number },
    ) => {
      const key = selector(
        new Proxy(
          {},
          {
            get: (_t, ns: string) =>
              new Proxy({}, { get: (_n, k: string) => `${ns}.${k}` }),
          },
        ) as Record<string, Record<string, string>>,
      );
      return options?.count !== undefined ? `${key}:${options.count}` : key;
    },
  }),
}));

vi.mock("@tanstack/react-query", async () => {
  const actual =
    await vi.importActual<typeof import("@tanstack/react-query")>(
      "@tanstack/react-query",
    );
  return {
    ...actual,
    useQuery: (opts?: { queryKey?: readonly unknown[] }) =>
      opts?.queryKey?.[0] === "working-agents"
        ? { data: mockState.agents }
        : { data: [] },
  };
});

// The hover card only portals its content once open. The trigger carries the
// chip's button via its `render` prop — clone it with the children merged in
// or the avatar stack never mounts.
vi.mock("@multica/ui/components/ui/hover-card", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    HoverCard: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="hover-card">{children}</div>
    ),
    HoverCardTrigger: ({
      render: renderProp,
      children,
    }: {
      render?: React.ReactElement;
      children?: React.ReactNode;
    }) => {
      if (!renderProp) return <span data-testid="hover-card-trigger">{children}</span>;
      return children !== undefined && children !== null
        ? React.cloneElement(renderProp, undefined, children)
        : renderProp;
    },
    HoverCardContent: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
    ),
  };
});

import { SubIssuesAgentWorkingChip } from "./sub-issues-agent-working-chip";
import { WorkspaceAgentWorkingChip } from "./workspace-agent-working-chip";

const CHILD_SCOPE = { "child-1": "OL-11", "child-2": "OL-12" } as const;
const WORKSPACE_SCOPE = { "issue-1": "OL-1", "issue-2": "OL-2" } as const;

function makeWorkspaceAgent(): WorkspaceWorkingAgent {
  return {
    id: "agent-1",
    name: "Agent One",
    avatar_url: null,
    running_task_count: 1,
    issue_ids: ["child-1"],
  };
}

function makeSummaryAgent(id = "agent-1"): WorkingAgentSummary {
  return { id, running_task_count: 1 };
}

let registry: TipAnchorRegistry;

function registeredDescriptors() {
  return Object.values(registry.getState().anchors).map((a) => a.descriptor);
}

function renderSubIssuesChip(scope?: typeof CHILD_SCOPE) {
  return render(
    <TipAnchorRegistryProvider registry={registry}>
      <SubIssuesAgentWorkingChip parentIssueId="parent-1" tipAnchorScope={scope} />
    </TipAnchorRegistryProvider>,
  );
}

function renderWorkspaceChip(
  agents: readonly WorkingAgentSummary[] | undefined,
  scope?: typeof WORKSPACE_SCOPE,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TipAnchorRegistryProvider registry={registry}>
        <WorkspaceAgentWorkingChip
          value={false}
          onToggle={() => {}}
          agents={agents}
          tipAnchorScope={scope}
        />
      </TipAnchorRegistryProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  cleanup();
  registry = createTipAnchorRegistry();
  mockState.agents = [makeWorkspaceAgent()];
});

describe("summary working-agent chip anchors", () => {
  it.each([
    {
      surface: "sub-issues chip",
      renderInactive: () => {
        mockState.agents = [];
        renderSubIssuesChip(CHILD_SCOPE);
      },
    },
    {
      surface: "workspace chip",
      renderInactive: () => renderWorkspaceChip([], WORKSPACE_SCOPE),
    },
  ])("$surface registers no anchor when nobody is working", ({ renderInactive }) => {
    renderInactive();
    expect(registeredDescriptors()).toEqual([]);
  });

  it("sub-issues chip registers the child-issue summary scope while agents work", () => {
    renderSubIssuesChip(CHILD_SCOPE);
    expect(registeredDescriptors()).toEqual([{ level: "summary", scope: CHILD_SCOPE }]);
  });

  it("sub-issues chip does not register without a scope", () => {
    renderSubIssuesChip();
    expect(registeredDescriptors()).toEqual([]);
  });

  it("workspace chip registers the header-supplied scope while agents work", () => {
    renderWorkspaceChip([makeSummaryAgent()], WORKSPACE_SCOPE);
    expect(registeredDescriptors()).toEqual([{ level: "summary", scope: WORKSPACE_SCOPE }]);
  });

  it("workspace chip does not register while the projection is unresolved", () => {
    renderWorkspaceChip(undefined, WORKSPACE_SCOPE);
    expect(registeredDescriptors()).toEqual([]);
  });

  it("workspace chip does not register without a scope", () => {
    renderWorkspaceChip([makeSummaryAgent()]);
    expect(registeredDescriptors()).toEqual([]);
  });
});
