"use client";

import { Children, useEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import type { ExtraProps } from "react-markdown";
import { useT } from "../../i18n";
import "./engineering-baseline-callout.css";

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

const MARKER = /^\[!([A-Za-z][A-Za-z0-9_-]*)\]([+-])?([ \t]+|\r?\n|$)/;
const TYPES: Record<string, string> = {
  note: "note", info: "info", abstract: "abstract", summary: "abstract", tldr: "abstract",
  todo: "todo", tip: "tip", hint: "tip", important: "important", success: "success",
  check: "success", done: "success", question: "question", help: "question", faq: "question",
  warning: "warning", attention: "warning", caution: "caution", failure: "failure",
  fail: "failure", missing: "failure", danger: "danger", error: "danger", bug: "bug",
  example: "example", quote: "quote", cite: "quote",
};
const DEFAULT_TITLES: Record<string, string> = {
  note: "Note", info: "Info", abstract: "Abstract", todo: "Todo", tip: "Tip",
  important: "Important", success: "Success", question: "Question", warning: "Warning",
  caution: "Caution", failure: "Failure", danger: "Danger", bug: "Bug", example: "Example", quote: "Quote",
};

export const WIKI_CALLOUT_EXPAND_EVENT = "wiki-callout-expand";

function transformCallout(node: MdastNode): void {
  const first = node.children?.[0];
  const firstText = first?.type === "paragraph" ? first.children?.[0] : undefined;
  if (first?.type !== "paragraph" || firstText?.type !== "text" || !firstText.value) return;
  const match = MARKER.exec(firstText.value);
  if (!match) return;
  // A text node boundary is not a syntax boundary: `[!note]**title**` lacks
  // the whitespace/newline required by the Obsidian marker grammar.
  if (match[3] === "" && match[0].length === firstText.value.length && (first.children?.length ?? 0) > 1) return;

  const rawType = match[1]!;
  const canonical = TYPES[rawType.toLowerCase()];
  const remainder = { ...firstText, value: firstText.value.slice(match[0].length) };
  const inline = [remainder, ...(first.children ?? []).slice(1)];
  const titleNodes: MdastNode[] = [];
  const bodyNodes: MdastNode[] = [];
  let inBody = /\r?\n/.test(match[3] ?? "");
  for (const child of inline) {
    if (inBody) {
      if (child.type !== "text" || child.value) bodyNodes.push(child);
      continue;
    }
    if (child.type === "break") {
      inBody = true;
      continue;
    }
    if (child.type === "text" && /\r?\n/.test(child.value ?? "")) {
      const [before = "", ...afterParts] = (child.value ?? "").split(/\r?\n/);
      const after = afterParts.join("\n");
      if (before) titleNodes.push({ ...child, value: before });
      if (after) bodyNodes.push({ ...child, value: after });
      inBody = true;
      continue;
    }
    if (child.type !== "text" || child.value) titleNodes.push(child);
  }
  const customTitle = titleNodes.some((child) => child.type !== "text" || !!child.value?.trim());
  if (bodyNodes.length) first.children = bodyNodes;
  else node.children = (node.children ?? []).slice(1);

  const defaultTitle = canonical ? DEFAULT_TITLES[canonical]! : rawType.charAt(0).toUpperCase() + rawType.slice(1);
  const title: MdastNode = {
    type: "paragraph",
    children: customTitle ? titleNodes : [{ type: "text", value: defaultTitle }],
    data: { hName: "div", hProperties: { dataCalloutTitle: customTitle ? "custom" : "default" } },
  };
  node.children = [title, ...(node.children ?? [])];
  node.data = {
    ...node.data,
    hName: "blockquote",
    hProperties: {
      ...(node.data?.hProperties ?? {}),
      dataCalloutType: canonical ?? "note",
      dataCalloutFold: match[2] ?? "",
    },
  };
}

function visit(node: MdastNode): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type === "blockquote") transformCallout(child);
    visit(child);
  }
}

/** Obsidian's full callout marker grammar, replacing the shared five-tone alert plugin. */
export function remarkWikiCallout() {
  return (tree: MdastNode) => visit(tree);
}

export function WikiCallout({ node, children }: ComponentPropsWithoutRef<"blockquote"> & ExtraProps) {
  const { t } = useT("engineering");
  const calloutType = typeof node?.properties.dataCalloutType === "string" ? node.properties.dataCalloutType : undefined;
  const type = calloutType ?? "note";
  const fold = typeof node?.properties.dataCalloutFold === "string" ? node.properties.dataCalloutFold : "";
  const collapsible = fold === "+" || fold === "-";
  const [collapsed, setCollapsed] = useState(fold === "-");
  const rootRef = useRef<HTMLQuoteElement>(null);
  const contentId = useId();
  useEffect(() => setCollapsed(fold === "-"), [fold]);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const expand = () => setCollapsed(false);
    root.addEventListener(WIKI_CALLOUT_EXPAND_EVENT, expand);
    return () => root.removeEventListener(WIKI_CALLOUT_EXPAND_EVENT, expand);
  }, []);
  if (calloutType === undefined) return <blockquote>{children}</blockquote>;
  const parts = Children.toArray(children).filter((part) => typeof part !== "string" || !!part.trim());
  const title = parts[0];
  const body = parts.slice(1);
  return (
    <blockquote ref={rootRef} className="wiki-callout" data-callout={type} data-collapsed={collapsible && collapsed ? "true" : "false"}>
      <div className="wiki-callout-title">
        <span className="wiki-callout-icon" data-comment-ignore aria-hidden="true" />
        {title}
        {collapsible ? (
          <button
            type="button"
            className="wiki-callout-fold"
            data-comment-ignore
            aria-label={t(($) => $.wiki.calloutToggle)}
            title={t(($) => $.wiki.calloutToggle)}
            aria-expanded={!collapsed}
            aria-controls={contentId}
            onClick={() => setCollapsed((value) => !value)}
          >
            <span className="wiki-fold-callout-icon" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="wiki-callout-content-wrap" id={contentId}>
        <div className="wiki-callout-content"><div className="wiki-callout-content-inner">{body}</div></div>
      </div>
    </blockquote>
  );
}

export function WikiCalloutTitle({ custom, children }: { custom: boolean; children?: ReactNode }) {
  return <div className="wiki-callout-title-inner" data-comment-ignore={custom ? undefined : ""}>{children}</div>;
}
