"use client";

import { useCallback, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  api,
  inspirationKeys,
  type InspirationCard,
  type InspirationCategory,
  type InspirationPurpose,
} from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { EmptyContent } from "@multica/ui/components/ui/empty";
import { Input } from "@multica/ui/components/ui/input";
import {
  AlertCircle,
  ChevronRight,
  ImageIcon,
  ListChecks,
  Play,
  Search,
  Sparkles,
  X,
} from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { useDebouncedValue } from "../common/use-debounced-value";
import type { InspirationFocus } from "./types";
import { InspirationCover, PlatformBadge } from "./item-cover";
import { useInspirationPlayer } from "./player";
import { formatInspirationDuration, inspirationItemAtAnchor } from "./format";
import { inspirationErrorMessage } from "./errors";
import { InspirationCategoryTags, inspirationCategoryName } from "./category-tags";
import { InspirationPurposeFilter, InspirationPurposeMarks } from "./purpose-tags";

type ContentFilter = "all" | "video" | "post";

function TreeCount({
  value,
  visible,
  loading,
  selected,
  locale,
}: {
  value?: number;
  visible: boolean;
  loading: boolean;
  selected: boolean;
  locale: string;
}) {
  if (!visible) return null;
  if (loading) return <span className="ml-auto block h-2.5 w-[18px] shrink-0 rounded-full bg-muted" aria-hidden="true" />;
  if (value === undefined) return null;
  return (
    <span className={cn(
      "ml-auto min-w-7 shrink-0 text-right text-caption tabular-nums text-muted-foreground",
      selected && "text-foreground",
      value === 0 && !selected && "text-faint-foreground",
    )}>
      {value.toLocaleString(locale)}
    </span>
  );
}

export function InspirationGallery({
  workspaceId,
  categories,
  isAdmin,
  onOpenReview,
  onFocusChange,
}: {
  workspaceId: string;
  categories: InspirationCategory[];
  isAdmin: boolean;
  onOpenReview: () => void;
  onFocusChange: (focus: Partial<InspirationFocus>) => void;
}) {
  const { t, i18n } = useT("inspiration");
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [contentType, setContentType] = useState<ContentFilter>("all");
  const [purpose, setPurpose] = useState<InspirationPurpose>();
  const hasFilters = contentType !== "all" || purpose !== undefined;
  const clearFilters = () => {
    setContentType("all");
    setPurpose(undefined);
  };
  const [search, setSearch] = useState("");
  const clearSearch = () => setSearch("");
  const debouncedQuery = useDebouncedValue(search, 300).trim();
  const query = search.trim();
  const { openItem } = useInspirationPlayer();
  const itemsQuery = useInfiniteQuery({
    queryKey: [...inspirationKeys.gallery(workspaceId), selectedCategory, contentType, purpose, query],
    queryFn: ({ signal, pageParam }) => api.listInspirationItems(workspaceId, {
      category: selectedCategory ?? undefined,
      content_type: contentType === "all" ? undefined : contentType,
      purpose,
      q: query || undefined,
      limit: 40,
      offset: pageParam,
      signal,
    }),
    enabled: query === "" || query === debouncedQuery,
    initialPageParam: 0,
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((count, page) => count + page.items.length, 0);
      return loaded < lastPage.total ? loaded : undefined;
    },
  });
  const statusQuery = useQuery({
    queryKey: inspirationKeys.status(workspaceId),
    queryFn: () => api.getInspirationStatus(workspaceId),
    enabled: isAdmin,
  });
  const selectCategory = useCallback((category: string | null) => {
    setSelectedCategory(category);
    onFocusChange({ view: "gallery", category: category ?? undefined, item: undefined });
  }, [onFocusChange]);
  const countPage = itemsQuery.data?.pages[0];
  const hasFallbackCounts = categories.every((category) => category.item_count !== undefined);
  const countsLoaded = countPage?.all_total !== undefined
    && (countPage.category_counts !== undefined || hasFallbackCounts);
  const showCounts = !itemsQuery.isError && (itemsQuery.isPending || countsLoaded);

  const categoryTree = useMemo(() => {
    const children = (parent: InspirationCategory | null): InspirationCategory[] => categories.filter(
      (category) => parent
        ? category.parent === parent.id || category.parent === parent.path
        : !category.parent,
    );
    const renderNodes = (parent: InspirationCategory | null, depth = 0): React.ReactNode => children(parent).map(
      (category) => (
        <li key={category.id}>
          <button
            type="button"
            aria-current={selectedCategory === category.path ? "page" : undefined}
            onClick={() => selectCategory(category.path)}
            className={cn(
              "flex min-h-9 w-full items-center gap-2 rounded-md px-3 text-left text-body text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selectedCategory === category.path && "bg-card font-medium text-foreground shadow-surface",
            )}
            style={{ paddingLeft: `${12 + depth * 18}px` }}
          >
            {depth === 0 ? (
              <span
                className="size-2 shrink-0 rounded-sm"
                style={{ backgroundColor: `hsl(${category.hue} 45% 52%)` }}
                aria-hidden="true"
              />
            ) : <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
            <span className="min-w-0 flex-1 truncate">{inspirationCategoryName(category.path)}</span>
            <TreeCount
              value={countPage?.category_counts?.[category.path] ?? category.item_count}
              visible={showCounts}
              loading={itemsQuery.isPending}
              selected={selectedCategory === category.path}
              locale={i18n.language}
            />
          </button>
          {children(category).length > 0 ? <ul>{renderNodes(category, depth + 1)}</ul> : null}
        </li>
      ),
    );
    return renderNodes(null);
  }, [categories, countPage, i18n.language, itemsQuery.isPending, selectedCategory, selectCategory, showCounts]);

  const currentCategory = categories.find((category) => category.path === selectedCategory);
  // Keep server offsets intact if an optimistic edit removes a card from this filter.
  const items = itemsQuery.data?.pages.flatMap((page) =>
    purpose ? page.items.filter((item) => item.purposes.includes(purpose)) : page.items,
  ) ?? [];

  return (
    <div className="grid min-h-0 flex-1 md:grid-cols-[220px_minmax(0,1fr)]">
      <aside className="max-md:max-h-52 max-md:overflow-auto max-md:border-b md:border-r md:border-border" aria-label={t(($) => $.gallery.categories_label)}>
        <nav className="p-3">
          <div className="px-3 pb-2 pt-1 text-label text-muted-foreground">{t(($) => $.gallery.categories)}</div>
          <ul className="space-y-0.5">
            <li>
              <button
                type="button"
                aria-current={selectedCategory === null ? "page" : undefined}
                onClick={() => selectCategory(null)}
                className={cn(
                  "flex min-h-9 w-full items-center rounded-md px-3 text-left text-body text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selectedCategory === null && "bg-card font-medium text-foreground shadow-surface",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{t(($) => $.gallery.all)}</span>
                <TreeCount
                  value={countPage?.all_total}
                  visible={showCounts}
                  loading={itemsQuery.isPending}
                  selected={selectedCategory === null}
                  locale={i18n.language}
                />
              </button>
            </li>
            <li aria-hidden="true" className="mx-3 my-1.5 border-t border-border" />
            {categoryTree}
          </ul>
        </nav>
      </aside>

      <section className="min-w-0 p-4 sm:p-6" aria-labelledby="inspiration-gallery-title">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="mb-1 flex items-center gap-1 text-caption text-muted-foreground">
              <span>{t(($) => $.gallery.domain_gallery)}</span>
              {currentCategory ? <><ChevronRight className="size-3" aria-hidden="true" /><span>{inspirationCategoryName(currentCategory.path)}</span></> : null}
            </div>
            <h2 id="inspiration-gallery-title" className="text-title font-semibold tracking-[-0.02em]">
              {currentCategory ? inspirationCategoryName(currentCategory.path) : t(($) => $.gallery.all)}
            </h2>
          </div>
          <div className="relative min-w-48 flex-1 max-sm:basis-full sm:max-w-xs" role="search">
            <Search className="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" aria-hidden="true" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className={cn("pl-8", search && "pr-8")}
              placeholder={t(($) => $.wiki.search_placeholder)}
              aria-label={t(($) => $.wiki.search_label)}
              autoComplete="off"
            />
            {search ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                className="absolute right-1 top-1/2 -translate-y-1/2"
                onClick={clearSearch}
                aria-label={t(($) => $.gallery.clear_search)}
              >
                <X aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>
        <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="flex shrink-0 gap-2 max-sm:w-full" role="group" aria-label={t(($) => $.gallery.content_type_label)}>
            {([
              ["all", t(($) => $.gallery.filter_all)],
              ["video", t(($) => $.gallery.filter_video)],
              ["post", t(($) => $.gallery.filter_post)],
            ] as const).map(([value, label]) => (
              <Button
                key={value}
                type="button"
                size="sm"
                variant={contentType === value ? "brand" : "outline"}
                className="min-h-8 max-sm:h-auto max-sm:flex-1 max-sm:whitespace-normal max-sm:px-1.5 max-sm:py-1"
                aria-pressed={contentType === value}
                onClick={() => setContentType(value)}
              >
                {label}
              </Button>
            ))}
          </div>
          <span aria-hidden className="h-5 w-px bg-border max-sm:hidden" />
          <InspirationPurposeFilter
            value={purpose}
            onChange={setPurpose}
            counts={countPage?.purpose_counts}
            loading={itemsQuery.isPending}
          />
          {hasFilters && (
            <Button type="button" size="xs" variant="ghost" className="text-muted-foreground sm:ml-auto" onClick={clearFilters}>
              <X aria-hidden />{t(($) => $.gallery.clear_filter)}
            </Button>
          )}
        </div>

        {isAdmin && (statusQuery.data?.review_pending_total ?? 0) > 0 ? (
          <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border bg-card px-3 py-3 text-body text-muted-foreground">
            <ListChecks className="size-4 text-brand" aria-hidden="true" />
            <span>{t(($) => $.gallery.review_notice, { count: statusQuery.data?.review_pending_total ?? 0 })}</span>
            <Button type="button" size="xs" variant="outline" className="ml-auto" onClick={onOpenReview}>{t(($) => $.gallery.open_review)}</Button>
          </div>
        ) : null}

        {itemsQuery.isPending ? <GallerySkeleton /> : null}
        {itemsQuery.isError ? (
          <GalleryMessage
            icon={AlertCircle}
            title={t(($) => $.gallery.load_failed_title)}
            description={inspirationErrorMessage(itemsQuery.error, t(($) => $.gallery.load_failed_description), t(($) => $.common.admin_required))}
            action={<Button type="button" onClick={() => void itemsQuery.refetch()}>{t(($) => $.common.reload)}</Button>}
          />
        ) : null}
        {!itemsQuery.isPending && !itemsQuery.isError && items.length === 0 ? (
          <GalleryMessage
            icon={Sparkles}
            title={selectedCategory && !search && !hasFilters ? t(($) => $.gallery.empty_category_title) : t(($) => $.gallery.empty_title)}
            description={search
              ? t(($) => $.wiki.no_matching_items)
              : hasFilters ? t(($) => $.gallery.empty_filtered_description) : t(($) => $.gallery.empty_all_description)}
            action={hasFilters || search ? (
              <EmptyContent className="flex-row flex-wrap justify-center gap-2">
                {hasFilters && (
                  <Button type="button" variant="outline" onClick={clearFilters}>
                    {t(($) => $.gallery.clear_filter)}
                  </Button>
                )}
                {search && (
                  <Button type="button" variant="outline" onClick={clearSearch}>
                    {t(($) => $.gallery.clear_search)}
                  </Button>
                )}
              </EmptyContent>
            ) : undefined}
          />
        ) : null}
        {!itemsQuery.isError && items.length > 0 ? (
          <div className="columns-1 gap-4 sm:columns-2 xl:columns-3 2xl:columns-4">
            {items.map((item, index) => (
              <GalleryCard
                key={item.item_key}
                item={item}
                categories={categories}
                purpose={purpose}
                coverRetryKey={itemsQuery.dataUpdatedAt}
                onOpen={() => {
                  onFocusChange({ view: "gallery", item: item.item_key });
                  const list = items.map(inspirationItemAtAnchor);
                  openItem(list[index]!, { list, autoplay: item.content_type === "video" });
                }}
              />
            ))}
          </div>
        ) : null}
        {itemsQuery.hasNextPage ? (
          <div className="flex justify-center">
            <Button
              type="button"
              variant="outline"
              disabled={itemsQuery.isFetchingNextPage}
              onClick={() => void itemsQuery.fetchNextPage()}
            >
              {t(($) => $.gallery.load_more)}
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function GalleryCard({ item, categories, purpose, coverRetryKey, onOpen }: {
  item: InspirationCard;
  categories: InspirationCategory[];
  purpose: InspirationPurpose | undefined;
  coverRetryKey: number;
  onOpen: () => void;
}) {
  const { t } = useT("inspiration");
  return (
    <article className="mb-4 break-inside-avoid overflow-hidden rounded-xl border border-border bg-card transition-[border-color,box-shadow,translate] duration-150 hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-menu motion-reduce:transform-none motion-reduce:transition-none">
      <button
        type="button"
        className="group block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onOpen}
        aria-label={t(($) => $.gallery.open_item, {
          action: item.content_type === "video" ? t(($) => $.gallery.play_video) : t(($) => $.gallery.view_post),
          title: item.title,
        })}
      >
        <div className="relative">
          <InspirationCover retryKey={coverRetryKey} item={item} sizes="(min-width: 1536px) 22vw, (min-width: 1280px) 28vw, (min-width: 640px) 44vw, 92vw" />
          <PlatformBadge platform={item.platform} className="absolute left-2 top-2 bg-black/70 text-white" />
          {item.content_type === "video" ? (
            <>
              <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none">
                <span className="grid size-11 place-items-center rounded-full bg-white/95 text-black"><Play className="size-4 fill-current" aria-hidden="true" /></span>
              </span>
              {item.slice ? <span className="absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-full bg-black/75 px-2 py-1 text-caption text-white"><Play className="size-3 fill-current" aria-hidden="true" />{formatInspirationDuration(item.slice.start_seconds)}–{formatInspirationDuration(item.slice.end_seconds)}</span> : null}
            </>
          ) : (
            <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-md bg-black/70 px-2 py-0.5 text-caption text-white"><ImageIcon className="size-3" aria-hidden="true" />{t(($) => $.gallery.image_count, { count: item.post?.page_count ?? 1 })}</span>
          )}
        </div>
        <div className="p-3">
          <div className="mb-1.5 flex gap-1.5 overflow-hidden">
            <InspirationCategoryTags paths={item.categories} categories={categories} max={2} />
          </div>
          <h3 className="line-clamp-2 text-body font-semibold leading-snug">{item.title}</h3>
          <p className="mt-1 line-clamp-2 text-body text-muted-foreground">{item.highlight}</p>
          {item.concepts.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {item.concepts.map((concept) => <span key={concept.concept_id} className="rounded-full border border-border bg-background px-2 py-0.5 text-caption text-muted-foreground">{concept.title}</span>)}
            </div>
          ) : null}
          <InspirationPurposeMarks item={item} active={purpose} />
        </div>
      </button>
    </article>
  );
}

function GallerySkeleton() {
  const { t } = useT("inspiration");
  return (
    <div className="columns-1 gap-4 sm:columns-2 xl:columns-3 2xl:columns-4" aria-busy="true" aria-label={t(($) => $.gallery.loading)}>
      {[240, 320, 270, 350, 230, 300].map((height, index) => (
        <div key={index} className="mb-4 break-inside-avoid animate-pulse rounded-xl bg-muted motion-reduce:animate-none" style={{ height }} />
      ))}
    </div>
  );
}

function GalleryMessage({ icon: Icon, title, description, action }: {
  icon: typeof AlertCircle;
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="grid justify-items-center gap-3 px-5 py-16 text-center" role={Icon === AlertCircle ? "alert" : "status"}>
      <Icon className="size-10 stroke-[1.3] text-muted-foreground" aria-hidden="true" />
      <h3 className="text-body font-semibold">{title}</h3>
      <p className="max-w-sm text-body text-muted-foreground">{description}</p>
      {action}
    </div>
  );
}
