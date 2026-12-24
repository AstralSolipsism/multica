"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  isInspirationIngestSubmission,
  isInspirationMountSubmission,
  type InspirationSubmission,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@multica/ui/components/ui/popover";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { AlertCircle, Link2, ListChecks, Trash2 } from "@multica/ui/icons";
import { toast } from "sonner";
import { useT } from "../i18n";
import { useInspirationDismiss } from "./use-inspiration-dismiss";
import { parseKbItemKey } from "./chat-protocol";
import { useInspirationPlayer } from "./player";
import { inspirationErrorMessage } from "./errors";

const ACTIVE_JOBS: Record<string, true> = {
  queued: true,
  running: true,
  waiting_gpu: true,
  retry_wait: true,
};

const TERMINAL_JOBS: Record<string, true> = {
  succeeded: true,
  failed: true,
  cancelled: true,
};

function submissionTitle(record: InspirationSubmission): string {
  return isInspirationIngestSubmission(record) ? record.item.title : record.title;
}


export function InspirationIngestControl({
  workspaceId,
  isAdmin,
}: {
  workspaceId: string;
  isAdmin: boolean;
}) {
  const { t, i18n } = useT("inspiration");
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [open, setOpen] = useState(false);
  const jobLabels: Record<string, string> = {
    queued: t(($) => $.ingest.job_queued),
    running: t(($) => $.ingest.job_running),
    waiting_gpu: t(($) => $.ingest.job_waiting_gpu),
    retry_wait: t(($) => $.ingest.job_retry_wait),
    paused: t(($) => $.ingest.job_paused),
    succeeded: t(($) => $.ingest.job_succeeded),
    failed: t(($) => $.ingest.job_failed),
    cancelled: t(($) => $.ingest.job_cancelled),
  };
  const submissionLabels = {
    pending: t(($) => $.common.pending),
    ok: t(($) => $.ingest.submission_ok),
    rejected: t(($) => $.ingest.submission_rejected),
  };
  const scope = isAdmin ? "all" : "mine";
  const { dismiss } = useInspirationDismiss(workspaceId);
  const { openItem } = useInspirationPlayer();

  const jobsQuery = useQuery({
    queryKey: [...inspirationKeys.jobs(workspaceId), scope],
    queryFn: () => api.listInspirationIngestJobs(workspaceId, scope),
    enabled: Boolean(workspaceId),
    refetchInterval: (query) =>
      query.state.data?.jobs.some((job) => ACTIVE_JOBS[job.status]) ? 2_000 : false,
  });
  const statusQuery = useQuery({
    queryKey: inspirationKeys.status(workspaceId),
    queryFn: () => api.getInspirationStatus(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const submissionsQuery = useQuery({
    queryKey: inspirationKeys.submissions(workspaceId),
    queryFn: () => api.getMyInspirationSubmissions(workspaceId),
    enabled: open && Boolean(workspaceId),
  });

  const openExisting = async (itemKey: string) => {
    const parsed = parseKbItemKey(itemKey);
    if (!parsed) {
      toast.error(t(($) => $.ingest.open_existing_failed));
      return;
    }
    try {
      const item = await queryClient.fetchQuery({
        queryKey: inspirationKeys.item(workspaceId, parsed.platform, parsed.id),
        queryFn: () => api.getInspirationItem(workspaceId, parsed.platform, parsed.id),
      });
      openItem(item);
    } catch (error) {
      toast.error(inspirationErrorMessage(error, t(($) => $.ingest.open_existing_failed), t(($) => $.common.admin_required)));
    }
  };

  const ingest = useMutation({
    mutationFn: (value: string) => api.ingestInspiration(workspaceId, value),
    onSuccess: async (result) => {
      if (!result.submissions.some((submission) =>
        submission.status === "failed" || (submission.status === "paused" && !submission.job_id))) {
        setInput("");
      }
      setOpen(true);
      let accepted = 0;
      for (const submission of result.submissions) {
        if (submission.status === "failed") {
          toast.error(submission.code === "unsupported_content_type"
            ? t(($) => $.ingest.failed_unsupported_content_type)
            : submission.code === "source_access_gate"
              ? t(($) => $.ingest.failed_source_access_gate)
              : t(($) => $.ingest.submission_failed));
        } else if (submission.status === "paused") {
          toast.warning(t(($) => submission.job_id ? $.ingest.submission_job_paused : $.ingest.submission_paused));
        } else if (submission.status === "duplicate") {
          const itemKey = submission.item_key;
          toast.warning(
            t(($) => $.ingest.submission_duplicate),
            itemKey ? {
              action: {
                label: t(($) => $.ingest.open_existing),
                onClick: () => openExisting(itemKey),
              },
            } : undefined,
          );
        } else {
          accepted += 1;
        }
      }
      if (accepted > 0) {
        toast.success(accepted === result.submissions.length
          ? t(($) => $.ingest.submitted)
          : t(($) => $.ingest.submitted_count, { count: accepted }));
      }
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => {
      toast.error(inspirationErrorMessage(error, t(($) => $.ingest.submit_failed), t(($) => $.common.admin_required)));
    },
  });

  const previousJobs = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    const jobs = jobsQuery.data?.jobs;
    if (!jobs) return;
    const current = Object.fromEntries(jobs.map((job) => [job.job_id, job.status]));
    const previous = previousJobs.current;
    const completed = previous && jobs.some((job) => {
      const previousStatus = previous[job.job_id];
      return previousStatus !== undefined && ACTIVE_JOBS[previousStatus] && TERMINAL_JOBS[job.status];
    });
    previousJobs.current = current;
    if (completed) void queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
  }, [jobsQuery.data?.jobs, queryClient, workspaceId]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = input.trim();
    if (value && !ingest.isPending) ingest.mutate(value);
  };

  const jobs = jobsQuery.data?.jobs ?? [];
  const submissions = useMemo(() => submissionsQuery.data?.items ?? [], [submissionsQuery.data?.items]);
  const unfinishedCount = statusQuery.data?.ingest_running_total
    ?? jobs.filter((job) => ACTIVE_JOBS[job.status] || job.status === "paused").length;
  const submissionsByItemKey = useMemo(() => {
    const byItemKey = new Map<string, InspirationSubmission>();
    for (const record of submissions) {
      if (isInspirationIngestSubmission(record)) byItemKey.set(record.item.item_key, record);
      else if (isInspirationMountSubmission(record)) byItemKey.set(record.item_key, record);
    }
    return byItemKey;
  }, [submissions]);
  const titleForJob = (itemKey: string | null, jobId: string) => {
    const record = itemKey === null ? undefined : submissionsByItemKey.get(itemKey);
    return record ? submissionTitle(record) : itemKey ?? jobId;
  };

  return (
    <form
      className="flex min-w-0 items-center gap-2"
      aria-label={t(($) => $.ingest.form_label)}
      onSubmit={submit}
      aria-busy={ingest.isPending}
    >
      <div className="relative min-w-0 flex-1">
        <Link2
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          value={input}
          onChange={(event) => setInput(event.target.value)}
          aria-label={t(($) => $.ingest.input_label)}
          placeholder={t(($) => $.ingest.input_placeholder)}
          autoComplete="off"
          className="w-full pl-8 md:w-[min(22rem,28vw)]"
        />
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button type="button" variant="outline" size="sm" aria-label={t(($) => $.ingest.queue_label)}>
              <ListChecks aria-hidden />
              {t(($) => $.ingest.queue)}
              {unfinishedCount > 0 && (
                <span
                  className="inline-flex min-w-5 items-center justify-center rounded-full bg-brand px-1.5 text-caption text-brand-foreground tabular-nums"
                  aria-label={t(($) => $.ingest.unfinished_count, { count: unfinishedCount })}
                >
                  {unfinishedCount}
                </span>
              )}
            </Button>
          }
        />
        <PopoverContent
          align="end"
          sideOffset={8}
          aria-label={t(($) => $.ingest.queue_label)}
          className="max-h-[min(36rem,var(--available-height))] w-[min(27rem,calc(100vw-2rem))] gap-3 overflow-y-auto p-3"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-heading text-title-sm font-medium">{t(($) => $.ingest.jobs)}</h2>
            {unfinishedCount > 0 && <span className="text-caption text-muted-foreground">{t(($) => $.ingest.unfinished_short, { count: unfinishedCount })}</span>}
          </div>
          {jobsQuery.isPending ? (
            <div className="flex items-center gap-2 py-3 text-body text-muted-foreground">
              <Spinner aria-label={t(($) => $.ingest.loading_jobs)} /> {t(($) => $.ingest.reading_jobs)}
            </div>
          ) : jobsQuery.isError ? (
            <div role="alert" className="flex items-center justify-between gap-3 text-body text-destructive">
              <span>{inspirationErrorMessage(jobsQuery.error, t(($) => $.ingest.jobs_load_failed), t(($) => $.common.admin_required))}</span>
              <Button type="button" size="xs" variant="outline" onClick={() => jobsQuery.refetch()}>
                {t(($) => $.common.retry)}
              </Button>
            </div>
          ) : jobs.length === 0 ? (
            <p className="py-2 text-body text-muted-foreground">{t(($) => $.ingest.no_jobs)}</p>
          ) : (
            <div className="divide-y divide-border" aria-live="polite">
              {jobs.map((job) => {
                const title = job.title || titleForJob(job.item_key, job.job_id);
                const createdAt = new Date(typeof job.created_at === "number" ? job.created_at * 1_000 : job.created_at);
                return (
                  <div key={job.job_id} className="py-2.5 first:pt-0 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-body font-medium" title={title}>
                          {title}
                        </p>
                        <time
                          className="text-caption text-muted-foreground"
                          dateTime={typeof job.created_at === "string" ? job.created_at : createdAt.toISOString()}
                        >
                          {createdAt.toLocaleString(i18n.language)}
                        </time>
                      </div>
                      <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 text-caption text-muted-foreground">
                        {jobLabels[job.status] ?? job.status}
                      </span>
                    </div>
                    {job.error_code && (
                      <p className="mt-1.5 flex items-center gap-1.5 text-caption text-destructive">
                        <AlertCircle aria-hidden className="size-3.5" /> {job.error_code}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="border-t border-border pt-3">
            <div className="mb-2 flex items-center justify-between gap-3">
              <h2 className="font-heading text-title-sm font-medium">{t(($) => $.common.my_submissions)}</h2>
              {submissionsQuery.data && submissionsQuery.data.my_pending_count > 0 && (
                <span className="text-caption text-muted-foreground">
                  {t(($) => $.ingest.pending_count, { count: submissionsQuery.data.my_pending_count })}
                </span>
              )}
            </div>
            {submissionsQuery.isPending ? (
              <div className="flex items-center gap-2 py-2 text-body text-muted-foreground">
                <Spinner aria-label={t(($) => $.ingest.loading_submissions)} /> {t(($) => $.ingest.reading_submissions)}
              </div>
            ) : submissionsQuery.isError ? (
              <div role="alert" className="flex items-center justify-between gap-3 text-body text-destructive">
                <span>{inspirationErrorMessage(submissionsQuery.error, t(($) => $.ingest.submissions_load_failed), t(($) => $.common.admin_required))}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => submissionsQuery.refetch()}>
                  {t(($) => $.common.retry)}
                </Button>
              </div>
            ) : submissions.length === 0 ? (
              <p className="py-2 text-body text-muted-foreground">{t(($) => $.ingest.no_submissions)}</p>
            ) : (
              <div className="divide-y divide-border">
                {submissions.map((record) => (
                  <div key={record.record_key} className="flex items-start justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <p className="truncate text-body font-medium" title={submissionTitle(record)}>
                        {submissionTitle(record)}
                      </p>
                      <p className="truncate text-caption text-muted-foreground">
                        {isInspirationIngestSubmission(record)
                          ? t(($) => $.common.ingest)
                          : isInspirationMountSubmission(record)
                            ? t(($) => $.ingest.mounted_to, { concept: record.concept_title })
                            : t(($) => $.submissions.request_concept, { concept: record.title })}
                      </p>
                      {record.state === "rejected" && (
                        <p className="mt-1 text-caption text-destructive">
                          {record.reject_reason || t(($) => $.submissions.no_rejection_reason)}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <span className="text-caption text-muted-foreground">
                        {submissionLabels[record.state]}
                      </span>
                      {record.state !== "pending" && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={dismiss.isPending}
                          onClick={() => dismiss.mutate({ record_keys: [record.record_key] })}
                        >
                          <Trash2 aria-hidden /> {t(($) => $.submissions.dismiss)}
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
      <Button
        type="submit"
        variant="brand"
        size="sm"
        disabled={!input.trim() || ingest.isPending || !workspaceId}
      >
        {ingest.isPending ? <Spinner aria-label={t(($) => $.ingest.submitting)} /> : null}
        {t(($) => $.common.ingest)}
      </Button>
    </form>
  );
}
