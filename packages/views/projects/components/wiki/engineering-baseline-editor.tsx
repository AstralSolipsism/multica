"use client";

import { ClauseSelection, draftClauseKeys } from "./engineering-baseline-clause-panel";
import { ImpactPreviewDrawer } from "./engineering-impact-preview-drawer";

// Wiki page/section editor (OL-1329 §6). One editor at a time; markdown source
// + toolbar + 编辑/预览 tabs + optional change summary and related issue. All
// saves carry an explicit base revision number; a 409 optimistic-lock rejection
// renders the three-path conflict panel and never discards the draft.

import { useEffect, useMemo, useRef, useState } from "react";
import { CONTINUE, EXIT, visit } from "unist-util-visit";
import { parseWikiMarkdown } from "@multica/core/projects/wiki-markdown";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { cn } from "@multica/ui/lib/utils";
import { toast } from "sonner";
import { Bold, Code, Heading2, Heading3, Link, List, ListOrdered, LoaderCircle, Paperclip, Table2 } from "@multica/ui/icons";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueDetailOptions } from "@multica/core/issues/queries";
import { isImeComposing } from "@multica/core/utils";
import { useT } from "../../../i18n";
import { resolveWikiLinks, wikiAttachmentEmbedKind, type WikiLinkIndex } from "@multica/core/projects/wikilink-resolution";
import { WikiDiffView } from "./engineering-baseline-diff";
import { C4Draft } from "./engineering-baseline-c4-draft";
import { WikiMarkdown, type WikiLinkTarget } from "./engineering-baseline-markdown";

export interface WikiEditorConflictInfo {
  revisionNumber: number;
  kind: string;
  createdAt: string;
  createdByType: string;
  createdById: string;
  changeSummary: string;
}

export type WikiSaveOutcome =
  | { status: "saved" }
  | { status: "conflict"; conflict: WikiEditorConflictInfo }
  | { status: "error" };

export interface WikiEditorProps {
  scope: "page" | "section";
  sectionTitle?: string;
  sectionAnchor?: string;
  baseRevisionNumber: number;
  /** Latest published revision number, for the non-blocking "behind" notice. */
  latestRevisionNumber?: number;
  initialMarkdown: string;
  /** The loaded revision's related-issue binding, echoed into the field. */
  initialSourceIssueId?: string | null;
  saving: boolean;
  actorName: (type: string, id: string) => string;
  onSave: (input: { markdown: string; draftClauseKeys?: string[]; editKindHint?: string; changeSummary: string; sourceIssue: WikiEditorSourceIssue; baseRevisionNumber: number }) => Promise<WikiSaveOutcome>;
  /** The user rebased the draft onto the conflicted current revision. */
  onRebase?: (baseRevisionNumber: number) => void;
  /** Current published content of the same scope, for the conflict diff and compare view. */
  fetchCurrentContent: () => Promise<string | null>;
  /** Tree-backed resolver for draft, historical, and conflict Markdown. */
  linkIndex: WikiLinkIndex;
  pageSlug: string;
  onNavigate: (target: WikiLinkTarget) => void;
  onCancel: () => void;
  /** Page completion source for the `[[` autocomplete (tree pages). */
  suggestPages?: readonly { slug: string; title: string }[];
  /** Reports draft dirtiness so the host can guard navigation. */
  onDirtyChange?: (dirty: boolean) => void;
  projectId?: string;
  /** Full source at the section's base revision for page-wide model validation. */
  pageMarkdown?: string | null;
  /** Enables page-bound image/HTML uploads in the lightweight source editor. */
  pageId?: string;
  onAttachmentUploaded?: () => void;
}

/**
 * What a save should do with the page's related-issue binding. "keep" carries
 * no identifier: the host re-sends the loaded revision's `sourceIssueId`
 * verbatim, so a body-only edit can never silently drop the binding (OL-1373)
 * — not even while the echo identifier is still resolving.
 */
export type WikiEditorSourceIssue =
  | { action: "keep" }
  | { action: "clear" }
  | { action: "set"; identifier: string };

type ToolAction = "bold" | "code" | "h2" | "h3" | "ul" | "ol" | "c4" | "codeblock" | "table" | "wikilink";

const TOOLBAR: readonly { action: ToolAction; labelKey: "toolbarBold" | "toolbarCode" | "toolbarH2" | "toolbarH3" | "toolbarUl" | "toolbarOl" | "toolbarCodeBlock" | "toolbarTable" | "toolbarWikilink"; icon: typeof Bold }[] = [
  { action: "bold", labelKey: "toolbarBold", icon: Bold },
  { action: "code", labelKey: "toolbarCode", icon: Code },
  { action: "h2", labelKey: "toolbarH2", icon: Heading2 },
  { action: "h3", labelKey: "toolbarH3", icon: Heading3 },
  { action: "ul", labelKey: "toolbarUl", icon: List },
  { action: "ol", labelKey: "toolbarOl", icon: ListOrdered },
  { action: "codeblock", labelKey: "toolbarCodeBlock", icon: Code },
  { action: "table", labelKey: "toolbarTable", icon: Table2 },
  { action: "wikilink", labelKey: "toolbarWikilink", icon: Link },
];
function applyTool(
  action: ToolAction,
  textarea: HTMLTextAreaElement | null,
  setValue: (value: string) => void,
  templates: { h2: string; h3: string; table: string },
) {
  if (!textarea) return;
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const value = textarea.value;
  const selected = value.slice(start, end);
  const emit = (insert: string, caret: number, caretEnd = caret) => {
    setValue(value.slice(0, start) + insert + value.slice(end));
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(start + caret, start + caretEnd);
    });
  };
  switch (action) {
    case "bold": return emit(selected ? `**${selected}**` : `****`, 2, selected ? selected.length + 2 : 2);
    case "code": return emit(selected ? `\`${selected}\`` : "``", 1, selected ? selected.length + 1 : 1);
    case "h2": return emit(selected || templates.h2, 0);
    case "h3": return emit(selected || templates.h3, 0);
    case "ul": return emit(selected ? `- ${selected}` : "- ", 2);
    case "ol": return emit(selected ? `1. ${selected}` : "1. ", 3);
    case "c4": return emit("\n\n```likec4\n" + (selected || "specification { element system }\nmodel { }\nviews { view index { include * } }") + "\n```\n", 12);
    case "codeblock": return emit(`\`\`\`\n${selected}\n\`\`\``, 4);
    case "table": return emit(templates.table, 0);
    case "wikilink": return emit(selected ? `[[${selected}]]` : "[[]]", 2);
  }
}

export function WikiEditor(props: WikiEditorProps) {
  const { t } = useT("engineering");
  const wsId = useWorkspaceId();
  const templates = { h2: t(($) => $.wiki.toolbarH2Template), h3: t(($) => $.wiki.toolbarH3Template), table: t(($) => $.wiki.toolbarTableTemplate) };
  const [value, setValue] = useState(props.initialMarkdown);
  const hasModel = useMemo(() => {
    if (!value.includes("c4")) return false;
    let found = false;
    visit(parseWikiMarkdown(value), "code", node => {
      if (node.lang === "c4" || node.lang === "likec4") {
        found = true;
        return EXIT;
      }
      return CONTINUE;
    });
    return found;
  }, [value]);
  const clauseKeys = useMemo(() => draftClauseKeys(value), [value]);
  const [draftKeys, setDraftKeys] = useState<string[]>([]);
  const [editKind, setEditKind] = useState("");
  const [summary, setSummary] = useState("");
  // null = untouched: the field shows the loaded binding's identifier echo.
  const [sourceIssueInput, setSourceIssueInput] = useState<string | null>(null);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [conflict, setConflict] = useState<WikiEditorConflictInfo | null>(null);
  const [base, setBase] = useState(props.baseRevisionNumber);
  const [conflictDiff, setConflictDiff] = useState<{ before: string; after: string } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [latestSnapshot, setLatestSnapshot] = useState<{ base: number; markdown: string } | null>(null);
  const [wikiSuggest, setWikiSuggest] = useState<{ anchor: number; caret: number; query: string } | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);
  const [uploading, setUploading] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const valueRef = useRef(value);
  useEffect(() => { valueRef.current = value; }, [value]);
  const baseSnapshot = useRef(props.initialMarkdown);
  // Echo of the loaded binding: identifier only, for the input's value.
  const initialIssueQuery = useQuery({
    ...issueDetailOptions(wsId, props.initialSourceIssueId ?? ""),
    enabled: !!props.initialSourceIssueId,
  });
  const initialIssueIdentifier = props.initialSourceIssueId ? initialIssueQuery.data?.identifier ?? "" : "";
  const sourceIssueField = sourceIssueInput ?? initialIssueIdentifier;
  // No-op edits collapse back to "keep" so dirty/save stay honest: typing and
  // deleting into an empty binding, or retyping the echoed identifier
  // (whitespace/case ignored), is not a change.
  let sourceIssueChange: WikiEditorSourceIssue = { action: "keep" };
  if (sourceIssueInput !== null) {
    const trimmed = sourceIssueInput.trim();
    const matchesEcho = trimmed !== "" && trimmed.toLowerCase() === initialIssueIdentifier.trim().toLowerCase();
    if (matchesEcho || (trimmed === "" && !props.initialSourceIssueId)) {
      sourceIssueChange = { action: "keep" };
    } else if (trimmed === "") {
      sourceIssueChange = { action: "clear" };
    } else {
      sourceIssueChange = { action: "set", identifier: trimmed };
    }
  }
  const dirty = value !== props.initialMarkdown || sourceIssueChange.action !== "keep";
  const draftLinks = useMemo(
    () => tab === "preview" || latestSnapshot ? resolveWikiLinks(props.linkIndex, props.pageSlug, value) : [],
    [props.linkIndex, props.pageSlug, value, tab, latestSnapshot],
  );
  const conflictLinks = useMemo(
    () => resolveWikiLinks(props.linkIndex, props.pageSlug, conflictDiff ? [conflictDiff.before, conflictDiff.after] : []),
    [props.linkIndex, props.pageSlug, conflictDiff],
  );
  const latestLinks = useMemo(
    () => resolveWikiLinks(props.linkIndex, props.pageSlug, latestSnapshot?.markdown ?? ""),
    [props.linkIndex, props.pageSlug, latestSnapshot],
  );

  useEffect(() => {
    props.onDirtyChange?.(dirty);
  }, [dirty, props.onDirtyChange]);

  const uploadFiles = async (input: File[]) => {
    if (!props.pageId || uploading) return;
    const files = input.filter((file) => wikiAttachmentEmbedKind(file.name) !== null);
    if (!files.length) return;
    setUploading(true);
    const uploaded: { kind: "image" | "html"; attachment: { filename: string } }[] = [];
    for (const file of files) {
      try {
        const attachment = await api.uploadProjectWikiAttachment(wsId, file, { baselinePageId: props.pageId });
        uploaded.push({ kind: wikiAttachmentEmbedKind(file.name)!, attachment });
      } catch {
        toast.error(t(($) => $.wiki.attachmentUploadFailed, { filename: file.name }));
      }
    }
    if (uploaded.length) {
      const textarea = textareaRef.current;
      const current = valueRef.current;
      const start = textarea?.selectionStart ?? current.length;
      const end = textarea?.selectionEnd ?? start;
      const onlyInlineImage = uploaded.length === 1 && uploaded[0]!.kind === "image" &&
        !!current.slice(current.lastIndexOf("\n", start - 1) + 1, start).trim();
      const body = uploaded.map(({ kind, attachment }) => {
        if (kind === "image") return `![[${attachment.filename}]]`;
        const stem = attachment.filename.replace(/\.[^.]+$/, "");
        return `\`\`\`html src="${attachment.filename}" title="${stem}"\n${t(($) => $.wiki.attachmentHtmlFallback)}\n\`\`\``;
      }).join("\n");
      const insert = onlyInlineImage ? body : `${start > 0 && !current.slice(0, start).endsWith("\n") ? "\n" : ""}${body}\n`;
      const next = current.slice(0, start) + insert + current.slice(end);
      valueRef.current = next;
      setValue(next);
      props.onAttachmentUploaded?.();
      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(start + insert.length, start + insert.length);
      });
    }
    setUploading(false);
  };

  const suggestMatches = useMemo(() => {
    if (!wikiSuggest || !props.suggestPages?.length) return [];
    const query = wikiSuggest.query.trim().toLowerCase();
    return props.suggestPages
      .filter((page) => !query || page.slug.toLowerCase().includes(query) || page.title.toLowerCase().includes(query))
      .slice(0, 8);
  }, [wikiSuggest, props.suggestPages]);

  const closeSuggest = () => {
    setWikiSuggest(null);
    setSuggestIndex(0);
  };

  const insertWikiLink = (slug: string, title: string) => {
    if (!wikiSuggest || !textareaRef.current) return;
    let alias = "|" + title;
    if (value.includes("|")) {
      visit(parseWikiMarkdown(value), "tableCell", (cell) => {
        const { start, end } = cell.position!;
        if (wikiSuggest.anchor < start.offset! || wikiSuggest.anchor >= end.offset!) return CONTINUE;
        let escaped = "";
        for (const char of alias) escaped += char === "|" ? "\\|" : char;
        alias = escaped;
        return EXIT;
      });
    }
    const insert = "[[" + slug + alias + "]]";
    const next = `${value.slice(0, wikiSuggest.anchor)}${insert}${value.slice(wikiSuggest.caret)}`;
    setValue(next);
    closeSuggest();
    const caret = wikiSuggest.anchor + insert.length;
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  };

  const handleSourceChange = (nextValue: string, caret: number) => {
    setValue(nextValue);
    let start = caret;
    while (start > 0 && !"[]\r\n|".includes(nextValue[start - 1]!)) start--;
    if (start >= 2 && nextValue.startsWith("[[", start - 2) && props.suggestPages?.length) {
      setWikiSuggest({ anchor: start - 2, caret, query: nextValue.slice(start, caret) });
      setSuggestIndex(0);
    } else {
      closeSuggest();
    }
  };

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const behind = !conflict && props.latestRevisionNumber !== undefined && props.latestRevisionNumber > base;

  const save = async (baseRevisionNumber: number) => {
    if (uploading) return;
    if (!dirty) {
      toast.info(t(($) => $.wiki.editorNoChange));
      return;
    }
    const fallback = props.scope === "section" && props.sectionTitle
      ? t(($) => $.wiki.autoSummarySection, { title: props.sectionTitle })
      : t(($) => $.wiki.autoSummaryPage);
    const selected = draftKeys.filter((key) => clauseKeys.has(key));
    const outcome = await props.onSave({
      markdown: value,
      draftClauseKeys: selected.length ? selected : undefined,
      editKindHint: editKind || undefined,
      changeSummary: summary.trim() || fallback,
      sourceIssue: sourceIssueChange,
      baseRevisionNumber,
    });
    if (outcome.status === "saved") {
      setConflict(null);
      setConflictDiff(null);
    } else if (outcome.status === "conflict") {
      setConflict(outcome.conflict);
      setBase(baseRevisionNumber);
    }
  };

  const loadConflictDiff = async () => {
    if (conflictDiff || !conflict) return;
    setDiffLoading(true);
    const current = await props.fetchCurrentContent();
    setDiffLoading(false);
    if (current === null) {
      toast.error(t(($) => $.wiki.conflictDiffUnavailable));
      return;
    }
    setConflictDiff({ before: baseSnapshot.current, after: current });
  };

  const rebaseOntoCurrent = async () => {
    if (!conflict) return;
    setDiffLoading(true);
    const current = await props.fetchCurrentContent();
    setDiffLoading(false);
    if (current === null) {
      toast.error(t(($) => $.wiki.conflictDiffUnavailable));
      return;
    }
    // Load the latest body next to the draft; the editor's base becomes the
    // loaded revision so the next save rebases instead of conflicting again.
    setLatestSnapshot({ base: conflict.revisionNumber, markdown: current });
    setBase(conflict.revisionNumber);
    setConflict(null);
    setConflictDiff(null);
    props.onRebase?.(conflict.revisionNumber);
  };

  return (
    <div className="rounded-md border" data-wiki-editor>
      {behind ? (
        <div className="border-b border-brand/40 bg-brand/5 px-3 py-2 text-caption text-foreground" data-wiki-editor-behind>
          {t(($) => $.wiki.editorBehind, { number: props.latestRevisionNumber ?? 0 })}
        </div>
      ) : null}
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <div className="inline-flex rounded-md border p-0.5" role="tablist" aria-label={t(($) => $.wiki.editorTabsLabel)}>
          {(["edit", "preview"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={tab === item}
              className={cn("rounded-sm px-2.5 py-1 text-caption", tab === item ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground")}
              onClick={() => setTab(item)}
            >{t(($) => $.wiki.editorTab[item])}</button>
          ))}
        </div>
        {tab === "edit" ? (
          <div className="ml-auto flex flex-wrap items-center gap-0.5" role="toolbar" aria-label={t(($) => $.wiki.toolbarLabel)}>
            <button type="button" className="rounded-sm px-1.5 py-1 text-caption text-muted-foreground hover:bg-muted"
              title={t(($) => $.wiki.c4.insert)}
              onClick={() => applyTool("c4", textareaRef.current, setValue, templates)}>
              {".c4"}
            </button>
            {TOOLBAR.map(({ action, labelKey, icon: Icon }) => (
              <button
                key={action}
                type="button"
                className="rounded-sm p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={t(($) => $.wiki[labelKey])}
                title={t(($) => $.wiki[labelKey])}
                onClick={() => applyTool(action, textareaRef.current, setValue, templates)}
              >
                <Icon className="size-4" aria-hidden="true" />
              </button>
            ))}
            <button
              type="button"
              className="rounded-sm p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              aria-label={t(($) => uploading ? $.wiki.attachmentUploading : $.wiki.toolbarAttachment)}
              title={t(($) => uploading ? $.wiki.attachmentUploading : $.wiki.toolbarAttachment)}
              disabled={!props.pageId || uploading}
              onClick={() => fileInputRef.current?.click()}
              data-wiki-upload-attachment
            >
              {uploading ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Paperclip className="size-4" aria-hidden="true" />}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".png,.jpg,.jpeg,.gif,.webp,.svg,.avif,.bmp,.ico,.html,.htm"
              multiple
              className="hidden"
              data-wiki-attachment-input
              onChange={(event) => {
                void uploadFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
          </div>
        ) : null}
      </div>
      {tab === "edit" ? (
        <div className="relative">
          <Textarea
            ref={textareaRef}
            value={value}
            onChange={(event) => handleSourceChange(event.target.value, event.target.selectionStart)}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (!files.length) return;
              event.preventDefault();
              void uploadFiles(files);
            }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
              const files = Array.from(event.dataTransfer.files);
              if (!files.length) return;
              event.preventDefault();
              void uploadFiles(files);
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (wikiSuggest && suggestMatches.length) {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSuggestIndex((index) => (index + 1) % suggestMatches.length);
                  return;
                }
                if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSuggestIndex((index) => (index - 1 + suggestMatches.length) % suggestMatches.length);
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  const match = suggestMatches[suggestIndex];
                  if (match) insertWikiLink(match.slug, match.title);
                  return;
                }
                if (event.key === "Escape") {
                  closeSuggest();
                  return;
                }
              }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void save(base);
              }
              if (event.key === "Tab") {
                event.preventDefault();
                const target = event.currentTarget;
                const next = `${target.value.slice(0, target.selectionStart)}  ${target.value.slice(target.selectionEnd)}`;
                handleSourceChange(next, target.selectionStart + 2);
                requestAnimationFrame(() => target.setSelectionRange(target.selectionStart + 2, target.selectionStart + 2));
              }
            }}
            className="min-h-[200px] max-h-[560px] resize-y font-mono text-body"
            aria-label={t(($) => $.wiki.editorMarkdownLabel)}
            data-testid="wiki-editor-source"
          />
          {wikiSuggest && suggestMatches.length ? (
            <ul
              className="absolute bottom-full left-2 z-20 mb-1 max-h-48 w-72 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-menu"
              role="listbox"
              aria-label={t(($) => $.wiki.editorAutocompleteLabel)}
              data-wiki-suggest
            >
              {suggestMatches.map((match, index) => (
                <li key={match.slug} role="option" aria-selected={index === suggestIndex}>
                  <button
                    type="button"
                    className={cn(
                      "block w-full truncate rounded-sm px-2 py-1 text-left text-caption",
                      index === suggestIndex ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      insertWikiLink(match.slug, match.title);
                    }}
                    data-wiki-suggest-item={match.slug}
                  >
                    {match.title || match.slug}
                    <span className="ml-1 text-micro text-muted-foreground">{match.slug}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <div className="max-h-[560px] overflow-y-auto px-4 py-3">
          {value.trim() ? <WikiMarkdown markdown={value} links={draftLinks} onNavigate={props.onNavigate} /> : <p className="text-caption text-muted-foreground">{t(($) => $.wiki.editorPreviewEmpty)}</p>}
        </div>
      )}
      {props.projectId && hasModel ? (
        <C4Draft wsId={wsId} projectId={props.projectId} page={props.pageSlug} markdown={value} editor={textareaRef}
          pageMarkdown={props.pageMarkdown} initial={props.initialMarkdown} />
      ) : null}
      {latestSnapshot ? (
        <div className="grid gap-3 border-t px-3 py-2 md:grid-cols-2" data-testid="wiki-editor-compare">
          <section className="min-w-0">
            <h3 className="mb-1 text-caption font-medium">{t(($) => $.wiki.editorCompareDraft)}</h3>
            <div className="max-h-72 overflow-y-auto rounded-md border p-2">
              {value.trim() ? <WikiMarkdown markdown={value} links={draftLinks} onNavigate={props.onNavigate} /> : <p className="text-caption text-muted-foreground">{t(($) => $.wiki.editorPreviewEmpty)}</p>}
            </div>
          </section>
          <section className="min-w-0">
            <h3 className="mb-1 text-caption font-medium">{t(($) => $.wiki.editorCompareLatest, { number: latestSnapshot.base })}</h3>
            <div className="max-h-72 overflow-y-auto rounded-md border p-2" data-testid="wiki-editor-latest">
              <WikiMarkdown markdown={latestSnapshot.markdown} links={latestLinks} onNavigate={props.onNavigate} />
            </div>
          </section>
        </div>
      ) : null}
      <div className="grid gap-2 border-t px-3 py-2 sm:grid-cols-2">
        <ClauseSelection keys={clauseKeys} selected={draftKeys} onSelect={setDraftKeys} kind={editKind} onKind={setEditKind} />
        <Input value={summary} onChange={(event) => setSummary(event.target.value)} placeholder={t(($) => $.wiki.editorSummaryPlaceholder)} aria-label={t(($) => $.wiki.editorSummaryLabel)} />
        <Input value={sourceIssueField} onChange={(event) => setSourceIssueInput(event.target.value)} placeholder={t(($) => $.wiki.editorIssuePlaceholder)} aria-label={t(($) => $.wiki.editorIssueLabel)} data-testid="wiki-editor-source-issue" />
      </div>
      {conflict ? (
        <div className="border-t border-warning/50 bg-warning/5 px-3 py-3" data-testid="wiki-editor-conflict">
          <div className="font-medium">{t(($) => $.wiki.conflictTitle, { number: conflict.revisionNumber })}</div>
          <p className="mt-1 text-caption text-muted-foreground">
            {t(($) => $.wiki.conflictDescription, {
              name: props.actorName(conflict.createdByType, conflict.createdById),
              number: conflict.revisionNumber,
            })}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void loadConflictDiff()}>{t(($) => $.wiki.conflictShowTheirs)}</Button>
            <Button type="button" size="sm" onClick={() => void rebaseOntoCurrent()}>{t(($) => $.wiki.conflictLoadCurrent)}</Button>
            <Button type="button" variant="outline" size="sm" disabled={props.saving || uploading} onClick={() => void save(conflict.revisionNumber)}>{t(($) => $.wiki.conflictOverwrite)}</Button>
          </div>
          {diffLoading ? <p className="mt-2 text-caption text-muted-foreground">{t(($) => $.wiki.conflictDiffLoading)}</p> : null}
          {conflictDiff ? <WikiDiffView className="mt-3 rounded-md bg-page-canvas p-2" before={conflictDiff.before} after={conflictDiff.after} links={conflictLinks} onNavigate={props.onNavigate} /> : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-3 border-t px-3 py-2">
        <span className="min-w-0 flex-1 text-caption text-muted-foreground" data-wiki-editor-base>
          {t(($) => $.wiki.editorBaseNote, { number: base, next: base + 1 })}
        </span>
        {confirmDiscard && dirty ? (
          <>
            <span className="text-caption text-destructive">{t(($) => $.wiki.editorDiscardPrompt)}</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDiscard(false)}>{t(($) => $.wiki.editorKeepEditing)}</Button>
            <Button type="button" variant="destructive" size="sm" onClick={props.onCancel}>{t(($) => $.wiki.editorDiscard)}</Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => (dirty ? setConfirmDiscard(true) : props.onCancel())}
            >{t(($) => $.wiki.editorCancel)}</Button>
            {props.projectId && <ImpactPreviewDrawer projectId={props.projectId} request={{
              page_slug: props.pageSlug, section: props.sectionAnchor, base_revision_number: base,
              draft_markdown: value, edit_kind_hint: editKind || undefined,
            }} />}
            <Button type="button" size="sm" disabled={props.saving || uploading} onClick={() => void save(base)} data-testid="wiki-editor-save">
              {t(($) => $.wiki.editorSave)}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
