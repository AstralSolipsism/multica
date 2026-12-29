/** Parsed baseline Wiki target from a `mention://wiki/...` or in-app Wiki URL. */
export interface WikiMentionRef {
  projectId: string;
  pageSlug: string;
  sectionAnchor?: string;
  threadId?: string;
}

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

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
 * Parse baseline Wiki query parameters (`?tab=wiki&page=...`) for a project
 * entity route already validated by `parseWorkspaceEntityLink`. Preserves
 * optional `section` and `thread` while leaving history/revision URLs untouched.
 */
export function parseWikiProjectQuery(
  projectId: string,
  searchParams: URLSearchParams,
): WikiMentionRef | null {
  if (searchParams.get("tab") !== "wiki") return null;
  if (searchParams.has("history") || searchParams.has("rev")) return null;

  const pageSlug = searchParams.get("page");
  if (!pageSlug || !pageSlug.trim() || pageSlug.includes("/")) return null;

  const sectionAnchor = searchParams.get("section") || undefined;
  const threadId = searchParams.get("thread") || undefined;
  return {
    projectId,
    pageSlug,
    ...(sectionAnchor ? { sectionAnchor } : {}),
    ...(threadId ? { threadId } : {}),
  };
}
