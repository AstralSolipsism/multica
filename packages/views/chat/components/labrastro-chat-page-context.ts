"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { projectWikiTreeOptions } from "@multica/core/projects/queries";
import type { MentionItem } from "../../editor/extensions/mention-suggestion";
import { formatWikiMentionId } from "../../projects/components/wiki/labrastro-wiki-link";

export type LabrastroExtraContextRoute = { type: "wiki"; id: string; pageSlug?: string };

export function parseLabrastroContextRoute(
  pathname: string,
  searchParams: URLSearchParams,
): LabrastroExtraContextRoute | null {
  if (searchParams.get("tab") !== "wiki") return null;
  const [, workspace, scope, project, ...rest] = pathname.split("/");
  if (!workspace || scope !== "projects" || !project || rest.length) return null;
  const page = searchParams.get("page")?.trim();
  return { type: "wiki", id: decodeURIComponent(project), ...(page && { pageSlug: page }) };
}

export function useLabrastroChatPageContext(
  wsId: string,
  route: { type: string; id: string; pageSlug?: string } | null,
  enabled: boolean,
  projectTitle?: string,
): MentionItem | null {
  const isWiki = route?.type === "wiki";

  const { data: wikiTree } = useQuery({
    ...projectWikiTreeOptions(wsId, isWiki ? route.id : "", true),
    enabled: enabled && isWiki && Boolean(wsId && route.id),
    retry: false,
    refetchOnWindowFocus: (query) => query.state.status !== "error",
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

    return null;
  }, [isWiki, route, wikiTree, projectTitle]);
}
