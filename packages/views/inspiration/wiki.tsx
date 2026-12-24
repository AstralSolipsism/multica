"use client";

import { useEffect, useId, useMemo, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  api,
  inspirationKeys,
  type InspirationCard,
  type InspirationCategory,
  type InspirationConceptDetail,
  type InspirationConceptInput,
  type InspirationConceptSummary,
  type InspirationConceptUpdate,
  type InspirationMountInput,
} from "@multica/core/api";
import { Alert, AlertDescription, AlertTitle } from "@multica/ui/components/ui/alert";
import { Badge } from "@multica/ui/components/ui/badge";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  FileText,
  Folder,
  Layers,
  Link2,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Save,
  Search,
  Trash2,
  FileVideo,
  X,
} from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { useDebouncedValue } from "../common/use-debounced-value";
import { formatInspirationDuration, sameItemAnchor } from "./format";
import { InspirationCover } from "./item-cover";
import { useInspirationPlayer } from "./player";
import { useInspirationUndo } from "./use-inspiration-undo";
import { inspirationErrorMessage } from "./errors";
import { anchoredSampleItem } from "./sample-anchor";
import type { InspirationFocus } from "./types";

type Notice = { kind: "success" | "error"; message: string } | null;
type ConceptSample = InspirationConceptDetail["samples"][number];

function categoryName(category: InspirationCategory): string {
  const parts = category.path.split("/");
  return parts[parts.length - 1] || category.id;
}

function useStatusLabel() {
  const { t } = useT("inspiration");
  return (status: InspirationConceptSummary["status"]): string => {
    switch (status) {
      case "proposed":
        return t(($) => $.wiki.status_proposed);
      case "archived":
        return t(($) => $.wiki.status_archived);
      case "rejected":
        return t(($) => $.wiki.status_rejected);
      default:
        return t(($) => $.wiki.status_published);
    }
  };
}

function OperationNotice({ notice }: { notice: Notice }) {
  const { t } = useT("inspiration");
  if (!notice) return null;
  return (
    <Alert
      variant={notice.kind === "error" ? "destructive" : "default"}
      role={notice.kind === "error" ? "alert" : "status"}
      className="mb-4"
    >
      {notice.kind === "error" ? <CircleAlert /> : <BookOpen />}
      <AlertTitle>{notice.kind === "error" ? t(($) => $.wiki.operation_failed_title) : t(($) => $.wiki.operation_success_title)}</AlertTitle>
      <AlertDescription>{notice.message}</AlertDescription>
    </Alert>
  );
}

function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-h-56 flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-10 text-center">
      <BookOpen className="mb-3 size-7 text-muted-foreground" aria-hidden="true" />
      <h3 className="text-title-sm font-medium">{title}</h3>
      <p className="mt-1 max-w-md text-body text-muted-foreground">{description}</p>
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

function ConceptTree({
  categories,
  concepts,
  selectedCategory,
  selectedConceptId,
  onSelectCategory,
  onSelectConcept,
}: {
  categories: InspirationCategory[];
  concepts: InspirationConceptSummary[];
  selectedCategory: string | null;
  selectedConceptId: string | null;
  onSelectCategory: (path: string | null) => void;
  onSelectConcept: (concept: InspirationConceptSummary) => void;
}) {
  const { t } = useT("inspiration");
  const statusLabel = useStatusLabel();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const roots = categories.filter((category) =>
    category.parent === null ||
    !categories.some((candidate) => candidate.id === category.parent || candidate.path === category.parent),
  );

  const toggle = (path: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderCategory = (category: InspirationCategory, depth: number): ReactNode => {
    const children = categories.filter(
      (candidate) => candidate.parent === category.id || candidate.parent === category.path,
    );
    const ownConcepts = concepts.filter(
      (concept) => concept.category === category.path || concept.category === category.id,
    );
    const isCollapsed = collapsed.has(category.path);
    const hasChildren = children.length > 0 || ownConcepts.length > 0;
    return (
      <li key={category.id}>
        <div
          className={cn(
            "group flex min-w-0 items-center rounded-lg",
            selectedCategory === category.path && "bg-surface-selected",
          )}
          style={{ paddingLeft: `${depth * 12}px` }}
        >
          <button
            type="button"
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:invisible"
            aria-label={isCollapsed
              ? t(($) => $.wiki.expand, { category: category.path })
              : t(($) => $.wiki.collapse, { category: category.path })}
            aria-expanded={hasChildren ? !isCollapsed : undefined}
            disabled={!hasChildren}
            onClick={() => toggle(category.path)}
          >
            {isCollapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>
          <button
            type="button"
            aria-current={selectedCategory === category.path ? "page" : undefined}
            onClick={() => onSelectCategory(category.path)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pr-2 text-left text-body outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {depth === 0 ? (
              <span
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: `hsl(${category.hue} 45% 52%)` }}
                aria-hidden="true"
              />
            ) : (
              <Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="min-w-0 flex-1 truncate">{categoryName(category)}</span>
            <span className="text-caption tabular-nums text-muted-foreground">{ownConcepts.length}</span>
          </button>
        </div>
        {!isCollapsed && hasChildren ? (
          <ul className="space-y-0.5">
            {children.map((child) => renderCategory(child, depth + 1))}
            {ownConcepts.map((concept) => (
              <li key={concept.concept_id} style={{ paddingLeft: `${(depth + 1) * 12 + 28}px` }}>
                <button
                  type="button"
                  aria-current={selectedConceptId === concept.concept_id ? "page" : undefined}
                  onClick={() => onSelectConcept(concept)}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-body text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                    selectedConceptId === concept.concept_id && "bg-surface-selected font-medium text-foreground",
                  )}
                >
                  <span className="truncate">{concept.title}</span>
                  {concept.status !== "active" ? (
                    <Badge variant="outline" className="ml-auto h-4 px-1.5 text-[10px]">
                      {statusLabel(concept.status)}
                    </Badge>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <nav aria-label={t(($) => $.wiki.categories_label)} className="min-w-0">
      <button
        type="button"
        onClick={() => onSelectCategory(null)}
        aria-current={selectedCategory === null && !selectedConceptId ? "page" : undefined}
        className={cn(
          "mb-2 flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-body font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          selectedCategory === null && "bg-surface-selected",
        )}
      >
        <Layers className="size-4" aria-hidden="true" />
        <span className="flex-1">{t(($) => $.wiki.all_concepts)}</span>
        <span className="text-caption tabular-nums text-muted-foreground">{concepts.length}</span>
      </button>
      {roots.length ? (
        <ul className="space-y-0.5">{roots.map((category) => renderCategory(category, 0))}</ul>
      ) : (
        <p className="px-2.5 py-3 text-caption text-muted-foreground">{t(($) => $.wiki.no_categories)}</p>
      )}
    </nav>
  );
}

function ConceptGrid({
  categories,
  concepts,
  selectedCategory,
  onSelectConcept,
}: {
  categories: InspirationCategory[];
  concepts: InspirationConceptSummary[];
  selectedCategory: string | null;
  onSelectConcept: (concept: InspirationConceptSummary) => void;
}) {
  const { t } = useT("inspiration");
  const statusLabel = useStatusLabel();
  const groups = useMemo(() => {
    const inScope = categories.filter(
      (category) =>
        !selectedCategory ||
        category.path === selectedCategory ||
        category.id === selectedCategory ||
        category.path.startsWith(`${selectedCategory}/`),
    );
    const result: { category: InspirationCategory | null; concepts: InspirationConceptSummary[] }[] = inScope
      .map((category) => ({
        category,
        concepts: concepts.filter(
          (concept) => concept.category === category.path || concept.category === category.id,
        ),
      }))
      .filter((group) => group.concepts.length > 0);
    const grouped = new Set(result.flatMap((group) => group.concepts.map((concept) => concept.concept_id)));
    const remaining = concepts.filter((concept) => !grouped.has(concept.concept_id));
    if (!selectedCategory && remaining.length) result.push({ category: null, concepts: remaining });
    return result;
  }, [categories, concepts, selectedCategory]);

  const title = selectedCategory
    ? categoryName(categories.find((category) => category.path === selectedCategory) ?? {
        id: selectedCategory,
        path: selectedCategory,
        parent: null,
        hue: 0,
      })
    : t(($) => $.wiki.default_grid_title);

  if (!concepts.length || !groups.length) {
    return (
      <EmptyState
        title={concepts.length ? t(($) => $.wiki.empty_category_title) : t(($) => $.wiki.empty_title)}
        description={t(($) => $.wiki.empty_description)}
      />
    );
  }

  return (
    <div>
      <div className="mb-6">
        <h2 className="text-title-lg font-semibold tracking-tight">{title}</h2>
        <p className="mt-1 text-body text-muted-foreground">{t(($) => $.wiki.grid_description)}</p>
      </div>
      <div className="space-y-8">
        {groups.map((group) => (
          <section key={group.category?.id ?? "other"}>
            <h3 className="mb-3 flex items-center gap-2 text-label font-medium text-muted-foreground">
              {group.category ? (
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: `hsl(${group.category.hue} 45% 52%)` }}
                  aria-hidden="true"
                />
              ) : null}
              {group.category?.path ?? t(($) => $.wiki.other_concepts)}
              <span className="tabular-nums">{group.concepts.length}</span>
            </h3>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {group.concepts.map((concept) => (
                <button
                  type="button"
                  key={concept.concept_id}
                  onClick={() => onSelectConcept(concept)}
                  className="group flex min-h-32 flex-col items-start rounded-xl border border-border bg-card p-4 text-left shadow-none outline-none transition-[border-color,background-color,scale] hover:border-ring/50 hover:bg-surface-hover active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none motion-reduce:active:scale-100"
                >
                  <BookOpen className="mb-4 size-4 text-muted-foreground transition-colors group-hover:text-foreground" />
                  <span className="text-title-sm font-medium text-balance">{concept.title}</span>
                  <span className="mt-1 truncate text-caption text-muted-foreground">{concept.category}</span>
                  <Badge variant={concept.status === "active" ? "secondary" : "outline"} className="mt-auto pt-0">
                    {statusLabel(concept.status)}
                  </Badge>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function SampleRow({
  workspaceId,
  concept,
  sample,
  isAdmin,
  onNotice,
  onFocusChange,
}: {
  workspaceId: string;
  concept: InspirationConceptDetail;
  sample: ConceptSample;
  isAdmin: boolean;
  onNotice: (notice: Notice) => void;
  onFocusChange: (focus: Partial<InspirationFocus>) => void;
}) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const { activeItem, drawerItem, isPlaying, play, openItem, closeItem, togglePlayback } =
    useInspirationPlayer();
  const item = anchoredSampleItem(sample.item, sample);
  const undo = useInspirationUndo(workspaceId, {
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.undo_failed), t(($) => $.common.admin_required))),
  });
  const isVideo = item.content_type === "video";
  const isActive = sameItemAnchor(activeItem, item);
  const isDrawerOpen = sameItemAnchor(drawerItem, item);

  const unmount = useMutation({
    mutationFn: () => api.unmountInspirationConcept(workspaceId, concept.concept_id, item.item_key),
    onSuccess: (operation) => {
      void queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
      const message = t(($) => $.wiki.operation_success_named, {
        action: t(($) => $.wiki.sample_removed_action),
        title: item.title,
      });
      onNotice({ kind: "success", message });
      toast.success(message, {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
    },
    onError: (error) => {
      const message = inspirationErrorMessage(error, t(($) => $.wiki.remove_sample_failed), t(($) => $.common.admin_required));
      onNotice({ kind: "error", message });
      toast.error(message);
    },
  });

  const focusItem = () =>
    onFocusChange({ view: "wiki", category: concept.category, concept: concept.concept_id, item: item.item_key });

  const handlePrimaryAction = () => {
    focusItem();
    if (isVideo) {
      if (isActive) togglePlayback();
      else play(item, { preview: true });
    } else if (isDrawerOpen) {
      closeItem();
    } else {
      openItem(item);
    }
  };

  const start = item.slice?.start_seconds;
  const end = item.slice?.end_seconds;
  const highlight = item.post?.highlight_paragraph;

  return (
    <article
      className={cn(
        "grid gap-3 rounded-xl border border-border bg-card p-3 sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:gap-4",
        sample.state === "pending" && "border-dashed",
      )}
    >
      <button
        type="button"
        onClick={handlePrimaryAction}
        className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring sm:aspect-auto sm:min-h-20"
        aria-label={t(($) => $.wiki.open_sample, {
          action: isVideo ? t(($) => $.wiki.play_video_sample) : t(($) => $.wiki.expand_highlight),
          title: item.title,
        })}
      >
        <InspirationCover item={item} className="absolute inset-0 size-full" sizes="112px" />
        <span className="relative z-10 grid size-9 place-content-center rounded-full bg-background/90 text-foreground shadow-surface">
          {isVideo ? <Play className="size-4 fill-current" /> : <FileText className="size-4" />}
        </span>
      </button>
      <div className="min-w-0">
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          <Badge variant={sample.added_by_type === "ai" ? "secondary" : "outline"}>
            {sample.added_by_type === "ai" ? t(($) => $.wiki.added_by_ai) : sample.added_by_type === "member" ? t(($) => $.wiki.added_by_member) : t(($) => $.wiki.added_by_human)}
          </Badge>
          <Badge variant="outline">
            {isVideo
              ? start !== undefined && start !== null && end !== undefined && end !== null
                ? `${formatInspirationDuration(start)}–${formatInspirationDuration(end)}`
                : t(($) => $.wiki.video)
              : highlight !== undefined && highlight !== null
                ? t(($) => $.wiki.paragraph, { number: highlight + 1 })
                : t(($) => $.wiki.post)}
          </Badge>
          {sample.state === "pending" ? <Badge variant="secondary">{t(($) => $.common.pending)}</Badge> : null}
        </div>
        <h4 className="text-body font-medium text-balance">{item.title}</h4>
        {sample.note ? <p className="mt-1 text-body text-muted-foreground text-pretty">{sample.note}</p> : null}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button type="button" size="xs" variant="outline" onClick={handlePrimaryAction}>
            {isVideo ? (
              isActive && isPlaying ? <Pause /> : <Play />
            ) : (
              <FileText />
            )}
            {isVideo
              ? isActive
                ? isPlaying
                  ? t(($) => $.wiki.pause)
                  : t(($) => $.wiki.resume)
                : t(($) => $.wiki.play_inline)
              : isDrawerOpen
                ? t(($) => $.wiki.collapse_original)
                : t(($) => $.wiki.expand_highlight)}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => {
              focusItem();
              openItem(item);
            }}
          >
            {t(($) => $.wiki.view_details)}
          </Button>
        </div>
      </div>
      {isAdmin && sample.state === "ok" ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground hover:text-destructive sm:self-start"
          disabled={unmount.isPending}
          onClick={() => unmount.mutate()}
        >
          {unmount.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Trash2 />}
          {t(($) => $.wiki.remove)}
        </Button>
      ) : null}
    </article>
  );
}

function MountDialog({
  workspaceId,
  concept,
  isAdmin,
  onClose,
  onNotice,
}: {
  workspaceId: string;
  concept: InspirationConceptDetail;
  isAdmin: boolean;
  onClose: () => void;
  onNotice: (notice: Notice) => void;
}) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const undo = useInspirationUndo(workspaceId, {
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.undo_failed), t(($) => $.common.admin_required))),
  });
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 300).trim();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("");
  const [preferredMedia, setPreferredMedia] = useState<"audio" | "video">("video");
  const [highlight, setHighlight] = useState("1");
  const [validation, setValidation] = useState<string | null>(null);
  const items = useQuery({
    queryKey: [...inspirationKeys.items(workspaceId), "mount", concept.concept_id, debouncedSearch],
    queryFn: ({ signal }) =>
      api.listInspirationItems(workspaceId, {
        q: debouncedSearch || undefined,
        limit: 50,
        signal,
      }),
    enabled: true,
    placeholderData: keepPreviousData,
  });

  const mount = useMutation({
    mutationFn: (input: InspirationMountInput) =>
      api.mountInspirationConcept(workspaceId, concept.concept_id, input),
    onSuccess: (operation) => {
      void queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
      const message = t(($) => $.wiki.operation_success_named, {
        action: isAdmin ? t(($) => $.wiki.mount_action) : t(($) => $.wiki.mount_request_action),
        title: concept.title,
      });
      onNotice({ kind: "success", message });
      toast.success(message, {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
      onClose();
    },
    onError: (error) => {
      const message = inspirationErrorMessage(error, isAdmin ? t(($) => $.wiki.mount_failed) : t(($) => $.wiki.mount_request_failed), t(($) => $.common.admin_required));
      onNotice({ kind: "error", message });
      toast.error(message);
    },
  });

  const selected = items.data?.items.find((item) => item.item_key === selectedKey) ?? null;
  const selectedDetail = useQuery({
    queryKey: selected
      ? inspirationKeys.item(workspaceId, selected.platform, selected.platform_item_id)
      : [...inspirationKeys.items(workspaceId), "detail", "none"],
    queryFn: () => api.getInspirationItem(workspaceId, selected!.platform, selected!.platform_item_id),
    enabled: selected?.content_type === "post",
  });
  const paragraphs = selectedDetail.data?.paragraphs;
  const mountedKeys = useMemo(
    () => new Set(concept.samples.map((sample) => sample.item_key)),
    [concept.samples],
  );

  const choose = (item: InspirationCard) => {
    setSelectedKey(item.item_key);
    setValidation(null);
    mount.reset();
    setStart(String(item.slice?.start_seconds ?? 0));
    setEnd(String(item.slice?.end_seconds ?? item.duration_seconds));
    setPreferredMedia("video");
    setHighlight(String((item.post?.highlight_paragraph ?? 0) + 1));
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!selected) {
      setValidation(t(($) => $.wiki.select_item_required));
      return;
    }
    let shape: Pick<InspirationMountInput, "start_seconds" | "end_seconds" | "preferred_media" | "highlight_paragraph">;
    if (selected.content_type === "video") {
      const startSeconds = Number(start);
      const endSeconds = Number(end);
      if (
        !Number.isFinite(startSeconds) || startSeconds < 0 ||
        !Number.isFinite(endSeconds) || endSeconds <= startSeconds ||
        endSeconds > selected.duration_seconds
      ) {
        setValidation(t(($) => $.wiki.invalid_range, { duration: selected.duration_seconds }));
        return;
      }
      shape = {
        start_seconds: startSeconds,
        end_seconds: endSeconds,
        preferred_media: preferredMedia,
      };
    } else {
      if (!paragraphs) {
        setValidation(t(($) => $.chat.item_load_failed));
        return;
      }
      const paragraph = Number(highlight);
      if (
        !Number.isInteger(paragraph) || paragraph < 1 ||
        paragraph > paragraphs.length
      ) {
        setValidation(t(($) => $.wiki.invalid_paragraph, { count: paragraphs.length }));
        return;
      }
      shape = { highlight_paragraph: paragraph - 1 };
    }
    const trimmedNote = note.trim();
    mount.mutate({
      item_key: selected.item_key,
      ...shape,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{isAdmin ? t(($) => $.wiki.mount_title) : t(($) => $.wiki.request_mount_title)}</DialogTitle>
          <DialogDescription>
            {isAdmin
              ? t(($) => $.wiki.mount_description, { concept: concept.title })
              : t(($) => $.wiki.request_mount_description, { concept: concept.title })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid min-w-0 gap-4">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
            <Input
              autoFocus
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="pl-8"
              placeholder={t(($) => $.wiki.search_placeholder)}
              aria-label={t(($) => $.wiki.search_label)}
            />
          </div>
          <div className="max-h-64 min-h-36 overflow-y-auto rounded-lg border border-border" aria-live="polite">
            {items.isPending ? (
              <div className="space-y-2 p-3">
                <Skeleton className="h-12" />
                <Skeleton className="h-12" />
                <Skeleton className="h-12" />
              </div>
            ) : items.isError ? (
              <div className="p-4 text-body text-destructive" role="alert">
                <p>{inspirationErrorMessage(items.error, t(($) => $.wiki.items_load_failed), t(($) => $.common.admin_required))}</p>
                <Button type="button" size="xs" variant="outline" className="mt-2" onClick={() => void items.refetch()}>
                  {t(($) => $.common.reload)}
                </Button>
              </div>
            ) : !items.data?.items.length ? (
              <p className="p-6 text-center text-body text-muted-foreground">{t(($) => $.wiki.no_matching_items)}</p>
            ) : (
              <ul className="divide-y divide-border">
                {items.data.items.map((item) => {
                  const alreadyMounted = mountedKeys.has(item.item_key);
                  return (
                    <li key={item.item_key}>
                      <button
                        type="button"
                        disabled={alreadyMounted}
                        aria-pressed={selectedKey === item.item_key}
                        onClick={() => choose(item)}
                        className={cn(
                          "flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                          selectedKey === item.item_key && "bg-surface-selected",
                        )}
                      >
                        {item.content_type === "video" ? <FileVideo className="size-4 shrink-0" /> : <FileText className="size-4 shrink-0" />}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium">{item.title}</span>
                          <span className="block truncate text-caption text-muted-foreground">
                            {item.platform} · {item.content_type === "video" ? t(($) => $.common.video_clip) : t(($) => $.common.post)}
                            {alreadyMounted ? ` · ${t(($) => $.wiki.already_mounted)}` : ""}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {selected ? (
            <div className="grid gap-3 rounded-lg bg-muted/60 p-3">
              <p className="text-label font-medium">{t(($) => $.wiki.sample_position, { title: selected.title })}</p>
              {selected.content_type === "video" ? (
                <>
                  <div className="grid gap-1.5 text-caption text-muted-foreground">
                    <span>{t(($) => $.gallery.content_type_label)}</span>
                    <div className="flex gap-2" role="group" aria-label={t(($) => $.gallery.content_type_label)}>
                      <Button type="button" size="sm" variant={preferredMedia === "video" ? "brand" : "outline"} aria-pressed={preferredMedia === "video"} onClick={() => setPreferredMedia("video")}>
                        {t(($) => $.common.video_clip)}
                      </Button>
                      <Button type="button" size="sm" variant={preferredMedia === "audio" ? "brand" : "outline"} aria-pressed={preferredMedia === "audio"} onClick={() => setPreferredMedia("audio")}>
                        {t(($) => $.player.audio_clip)}
                      </Button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="grid gap-1.5 text-caption text-muted-foreground">
                      {t(($) => $.wiki.start_seconds)}
                      <Input type="number" min="0" step="any" required value={start} onChange={(event) => setStart(event.target.value)} />
                    </label>
                    <label className="grid gap-1.5 text-caption text-muted-foreground">
                      {t(($) => $.wiki.end_seconds)}
                      <Input type="number" min="0" step="any" required value={end} onChange={(event) => setEnd(event.target.value)} />
                    </label>
                  </div>
                </>
              ) : selectedDetail.isPending ? (
                <p role="status" className="flex items-center gap-2 text-body text-muted-foreground">
                  <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                  {t(($) => $.player.loading_details)}
                </p>
              ) : !paragraphs ? (
                <div role="alert" className="text-body text-destructive">
                  <p>{inspirationErrorMessage(selectedDetail.error, t(($) => $.chat.item_load_failed), t(($) => $.common.admin_required))}</p>
                  <Button type="button" size="xs" variant="outline" className="mt-2" onClick={() => void selectedDetail.refetch()}>
                    {t(($) => $.common.reload)}
                  </Button>
                </div>
              ) : (
                <label className="grid gap-1.5 text-caption text-muted-foreground">
                  {t(($) => $.wiki.highlight_paragraph)}
                  <Input type="number" min="1" max={paragraphs.length} step="1" required value={highlight} onChange={(event) => setHighlight(event.target.value)} />
                </label>
              )}
              <label className="grid gap-1.5 text-caption text-muted-foreground">
                {t(($) => $.wiki.mount_note)}
                <Textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder={t(($) => $.wiki.mount_note_placeholder)} />
              </label>
            </div>
          ) : null}
          {validation || mount.isError ? (
            <p className="text-body text-destructive" role="alert">
              {validation ?? inspirationErrorMessage(mount.error, t(($) => $.wiki.submit_failed), t(($) => $.common.admin_required))}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{t(($) => $.common.cancel)}</Button>
            <Button type="submit" disabled={!selected || mount.isPending || (selected.content_type === "post" && !paragraphs)}>
              {mount.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Plus />}
              {mount.isPending ? t(($) => $.common.submitting) : isAdmin ? t(($) => $.wiki.confirm_mount) : t(($) => $.wiki.submit_request)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConceptDetail({
  workspaceId,
  conceptId,
  concepts,
  isAdmin,
  onBack,
  onSelectConcept,
  onFocusChange,
  onNotice,
  onArchive,
}: {
  workspaceId: string;
  conceptId: string;
  concepts: InspirationConceptSummary[];
  isAdmin: boolean;
  onBack: () => void;
  onSelectConcept: (id: string) => void;
  onFocusChange: (focus: Partial<InspirationFocus>) => void;
  onNotice: (notice: Notice) => void;
  onArchive: () => void;
}) {
  const { t } = useT("inspiration");
  const statusLabel = useStatusLabel();
  const queryClient = useQueryClient();
  const undo = useInspirationUndo(workspaceId, {
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.undo_failed), t(($) => $.common.admin_required))),
  });
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("");
  const [definition, setDefinition] = useState("");
  const [scenarios, setScenarios] = useState("");
  const [related, setRelated] = useState<string[]>([]);
  const [mountOpen, setMountOpen] = useState(false);
  const titleId = useId();
  const categoryId = useId();
  const definitionId = useId();
  const scenariosId = useId();
  const detail = useQuery({
    queryKey: [...inspirationKeys.concepts(workspaceId), "detail", conceptId],
    queryFn: () => api.getInspirationConcept(workspaceId, conceptId),
  });

  useEffect(() => {
    setEditing(false);
    setMountOpen(false);
  }, [conceptId]);

  const update = useMutation({
    mutationFn: (input: InspirationConceptUpdate) => api.updateInspirationConcept(workspaceId, conceptId, input),
    onSuccess: async (operation, input) => {
      const archived = input.status === "archived";
      if (archived) {
        onArchive();
        void queryClient.invalidateQueries({ queryKey: inspirationKeys.status(workspaceId) });
        void queryClient.invalidateQueries({ queryKey: inspirationKeys.review(workspaceId) });
        void queryClient.invalidateQueries({ queryKey: inspirationKeys.items(workspaceId) });
      } else {
        void queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
      }
      const message = t(($) => $.wiki.operation_success_named, {
        action: archived ? t(($) => $.wiki.concept_archived_action) : t(($) => $.wiki.concept_saved_action),
        title: input.title ?? concept.title,
      });
      onNotice({ kind: "success", message });
      toast.success(message, {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
      setEditing(false);
    },
    onError: (error) => {
      const message = inspirationErrorMessage(error, t(($) => $.wiki.concept_save_failed), t(($) => $.common.admin_required));
      onNotice({ kind: "error", message });
      toast.error(message);
    },
  });

  if (detail.isPending) {
    return (
      <div className="max-w-4xl space-y-4" aria-label={t(($) => $.wiki.loading_concept)}>
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-24" />
        <Skeleton className="h-32" />
        <Skeleton className="h-40" />
      </div>
    );
  }

  if (detail.isError) {
    return (
      <EmptyState
        title={t(($) => $.wiki.concept_load_failed_title)}
        description={inspirationErrorMessage(detail.error, t(($) => $.wiki.concept_load_failed_description), t(($) => $.common.admin_required))}
        action={
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onBack}>{t(($) => $.wiki.back_to_grid)}</Button>
            <Button type="button" onClick={() => void detail.refetch()}>{t(($) => $.common.reload)}</Button>
          </div>
        }
      />
    );
  }

  const concept = detail.data;
  const canEdit = concept.status === "active" || concept.status === "proposed";
  const relatedOptions = concepts.filter((candidate) => candidate.concept_id !== concept.concept_id);
  const samples = concept.samples;

  const startEditing = () => {
    setTitle(concept.title);
    setCategory(concept.category);
    setDefinition(concept.definition);
    setScenarios(concept.scenarios.join("\n"));
    setRelated(concept.related_concepts);
    setEditing(true);
  };

  const selectRelated = (id: string) => {
    onSelectConcept(id);
    onFocusChange({ view: "wiki", concept: id, item: undefined });
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    update.mutate({
      title: title.trim(),
      category,
      definition: definition.trim(),
      scenarios: scenarios.split("\n").map((scenario) => scenario.trim()).filter((scenario) => scenario.length > 0),
      related_concepts: related,
    });
  };

  return (
    <div className="max-w-4xl">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="mb-2 inline-flex items-center gap-1 text-caption text-muted-foreground outline-none hover:text-foreground focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className="size-3 rotate-180" /> {t(($) => $.wiki.concept_wiki)}
          </button>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-title-lg font-semibold tracking-tight text-balance">{concept.title}</h2>
            {concept.status !== "active" ? <Badge variant="outline">{statusLabel(concept.status)}</Badge> : null}
          </div>
          <p className="mt-1 text-caption text-muted-foreground">{concept.category}</p>
        </div>
        {canEdit ? (
          editing ? (
            <Button type="button" variant="outline" onClick={() => setEditing(false)} disabled={update.isPending}>
              <X /> {t(($) => $.wiki.cancel_edit)}
            </Button>
          ) : (
            <Button type="button" variant="outline" onClick={startEditing}>
              <Pencil /> {t(($) => $.wiki.edit_concept)}
            </Button>
          )
        ) : concept.status === "rejected" || concept.status === "archived" ? (
          <p className="text-caption text-muted-foreground">{t(($) => $.wiki.only_published_editable)}</p>
        ) : null}
      </div>

      {editing ? (
        <form onSubmit={save} className="mb-8 grid gap-5 rounded-xl border border-border bg-card p-4">
          <div className="grid gap-2">
            <label htmlFor={titleId} className="text-label font-medium">{t(($) => $.wiki.concept_title)}</label>
            <Input id={titleId} required value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          <div className="grid gap-2">
            <label htmlFor={categoryId} className="text-label font-medium">{t(($) => $.wiki.concept_category)}</label>
            <Input id={categoryId} required value={category} onChange={(event) => setCategory(event.target.value)} />
          </div>
          <div className="grid gap-2">
            <label htmlFor={definitionId} className="text-label font-medium">{t(($) => $.wiki.definition)}</label>
            <Textarea id={definitionId} value={definition} onChange={(event) => setDefinition(event.target.value)} className="min-h-28 leading-7" />
          </div>
          <div className="grid gap-2">
            <label htmlFor={scenariosId} className="text-label font-medium">{t(($) => $.wiki.scenarios_label)}</label>
            <Textarea id={scenariosId} value={scenarios} onChange={(event) => setScenarios(event.target.value)} className="min-h-28 leading-7" />
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-label font-medium">{t(($) => $.wiki.related_concepts)}</legend>
            <div className="flex flex-wrap gap-2">
              {relatedOptions.map((candidate) => {
                const selected = related.includes(candidate.concept_id);
                return (
                  <Button
                    key={candidate.concept_id}
                    type="button"
                    size="xs"
                    variant={selected ? "brandSubtle" : "outline"}
                    aria-pressed={selected}
                    onClick={() => setRelated((current) =>
                      selected
                        ? current.filter((id) => id !== candidate.concept_id)
                        : [...current, candidate.concept_id],
                    )}
                  >
                    <Link2 /> {candidate.title}
                  </Button>
                );
              })}
            </div>
            {!relatedOptions.length ? <p className="text-caption text-muted-foreground">{t(($) => $.wiki.no_related_options)}</p> : null}
          </fieldset>
          {update.isError ? (
            <p className="text-body text-destructive" role="alert">{inspirationErrorMessage(update.error, t(($) => $.wiki.concept_save_failed), t(($) => $.common.admin_required))}</p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            {isAdmin ? (
              <Button
                type="button"
                variant="ghost"
                className="mr-auto text-destructive"
                disabled={update.isPending}
                onClick={() => update.mutate({ status: "archived" })}
              >
                {t(($) => $.wiki.archive_concept)}
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={() => setEditing(false)} disabled={update.isPending}>{t(($) => $.common.cancel)}</Button>
            <Button type="submit" disabled={update.isPending}>
              {update.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Save />}
              {update.isPending ? t(($) => $.wiki.saving) : t(($) => $.wiki.save_concept)}
            </Button>
          </div>
        </form>
      ) : (
        <>
          <section className="mb-7">
            <h3 className="mb-2 text-label font-medium">{t(($) => $.wiki.definition)}</h3>
            <p className="max-w-[68ch] text-body leading-7 text-pretty whitespace-pre-wrap">
              {concept.definition || t(($) => $.wiki.empty_definition)}
            </p>
          </section>
          <section className="mb-7">
            <h3 className="mb-2 text-label font-medium">{t(($) => $.wiki.scenarios)}</h3>
            {concept.scenarios.length ? (
              <ul className="max-w-[68ch] space-y-2">
                {concept.scenarios.map((scenario, index) => (
                  <li key={`${index}-${scenario}`} className="flex gap-2.5 text-body leading-6 text-muted-foreground">
                    <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-brand" aria-hidden="true" />
                    <span>{scenario}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-body text-muted-foreground">{t(($) => $.wiki.no_scenarios)}</p>
            )}
          </section>
          {concept.related_concepts.length ? (
            <section className="mb-8">
              <h3 className="mb-2 text-label font-medium">{t(($) => $.wiki.related_concepts)}</h3>
              <div className="flex flex-wrap gap-2">
                {concept.related_concepts.map((id) => {
                  const target = concepts.find((candidate) => candidate.concept_id === id);
                  return (
                    <Button key={id} type="button" size="xs" variant="outline" onClick={() => selectRelated(id)}>
                      <Link2 /> {target?.title ?? t(($) => $.wiki.unknown_concept)}
                    </Button>
                  );
                })}
              </div>
            </section>
          ) : null}
        </>
      )}

      <section>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-label font-medium">{t(($) => $.wiki.real_samples)} <span className="ml-1 tabular-nums text-muted-foreground">{samples.length}</span></h3>
          {canEdit ? (
            <Button type="button" size="sm" variant="outline" onClick={() => setMountOpen(true)}>
              <Plus /> {isAdmin ? t(($) => $.wiki.mount_sample) : t(($) => $.wiki.request_mount_sample)}
            </Button>
          ) : null}
        </div>
        {samples.length ? (
          <div className="space-y-3">
            {samples.map((sample) => (
              <SampleRow
                key={`${sample.item_key}-${sample.requested_at}`}
                workspaceId={workspaceId}
                concept={concept}
                sample={sample}
                isAdmin={isAdmin}
                onNotice={onNotice}
                onFocusChange={onFocusChange}
              />
            ))}
          </div>
        ) : (
          <EmptyState
            title={t(($) => $.wiki.no_samples_title)}
            description={t(($) => $.wiki.no_samples_description)}
            action={canEdit ? (
              <Button type="button" onClick={() => setMountOpen(true)}>
                <Plus /> {isAdmin ? t(($) => $.wiki.mount_sample) : t(($) => $.wiki.request_mount_sample)}
              </Button>
            ) : undefined}
          />
        )}
      </section>
      {mountOpen ? (
        <MountDialog
          workspaceId={workspaceId}
          concept={concept}
          isAdmin={isAdmin}
          onClose={() => setMountOpen(false)}
          onNotice={onNotice}
        />
      ) : null}
    </div>
  );
}

function CreateConceptDialog({
  categories,
  isAdmin,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  categories: InspirationCategory[];
  isAdmin: boolean;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (input: InspirationConceptInput) => void;
}) {
  const { t } = useT("inspiration");
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState(categories[0]?.path ?? "");
  const [definition, setDefinition] = useState("");
  const [reason, setReason] = useState("");
  const titleId = useId();
  const categoryId = useId();
  const definitionId = useId();
  const reasonId = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || !category || pending) return;
    const trimmedDefinition = definition.trim();
    const trimmedReason = reason.trim();
    onSubmit({
      concept_id: crypto.randomUUID(),
      title: trimmedTitle,
      category,
      ...(trimmedDefinition ? { definition: trimmedDefinition } : {}),
      ...(!isAdmin ? { status: "proposed" as const } : {}),
      ...(!isAdmin && trimmedReason ? { reason: trimmedReason } : {}),
    });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isAdmin ? t(($) => $.wiki.create_concept) : t(($) => $.wiki.propose_concept)}</DialogTitle>
          <DialogDescription>
            {isAdmin ? t(($) => $.wiki.create_concept_description) : t(($) => $.wiki.propose_concept_description)}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-4">
          <div className="grid gap-2">
            <label htmlFor={titleId} className="text-label font-medium">{t(($) => $.wiki.concept_title)}</label>
            <Input id={titleId} autoFocus required value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          <div className="grid gap-2">
            <label htmlFor={categoryId} className="text-label font-medium">{t(($) => $.wiki.concept_category)}</label>
            <select
              id={categoryId}
              required
              value={category}
              onChange={(event) => setCategory(event.target.value)}
              className="h-9 rounded-md border border-input bg-background px-3 text-body text-foreground outline-none focus-visible:border-ring focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <option value="" disabled>{t(($) => $.wiki.select_category)}</option>
              {categories.map((entry) => <option key={entry.id} value={entry.path}>{entry.path}</option>)}
            </select>
          </div>
          <div className="grid gap-2">
            <label htmlFor={definitionId} className="text-label font-medium">{t(($) => $.wiki.definition)}</label>
            <Textarea id={definitionId} value={definition} onChange={(event) => setDefinition(event.target.value)} className="min-h-24 leading-6" />
          </div>
          {!isAdmin && (
            <div className="grid gap-2">
              <label htmlFor={reasonId} className="text-label font-medium">{t(($) => $.wiki.proposal_reason)}</label>
              <Textarea id={reasonId} value={reason} onChange={(event) => setReason(event.target.value)} className="min-h-20 leading-6" />
            </div>
          )}
          {error ? <p role="alert" className="text-body text-destructive">{inspirationErrorMessage(error, t(($) => $.wiki.concept_create_failed), t(($) => $.common.admin_required))}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>{t(($) => $.common.cancel)}</Button>
            <Button type="submit" disabled={pending || !title.trim() || !category}>
              {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Plus />}
              {pending ? t(($) => $.common.submitting) : isAdmin ? t(($) => $.wiki.create_concept) : t(($) => $.wiki.propose_concept)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CreateCategoryDialog({
  pending,
  error,
  onClose,
  onSubmit,
}: {
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onSubmit: (path: string) => void;
}) {
  const { t } = useT("inspiration");
  const [path, setPath] = useState("");
  const pathId = useId();
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(($) => $.wiki.create_category)}</DialogTitle>
          <DialogDescription>{t(($) => $.wiki.create_category_description)}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = path.trim();
            if (trimmed && !pending) onSubmit(trimmed);
          }}
        >
          <div className="grid gap-2">
            <label htmlFor={pathId} className="text-label font-medium">{t(($) => $.wiki.category_path)}</label>
            <Input id={pathId} autoFocus required value={path} onChange={(event) => setPath(event.target.value)} />
          </div>
          {error ? <p role="alert" className="text-body text-destructive">{inspirationErrorMessage(error, t(($) => $.wiki.category_create_failed), t(($) => $.common.admin_required))}</p> : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={pending}>{t(($) => $.common.cancel)}</Button>
            <Button type="submit" disabled={pending || !path.trim()}>
              {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Plus />}
              {pending ? t(($) => $.common.submitting) : t(($) => $.wiki.create_category)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function InspirationWiki({
  workspaceId,
  categories,
  concepts,
  isAdmin,
  selectedConceptId,
  onSelectConcept,
  onFocusChange,
}: {
  workspaceId: string;
  categories: InspirationCategory[];
  concepts: InspirationConceptSummary[];
  isAdmin: boolean;
  selectedConceptId: string | null;
  onSelectConcept: (id: string | null) => void;
  onFocusChange: (focus: Partial<InspirationFocus>) => void;
}) {
  const { t } = useT("inspiration");
  const queryClient = useQueryClient();
  const selectedSummary = concepts.find((concept) => concept.concept_id === selectedConceptId);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(selectedSummary?.category ?? null);
  const [showGrid, setShowGrid] = useState(selectedConceptId === null);
  const [notice, setNotice] = useState<Notice>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const undo = useInspirationUndo(workspaceId, {
    onSuccess: () => {
      onSelectConcept(null);
      onFocusChange({ view: "wiki", concept: undefined, item: undefined });
      toast.success(t(($) => $.review.undo_success));
    },
    onError: (error) => toast.error(inspirationErrorMessage(error, t(($) => $.review.undo_failed), t(($) => $.common.admin_required))),
  });
  const create = useMutation({
    mutationFn: (input: InspirationConceptInput) => api.createInspirationConcept(workspaceId, input),
    onSuccess: async (operation, input) => {
      setCreateOpen(false);
      setShowGrid(false);
      onSelectConcept(input.concept_id);
      onFocusChange({ view: "wiki", category: input.category, concept: input.concept_id, item: undefined });
      const message = t(($) => $.wiki.operation_success_named, {
        action: isAdmin ? t(($) => $.wiki.concept_created_action) : t(($) => $.wiki.concept_proposed_action),
        title: input.title,
      });
      setNotice({ kind: "success", message });
      toast.success(message, {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => {
      const message = inspirationErrorMessage(error, t(($) => $.wiki.concept_create_failed), t(($) => $.common.admin_required));
      setNotice({ kind: "error", message });
      toast.error(message);
    },
  });

  const createCategory = useMutation({
    mutationFn: (path: string) => api.createInspirationCategory(workspaceId, { path }),
    onSuccess: async (operation, input) => {
      setCategoryOpen(false);
      setSelectedCategory(input);
      setShowGrid(true);
      const message = t(($) => $.wiki.operation_success_named, {
        action: t(($) => $.wiki.category_created_action),
        title: input,
      });
      setNotice({ kind: "success", message });
      toast.success(message, {
        action: { label: t(($) => $.common.undo), onClick: () => undo.mutate(operation.operation_id) },
      });
      await queryClient.invalidateQueries({ queryKey: inspirationKeys.all(workspaceId) });
    },
    onError: (error) => {
      const message = inspirationErrorMessage(error, t(($) => $.wiki.category_create_failed), t(($) => $.common.admin_required));
      setNotice({ kind: "error", message });
      toast.error(message);
    },
  });

  const selectedPropCategory = selectedSummary?.category;
  useEffect(() => {
    setShowGrid(selectedConceptId === null);
    if (selectedPropCategory) setSelectedCategory(selectedPropCategory);
  }, [selectedConceptId, selectedPropCategory]);

  const selectCategory = (path: string | null) => {
    setSelectedCategory(path);
    setShowGrid(true);
    setNotice(null);
    onFocusChange({ view: "wiki", category: path ?? undefined, concept: undefined, item: undefined });
  };

  const selectConcept = (concept: InspirationConceptSummary) => {
    setSelectedCategory(concept.category);
    setShowGrid(false);
    setNotice(null);
    onSelectConcept(concept.concept_id);
    onFocusChange({ view: "wiki", category: concept.category, concept: concept.concept_id, item: undefined });
  };

  const activeConceptId = showGrid ? null : selectedConceptId;

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="min-w-0 rounded-xl border border-border bg-card/50 p-2 lg:self-start lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mb-2 w-full justify-start"
          disabled={categories.length === 0}
          onClick={() => setCreateOpen(true)}
        >
          <Plus aria-hidden /> {isAdmin ? t(($) => $.wiki.create_concept) : t(($) => $.wiki.propose_concept)}
        </Button>
        {isAdmin ? (
          <Button type="button" size="sm" variant="ghost" className="mb-2 w-full justify-start" onClick={() => setCategoryOpen(true)}>
            <Folder aria-hidden /> {t(($) => $.wiki.create_category)}
          </Button>
        ) : null}
        <ConceptTree
          categories={categories}
          concepts={concepts}
          selectedCategory={selectedCategory}
          selectedConceptId={activeConceptId}
          onSelectCategory={selectCategory}
          onSelectConcept={selectConcept}
        />
      </aside>
      <main className="min-w-0">
        <OperationNotice notice={notice} />
        {activeConceptId ? (
          <ConceptDetail
            key={activeConceptId}
            workspaceId={workspaceId}
            conceptId={activeConceptId}
            concepts={concepts}
            isAdmin={isAdmin}
            onBack={() => selectCategory(selectedSummary?.category ?? selectedCategory)}
            onSelectConcept={(id) => {
              const target = concepts.find((concept) => concept.concept_id === id);
              if (target) selectConcept(target);
              else {
                setNotice(null);
                onSelectConcept(id);
                onFocusChange({ view: "wiki", concept: id, item: undefined });
              }
            }}
            onFocusChange={onFocusChange}
            onNotice={setNotice}
            onArchive={() => {
              setShowGrid(true);
              onSelectConcept(null);
              onFocusChange({ view: "wiki", category: selectedSummary?.category ?? selectedCategory ?? undefined, concept: undefined, item: undefined });
            }}
          />
        ) : (
          <ConceptGrid
            categories={categories}
            concepts={concepts}
            selectedCategory={selectedCategory}
            onSelectConcept={selectConcept}
          />
        )}
      </main>
      {categoryOpen ? (
        <CreateCategoryDialog
          pending={createCategory.isPending}
          error={createCategory.error}
          onClose={() => setCategoryOpen(false)}
          onSubmit={createCategory.mutate}
        />
      ) : null}
      {createOpen ? (
        <CreateConceptDialog
          categories={categories}
          isAdmin={isAdmin}
          pending={create.isPending}
          error={create.error}
          onClose={() => setCreateOpen(false)}
          onSubmit={create.mutate}
        />
      ) : null}
    </div>
  );
}
