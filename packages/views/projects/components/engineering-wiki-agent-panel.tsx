"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateComment } from "@multica/core/issues/mutations";
import { useWikiAgentActions } from "@multica/core/projects/mutations";
import {
  wikiAgentOptions, wikiProposalsOptions, type ImpactRequest, type WikiAgent, type WikiTurn,
} from "@multica/core/projects/queries";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@multica/ui/components/ui/sheet";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { MessageSquare, Send, Settings2 } from "@multica/ui/icons";
import { useT, useTimeAgo } from "../../i18n";
import { IssuePickerModal } from "../../modals/issue-picker-modal";
import { LeadAgentSelectorList, useWorkbenchLeadAgents } from "./lead-agent-selector-list";

type Props = { projectId: string; request: ImpactRequest; initialQuestion?: string };
type Actions = ReturnType<typeof useWikiAgentActions>;

export function WikiAgentPanel({ compact, ...props }: Props & { compact?: boolean }) {
  const { t } = useT("engineering");
  const title = t(($) => $.wikiAgent.title);
  const r = props.request;
  const ref = [r.page_slug, r.section, r.component_fqn, r.edge_source, r.edge_target].filter(Boolean).join(" · ");
  return <Sheet>
    <SheetTrigger render={<Button type="button" variant={compact ? "ghost" : "outline"} size={compact ? "icon-xs" : "xs"} aria-label={title} title={title} />}>
      <MessageSquare aria-hidden="true" />{!compact && title}
    </SheetTrigger>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
      <SheetHeader className="border-b pr-12">
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription className="wrap-anywhere">{ref} · {r.to_revision ? t(($) => $.wiki.versionPill, { number: r.to_revision }) : t(($) => $.wiki.clauseDraft)}</SheetDescription>
      </SheetHeader>
      <Conversation {...props} />
    </SheetContent>
  </Sheet>;
}

function Settings({ wsId, data, configure }: { wsId: string; data: WikiAgent; configure: Actions["configure"] }) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const ago = useTimeAgo();
  const options = useWorkbenchLeadAgents(wsId);
  const [editing, setEditing] = useState(!data.wiki_agent_id);
  const [agent, setAgent] = useState(data.wiki_agent_id);
  const [scope, setScope] = useState(data.fact_sync_scope.join(", "));
  const [interval, setCadence] = useState(data.checkin_enabled ? data.checkin_interval_seconds : 0);
  const scopeExample = "rules#BR-4, API-*";
  const label = options.find(o => o.agent.id === data.wiki_agent_id)?.agent.name;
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
    }).then(() => setEditing(!agent), () => toast.error(t(($) => $.wikiAgent.error)));
  }
  return <div className="max-h-[55%] space-y-2 overflow-y-auto border-b px-4 py-3 text-caption">
    <div className="flex items-center gap-2">
      <span className="truncate font-medium">{data.wiki_agent_id ? label || t(($) => $.wikiAgent.name) : t(($) => $.wikiAgent.unbound)}</span>
      {data.last_checked_at && <span className="text-micro text-muted-foreground">{projects(($) => $.wakeup.last, { time: ago(data.last_checked_at) })}</span>}
      {data.can_manage && !editing && <Button size="xs" variant="ghost" className="ml-auto" onClick={() => { select(data.wiki_agent_id); setEditing(true); }}>
        <Settings2 />{t(($) => $.wikiAgent.settings)}
      </Button>}
    </div>
    {data.needs_attention && <p role="alert" className="text-destructive">{t(($) => $.wikiAgent.attention)}</p>}
    {data.can_manage && editing && <>
      <LeadAgentSelectorList wsId={wsId} options={options} selectedId={agent} onSelect={select} listMaxHeightClassName="max-h-40" />
      {agent && <>
        <label className="block space-y-1">{t(($) => $.wikiAgent.scope)}
          <Input value={scope} onChange={e => setScope(e.target.value)} placeholder={scopeExample} />
        </label>
        <div className="flex flex-wrap items-center gap-1">
          {projects(($) => $.wakeup.interval)}
          {([0, 1800, 3600, 14400, 86400] as const).map(n =>
            <Button size="xs" key={n} variant={interval === n ? "secondary" : "ghost"} aria-pressed={interval === n} onClick={() => setCadence(n)}>
              {n ? projects(($) => $.wakeup.intervals[n]) : t(($) => $.wikiAgent.off)}
            </Button>)}
        </div>
      </>}
      <div className="flex items-center justify-end gap-2">
        {data.wiki_agent_id && <>
          {agent && <Button className="mr-auto" variant="ghost" size="xs" onClick={() => select(null)}>{t(($) => $.wikiAgent.remove)}</Button>}
          <Button variant="outline" size="xs" onClick={() => setEditing(false)}>{t(($) => $.actions.cancel)}</Button>
        </>}
        <Button size="xs" disabled={configure.isPending || (!agent && !data.wiki_agent_id)} onClick={save}>
          {agent ? t(($) => $.actions.save) : t(($) => $.wikiAgent.remove)}
        </Button>
      </div>
    </>}
  </div>;
}

function Conclusion({ projectId, turn }: { projectId: string; turn: WikiTurn }) {
  const { t } = useT("engineering");
  const [draft, setDraft] = useState<string>();
  const [picking, setPicking] = useState(false);
  const [target, setTarget] = useState<Issue>();
  const comment = useCreateComment(target?.id ?? "");
  const sources = t(($) => $.wikiAgent.sources) + " · " + turn.sources.join(" · ");
  function reset() {
    setDraft(undefined);
    setTarget(undefined);
  }
  function post() {
    if (!target || !draft?.trim()) return;
    void comment.mutateAsync({ content: draft.trim() + "\n\n" + sources, optimistic: false }).then(() => {
      reset();
      toast.success(t(($) => $.wikiAgent.posted, { issue: target.identifier }));
    }, () => toast.error(t(($) => $.wikiAgent.error)));
  }
  return <>
    {draft === undefined ? <p className="whitespace-pre-wrap leading-relaxed">{turn.answer}</p> :
      <Textarea aria-label={t(($) => $.wikiAgent.conclusion)} className="max-h-56" value={draft} onChange={e => setDraft(e.target.value)} />}
    <p className="text-caption text-muted-foreground">{sources}</p>
    {draft !== undefined ? <>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="outline" disabled={comment.isPending} onClick={() => setPicking(true)}>{target?.identifier ?? t(($) => $.wikiAgent.choose)}</Button>
        <Button size="xs" variant="ghost" className="ml-auto" disabled={comment.isPending} onClick={reset}>{t(($) => $.actions.cancel)}</Button>
        <Button size="xs" disabled={!target || !draft.trim() || comment.isPending} onClick={post}>{t(($) => $.wikiAgent.post)}</Button>
      </div>
      <IssuePickerModal open={picking} onOpenChange={setPicking} title={t(($) => $.wikiAgent.choose)} description={sources}
        excludeIds={[]} isSelectable={issue => issue.project_id === projectId} onSelect={setTarget} />
    </> : turn.answer && turn.status === "completed" && <Button size="xs" variant="outline" onClick={() => setDraft(turn.answer)}>{t(($) => $.wikiAgent.share)}</Button>}
  </>;
}

function Conversation({ projectId, request, initialQuestion }: Props) {
  const { t } = useT("engineering");
  const ago = useTimeAgo();
  const wsId = useWorkspaceId();
  const config = useQuery(wikiAgentOptions(wsId, projectId));
  const proposals = useQuery(wikiProposalsOptions(wsId, projectId));
  const { configure, ask, decide } = useWikiAgentActions(wsId, projectId);
  const [question, setQuestion] = useState(initialQuestion ?? "");
  const onError = () => toast.error(t(($) => $.wikiAgent.error));
  if (config.isError || proposals.isError) return <div role="alert" className="space-y-2 p-4 text-caption">
    <p>{t(($) => $.wikiAgent.error)}</p>
    <Button size="sm" variant="outline" onClick={() => { void config.refetch(); void proposals.refetch(); }}>{t(($) => $.actions.retry)}</Button>
  </div>;
  const data = config.data;
  if (!data || !proposals.data) return <Skeleton aria-busy="true" className="m-4 h-32" />;
  const pending = proposals.data.filter(p => p.status === "pending");
  return <>
    <Settings key={data.binding_epoch} wsId={wsId} data={data} configure={configure} />
    {pending.length > 0 && <div className="max-h-[40%] space-y-2 overflow-y-auto border-b p-4 text-caption wrap-anywhere">
      {pending.map(p => <details key={p.id} className="space-y-2">
        <summary className="cursor-pointer font-medium">{t(($) => $.wiki.clauseChange)} · {`${p.page_slug}#${p.section}@v${p.base_revision_number}`}</summary>
        <p className="text-muted-foreground">{p.reason}</p>
        <p className="whitespace-pre-wrap">{p.content_markdown}</p>
        {data.can_manage && <div className="flex flex-wrap gap-2">
          {(["rejected", "approved_pending", "effective"] as const).map(decision =>
            <Button key={decision} size="xs" variant={decision === "effective" ? "default" : "outline"} disabled={decide.isPending}
              onClick={() => void decide.mutateAsync({ id: p.id, decision }).catch(onError)}>{t(($) => $.wikiAgent[decision])}</Button>)}
        </div>}
      </details>)}
    </div>}
    <div className="flex min-h-0 flex-1 flex-col-reverse gap-6 overflow-y-auto p-4 text-body wrap-anywhere" role="log">
      {data.turns.map(turn => <article key={turn.id} className="space-y-3">
        {!turn.check && <p className="ml-auto w-fit max-w-[90%] rounded-lg bg-muted px-3 py-2 whitespace-pre-wrap">{turn.question}</p>}
        <div className="flex items-center gap-2 text-caption font-medium">
          <MessageSquare className="size-4" />{turn.check ? t(($) => $.wikiAgent.check) : t(($) => $.wikiAgent.name)}
          <time dateTime={turn.created_at} className="font-normal text-muted-foreground">{ago(turn.created_at)}</time>
        </div>
        {!turn.answer && <p className="text-caption text-muted-foreground">{["failed", "cancelled", "completed"].includes(turn.status) ? t(($) => $.wikiAgent.failed) : t(($) => $.wikiAgent.running)}</p>}
        <Conclusion projectId={projectId} turn={turn} />
      </article>)}
    </div>
    {data.wiki_agent_id && <form className="space-y-2 border-t p-4" onSubmit={e => {
      e.preventDefault();
      if (question.trim() && !ask.isPending) void ask.mutateAsync({ ...request, question: question.trim() }).then(() => setQuestion(""), onError);
    }}>
      <Textarea aria-label={t(($) => $.wikiAgent.ask)} placeholder={t(($) => $.wikiAgent.ask)} className="max-h-40" disabled={ask.isPending} value={question} onChange={e => setQuestion(e.target.value)} />
      <div className="flex items-center justify-between gap-4">
        <span className="text-caption text-muted-foreground">{t(($) => $.wikiAgent.hint)}</span>
        <Button type="submit" size="sm" disabled={!question.trim() || ask.isPending}><Send />{t(($) => $.wikiComments.send)}</Button>
      </div>
    </form>}
  </>;
}
