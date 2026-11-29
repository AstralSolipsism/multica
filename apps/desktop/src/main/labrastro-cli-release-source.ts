// The internal Labrastro release source for cli-bootstrap.ts. Bootstrap
// downloads must never fall back to the upstream multica-ai/multica GitHub
// Releases: the first silent install would replace this managed CLI with an
// uncustomized upstream binary. A failed bootstrap surfaces to
// daemon-manager, which falls back to whatever `multica` is already on PATH —
// never to a remote copy.

import { DOWNLOAD_BASE_URL } from "@multica/core/deployment";
import { net } from "electron";
import { z } from "zod";

import { parseWithFallback } from "@multica/core/api/schema";

export const INTERNAL_DOWNLOAD_BASE = DOWNLOAD_BASE_URL;

/** URL of the version manifest the internal release source publishes. */
export function latestManifestUrl(downloadBase: string): string {
  return `${downloadBase}/latest.json`;
}

/**
 * Directory holding one release's archives and checksums.txt. `version` is
 * the tag exactly as the manifest publishes it ("v0.4.40-labrastro.2"),
 * matching the layout install.sh and the Go updater read.
 */
export function releaseBaseFor(downloadBase: string, version: string): string {
  return `${downloadBase}/cli/${version}`;
}

// The manifest is network input — a mirrored, truncated, or error-page
// response (JSON `null`, a missing field, a wrong-typed field) must fail with
// a clear manifest error rather than a TypeError from property access on
// whatever shape actually arrived. Parsed through the standard
// parseWithFallback + zod boundary: any schema miss falls back to null and is
// rejected as an unusable manifest, never surfaced as a runtime TypeError.
const latestManifestSchema = z.object({
  version: z.string().trim().min(1),
});

type LatestManifest = z.infer<typeof latestManifestSchema>;

export function parseLatestManifestVersion(manifest: unknown): string {
  // Fallback is null so any schema miss is detectable; the explicit generic
  // keeps the success path typed as the manifest instead of collapsing to
  // null (parseWithFallback anchors its return type to the fallback's type).
  const parsed = parseWithFallback<LatestManifest | null>(
    manifest,
    latestManifestSchema,
    null,
    { endpoint: "downloads/latest.json" },
  );
  if (parsed === null) {
    throw new Error("latest.json did not contain a version string");
  }
  return parsed.version;
}

async function fetchLatestVersion(): Promise<string> {
  const res = await net.fetch(latestManifestUrl(INTERNAL_DOWNLOAD_BASE), {
    redirect: "follow",
  });
  if (!res.ok) {
    throw new Error(
      `latest.json fetch failed: ${res.status} ${res.statusText}`,
    );
  }
  return parseLatestManifestVersion(await res.json());
}

/** Directory of the newest internal release, resolved through `latest.json`. */
export async function latestReleaseBase(): Promise<string> {
  const version = await fetchLatestVersion();
  return releaseBaseFor(INTERNAL_DOWNLOAD_BASE, version);
}
