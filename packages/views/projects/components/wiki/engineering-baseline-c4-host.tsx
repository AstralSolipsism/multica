"use client";

import { createContext, lazy, Suspense, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspacePaths, useWorkspaceSlug } from "@multica/core/paths";
import { c4Options, parseC4Reference } from "@multica/core/projects/c4-queries";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { useT } from "../../../i18n";
import { AppLink } from "../../../navigation";
import { wikiAnchorHref } from "./engineering-baseline-issue-links";

type Page = { projectId: string; wsId: string; page: string; revision: number };
export const C4WikiPage = createContext<Page | null>(null);
export const C4Surface = createContext<"issue" | "chat">("issue");

const Canvas = lazy(() => import("./engineering-baseline-c4-canvas").then(m => ({ default: m.BaselineC4Canvas })));

export function WikiC4({ page }: { page: Page }) {
  return <Suspense fallback={<Skeleton className="h-56 w-full" />}>
    <Canvas key={page.page + ":" + page.revision} variant="wiki" {...page} />
  </Suspense>;
}

export function C4ReferenceBlock({ body }: { body: string }) {
  const variant = useContext(C4Surface);
  const slug = useWorkspaceSlug();
  const ref = parseC4Reference(body);
  if (!slug || !ref) return <pre>{body}</pre>;
  return <Suspense fallback={<Skeleton className="h-56 w-full" />}>
    <Canvas key={body} variant={variant} {...ref} />
  </Suspense>;
}

// Historical HTML only carries the skill's normalized SHA, not a revision ID.
export function C4Snapshot({ html, children }: { html: string; children: ReactNode }) {
  const page = useContext(C4WikiPage);
  const marker = "<!-- multica-c4-sha256: ";
  const start = page ? html.indexOf(marker) : -1;
  if (!page || start < 0) return children;
  return <>
    <SnapshotStatus {...page} hash={html.slice(start + marker.length, start + marker.length + 64)} />
    <details>
      <summary className="cursor-pointer text-caption">{"LikeC4 · HTML"}</summary>
      {children}
    </details>
  </>;
}

function SnapshotStatus({ wsId, projectId, page, revision, hash }: Page & { hash: string }) {
  const { t } = useT("engineering");
  const paths = useWorkspacePaths();
  const query = useQuery(c4Options(wsId, projectId, page, revision));
  if (query.isError) return <div role="alert">{t(($) => $.wiki.c4.error)}</div>;
  if (!query.data || (!query.data.is_stale_render && query.data.source_sha256 === hash)) return null;
  return <div role="status" className="rounded-md bg-warning/10 p-2 text-caption">
    {t(($) => $.wiki.c4.snapshot)}{" "}
    <AppLink href={wikiAnchorHref(paths.projectDetail(projectId), query.data.page_slug)} className="underline">{t(($) => $.views.wiki)} ↗</AppLink>
  </div>;
}
