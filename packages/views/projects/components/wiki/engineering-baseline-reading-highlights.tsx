"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Link2, MessageSquare } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import type { WikiCommentAnchor, WikiThread } from "@multica/core/api";
import { locateComment } from "@multica/core/projects/queries";
import { IssueChip } from "../../../issues/shared/components/issue-chip";
import { indexWikiCommentText, wikiSelectionAnchor } from "./engineering-baseline-comment-text";
import { useT } from "../../../i18n";
import { WikiIssueButtons, type OpenWikiIssue } from "./engineering-baseline-issue-buttons";
import { WIKI_CALLOUT_EXPAND_EVENT } from "./engineering-baseline-callout";

const WIDE_RAIL_BREAKPOINT = 760;
const MARK_ROW_HEIGHT = 24;
const MARK_GAP = 4;

interface Mark { ids: string[]; count: number; anchorTop: number; top: number; left: number; compact: boolean; estimatedHeight: number }

export function WikiReadingHighlights({ readerRef, threads, contentKey, revisionNumber, activeThreadId, pendingAnchor, onThread, onCompose, onIssue, projectId, deepLinkedThreadId }: {
  readerRef: RefObject<HTMLDivElement | null>; threads: WikiThread[]; contentKey: string; revisionNumber: number;
  projectId?: string; deepLinkedThreadId?: string; onIssue?: OpenWikiIssue;
  activeThreadId?: string; pendingAnchor?: WikiCommentAnchor; onThread: (id: string, siblings: string[]) => void; onCompose: (a: WikiCommentAnchor) => void;
}) {
  const { t } = useT("engineering");
  const name = `wiki-comment-${useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  const lastDeepLink = useRef<string>(undefined);
  const markRefs = useRef(new Map<string, HTMLDivElement>());
  const [marks, setMarks] = useState<Mark[]>([]);
  const [selection, setSelection] = useState<{ anchor: WikiCommentAnchor; top: number; left: number } | null>(null);
  useEffect(() => {
    const root = readerRef.current; if (!root) return;
    const canHighlight = typeof Highlight !== "undefined" && typeof CSS !== "undefined" && !!CSS.highlights;
    const activeThreads = threads.filter((thread) => !thread.resolvedAt || thread.id === deepLinkedThreadId);
    // Keep the component mounted so drag-selection listeners below still create the
    // first comment, but skip full-document text indexing and layout reads when
    // there are no unresolved/deep-linked/pending comments to place.
    if (activeThreads.length === 0 && !pendingAnchor) {
      if (!deepLinkedThreadId) lastDeepLink.current = undefined;
      if (canHighlight) {
        CSS.highlights.delete(name);
        CSS.highlights.delete(`${name}-active`);
        CSS.highlights.delete(`${name}-pending`);
      }
      setMarks((current) => (current.length === 0 ? current : []));
      return;
    }
    let deepLinkFrame = 0;
    const expandCallout = (range: Range) => {
      const node = range.startContainer;
      const element = node instanceof Element ? node : node.parentElement;
      element?.closest(".wiki-callout[data-collapsed='true']")?.dispatchEvent(new Event(WIKI_CALLOUT_EXPAND_EVENT));
    };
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
          // Section accessories are controls, never part of the anchor text.
          const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
          let first: Text | null = null;
          let last: Text | null = null;
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.parentElement?.closest("[data-comment-ignore]")) continue;
            const text = node as Text;
            first ??= text;
            last = text;
          }
          if (first && last) { range.setStart(first, 0); range.setEnd(last, last.length); }
          else range.selectNodeContents(heading);
          return { range, highlight: anchor.kind === "section" };
        }
      }
      if (location.state === "section_only") return null;
      const range = section.index.range(location.start ?? 0, anchor.exact.length);
      return range ? { range, highlight: true } : null;
    };
    const located = activeThreads.flatMap((thread) => {
      const match = locateRange(thread.anchor, !!thread.issueId);
      return match ? [{ id: thread.id, count: thread.comments.length, linked: !!projectId && !!thread.issueId, resolved: !!thread.resolvedAt, ...match }] : [];
    });
    const pending = pendingAnchor ? locateRange(pendingAnchor) : null;
    if (canHighlight) {
      CSS.highlights.set(name, new Highlight(...located.filter((m) => m.highlight && !m.resolved).map((m) => m.range)));
      CSS.highlights.set(`${name}-active`, new Highlight(...located.filter((m) => m.id === activeThreadId && m.highlight).map((m) => m.range)));
      CSS.highlights.set(`${name}-pending`, new Highlight(...(pending ? [pending.range] : [])));
    }
    if (!deepLinkedThreadId) lastDeepLink.current = undefined;
    const active = located.find((mark) => mark.id === activeThreadId);
    if (active) expandCallout(active.range);
    const deepLink = located.find((m) => m.id === deepLinkedThreadId);
    if (deepLink && lastDeepLink.current !== deepLink.id) {
      lastDeepLink.current = deepLink.id;
      expandCallout(deepLink.range);
      const node = deepLink.range.startContainer;
      const element = node instanceof Element ? node : node.parentElement;
      deepLinkFrame = requestAnimationFrame(() => element?.scrollIntoView?.({ block: "center" }));
    }
    const update = () => {
      const rect = root.getBoundingClientRect();
      const shell = root.closest<HTMLElement>("[data-wiki-shell]");
      const shellWidth = shell?.clientWidth ?? root.clientWidth;
      const compact = shellWidth > 0 && shellWidth < WIDE_RAIL_BREAKPOINT;
      const article = root.querySelector<HTMLElement>("article");
      const articleRect = article?.getBoundingClientRect();
      const padRight = article ? parseFloat(window.getComputedStyle(article).paddingRight) || 0 : 0;
      const railLeft = articleRect && padRight > 0
        ? Math.max(0, articleRect.right - rect.left - padRight + (compact ? 8 : 12))
        : Math.max(0, root.clientWidth - (compact ? 42 : 152));
      const groups: (Mark & { linkedCount: number })[] = [];
      for (const mark of located) {
        if (mark.resolved) continue;
        if (typeof mark.range.getClientRects !== "function") continue;
        const bounds = mark.range.getClientRects()[0]; if (!bounds) continue;
        const top = bounds.top - rect.top + root.scrollTop;
        const group = groups.find((g) => Math.abs(g.anchorTop - top) < 8);
        if (group) {
          group.ids.push(mark.id);
          group.count += mark.count;
          if (mark.linked) group.linkedCount += 1;
        } else {
          groups.push({
            ids: [mark.id], count: mark.count, linkedCount: mark.linked ? 1 : 0,
            anchorTop: top, top, left: railLeft, compact, estimatedHeight: MARK_ROW_HEIGHT,
          });
        }
      }
      groups.sort((a, b) => a.anchorTop - b.anchorTop);
      let minTop = -Infinity;
      const positioned: Mark[] = groups.map(({ linkedCount, ...group }) => {
        const rows = group.compact ? 1 : Math.max(1, linkedCount);
        const estimatedHeight = rows * MARK_ROW_HEIGHT + (rows - 1) * MARK_GAP;
        const top = Math.max(group.anchorTop, minTop);
        minTop = top + estimatedHeight + MARK_GAP;
        return { ...group, top, estimatedHeight };
      });
      setMarks(positioned);
    };
    const click = (event: MouseEvent) => {
      if (!window.getSelection()?.isCollapsed || (event.target as Element).closest("button, a")) return;
      for (const mark of located) {
        if (typeof mark.range.getClientRects !== "function") continue;
        if ([...mark.range.getClientRects()].some((r) => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom)) { onThread(mark.id, [mark.id]); return; }
      }
    };
    update(); root.addEventListener("click", click);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(root);
    const article = root.querySelector("article");
    if (article) observer?.observe(article);
    const shell = root.closest("[data-wiki-shell]");
    if (shell && shell !== root) observer?.observe(shell);
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect(); cancelAnimationFrame(deepLinkFrame); root.removeEventListener("click", click); window.removeEventListener("resize", update);
      if (canHighlight) { CSS.highlights.delete(name); CSS.highlights.delete(`${name}-active`); CSS.highlights.delete(`${name}-pending`); }
    };
  }, [readerRef, threads, contentKey, activeThreadId, pendingAnchor, name, onThread, deepLinkedThreadId, projectId]);

  useLayoutEffect(() => {
    if (marks.length < 2) return;
    const syncHeights = () => {
      setMarks((current) => {
        let minTop = -Infinity;
        let changed = false;
        const next = current.map((group) => {
          const key = group.ids.join("-");
          const measured = markRefs.current.get(key)?.getBoundingClientRect().height ?? 0;
          const height = measured > 0 ? Math.ceil(measured) : group.estimatedHeight;
          const top = Math.max(group.anchorTop, minTop);
          minTop = top + height + MARK_GAP;
          if (Math.abs(top - group.top) >= 1) changed = true;
          return { ...group, top };
        });
        return changed ? next : current;
      });
    };
    syncHeights();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncHeights);
    for (const group of marks) {
      const el = markRefs.current.get(group.ids.join("-"));
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [marks]);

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
      const key = mark.ids.join("-");
      const setMarkRef = (el: HTMLDivElement | null) => {
        if (el) markRefs.current.set(key, el);
        else markRefs.current.delete(key);
      };
      const linked = projectId ? threads.filter((thread) => mark.ids.includes(thread.id) && thread.issueId) : [];
      const isActive = !!activeThreadId && mark.ids.includes(activeThreadId);
      if (mark.compact) {
        const primaryLinked = linked[0];
        const label = primaryLinked
          ? [primaryLinked.identifier, mark.count ? t(($) => $.wikiComments.count, { count: mark.count }) : null].filter(Boolean).join(" · ")
          : t(($) => $.wikiComments.count, { count: mark.count });
        return <div key={key} ref={setMarkRef} data-comment-ignore data-wiki-margin-mark="compact"
          className="absolute z-10 flex items-center"
          style={{ top: mark.top, left: mark.left }}>
          <Button type="button" size={mark.count || linked.length > 1 ? "xs" : "icon-xs"} variant="outline"
            className={cn("h-6 max-w-[38px] gap-0.5 bg-page-canvas px-1.5 text-micro tabular-nums", isActive && "border-foreground/40 bg-accent")}
            data-wiki-comment-count={primaryLinked ? undefined : ""}
            data-wiki-margin-issue={primaryLinked ? (primaryLinked.identifier || primaryLinked.issueId) : undefined}
            aria-label={label}
            onClick={() => onThread(primaryLinked ? primaryLinked.id : mark.ids[0]!, mark.ids)}>
            {primaryLinked ? <Link2 className="size-3 shrink-0" aria-hidden="true" /> : <MessageSquare className="size-3 shrink-0" aria-hidden="true" />}
            {mark.count ? mark.count : linked.length > 1 ? linked.length : null}
          </Button>
        </div>;
      }
      return <div key={key} ref={setMarkRef} data-comment-ignore data-wiki-margin-mark="wide"
        className="absolute z-10 flex w-[144px] flex-wrap items-center gap-1"
        style={{ top: mark.top, left: mark.left }}>
        {linked.map((thread) => (
          <button key={thread.id} type="button" data-wiki-margin-issue={thread.identifier || thread.issueId}
            className="inline-flex max-w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onThread(thread.id, mark.ids)}>
            <IssueChip issueId={thread.issueId!} fallbackLabel={thread.identifier}
              className={cn(
                "mx-0 cursor-pointer bg-page-canvas px-1.5 py-0.5 transition-colors hover:bg-accent [&_[data-issue-chip-title]]:sr-only",
                activeThreadId === thread.id && "border-foreground/40 bg-accent",
              )} />
          </button>
        ))}
        {mark.count > 0 || linked.length === 0 ? (
          <Button type="button" size={mark.count ? "xs" : "icon-xs"} variant="outline"
            className={cn("h-6 gap-1 bg-page-canvas px-1.5 text-micro tabular-nums", isActive && "border-foreground/40 bg-accent")}
            data-wiki-comment-count
            aria-label={t(($) => $.wikiComments.count, { count: mark.count })}
            onClick={() => onThread(mark.ids[0]!, mark.ids)}>
            <MessageSquare className="size-3 shrink-0" aria-hidden="true" />{mark.count || null}
          </Button>
        ) : null}
      </div>;
    })}
    {selection ? <div data-comment-ignore className="absolute z-20 flex flex-wrap items-center gap-1 rounded-md border bg-page-canvas p-1 shadow-menu"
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
