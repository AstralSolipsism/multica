"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { docTreeOptions } from "@multica/core/docs";
import { projectWikiTreeOptions } from "@multica/core/projects/queries";
import type { MentionItem } from "../../editor/extensions/mention-suggestion";
import { formatWikiMentionId } from "../../projects/components/wiki/labrastro-wiki-link";

export type LabrastroExtraContextRoute =
  | { type: "wiki"; id: string; pageSlug?: string }
  | { type: "doc"; id: string };

/** Parse project baseline Wiki (`?tab=wiki`) and Doc detail routes for chat current-page context. */
export function parseLabrastroContextRoute(
  pathname: string,
  searchParams: URLSearchParams,
): LabrastroExtraContextRoute | null {
  const projectMatch = pathname.match(/^\/[^/]+\/projects\/([^/]+)$/);
  if (projectMatch?.[1] && searchParams.get("tab") === "wiki") {
    const page = searchParams.get("page")?.trim();
    return {
      type: "wiki",
      id: decodeURIComponent(projectMatch[1]),
      ...(page ? { pageSlug: page } : {}),
    };
  }

  const docMatch = pathname.match(/^\/[^/]+\/docs\/([^/]+)$/);
  if (docMatch?.[1] && docMatch[1] !== "folders") {
    return { type: "doc", id: decodeURIComponent(docMatch[1]) };
  }

  return null;
}

/** Resolve the current baseline Wiki page or Doc page as a `group: "current"` chat context item. */
export function useLabrastroChatPageContext(
  wsId: string,
  route: { type: string; id: string; pageSlug?: string } | null,
  enabled: boolean,
  projectTitle?: string,
): MentionItem | null {
  const isWiki = route?.type === "wiki";
  const isDoc = route?.type === "doc";

  const { data: wikiTree } = useQuery({
    ...projectWikiTreeOptions(wsId, isWiki ? route.id : "", true),
    enabled: enabled && isWiki && Boolean(wsId && route.id),
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status !== "error",
  });

  const { data: docTree } = useQuery({
    ...docTreeOptions(wsId),
    enabled: enabled && isDoc && Boolean(wsId),
    retry: false,
  });

  return useMemo(() => {
    if (isWiki && route && wikiTree?.pages) {
      const target = route.pageSlug
        ? wikiTree.pages.find((page) => page.slug === route.pageSlug)
        : wikiTree.pages.find((page) => page.archivedAt === null);
      if (!target) return null;
      return {
        id: formatWikiMentionId(route.id, target.slug),
        label: target.title || target.slug,
        type: "wiki",
        description: projectTitle || undefined,
        group: "current",
      };
    }

    if (isDoc && route && docTree?.docs) {
      const doc = docTree.docs.find((item) => item.id === route.id);
      if (!doc) return null;
      return {
        id: doc.id,
        label: doc.title || doc.id,
        type: "doc",
        group: "current",
      };
    }

    return null;
  }, [isWiki, isDoc, route, wikiTree, docTree, projectTitle]);
}
