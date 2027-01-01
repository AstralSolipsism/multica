"use client";

import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  api, errorCode, inspirationKeys,
  type InspirationComments, type InspirationItemDetail,
} from "@multica/core/api";
import { inspirationUnavailable } from "./errors";

type Feedback = { added: number } | { error: string };

export function useCommentRefresh(
  workspaceId: string,
  { platform, platform_item_id: itemId }: InspirationItemDetail,
  comments: InspirationComments,
) {
  const client = useQueryClient();
  const [feedback, setFeedback] = useState<Feedback>();
  const [slow, setSlow] = useState(false);
  const [stopped, setStopped] = useState<string>();
  const { mutate, isPending, data: own, reset } = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async (previous: Set<string>) => {
      const job = await api.refreshInspirationComments(workspaceId, platform, itemId);
      return { id: job.job_id, previous };
    },
    onError: async (error) => {
      // A conflict or a lost enqueue response may already have a job to follow.
      const queryKey = inspirationKeys.item(workspaceId, platform, itemId);
      await client.invalidateQueries({ queryKey });
      if (!client.getQueryData<InspirationItemDetail>(queryKey)?.comments?.refresh_job_id) {
        setFeedback({ error: errorCode(error) ?? "upstream_error" });
      }
    },
  });

  const id = own?.id ?? comments.refresh_job_id;
  const jobId = id === stopped ? null : id;
  useEffect(() => {
    if (!jobId) return;
    const activeJob = jobId;
    const controller = new AbortController();
    const { signal } = controller;
    const started = Date.now();
    const slowTimer = setTimeout(() => setSlow(true), 90_000);
    const queryKey = inspirationKeys.item(workspaceId, platform, itemId);
    let timer: ReturnType<typeof setTimeout>;

    function schedule() {
      timer = setTimeout(poll, Date.now() - started >= 90_000 ? 10_000 : 3_000);
    }

    function finish(latest: InspirationComments | undefined, failure?: string) {
      setStopped(activeJob);
      if (!own) return;
      if (failure) {
        if (latest?.status !== "failed") setFeedback({ error: failure });
      } else if (latest && !latest.refresh_job_id && (latest.status === "ready" || latest.status === "empty")) {
        setFeedback({ added: latest.floors.filter((floor) => !own.previous.has(floor.id)).length });
      }
      reset();
    }

    async function recover(error: unknown) {
      await client.invalidateQueries({ queryKey });
      if (signal.aborted) return;
      const item = client.getQueryCache().find<InspirationItemDetail>({ queryKey });
      const current = item?.state;
      const latest = current?.data?.comments;
      if (current?.status === "success" && latest && latest.refresh_job_id !== activeJob) {
        // The item has already advanced. Refresh the other views without fetching it twice.
        void client.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId), predicate: (query) => query !== item });
        finish(latest);
      } else if (!inspirationUnavailable(error) && !inspirationUnavailable(current?.error)
        && (latest?.refresh_job_id === activeJob || current?.status === "error")) {
        schedule();
      } else {
        setStopped(activeJob);
        setFeedback({ error: errorCode(error) ?? "upstream_error" });
        reset();
      }
    }

    async function poll() {
      let job;
      try {
        job = await api.getInspirationCommentJob(workspaceId, platform, itemId, activeJob, signal);
      } catch (error) {
        if (!signal.aborted) await recover(error);
        return;
      }
      if (signal.aborted) return;
      if (job.status === "queued" || job.status === "running") {
        schedule();
        return;
      }

      // Only enqueue is broadcast. Read the published snapshot on every terminal state.
      await client.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
      if (signal.aborted) return;
      const state = client.getQueryState<InspirationItemDetail>(queryKey);
      finish(
        state?.status === "success" ? state.data?.comments : undefined,
        job.status === "succeeded" ? undefined : job.error?.code ?? "job_failed",
      );
    }

    setSlow(false);
    setFeedback(undefined);
    schedule();
    return () => {
      controller.abort();
      clearTimeout(slowTimer);
      clearTimeout(timer);
    };
  }, [client, workspaceId, platform, itemId, jobId, own, reset]);

  useEffect(() => {
    if (!feedback || !("added" in feedback)) return;
    const timer = setTimeout(() => setFeedback(undefined), 4_000);
    return () => clearTimeout(timer);
  }, [feedback]);

  return {
    busy: isPending || !!jobId,
    slow: !!jobId && slow,
    feedback,
    refresh() {
      setFeedback(undefined);
      mutate(new Set(comments.floors.map((floor) => floor.id)));
    },
  };
}
