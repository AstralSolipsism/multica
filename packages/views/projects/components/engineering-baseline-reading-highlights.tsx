"use client";

import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { MessageSquare } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import type { WikiCommentAnchor, WikiThread } from "@multica/core/api";
import { locateComment } from "@multica/core/projects/queries";
import { indexWikiCommentText, wikiSelectionAnchor } from "./engineering-baseline-comment-text";
import { useT } from "../../i18n";
import { WikiIssueButtons, WikiThreadIssue, type OpenWikiIssue } from "./engineering-baseline-issue-actions";

interface Mark { ids: string[]; count: number; top: number; left: number }
export function WikiReadingHighlights({ readerRef, threads, contentKey, revisionNumber, activeThreadId, pendingAnchor, onThread, onCompose, onIssue, onUnlink, projectId, deepLinkedThreadId }: {
  readerRef: RefObject<HTMLDivElement | null>; threads: WikiThread[]; contentKey: string; revisionNumber: number;
  projectId?: string; deepLinkedThreadId?: string; onIssue?: OpenWikiIssue; onUnlink?: (id: string) => void;
  activeThreadId?: string; pendingAnchor?: WikiCommentAnchor; onThread: (id: string, siblings: string[]) => void; onCompose: (a: WikiCommentAnchor) => void;
}) {
  const { t } = useT("engineering");
  const name = `wiki-comment-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  const lastDeepLink = useRef<string>(undefined);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [selection, setSelection] = useState<{ anchor: WikiCommentAnchor; top: number; left: number } | null>(null);
  useEffect(() => {
    const root = readerRef.current; if (!root) return;
    const canHighlight = typeof Highlight !== "undefined" && typeof CSS !== "undefined" && !!CSS.highlights;
    let located: { id: string; range: Range; count: number; highlight: boolean; resolved: boolean }[] = [];
    const update = () => {
      const sections = [...root.querySelectorAll<HTMLElement>("[data-wiki-comment-section]")].flatMap((element) => {
        const body = element.querySelector<HTMLElement>("[data-wiki-markdown]"); if (!body) return [];
        const index = indexWikiCommentText(body);
        return [{ anchor: element.dataset.wikiCommentSection!, title: element.dataset.sectionTitle ?? "", text: index.text, index, element }];
      });
      const locateRange = (anchor: WikiCommentAnchor, sectionFallback = false) => {
        const location = locateComment(sections, anchor);
        const section = sections.find((s) => s.anchor === location.sectionAnchor);
        if (!section) return null;
        if (anchor.kind === "section" || (location.state === "section_only" && sectionFallback)) {
          const heading = section.element.querySelector("h1,h2,h3,h4,h5,h6");
          if (heading) {
            const range = document.createRange();
            range.selectNodeContents(heading);
            return { range, highlight: anchor.kind === "section" };
          }
        }
        if (location.state === "section_only") return null;
        const range = section.index.range(location.start ?? 0, anchor.exact.length);
        return range ? { range, highlight: true } : null;
      };
      located = threads.filter((thread) => !thread.resolvedAt || thread.id === deepLinkedThreadId).flatMap((thread) => {
        const match = locateRange(thread.anchor, !!thread.issueId);
        return match ? [{ id: thread.id, count: thread.comments.length, resolved: !!thread.resolvedAt, ...match }] : [];
      });
      const pending = pendingAnchor ? locateRange(pendingAnchor) : null;
      if (canHighlight) {
        CSS.highlights.set(name, new Highlight(...located.filter((m) => m.highlight && !m.resolved).map((m) => m.range)));
        CSS.highlights.set(`${name}-active`, new Highlight(...located.filter((m) => m.id === activeThreadId && m.highlight).map((m) => m.range)));
        CSS.highlights.set(`${name}-pending`, new Highlight(...(pending ? [pending.range] : [])));
      }
      if (!deepLinkedThreadId) lastDeepLink.current = undefined;
      const deepLink = located.find((m) => m.id === deepLinkedThreadId);
      if (deepLink && lastDeepLink.current !== deepLink.id) {
        lastDeepLink.current = deepLink.id;
        const node = deepLink.range.startContainer;
        (node instanceof Element ? node : node.parentElement)?.scrollIntoView?.({ block: "center" });
      }
      const rect = root.getBoundingClientRect();
      const groups: Mark[] = [];
      for (const mark of located) {
        if (mark.resolved) continue;
        if (typeof mark.range.getClientRects !== "function") continue;
        const bounds = mark.range.getClientRects()[0]; if (!bounds) continue;
        const top = bounds.top - rect.top + root.scrollTop;
        const group = groups.find((g) => Math.abs(g.top - top) < 8);
        if (group) { group.ids.push(mark.id); group.count += mark.count; }
        else groups.push({ ids: [mark.id], count: mark.count, top, left: Math.max(0, root.clientWidth - 48) });
      }
      setMarks(groups);
    };
    const click = (event: MouseEvent) => {
      if (!window.getSelection()?.isCollapsed || (event.target as Element).closest("button, a")) return;
      for (const mark of located) {
        if (typeof mark.range.getClientRects !== "function") continue;
        if ([...mark.range.getClientRects()].some((r) => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom)) { onThread(mark.id, [mark.id]); return; }
      }
    };
    update(); root.addEventListener("click", click);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update); observer?.observe(root);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect(); root.removeEventListener("click", click); window.removeEventListener("resize", update);
      if (canHighlight) { CSS.highlights.delete(name); CSS.highlights.delete(`${name}-active`); CSS.highlights.delete(`${name}-pending`); }
    };
  }, [readerRef, threads, contentKey, activeThreadId, pendingAnchor, name, onThread, deepLinkedThreadId]);

  useEffect(() => {
    const root = readerRef.current; if (!root) return;
    const capture = () => {
      const picked = wikiSelectionAnchor(root, window.getSelection(), revisionNumber);
      if (!picked || typeof picked.range.getBoundingClientRect !== "function") { setSelection(null); return; }
      const bounds = picked.range.getBoundingClientRect(), rect = root.getBoundingClientRect();
      setSelection({ anchor: picked.anchor, top: Math.max(root.scrollTop, bounds.top - rect.top + root.scrollTop - 36), left: Math.max(8, Math.min(root.clientWidth - (onIssue ? 540 : 180), bounds.left - rect.left)) });
    };
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.altKey && event.key.toLowerCase() === "m") {
        const picked = wikiSelectionAnchor(root, window.getSelection(), revisionNumber);
        if (picked) { event.preventDefault(); onCompose(picked.anchor); setSelection(null); }
      }
    };
    root.addEventListener("mouseup", capture); root.addEventListener("keyup", capture); document.addEventListener("keydown", shortcut);
    return () => { root.removeEventListener("mouseup", capture); root.removeEventListener("keyup", capture); document.removeEventListener("keydown", shortcut); };
  }, [readerRef, revisionNumber, onCompose, onIssue]);

  return <>
    <style>{`::highlight(${name}) { background: color-mix(in srgb, #eab308 22%, transparent); } ::highlight(${name}-active) { background: color-mix(in srgb, #eab308 40%, transparent); text-decoration: underline; } ::highlight(${name}-pending) { background: color-mix(in srgb, #eab308 28%, transparent); text-decoration: underline dashed; }`}</style>
    {marks.map((mark) => {
      const linked = threads.filter((thread) => mark.ids.includes(thread.id) && thread.issueId);
      const marker = <Button type="button" size={mark.count ? "xs" : "icon-xs"} variant="ghost" data-wiki-comment-count
        aria-label={t(($) => $.wikiComments.count, { count: mark.count })}
        onClick={() => onThread(mark.ids[0]!, mark.ids)}><MessageSquare className="size-3" />{mark.count || null}</Button>;
      return <div key={mark.ids.join("-")} data-comment-ignore
        className="absolute z-10 flex max-w-[12rem] flex-wrap items-center gap-1 rounded-md border bg-page-canvas px-1 shadow-sm"
        style={{ top: mark.top, ...(linked.length && projectId ? { right: 4 } : { left: mark.left }) }}>
        {projectId ? linked.map((thread) => <WikiThreadIssue key={thread.id} thread={thread} projectId={projectId}
          onUnlink={onUnlink ? () => onUnlink(thread.id) : undefined} compact />) : null}
        {marker}
      </div>;
    })}
    {selection ? <div data-comment-ignore className="absolute z-20 flex flex-wrap items-center gap-1 rounded-md border bg-page-canvas p-1 shadow-md"
      style={{ top: selection.top, left: selection.left, maxWidth: `calc(100% - ${selection.left + 8}px)` }} onMouseDown={(event) => event.preventDefault()}>
      <Button type="button" variant="ghost" size="sm" onClick={() => { onCompose(selection.anchor); setSelection(null); window.getSelection()?.removeAllRanges(); }}>
        <MessageSquare className="size-3.5" />{t(($) => $.wikiComments.add)}
      </Button>
      {onIssue ? <WikiIssueButtons target={{ anchor: selection.anchor }} onOpen={(mode, target) => {
        onIssue(mode, target);
        setSelection(null);
        window.getSelection()?.removeAllRanges();
      }} /> : null}
    </div> : null}
  </>;
}
