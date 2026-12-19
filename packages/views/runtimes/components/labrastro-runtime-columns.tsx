"use client";

import { useMemo } from "react";
import type { Agent } from "@multica/core/types";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import {
  CollectionEmptyValue,
  type CollectionColumn,
} from "../../layout/collection-list";
import { useT } from "../../i18n";
import { HostMetricsBars } from "./host-metrics-bars";
import { MachineQuotaChips } from "./machine-quota-chips";
import type { RuntimeRateLimitsById } from "./runtime-machine-telemetry";
import type { RuntimeRow } from "./runtimes-page";

export function useRuntimeTelemetryColumns(
  now: number,
  agents: Agent[],
  rateLimits?: RuntimeRateLimitsById,
) {
  const { t } = useT("fork-ui");
  return useMemo<CollectionColumn<RuntimeRow>[]>(
    () => [
      {
        key: "quota",
        header: t(($) => $.runtimes.machine.metrics.quota),
        width: 240,
        flex: 1.4,
        loadingCell: <Skeleton className="h-5 w-24 rounded-sm" />,
        cell: (row) =>
          row.kind === "machine" ? (
            <MachineQuotaChips
              machine={row.machine}
              now={now}
              agents={agents}
              rateLimits={rateLimits}
            />
          ) : row.kind === "qoder" ? (
            <CollectionEmptyValue />
          ) : null,
      },
      {
        key: "host",
        header: t(($) => $.runtimes.machine.metrics.host),
        width: 160,
        cell: (row) => {
          if (row.kind === "machine") {
            const statsLive =
              row.machine.health === "online" ||
              row.machine.health === "recently_lost";
            return (
              <HostMetricsBars
                cpuPercent={statsLive ? row.machine.cpuPercent : null}
                memoryPercent={statsLive ? row.machine.memoryPercent : null}
                stale={row.machine.systemStatsStale}
              />
            );
          }
          return row.kind === "qoder" ? <CollectionEmptyValue /> : null;
        },
      },
    ],
    [t, now, agents, rateLimits],
  );
}
