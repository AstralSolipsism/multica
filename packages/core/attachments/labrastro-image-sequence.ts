import type { Attachment } from "../types/attachment";

function relativeFilenameFromURL(rawURL: string): string | undefined {
  const clean = rawURL.trim();
  // Reject site-relative ("/foo"), protocol-relative ("//foo"), query/fragment
  // URLs, and any URI with a scheme ("http:", "https:", "data:", "blob:",
  // "file:", "mention:", etc.) or Windows drive letter ("C:\foo").
  if (
    !clean ||
    clean.startsWith("/") ||
    clean.startsWith("\\") ||
    clean.includes("?") ||
    clean.includes("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)
  ) {
    return undefined;
  }
  let decoded = clean;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    // Keep raw string when percent-encoding is malformed.
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return undefined;
  }
  return segments[segments.length - 1];
}

export function matchRelativeFilenameAttachment(
  url: string,
  attachments: ReadonlyArray<Attachment>,
): Attachment | undefined {
  const filename = relativeFilenameFromURL(url);
  if (!filename) return undefined;
  const matches = attachments.filter((attachment) => Boolean(attachment.filename) && attachment.filename === filename);
  return matches.length === 1 ? matches[0] : undefined;
}

export function collectInlineAttachmentIds(
  refs: ReadonlyArray<{ url: string }>,
  attachments: ReadonlyArray<Attachment>,
  match: (url: string, attachments: ReadonlyArray<Attachment>) => Attachment | undefined,
): Set<string> {
  const ids = new Set<string>();
  for (const ref of refs) {
    const attachment = match(ref.url, attachments);
    if (attachment) ids.add(attachment.id);
  }
  return ids;
}
