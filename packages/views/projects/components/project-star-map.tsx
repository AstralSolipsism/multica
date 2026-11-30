"use client";

import { useCallback, useEffect, useMemo } from "react";
import type { IssueTableQuerySpec } from "@multica/core/types";
import {
  getIssueSurfaceViewStore,
  useIssuesScope,
  useViewStoreApi,
  ViewStoreProvider,
} from "@multica/core/issues/stores";
import { issueScopeKey } from "@multica/core/issues/surface/scope";
import { useNavigation } from "../../navigation";
import { IssuePeekHost } from "../../issues/components/issue-peek";
import { useIssuePeekActions } from "../../issues/surface/peek-context";
import { StarMapDagView } from "../../issues/dag/star-map-view";

function ProjectStarMapContent({
  spec,
  onOpenLegacy,
}: {
  spec: IssueTableQuerySpec;
  onOpenLegacy: () => void;
}) {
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
    storeApi.getState().setDagSelectedNodeId(focus);
    if (focus) peek?.open(focus);
    return () => storeApi.getState().setDagSelectedNodeId(null);
  }, [focus, peek, storeApi]);

  return <StarMapDagView spec={spec} hasActiveFilters={false} onOpenLegacy={onOpenLegacy} intent={intent} onIntentChange={changeIntent} />;
}

export function ProjectStarMap({
  projectId,
  onOpenIssues,
}: {
  projectId: string;
  onOpenIssues: () => void;
}) {
  const actorKind = useIssuesScope(`project:${projectId}`);
  const store = useMemo(
    () => getIssueSurfaceViewStore(`project:${projectId}:star-map`),
    [projectId],
  );
  const spec = useMemo<IssueTableQuerySpec>(() => ({
    scope: { kind: "project", project_id: projectId },
    filters: {},
    sort: { field: "position", direction: "asc" },
  }), [projectId]);

  const openLegacy = () => {
    const issueStore = getIssueSurfaceViewStore(issueScopeKey({
      type: "project",
      projectId,
      actorKind,
    }));
    issueStore.setState({ viewMode: "dag", dagRenderer: "legacy" });
    onOpenIssues();
  };

  return (
    <ViewStoreProvider store={store}>
      <IssuePeekHost>
        <ProjectStarMapContent spec={spec} onOpenLegacy={openLegacy} />
      </IssuePeekHost>
    </ViewStoreProvider>
  );
}
