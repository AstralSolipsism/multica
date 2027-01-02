"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { useAuthStore } from "@multica/core/auth";
import { isRunSkippedByLimit } from "@multica/core/billing";
import { parseWorkspaceAutomationSettings, useUpdateAutopilot } from "@multica/core/autopilots";
import { autopilotListOptions } from "@multica/core/autopilots/queries";
import { useAutopilotsViewStore } from "@multica/core/autopilots/stores";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCurrentWorkspace, useWorkspacePaths } from "@multica/core/paths";
import { projectListOptions, workspaceWikiChecksOptions } from "@multica/core/projects/queries";
import type { Autopilot, CheckinQuietHours, Project } from "@multica/core/types";
import { cn } from "@multica/ui/lib/utils";
import { Webhook } from "@multica/ui/icons";
import { toast } from "sonner";
import { useT } from "../../i18n";
import {
  AutopilotLimitBanner,
  useAutopilotLimit,
  useFormatLimitDate,
} from "../../billing/autopilot-limit";
import { CollectionNoMatches, CollectionPageState } from "../../layout/collection-page";
import { AutomationList, AutomationListSkeleton, AutomationRow, AutomationSection } from "./automation-row";
import { useAutomationTime } from "./automation-time";
import { AutopilotRowActions } from "./autopilot-list-actions";
import { countActiveFilterDimensions, matchesAutopilotFilters } from "./autopilot-list-toolbar";
import type { AutopilotTemplate } from "./autopilot-templates";
import { AutopilotsIntro } from "./autopilots-intro";
import {
  CheckinRoutine,
  LeadCheckinsSection,
  QuietChip,
  RoutineSwitch,
  RunButton,
  WikiChecksSection,
  hasCheckin,
  matchesCheckinFilters,
  matchesWikiCheckFilters,
} from "./project-periodic-work";
import { useScheduleSummary } from "./routine-summary";
import { useRunAutopilotNow } from "./use-run-autopilot-now";

type Routine =
  | { kind: "autopilot"; id: string; title: string; on: boolean; nextAt: string | null; autopilot: Autopilot }
  | { kind: "checkin"; id: string; title: string; on: boolean; nextAt: string | null; project: Project };

function byNextRun(a: Routine, b: Routine): number {
  const at = (r: Routine) => (r.nextAt ? Date.parse(r.nextAt) : Number.POSITIVE_INFINITY);
  return at(a) === at(b) ? a.title.localeCompare(b.title) : at(a) - at(b);
}

export function V1Routines({ onCreate }: { onCreate: (template?: AutopilotTemplate) => void }) {
  const { t } = useT("autopilots");
  const wsId = useWorkspaceId();
  const viewer = useAuthStore((s) => s.user?.id ?? "");
  const workspaceQuiet = parseWorkspaceAutomationSettings(useCurrentWorkspace()?.settings).quietHours;
  const filters = useAutopilotsViewStore((s) => s.filters);
  const clearFilters = useAutopilotsViewStore((s) => s.clearFilters);
  const { data: autopilots, error, refetch } = useQuery({ ...autopilotListOptions(wsId), enabled: !!wsId });
  const {
    data: projects = [],
    isPending: projectsPending,
    isError: projectsError,
    refetch: refetchProjects,
  } = useQuery({ ...projectListOptions(wsId), enabled: !!wsId });
  const {
    data: wikiChecksData,
    isPending: wikiChecksPending,
    isError: wikiChecksError,
    refetch: refetchWikiChecks,
  } = useQuery({ ...workspaceWikiChecksOptions(wsId, viewer), enabled: !!wsId });

  const limit = useAutopilotLimit(wsId);

  const { all, listed, routines, wikiChecks } = useMemo(() => {
    const listed = (autopilots ?? []).filter((a) => a.status !== "archived");
    const checkins = projects.filter(hasCheckin);
    const allWiki = wikiChecksData?.items ?? [];
    return {
      all: listed.length + checkins.length + allWiki.length,
      listed: listed.length,
      routines: [
        ...listed
          .filter((a) => matchesAutopilotFilters(a, filters))
          .map((a): Routine => ({
            kind: "autopilot",
            id: a.id,
            title: a.title,
            on: a.status === "active",
            nextAt: a.next_run_at ?? null,
            autopilot: a,
          })),
        ...checkins
          .filter((p) => matchesCheckinFilters(p, filters))
          .map((p): Routine => ({
            kind: "checkin",
            id: `checkin:${p.id}`,
            title: p.title,
            on: Boolean(p.checkin_enabled),
            nextAt: p.checkin_next_at ?? null,
            project: p,
          })),
      ].sort(byNextRun),
      wikiChecks: allWiki.filter((item) => matchesWikiCheckFilters(item, filters)),
    };
  }, [autopilots, projects, wikiChecksData, filters]);

  if (error && !autopilots) {
    return (
      <CollectionPageState
        role="alert"
        tone="destructive"
        icon={AlertCircle}
        title={t(($) => $.automation.routines.load_error)}
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
            {t(($) => $.page.retry)}
          </Button>
        }
      />
    );
  }
  // Check-ins and Wiki checks are periodic work too: wait before deciding empty state.
  if (!autopilots || projectsPending || wikiChecksPending) {
    return <AutomationListSkeleton label={t(($) => $.automation.routines.loading)} />;
  }
  if (all === 0 && !projectsError && !wikiChecksError) {
    return <AutopilotsIntro onCreate={onCreate} createLabel={t(($) => $.automation.routines.new_routine)} />;
  }
  // Project periodic work has no allowance: alone, it has nothing to say about it.
  const banner = listed > 0 && <AutopilotLimitBanner wsId={wsId} limit={limit} />;
  if (routines.length === 0 && wikiChecks.length === 0 && !projectsError && !wikiChecksError) {
    return (
      <>
        {banner}
        <CollectionNoMatches
          title={t(($) => $.automation.routines.no_matches)}
          onReset={clearFilters}
          hasFilters={countActiveFilterDimensions(filters) > 0}
        />
      </>
    );
  }

  const active = routines.filter((r) => r.on);
  const paused = routines.filter((r) => !r.on);
  const row = (routine: Routine) =>
    routine.kind === "autopilot" ? (
      <AutopilotRoutine
        key={routine.id}
        autopilot={routine.autopilot}
        workspaceQuiet={workspaceQuiet}
        resumeAt={limit.resumeAt}
      />
    ) : (
      <CheckinRoutine key={routine.id} project={routine.project} workspaceQuiet={workspaceQuiet} />
    );
  return (
    <>
      {banner}
      <AutomationList>
        {active.length > 0 && (
          <AutomationSection
            label={t(($) => $.automation.routines.active)}
            count={active.length}
            timeLabel={t(($) => $.page.table.next_run)}
            hasSwitch
          >
            {active.map(row)}
          </AutomationSection>
        )}
        {paused.length > 0 && (
          <AutomationSection label={t(($) => $.status.paused)} count={paused.length} hasSwitch>
            {paused.map(row)}
          </AutomationSection>
        )}
        <LeadCheckinsSection
          items={[]}
          workspaceQuiet={workspaceQuiet}
          error={projectsError}
          onRetry={() => void refetchProjects()}
        />
        <WikiChecksSection
          items={wikiChecks}
          error={wikiChecksError}
          onRetry={() => void refetchWikiChecks()}
        />
      </AutomationList>
    </>
  );
}

function AutopilotRoutine({
  autopilot,
  workspaceQuiet,
  resumeAt,
}: {
  autopilot: Autopilot;
  workspaceQuiet: CheckinQuietHours | null;
  /** When a used-up run allowance resets; runs due before that are skipped. */
  resumeAt: string | null;
}) {
  const { t } = useT("autopilots");
  const paths = useWorkspacePaths();
  const time = useAutomationTime();
  const summary = useScheduleSummary();
  const update = useUpdateAutopilot();
  const { runNow, isPending: running } = useRunAutopilotNow();
  const active = autopilot.status === "active";
  // Absent on older servers, which stay the gate themselves.
  const canWrite = autopilot.can_write !== false;
  const kinds = autopilot.trigger_kinds ?? [];
  const scheduled = kinds.includes("schedule");
  const eventOnly = !scheduled && kinds.length > 0;
  const { schedule, deferral } = summary(autopilot, workspaceQuiet);
  const formatLimitDate = useFormatLimitDate();
  const skipped = !!autopilot.next_run_at && isRunSkippedByLimit(autopilot.next_run_at, resumeAt);
  const failed = active && autopilot.last_run_status === "failed";
  const lastSkipped = active && autopilot.last_run_status === "skipped";
  const runningNow = active && autopilot.last_run_status === "running";
  const pausedReason =
    autopilot.pause_reason === "agent_runtime_required"
      ? t(($) => $.status.paused_runtime_required)
      : autopilot.pause_reason === "project_archived"
        ? t(($) => $.status.paused_project_archived)
        : null;
  const run = () => void runNow(autopilot.id);
  return (
    <AutomationRow
      leading={
        eventOnly ? (
          <Webhook aria-hidden="true" className="size-4 text-muted-foreground" />
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              "size-2 rounded-full",
              !active
                ? "bg-muted-foreground/40"
                : failed
                  ? "bg-destructive"
                  : lastSkipped
                    ? "bg-warning"
                    : runningNow
                      ? "bg-info"
                      : "bg-success",
            )}
          />
        )
      }
      title={autopilot.title}
      chip={scheduled && <QuietChip override={autopilot.quiet_hours} workspaceQuiet={workspaceQuiet} />}
      href={paths.autopilotDetail(autopilot.id)}
      meta={[
        schedule,
        kinds.includes("webhook") && t(($) => $.automation.routines.webhook),
        kinds.includes("api") && t(($) => $.automation.routines.api),
        kinds.length === 0 && t(($) => $.automation.routines.no_trigger),
        !skipped && deferral,
        runningNow && <span className="text-info">{t(($) => $.run_status.running)}</span>,
        failed && <span className="text-destructive">{t(($) => $.automation.routines.last_failed)}</span>,
        lastSkipped && <span className="text-warning">{t(($) => $.run_status.skipped)}</span>,
        !active && pausedReason && <span className="text-warning">{pausedReason}</span>,
      ]}
      actor={{ type: autopilot.assignee_type, id: autopilot.assignee_id }}
      time={
        !active
          ? t(($) => $.status.paused)
          : skipped
            ? t(($) => $.page.next_run_after, { date: formatLimitDate(resumeAt) })
            : time(autopilot.next_run_at) || (eventOnly ? t(($) => $.automation.routines.on_event) : "–")
      }
      actions={
        canWrite && (
          <>
            {active && <RunButton label={t(($) => $.detail.run_now)} pending={running} onClick={run} />}
            <AutopilotRowActions row={autopilot} onRunNow={active ? run : undefined} />
          </>
        )
      }
      toggle={
        <RoutineSwitch
          checked={active}
          title={autopilot.title}
          blocked={canWrite ? undefined : t(($) => $.automation.routines.read_only)}
          pending={update.isPending}
          onChange={(checked) =>
            void update
              .mutateAsync({ id: autopilot.id, status: checked ? "active" : "paused" })
              .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
          }
        />
      }
      muted={!active}
    />
  );
}
