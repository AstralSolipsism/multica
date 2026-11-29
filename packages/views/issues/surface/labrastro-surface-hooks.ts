import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { workspaceIssueUsageOptions } from "@multica/core/issues/queries";
import { useViewStore } from "@multica/core/issues/stores/view-store-context";
import type { ViewMode } from "@multica/core/issues/surface/view-mode";
import type { Issue } from "@multica/core/types";

const NO_SCOPE_ISSUES: readonly Pick<Issue, "id" | "identifier">[] = [];

/** Issues loaded by the current view, used as You-should-know summary anchors. */
export function summaryScopeIssuesForViewMode(
  viewMode: ViewMode,
  sources: {
    surfaceIssues: readonly Issue[];
    tableLoadedIssues: readonly Issue[];
    filteredGanttIssues: readonly Issue[];
    dagNodes: readonly Pick<Issue, "id" | "identifier">[] | undefined;
  },
): readonly Pick<Issue, "id" | "identifier">[] {
  switch (viewMode) {
    case "table":
      return sources.tableLoadedIssues;
    case "gantt":
      return sources.filteredGanttIssues;
    case "dag":
      return sources.dagNodes ?? NO_SCOPE_ISSUES;
    default:
      return sources.surfaceIssues;
  }
}

export function useLabrastroSummaryScopeIssues(
  viewMode: ViewMode,
  sources: {
    surfaceIssues: readonly Issue[];
    tableLoadedIssues: readonly Issue[];
    filteredGanttIssues: readonly Issue[];
    dagNodes: readonly Pick<Issue, "id" | "identifier">[] | undefined;
  },
) {
  return useMemo(
    () => summaryScopeIssuesForViewMode(viewMode, sources),
    [
      viewMode,
      sources.surfaceIssues,
      sources.filteredGanttIssues,
      sources.dagNodes,
      sources.tableLoadedIssues,
    ],
  );
}

export function useLabrastroSurfaceEffects(workspaceId: string, viewMode: ViewMode) {
  const showCost = useViewStore((state) => state.cardProperties.cost);
  useQuery({
    ...workspaceIssueUsageOptions(workspaceId),
    enabled: !!workspaceId && showCost && ["board", "swimlane", "dag"].includes(viewMode),
  });
}
