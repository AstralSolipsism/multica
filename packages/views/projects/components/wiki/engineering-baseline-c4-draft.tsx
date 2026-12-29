import { useEffect, useState, type RefObject } from "react";
import { api } from "@multica/core/api";
import type { C4CanvasModel } from "@multica/core/projects/c4-queries";
import { useDebouncedValue } from "../../../common/use-debounced-value";
import { useT } from "../../../i18n";
import { Diagnostics } from "./engineering-baseline-c4-canvas";

export function C4Draft({ wsId, projectId, page, markdown, editor, pageMarkdown, initial }: {
  wsId: string; projectId: string; page: string; markdown: string; editor: RefObject<HTMLTextAreaElement | null>;
  pageMarkdown?: string | null; initial: string;
}) {
  const { t } = useT("engineering");
  const draft = useDebouncedValue(markdown, 500);
  // Section reads contain the exact heading and subtree from the same revision.
  // The rest of the page may supply the specification or the views.
  const start = pageMarkdown?.indexOf(initial) ?? -1;
  const inPage = start >= 0 && start === pageMarkdown?.lastIndexOf(initial);
  const prefix = inPage ? pageMarkdown!.slice(0, start) : "";
  const source = inPage ? prefix + draft + (draft.endsWith("\n") ? "" : "\n") + pageMarkdown!.slice(start + initial.length) : draft;
  const [result, setResult] = useState<C4CanvasModel | null>();
  useEffect(() => {
    const controller = new AbortController();
    setResult(undefined);
    void api.validateWikiC4(wsId, projectId, page, source, controller.signal)
      .then(model => { if (!controller.signal.aborted) setResult(model); })
      .catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [wsId, projectId, page, source]);
  if (draft !== markdown || result === undefined) return null;
  if (!result) return <div role="alert">{t(($) => $.wiki.c4.error)}</div>;
  if (result.diagnostics.length) return <Diagnostics model={result} editor={editor}
    offset={prefix.split("\n").length - 1} lines={draft.split("\n").length} />;
  return <div role="status" className="p-2 text-caption text-muted-foreground">
    {result.source_sha256 ? `LikeC4 ✓ · ${result.views.map(v => v.id).join(" · ")}` : t(($) => $.wiki.c4.empty)}
  </div>;
}
