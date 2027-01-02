"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  type InspirationCard,
  type InspirationReviewItem,
  type InspirationReviewKind,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Badge } from "@multica/ui/components/ui/badge";
import { BookOpen, CircleCheck, FolderPlus, ListChecks, Play, Sparkles, Undo2 } from "@multica/ui/icons";
import { toast } from "sonner";
import { useLocale, useT } from "../i18n";
import { useInspirationPlayer } from "./player";
import { InspirationCover } from "./item-cover";
import { useInspirationUndo } from "./use-inspiration-undo";
import { inspirationErrorMessage } from "./errors";
import { formatInspirationDuration } from "./format";
import { anchoredSampleItem } from "./sample-anchor";

function ItemPreview({ item, onOpen }: { item: InspirationCard; onOpen: (item: InspirationCard) => void }) {
  const { t } = useT("inspiration");
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      className="group w-full overflow-hidden rounded-lg border border-border bg-card text-left outline-none transition-[border-color,background-color] hover:border-ring/70 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring"
      aria-label={t(($) => $.review.preview, { title: item.title })}
    >
      <span className="relative block">
        <InspirationCover item={item} className="w-full" sizes="120px" />
        <span className="absolute right-2 top-2 grid size-7 place-items-center rounded-full bg-background/90 text-foreground shadow-surface">
          <Play aria-hidden className="size-3.5 transition-transform group-hover:scale-110 motion-reduce:transition-none" />
        </span>
      </span>
      <span className="block p-2">
        <span className="block truncate text-caption text-muted-foreground">{item.platform}</span>
        <span className="mt-0.5 line-clamp-2 text-caption font-medium text-foreground">{item.title}</span>
      </span>
    </button>
  );
}

export function InspirationReview({ workspaceId }: { workspaceId: string }) {
  const { t } = useT("inspiration");
  const seconds = new Intl.NumberFormat(useLocale(), { maximumFractionDigits: 1, useGrouping: false });
  const queryClient = useQueryClient();
  const { openItem } = useInspirationPlayer();
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => toast.success(t(($) => $.review.undo_success)),
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.undo_failed), t(($) => $.common.admin_required))),
  });
  const [filter, setFilter] = useState<InspirationReviewKind>("all");
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const filters: { value: InspirationReviewKind; label: string }[] = [
    { value: "all", label: t(($) => $.review.filter_all) },
    { value: "unsorted", label: t(($) => $.review.filter_unsorted) },
    { value: "uncertain", label: t(($) => $.review.filter_uncertain) },
    { value: "newcat", label: t(($) => $.review.filter_newcat) },
    { value: "concept", label: t(($) => $.review.filter_concept) },
    { value: "mount", label: t(($) => $.review.filter_mount) },
  ];
  const quickReasons = [
    t(($) => $.review.quick_reason_1),
    t(($) => $.review.quick_reason_2),
    t(($) => $.review.quick_reason_3),
  ];

  const reviewQuery = useQuery({
    queryKey: [...inspirationKeys.review(workspaceId), "all"],
    queryFn: () => api.getInspirationReview(workspaceId, "all"),
    enabled: Boolean(workspaceId),
  });
  const statusQuery = useQuery({
    queryKey: inspirationKeys.status(workspaceId),
    queryFn: () => api.getInspirationStatus(workspaceId),
    enabled: Boolean(workspaceId),
  });

  const operationFeedback = (message: string, operationId: string) => {
    toast.success(message, {
      action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operationId) },
    });
  };

  const decide = useMutation({
    mutationFn: (input: { review_id: string; action: "approve" | "reject" | "reclassify"; category?: string; reject_reason?: string }) =>
      api.decideInspirationReview(workspaceId, input),
    onSuccess: async (operation, input) => {
      setSelections((current) => {
        const next = { ...current };
        delete next[input.review_id];
        return next;
      });
      if (rejectingId === input.review_id) {
        setRejectingId(null);
        setRejectReason("");
      }
      operationFeedback(input.action === "reject" ? t(($) => $.review.rejected_toast) : t(($) => $.review.approved_toast), operation.operation_id);
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.review_failed), t(($) => $.common.admin_required))),
  });
  const batchApprove = useMutation({
    mutationFn: (reviewItems: Extract<InspirationReviewItem, { kind: "unsorted" | "uncertain" }>[]) =>
      api.batchApproveInspirationReview(workspaceId, reviewItems.map((item) => item.review_id)),
    onSuccess: async (operation) => {
      operationFeedback(t(($) => $.review.batch_success), operation.operation_id);
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.batch_failed), t(($) => $.common.admin_required))),
  });

  const items = reviewQuery.data?.items ?? [];
  const visibleItems = filter === "all" ? items : items.filter((item) => item.kind === filter);
  const previews = visibleItems.map((entry) => {
    if (entry.kind === "concept") return [];
    if (entry.kind === "newcat") return selections[entry.review_id] ? [] : entry.evidence_items;
    return [entry.kind === "mount" ? anchoredSampleItem(entry.item, entry.sample) : entry.item];
  });
  const openPreview = (item: InspirationCard) => openItem(item, { list: previews.flat() });
  const batchItems = items.flatMap((item) => {
    if (item.kind !== "unsorted" && item.kind !== "uncertain") return [];
    const topChoice = item.candidates[0]?.category;
    return topChoice && item.item.categories.length === 1 && item.item.categories[0] === topChoice &&
      (selections[item.review_id] ?? topChoice) === topChoice
      ? [item]
      : [];
  });
  const categories = statusQuery.data?.categories ?? [];
  const busy = decide.isPending || batchApprove.isPending || undo.isPending;
  const actionError = decide.error ?? batchApprove.error ?? undo.error;

  const pendingReason = (item: Extract<InspirationReviewItem, { kind: "unsorted" | "uncertain" }>) => {
    switch (item.pending_reason) {
      case "unclassified": return t(($) => $.review.pending_unclassified);
      case "no_fit": return t(($) => $.review.pending_no_fit);
      case "emptied": return t(($) => $.review.pending_emptied);
      default: return item.kind === "unsorted" ? t(($) => $.review.unsorted_reason) : t(($) => $.review.uncertain_reason);
    }
  };

  const mountLabel = ({ item, sample }: Extract<InspirationReviewItem, { kind: "mount" }>) => {
    if (item.content_type === "post") {
      return t(($) => $.wiki.paragraph, { number: (sample.highlight_paragraph ?? item.post?.highlight_paragraph ?? 0) + 1 });
    }
    const start = sample.start_seconds ?? item.slice?.start_seconds;
    const end = sample.end_seconds ?? item.slice?.end_seconds;
    const audio = (sample.preferred_media ?? item.slice?.preferred_media) === "audio";
    if (start == null && end == null) {
      const duration = formatInspirationDuration(item.duration_seconds);
      return audio ? t(($) => $.review.full_video_audio, { duration }) : t(($) => $.review.full_video, { duration });
    }
    return t(($) => $.review.requested_segment, {
      start: seconds.format(start ?? 0),
      end: seconds.format(end ?? item.duration_seconds),
      media: audio ? t(($) => $.player.audio_clip) : t(($) => $.common.video_clip),
    });
  };

  const approve = (item: InspirationReviewItem) => {
    if (item.kind === "newcat") {
      const category = selections[item.review_id];
      decide.mutate({
        review_id: item.review_id,
        action: category ? "reclassify" : "approve",
        ...(category ? { category } : {}),
      });
      return;
    }
    if (item.kind !== "unsorted" && item.kind !== "uncertain") {
      decide.mutate({ review_id: item.review_id, action: "approve" });
      return;
    }
    const category = selections[item.review_id] ?? item.candidates[0]?.category ?? "";
    if (!category) return;
    const changed = item.item.categories.length !== 1 || item.item.categories[0] !== category;
    decide.mutate({
      review_id: item.review_id,
      action: changed ? "reclassify" : "approve",
      category,
    });
  };

  const openReject = (reviewId: string) => {
    if (rejectingId === reviewId) {
      setRejectingId(null);
      setRejectReason("");
      return;
    }
    setRejectingId(reviewId);
    setRejectReason("");
  };

  return (
    <section className="mx-auto w-full max-w-6xl" aria-labelledby="inspiration-review-title">
      <header className="mb-5 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 id="inspiration-review-title" className="flex items-center gap-2 font-heading text-title-lg font-semibold tracking-tight">
            {t(($) => $.review.title)}
            {reviewQuery.data && reviewQuery.data.total > 0 && (
              <Badge variant="secondary" className="bg-brand/10 text-brand tabular-nums" aria-label={t(($) => $.review.pending_count, { count: reviewQuery.data.total })}>
                {reviewQuery.data.total}
              </Badge>
            )}
          </h1>
          <p className="mt-1 text-body text-muted-foreground">{t(($) => $.review.description)}</p>
        </div>
        {batchItems.length > 0 && (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => batchApprove.mutate(batchItems)}
          >
            {batchApprove.isPending ? <ListChecks aria-hidden className="animate-pulse motion-reduce:animate-none" /> : <CircleCheck aria-hidden />}
            {t(($) => $.review.batch_approve, { count: batchItems.length })}
          </Button>
        )}
      </header>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label={t(($) => $.review.type_label)}>
        {filters.map((entry) => {
          const count = entry.value === "all"
            ? reviewQuery.data?.total ?? 0
            : items.filter((item) => item.kind === entry.value).length;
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

      {statusQuery.isError && (
        <p role="alert" className="mb-4 text-body text-destructive">
          {t(($) => $.review.categories_failed)}
        </p>
      )}
      {actionError && (
        <div role="alert" className="mb-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-body text-destructive">
          {inspirationErrorMessage(actionError, t(($) => $.review.action_failed), t(($) => $.common.admin_required))}
        </div>
      )}

      {reviewQuery.isPending ? (
        <div className="grid gap-3" aria-label={t(($) => $.review.loading)} aria-busy="true">
          {[0, 1, 2].map((key) => <Skeleton key={key} className="h-44 w-full rounded-xl" />)}
        </div>
      ) : reviewQuery.isError ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-4">
          <div>
            <p className="font-medium text-destructive">{t(($) => $.review.load_failed_title)}</p>
            <p className="mt-1 text-body text-destructive">{inspirationErrorMessage(reviewQuery.error, t(($) => $.review.try_again), t(($) => $.common.admin_required))}</p>
          </div>
          <Button type="button" variant="outline" onClick={() => reviewQuery.refetch()}>{t(($) => $.common.retry)}</Button>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="grid justify-items-center gap-3 rounded-xl border border-dashed border-border px-5 py-16 text-center">
          <CircleCheck aria-hidden className="size-9 text-muted-foreground" />
          <h2 className="font-heading text-title-sm font-medium">
            {items.length > 0 ? t(($) => $.review.empty_filter_title) : t(($) => $.review.empty_title)}
          </h2>
          <p className="max-w-md text-body text-muted-foreground">
            {items.length > 0 ? t(($) => $.review.empty_filter_description) : t(($) => $.review.empty_description)}
          </p>
          {items.length > 0 && filter !== "all" && (
            <Button type="button" variant="outline" onClick={() => setFilter("all")}>{t(($) => $.review.view_all)}</Button>
          )}
        </div>
      ) : (
        <div className="grid gap-3">
          {visibleItems.map((item, index) => {
            const ProposalIcon = item.kind === "concept" ? BookOpen : FolderPlus;
            const rejecting = rejectingId === item.review_id;
            const decidingThis = decide.isPending && decide.variables?.review_id === item.review_id;
            return (
              <article key={item.review_id} className="grid gap-4 rounded-xl border border-border bg-card p-4 md:grid-cols-[7.5rem_minmax(0,1fr)_auto]">
                {item.kind === "newcat" || item.kind === "concept" ? (
                  <div className="flex min-h-28 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-brand/40 bg-brand/5 p-3 text-center text-brand">
                    <ProposalIcon aria-hidden className="size-5" />
                    <span className="break-words text-body font-medium">
                      {item.kind === "newcat" ? item.category : item.concept.category}
                    </span>
                  </div>
                ) : (
                  <ItemPreview item={previews[index]![0]!} onOpen={openPreview} />
                )}

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={item.kind === "newcat" || item.kind === "concept" || item.kind === "mount" ? "secondary" : "outline"}>
                      {(item.kind === "newcat" || item.kind === "concept" || item.kind === "mount") && <Sparkles aria-hidden />}
                      {filters.find((entry) => entry.value === item.kind)?.label}
                    </Badge>
                    {item.kind === "mount" ? (
                      <span className="text-caption text-muted-foreground">{t(($) => $.review.proposed_by, { name: item.sample.added_by_name })}</span>
                    ) : item.kind !== "newcat" && item.kind !== "concept" && item.item.submitted_by?.name && (
                      <span className="text-caption text-muted-foreground">{t(($) => $.review.submitted_by, { name: item.item.submitted_by.name })}</span>
                    )}
                  </div>

                  {item.kind === "unsorted" || item.kind === "uncertain" ? (
                    <>
                      <h2 className="mt-2 text-title-sm font-semibold">{item.item.title}</h2>
                      <p className="mt-1 text-body text-muted-foreground">
                        {pendingReason(item)}
                      </p>
                      {item.item.submitted_by?.note ? (
                        <p className="mt-2 rounded-lg bg-muted px-3 py-2 text-body text-muted-foreground">{item.item.submitted_by.note}</p>
                      ) : null}
                      <div className="mt-3 flex flex-wrap items-center gap-2" role="group" aria-label={t(($) => $.review.candidate_categories, { title: item.item.title })}>
                        {item.candidates.map((candidate) => {
                          const selected = (selections[item.review_id] ?? item.candidates[0]?.category) === candidate.category;
                          return (
                            <Button
                              key={candidate.category}
                              type="button"
                              size="sm"
                              variant={selected ? "brandSubtle" : "outline"}
                              aria-pressed={selected}
                              disabled={decidingThis}
                              onClick={() => setSelections((current) => ({ ...current, [item.review_id]: candidate.category }))}
                            >
                              {candidate.category}
                              {candidate.score !== null && candidate.score !== undefined && (
                                <span className="text-caption text-muted-foreground tabular-nums">{Math.round(candidate.score * 100)}%</span>
                              )}
                            </Button>
                          );
                        })}
                        <label className="sr-only" htmlFor={`category-${item.review_id}`}>{t(($) => $.review.change_category)}</label>
                        <select
                          id={`category-${item.review_id}`}
                          value=""
                          disabled={decidingThis || categories.length === 0}
                          onChange={(event) => {
                            if (event.target.value) {
                              setSelections((current) => ({ ...current, [item.review_id]: event.target.value }));
                            }
                          }}
                          className="h-8 max-w-full rounded-md border border-input bg-background px-2 text-body text-foreground outline-none transition-colors hover:border-ring/70 focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                        >
                          <option value="">{t(($) => $.review.change_category_option)}</option>
                          {categories.map((category) => (
                            <option key={category.id} value={category.path}>{category.path}</option>
                          ))}
                        </select>
                      </div>
                      {item.candidates.some((candidate) => candidate.evidence) ? (
                        <ul className="mt-2 list-disc space-y-1 pl-5 text-caption text-muted-foreground">
                          {item.candidates.flatMap((candidate) => candidate.evidence ? [
                            <li key={candidate.category}>
                              {t(($) => $.review.candidate_evidence, { category: candidate.category, evidence: candidate.evidence })}
                            </li>,
                          ] : [])}
                        </ul>
                      ) : null}
                      {(selections[item.review_id] ?? item.candidates[0]?.category) && (
                        <p className="mt-2 text-caption text-muted-foreground">
                          {t(($) => $.review.will_categorize)}<span className="text-foreground">{selections[item.review_id] ?? item.candidates[0]?.category}</span>
                        </p>
                      )}
                    </>
                  ) : item.kind === "newcat" ? (
                    <>
                      <h2 className="mt-2 text-title-sm font-semibold">{t(($) => $.review.new_category_title, { category: item.category })}</h2>
                      <p className="mt-1 text-body text-muted-foreground">{item.description}</p>
                      <p className="mt-2 text-body">{item.reason}</p>
                      <label className="mt-3 block text-caption text-muted-foreground" htmlFor={`category-${item.review_id}`}>{t(($) => $.review.reclassify_new_category)}</label>
                      <select
                        id={`category-${item.review_id}`}
                        value={selections[item.review_id] ?? ""}
                        disabled={decidingThis || categories.length === 0}
                        onChange={(event) => setSelections((current) => ({ ...current, [item.review_id]: event.target.value }))}
                        className="mt-1 h-8 max-w-full rounded-md border border-input bg-background px-2 text-body text-foreground outline-none focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                      >
                        <option value="">{t(($) => $.review.keep_new_category)}</option>
                        {categories.map((category) => <option key={category.id} value={category.path}>{category.path}</option>)}
                      </select>
                      {item.evidence.length > 0 && (
                        <ul className="mt-2 list-disc space-y-1 pl-5 text-body text-muted-foreground">
                          {item.evidence.map((evidence) => <li key={evidence}>{evidence}</li>)}
                        </ul>
                      )}
                      {selections[item.review_id] && (
                        <p className="mt-2 text-caption text-muted-foreground">{t(($) => $.review.reclassify_new_category_hint)}</p>
                      )}
                      {!selections[item.review_id] && item.evidence_items.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2" aria-label={t(($) => $.review.affected_items)}>
                          {item.evidence_items.map((evidenceItem) => (
                            <Button
                              key={evidenceItem.item_key}
                              type="button"
                              size="sm"
                              variant="outline"
                              className="max-w-full justify-start"
                              onClick={() => openPreview(evidenceItem)}
                            >
                              <Play aria-hidden />
                              <span className="truncate">{evidenceItem.title}</span>
                            </Button>
                          ))}
                          <span className="self-center text-caption text-muted-foreground">
                            {t(($) => $.review.move_to_new_category, { count: item.evidence_items.length })}
                          </span>
                        </div>
                      )}
                    </>
                  ) : item.kind === "concept" ? (
                    <>
                      <h2 className="mt-2 text-title-sm font-semibold">
                        {t(($) => $.review.new_concept, { title: item.concept.title })}
                      </h2>
                      <p className="mt-1 text-body text-muted-foreground">{item.concept.category}</p>
                      {item.concept.proposed_by && typeof item.concept.proposed_by.name === "string" ? (
                        <p className="mt-2 text-body text-muted-foreground">
                          {t(($) => $.review.proposed_by, { name: item.concept.proposed_by.name })}
                          {typeof item.concept.proposed_by.reason === "string" && item.concept.proposed_by.reason
                            ? ` · ${item.concept.proposed_by.reason}` : ""}
                        </p>
                      ) : null}
                      <p className="mt-3 max-w-[68ch] whitespace-pre-wrap text-body leading-6">
                        {item.concept.definition || t(($) => $.wiki.empty_definition)}
                      </p>
                    </>
                  ) : item.kind === "mount" ? (
                    <>
                      <h2 className="mt-2 text-title-sm font-semibold">
                        {item.concept.status === "proposed"
                          ? t(($) => $.review.new_concept_mount, { title: item.concept.title })
                          : t(($) => $.review.mount_to_concept, { title: item.concept.title })}
                      </h2>
                      <p className="mt-1 text-body text-muted-foreground">{item.item.title}</p>
                      <p className="mt-2 text-caption text-muted-foreground">
                        {mountLabel(item)}
                      </p>
                      <blockquote className="mt-3 rounded-lg bg-muted px-3 py-2 text-body text-foreground">
                        {item.sample.note || t(($) => $.review.no_mount_note)}
                      </blockquote>
                      <p className="mt-2 text-caption text-muted-foreground">
                        {t(($) => $.review.submitted_with_definition, { name: item.sample.added_by_name, definition: item.concept.definition })}
                      </p>
                    </>
                  ) : null}
                </div>

                <div className="flex min-w-0 flex-wrap gap-2 md:flex-col">
                  <Button
                    type="button"
                    variant="brand"
                    className="h-auto min-w-0 flex-1 whitespace-normal wrap-anywhere"
                    disabled={busy || ((item.kind === "unsorted" || item.kind === "uncertain") && !(selections[item.review_id] ?? item.candidates[0]?.category))}
                    onClick={() => approve(item)}
                  >
                    <CircleCheck aria-hidden />
                    {decidingThis && decide.variables?.action !== "reject"
                      ? t(($) => $.common.submitting)
                      : item.kind === "newcat"
                        ? selections[item.review_id]
                          ? t(($) => $.review.confirm_reclassify)
                          : t(($) => $.review.approve_new_category)
                        : item.kind === "concept"
                          ? t(($) => $.review.approve_concept)
                          : item.kind === "mount"
                            ? t(($) => $.review.approve_mount)
                            : t(($) => $.review.confirm_category)}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-w-0 flex-1 wrap-anywhere"
                    disabled={busy}
                    aria-expanded={rejecting}
                    onClick={() => openReject(item.review_id)}
                  >
                    {t(($) => $.review.reject)}
                  </Button>
                </div>

                {rejecting && (
                  <div className="rounded-lg border border-border bg-muted/50 p-3 md:col-span-3">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <label htmlFor={`reason-${item.review_id}`} className="font-medium">{t(($) => $.review.reject_reason)}</label>
                      <span className="text-caption text-muted-foreground">{t(($) => $.review.reject_optional_hint)}</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2" aria-label={t(($) => $.review.quick_reject_reasons)}>
                      {quickReasons.map((reason) => (
                        <Button key={reason} type="button" size="xs" variant="outline" onClick={() => setRejectReason(reason)}>
                          {reason}
                        </Button>
                      ))}
                    </div>
                    <Textarea
                      id={`reason-${item.review_id}`}
                      value={rejectReason}
                      onChange={(event) => setRejectReason(event.target.value)}
                      placeholder={t(($) => $.review.reject_placeholder)}
                      className="mt-2 min-h-20 bg-background"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <Button type="button" size="sm" variant="ghost" onClick={() => openReject(item.review_id)}>{t(($) => $.common.cancel)}</Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={decide.isPending}
                        onClick={() => decide.mutate({
                          review_id: item.review_id,
                          action: "reject",
                          reject_reason: rejectReason.trim(),
                        })}
                      >
                        {decidingThis && decide.variables?.action === "reject" ? t(($) => $.common.submitting) : t(($) => $.review.confirm_reject)}
                      </Button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
      {undo.isPending && (
        <p role="status" className="mt-4 flex items-center gap-2 text-body text-muted-foreground">
          <Undo2 aria-hidden className="size-4" /> {t(($) => $.review.undoing)}
        </p>
      )}
    </section>
  );
}
