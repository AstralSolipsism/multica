"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  isInspirationIngestSubmission,
  isInspirationMountSubmission,
  type InspirationSubmission,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { CircleCheck, Inbox, Play, Trash2, Undo2 } from "@multica/ui/icons";
import { useT } from "../i18n";
import { useInspirationPlayer } from "./player";
import { useInspirationDismiss } from "./use-inspiration-dismiss";
import { inspirationErrorMessage } from "./errors";

type SubmissionFilter = "all" | InspirationSubmission["state"];


export function InspirationSubmissions({ workspaceId, onOpenConcept }: { workspaceId: string; onOpenConcept: (conceptId: string) => void }) {
  const { t } = useT("inspiration");
  const { openItem } = useInspirationPlayer();
  const { busy, dismiss, latestOperationId, undo } = useInspirationDismiss(workspaceId);
  const [filter, setFilter] = useState<SubmissionFilter>("all");
  const filters: { value: SubmissionFilter; label: string }[] = [
    { value: "all", label: t(($) => $.submissions.filter_all) },
    { value: "pending", label: t(($) => $.common.pending) },
    { value: "ok", label: t(($) => $.submissions.filter_ok) },
    { value: "rejected", label: t(($) => $.submissions.filter_rejected) },
  ];

  const submissionsQuery = useQuery({
    queryKey: inspirationKeys.submissions(workspaceId),
    queryFn: () => api.getMyInspirationSubmissions(workspaceId),
    enabled: Boolean(workspaceId),
  });

  const statusQuery = useQuery({
    queryKey: inspirationKeys.status(workspaceId),
    queryFn: () => api.getInspirationStatus(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const visibleConceptIds = new Set(statusQuery.data?.concepts.map((concept) => concept.concept_id));

  const items = submissionsQuery.data?.items ?? [];
  const visibleItems = filter === "all" ? items : items.filter((item) => item.state === filter);
  const closedCount = items.filter((item) => item.state !== "pending").length;
  const actionError = dismiss.error ?? undo.error;

  return (
    <section className="mx-auto w-full max-w-6xl" aria-labelledby="inspiration-submissions-title">
      <header className="mb-5 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 id="inspiration-submissions-title" className="font-heading text-title-lg font-semibold tracking-tight">
            {t(($) => $.submissions.title)}
          </h1>
          <p className="mt-1 text-body text-muted-foreground">{t(($) => $.submissions.description)}</p>
        </div>
        {latestOperationId && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => undo.mutate(latestOperationId)}>
            <Undo2 aria-hidden />
            {undo.isPending ? t(($) => $.submissions.undoing) : t(($) => $.submissions.undo_latest)}
          </Button>
        )}
        {closedCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => dismiss.mutate({ all_closed: true })}
          >
            <Trash2 aria-hidden />
            {t(($) => $.submissions.dismiss_all, { count: closedCount })}
          </Button>
        )}
      </header>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label={t(($) => $.submissions.status_label)}>
        {filters.map((entry) => {
          const count = entry.value === "all"
            ? items.length
            : entry.value === "pending"
              ? submissionsQuery.data?.my_pending_count ?? 0
              : items.filter((item) => item.state === entry.value).length;
          return (
            <Button
              key={entry.value}
              type="button"
              size="sm"
              variant={filter === entry.value ? "brandSubtle" : "outline"}
              aria-pressed={filter === entry.value}
              onClick={() => setFilter(entry.value)}
            >
              {entry.label}
              <span className="text-caption tabular-nums">{count}</span>
            </Button>
          );
        })}
      </div>

      {actionError && (
        <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-body text-destructive">
          {inspirationErrorMessage(actionError, undo.error ? t(($) => $.submissions.undo_failed) : t(($) => $.submissions.action_failed), t(($) => $.common.admin_required))}
        </div>
      )}

      {submissionsQuery.isPending ? (
        <div className="grid gap-3" aria-label={t(($) => $.submissions.loading)} aria-busy="true">
          {[0, 1, 2].map((key) => <Skeleton key={key} className="h-36 w-full rounded-xl" />)}
        </div>
      ) : submissionsQuery.isError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-4">
          <div>
            <p className="font-medium text-destructive">{t(($) => $.submissions.load_failed_title)}</p>
            <p className="mt-1 text-body text-destructive">{inspirationErrorMessage(submissionsQuery.error, t(($) => $.submissions.try_again), t(($) => $.common.admin_required))}</p>
          </div>
          <Button type="button" variant="outline" onClick={() => submissionsQuery.refetch()}>{t(($) => $.common.retry)}</Button>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="grid justify-items-center gap-3 rounded-xl border border-dashed border-border px-5 py-16 text-center">
          {items.length > 0 ? <CircleCheck aria-hidden className="size-9 text-muted-foreground" /> : <Inbox aria-hidden className="size-9 text-muted-foreground" />}
          <h2 className="font-heading text-title-sm font-medium">
            {items.length > 0 ? t(($) => $.submissions.empty_filter_title) : t(($) => $.submissions.empty_title)}
          </h2>
          <p className="max-w-md text-body text-muted-foreground">
            {items.length > 0 ? t(($) => $.submissions.empty_filter_description) : t(($) => $.submissions.empty_description)}
          </p>
          {items.length > 0 && filter !== "all" && (
            <Button type="button" variant="outline" onClick={() => setFilter("all")}>{t(($) => $.submissions.view_all)}</Button>
          )}
        </div>
      ) : (
        <div className="grid gap-3">
          {visibleItems.map((record) => {
            const ingestRecord = isInspirationIngestSubmission(record);
            const title = ingestRecord ? record.item.title : record.title;
            const closed = record.state !== "pending";
            return (
              <article key={record.record_key} className="rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={record.state === "rejected" ? "destructive" : record.state === "ok" ? "secondary" : "outline"}
                        className={record.state === "ok" ? "bg-success/10 text-success" : record.state === "pending" ? "bg-warning/10 text-warning" : undefined}
                      >
                        {record.state === "pending"
                          ? t(($) => $.common.pending)
                          : record.state === "rejected"
                            ? t(($) => $.submissions.filter_rejected)
                            : ingestRecord
                              ? t(($) => $.submissions.published)
                              : t(($) => $.submissions.approved)}
                      </Badge>
                      <Badge variant="outline">
                        {ingestRecord
                          ? t(($) => $.common.ingest)
                          : isInspirationMountSubmission(record)
                            ? t(($) => $.submissions.request_mount, { concept: record.concept_title })
                            : t(($) => $.submissions.request_concept, { concept: record.title })}
                      </Badge>
                      {ingestRecord && <span className="text-caption text-muted-foreground">{record.item.platform}</span>}
                    </div>
                    <h2 className="mt-2 text-title-sm font-semibold">{title}</h2>
                    {!ingestRecord && (isInspirationMountSubmission(record) || record.state === "ok") && (
                      visibleConceptIds.has(record.concept_id) ? (
                        <button type="button" className="mt-1 rounded-sm text-left text-body text-muted-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onOpenConcept(record.concept_id)}>
                          {isInspirationMountSubmission(record) ? record.concept_title : record.title}
                        </button>
                      ) : isInspirationMountSubmission(record) ? (
                        <p className="mt-1 text-body text-muted-foreground">{record.concept_title}</p>
                      ) : null
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2">
                    {ingestRecord && (
                      <Button type="button" size="sm" variant="outline" onClick={() => openItem(record.item, {
                        list: visibleItems.filter(isInspirationIngestSubmission).map((entry) => entry.item),
                      })}>
                        <Play aria-hidden /> {t(($) => $.submissions.view_content)}
                      </Button>
                    )}
                    {closed && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => dismiss.mutate({ record_keys: [record.record_key] })}
                      >
                        <Trash2 aria-hidden /> {t(($) => $.submissions.dismiss)}
                      </Button>
                    )}
                  </div>
                </div>

                {ingestRecord ? (
                  <p className="mt-2 text-body text-muted-foreground">{record.item.highlight}</p>
                ) : isInspirationMountSubmission(record) ? (
                  <div className="mt-3 rounded-lg bg-muted px-3 py-2 text-body">
                    <p>{record.note || t(($) => $.submissions.no_mount_note)}</p>
                    <p className="mt-1 text-caption text-muted-foreground">
                      {record.highlight_paragraph !== null && record.highlight_paragraph !== undefined
                        ? t(($) => $.wiki.paragraph, { number: record.highlight_paragraph + 1 })
                        : t(($) => $.review.requested_segment, {
                            start: record.start_seconds ?? 0,
                            end: record.end_seconds ?? 0,
                            media: record.preferred_media === "audio" ? t(($) => $.player.audio_clip) : t(($) => $.common.video_clip),
                          })}
                    </p>
                    <p className="mt-1 text-caption text-muted-foreground">
                      {record.added_by_name} · {record.added_by_type} · {record.item_key}
                    </p>
                  </div>
                ) : null}

                {record.state === "pending" && (
                  <p className="mt-3 text-body text-muted-foreground">
                    {ingestRecord
                      ? t(($) => $.submissions.pending_ingest)
                      : isInspirationMountSubmission(record)
                        ? t(($) => $.submissions.pending_mount)
                        : t(($) => $.submissions.pending_concept)}
                  </p>
                )}
                {record.state === "ok" && ingestRecord && record.item.category && (
                  <p className="mt-3 text-body text-success">{t(($) => $.submissions.published_to, { category: record.item.category })}</p>
                )}
                {record.state === "rejected" && (
                  <div className="mt-3 rounded-lg bg-destructive/10 px-3 py-2">
                    <p className="text-caption font-medium text-destructive">{t(($) => $.submissions.rejection_reason)}</p>
                    <p className="mt-1 text-body text-foreground">{record.reject_reason || t(($) => $.submissions.no_rejection_reason)}</p>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
