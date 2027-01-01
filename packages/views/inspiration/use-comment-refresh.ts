"use client";

import { useCallback, useEffect, useState } from "react";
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

  const readDetail = useCallback(async () => {
    const queryKey = inspirationKeys.item(workspaceId, platform, itemId);
    const item = client.getQueryCache().find<InspirationItemDetail>({ queryKey });
    // Invalidation resolves immediately for paused queries. Wait for the actual read.
    try {
      const detail = await item?.fetch(undefined, { cancelRefetch: true });
      return { item, latest: detail?.comments };
    } catch (error) {
      return { item, error };
    }
  }, [client, workspaceId, platform, itemId]);

  const { mutate, isPending, data: own, reset } = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async (previous: Set<string>) => {
      const job = await api.refreshInspirationComments(workspaceId, platform, itemId);
      return { id: job.job_id, previous };
    },
    onError: async (error) => {
      // A conflict or a lost enqueue response may already have a job to follow.
      const { latest } = await readDetail();
      if (latest?.refresh_job_id) {
        setStopped(undefined);
      } else {
        setFeedback({ error: errorCode(error) ?? "upstream_error" });
      }
    },
  });

  const id = own?.id ?? comments.refresh_job_id;
  const jobId = isPending || id === stopped ? null : id;
  useEffect(() => {
    if (!jobId) return;
    const activeJob = jobId;
    const controller = new AbortController();
    const { signal } = controller;
    const started = Date.now();
    const slowTimer = setTimeout(() => setSlow(true), 90_000);
    let timer: ReturnType<typeof setTimeout>;

    function schedule() {
      timer = setTimeout(poll, Date.now() - started >= 90_000 ? 10_000 : 3_000);
    }

    function stop(error?: string) {
      setStopped(activeJob);
      if (error) setFeedback({ error });
      reset();
    }

    async function poll() {
      let job;
      try {
        job = await api.getInspirationCommentJob(workspaceId, platform, itemId, activeJob, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (inspirationUnavailable(error)) {
          stop(errorCode(error) ?? "upstream_error");
          void readDetail();
          return;
        }
        // A lost progress response can still be resolved by the published detail.
      }
      if (signal.aborted) return;
      if (job?.status === "queued" || job?.status === "running") {
        schedule();
        return;
      }
      if (job && job.status !== "succeeded") {
        // A write conflict can leave a previous failure on the saved snapshot.
        stop(own ? job.error?.code ?? "job_failed" : undefined);
        void client.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
        return;
      }

      const { item, latest, error } = await readDetail();
      if (signal.aborted) return;
      if (!job && (!latest || latest.refresh_job_id === activeJob)) {
        if (inspirationUnavailable(error)) stop();
        else schedule();
        return;
      }

      // Only enqueue is broadcast. Refresh the other views without reading this item twice.
      void client.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId), predicate: (query) => query !== item });
      if (own && latest && !latest.refresh_job_id && (latest.status === "ready" || latest.status === "empty")) {
        setFeedback({ added: latest.floors.filter((floor) => !own.previous.has(floor.id)).length });
      }
      stop();
    }

    setSlow(false);
    setFeedback(undefined);
    schedule();
    return () => {
      controller.abort();
      clearTimeout(slowTimer);
      clearTimeout(timer);
    };
  }, [client, workspaceId, platform, itemId, jobId, own, readDetail, reset]);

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
