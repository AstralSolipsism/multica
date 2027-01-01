"use client";

import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import { hashKey, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { useWikiAgentActions } from "@multica/core/projects/mutations";
import { wikiAgentOptions, type WikiAgent } from "@multica/core/projects/queries";
import type { Project } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { useT, useTimeAgo } from "../../../i18n";
import { PanelDisclosure } from "../../../layout/panel-nav";
import { LeadAgentLoadError, LeadAgentSelectorList, useProjectLeadAgents } from "../lead-agent-selector-list";

type WikiProject = Pick<Project, "id" | "workspace_id" | "visibility" | "archived_at">;
export const WikiSettingsContext = createContext<{ project: WikiProject; open: () => void } | null>(null);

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

export function WikiMaintainerSummary({ data, projectId, settings, children }: {
  data: WikiAgent; projectId: string; settings?: boolean; children?: ReactNode;
}) {
  const { t } = useT("engineering");
  const host = useContext(WikiSettingsContext);
  const active = !settings && host?.project.id === projectId && !host.project.archived_at;
  const title = t(($) => $.wikiAgent.maintainer);
  return <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption">
    <div className="flex min-w-0 items-center gap-3">
      {settings ? <h2 className="shrink-0 text-label font-medium">{title}</h2> : <span className="shrink-0 text-muted-foreground">{title}</span>}
      {data.wiki_agent_id ? <MaintainerName id={data.wiki_agent_id} /> : <span>{t(($) => $.wikiAgent.unbound)}</span>}
    </div>
    {active && <div className="ml-auto flex items-center gap-2">
      {data.wiki_agent_id && children}
      {data.can_manage && <Button size="xs" variant="ghost" onClick={host.open}>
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
    <Binding project={host.project} settings={settings}>{children}</Binding>
  </section>;
}

function Binding({ project, settings, children }: { project: WikiProject; settings?: boolean; children?: ReactNode }) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const ago = useTimeAgo();
  const { viewer, config } = useWikiAgentQuery(project.workspace_id, project.id);
  const title = t(($) => $.wikiAgent.maintainer);
  const data = config.data;
  if (config.isError) return <div role="alert" className="flex flex-wrap items-center gap-2">
    {title} · {t(($) => $.wikiAgent.error)}
    <Button size="xs" variant="outline" onClick={() => void config.refetch()}>{t(($) => $.actions.retry)}</Button>
  </div>;
  if (!data) return <Skeleton aria-busy="true" aria-label={title} className="h-6 w-40" />;
  const summary = <WikiMaintainerSummary data={data} projectId={project.id} settings={settings}>{children}</WikiMaintainerSummary>;
  if (!settings) return summary;
  return <>
    {summary}
    {data.checkin_enabled && data.last_checked_at && <p className="text-muted-foreground">{projects(($) => $.wakeup.last, { time: ago(data.last_checked_at) })}</p>}
    {data.needs_attention && <p role="alert" className="text-destructive">{t(($) => $.wikiAgent.attention)}</p>}
    {data.can_manage && !project.archived_at &&
      <Editor key={JSON.stringify([project.id, viewer, data.binding_epoch])} project={project} data={data} />}
  </>;
}

function Editor({ project, data }: { project: WikiProject; data: WikiAgent }) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const wsId = project.workspace_id;
  const { configure } = useWikiAgentActions(wsId, project.id);
  const { options, isPending, isLoading, retryLoad, onlyOutsideProject } = useProjectLeadAgents(wsId, project);
  const [agent, setAgent] = useState(data.wiki_agent_id);
  const [scope, setScope] = useState(data.fact_sync_scope.join(", "));
  const [interval, setCadence] = useState(data.checkin_enabled ? data.checkin_interval_seconds : 0);
  const scopeExample = "rules#BR-4, API-*";
  const removing = !agent && !!data.wiki_agent_id;

  function select(id: string | null) {
    setAgent(id);
    const current = id === data.wiki_agent_id;
    setScope(current ? data.fact_sync_scope.join(", ") : "");
    setCadence(current && data.checkin_enabled ? data.checkin_interval_seconds : 0);
  }

  function save() {
    void configure.mutateAsync({
      wiki_agent_id: agent, fact_sync_scope: scope.split(",").map(s => s.trim()).filter(Boolean),
      checkin_enabled: interval > 0, checkin_interval_seconds: interval || data.checkin_interval_seconds,
    }).then(() => toast.success(t(($) => $.messages.configSaved)), () => toast.error(t(($) => $.wikiAgent.error)));
  }

  return <fieldset className="min-w-0 space-y-3" disabled={configure.isPending}>
    <p className="text-muted-foreground">{t(($) => $.wikiAgent.projectScope)}</p>
    {retryLoad ? <LeadAgentLoadError onRetry={retryLoad} /> : isPending || isLoading ? <Skeleton className="h-16" aria-busy="true" /> :
      <div className="rounded-md border">
        <LeadAgentSelectorList wsId={wsId} options={options} selectedId={agent} onSelect={select} listMaxHeightClassName="max-h-40"
          listLabel={t(($) => $.wikiAgent.maintainer)} recentLeads={false}
          emptyHint={projects(($) => onlyOutsideProject ? $.workbench.lead_chooser_none_in_project : $.workbench.lead_chooser_no_agents)} />
      </div>}
    <PanelDisclosure open={!!agent}>
      <div className="space-y-3">
        <label className="block space-y-1">
          <span>{t(($) => $.wikiAgent.scope)}</span>
          <Input value={scope} onChange={e => setScope(e.target.value)} placeholder={scopeExample} />
        </label>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={projects(($) => $.wakeup.interval)}>
          {projects(($) => $.wakeup.interval)}
          {([0, 1800, 3600, 14400, 86400] as const).map(n =>
            <Button size="xs" key={n} variant={interval === n ? "secondary" : "ghost"} aria-pressed={interval === n} onClick={() => setCadence(n)}>
              {n ? projects(($) => $.wakeup.intervals[n]) : t(($) => $.wikiAgent.off)}
            </Button>)}
        </div>
      </div>
    </PanelDisclosure>
    <div className="flex flex-wrap items-center justify-end gap-2">
      {data.wiki_agent_id && !removing &&
        <Button className="mr-auto" variant="ghost" size="xs" onClick={() => select(null)}>{t(($) => $.wikiAgent.remove)}</Button>}
      {data.wiki_agent_id && <Button variant="outline" size="xs" onClick={() => select(data.wiki_agent_id)}>{t(($) => $.actions.cancel)}</Button>}
      <Button size="xs" variant={removing ? "destructive" : "default"} disabled={configure.isPending || (!agent && !removing)} onClick={save}>
        {removing ? t(($) => $.wikiAgent.confirmRemove) : t(($) => $.actions.save)}
      </Button>
    </div>
  </fieldset>;
}
