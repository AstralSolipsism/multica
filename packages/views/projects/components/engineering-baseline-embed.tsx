"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, LoaderCircle } from "@multica/ui/icons";
import type { WikiLink, WikiRelatedIssue } from "@multica/core/api";
import { projectWikiPageOptions, splitCommentSections, WIKI_PAGE_READ_OPTIONS } from "@multica/core/projects/queries";
import { parseWikiFrontmatter } from "@multica/core/projects/wiki-frontmatter";
import { parseWikiLinkRaw, wikiAttachmentEmbedKind } from "@multica/core/projects/wikilink-resolution";
import { Attachment } from "../../editor/attachment";
import { AttachmentHtmlBlock } from "../../editor/attachment-html-block";
import { EntityAttachmentsProvider, useEntityAttachments } from "../../rich-content/entity-attachments-context";
import { AttachmentDownloadProvider } from "../../editor/attachment-download-context";
import { useT } from "../../i18n";

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}
const EMBED = /!\[\[([^\][\r\n]+)\]\]/g;
const STANDALONE = /^\s*!\[\[([^\][\r\n]+)\]\]\s*$/;
const embedNode = (raw: string, hName: "div" | "span"): MdastNode => ({
  type: "wikiEmbed", children: [], data: { hName, hProperties: { dataEmbedRaw: raw } },
});

function transformChildren(parent: MdastNode): void {
  if (!parent.children || ["code", "inlineCode", "html"].includes(parent.type)) return;
  for (let index = 0; index < parent.children.length; index++) {
    const child = parent.children[index]!;
    if (child.type === "paragraph" && child.children?.length === 1 && child.children[0]?.type === "text") {
      const match = STANDALONE.exec(child.children[0].value ?? "");
      if (match) {
        parent.children[index] = embedNode(match[1]!, "div");
        continue;
      }
    }
    if (child.type === "text" && child.value?.includes("![[")) {
      const nodes: MdastNode[] = [];
      let last = 0;
      for (const match of child.value.matchAll(EMBED)) {
        const at = match.index;
        if (at > last) nodes.push({ type: "text", value: child.value.slice(last, at) });
        nodes.push(embedNode(match[1]!, "span"));
        last = at + match[0].length;
      }
      if (nodes.length) {
        if (last < child.value.length) nodes.push({ type: "text", value: child.value.slice(last) });
        parent.children.splice(index, 1, ...nodes);
        index += nodes.length - 1;
        continue;
      }
    }
    transformChildren(child);
  }
}

export function remarkWikiEmbed() {
  return (tree: MdastNode) => transformChildren(tree);
}

export interface WikiEmbedRenderInput {
  markdown: string;
  pageSlug: string;
  links: readonly WikiLink[];
  mentionedIssues?: readonly WikiRelatedIssue[];
}
export interface WikiEmbedRuntime {
  workspaceId?: string;
  projectId?: string;
  pageSlug?: string;
  pageMarkdown?: string;
  sectionAnchor?: string;
  autoTargets?: ReadonlySet<string>;
  links: ReadonlyMap<string, WikiLink>;
  onNavigate?: (target: { slug: string; anchor?: string }) => void;
  render: (input: WikiEmbedRenderInput) => ReactNode;
}
export const WikiEmbedRuntimeContext = createContext<WikiEmbedRuntime | null>(null);
export const WikiEmbedDepthContext = createContext(0);

function StaticEmbed({ label, link, onNavigate }: { label: string; link?: WikiLink; onNavigate?: WikiEmbedRuntime["onNavigate"] }) {
  const resolved = link?.state === "resolved" && (link.kind === "stage" || link.targetSlug);
  if (!resolved) return <span className="rounded-sm border border-dashed border-muted-foreground/50 px-1.5 py-0.5 text-[0.9em] text-muted-foreground">{label}</span>;
  return (
    <button
      type="button"
      data-wiki-link={link?.targetSlug ?? link?.target}
      className="rounded-sm bg-brand/10 px-1.5 py-0.5 text-[0.9em] text-brand hover:bg-brand/20"
      onClick={() => onNavigate?.({ slug: link.targetSlug || link.target, ...(link.sectionAnchor ? { anchor: link.sectionAnchor } : {}) })}
    >{label}</button>
  );
}

function AttachmentEmbed({ raw, block }: { raw: string; block: boolean }) {
  const { target, display } = parseWikiLinkRaw(raw);
  const kind = wikiAttachmentEmbedKind(raw)!;
  const filename = target.replace(/^assets\//, "");
  const { attachments } = useEntityAttachments();
  const attachment = useMemo(() => {
    let latest;
    for (const candidate of attachments ?? []) {
      if (candidate.filename !== filename) continue;
      if (!latest || candidate.created_at > latest.created_at || (candidate.created_at === latest.created_at && candidate.id > latest.id)) latest = candidate;
    }
    return latest;
  }, [attachments, filename]);
  const width = /^(\d+)(?:x\d+)?$/.exec(display)?.[1];
  const caption = display !== target && !width ? display : undefined;
  const Tag = block ? "div" : "span";
  return (
    <Tag className={block ? "my-3 block" : "inline-block"} data-wiki-comment-source="">
      {kind === "html" ? <AttachmentHtmlBlock src={filename} fallbackHtml="" title={caption} /> : attachment && "url" in attachment ? (
        <Attachment attachment={{
          kind: "url",
          url: attachment.markdown_url || attachment.download_url || attachment.url,
          filename: attachment.filename,
          contentType: attachment.content_type,
          width: attachment.width,
          height: attachment.height,
          displayWidth: width ? Number(width) : undefined,
          caption,
          forceKind: "image",
        }} />
      ) : <span className="rounded-sm border border-dashed px-2 py-1 text-caption text-muted-foreground">{filename}</span>}
    </Tag>
  );
}

function sectionSubtree(markdown: string, link: WikiLink): string | null {
  const segments = splitCommentSections(markdown);
  const section = segments.find((item) =>
    (link.sectionAnchor && item.anchor === link.sectionAnchor) ||
    (!!link.section && (item.title.toLowerCase() === link.section.toLowerCase() || item.anchor.toLowerCase() === link.section.toLowerCase()))
  );
  return section?.markdown ?? null;
}

function Transclusion({ raw, link, runtime }: { raw: string; link: WikiLink; runtime: WikiEmbedRuntime }) {
  const { t } = useT("engineering");
  const [manual, setManual] = useState(false);
  const slug = link.targetSlug!;
  const samePage = slug === runtime.pageSlug;
  const selfSection = samePage && !!link.sectionAnchor && link.sectionAnchor === runtime.sectionAnchor;
  const automatic = samePage || !!runtime.autoTargets?.has(slug);
  const shouldQuery = !samePage && !!runtime.workspaceId && !!runtime.projectId && (automatic || manual);
  const query = useQuery({
    ...projectWikiPageOptions(runtime.workspaceId ?? "", runtime.projectId ?? "", slug, WIKI_PAGE_READ_OPTIONS),
    enabled: shouldQuery,
    staleTime: 60_000,
  });
  const { display, section } = parseWikiLinkRaw(raw);
  const label = section ? `${display} › ${section}` : display;
  if (selfSection) return <span data-wiki-comment-source={label}><StaticEmbed label={label} link={link} onNavigate={runtime.onNavigate} /></span>;
  if (!automatic && !manual) {
    return (
      <div className="my-3 border-l-2 border-brand/60 pl-3" data-wiki-comment-source={label}>
        <button type="button" className="inline-flex items-center gap-1.5 text-caption text-muted-foreground hover:text-foreground" onClick={() => setManual(true)}>
          {label}<ArrowUpRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }
  const source = samePage ? runtime.pageMarkdown : query.data?.contentMarkdown;
  const targetLinks = samePage ? [...runtime.links.values()] : query.data?.links;
  const targetIssues = samePage ? undefined : query.data?.mentionedIssues;
  let content = source ? parseWikiFrontmatter(source).body : null;
  if (source && link.sectionAnchor) content = sectionSubtree(source, link);
  const title = (samePage ? link.display : query.data?.page.title || link.display) + (section ? ` § ${section}` : "");
  const embedded = content ? (
    <WikiEmbedDepthContext.Provider value={1}>
      {runtime.render({ markdown: content, pageSlug: slug, links: targetLinks ?? [], ...(targetIssues ? { mentionedIssues: targetIssues } : {}) })}
    </WikiEmbedDepthContext.Provider>
  ) : null;
  return (
    <div className="my-3 border-l-2 border-brand/60 pl-3" data-wiki-comment-source={label}>
      <div className="mb-1 flex items-center justify-between gap-2 text-caption text-muted-foreground" data-comment-ignore>
        <span className="min-w-0 truncate">{title}</span>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-muted hover:text-foreground" aria-label={t(($) => $.wiki.embedOpenOriginal, { title })} onClick={() => runtime.onNavigate?.({ slug, ...(link.sectionAnchor ? { anchor: link.sectionAnchor } : {}) })}>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {!shouldQuery && !samePage ? null : query.isPending && !samePage ? (
        <div className="flex items-center gap-2 py-2 text-caption text-muted-foreground"><LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />{t(($) => $.wiki.embedLoading)}</div>
      ) : query.isError || (shouldQuery && !source) ? <p className="py-1 text-caption text-destructive">{t(($) => $.wiki.pageLoadError)}</p>
        : embedded ? samePage ? embedded : (
          <EntityAttachmentsProvider attachments={query.data?.attachments} phase="settled">
            <AttachmentDownloadProvider attachments={query.data?.attachments}>{embedded}</AttachmentDownloadProvider>
          </EntityAttachmentsProvider>
        ) : <span data-comment-ignore><StaticEmbed label={label} link={link} onNavigate={runtime.onNavigate} /></span>}
    </div>
  );
}

export function WikiEmbed({ raw, block }: { raw: string; block: boolean }) {
  const runtime = useContext(WikiEmbedRuntimeContext);
  const depth = useContext(WikiEmbedDepthContext);
  const attachmentKind = wikiAttachmentEmbedKind(raw);
  if (attachmentKind) return <AttachmentEmbed raw={raw} block={block} />;
  const { display, section } = parseWikiLinkRaw(raw);
  const label = section ? `${display} › ${section}` : display;
  const link = runtime?.links.get(raw);
  const resolved = link?.kind === "page" && link.state === "resolved" && !!link.targetSlug;
  const self = resolved && link.targetSlug === runtime?.pageSlug && !section && !link?.sectionAnchor;
  if (!runtime || !block || depth >= 1 || !resolved || self) {
    return <span data-wiki-comment-source={label}><StaticEmbed label={label} link={link} onNavigate={runtime?.onNavigate} /></span>;
  }
  return <Transclusion raw={raw} link={link} runtime={runtime} />;
}
