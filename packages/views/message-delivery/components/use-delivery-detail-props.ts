"use client";

import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { errorCode } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { memberListOptions } from "@multica/core/workspace/queries";
import type {
  MessageDeliveryReceipt,
  MessageDeliveryTargetSnapshot,
} from "@multica/core/types";
import { useLocale, useT } from "../../i18n";
import { deliveryStatusVisual } from "../status-visual";
import { formatDeliveryDate } from "../format";
import {
  messageDeliveryErrorCodeKey,
  messageDeliveryErrorKey,
  messageDeliverySourceKindKey,
  messageDeliveryStatusKey,
} from "../copy";
import { messageDeliveryTargetLabel } from "./delivery-detail-dialog";

/** Fields both delivery shapes share, plus the frozen detail projections. */
export interface DeliveryDetailRow {
  id: string;
  status: string;
  source_kind: string;
  target_key: string;
  created_at: string;
  first_attempt_at: string | null;
  delivered_at: string | null;
  next_attempt_at: string | null;
  attempts: number;
  route_revision: number;
  error_code: string | null;
  last_error: string | null;
  updated_at: string;
  run_id?: string | null;
}

export interface DeliveryDetailData {
  delivery: DeliveryDetailRow;
  content_snapshot: {
    summary?: string;
    change?: string;
    text?: string | null;
    body?: string | null;
  } | null;
  target_snapshot: MessageDeliveryTargetSnapshot | null;
  source_ref: { issue_id?: string | null; issue_identifier?: string | null } | null;
  receipts: MessageDeliveryReceipt[];
}

/**
 * The props both delivery-detail wrappers (automation and source route)
 * share. The wrapper keeps only its retry action, its content title and the
 * one extra source field; everything else is derived here once.
 */
export function useDeliveryDetailProps<
  TDetail extends DeliveryDetailData,
  TRow extends DeliveryDetailRow,
>({
  open,
  row,
  queryOptions,
  queryKey,
  className,
}: {
  open: boolean;
  row: TRow;
  // The concrete query-options builders carry their own queryKey tuple type;
  // re-typing them here would only fight that inference.
  queryOptions: any;
  /** Cache key of the detail read; a newer row invalidates it. */
  queryKey: readonly unknown[];
  className: string;
}) {
  const { t } = useT("message-delivery");
  const locale = useLocale();
  const wsId = useWorkspaceId();
  const wsPaths = useWorkspacePaths();
  const qc = useQueryClient();

  const { data: detail, isLoading, isFetching, isError, error } = useQuery(
    queryOptions,
  ) as {
    data?: TDetail;
    isLoading: boolean;
    isFetching: boolean;
    isError: boolean;
    error: unknown;
  };
  const detailError = isError ? error : null;

  // A newer list row means the cached detail may have stale retry state.
  // Depend on the (structurally stable) detail and the row timestamp — never on
  // the caller's freshly allocated queryKey array, or every render would
  // re-invalidate and the detail could refetch unboundedly.
  useEffect(() => {
    if (detail && row.updated_at && detail.delivery.updated_at !== row.updated_at) {
      qc.invalidateQueries({ queryKey });
    }
    // queryKey is current in the render that changed detail/row.updated_at.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qc, row.updated_at, detail]);

  const { data: members = [] } = useQuery(memberListOptions(wsId));
  const full = (detail?.delivery ?? row) as TRow;
  const visual = deliveryStatusVisual(full.status);
  const content = detail?.content_snapshot ?? null;
  const target = detail?.target_snapshot ?? null;
  const sourceRef = detail?.source_ref ?? null;
  const receipts = detail?.receipts ?? [];

  return {
    wsId,
    locale,
    detail,
    isLoading,
    isFetching,
    detailError,
    members,
    full,
    visual,
    content,
    target,
    sourceRef,
    receipts,
    shared: {
      open,
      className,
      variant: "message" as const,
      title: t(($) => $.deliveries.detail.title),
      status: {
        icon: visual.icon,
        color: visual.color,
        spin: visual.spin,
        label: t(($) => $.deliveries.status[messageDeliveryStatusKey(full.status)]),
        labelClassName: "text-foreground",
      },
      badge: t(($) => $.deliveries.source_kind[messageDeliverySourceKindKey(full.source_kind)]),
      issueLink: sourceRef?.issue_identifier
        ? {
            href: wsPaths.issueDetail(
              issueRouteRef({
                id: sourceRef.issue_id ?? "",
                identifier: sourceRef.issue_identifier,
              }),
            ),
            label: `${t(($) => $.deliveries.detail.view_issue)} ${sourceRef.issue_identifier}`,
          }
        : undefined,
      description: full.status === "sent" ? t(($) => $.deliveries.description) : undefined,
      loadError: detailError
        ? t(($) => $.error[messageDeliveryErrorKey(errorCode(detailError))])
        : undefined,
      meta: [
        {
          label: t(($) => $.deliveries.detail.target),
          value: messageDeliveryTargetLabel(target, full.target_key, members),
          mono: target?.target_type !== "member",
        },
        { label: t(($) => $.deliveries.detail.created_at), value: formatDeliveryDate(full.created_at, locale) },
        { label: t(($) => $.deliveries.detail.first_attempt_at), value: formatDeliveryDate(full.first_attempt_at, locale) },
        { label: t(($) => $.deliveries.detail.delivered_at), value: formatDeliveryDate(full.delivered_at, locale) },
        { label: t(($) => $.deliveries.detail.next_attempt_at), value: formatDeliveryDate(full.next_attempt_at, locale) },
        { label: t(($) => $.deliveries.detail.attempts), value: String(full.attempts) },
        { label: t(($) => $.deliveries.detail.route_revision), value: `v${full.route_revision}` },
      ],
      error: full.error_code
        ? {
            label: t(($) => $.error_code[messageDeliveryErrorCodeKey(full.error_code)]),
            message: full.last_error ?? undefined,
          }
        : undefined,
      receipts,
      receiptsLoading: isLoading && !detail,
    },
  };
}
