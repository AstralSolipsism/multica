import { useState } from "react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import { useConfirmIntent } from "@multica/core/projects/mutations";
import {
  intentChecksOptions, intentModelOptions, intentReportOptions,
  type IntentScope, type IntentTarget, type IntentReceipt, type IntentReport,
} from "@multica/core/projects/queries";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { useT } from "../../../i18n";
import { Source } from "./engineering-intent-comparison";

function display(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function Unavailable({ error, retry }: { error: Error; retry: () => void }) {
  const { t } = useT("engineering");
  return <div role="alert" className="flex flex-wrap items-center gap-2 text-caption">
    {error instanceof ApiError && error.status === 403 ? t($ => $.wiki.pageUnavailable) :
      error instanceof ApiError && error.status === 409 ? t($ => $.approval.stale) : t($ => $.intent.unavailable)}
    <Button size="xs" variant="outline" onClick={retry}>{t($ => $.actions.retry)}</Button>
  </div>;
}

function Receipt({ scope, item, canConfirm }: { scope: IntentScope; item: IntentReceipt; canConfirm: boolean }) {
  const { t } = useT("engineering");
  const confirm = useConfirmIntent(scope, item.check_id);
  const pending = item.phase === "pending_confirmation";
  return <div className="space-y-2 rounded-lg border p-3 text-caption">
    <p className="font-medium">{t($ => $.intent[item.scene])} · {t($ => $.intent[item.phase])} · {item.check_id}</p>
    <p>{item.reason} {item.recovery_action}</p>
    {pending && <>
      <p>{t($ => $.intent.once)}</p>
      {item.budget && <p className="font-mono">{display(item.budget.scope)} · {display(item.budget.requested)} · {item.budget.exceeded.join(", ")}</p>}
      {item.can_confirm && canConfirm && <div className="flex gap-2">
        {(["approve", "deny"] as const).map(action =>
          <Button key={action} variant="outline" size="sm" disabled={confirm.isPending || confirm.isSuccess}
            onClick={() => confirm.mutate({ action, input_sha256: item.input_sha256 })}>{t($ => $.intent[action])}</Button>)}
      </div>}
      {confirm.error && <Unavailable error={confirm.error} retry={() => confirm.reset()} />}
    </>}
  </div>;
}

function Findings({ report }: { report: IntentReport }) {
  const { t } = useT("engineering");
  return <>{report.results.map(result => <section key={result.id} className="space-y-2">
    <div className="text-caption text-muted-foreground">#{result.attempt} · {result.id}</div>
    {result.findings.map((f, i) => <article key={i} className="space-y-1 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2">
        {(f.source !== "observed" || f.status !== "unverified" || (Array.isArray(result.observations) && result.observations.length > 0)) &&
          <Source kind={f.source} />}
        <strong>{t($ => $.intent[f.status])}</strong>
        {[t($ => $.intent[f.lane]), f.policy, f.trace_id].filter(Boolean).join(" · ")}
      </div>
      {f.first_diff && <p className="font-mono">#{f.first_diff.step} · {f.first_diff.event} ·
        {" "}{t($ => $.intent.expected)} {display(f.first_diff.expected)} · {t($ => $.intent.actual)} {display(f.first_diff.actual)}</p>}
      <p>{f.reason} {f.recovery_action}</p>
      <p className="text-caption text-muted-foreground">{display(f.scope)} {f.omissions?.length ?
        t($ => $.intent.omitted) + " · " + f.omissions.join(", ") : null}</p>
    </article>)}
    <details><summary className="cursor-pointer text-caption">{t($ => $.intent.readings)}</summary>
      <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 text-micro">{JSON.stringify({
        observations: result.observations, evaluations: result.evaluations, tools: result.tools,
      }, null, 2)}</pre>
    </details>
  </section>)}</>;
}

function Report({ scope, id, target, reuse, bound }: {
  scope: IntentScope; id: string; target: IntentTarget; reuse: boolean; bound: boolean;
}) {
  const { t } = useT("engineering");
  const q = useQuery(intentReportOptions(scope, id));
  if (q.isError) return <Unavailable error={q.error} retry={q.refetch} />;
  if (!q.data) return <Skeleton aria-busy="true" className="h-16" />;
  const { receipt, validity, contract, patch, results, recovery_action } = q.data;
  if (contract.origin.page_slug !== target.page_slug || contract.origin.section !== target.section)
    return <p>{t($ => $.intent.unavailable)}</p>;
  return <>
    <Receipt scope={scope} item={receipt} canConfirm={!validity.length &&
      (receipt.scene === "delivery" || (bound && receipt.scene === "investigation"))} />
    <div className="text-caption">
      {contract.origin.page_slug}#{contract.origin.section} · {[
        t($ => $.wiki.versionPill, { number: contract.origin.revision_number }), contract.schema, contract.policy,
      ].filter(Boolean).join(" · ")}
      {patch && <p className="font-mono">{[patch.base_sha, patch.head_sha || patch.commit_sha].filter(Boolean).join(" → ")}</p>}
    </div>
    {validity.length > 0 && <p className="text-warning">{t($ => $.intent.history)} · {validity.join(", ")}</p>}
    {recovery_action && <p>{recovery_action}</p>}
    {reuse ? <div className="space-y-2">
      <p>{t($ => $.intent.recheck)}</p>
      <p>{t($ => $.intent.replay)}</p>
      <p className="font-mono text-micro">{contract.contract_snapshot_sha256}</p>
      {results.map(r => <p key={r.id}>{r.id} {r.reused_result_id && "← " + r.reused_result_id}</p>)}
    </div> : <Findings report={q.data} />}
  </>;
}

function actionable(item: IntentReceipt) {
  return item.phase === "pending_confirmation" && item.can_confirm;
}

export function useReceipts(scope: IntentScope, target: IntentTarget | undefined, ids: string[] | undefined,
  investigate: boolean, open: boolean) {
  const queries = target && (open || (investigate && !scope.turn)) ? [intentModelOptions(scope, target)] : [];
  const [model] = useQueries({ queries });
  const clause = model?.isSuccess ? model.data.origin.clause_id : undefined;
  const checks = useInfiniteQuery({
    ...intentChecksOptions(scope, scope.turn ? { task_id: scope.turn } : { clause_id: clause }),
    enabled: !!target && (!!scope.turn || !!clause),
  });
  const items = checks.isSuccess ? checks.data.pages.flatMap(page => page.items).filter(item => {
    if (item.scene === "delivery") return !scope.turn;
    return item.scene === "investigation" && investigate && (actionable(item) || ids?.includes(item.check_id));
  }) : [];
  const pending = items.find(actionable);
  const finished = scope.turn ? items.filter(item => item.phase === "finished").map(item => item.check_id) : [];
  return { model, clause, checks, items, pending, finished, ids, investigate };
}

export function Evidence({ scope, target, evidence, reuse }: {
  scope: IntentScope; target: IntentTarget; evidence: ReturnType<typeof useReceipts>; reuse: boolean;
}) {
  const { t } = useT("engineering");
  const [delivery, showDelivery] = useState(false);
  const [selected, select] = useState("");
  const { model, clause, ids } = evidence;
  const deliveries = useInfiniteQuery({
    ...intentChecksOptions(scope, { clause_id: clause }), enabled: delivery && !!clause,
  });
  const list = delivery ? deliveries : evidence.checks;
  const items = !delivery ? evidence.items : deliveries.isSuccess
    ? deliveries.data.pages.flatMap(page => page.items).filter(item => item.scene === "delivery") : [];
  const active = items.find(r => r.check_id === selected) ?? items.find(actionable) ?? items[0];
  return <div className="space-y-3">
    {scope.turn && <div className="flex gap-2">
      {(["investigation", "delivery"] as const).map(scene => <Button key={scene} size="xs" variant="outline"
        aria-pressed={delivery === (scene === "delivery")} onClick={() => showDelivery(scene === "delivery")}>
        {t($ => $.intent[scene])}
      </Button>)}
    </div>}
    {model?.isError ? <Unavailable error={model.error} retry={model.refetch} /> : model?.data &&
      <details className="text-caption"><summary className="cursor-pointer">{[
        t($ => $.wiki.clauseVersions), model.data.schema, model.data.policy,
      ].filter(Boolean).join(" · ")}</summary>
        <pre className="overflow-auto">{JSON.stringify(model.data, null, 2)}</pre></details>}
    {list.isError ? <Unavailable error={list.error} retry={list.refetch} /> :
      list.isLoading || model?.isLoading ? <Skeleton aria-busy="true" className="h-8" /> :
        !active && <p className="text-muted-foreground">{t($ => $.intent.empty)}</p>}
    <div className="flex flex-wrap gap-2">
      {items.length > 1 && items.map(r => <Button key={r.check_id} size="xs" variant="outline"
        aria-pressed={r === active} onClick={() => select(r.check_id)}>{t($ => $.intent[r.phase])} · {r.check_id.slice(0, 8)}</Button>)}
      {list.hasNextPage && <Button size="xs" variant="ghost" onClick={() => void list.fetchNextPage()}>{t($ => $.actions.expand)}</Button>}
    </div>
    {/* An uncited confirmation grants access to the redacted receipt only. */}
    {active && (active.scene === "investigation" && !ids?.includes(active.check_id)
      ? <Receipt key={active.check_id} scope={scope} item={active} canConfirm />
      : <Report key={active.check_id} scope={scope} id={active.check_id} target={target} reuse={reuse} bound={evidence.investigate} />)}
  </div>;
}
