"use client";

import { lazy, Suspense, useRef, useState, useSyncExternalStore } from "react";
import { hashKey, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorCode, type ClauseApproval } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { useCreateComment } from "@multica/core/issues/mutations";
import { useWikiAgentActions } from "@multica/core/projects/mutations";
import {
  clauseOptions, engineeringMilestoneOptions, projectEngineeringConfigOptions, projectWikiTreeOptions, wikiAgentOptions, wikiProposalsOptions,
  type ImpactRequest, type WikiAgent, type WikiDecision, type WikiProposal, type WikiTurn,
} from "@multica/core/projects/queries";
import { dictationSeparator } from "@multica/core/voice";
import { isImeComposing } from "@multica/core/utils";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { Input } from "@multica/ui/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@multica/ui/components/ui/sheet";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { ChevronRight, MessageSquare, Send, Settings2, X } from "@multica/ui/icons";
import { useComposerVoice, VoiceDialogFooter, VoiceMicButton } from "../../../voice";
import { useT, useTimeAgo } from "../../../i18n";
import { PanelDisclosure } from "../../../layout/panel-nav";
import { IssuePickerModal } from "../../../modals/issue-picker-modal";
import { LeadAgentSelectorList, useWorkbenchLeadAgents } from "../lead-agent-selector-list";
import { ApprovalScope } from "./engineering-approval-scope";
import { EngineeringIntent, intentConversation } from "../intent/engineering-intent";

const ImpactPreview = lazy(async () => ({ default: (await import("./engineering-impact-preview-drawer")).ImpactPreviewDrawer }));

type Props = { projectId: string; request?: ImpactRequest; projectTitle?: string; initialQuestion?: string };
type Actions = ReturnType<typeof useWikiAgentActions>;

export function WikiAgentPanel({ compact, ...props }: Props & { compact?: boolean }) {
  const { t } = useT("engineering");
  const title = t(($) => $.wikiAgent.title);
  const r = props.request;
  const ref = r && [r.page_slug, r.section, r.component_fqn, r.edge_source, r.edge_target].filter(Boolean).join(" · ");
  return <Sheet>
    <SheetTrigger render={<Button type="button" variant={compact ? "ghost" : "outline"} size={compact ? "icon-xs" : "xs"} aria-label={title} title={title} />}>
      <MessageSquare aria-hidden="true" />{!compact && title}
    </SheetTrigger>
    <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-4xl">
      <SheetHeader className="border-b pr-12">
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription className="wrap-anywhere">{r ? <>{ref} · {r.to_revision ? t(($) => $.wiki.versionPill, { number: r.to_revision }) : t(($) => $.wiki.clauseDraft)}</> : props.projectTitle}</SheetDescription>
      </SheetHeader>
      <Conversation {...props} />
    </SheetContent>
  </Sheet>;
}

function Settings({ wsId, data, configure }: { wsId: string; data: WikiAgent; configure: Actions["configure"] }) {
  const { t } = useT("engineering");
  const { t: projects } = useT("projects");
  const ago = useTimeAgo();
  const { options } = useWorkbenchLeadAgents(wsId, null);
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
      <span className="min-w-0 font-medium">{data.wiki_agent_id ? label || t(($) => $.wikiAgent.name) : t(($) => data.binding_epoch > 1 ? $.intent.unbound : $.wikiAgent.unbound)}</span>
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

function Proposal({ wsId, projectId, proposal: p, canDecide, decide }: {
  wsId: string; projectId: string; proposal: WikiProposal; canDecide: boolean; decide: Actions["decide"];
}) {
  const { t } = useT("engineering");
  const tree = useQuery(projectWikiTreeOptions(wsId, projectId, true));
  const page = tree.data?.pages.find(item => item.slug === p.page_slug);
  const stale = !!tree.data && page?.currentRevisionNumber !== p.base_revision_number;
  const clauses = useQuery({ ...clauseOptions(wsId, projectId, p.page_slug), enabled: canDecide && !stale });
  const pending = clauses.data?.find(c => c.clause_key === p.section || c.clause_key === `${page?.id}#${p.section}`)?.approved_pending;
  const replaces = pending?.activation_progress?.required ? pending : undefined;
  const [decision, setDecision] = useState<WikiDecision["decision"]>("approved_pending");
  const [kind, setKind] = useState("new_issues");
  const [automatic, setAutomatic] = useState(false);
  const [issues, setIssues] = useState<{ issue: Issue; role: string }[]>([]);
  const [picking, setPicking] = useState(false);
  const [milestone, setMilestone] = useState<number | null>(null);
  const planned = decision === "approved_pending";
  const config = useQuery({ ...projectEngineeringConfigOptions(wsId, projectId), enabled: canDecide && planned && kind === "milestone" });
  let scope: ClauseApproval["applies_to_scope"] | null = null;
  if (kind === "new_issues") scope = { kind };
  if (kind === "bound_issues" && issues.length && issues.every(item => item.role)) {
    const required = issues.filter(item => item.role === "required").map(item => item.issue.id);
    scope = { kind, issue_ids: issues.map(item => item.issue.id), ...(required.length && { required_issue_ids: required }) };
  }
  if (kind === "milestone" && config.data && milestone) scope = { kind, milestone: String(milestone) };
  const rule = automatic ? "on_bound_issues_done" : "manual_decider";
  const retry = tree.isError || tree.data === null ? tree : canDecide && !stale && clauses.isError ? clauses : null;
  const disabled = decision !== "rejected" && (stale || !page || tree.isError || !clauses.isSuccess || (planned && !scope) || !!replaces?.restricted_count);
  const select = "w-full min-w-0 rounded-md border bg-background px-2 py-1.5 text-foreground";

  function submit() {
    let input: WikiDecision;
    if (decision === "approved_pending") {
      if (!scope) return;
      input = { decision, applies_to_scope: scope, activation_rule: rule };
    } else input = { decision };
    if (decision !== "rejected" && replaces) input.replaces_pending_version_id = replaces.id;
    void decide.mutateAsync({ id: p.id, ...input }).then(result => {
      const missing = result.approvals?.[0]?.activation_progress?.missing;
      if (decision !== "rejected") toast.success(t(($) => $.approval.saved, { page: p.page_slug, section: p.section }), {
        description: missing ? t(($) => $.approval.bindRequired, { missing }) : undefined,
      });
    }, error => toast.error(t(($) => errorCode(error) === "baseline_conflict" ? $.approval.stale : $.wikiAgent.error)));
  }

  return <div className="space-y-3 pt-3">
    <div className="space-y-1">
      <p className="text-muted-foreground">{p.reason}</p>
      <p className="max-h-36 overflow-y-auto rounded-md bg-muted/50 p-2 whitespace-pre-wrap leading-relaxed">{p.content_markdown}</p>
    </div>
    {stale && <p role="alert" className="text-warning">{t(($) => $.approval.stale)}</p>}
    {retry && <Button size="xs" variant="outline" onClick={() => void retry.refetch()}>{t(($) => $.actions.retry)}</Button>}
    <p className="text-muted-foreground">{t(($) => $.approval.permissions)}</p>
    {replaces && <div className="space-y-1 rounded-md border p-3">
      <span className="font-medium">{t(($) => $.wiki.clausePending)} · {t(($) => $.wiki.versionPill, { number: replaces.revision_number })}</span>
      <ApprovalScope approval={replaces} />
    </div>}
    {canDecide && <fieldset disabled={decide.isPending} className="min-w-0 space-y-2">
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {(["approved_pending", "effective", "rejected"] as const).map(value =>
          <label key={value} className="flex items-center gap-1.5 font-medium">
            <input type="radio" name={p.id} checked={decision === value} onChange={() => setDecision(value)} />
            {t(($) => $.wikiAgent[value])}
          </label>)}
      </div>
      <PanelDisclosure open={planned}>
        <div className="space-y-2 rounded-md border p-3">
          <label className="block space-y-1">
            <span className="text-muted-foreground">{t(($) => $.approval.scope)}</span>
            <select className={select} value={kind} onChange={e => setKind(e.target.value)}>
              <option value="new_issues">{t(($) => $.approval.new_issues)} · {t(($) => $.approval.default)}</option>
              <option value="bound_issues">{t(($) => $.approval.bound_issues)}</option>
              <option value="milestone">{t(($) => $.milestone.label)}</option>
            </select>
          </label>
          <PanelDisclosure open={kind === "bound_issues"}>
            <div className="space-y-2">
              {issues.map(({ issue, role }) => <div key={issue.id} className="flex items-center gap-2">
                <Button size="xs" variant="secondary" title={issue.title}
                  onClick={() => setIssues(current => current.filter(item => item.issue.id !== issue.id))}>
                  {issue.identifier}<X />
                </Button>
                <select className={select} value={role} aria-label={issue.identifier} onChange={event =>
                  setIssues(issues.map(item => item.issue.id === issue.id ? { issue, role: event.target.value } : item))}>
                  <option value="" disabled>{t(($) => $.approval.chooseRole)}</option>
                  <option value="eligible">{t(($) => $.approval.eligible)}</option>
                  <option value="required">{t(($) => $.approval.required)}</option>
                </select>
              </div>)}
              <Button size="xs" variant="outline" onClick={() => setPicking(true)}>{t(($) => $.wikiAgent.choose)}</Button>
            </div>
          </PanelDisclosure>
          <PanelDisclosure open={kind === "milestone"}>
            {config.isPending ? <Skeleton aria-busy="true" className="h-7" /> : !config.data ?
              <Button size="xs" variant="outline" onClick={() => void config.refetch()}>{t(($) => $.actions.retry)}</Button> :
              <select aria-label={t(($) => $.milestone.label)} className={select} value={milestone ?? ""}
                onChange={e => setMilestone(Number(e.target.value) || null)}>
                <option value="">{t(($) => $.milestone.none)}</option>
                {engineeringMilestoneOptions(config.data.engineering.stages, config.data.issueMilestones,
                  config.data.engineering.currentStage, true).map(({ value, title }) =>
                  <option key={value} value={value}>{t(($) => $.stage.label, { number: value })}{title && ` · ${title}`}</option>)}
              </select>}
          </PanelDisclosure>
          <label className="block space-y-1">
            <span className="text-muted-foreground">{t(($) => $.approval.rule)}</span>
            <select className={select} value={rule} onChange={e => setAutomatic(e.target.value === "on_bound_issues_done")}>
              <option value="manual_decider">{t(($) => $.approval.manual_decider)} · {t(($) => $.approval.default)}</option>
              <option value="on_bound_issues_done">{t(($) => $.approval.on_bound_issues_done)}</option>
            </select>
          </label>
          {scope?.kind === "bound_issues" && <Suspense fallback={<Skeleton className="h-7" />}>
            <ImpactPreview projectId={projectId} request={{ page_slug: p.page_slug, proposal_id: p.id, applies_to_scope: scope, activation_rule: rule }} />
          </Suspense>}
          {automatic && <p className="text-muted-foreground">{t(($) => $.approval.binding)}</p>}
        </div>
      </PanelDisclosure>
      <div className="flex justify-end">
        <Button size="sm" disabled={disabled} onClick={submit}>{t(($) => $.wikiAgent[decision])}</Button>
      </div>
      <IssuePickerModal open={picking} onOpenChange={setPicking} title={t(($) => $.wikiAgent.choose)} description={t(($) => $.wikiIssues.sameProject)}
        excludeIds={issues.map(i => i.issue.id)} isSelectable={issue => issue.project_id === projectId}
        onSelect={issue => setIssues(current => current.some(i => i.issue.id === issue.id) ? current : [...current, { issue, role: "" }])} />
    </fieldset>}
  </div>;
}

function Conversation({ projectId, request, initialQuestion }: Props) {
  const { t } = useT("engineering");
  const ago = useTimeAgo();
  const wsId = useWorkspaceId();
  const viewer = useSyncExternalStore(useAuthStore.subscribe ?? (() => () => {}),
    () => useAuthStore.getState?.().user?.id ?? "", () => "");
  const queryKeyHashFn = (key: readonly unknown[]) => hashKey([...key, viewer]);
  const config = useQuery({ ...wikiAgentOptions(wsId, projectId), queryKeyHashFn });
  const proposals = useQuery({ ...wikiProposalsOptions(wsId, projectId), queryKeyHashFn, enabled: !!request });
  const { configure, ask, decide } = useWikiAgentActions(wsId, projectId);
  const composer = useRef<HTMLTextAreaElement>(null);
  if (config.isError || (request && proposals.isError)) return <div role="alert" className="space-y-2 p-4 text-caption">
    <p>{t(($) => $.wikiAgent.error)}</p>
    <Button size="sm" variant="outline" onClick={() => { void config.refetch(); if (request) void proposals.refetch(); }}>{t(($) => $.actions.retry)}</Button>
  </div>;
  const data = config.data;
  if (!data || (request && !proposals.data)) return <Skeleton aria-busy="true" className="m-4 h-32" />;
  const scope = { wsId, projectId, viewer, epoch: data.binding_epoch };
  const contextKey = JSON.stringify(scope);
  const turns = data.wiki_agent_id ? data.turns : [];
  const { messages, leads } = request ? intentConversation(request, turns) : {
    messages: turns.filter(turn => turn.sources[0] === "project:" + projectId), leads: [],
  };
  const pending = (proposals.data ?? []).filter(p => p.status === "pending");
  return <>
    <Settings key={data.binding_epoch} wsId={wsId} data={data} configure={configure} />
    {request && pending.length > 0 && <div className="max-h-[65%] divide-y overflow-y-auto border-b px-4 text-caption wrap-anywhere">
      {pending.map(p => <Collapsible key={p.id} className="py-3">
        <CollapsibleTrigger className="group flex w-full flex-wrap items-center gap-2 text-left font-medium">
          <ChevronRight className="size-3.5 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" />
          {t(($) => $.wiki.clauseChange)} · {p.page_slug}#{p.section}
          <span className="ml-auto text-muted-foreground">{t(($) => $.clauseBindings.basis)} · {t(($) => $.wiki.versionPill, { number: p.base_revision_number })}</span>
        </CollapsibleTrigger>
        <CollapsibleContent><Proposal wsId={wsId} projectId={projectId} proposal={p} canDecide={data.can_manage} decide={decide} /></CollapsibleContent>
      </Collapsible>)}
    </div>}
    <div key={contextKey} className={request ? "min-h-0 flex-1 space-y-4 overflow-y-auto p-4" : "flex min-h-0 flex-1 flex-col-reverse overflow-y-auto p-4"}>
      {request && <EngineeringIntent scope={scope} request={request} bound={!!data.wiki_agent_id} leads={leads} proposals={proposals.data ?? []}
        discuss={() => composer.current?.focus()} refresh={() => void proposals.refetch()}
        preview={input => <Suspense fallback={<Skeleton className="h-7" />}>
          <ImpactPreview projectId={projectId} request={input} />
        </Suspense>} />}
      <div className="flex shrink-0 flex-col-reverse gap-6 text-body wrap-anywhere" role="log">
        {messages.map(turn => <article key={turn.id} className="space-y-3">
          {!turn.check && <p className="ml-auto w-fit max-w-[90%] rounded-lg bg-muted px-3 py-2 whitespace-pre-wrap">{turn.question}</p>}
          <div className="flex items-center gap-2 text-caption font-medium">
            <MessageSquare className="size-4" />{turn.check ? t(($) => $.wikiAgent.check) : t(($) => $.wikiAgent.name)}
            <time dateTime={turn.created_at} className="font-normal text-muted-foreground">{ago(turn.created_at)}</time>
          </div>
          {!turn.answer && <p className="text-caption text-muted-foreground">{["failed", "cancelled", "completed"].includes(turn.status) ? t(($) => $.wikiAgent.failed) : t(($) => $.wikiAgent.running)}</p>}
          {request ? <Conclusion projectId={projectId} turn={turn} /> :
            <p className="whitespace-pre-wrap leading-relaxed">{turn.answer}</p>}
        </article>)}
      </div>
    </div>
    {data.wiki_agent_id && <Composer key={"question" + contextKey} composer={composer} ask={ask}
      request={request} epoch={data.binding_epoch} initialQuestion={initialQuestion} />}
  </>;
}

function Composer({ composer, ask, request, epoch, initialQuestion }: Omit<Props, "projectId"> & {
  composer: React.RefObject<HTMLTextAreaElement | null>; ask: Actions["ask"]; epoch: number;
}) {
  const { t } = useT("engineering");
  const [question, setQuestion] = useState(initialQuestion ?? "");
  const placeholder = t(($) => request ? $.wikiAgent.ask : $.wikiAgent.projectAsk);
  function submit() {
    // Voice delivery may submit synchronously after inserting the transcript.
    const text = composer.current?.value.trim();
    if (!text || ask.isPending) return;
    void ask.mutateAsync({ ...request, binding_epoch: epoch, question: text })
      .then(() => setQuestion(""), () => toast.error(t(($) => $.wikiAgent.error)));
  }
  const voice = useComposerVoice({
    scope: JSON.stringify(request), disabled: ask.isPending, submit: request ? undefined : submit,
    insert(text) {
      const field = composer.current;
      if (!field) return false;
      const { selectionStart, selectionEnd, value } = field;
      const prefix = dictationSeparator(value.slice(0, selectionStart), text);
      field.setRangeText(prefix + text, selectionStart, selectionEnd, "end");
      setQuestion(field.value);
      return true;
    },
  });
  return <form ref={voice.rootRef} onFocusCapture={voice.onFocusCapture} className="space-y-2 border-t p-4"
    onSubmit={e => { e.preventDefault(); submit(); }}>
    <Textarea ref={composer} autoFocus={!request} aria-label={placeholder} placeholder={placeholder} className="max-h-40"
      readOnly={ask.isPending} value={question} onChange={e => setQuestion(e.target.value)}
      onKeyDown={e => {
        if (!request && e.key === "Enter" && !e.shiftKey && !isImeComposing(e)) {
          e.preventDefault();
          submit();
        }
      }} />
    <VoiceDialogFooter voice={voice}>
      <div className="flex items-center justify-end gap-2">
        {request && <span className="mr-auto text-caption text-muted-foreground">{t(($) => $.wikiAgent.hint)}</span>}
        <VoiceMicButton voice={voice} />
        <Button type="submit" size="sm" disabled={!question.trim() || ask.isPending}><Send />{t(($) => $.wikiComments.send)}</Button>
      </div>
    </VoiceDialogFooter>
  </form>;
}
