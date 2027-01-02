"use client";

import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import { hashKey, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorCode } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWikiAgentActions } from "@multica/core/projects/mutations";
import { projectWikiTreeOptions, wikiAgentOptions, type WikiAgent, type WikiSettings, type WikiTurn } from "@multica/core/projects/queries";
import type { Project } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace/hooks";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@multica/ui/components/ui/alert-dialog";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Input } from "@multica/ui/components/ui/input";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { useLocale, useT, useTimeAgo } from "../../../i18n";
import { ProjectAgentPicker } from "../lead-agent-selector-list";

type WikiProject = Pick<Project, "id" | "workspace_id" | "title" | "visibility" | "archived_at">;
type WikiSettingsHost = { project: WikiProject; open: () => void; records?: ReactNode };
export const WikiSettingsContext = createContext<WikiSettingsHost | null>(null);
const intervals = [0, 1800, 3600, 14400, 86400] as const;

export function useWikiAgentQuery(wsId: string, projectId: string, conversation = false) {
  // The response also contains the viewer's own turns. Only an open conversation polls.
  const viewer = useSyncExternalStore(useAuthStore.subscribe ?? (() => () => {}),
    () => useAuthStore.getState?.().user?.id ?? "", () => "");
  const queryKeyHashFn = (key: readonly unknown[]) => hashKey([...key, viewer]);
  const options = wikiAgentOptions(wsId, projectId);
  const config = useQuery({ ...options, queryKeyHashFn, refetchInterval: conversation && options.refetchInterval });
  return { viewer, queryKeyHashFn, config };
}

function MaintainerName({ id }: { id: string }) {
  const { getActorName, isActorLoading } = useActorName();
  if (isActorLoading("agent")) return <Skeleton className="h-4 w-20" aria-busy="true" />;
  const name = getActorName("agent", id);
  return <span className="min-w-0 truncate font-medium" title={name}>{name}</span>;
}

export function WikiMaintainerSummary({ data, projectId, settings, records, picker, children }: {
  data: WikiAgent; projectId: string; settings?: boolean; records?: boolean; picker?: ReactNode; children?: ReactNode;
}) {
  const { t } = useT("engineering");
  const host = useContext(WikiSettingsContext);
  const active = !records && host?.project.id === projectId && !host.project.archived_at;
  const title = t(($) => $.wikiAgent.maintainer);
  return <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption">
    <div className="flex min-w-0 items-center gap-3">
      {settings ? <h2 className="shrink-0 text-label font-medium">{title}</h2> : <span className="shrink-0 text-muted-foreground">{title}</span>}
      {picker ?? (data.wiki_agent_id ? <MaintainerName id={data.wiki_agent_id} /> : <span>{t(($) => $.wikiAgent.unbound)}</span>)}
    </div>
    {active && <div className="ml-auto flex items-center gap-2">
      {data.wiki_agent_id && children}
      {!settings && data.can_manage && <Button size="xs" variant="ghost" onClick={host.open}>
        {t(($) => data.wiki_agent_id ? $.wikiAgent.settings : $.wikiAgent.assign)}
      </Button>}
    </div>}
  </div>;
}

export function WikiMaintainer({ settings, children }: { settings?: boolean; children?: ReactNode }) {
  const host = useContext(WikiSettingsContext);
  if (!host) return null;
  const row = children ? "shrink-0 border-b px-4 py-2 text-caption" : "border-t px-4 py-2 text-caption";
  return <section className={settings ? "space-y-2 border-b p-4 text-caption" : row}>
    <Binding host={host} settings={settings}>{children}</Binding>
  </section>;
}

function Binding({ host, settings, children }: {
  host: WikiSettingsHost; settings?: boolean; children?: ReactNode;
}) {
  const { t } = useT("engineering");
  const { project, records } = host;
  const { viewer, config } = useWikiAgentQuery(project.workspace_id, project.id);
  const title = t(($) => $.wikiAgent.maintainer);
  const data = config.data;
  if (config.isError) return <div role="alert" className="flex flex-wrap items-center gap-2">
    {title} · {t(($) => $.wikiAgent.error)}
    <Button size="xs" variant="outline" onClick={() => void config.refetch()}>{t(($) => $.actions.retry)}</Button>
  </div>;
  if (!data) return <Skeleton aria-busy="true" aria-label={title} className="h-6 w-40" />;
  const details = <>
    {settings && <p className="text-muted-foreground">{t(($) => $.wikiAgent.checkScope)}</p>}
    {!children && data.wiki_agent_id && !project.archived_at && <CheckActivity data={data} settings={settings} />}
  </>;
  if (settings && data.can_manage && !project.archived_at) {
    return <Editor key={JSON.stringify([project.id, viewer, data.binding_epoch])} project={project} data={data} records={records}>
      {details}
    </Editor>;
  }
  return <>
    <WikiMaintainerSummary data={data} projectId={project.id} settings={settings}>{children ?? records}</WikiMaintainerSummary>
    {details}
  </>;
}

export function WikiTurnMeta({ turn }: { turn: WikiTurn }) {
  const { t } = useT("engineering");
  const { t: agents } = useT("agents");
  const ago = useTimeAgo();
  const locale = useLocale();
  const status = turn.status === "deferred" ? "queued" : turn.status;
  const label = status === "completed" ? t(($) => $.intent.finished)
    : status === "running" ? t(($) => $.wikiAgent.running)
    : status === "queued" || status === "dispatched" || status === "waiting_local_directory" || status === "failed" || status === "cancelled"
      ? agents(($) => $.tab_body.activity.status[status]) : t(($) => $.intent.unknown);
  return <>
    <span className={status === "failed" ? "text-destructive" : undefined}>{label}</span>
    <time dateTime={turn.created_at} title={new Date(turn.created_at).toLocaleString(locale)} className="font-normal text-muted-foreground">
      {t(($) => $.wikiAgent.created, { time: ago(turn.created_at) })}
    </time>
    {status === "completed" && !turn.answer.trim() && <span>{t(($) => $.wikiAgent.failed)}</span>}
  </>;
}

function CheckActivity({ data, settings }: { data: WikiAgent; settings?: boolean }) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const locale = useLocale();
  const interval = intervals.find(n => n === data.checkin_interval_seconds);
  const scan = data.last_checked_at;
  const check = data.turns.find(turn => turn.check && (!data.check_task_id ||
    turn.input_id === data.check_task_id || turn.id === data.check_task_id));
  return <div className="space-y-1 py-1 wrap-anywhere">
    <div className="flex flex-wrap gap-x-3 text-muted-foreground">
      {!settings && !data.needs_attention && <span>{t(($) => $.wikiAgent.changes)}</span>}
      <span>{t(($) => $.wikiAgent.history)} · {!data.checkin_enabled ? t(($) => $.wikiAgent.off) :
        interval ? projects(($) => $.wakeup.intervals[interval]) : t(($) => $.intent.unknown)}</span>
      <span>{t(($) => $.wikiAgent.scan)} · {scan ?
        <time dateTime={scan}>{new Date(scan).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}</time> :
        t(($) => $.wikiAgent.noScan)}</span>
    </div>
    {data.needs_attention ? <p role="alert" className="text-destructive">
      {t(($) => data.can_manage ? $.wikiAgent.attention : $.wikiAgent.paused)}
    </p> : data.failures > 0 && <p role="status" className="text-warning">{t(($) => $.wikiAgent.failures, { number: data.failures })}</p>}
    {check ? <>
      <div className="flex flex-wrap items-center gap-x-2">
        {t(($) => $.wikiAgent.investigation)} <WikiTurnMeta turn={check} />
      </div>
      {check.status === "completed" && check.answer.trim() &&
        <p className={settings ? "line-clamp-2" : "line-clamp-1"}>{check.answer}</p>}
    </> : <p className="text-muted-foreground">{t(($) => data.check_task_id ? $.wikiAgent.outside : $.wikiAgent.noChecks)}</p>}
  </div>;
}

function Editor({ project, data, records, children }: {
  project: WikiProject; data: WikiAgent; records?: ReactNode; children: ReactNode;
}) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const { getActorName, isActorLoading } = useActorName();
  const { configure } = useWikiAgentActions(project.workspace_id, project.id);
  const [target, setTarget] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [draftScope, setScope] = useState<{ base: string[]; value: string[] }>();
  const [cadence, setCadence] = useState<number>();
  const current = data.wiki_agent_id ? { id: data.wiki_agent_id, name: getActorName("agent", data.wiki_agent_id) } : undefined;
  const savedScope = data.fact_sync_scope;
  const savedCadence = data.checkin_enabled ? data.checkin_interval_seconds : 0;
  const stale = draftScope && hashKey(draftScope.base) !== hashKey(savedScope);
  const interval = cadence ?? savedCadence;
  const dirty = !!draftScope || interval !== savedCadence;
  const pending = configure.isPending;

  function reset() {
    setScope(undefined);
    setCadence(undefined);
  }

  function confirm(id: string | null) {
    setTarget(id);
    setConfirming(true);
  }

  function save(changes: Omit<WikiSettings, "binding_epoch">) {
    setConfirming(false);
    void configure.mutateAsync({ binding_epoch: data.binding_epoch, ...changes }).then(() => {
      reset();
      toast.success(t(($) => $.messages.configSaved));
    }, error => toast.error(t(($) => errorCode(error) === "wiki_settings_conflict" ? $.wikiAgent.conflict : $.wikiAgent.error)));
  }

  // An untouched scope must round-trip on the server, including legacy entries.
  function saveSettings() {
    const changes: Omit<WikiSettings, "binding_epoch"> = {};
    if (draftScope) {
      changes.base_fact_sync_scope = draftScope.base;
      changes.fact_sync_scope = draftScope.value;
    }
    if ((interval > 0) !== data.checkin_enabled) changes.checkin_enabled = interval > 0;
    if (interval && interval !== savedCadence) changes.checkin_interval_seconds = interval;
    save(changes);
  }

  const action = t(($) => current ? $.wikiAgent.change : $.wikiAgent.assign);
  const picker = current && isActorLoading("agent") ? <Skeleton className="h-6 w-24" aria-busy="true" /> :
    <ProjectAgentPicker
      wsId={project.workspace_id} project={project} current={current} disabled={pending}
      label={action} hint={t(($) => $.wikiAgent.projectScope)} listLabel={t(($) => $.wikiAgent.maintainer)}
      onSelect={confirm}
    />;

  return <>
    <WikiMaintainerSummary data={data} projectId={project.id} settings picker={picker}>{records}</WikiMaintainerSummary>
    {children}
    {current && <fieldset className="min-w-0 space-y-3" disabled={pending}>
      {stale && !pending ? <p role="alert" className="text-destructive">{t(($) => $.wikiAgent.conflict)}</p> :
        <ReceiptScope project={project} base={draftScope?.base ?? savedScope} value={draftScope?.value ?? savedScope}
          disabled={pending} onChange={value => setScope(hashKey(value) === hashKey(savedScope) ? undefined : { base: savedScope, value })} />}
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t(($) => $.wikiAgent.history)}>
        {t(($) => $.wikiAgent.history)}
        <div className="flex flex-wrap gap-1">
          {intervals.map(n =>
            <Button size="xs" key={n} variant={interval === n ? "secondary" : "ghost"} aria-pressed={interval === n}
              onClick={() => setCadence(n === savedCadence ? undefined : n)}>
              {n ? projects(($) => $.wakeup.intervals[n]) : t(($) => $.wikiAgent.off)}
            </Button>)}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button className="mr-auto" variant="ghost" size="xs" onClick={() => confirm(null)}>{t(($) => $.wikiAgent.remove)}</Button>
        <Button variant="outline" size="xs" disabled={!dirty} onClick={reset}>{t(($) => $.actions.cancel)}</Button>
        <Button size="xs" disabled={stale || (!dirty && !data.needs_attention)} onClick={saveSettings}>{t(($) => $.actions.save)}</Button>
      </div>
    </fieldset>}
    <AlertDialog open={confirming} onOpenChange={setConfirming}>
      <AlertDialogContent className="max-h-[90%] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{project.title} · {t(($) => $.wikiAgent.maintainer)}</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="mb-2 block font-medium text-foreground">
              {current?.name ?? t(($) => $.wikiAgent.unbound)} → {target ? getActorName("agent", target) : t(($) => $.wikiAgent.unbound)}
            </span>
            {t(($) => $.wikiAgent.projectScope)}
            {current && <span className="mt-2 block">{t(($) => $.wikiAgent.handover)}</span>}
            <span className="mt-2 block">{t(($) => target ? $.wikiAgent.newSettings : $.wikiAgent.stopChecks)}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t(($) => $.actions.cancel)}</AlertDialogCancel>
          <AlertDialogAction disabled={pending} variant={target ? "default" : "destructive"} onClick={() => save({ wiki_agent_id: target })}>
            {target ? action : t(($) => $.wikiAgent.confirmRemove)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>;
}

// Mirror followup.InFactScope for display only. An existing rule can match
// bare anchors across pages as well as qualified section names.
function matchesReceiptRule(rule: string, anchor: string, key: string) {
  if (!rule.endsWith("*")) return anchor === rule || key === rule;
  const prefix = rule.slice(0, -1);
  return !!prefix && (anchor.startsWith(prefix) || key.startsWith(prefix));
}

function ReceiptScope({ project, base, value, onChange, disabled }: {
  project: WikiProject; base: string[]; value: string[]; onChange: (keys: string[]) => void; disabled: boolean;
}) {
  const { t } = useT("engineering");
  const tree = useQuery(projectWikiTreeOptions(project.workspace_id, project.id, true));
  const [search, setSearch] = useState("");
  if (tree.isError || tree.data === null) return <div role="alert">
    {t(($) => $.wikiAgent.error)}
    <Button size="xs" variant="ghost" onClick={() => void tree.refetch()}>{t(($) => $.actions.retry)}</Button>
  </div>;
  if (!tree.data) return <Skeleton aria-busy="true" aria-label={t(($) => $.wikiAgent.scope)} className="h-24" />;

  const sections = tree.data.pages.flatMap(page => {
    const byTitle = Map.groupBy(page.sections, s => s.title);
    const path: string[] = [];
    return page.sections.map(({ anchor, title, level }) => {
      path.length = level - 1;
      path.push(title || anchor);
      const label = byTitle.get(title)!.length > 1 ? path.filter(Boolean).join(" / ") : title || anchor;
      return { key: page.slug + "#" + anchor, anchor, label, name: page.title + " · " + label };
    });
  });
  // A qualified key can itself be a bare anchor, even on a page hidden by search.
  const anchors = new Set(sections.map(s => s.anchor));
  const keys = new Set(sections.map(s => s.key));
  const isExact = (rule: string) => keys.has(rule) && !rule.endsWith("*") && !anchors.has(rule);
  const legacy = [...new Set(base)].filter(rule => !isExact(rule));
  const selected = new Set(value);
  const shared = [...selected].filter(rule => !isExact(rule));
  const query = search.trim().toLowerCase();
  const visible = sections.filter(s => (s.name + " " + s.key).toLowerCase().includes(query));

  function sharedLabel(rule: string) {
    if (rule.endsWith("*")) return t(($) => $.wikiAgent.prefix);
    return t(($) => keys.has(rule) ? $.wikiAgent.multiple : $.wikiAgent.crossPage);
  }

  function toggle(key: string, checked: boolean) {
    if (checked) selected.add(key);
    else selected.delete(key);
    // Preserve original ordering and duplicate entries when another key changes.
    onChange([...base.filter(k => selected.has(k)), ...[...selected].filter(k => !base.includes(k))]);
  }

  return <fieldset className="min-w-0 space-y-1.5 wrap-anywhere">
    <div className="flex flex-wrap items-center justify-between gap-1">
      <span className="font-medium">{t(($) => $.wikiAgent.scope)}</span>
      <Button size="xs" variant="ghost" disabled={!value.length} onClick={() => onChange([])}>{t(($) => $.wikiAgent.clearScope)}</Button>
    </div>
    <p className="text-muted-foreground">{t(($) => $.wikiAgent.receiptHint)}</p>
    {legacy.length > 0 && <div className="max-h-32 overflow-y-auto">
      {legacy.map(rule => {
        const found = sections.some(s => matchesReceiptRule(rule, s.anchor, s.key));
        return <label key={rule} className="flex items-start gap-2 py-1">
          <Checkbox checked={selected.has(rule)} disabled={disabled} onCheckedChange={checked => toggle(rule, checked)} />
          <span><code className="whitespace-pre-wrap">{rule.trim() === rule ? rule : JSON.stringify(rule)}</code>
            {(found || rule.endsWith("*")) && <> · {sharedLabel(rule)}</>}
            {!found && <span className="text-warning"> · {t(($) => $.wikiAgent.unmatched)}</span>}
          </span>
        </label>;
      })}
    </div>}
    <Input type="search" placeholder={t(($) => $.wikiAgent.searchSections)} aria-label={t(($) => $.wikiAgent.searchSections)}
      value={search} onChange={e => setSearch(e.target.value)} />
    <div className="max-h-44 overflow-y-auto rounded-md border p-2">
      {!visible.length && <span className="text-muted-foreground">{t(($) => $.wikiAgent.noSections)}</span>}
      {visible.map(({ key, name, label, anchor }) => {
        const inherited = shared.filter(rule => matchesReceiptRule(rule, anchor, key));
        const exact = isExact(key);
        const checked = exact && selected.has(key);
        return <label key={key} className="flex items-start gap-2 py-1.5">
          <Checkbox checked={checked || !!inherited.length}
            disabled={disabled || !exact || (!checked && !!inherited.length)} onCheckedChange={next => toggle(key, next)} />
          <span>{name} {inherited.map(rule => <span key={rule} className="text-muted-foreground">
              · {rule === label ? sharedLabel(rule) : <code>{rule}</code>}{" "}
            </span>)}
            {!exact && !inherited.length && <span className="text-muted-foreground">· {t(($) => $.wikiAgent.notSelectable)}</span>}
          </span>
        </label>;
      })}
    </div>
  </fieldset>;
}
