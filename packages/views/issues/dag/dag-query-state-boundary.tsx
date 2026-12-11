import type { ReactNode } from "react";
import type { IssueGraph } from "@multica/core/api";
import { FilterX, Loader2 } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { useViewStoreApi } from "@multica/core/issues/stores/view-store-context";
import { useT } from "../../i18n";
import { useViewBaseline } from "../surface/view-baseline-context";
import { DagErrorState, graphErrorPolicy } from "./dag-error-state";

interface DagQueryState {
  data: IssueGraph | undefined;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => unknown;
}

export function DagQueryStateBoundary({
  query,
  hasActiveFilters,
  children,
}: {
  query: DagQueryState;
  hasActiveFilters: boolean;
  children: (graph: IssueGraph) => ReactNode;
}) {
  const { t } = useT("issues");
  const { t: tDag } = useT("dag");
  const storeApi = useViewStoreApi();
  const baseline = useViewBaseline();
  const graph = query.data;

  if (query.isPending) {
    return (
      <div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-3 text-muted-foreground" role="status">
        <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none text-faint-foreground" />
        <p className="text-body">{tDag(($) => $.loading)}</p>
      </div>
    );
  }
  if (query.isError && (!graph || graphErrorPolicy(query.error).hideGraph))
    return <DagErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!graph) return null;
  if (graph.nodes.length === 0) {
    const clearFilters = () => {
      const state = storeApi.getState();
      if (baseline) state.resetFiltersTo(baseline.raw);
      else state.clearFilters();
    };
    return (
      <div className="flex flex-1 min-h-0 flex-col items-center justify-center gap-3 text-muted-foreground">
        <FilterX className="h-10 w-10 text-faint-foreground" />
        <p className="text-body">{hasActiveFilters ? tDag(($) => $.empty_title) : tDag(($) => $.empty_title_unfiltered)}</p>
        <p className="text-caption">{hasActiveFilters ? tDag(($) => $.empty_hint) : tDag(($) => $.empty_hint_unfiltered)}</p>
        {hasActiveFilters && <Button variant="outline" size="sm" className="mt-1" onClick={clearFilters}>{t(($) => $.filtered_empty.clear_button)}</Button>}
      </div>
    );
  }
  return children(graph);
}
