const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** Build the web URL for a `mention://wiki/<projectId>/<pageSlug>[#<section>]` tap on mobile. */
export function buildMobileWikiMentionUrl(
  rawWebUrl: string | undefined,
  wsSlug: string,
  id: string,
): string | null {
  const webUrl = rawWebUrl?.replace(/\/+$/, "");
  if (!webUrl || !wsSlug || !id) return null;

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

  const section = rawSection ? decodeSegment(rawSection) : "";
  if (section === null) return null;

  const base = `${webUrl}/${encodeURIComponent(wsSlug)}/projects/${encodeURIComponent(projectId)}?tab=wiki&page=${encodeURIComponent(pageSlug)}`;
  return section ? `${base}&section=${encodeURIComponent(section)}` : base;
}
