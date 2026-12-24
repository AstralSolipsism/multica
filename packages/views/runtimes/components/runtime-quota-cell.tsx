"use client";

import type { Agent, AgentRuntime, RuntimeRateLimits } from "@multica/core/types";
import { useT } from "../../i18n";
import { CollectionEmptyValue } from "../../layout/collection-list";
import { partitionAccountPools } from "./account-pool-filter";
import { evaluateRuntimeQuotaSnapshot } from "./runtime-machine-telemetry";
import { useQuotaTimeFormatter } from "./quota-time";
import {
  AccountPoolQuotaList,
  QuotaHoverCard,
} from "./runtime-quota-account-pools";
import {
  quotaGroupLabel,
  quotaInterruptedText,
} from "./runtime-quota-utils";
import { QuotaWindowRow } from "./runtime-quota-window";

export {
  accountPoolAriaLabel,
  QuotaHoverCard,
} from "./runtime-quota-account-pools";
export {
  RuntimeQuotaCard,
} from "./runtime-quota-card";
export {
  displayRemainingPercent,
  formatQuotaWindowLabel,
  MUTED_BAR_CLASS,
  quotaGroupLabel,
  quotaInterruptedText,
  quotaStatusText,
  quotaWindowResetText,
  quotaWindowValueText,
  TONE_BAR_CLASS,
  TONE_TEXT_CLASS,
} from "./runtime-quota-utils";
export { MiniMeterBar } from "./runtime-quota-window";

// The RuntimeList quota column cell: one quota subject per row, with all of
// its windows flowing horizontally. The whole subject opens the shared card.
export function RuntimeQuotaCell({
  runtime,
  now,
  agents = [],
  machineName,
  rateLimits,
}: {
  runtime: AgentRuntime;
  now: number;
  agents?: Agent[];
  machineName?: string;
  rateLimits?: RuntimeRateLimits | null;
}) {
  const { t } = useT("quota");
  const formatTime = useQuotaTimeFormatter();
  const isOmp = runtime.provider === "omp" || runtime.plan_quota?.provider === "omp";
  const evaluation = evaluateRuntimeQuotaSnapshot(runtime, now, rateLimits);
  const state = evaluation?.state;
  // The cell and its hover card show one evaluation; account pools are an
  // OMP gateway's shape, as in the hover card body.
  const accountPools = isOmp ? evaluation?.accountPools ?? null : null;
  const accountPoolPartition = accountPools
    ? partitionAccountPools(accountPools.pools, agents, runtime.id)
    : null;
  const showIdlePools = accountPoolPartition?.filtered === true &&
    accountPoolPartition.serving.length === 0 &&
    accountPoolPartition.idle.length > 0;

  if (!state || (accountPoolPartition && accountPoolPartition.serving.length === 0 && !showIdlePools)) {
    return <CollectionEmptyValue />;
  }
  const trigger = (
    <span
      tabIndex={0}
      aria-label={showIdlePools
        ? t(($) => $.account_pools.idle_pools, { count: accountPoolPartition.idle.length })
        : undefined}
      className="flex w-full flex-col gap-1.5 rounded-sm leading-tight outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {accountPoolPartition ? (
        showIdlePools ? (
          <CollectionEmptyValue />
        ) : (
          <AccountPoolQuotaList
            partition={accountPoolPartition}
            interrupted={state.interrupted}
          />
        )
      ) : (
        state.pools.map((pool) => (
          <span
            key={pool.group ?? "ungrouped"}
            className="flex w-full flex-wrap items-center gap-x-3 gap-y-1"
          >
            {pool.group != null && (
              <span className="text-micro text-muted-foreground">
                {quotaGroupLabel(pool.group, t)}
              </span>
            )}
            {pool.windows.map((window, index) => (
              <QuotaWindowRow
                key={`${window.name}-${index}`}
                window={window}
                interrupted={state.interrupted}
              />
            ))}
          </span>
        ))
      )}
      {state.interrupted && (
        <span className="text-micro tabular-nums text-faint-foreground">
          {quotaInterruptedText(state.observedAt, now, t, formatTime)}
        </span>
      )}
    </span>
  );
  return (
    <QuotaHoverCard
      runtime={runtime}
      evaluation={evaluation}
      machineName={machineName}
      now={now}
      agents={agents}
      trigger={trigger}
    />
  );
}
