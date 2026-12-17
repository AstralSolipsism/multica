"use client";

import { type EngineeringIssueConfig } from "../../issues/components/engineering-milestone-filter";
import { issueViewContainerKey, useActiveIssueViewStore } from "@multica/core/issue-views/active-view-store";
import { issueScopeKey } from "@multica/core/issues/surface/scope";
import { getIssueSurfaceViewStore } from "@multica/core/issues/stores";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Settings } from "@multica/ui/icons";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@multica/ui/components/ui/alert";
import { Button } from "@multica/ui/components/ui/button";
import { DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { TabsTrigger } from "@multica/ui/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { api, ApiError, errorCode, type EngineeringStage as EngineeringStageConfig, type WikiTreePage } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { useDagGraph } from "@multica/core/issues/dag/use-dag-data";
import { issueTimelineOptions } from "@multica/core/issues/queries";
import { useRequiredWorkspaceSlug, useWorkspacePaths } from "@multica/core/paths";
import {
  compareRfc3339Nano,
  engineeringProjectKeys,
  projectEngineeringConfigOptions,
  projectEngineeringDecisionIssuesOptions,
  projectWikiTreeOptions,
  seedInitialWikiPage,
} from "@multica/core/projects/queries";
import { useSetProjectIssueMilestones, useUpdateProjectEngineering } from "@multica/core/projects/mutations";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import type { Issue, IssueTableQuerySpec, Project } from "@multica/core/types";
import type { ProjectTab } from "@multica/core/projects/tab-store";
import { useT } from "../../i18n";
import { useNavigation } from "../../navigation";
import type { EngineeringDecisionTimeline } from "./engineering-decisions";
import { EngineeringSettings } from "./engineering-settings";
import {
  buildEngineeringRoadmap,
  engineeringDecisionKind,
  engineeringPermissions,
  resolveEngineeringIssueMilestones,
  selectEngineeringComment,
  strixnovaSkillBindings,
} from "./engineering-utils";

let issuePeekHostPromise: Promise<{ default: typeof import("../../issues/components/issue-peek").IssuePeekHost }> | null = null;
let engineeringBaselineWikiPromise: Promise<{ default: typeof import("./engineering-baseline").EngineeringBaselineWiki }> | null = null;

function loadIssuePeekHost() {
  return (issuePeekHostPromise ??= import("../../issues/components/issue-peek")
    .then((module) => ({ default: module.IssuePeekHost }))
    .catch((error) => {
      issuePeekHostPromise = null;
      throw error;
    }));
}

function loadEngineeringBaselineWiki() {
  return (engineeringBaselineWikiPromise ??= import("./engineering-baseline")
    .then((module) => ({ default: module.EngineeringBaselineWiki }))
    .catch((error) => {
      engineeringBaselineWikiPromise = null;
      throw error;
    }));
}

export async function waitForEngineeringPreloads(): Promise<void> {
  await Promise.allSettled([issuePeekHostPromise, engineeringBaselineWikiPromise].filter(Boolean));
}

const IssuePeekHost = lazy(loadIssuePeekHost);
const ProjectStarMap = lazy(() => import("./project-star-map").then((module) => ({ default: module.ProjectStarMap })));
const EngineeringBaselineWiki = lazy(loadEngineeringBaselineWiki);
const EngineeringBoard = lazy(() => import("./engineering-board").then((module) => ({ default: module.EngineeringBoard })));

function EngineeringWorkspaceView({ children }: { children: (workspaceSlug: string) => ReactNode }) {
  return <>{children(useRequiredWorkspaceSlug())}</>;
}

const WIKI_PARAMS = ["page", "section", "thread", "history", "rev", "view"] as const;
const STAR_MAP_PARAMS = ["focus", "intent"] as const;
const RETIRED_PARAMS = ["stage", "group", "feed"] as const;

export function cleanProjectTabParams(params: URLSearchParams, next: ProjectTab): URLSearchParams {
  const cleaned = new URLSearchParams(params);
  if (next !== "overview") cleaned.delete("milestone");
  if (next !== "wiki") for (const key of WIKI_PARAMS) cleaned.delete(key);
  if (next !== "star_map") for (const key of STAR_MAP_PARAMS) cleaned.delete(key);
  for (const key of RETIRED_PARAMS) cleaned.delete(key);
  return cleaned;
}

export interface ProjectEngineeringShellInput {
  project: Project | undefined;
  projectId: string;
  rawTab: ProjectTab;
  onTabChange: (next: ProjectTab) => void;
  readOnly: boolean;
}

export interface ProjectEngineeringShell {
  issueConfig: EngineeringIssueConfig | null;
  tab: ProjectTab;
  hideSidebar: boolean;
  wikiTabTrigger: ReactNode;
  menuItem: ReactNode;
  headerTrailing: ReactNode;
  overviewSection: ReactNode;
  customTabBody: ReactNode;
}

type ConfigUpdate = {
  enabled?: boolean;
  currentStage?: number;
  modeSummary?: string;
  deciderMemberIds?: string[];
  stages?: EngineeringStageConfig[];
};

export function useProjectEngineeringShell({
  project,
  projectId,
  rawTab,
  onTabChange,
}: ProjectEngineeringShellInput): ProjectEngineeringShell {
  const { t } = useT("engineering");
  const queryClient = useQueryClient();
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const navigation = useNavigation();
  const userId = useAuthStore((state) => state.user?.id);
  const configQuery = useQuery(projectEngineeringConfigOptions(wsId, projectId));
  const membersQuery = useQuery(memberListOptions(wsId));
  const config = configQuery.data?.engineering;
  const issueMilestones = configQuery.data?.issueMilestones;
  const enabled = config?.enabled === true;
  const disabled = configQuery.isSuccess && !enabled;

  const urlPage = rawTab === "wiki" ? (navigation.searchParams.get("page") ?? undefined) : undefined;
  const urlPageRef = useRef(urlPage);
  urlPageRef.current = urlPage;

  // When entering ?tab=wiki directly, fetch tree(sections=true, include_initial_page=true)
  // in parallel with /engineering config instead of serializing behind it. A 409
  // engineering_disabled response silently falls back to overview even when a
  // stale config cache still reports enabled: true.
  const fullTreeKey = engineeringProjectKeys.wikiTree(wsId, projectId, true);
  const fullTreeQuery = useQuery({
    queryKey: fullTreeKey,
    queryFn: async () => {
      const result = await api.getProjectWikiTree(wsId, projectId, {
        sections: true,
        includeInitialPage: true,
        initialPage: urlPageRef.current,
      });
      seedInitialWikiPage(queryClient, wsId, projectId, result?.initialPage);
      return result;
    },
    enabled: rawTab === "wiki" && !disabled,
    retry: (failureCount, cause) => errorCode(cause) !== "engineering_disabled" && failureCount < 3,
  });
  const treeEngineeringDisabled = fullTreeQuery.isError
    && !fullTreeQuery.isFetching
    && errorCode(fullTreeQuery.error) === "engineering_disabled";
  const wikiDisabled = disabled || treeEngineeringDisabled;
  const tab = wikiDisabled && rawTab === "wiki" ? "overview" : rawTab;
  const permissions = useMemo(
    () => config ? engineeringPermissions(userId, membersQuery.data ?? [], project, config) : null,
    [config, userId, membersQuery.data, project],
  );
  const setMilestones = useSetProjectIssueMilestones();
  const updateEngineering = useUpdateProjectEngineering();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [configError, setConfigError] = useState("");
  const agentsQuery = useQuery({ ...agentListOptions(wsId), enabled: enabled && (tab === "overview" || settingsOpen) });
  const skillBindings = useMemo(() => strixnovaSkillBindings(agentsQuery.data ?? []), [agentsQuery.data]);

  useEffect(() => {
    if (rawTab === "wiki" && !wikiDisabled) {
      void loadEngineeringBaselineWiki().catch(() => undefined);
      void loadIssuePeekHost().catch(() => undefined);
    }
  }, [rawTab, wikiDisabled]);

  useEffect(() => {
    if (wikiDisabled && rawTab === "wiki") {
      if (treeEngineeringDisabled) {
        void queryClient.invalidateQueries({ queryKey: engineeringProjectKeys.engineeringConfig(wsId, projectId) });
      }
      onTabChange("overview");
    }
  }, [onTabChange, projectId, queryClient, rawTab, treeEngineeringDisabled, wikiDisabled, wsId]);

  const saveConfig = useCallback(async (data: ConfigUpdate, unbind: string[] = []): Promise<boolean> => {
    setConfigError("");
    for (let i = 0; i < unbind.length; i += 100) {
      const result = await setMilestones.mutateAsync({ projectId, issueIds: unbind.slice(i, i + 100), milestone: null }).catch(() => null);
      if (!result) {
        toast.error(t(($) => $.milestone.updateFailed));
        return false;
      }
    }
    try {
      const result = await updateEngineering.mutateAsync({ projectId, ...data });
      if (!result) throw new Error("Invalid engineering response");
      toast.success(t(($) => $.messages.configSaved));
      if (data.enabled === false) {
        setSettingsOpen(false);
        if (rawTab === "wiki") onTabChange("overview");
      }
      return true;
    } catch (cause) {
      const message = cause instanceof ApiError && cause.status === 422 ? t(($) => $.errors.invalid)
        : cause instanceof ApiError && cause.status === 403 ? t(($) => $.errors.notDecider)
        : t(($) => $.errors.config);
      toast.error(message);
      setConfigError(message);
      return false;
    }
  }, [onTabChange, projectId, rawTab, t, updateEngineering, setMilestones]);

  const [consumedCommentIds, setConsumedCommentIds] = useState<ReadonlySet<string>>(() => new Set());

  const decisionIssuesQuery = useQuery({
    ...projectEngineeringDecisionIssuesOptions(wsId, projectId),
    enabled: enabled && tab === "overview",
  });
  const blockedIssues = useMemo(() => decisionIssuesQuery.data ?? [], [decisionIssuesQuery.data]);
  const timelineQueries = useQueries({
    queries: blockedIssues.map((issue) => ({
      ...issueTimelineOptions(issue.id),
      enabled: enabled && tab === "overview",
    })),
  });
  const timelines = useMemo(() => Object.fromEntries(blockedIssues.map((issue, index) => {
    const query = timelineQueries[index];
    const timeline: EngineeringDecisionTimeline = {
      comment: query?.data ? selectEngineeringComment(query.data, permissions?.deciderIds, consumedCommentIds) : null,
      loading: !!query?.isLoading,
      error: !!query?.isError,
      retry: query ? () => void query.refetch() : undefined,
    };
    return [issue.id, timeline];
  })), [blockedIssues, consumedCommentIds, timelineQueries, permissions?.deciderIds]);
  const decisionIssues = useMemo(() => {
    const deciderIds = new Set(permissions?.deciderIds);
    const priority = (issue: Issue) => {
      const kind = engineeringDecisionKind(timelines[issue.id]?.comment ?? null, permissions?.deciderIds);
      if (kind === "card") return 0;
      if (kind === "mention") return 1;
      return 2;
    };
    return blockedIssues.filter((issue) => {
      const timeline = timelines[issue.id];
      const commentId = timeline?.comment?.id;
      if (commentId && consumedCommentIds.has(commentId)) return false;
      const kind = engineeringDecisionKind(timeline?.comment ?? null, permissions?.deciderIds);
      const directlyAssigned = issue.assignee_type === "member" && issue.assignee_id !== null && deciderIds.has(issue.assignee_id);
      return timeline?.loading || timeline?.error || kind !== null || directlyAssigned;
    }).sort((a, b) => priority(a) - priority(b) || a.identifier.localeCompare(b.identifier, undefined, { numeric: true }));
  }, [blockedIssues, consumedCommentIds, permissions?.deciderIds, timelines]);
  const consumeDecision = useCallback((commentId: string) => {
    setConsumedCommentIds((current) => new Set(current).add(commentId));
  }, []);

  const graphSpec = useMemo<IssueTableQuerySpec>(() => ({
    scope: { kind: "project", project_id: projectId },
    filters: {},
    sort: { field: "position", direction: "asc" },
  }), [projectId]);
  const graphQuery = useDagGraph(wsId, graphSpec, enabled && (tab === "overview" || settingsOpen));
  const projectNodes = useMemo(
    () => graphQuery.data?.nodes.filter((node) => node.projectId === projectId) ?? [],
    [graphQuery.data, projectId],
  );
  const roadmap = useMemo(
    () => buildEngineeringRoadmap(projectNodes, config?.stages ?? [], config?.currentStage ?? 1, issueMilestones),
    [projectNodes, config?.stages, config?.currentStage, issueMilestones],
  );
  const decisionIssueMilestones = useMemo(
    () => resolveEngineeringIssueMilestones(projectNodes, issueMilestones, decisionIssues),
    [projectNodes, issueMilestones, decisionIssues],
  );

  const canReuseFullTree = Boolean(fullTreeQuery.data) && !queryClient.getQueryState(fullTreeKey)?.isInvalidated;
  const lightTreeQuery = useQuery({
    ...projectWikiTreeOptions(wsId, projectId, false),
    enabled: enabled && rawTab !== "wiki" && !canReuseFullTree,
  });
  const wikiTreeQuery = tab === "wiki" || canReuseFullTree ? fullTreeQuery : lightTreeQuery;
  const wikiTreeError = wikiTreeQuery.isError && errorCode(wikiTreeQuery.error) !== "engineering_disabled";
  const livePages = useMemo(
    () => (wikiTreeQuery.data?.pages ?? []).filter((page) => page.archivedAt === null),
    [wikiTreeQuery.data],
  );
  const latestWikiPage = useMemo(() => {
    let latest: WikiTreePage | null = null;
    for (const page of livePages) {
      const pageTime = page.updatedAt || page.current?.createdAt || "";
      const latestTime = latest ? (latest.updatedAt || latest.current?.createdAt || "") : "";
      if (!latest || compareRfc3339Nano(pageTime, latestTime) > 0) latest = page;
    }
    return latest
      ? { title: latest.title, slug: latest.slug, updatedAt: latest.updatedAt || latest.current?.createdAt || "" }
      : null;
  }, [livePages]);

  const hasMilestones = roadmap.stages.length > 0;

  const openWiki = useCallback(() => {
    navigation.push(wsPaths.projectDetail(projectId, { tab: "wiki" }));
  }, [navigation, projectId, wsPaths]);
  const openIssues = useCallback((milestone?: number, statusFilters: string[] = []) => {
    const key = issueViewContainerKey(wsId, { scope_type: "project", scope_id: projectId });
    useActiveIssueViewStore.getState().setActive(key, null);
    const store = getIssueSurfaceViewStore(issueScopeKey({ type: "project", projectId }));
    store.getState().clearFilters();
    store.setState({ engineeringMilestone: milestone, statusFilters });
    onTabChange("issues");
  }, [onTabChange, projectId, wsId]);

  const skillsMissing = agentsQuery.isSuccess && skillBindings.length === 0;
  const settingsTooltip = skillsMissing ? `${t(($) => $.settings.title)} · ${t(($) => $.skills.missingShort)}` : t(($) => $.settings.title);
  const settings = enabled && config && permissions ? (
    <EngineeringSettings
      config={config}
      roadmap={roadmap}
      stagesLoading={graphQuery.isLoading}
      stagesError={graphQuery.isError}
      members={membersQuery.data ?? []}
      pending={updateEngineering.isPending || setMilestones.isPending}
      open={settingsOpen}
      onOpenChange={setSettingsOpen}
      skillBindings={skillBindings}
      skillsLoading={agentsQuery.isLoading}
      skillsError={agentsQuery.isError}
      onSkillsRetry={() => void agentsQuery.refetch()}
      canEdit={permissions.isAdmin}
      canDecide={permissions.isDecider}
      onChange={saveConfig}
    />
  ) : null;

  const currentSummary = roadmap.stages.find((stage) => stage.stage === config?.currentStage);
  let overviewSection: ReactNode = null;
  if (enabled && config && permissions && tab === "overview") {
    let body: ReactNode;
    if (graphQuery.isLoading) {
      body = <div className="space-y-3 p-4"><Skeleton className="h-10 w-full" /><Skeleton className="h-32 w-full" /></div>;
    } else if (graphQuery.isError) {
      body = <div className="flex items-center justify-center p-6"><Alert variant="destructive" className="max-w-lg"><AlertCircle /><AlertTitle>{t(($) => $.errors.title)}</AlertTitle><AlertDescription>{t(($) => $.errors.graph)}</AlertDescription><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void graphQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert></div>;
    } else {
      body = (
        <EngineeringWorkspaceView>
          {(workspaceSlug) => (
            <EngineeringBoard
              workspaceSlug={workspaceSlug}
              workspaceId={wsId}
              projectId={projectId}
              roadmap={roadmap}
              currentStage={config.currentStage}
              modeSummary={config.modeSummary}
              canDecide={permissions.isDecider}
              saving={updateEngineering.isPending}
              onSummarySave={async (modeSummary) => saveConfig({ modeSummary })}
              onAdvanceStage={async (currentStage) => saveConfig({ currentStage })}
              issues={decisionIssues}
              issueMilestones={decisionIssueMilestones}
              timelines={timelines}
              reviewStage={permissions.isDecider && currentSummary?.status === "review" ? config.currentStage : null}
              decisionLoading={decisionIssuesQuery.isLoading}
              decisionError={decisionIssuesQuery.isError}
              onRetryDecisions={() => void decisionIssuesQuery.refetch()}
              onDecisionSubmitted={consumeDecision}
              wikiPageCount={livePages.length}
              latestWikiPage={latestWikiPage}
              wikiLoading={wikiTreeQuery.isLoading}
              onOpenIssues={openIssues}
              onOpenWiki={openWiki}
            />
          )}
        </EngineeringWorkspaceView>
      );
    }
    overviewSection = (
      <Suspense fallback={<Skeleton className="h-56 w-full rounded-md" />}>
        <IssuePeekHost>
          <section className="flex flex-col rounded-md border @container" data-project-engineering-overview>
            {configError ? <Alert variant="destructive" className="m-3 shrink-0"><AlertCircle /><AlertTitle>{t(($) => $.errors.configTitle)}</AlertTitle><AlertDescription>{configError}</AlertDescription></Alert> : null}
            {wikiTreeError ? <Alert variant="destructive" className="m-3 flex shrink-0 items-center justify-between gap-3"><AlertCircle /><AlertDescription className="flex-1">{t(($) => $.wiki.treeLoadError)}</AlertDescription><Button type="button" variant="outline" size="sm" onClick={() => void wikiTreeQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert> : null}
            {!hasMilestones && wikiTreeQuery.isSuccess && !livePages.length && !graphQuery.isLoading && !graphQuery.isError ? (
              <p className="border-b px-4 py-3 text-body text-muted-foreground md:px-5">{t(($) => $.board.setupHint)}</p>
            ) : null}
            {body}
          </section>
        </IssuePeekHost>
      </Suspense>
    );
  }

  let customTabBody: ReactNode = null;
  if (rawTab === "wiki" && configQuery.isPending) {
    customTabBody = <main className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6"><Skeleton className="h-12 w-full" /><Skeleton className="h-72 w-full" /></main>;
  } else if (rawTab === "wiki" && configQuery.isError) {
    customTabBody = <main className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6"><Alert variant="destructive" className="max-w-lg"><AlertCircle /><AlertTitle>{t(($) => $.errors.title)}</AlertTitle><AlertDescription>{t(($) => $.errors.overview)}</AlertDescription><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void configQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert></main>;
  } else if (tab === "star_map") {
    customTabBody = <Suspense fallback={<main className="min-h-0 flex-1 p-6"><Skeleton className="h-full w-full" /></main>}><ProjectStarMap projectId={projectId} /></Suspense>;
  } else if (tab === "wiki" && enabled) {
    customTabBody = <Suspense fallback={<main className="min-h-0 flex-1 p-6"><Skeleton className="h-full w-full" /></main>}><IssuePeekHost><main className="min-h-0 flex-1"><EngineeringWorkspaceView>{(workspaceSlug) => <EngineeringBaselineWiki workspaceSlug={workspaceSlug} workspaceId={wsId} projectId={projectId} />}</EngineeringWorkspaceView></main></IssuePeekHost></Suspense>;
  }

  return {
    issueConfig: enabled ? configQuery.data ?? null : null,
    tab,
    hideSidebar: tab === "wiki" || tab === "star_map",
    wikiTabTrigger: enabled ? (
      <TabsTrigger value="wiki" className="h-full rounded-none px-2.5">
        {t(($) => $.views.wiki)}
        <span className="tabular-nums text-muted-foreground" data-wiki-tab-count>{livePages.length}</span>
      </TabsTrigger>
    ) : null,
    menuItem: config && !enabled && permissions?.isAdmin ? (
      <DropdownMenuItem
        disabled={updateEngineering.isPending}
        onClick={() => void saveConfig({ enabled: true })}
      >
        <Settings className="size-3.5" aria-hidden="true" />
        {t(($) => $.actions.enable)}
      </DropdownMenuItem>
    ) : null,
    headerTrailing: enabled ? (
      <>
        <Tooltip>
          <TooltipTrigger render={<Button type="button" variant="ghost" size="icon-sm" className="relative shrink-0" aria-label={settingsTooltip} onClick={() => setSettingsOpen(true)}><Settings aria-hidden="true" />{skillsMissing ? <span className="absolute right-1 top-1 size-1.5 rounded-full bg-warning" data-skill-warning /> : null}</Button>} />
          <TooltipContent side="bottom">{settingsTooltip}</TooltipContent>
        </Tooltip>
        {settings}
      </>
    ) : null,
    overviewSection,
    customTabBody,
  };
}
