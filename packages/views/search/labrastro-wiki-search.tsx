"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CommandBarContext } from "@multica/core/command-bar";
import type { WikiSearchHit, WikiTreePage } from "@multica/core/api";
import { useWorkspacePaths } from "@multica/core/paths";
import {
  projectEngineeringConfigOptions,
  projectWikiSearchOptions,
  projectWikiTreeOptions,
} from "@multica/core/projects/queries";
import { FileSearch, FileText, Hash } from "@multica/ui/icons";
import { plainWikiExcerpt } from "../projects/components/wiki/engineering-baseline-excerpt";
import { useT } from "../i18n";
import { scoreText, type SearchScope } from "./matching";
import { usePalette } from "./palette-context";
import { ObjectRow } from "./result-rows";
import { PaletteGroup, ROW_ICON_CLASS } from "./rows";
import { SEARCH_DEBOUNCE_MS } from "./use-debounced-search";

const BODY_RESULTS_LIMIT = 50;
const SERVER_ONLY_SCORE = 10;

type WikiContext = Extract<CommandBarContext, { kind: "wiki" }>;

export interface WikiPaletteHit {
  key: string;
  pageId: string;
  slug: string;
  title: string;
  kind: "page" | "section" | "body";
  score: number;
  anchor?: string;
  sectionTitle?: string;
  snippet?: string;
  stale?: boolean;
}

export interface WikiSearchModel {
  projectId: string | null;
  hits: WikiPaletteHit[];
  score: number;
  onJump: WikiContext["onJump"] | null;
}

interface WikiBodyResults {
  projectId: string;
  query: string;
  hits: WikiSearchHit[];
}

const NO_BODY_RESULTS: WikiBodyResults = { projectId: "", query: "", hits: [] };

function useWikiBodySearch(
  wsId: string,
  projectId: string | null,
  query: string,
  enabled: boolean,
): WikiBodyResults {
  const queryClient = useQueryClient();
  const [results, setResults] = useState<WikiBodyResults>(NO_BODY_RESULTS);
  const q = enabled && projectId ? query.trim() : "";

  useEffect(() => {
    if (!q || !projectId) {
      setResults(NO_BODY_RESULTS);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void queryClient.fetchQuery(projectWikiSearchOptions(wsId, projectId, q, BODY_RESULTS_LIMIT)).then(
        (data) => {
          if (!cancelled) setResults({ projectId, query: q, hits: data?.results ?? [] });
        },
        () => {
          if (!cancelled) setResults({ projectId, query: q, hits: [] });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId, q, queryClient, wsId]);

  return results;
}

function wikiTargetKey(pageId: string, anchor?: string) {
  return `${pageId}:${anchor ?? ""}`;
}

function localWikiHits(pages: readonly WikiTreePage[], q: string): WikiPaletteHit[] {
  if (!q) return [];
  const hits: WikiPaletteHit[] = [];
  for (const page of pages) {
    if (page.archivedAt !== null) continue;
    const pageScore = Math.max(scoreText(page.title, q), scoreText(page.slug, q));
    if (pageScore > 0) {
      hits.push({
        key: `wiki:${wikiTargetKey(page.id)}`,
        pageId: page.id,
        slug: page.slug,
        title: page.title,
        kind: "page",
        score: pageScore,
      });
    }
    for (const section of page.sections) {
      const score = scoreText(section.title, q);
      if (score <= 0) continue;
      hits.push({
        key: `wiki:${wikiTargetKey(page.id, section.anchor)}`,
        pageId: page.id,
        slug: page.slug,
        title: page.title,
        kind: "section",
        score,
        anchor: section.anchor,
        sectionTitle: section.title,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score);
}

/** Instant tree hits stay fresh; only server-only rows from an older query are stale. */
export function mergeWikiHits(
  local: WikiPaletteHit[],
  server: WikiSearchHit[],
  q: string,
  stale = false,
): WikiPaletteHit[] {
  const fromServer = new Map<string, WikiSearchHit>();
  for (const hit of server) {
    if (hit.match === "body") fromServer.set(wikiTargetKey(hit.pageId, hit.sectionAnchor || undefined), hit);
  }
  const merged = local.map((hit) => {
    const key = wikiTargetKey(hit.pageId, hit.anchor);
    const serverHit = fromServer.get(key);
    fromServer.delete(key);
    const excerpt = !stale && serverHit?.snippet ? plainWikiExcerpt(serverHit.snippet) : "";
    return excerpt ? { ...hit, snippet: excerpt } : hit;
  });
  for (const hit of fromServer.values()) {
    const key = wikiTargetKey(hit.pageId, hit.sectionAnchor || undefined);
    const excerpt = hit.snippet ? plainWikiExcerpt(hit.snippet) : "";
    merged.push({
      key: `wiki:${key}`,
      pageId: hit.pageId,
      slug: hit.slug,
      title: hit.title,
      kind: "body",
      score: Math.max(scoreText(hit.title, q), SERVER_ONLY_SCORE),
      anchor: hit.sectionAnchor || undefined,
      sectionTitle: hit.sectionTitle || undefined,
      ...(excerpt ? { snippet: excerpt } : {}),
      ...(stale ? { stale: true } : {}),
    });
  }
  return merged;
}

export function useWikiSearch(
  wsId: string,
  query: string,
  contexts: readonly CommandBarContext[],
  options: { active: boolean; scope: SearchScope; guest: boolean },
): WikiSearchModel {
  const wikiContext = contexts.find((context): context is WikiContext => context.kind === "wiki");
  const projectContext = contexts.find(
    (context): context is Extract<CommandBarContext, { kind: "project" }> => context.kind === "project",
  );
  const issueContext = contexts.find(
    (context): context is Extract<CommandBarContext, { kind: "issue" }> => context.kind === "issue",
  );
  const projectId = projectContext?.project.id ?? issueContext?.issue.project_id ?? wikiContext?.projectId ?? null;
  const allowed = options.active && options.scope === "all" && !options.guest && !!projectId;
  const config = useQuery({
    ...projectEngineeringConfigOptions(wsId, projectId ?? ""),
    enabled: allowed,
  });
  const q = query.trim();
  const enabled = allowed && config.data?.engineering.enabled === true && !!q;
  const tree = useQuery({
    ...projectWikiTreeOptions(wsId, projectId ?? "", true),
    enabled,
  });
  const needle = q.toLowerCase();
  const local = useMemo(
    () => enabled ? localWikiHits(tree.data?.pages ?? [], needle) : [],
    [enabled, needle, tree.data?.pages],
  );
  const body = useWikiBodySearch(wsId, projectId, q, enabled);
  const bodyMatchesProject = body.projectId === (projectId ?? "");
  const stale = bodyMatchesProject && body.query !== q;
  const hits = useMemo(
    () => enabled
      ? mergeWikiHits(local, bodyMatchesProject ? body.hits : NO_BODY_RESULTS.hits, needle, stale)
      : [],
    [body.hits, bodyMatchesProject, enabled, local, needle, stale],
  );
  const currentWiki = projectId && wikiContext?.projectId === projectId ? wikiContext : null;

  return useMemo(() => {
    const score = hits.slice(0, 3).reduce((max, hit) => Math.max(max, hit.score), 0);
    return {
      projectId,
      hits,
      score: currentWiki ? Number.MAX_SAFE_INTEGER : score,
      onJump: currentWiki?.onJump ?? null,
    };
  }, [currentWiki, hits, projectId]);
}

export function WikiSearchGroup({ model, query }: { model: WikiSearchModel; query: string }) {
  const { t } = useT("engineering");
  const palette = usePalette();
  const p = useWorkspacePaths();

  return (
    <PaletteGroup heading={t(($) => $.views.wiki)}>
      {model.hits.map((hit) => {
        const Icon = hit.kind === "page" ? FileText : hit.kind === "section" ? Hash : FileSearch;
        return (
          <ObjectRow
            key={hit.key}
            value={hit.key}
            disabled={hit.stale}
            icon={<Icon className={ROW_ICON_CLASS} />}
            title={hit.sectionTitle ? `${hit.title} › ${hit.sectionTitle}` : hit.title}
            query={query}
            detail={hit.snippet}
            onSelect={() => {
              if (model.onJump) {
                model.onJump(hit.slug, hit.anchor);
                palette.close();
                return;
              }
              if (!model.projectId) return;
              palette.navigate(p.projectDetail(model.projectId, {
                tab: "wiki",
                page: hit.slug,
                section: hit.anchor,
              }));
            }}
          />
        );
      })}
    </PaletteGroup>
  );
}
