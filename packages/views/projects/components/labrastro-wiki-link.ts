import { workspaceSlugForPath } from "@multica/core/paths";

/** Parsed baseline Wiki target from a `mention://wiki/...` or in-app Wiki URL. */
export interface WikiMentionRef {
  projectId: string;
  pageSlug: string;
  sectionAnchor?: string;
  threadId?: string;
}

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const RELATIVE_BASE = "https://link.invalid";

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function formatWikiMentionId(
  projectId: string,
  pageSlug: string,
  sectionAnchor?: string,
): string {
  return sectionAnchor
    ? `${projectId}/${pageSlug}#${sectionAnchor}`
    : `${projectId}/${pageSlug}`;
}

/** Parse `<projectId>/<pageSlug>[#<sectionAnchor>]` from a wiki mention id. */
export function parseWikiMentionId(id: string): WikiMentionRef | null {
  if (!id) return null;
  const hashIdx = id.indexOf("#");
  const main = hashIdx === -1 ? id : id.slice(0, hashIdx);
  const rawSection = hashIdx === -1 ? "" : id.slice(hashIdx + 1);

  const slashIdx = main.indexOf("/");
  if (slashIdx <= 0) return null;
  const projectId = main.slice(0, slashIdx);
  const rawSlug = main.slice(slashIdx + 1);
  if (!UUID_RE.test(projectId) || !rawSlug || rawSlug.includes("/")) return null;

  const pageSlug = decodeSegment(rawSlug);
  if (!pageSlug || !pageSlug.trim() || pageSlug.includes("/")) return null;

  if (!rawSection) return { projectId, pageSlug };
  const sectionAnchor = decodeSegment(rawSection);
  if (sectionAnchor === null) return null;
  return sectionAnchor
    ? { projectId, pageSlug, sectionAnchor }
    : { projectId, pageSlug };
}

/** Parse a `mention://wiki/<projectId>/<pageSlug>[#<sectionAnchor>]` href. */
export function parseWikiMentionHref(
  href: string | null | undefined,
): WikiMentionRef | null {
  if (!href?.startsWith("mention://wiki/")) return null;
  return parseWikiMentionId(href.slice("mention://wiki/".length));
}

/**
 * Decide whether a link should unfurl into a WikiPageMentionCard.
 *
 * Mirrors `RichContent`'s `unfurlableEntityLink` safety boundaries:
 *   1. BARE: visible text must equal `href` so explicit author labels stay intact.
 *   2. SAME ORIGIN & WORKSPACE: relative paths or same-origin URLs whose slug
 *      matches `currentSlug` (or omits the slug).
 *   3. EXACT ROUTE: `(/{slug})?/projects/{projectUUID}` with `tab=wiki` and a
 *      non-empty `page` param (preserving optional `section` and `thread`, and
 *      leaving history/revision/fragment URLs untouched).
 */
export function parseUnfurlableWikiLink(
  href: string,
  visibleLabel: string | undefined,
  currentSlug: string | null,
  appOrigin: string | null,
): WikiMentionRef | null {
  if (visibleLabel !== href) return null;

  const base = appOrigin || RELATIVE_BASE;
  let target: URL;
  let expected: URL;
  try {
    target = new URL(href, base);
    expected = new URL(base);
  } catch {
    return null;
  }
  if (target.origin !== expected.origin) return null;
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  if (target.hash) return null;
  if (target.searchParams.has("history") || target.searchParams.has("rev")) {
    return null;
  }

  const segments: string[] = [];
  for (const raw of target.pathname.split("/").filter(Boolean)) {
    const decoded = decodeSegment(raw);
    if (decoded === null) return null;
    segments.push(decoded);
  }

  let slug: string | null;
  let route: string | undefined;
  let projectId: string | undefined;
  if (segments.length === 3) {
    const [first, second, third] = segments;
    if (!first || !workspaceSlugForPath(target.pathname)) return null;
    slug = first;
    route = second;
    projectId = third;
  } else if (segments.length === 2) {
    slug = null;
    [route, projectId] = segments;
  } else {
    return null;
  }

  if (slug !== null && slug !== currentSlug) return null;
  if (route !== "projects" || !projectId || !UUID_RE.test(projectId)) return null;
  if (target.searchParams.get("tab") !== "wiki") return null;

  const pageSlug = target.searchParams.get("page");
  if (!pageSlug || !pageSlug.trim() || pageSlug.includes("/")) return null;

  const sectionAnchor = target.searchParams.get("section") || undefined;
  const threadId = target.searchParams.get("thread") || undefined;
  return {
    projectId,
    pageSlug,
    ...(sectionAnchor ? { sectionAnchor } : {}),
    ...(threadId ? { threadId } : {}),
  };
}
