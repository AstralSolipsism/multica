"use client";

import { useCallback, useEffect, useMemo } from "react";
import type { IssueTableQuerySpec } from "@multica/core/types";
import {
  getIssueSurfaceViewStore,
  useViewStoreApi,
  ViewStoreProvider,
} from "@multica/core/issues/stores";
import { useNavigation } from "../../navigation";
import { IssuePeekHost } from "../../issues/components/issue-peek";
import { useIssuePeekActions } from "../../issues/shared/surface/peek-context";
import { DagView } from "../../issues/dag/dag-view";

function ProjectStarMapContent({ spec }: { spec: IssueTableQuerySpec }) {
  const navigation = useNavigation();
  const storeApi = useViewStoreApi();
  const peek = useIssuePeekActions();
  const focus = navigation.searchParams.get("focus");
  const intent = navigation.searchParams.get("intent") === "chain" ? "chain" : "line";
  const changeIntent = useCallback((next: "line" | "chain") => {
    const params = new URLSearchParams(navigation.searchParams);
    params.set("intent", next);
    navigation.replace(`${navigation.pathname}?${params.toString()}`);
  }, [navigation]);

  useEffect(() => {
    if (focus) {
      storeApi.getState().setDagRenderer("star");
      storeApi.getState().setDagSelectedNodeId(focus);
      peek?.open(focus);
    } else {
      storeApi.getState().setDagSelectedNodeId(null);
    }
    return () => storeApi.getState().setDagSelectedNodeId(null);
  }, [focus, peek, storeApi]);

  return <DagView spec={spec} hasActiveFilters={false} intent={intent} onIntentChange={changeIntent} />;
}

export function ProjectStarMap({ projectId }: { projectId: string }) {
  const store = useMemo(
    () => getIssueSurfaceViewStore(`project:${projectId}:star-map`),
    [projectId],
  );
  const spec = useMemo<IssueTableQuerySpec>(() => ({
    scope: { kind: "project", project_id: projectId },
    filters: {},
    sort: { field: "position", direction: "asc" },
  }), [projectId]);

  return (
    <ViewStoreProvider store={store}>
      <IssuePeekHost>
        <ProjectStarMapContent spec={spec} />
      </IssuePeekHost>
    </ViewStoreProvider>
  );
}
