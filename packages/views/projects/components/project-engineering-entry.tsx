"use client";

import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { AlertCircle, Settings } from "@multica/ui/icons";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@multica/ui/components/ui/alert";
import { Button } from "@multica/ui/components/ui/button";
import { DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@multica/ui/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { errorCode, type EngineeringStage as EngineeringStageConfig } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { useDagGraph } from "@multica/core/issues/dag/use-dag-data";
import { issueTimelineOptions } from "@multica/core/issues/queries";
import { useRequiredWorkspaceSlug, useWorkspacePaths } from "@multica/core/paths";
import {
  projectEngineeringDecisionIssuesOptions,
  projectEngineeringOptions,
  projectWikiActivityInfiniteOptions,
  projectWikiTreeOptions,
} from "@multica/core/projects/queries";
import { useUpdateProjectEngineering } from "@multica/core/projects/mutations";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import type { Issue, IssueTableQuerySpec, Project } from "@multica/core/types";
import type { ProjectTab } from "@multica/core/projects/tab-store";
import { useT } from "../../i18n";
import { useNavigation } from "../../navigation";
import { ProjectActivityPage } from "./project-activity";
import { EngineeringColdStart } from "./engineering-cold-start";
import type { EngineeringDecisionTimeline } from "./engineering-decisions";
import { EngineeringSettings } from "./engineering-settings";
import { EngineeringStage } from "./engineering-stage";
import {
  buildEngineeringRoadmap,
  engineeringDecisionKind,
  engineeringPermissions,
  selectEngineeringComment,
  strixnovaSkillBindings,
  type EngineeringTaskGroup,
} from "./engineering-utils";

const IssuePeekHost = lazy(() => import("../../issues/components/issue-peek").then((module) => ({ default: module.IssuePeekHost })));
const ProjectStarMap = lazy(() => import("./project-star-map").then((module) => ({ default: module.ProjectStarMap })));
const EngineeringActivity = lazy(() => import("./engineering-activity").then((module) => ({ default: module.EngineeringActivity })));
const EngineeringBaselineWiki = lazy(() => import("./engineering-baseline").then((module) => ({ default: module.EngineeringBaselineWiki })));
const EngineeringBoard = lazy(() => import("./engineering-board").then((module) => ({ default: module.EngineeringBoard })));

function EngineeringWorkspaceView({ children }: { children: (workspaceSlug: string) => ReactNode }) {
  return <>{children(useRequiredWorkspaceSlug())}</>;
}

const WIKI_PARAMS = ["page", "section", "thread", "history", "rev"] as const;
const OVERVIEW_PARAMS = ["stage", "group"] as const;
const STAR_MAP_PARAMS = ["focus", "intent"] as const;

export function cleanProjectTabParams(params: URLSearchParams, next: ProjectTab): URLSearchParams {
  const cleaned = new URLSearchParams(params);
  if (next !== "wiki") for (const key of WIKI_PARAMS) cleaned.delete(key);
  if (next !== "overview") for (const key of OVERVIEW_PARAMS) cleaned.delete(key);
  if (next !== "star_map") for (const key of STAR_MAP_PARAMS) cleaned.delete(key);
  if (next !== "activity") cleaned.delete("feed");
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
  const { t: tProjects } = useT("projects");
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const navigation = useNavigation();
  const userId = useAuthStore((state) => state.user?.id);
  const overviewQuery = useQuery(projectEngineeringOptions(wsId, projectId));
  const membersQuery = useQuery(memberListOptions(wsId));
  const config = overviewQuery.data?.engineering;
  const enabled = config?.enabled === true;
  const disabled = overviewQuery.isSuccess && !enabled;
  const tab = disabled && rawTab === "wiki" ? "overview" : rawTab;
  const permissions = useMemo(
    () => config ? engineeringPermissions(userId, membersQuery.data ?? [], project, config) : null,
    [config, userId, membersQuery.data, project],
  );
  const updateEngineering = useUpdateProjectEngineering();
  const agentsQuery = useQuery({ ...agentListOptions(wsId), enabled });
  const skillBindings = useMemo(() => strixnovaSkillBindings(agentsQuery.data ?? []), [agentsQuery.data]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [configError, setConfigError] = useState(false);

  useEffect(() => {
    if (disabled && rawTab === "wiki") onTabChange("overview");
  }, [disabled, onTabChange, rawTab]);

  const saveConfig = useCallback(async (data: ConfigUpdate): Promise<boolean> => {
    setConfigError(false);
    try {
      const result = await updateEngineering.mutateAsync({ projectId, ...data });
      if (!result) throw new Error("Invalid engineering response");
      toast.success(t(($) => $.messages.configSaved));
      if (data.enabled === false) {
        setSettingsOpen(false);
        if (rawTab === "wiki" || (rawTab === "activity" && navigation.searchParams.get("feed") === "wiki")) {
          onTabChange("overview");
        }
      }
      return true;
    } catch (cause) {
      if (errorCode(cause) === "engineering_not_decider") toast.error(t(($) => $.errors.notDecider));
      else toast.error(t(($) => $.errors.config));
      setConfigError(true);
      return false;
    }
  }, [navigation.searchParams, onTabChange, projectId, rawTab, t, updateEngineering]);

  const stageParam = navigation.searchParams.get("stage");
  const stageNumberParam = stageParam && /^[1-9]\d*$/.test(stageParam) ? Number(stageParam) : null;
  const requestedStage = stageParam === "unstaged" ? "unstaged" : stageNumberParam;
  const groupParam = navigation.searchParams.get("group");
  const highlightGroup = groupParam === "blocked" || groupParam === "in_review" || groupParam === "in_progress" || groupParam === "todo" || groupParam === "completed" ? groupParam : undefined;
  const [selectedStage, setSelectedStage] = useState<number | "unstaged">(requestedStage ?? 1);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [coldSession, setColdSession] = useState<"active" | "skipped" | null>(null);
  const [consumedCommentIds, setConsumedCommentIds] = useState<ReadonlySet<string>>(() => new Set());
  const currentStage = config?.currentStage;
  useEffect(() => {
    if (requestedStage) setSelectedStage(requestedStage);
    else if (currentStage) setSelectedStage(currentStage);
  }, [currentStage, requestedStage]);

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
  const graphQuery = useDagGraph(wsId, graphSpec, enabled && tab === "overview");
  const projectNodes = useMemo(
    () => graphQuery.data?.nodes.filter((node) => node.projectId === projectId) ?? [],
    [graphQuery.data, projectId],
  );
  const roadmap = useMemo(
    () => buildEngineeringRoadmap(projectNodes, config?.stages ?? [], config?.currentStage ?? 1),
    [projectNodes, config?.stages, config?.currentStage],
  );

  const wikiTreeQuery = useQuery({ ...projectWikiTreeOptions(wsId, projectId, false), enabled });
  const allWikiPages = useMemo(() => wikiTreeQuery.data?.pages ?? [], [wikiTreeQuery.data]);
  const livePages = useMemo(() => allWikiPages.filter((page) => page.archivedAt === null), [allWikiPages]);
  const feed = navigation.searchParams.get("feed") === "wiki" ? "wiki" : "issues";
  const wikiActivityQuery = useInfiniteQuery({
    ...projectWikiActivityInfiniteOptions(wsId, projectId, 50),
    enabled: enabled && (tab === "overview" || (tab === "activity" && feed === "wiki")),
  });
  const activityItems = useMemo(() => {
    const seen = new Set<string>();
    return (wikiActivityQuery.data?.pages ?? []).flatMap((page) => (page?.items ?? []).filter((item) => {
      const key = `${item.pageId}:${item.number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }));
  }, [wikiActivityQuery.data]);

  const hasStages = !!config && (config.stages.length > 0 || projectNodes.some((node) => node.stage !== null));
  useEffect(() => {
    if (tab !== "overview" || coldSession !== null || !enabled || !config || hasStages || graphQuery.isError || wikiTreeQuery.isError) return;
    if (!graphQuery.isLoading && wikiTreeQuery.data && livePages.length === 0) setColdSession("active");
  }, [coldSession, config, enabled, graphQuery.isError, graphQuery.isLoading, hasStages, livePages.length, tab, wikiTreeQuery.data, wikiTreeQuery.isError]);
  const coldActive = coldSession === "active";
  const coldResolving = coldSession === null && enabled && !!config && !hasStages && !graphQuery.isLoading && !graphQuery.isError && !wikiTreeQuery.data && !wikiTreeQuery.isError;
  const hasExplicitStageTarget = requestedStage !== null || !!highlightGroup;

  const openStages = useCallback((stage: number | "unstaged", group?: EngineeringTaskGroup) => {
    setSelectedStage(stage);
    navigation.push(wsPaths.projectDetail(projectId, { tab: "overview", stage, group }));
  }, [navigation, projectId, wsPaths]);
  const openWiki = useCallback(() => {
    navigation.push(wsPaths.projectDetail(projectId, { tab: "wiki" }));
  }, [navigation, projectId, wsPaths]);
  const openActivity = useCallback(() => {
    navigation.push(wsPaths.projectDetail(projectId, { tab: "activity", feed: "wiki" }));
  }, [navigation, projectId, wsPaths]);

  const skillsMissing = agentsQuery.isSuccess && skillBindings.length === 0;
  const settingsTooltip = skillsMissing ? `${t(($) => $.settings.title)} · ${t(($) => $.skills.missingShort)}` : t(($) => $.settings.title);
  const settings = enabled && config && permissions ? (
    <EngineeringSettings
      config={config}
      members={membersQuery.data ?? []}
      pending={updateEngineering.isPending}
      open={settingsOpen}
      onOpenChange={setSettingsOpen}
      skillBindings={skillBindings}
      skillsLoading={agentsQuery.isLoading}
      skillsError={agentsQuery.isError}
      onSkillsRetry={() => void agentsQuery.refetch()}
      canEdit={permissions.isAdmin}
      onChange={(data) => void saveConfig(data)}
    />
  ) : null;

  const currentSummary = roadmap.stages.find((stage) => stage.stage === config?.currentStage);
  let overviewSection: ReactNode = null;
  if (enabled && config && permissions && tab === "overview") {
    let body: ReactNode;
    if ((!hasExplicitStageTarget && coldResolving) || graphQuery.isLoading) {
      body = <div className="space-y-3 p-4"><Skeleton className="h-10 w-full" /><Skeleton className="h-32 w-full" /></div>;
    } else if (graphQuery.isError) {
      body = <div className="flex items-center justify-center p-6"><Alert variant="destructive" className="max-w-lg"><AlertCircle /><AlertTitle>{t(($) => $.errors.title)}</AlertTitle><AlertDescription>{t(($) => $.errors.graph)}</AlertDescription><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void graphQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert></div>;
    } else if (coldActive && !hasExplicitStageTarget) {
      body = <EngineeringColdStart projectId={projectId} saving={updateEngineering.isPending} onSaveStrategy={(data) => saveConfig(data)} onOpenSettings={() => setSettingsOpen(true)} onSkip={() => setColdSession("skipped")} />;
    } else if (requestedStage !== null || highlightGroup) {
      body = (
        <EngineeringWorkspaceView>
          {(workspaceSlug) => (
            <EngineeringStage
              workspaceSlug={workspaceSlug}
              workspaceId={wsId}
              roadmap={roadmap}
              configuredStages={config.stages}
              currentStage={config.currentStage}
              selectedStage={selectedStage}
              highlightGroup={highlightGroup}
              canDecide={permissions.isDecider}
              pending={updateEngineering.isPending}
              reviewOpen={reviewOpen}
              onReviewOpenChange={setReviewOpen}
              onSelectStage={openStages}
              onStageChange={async (changedStage) => {
                const saved = await saveConfig({ currentStage: changedStage });
                if (saved) openStages(changedStage);
                return saved;
              }}
              onStagesChange={async (stages) => saveConfig({ stages })}
            />
          )}
        </EngineeringWorkspaceView>
      );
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
              issues={decisionIssues}
              timelines={timelines}
              reviewStage={permissions.isDecider && currentSummary?.status === "review" ? config.currentStage : null}
              decisionLoading={decisionIssuesQuery.isLoading}
              decisionError={decisionIssuesQuery.isError}
              onRetryDecisions={() => void decisionIssuesQuery.refetch()}
              onDecisionSubmitted={consumeDecision}
              wikiPageCount={livePages.length}
              latestActivity={activityItems[0] ?? null}
              activityLoading={wikiActivityQuery.isLoading}
              onReview={() => { openStages(config.currentStage); setReviewOpen(true); }}
              onOpenStages={openStages}
              onOpenWiki={openWiki}
              onOpenActivity={openActivity}
            />
          )}
        </EngineeringWorkspaceView>
      );
    }
    overviewSection = (
      <Suspense fallback={<Skeleton className="h-56 w-full rounded-md" />}>
        <IssuePeekHost>
          <section className="flex flex-col rounded-md border @container" data-project-engineering-overview>
            {configError ? <Alert variant="destructive" className="m-3 shrink-0"><AlertCircle /><AlertTitle>{t(($) => $.errors.configTitle)}</AlertTitle><AlertDescription>{t(($) => $.errors.config)}</AlertDescription></Alert> : null}
            {wikiTreeQuery.isError ? <Alert variant="destructive" className="m-3 flex shrink-0 items-center justify-between gap-3"><AlertCircle /><AlertDescription className="flex-1">{t(($) => $.wiki.treeLoadError)}</AlertDescription><Button type="button" variant="outline" size="sm" onClick={() => void wikiTreeQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert> : null}
            {body}
          </section>
        </IssuePeekHost>
      </Suspense>
    );
  }

  const activityBody = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center border-b px-4 md:px-6">
        <Tabs
          value={feed}
          onValueChange={(value) => navigation.push(wsPaths.projectDetail(projectId, {
            tab: "activity",
            feed: value === "wiki" ? "wiki" : undefined,
          }))}
          className="h-full"
        >
          <TabsList variant="line" className="h-full gap-0 p-0">
            <TabsTrigger value="issues" className="h-full rounded-none px-2.5">{tProjects(($) => $.detail.tab_activity)}</TabsTrigger>
            <TabsTrigger value="wiki" className="h-full rounded-none px-2.5">{t(($) => $.views.wiki)}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      {feed === "wiki" ? (
        <EngineeringWorkspaceView>
          {(workspaceSlug) => (
            <EngineeringActivity
              workspaceSlug={workspaceSlug}
              workspaceId={wsId}
              projectId={projectId}
              items={activityItems}
              pages={allWikiPages}
              loading={wikiActivityQuery.isLoading}
              error={wikiActivityQuery.isError && activityItems.length === 0}
              loadMoreError={wikiActivityQuery.isFetchNextPageError}
              onRetry={() => void wikiActivityQuery.refetch()}
              hasMore={!!wikiActivityQuery.hasNextPage}
              loadingMore={wikiActivityQuery.isFetchingNextPage}
              onLoadMore={() => void wikiActivityQuery.fetchNextPage()}
            />
          )}
        </EngineeringWorkspaceView>
      ) : <ProjectActivityPage projectId={projectId} />}
    </div>
  );

  let customTabBody: ReactNode = null;
  if (rawTab === "wiki" && overviewQuery.isPending) {
    customTabBody = <main className="min-h-0 flex-1 space-y-4 overflow-y-auto p-6"><Skeleton className="h-12 w-full" /><Skeleton className="h-72 w-full" /></main>;
  } else if (rawTab === "wiki" && overviewQuery.isError) {
    customTabBody = <main className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6"><Alert variant="destructive" className="max-w-lg"><AlertCircle /><AlertTitle>{t(($) => $.errors.title)}</AlertTitle><AlertDescription>{t(($) => $.errors.overview)}</AlertDescription><Button type="button" variant="outline" size="sm" className="mt-3" onClick={() => void overviewQuery.refetch()}>{t(($) => $.actions.retry)}</Button></Alert></main>;
  } else if (tab === "star_map") {
    customTabBody = <Suspense fallback={<main className="min-h-0 flex-1 p-6"><Skeleton className="h-full w-full" /></main>}><ProjectStarMap projectId={projectId} onOpenIssues={() => onTabChange("issues")} /></Suspense>;
  } else if (tab === "wiki" && enabled) {
    customTabBody = <Suspense fallback={<main className="min-h-0 flex-1 p-6"><Skeleton className="h-full w-full" /></main>}><IssuePeekHost><main className="min-h-0 flex-1"><EngineeringWorkspaceView>{(workspaceSlug) => <EngineeringBaselineWiki workspaceSlug={workspaceSlug} workspaceId={wsId} projectId={projectId} />}</EngineeringWorkspaceView></main></IssuePeekHost></Suspense>;
  } else if (tab === "activity" && enabled) {
    customTabBody = <Suspense fallback={<main className="min-h-0 flex-1 p-6"><Skeleton className="h-full w-full" /></main>}>{activityBody}</Suspense>;
  }

  return {
    tab,
    hideSidebar: tab === "wiki" || tab === "star_map",
    wikiTabTrigger: enabled ? (
      <TabsTrigger value="wiki" className="h-full rounded-none px-2.5">
        {t(($) => $.views.wiki)}
        <span className="tabular-nums text-muted-foreground" data-wiki-tab-count>{livePages.length}</span>
      </TabsTrigger>
    ) : null,
    menuItem: config && permissions?.isAdmin ? (
      <DropdownMenuItem
        disabled={updateEngineering.isPending}
        onClick={() => {
          if (enabled) setSettingsOpen(true);
          else void saveConfig({ enabled: true });
        }}
      >
        <Settings className="size-3.5" aria-hidden="true" />
        {enabled ? t(($) => $.settings.title) : t(($) => $.actions.enable)}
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
