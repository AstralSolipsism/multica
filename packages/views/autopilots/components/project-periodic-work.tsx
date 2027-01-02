"use client";

import type { ReactNode } from "react";
import { toast } from "sonner";
import { AlertCircle, BookOpenText, ExternalLink, Layers, Moon, Play, Settings } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { Switch } from "@multica/ui/components/ui/switch";
import { cn } from "@multica/ui/lib/utils";
import { useAuthStore } from "@multica/core/auth";
import type { AutopilotListFilters } from "@multica/core/autopilots/stores";
import { useWorkspacePaths } from "@multica/core/paths";
import { useRunProjectCheckin, useUpdateProject } from "@multica/core/projects/mutations";
import {
  projectCheckinHref,
  projectEngineeringSettingsHref,
  projectWikiRecordsHref,
  type WorkspaceWikiCheckItem,
} from "@multica/core/projects/queries";
import type { CheckinQuietHours, Project } from "@multica/core/types";
import { useLocale, useT, useTimeAgo } from "../../i18n";
import { CollectionRowMenu } from "../../layout/collection-list";
import { checkinErrorText, intervalOf } from "../../projects/components/project-checkin-control";
import { useNavigation } from "../../navigation";
import { formatQuietHoursWindow } from "./automation-silence-sheet";
import { AutomationRow, AutomationSection } from "./automation-row";
import { useAutomationTime } from "./automation-time";
import { actorFilterValue } from "./autopilot-list-toolbar";
import { quietHoursException, useScheduleReadback } from "./routine-summary";
import { getDefaultScheduleConfig } from "./schedule-editor/model";

const WIKI_INTERVALS = [1800, 3600, 14400, 86400] as const;
const ACTIVE_CHECK_STATUSES = new Set([
  "queued",
  "deferred",
  "dispatched",
  "waiting_local_directory",
  "running",
]);

/** A project belongs in the list once its check-in was ever turned on. */
export function hasCheckin(project: Project): boolean {
  if (project.archived_at || project.status === "completed" || project.status === "cancelled") return false;
  return Boolean(project.checkin_enabled || project.checkin_paused_reason || project.checkin_last_checked_at);
}

// A check-in runs on a schedule under the project's lead; it has no mode or
// creator, so filtering by either leaves it out.
export function matchesCheckinFilters(project: Project, filters: AutopilotListFilters): boolean {
  if (filters.modes.length > 0 || filters.creators.length > 0) return false;
  if (filters.triggerKinds.length > 0 && !filters.triggerKinds.includes("schedule")) return false;
  return (
    filters.assignees.length === 0 ||
    (!!project.lead_agent_id && filters.assignees.includes(actorFilterValue("agent", project.lead_agent_id)))
  );
}

// Project Wiki checks run on the project schedule under the Wiki maintainer;
// they have no ordinary autopilot execution mode or creator.
export function matchesWikiCheckFilters(item: WorkspaceWikiCheckItem, filters: AutopilotListFilters): boolean {
  if (filters.modes.length > 0 || filters.creators.length > 0) return false;
  if (filters.triggerKinds.length > 0 && !filters.triggerKinds.includes("schedule")) return false;
  return (
    filters.assignees.length === 0 ||
    filters.assignees.includes(actorFilterValue("agent", item.wiki_agent_id))
  );
}

export interface ProjectPeriodicFilterRow {
  assignee: { type: string; id: string } | null;
  triggerKind: "schedule";
}

export function collectProjectPeriodicFilterRows(
  checkins: Project[],
  wikiChecks: WorkspaceWikiCheckItem[],
): ProjectPeriodicFilterRow[] {
  const out: ProjectPeriodicFilterRow[] = [];
  for (const project of checkins) {
    out.push({
      assignee: project.lead_agent_id ? { type: "agent", id: project.lead_agent_id } : null,
      triggerKind: "schedule",
    });
  }
  for (const item of wikiChecks) {
    out.push({
      assignee: item.wiki_agent_id ? { type: "agent", id: item.wiki_agent_id } : null,
      triggerKind: "schedule",
    });
  }
  return out;
}

export function Chip({ tone = "muted", children }: { tone?: "muted" | "brand" | "warning" | "destructive"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-micro tabular-nums",
        tone === "brand"
          ? "bg-brand/10 text-brand"
          : tone === "warning"
            ? "bg-warning/15 text-warning"
            : tone === "destructive"
              ? "bg-destructive/15 text-destructive"
              : "bg-muted text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** Marks a routine that does not follow the workspace's quiet hours. */
export function QuietChip({
  override,
  workspaceQuiet,
}: {
  override: CheckinQuietHours | null | undefined;
  workspaceQuiet: CheckinQuietHours | null;
}) {
  const { t } = useT("autopilots");
  const exception = quietHoursException(override, workspaceQuiet);
  if (!exception) return null;
  return (
    <Chip tone="brand">
      {exception.enabled && <Moon aria-hidden="true" className="size-3" />}
      {exception.enabled && <span className="sr-only">{t(($) => $.automation.quiet.column)} </span>}
      {exception.enabled ? (
        // A narrow row keeps the moon and gives the room to the title.
        <span className="sr-only @min-[560px]/automation:not-sr-only">{formatQuietHoursWindow(exception)}</span>
      ) : (
        t(($) => $.automation.quiet.always_on)
      )}
    </Chip>
  );
}

export function RunButton({ label, pending, onClick }: { label: string; pending: boolean; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="hidden @min-[820px]/automation:inline-flex"
      disabled={pending}
      onClick={onClick}
    >
      {pending ? <Spinner aria-hidden="true" className="size-3.5" /> : <Play aria-hidden="true" />}
      {label}
    </Button>
  );
}

/** A switch that says why it cannot be used. */
export function RoutineSwitch({
  checked,
  title,
  blocked,
  pending,
  onChange,
}: {
  checked: boolean;
  title: string;
  /** The reason the viewer cannot change it. */
  blocked?: string;
  pending: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <span title={blocked} className="flex">
      <Switch
        checked={checked}
        disabled={!!blocked || pending}
        aria-label={blocked ? `${title} · ${blocked}` : title}
        onCheckedChange={onChange}
      />
    </span>
  );
}

export function CheckinRoutine({
  project,
  workspaceQuiet,
}: {
  project: Project;
  workspaceQuiet: CheckinQuietHours | null;
}) {
  const { t } = useT("autopilots");
  const { t: tProjects } = useT("projects");
  const { t: tEng } = useT("engineering");
  const paths = useWorkspacePaths();
  const { push } = useNavigation();
  const time = useAutomationTime();
  const readback = useScheduleReadback();
  const userId = useAuthStore((s) => s.user?.id);
  const update = useUpdateProject();
  const start = useRunProjectCheckin(project.id, project.chat_session_id ?? "");
  const enabled = Boolean(project.checkin_enabled);
  const seconds = intervalOf(project);
  const interval = tProjects(($) => $.wakeup.intervals[seconds]);
  const daily = seconds === 86400 ? project.checkin_daily_time : null;
  const cadence = daily
    ? readback({ ...getDefaultScheduleConfig(daily.timezone), time: { kind: "at", time: daily.time } })
    : seconds === 86400
      ? interval
      : tProjects(($) => $.wakeup.every, { interval });
  const blocked =
    project.chat_session_owner_id && project.chat_session_owner_id !== userId
      ? t(($) => $.automation.routines.checkin_owner_only)
      : !project.lead_agent_id
        ? t(($) => $.automation.routines.checkin_needs_lead)
        : undefined;
  const checkinHref = projectCheckinHref(paths, project.id);
  const run = () =>
    void start.mutateAsync().then(
      () => toast.success(t(($) => $.automation.routines.checkin_started)),
      (err) => toast.error(checkinErrorText(tProjects, err)),
    );
  return (
    <AutomationRow
      leading={<Layers aria-hidden="true" className={cn("size-4", enabled ? "text-brand" : "text-muted-foreground")} />}
      title={project.title}
      chip={
        <>
          <Chip>{tProjects(($) => $.wakeup.project)}</Chip>
          <QuietChip override={project.checkin_quiet_hours} workspaceQuiet={workspaceQuiet} />
        </>
      }
      href={checkinHref}
      meta={[
        cadence,
        enabled && project.checkin_last_outcome === "skipped_offline" && (
          <span className="text-warning">{tProjects(($) => $.wakeup.outcomes.skipped_offline)}</span>
        ),
        !enabled && project.checkin_paused_reason === "idle_paused" && tProjects(($) => $.wakeup.idle),
      ]}
      actor={project.lead_agent_id ? { type: "agent", id: project.lead_agent_id } : null}
      time={enabled ? time(project.checkin_next_at) || tProjects(($) => $.wakeup.scheduled) : t(($) => $.status.paused)}
      actions={
        !blocked && (
          <>
            {enabled && (
              <RunButton label={tProjects(($) => $.wakeup.run_now)} pending={start.isPending} onClick={run} />
            )}
            <CollectionRowMenu label={t(($) => $.actions.row_menu)}>
              <DropdownMenuItem onClick={() => push(checkinHref)}>
                <ExternalLink className="size-3.5" />
                {tEng(($) => $.wikiAutomation.openCheckin)}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => push(paths.projectDetail(project.id, { tab: "overview" }))}>
                <ExternalLink className="size-3.5" />
                {t(($) => $.detail.open_project)}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={start.isPending} onClick={run}>
                <Play className="size-3.5" />
                {tProjects(($) => $.wakeup.run_now)}
              </DropdownMenuItem>
            </CollectionRowMenu>
          </>
        )
      }
      toggle={
        <RoutineSwitch
          checked={enabled}
          title={`${project.title} · ${tProjects(($) => $.wakeup.project)}`}
          blocked={blocked}
          pending={update.isPending}
          onChange={(checked) =>
            void update
              .mutateAsync({ id: project.id, checkin_enabled: checked, checkin_interval_seconds: seconds })
              .catch(() => toast.error(tProjects(($) => $.wakeup.update_failed)))
          }
        />
      }
      muted={!enabled}
    />
  );
}

function wikiCheckStatusLabel(
  status: string,
  tEng: ReturnType<typeof useT<"engineering">>["t"],
  tAgents: ReturnType<typeof useT<"agents">>["t"],
): string {
  const normalized = status === "deferred" ? "queued" : status;
  if (normalized === "completed") return tEng(($) => $.intent.finished);
  if (normalized === "running") return tEng(($) => $.wikiAgent.running);
  if (
    normalized === "queued" ||
    normalized === "dispatched" ||
    normalized === "waiting_local_directory" ||
    normalized === "failed" ||
    normalized === "cancelled"
  ) {
    return tAgents(($) => $.tab_body.activity.status[normalized]);
  }
  return tEng(($) => $.intent.unknown);
}

export function WikiCheckRoutine({ item }: { item: WorkspaceWikiCheckItem }) {
  const { t } = useT("autopilots");
  const { t: tEng } = useT("engineering");
  const { t: tProjects } = useT("projects");
  const { t: tAgents } = useT("agents");
  const paths = useWorkspacePaths();
  const { push } = useNavigation();
  const locale = useLocale();
  const ago = useTimeAgo();

  const recordsHref = projectWikiRecordsHref(paths, item.project_id);
  const settingsHref = projectEngineeringSettingsHref(paths, item.project_id);
  const overviewHref = paths.projectDetail(item.project_id, { tab: "overview" });

  const intervalKey = WIKI_INTERVALS.find((n) => n === item.checkin_interval_seconds);
  const historyStatus = !item.checkin_enabled
    ? tEng(($) => $.wikiAgent.off)
    : intervalKey
      ? tProjects(($) => $.wakeup.intervals[intervalKey])
      : tEng(($) => $.intent.unknown);

  const scanLabel = item.last_checked_at
    ? new Date(item.last_checked_at).toLocaleString(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    : tEng(($) => $.wikiAgent.noScan);

  const latest = item.latest_check ?? null;
  let detailNode: ReactNode;
  if (!latest) {
    detailNode = (
      <span className="text-muted-foreground" data-slot="wiki-check-detail">
        {tEng(($) => (item.check_task_id ? $.wikiAgent.outside : $.wikiAutomation.noInvestigation))}
      </span>
    );
  } else {
    const statusText = wikiCheckStatusLabel(latest.status, tEng, tAgents);
    const active = ACTIVE_CHECK_STATUSES.has(latest.status);
    const failed = latest.status === "failed";
    const completed = latest.status === "completed";
    const conclusion = completed ? latest.conclusion.trim() : "";
    detailNode = (
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5" data-slot="wiki-check-detail">
        <span className="text-muted-foreground">{tEng(($) => $.wikiAgent.investigation)}</span>
        <span
          className={cn(
            "font-medium",
            failed ? "text-destructive" : active ? "text-info" : "text-muted-foreground",
          )}
        >
          {statusText}
        </span>
        {latest.created_at && (
          <time
            dateTime={latest.created_at}
            title={new Date(latest.created_at).toLocaleString(locale)}
            className="text-muted-foreground tabular-nums"
          >
            {tEng(($) => $.wikiAgent.created, { time: ago(latest.created_at) })}
          </time>
        )}
        {completed && conclusion ? (
          <span className="min-w-0 basis-full truncate text-foreground">{conclusion}</span>
        ) : completed ? (
          <span className="text-muted-foreground">{tEng(($) => $.wikiAgent.failed)}</span>
        ) : null}
      </div>
    );
  }

  return (
    <AutomationRow
      leading={
        <BookOpenText
          aria-hidden="true"
          className={cn(
            "size-4",
            item.needs_attention
              ? "text-destructive"
              : item.failures > 0
                ? "text-warning"
                : "text-brand",
          )}
        />
      }
      title={item.project_title}
      chip={
        <>
          <Chip>{tEng(($) => $.wikiAutomation.chip)}</Chip>
          {item.needs_attention && <Chip tone="destructive">{t(($) => $.status.paused)}</Chip>}
        </>
      }
      href={recordsHref}
      meta={[
        !item.needs_attention && tEng(($) => $.wikiAgent.changes),
        `${tEng(($) => $.wikiAgent.history)} · ${historyStatus}`,
        item.needs_attention && (
          <span className="text-destructive">
            {tEng(($) => (item.can_manage ? $.wikiAgent.attention : $.wikiAgent.paused))}
          </span>
        ),
        !item.needs_attention && item.failures > 0 && (
          <span className="text-warning">{tEng(($) => $.wikiAgent.failures, { number: item.failures })}</span>
        ),
      ]}
      detail={detailNode}
      actor={{ type: "agent", id: item.wiki_agent_id }}
      time={scanLabel}
      actions={
        <div className="hidden @min-[820px]/automation:flex items-center gap-1">
          <Button type="button" variant="ghost" size="xs" onClick={() => push(recordsHref)}>
            {tEng(($) => $.wikiAgent.records)}
          </Button>
          {item.can_manage && (
            <Button type="button" variant="ghost" size="xs" onClick={() => push(settingsHref)}>
              <Settings className="size-3.5" />
              {tEng(($) => $.wikiAutomation.manageSettings)}
            </Button>
          )}
        </div>
      }
      control={
        <CollectionRowMenu label={t(($) => $.actions.row_menu)}>
          <DropdownMenuItem onClick={() => push(recordsHref)}>
            <BookOpenText className="size-3.5" />
            {tEng(($) => $.wikiAgent.records)}
          </DropdownMenuItem>
          {item.can_manage && (
            <DropdownMenuItem onClick={() => push(settingsHref)}>
              <Settings className="size-3.5" />
              {tEng(($) => $.wikiAutomation.manageSettings)}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => push(overviewHref)}>
            <ExternalLink className="size-3.5" />
            {t(($) => $.detail.open_project)}
          </DropdownMenuItem>
        </CollectionRowMenu>
      }
      muted={item.needs_attention}
    />
  );
}

function PeriodicWorkErrorRow({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  const { t } = useT("autopilots");
  return (
    <li
      role="alert"
      className="flex min-h-12 items-center gap-2 rounded-lg px-3 py-2 text-caption text-destructive"
    >
      <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{message}</span>
      {onRetry && (
        <Button type="button" variant="outline" size="xs" onClick={onRetry}>
          {t(($) => $.page.retry)}
        </Button>
      )}
    </li>
  );
}

export function LeadCheckinsSection({
  items,
  workspaceQuiet,
  error,
  onRetry,
}: {
  items: Project[];
  workspaceQuiet: CheckinQuietHours | null;
  error?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useT("autopilots");
  const { t: tEng } = useT("engineering");
  if (items.length === 0 && !error) return null;
  return (
    <AutomationSection
      label={tEng(($) => $.wikiAutomation.leadSectionTitle)}
      count={items.length}
      timeLabel={t(($) => $.page.table.next_run)}
      hasSwitch
    >
      {error && (
        <PeriodicWorkErrorRow
          message={tEng(($) => $.wikiAutomation.leadLoadError)}
          onRetry={onRetry}
        />
      )}
      {items.map((project) => (
        <CheckinRoutine key={project.id} project={project} workspaceQuiet={workspaceQuiet} />
      ))}
    </AutomationSection>
  );
}

export function WikiChecksSection({
  items,
  error,
  onRetry,
}: {
  items: WorkspaceWikiCheckItem[];
  error?: boolean;
  onRetry?: () => void;
}) {
  const { t: tEng } = useT("engineering");
  if (items.length === 0 && !error) return null;
  return (
    <AutomationSection
      label={tEng(($) => $.wikiAutomation.sectionTitle)}
      count={items.length}
      timeLabel={tEng(($) => $.wikiAutomation.lastScanColumn)}
    >
      {error && (
        <PeriodicWorkErrorRow
          message={tEng(($) => $.wikiAutomation.loadError)}
          onRetry={onRetry}
        />
      )}
      {items.map((item) => (
        <WikiCheckRoutine key={item.project_id} item={item} />
      ))}
    </AutomationSection>
  );
}
