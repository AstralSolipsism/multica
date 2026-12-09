"use client";

import type { ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";
import { BookOpen } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import {
  projectEngineeringConfigOptions,
  projectWikiTreeOptions,
} from "@multica/core/projects/queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { AppLink } from "../../navigation";
import { wikiAnchorHref } from "./engineering-baseline-issue-links";
import {
  parseWikiMentionHref,
  parseWikiMentionId,
  type WikiMentionRef,
} from "./labrastro-wiki-link";

export interface WikiPageMentionCardProps extends WikiMentionRef {
  fallbackLabel?: string;
}

/**
 * Navigable baseline Wiki chip for `mention://wiki/<projectId>/<pageSlug>[#<section>]`
 * and pasted in-app Wiki URLs. Matches DocMentionCard / ProjectMentionCard sizing,
 * typography and a11y contracts; silently falls back to `fallbackLabel || pageSlug`
 * when the project is inaccessible, engineering is disabled, a refresh fails, or the
 * page is missing.
 */
export function WikiPageMentionCard({
  projectId,
  pageSlug,
  sectionAnchor,
  threadId,
  fallbackLabel,
}: WikiPageMentionCardProps) {
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const hasTarget = Boolean(wsId && projectId);
  const configQuery = useQuery({
    ...projectEngineeringConfigOptions(wsId, projectId),
    enabled: hasTarget,
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status !== "error",
  });
  const engineeringEnabled =
    configQuery.isSuccess && configQuery.data?.engineering.enabled === true;
  const treeQuery = useQuery({
    ...projectWikiTreeOptions(wsId, projectId, Boolean(sectionAnchor)),
    enabled: hasTarget && engineeringEnabled,
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status !== "error",
  });

  const tree =
    engineeringEnabled && treeQuery.isSuccess ? treeQuery.data : undefined;
  const page = tree?.pages.find((item) => item.slug === pageSlug);
  const pageTitle = page?.title.trim();
  const sectionTitle =
    sectionAnchor && page
      ? page.sections.find((section) => section.anchor === sectionAnchor)?.title.trim()
      : undefined;
  const resolvedTitle = pageTitle
    ? sectionTitle
      ? `${pageTitle} § ${sectionTitle}`
      : pageTitle
    : undefined;
  const displayTitle = resolvedTitle || fallbackLabel || pageSlug;
  const isActive = Boolean(page && !page.archivedAt);

  return (
    <AppLink
      href={wikiAnchorHref(
        paths.projectDetail(projectId),
        pageSlug,
        sectionAnchor,
        threadId,
      )}
      newTabTitle={displayTitle}
      className="wiki-mention align-middle"
    >
      <span className="wiki-chip mx-0.5 inline-flex min-w-0 max-w-[min(18rem,100%)] cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-caption transition-colors hover:bg-accent">
        <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span
          className={cn(
            "min-w-0 truncate",
            isActive ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {displayTitle}
        </span>
      </span>
    </AppLink>
  );
}

/** Shield surrounding click handlers (e.g. collapsed-comment expanders) from chip clicks. */
function WikiMentionChipLink(props: WikiPageMentionCardProps) {
  return (
    <span className="inline align-middle" onClick={(e) => e.stopPropagation()}>
      <WikiPageMentionCard {...props} />
    </span>
  );
}

/** Thin plug for TipTap MentionView when `node.attrs.type === "wiki"`. */
export function WikiMentionCardById({
  id,
  fallbackLabel,
}: {
  id: string;
  fallbackLabel?: string;
}) {
  const ref = parseWikiMentionId(id);
  if (!ref) return <span className="mention">{fallbackLabel ?? id}</span>;
  return <WikiPageMentionCard {...ref} fallbackLabel={fallbackLabel} />;
}

/** Thin plug for RichLink handling `mention://wiki/...` links. */
export function tryRenderWikiMention(
  href: string | undefined,
  label: string | undefined,
): ReactElement | null {
  const ref = parseWikiMentionHref(href);
  if (!ref) return null;
  return <WikiMentionChipLink {...ref} fallbackLabel={label} />;
}

/** Thin plug for RichLink rendering a parsed bare Wiki entity link. */
export function renderWikiMentionChip(ref: WikiMentionRef): ReactElement {
  return (
    <WikiMentionChipLink
      projectId={ref.projectId}
      pageSlug={ref.pageSlug}
      sectionAnchor={ref.sectionAnchor}
      threadId={ref.threadId}
    />
  );
}

/** Thin plug row renderer for `item.type === "wiki"` inside MentionList. */
export function WikiMentionRow({
  item,
  selected,
  onSelect,
  buttonRef,
}: {
  item: { label: string; description?: string };
  selected: boolean;
  onSelect: () => void;
  buttonRef: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      type="button"
      ref={buttonRef}
      className={`flex w-full items-center gap-2.5 px-3 py-2 text-left text-caption transition-colors ${
        selected ? "bg-accent" : "hover:bg-accent/50"
      }`}
      onClick={onSelect}
    >
      <span className="flex h-7 w-7 shrink-0 items-center justify-center">
        <BookOpen className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-foreground">{item.label}</span>
        {item.description && (
          <span className="block truncate text-muted-foreground">{item.description}</span>
        )}
      </span>
    </button>
  );
}
