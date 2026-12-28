"use client";

import { useState, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { errorCode } from "@multica/core/api";
import { useWikiAgentActions } from "@multica/core/projects/mutations";
import {
  intentChecksOptions, intentReportOptions, projectWikiTreeOptions, type ImpactRequest, type IntentDiscussion, type IntentScope,
  type IntentTarget, type WikiProposal,
} from "@multica/core/projects/queries";
import { c4ComponentOptions } from "@multica/core/projects/c4-queries";
import { Button } from "@multica/ui/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@multica/ui/components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@multica/ui/components/ui/tabs";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { ChevronRight } from "@multica/ui/icons";
import { useT } from "../../../i18n";
import { Comparison, Source } from "./engineering-intent-comparison";
import { Evidence } from "./engineering-intent-evidence";

type Lead = { id: string; discussion: IntentDiscussion };
type Props = {
  scope: IntentScope; request: ImpactRequest; bound: boolean; leads: Lead[]; proposals: WikiProposal[];
  discuss: () => void; refresh: () => void; preview: (request: ImpactRequest) => ReactNode;
};
const tabs = ["risk", "compare", "checks", "reuse", "handoff"] as const;
const choices = ["end", "tests_only", "discuss", "propose"] as const;
const columns = "grid gap-2 @[681px]:grid-cols-2";
const card = "min-w-0 space-y-2 rounded-lg border bg-background p-3";
const hint = "text-caption text-muted-foreground";

function Decision({ discussion: d, discuss, scope, target, check }: {
  discussion: IntentDiscussion; discuss: () => void; scope: IntentScope; target?: IntentTarget; check?: string;
}) {
  const { t } = useT("engineering");
  const [preference, prefer] = useState<string | null>();
  const report = useQuery({ ...intentReportOptions(scope, check ?? ""), enabled: !!check && !!target });
  const data = report.isSuccess ? report.data : undefined;
  const origin = data?.contract.origin;
  const measured = target && data && origin && origin.page_slug === target.page_slug && origin.section === target.section &&
    origin.revision_number === target.to_revision && !data.validity.length && data.results
      .flatMap(result => result.findings).filter(f => f.source === "observed" && f.lane === "implementation" &&
        (f.status === "in_scope_pass" || f.status === "mismatch"));
  return <>
    <ol className="grid gap-2 @[681px]:grid-cols-3">
      {d.context.map((line, i) => <li key={i} className="flex gap-2 rounded-md border bg-muted/40 p-3 text-label">
        <span className="font-mono text-muted-foreground">{i + 1}</span>{line}
      </li>)}
    </ol>
    <h3 className="text-title font-semibold">{d.question}</h3>
    <div className={columns}>{d.options.map((option, i) =>
      <div className={card + " flex flex-col has-aria-pressed:border-info"} key={option.id}>
        <div className="flex flex-wrap items-center gap-2">
          <strong>{String.fromCharCode(65 + i)} · {option.label}</strong>
          {scope.turn && <Source kind={measured && measured.some(f => f.policy === option.id) ? "observed" : "derived"} />}
        </div>
        <p><span className="text-success">{"✓"}</span> {option.benefit}</p>
        <p className="flex-1"><span className="text-warning">{"△"}</span> {option.cost}</p>
        <Button variant={preference === option.id ? "default" : "outline"} size="sm"
          className="h-auto min-h-8 whitespace-normal" aria-pressed={preference === option.id}
          onClick={() => prefer(option.id)}>{t($ => $.intent.prefer)} · {option.label}</Button>
      </div>)}</div>
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" onClick={discuss}>{t($ => $.intent.continue)}</Button>
      <Button variant={preference === null ? "secondary" : "outline"} size="sm" aria-pressed={preference === null}
        onClick={() => prefer(null)}>{t($ => $.intent.defer)}</Button>
      <p className="rounded-md bg-warning/10 px-2 py-1 text-caption">{t($ => $.intent.private)}</p>
    </div>
  </>;
}

function useRiskCard(scope: IntentScope) {
  const { ask } = useWikiAgentActions(scope.wsId, scope.projectId);
  const [choice, choose] = useState<typeof choices[number]>();
  const [body, edit] = useState("");
  const [reason, explain] = useState("");
  return { choice, choose, body, edit, reason, explain, ask };
}

function Investigation({ discussion: d, theory, target, scope, state, available }: {
  state: ReturnType<typeof useRiskCard>; available: boolean;
  discussion: IntentDiscussion; theory: boolean; target?: IntentTarget; scope: IntentScope;
}) {
  const { t } = useT("engineering");
  const { choice, choose, body, edit, reason, explain, ask } = state;
  const length = Array.from(reason).length;
  return <div className="space-y-3">
    <p className={hint}>{t($ => $.wikiAgent.sources)} · {d.sources.join(" · ")}</p>
    <p>{d.test_gap}</p>
    <Comparison discussion={d} theory={theory} />
    {d.open_points.map((point, i) => <p key={i}>{point}</p>)}
    <div className={columns}>{choices.map(value =>
      <button type="button" key={value} aria-pressed={choice === value} disabled={ask.isPending}
        className={card + " text-left hover:border-foreground/40 aria-pressed:border-info aria-pressed:bg-info/10"}
        onClick={() => choose(value)}>
        <strong>{t($ => $.intent[value])}</strong>
        <p className={hint}>{t($ => $.intent.outcome[value])}</p>
      </button>)}</div>
    {choice === "tests_only" && <ul className="list-inside list-disc">{d.scenarios.map(row => <li key={row.id}>{row.label}</li>)}</ul>}
    {choice === "discuss" && <p>{d.sources.join(" · ")} · {d.open_points.join(" · ")}</p>}
    {choice === "end" && <p role="status">{t($ => $.intent.outcome.end)}</p>}
    {choice === "propose" && <fieldset className={card} disabled={ask.isPending}>
      <legend className="font-medium">{t($ => $.intent.propose)}</legend>
      {target && <p>{target.page_slug}#{target.section} · {t($ => $.wiki.versionPill, { number: target.to_revision })}</p>}
      <label className="block space-y-1">{t($ => $.intent.body)}
        <Textarea value={body} rows={6} onChange={e => edit(e.target.value)} />
      </label>
      <label className="block space-y-1">{t($ => $.intent.reason)} · {length}/500
        <Textarea value={reason} aria-invalid={length > 500} onChange={e => explain(e.target.value)} />
      </label>
      <p className={hint}>{t($ => $.intent.share)}</p>
      {theory && <Source kind="theory" />}
      {!target && <p>{t($ => $.intent.anchor)}</p>}
      <Button size="sm" disabled={!target || theory || !available || !body.trim() || !reason.trim() || length > 500}
        onClick={() => target && ask.mutate({ ...target, question: t($ => $.intent.propose),
          intent_proposal: { binding_epoch: scope.epoch, content_markdown: body, reason },
        })}>{t($ => $.intent.submit)}</Button>
      {ask.isError && <p role="alert">{errorCode(ask.error) === "baseline_conflict" ? t($ => $.approval.stale) : t($ => $.wikiAgent.error)}</p>}
    </fieldset>}
  </div>;
}

type WorkspaceProps = Props & { target?: IntentTarget };

function Workspace(props: WorkspaceProps) {
  const [picked, pick] = useState<string>();
  const lead = props.bound ? props.leads.find(l => l.id === picked) ?? props.leads[0] : undefined;
  return <Turn key={lead?.id} {...props} lead={lead} pick={pick} investigating={!!picked} />;
}

function Turn({ scope, target, bound, leads, proposals, discuss, refresh, preview, lead, pick, investigating }:
  WorkspaceProps & { lead?: Lead; pick: (id: string) => void; investigating: boolean }) {
  const { t } = useT("engineering");
  const [open, expand] = useState(investigating);
  const [tab, select] = useState(investigating ? "risk" : "compare");
  const state = useRiskCard(scope);
  const task = state.ask.data?.task_id;
  const d = lead?.discussion;
  const theory = !!d && (!d.check_ids.length || d.scenarios.every(s => s.source === "discussion_only"));
  const linked = target ? proposals.filter(p => p.page_slug === target.page_slug && p.section === target.section) : [];
  const match = task && linked.find(p => p.task_id === task && p.base_revision_number === target?.to_revision);
  function status(value: string) {
    return t($ => $.intent[value === "pending" || value === "approved" || value === "rejected" ? value : "unknown"]);
  }
  const history = <div className="space-y-2">
    {!linked.length && <p className={hint}>{t($ => $.wiki.historyEmpty)}</p>}
    {linked.map(p => <details key={p.id} className={card}>
      <summary className="cursor-pointer">{t($ => $.wiki.versionPill, { number: p.base_revision_number })} · {status(p.status)} · {p.reason}</summary>
      <p className="whitespace-pre-wrap">{p.content_markdown}</p>
    </details>)}
  </div>;
  const evidenceScope = { ...scope, turn: theory ? undefined : lead?.id };
  const checks = useInfiniteQuery({
    ...intentChecksOptions(evidenceScope, { task_id: evidenceScope.turn }),
    enabled: !!evidenceScope.turn,
  });
  const receipts = checks.isSuccess ? checks.data.pages.flatMap(page => page.items).filter(item =>
    d?.check_ids.includes(item.check_id)) : [];
  const pending = receipts.some(item => item.phase === "pending_confirmation");
  const finished = receipts.find(item => item.phase === "finished");
  const back = theory && <div className="mb-3 space-y-2 rounded-md bg-muted p-3">
    <Source kind="theory" /><p>{t($ => $.intent.switch)} · {target?.page_slug}#{target?.section}</p>
    <Button variant="outline" size="xs" onClick={() => select("risk")}>{t($ => $.intent.risk)}</Button>
  </div>;
  const anchor = <p className={hint}>{t($ => $.intent.anchor)}</p>;
  return <section className="@container space-y-3 text-body wrap-anywhere">
    {bound && scope.epoch > 1 && <p role="status" className={hint}>{t($ => $.intent.changed)}</p>}
    {!bound && <p className={hint}>{t($ => $.intent.enforced)}</p>}
    {d ? <>
      <div className="flex flex-wrap items-center gap-2 text-caption">
        <span className="font-medium">{t($ => $.wikiAgent.name)} · {d.sources[0]}</span>
        {theory && <Source kind="theory" />}
      </div>
      <Decision discussion={d} discuss={discuss} scope={evidenceScope} target={target} check={finished?.check_id} />
      <div className="flex flex-wrap gap-2">{leads.map(l =>
        <Button key={l.id} size="sm" disabled={state.ask.isPending} variant={l.id === lead?.id ? "secondary" : "outline"} aria-pressed={l.id === lead?.id}
          className="min-h-8 h-auto max-w-full whitespace-normal" onClick={() => { pick(l.id); select("risk"); expand(true); }}>
          {t($ => $.intent.investigate)} · {l.discussion.sources[0]}
        </Button>)}</div>
    </> : bound && <p className={hint}>{t($ => $.intent.lead)}</p>}
    {checks.isError && <p className={hint}>{t($ => $.intent.unavailable)}
      <Button variant="ghost" size="xs" onClick={() => void checks.refetch()}>{t($ => $.actions.retry)}</Button></p>}
    {pending && <Button variant="outline" size="sm" onClick={() => { expand(true); select("checks"); }}>
      {t($ => $.intent.pending_confirmation)}
    </Button>}
    {task && <div role="status" className={card}>
      {match ? <>{match.reason} · {status(match.status)} {match.status === "pending" && preview({ page_slug: match.page_slug, proposal_id: match.id })}</> :
        <>{t($ => $.intent.queuedProposal)} <Button size="xs" variant="outline" onClick={refresh}>{t($ => $.actions.retry)}</Button></>}
    </div>}
    <Collapsible open={open} onOpenChange={expand}>
      <CollapsibleTrigger className="group flex w-full items-center justify-between rounded-lg border p-3 font-medium">
        {t($ => $.intent.evidence)}
        <ChevronRight className="size-4 transition-transform duration-200 ease-ui-out group-aria-expanded:rotate-90 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Tabs value={tab} onValueChange={value => select(String(value))} className="mt-3">
          <TabsList className="w-full flex-wrap group-data-horizontal/tabs:h-auto">
            {tabs.map((key, i) => <TabsTrigger key={key} value={key} className="min-h-8 text-caption">{i + 1} · {t($ => $.intent[key])}</TabsTrigger>)}
          </TabsList>
          <TabsContent value="risk">
            {d && !task ? <Investigation discussion={d} theory={theory} target={target}
              scope={scope} state={state} available={checks.isSuccess} /> : bound && !task ? t($ => $.intent.lead) : task ? null : history}
          </TabsContent>
          <TabsContent value="compare">{d ? <Comparison discussion={d} theory={theory} /> : history}</TabsContent>
          {(["checks", "reuse"] as const).map(key => <TabsContent value={key} key={key}>{back}
            {target ? <Evidence scope={evidenceScope} target={target} ids={d?.check_ids ?? []}
              reuse={key === "reuse"} writable={bound} /> : anchor}
          </TabsContent>)}
          <TabsContent value="handoff" className="space-y-3">{back}{history}
            {!target ? anchor : bound && !task && open && tab === "handoff" && preview(target)}
          </TabsContent>
        </Tabs>
      </CollapsibleContent>
    </Collapsible>
  </section>;
}

function ComponentWorkspace(props: Props) {
  const { scope: { wsId, projectId }, request } = props;
  const { t } = useT("engineering");
  const [clause, choose] = useState("");
  const tree = useQuery(projectWikiTreeOptions(wsId, projectId, true));
  const components = useQuery(c4ComponentOptions(wsId, projectId, request.page_slug, request.to_revision!,
    request.to_revision!, request.component_fqn!, "component"));
  const links = components.data?.items.find(item => item.fqn === request.component_fqn)?.clauses
    .filter(c => !c.retired && c.section_anchor && c.page_slug && c.clause_id) ?? [];
  const link = links.find(c => c.clause_id === clause);
  const revision = tree.data?.pages.find(page => page.slug === link?.page_slug)?.currentRevisionNumber;
  const target = revision && link && !tree.isError && !components.isError
    ? { page_slug: link.page_slug!, section: link.section_anchor!, to_revision: revision } : undefined;
  return <>
    <div className="flex flex-wrap gap-1">{links.map(c => <Button key={c.clause_id} size="xs" variant="outline"
      aria-pressed={c === link} onClick={() => choose(c.clause_id!)}>{c.page_slug}#{c.section_anchor}</Button>)}</div>
    {!target && <p className={hint}>{t($ => $.intent.anchor)}</p>}
    <Workspace key={JSON.stringify(target)} {...props} target={target} />
  </>;
}

export function EngineeringIntent(props: Props) {
  const { request: r, scope } = props;
  const key = JSON.stringify([scope, r]);
  if (r.component_fqn && r.to_revision) return <ComponentWorkspace key={key} {...props} />;
  const target = r.section && r.to_revision ? { page_slug: r.page_slug, section: r.section, to_revision: r.to_revision } : undefined;
  return <Workspace key={key} {...props} target={target} />;
}
