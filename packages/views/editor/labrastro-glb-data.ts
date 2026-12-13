import { api } from "@multica/core/api";
import { attachmentIdFromDownloadURL } from "@multica/core/types/attachment-url";

export type GlbMetadataSource = "workspace" | "markdown-link";

interface GlbBytesSource {
  attachmentId: string | null;
  workspaceId: string | null;
  mediaUrl: string;
  metadataSource: GlbMetadataSource;
}

export function isGlbAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export async function fetchGlbArrayBuffer(
  source: GlbBytesSource,
  signal: AbortSignal,
): Promise<ArrayBuffer> {
  let url = source.mediaUrl;

  if (source.attachmentId) {
    const id = source.attachmentId;
    const fresh = source.metadataSource === "markdown-link"
      ? await api.getAttachmentForDownload(id)
      : await api.getAttachment(
          id,
          source.workspaceId ? { workspaceId: source.workspaceId } : undefined,
        );
    if (signal.aborted) throw new DOMException("The GLB preview was cancelled.", "AbortError");

    url = fresh.download_url || fresh.markdown_url || fresh.url || source.mediaUrl;
    const signedExternalURL =
      /^https?:\/\//i.test(url) && attachmentIdFromDownloadURL(url) === undefined;

    // Proxy mode has no cross-origin signed URL. Pull the bytes through the
    // authenticated client so web cookies and desktop Bearer tokens both work.
    if (!signedExternalURL) {
      return (await api.getAttachmentBlob(id, signal)).arrayBuffer();
    }
  }

  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`GLB download failed (${response.status})`);
  return response.arrayBuffer();
}
