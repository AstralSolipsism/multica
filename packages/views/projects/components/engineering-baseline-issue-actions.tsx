"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WikiCommentAnchor, WikiThread } from "@multica/core/api";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { useWorkspacePaths } from "@multica/core/paths";
import { projectEngineeringConfigOptions, useWikiCommentAction } from "@multica/core/projects/queries";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { cn } from "@multica/ui/lib/utils";
import { Input } from "@multica/ui/components/ui/input";
import { Compass, Link2, Plus, Unlink } from "@multica/ui/icons";
import { titleLinkPayload } from "../../common/title-link";
import { escapeMarkdownLabel } from "../../editor/utils/escape-markdown-label";
import { useT } from "../../i18n";
import { IssueMentionCard } from "../../issues/components/issue-mention-card";
import { IssuePickerModal } from "../../modals/issue-picker-modal";
import { AppLink } from "../../navigation";
import { wikiAnchorHref, wikiStarMapHref } from "./engineering-baseline-issue-links";

export type WikiIssueMode = "link" | "create";
export type WikiIssueTarget = { anchor: WikiCommentAnchor; threadId?: string };
export type OpenWikiIssue = (mode: WikiIssueMode, target: WikiIssueTarget) => void;

export function WikiIssueButtons({ target, onOpen, compact = false }: {
  target: WikiIssueTarget; onOpen: OpenWikiIssue; compact?: boolean;
}) {
  const { t } = useT("engineering");
  const link = t(($) => $.wikiIssues.link);
  const create = t(($) => $.wikiIssues.create);
  return <>
    <Button type="button" variant="ghost" size={compact ? "icon-xs" : "sm"} aria-label={link} title={link} onClick={() => onOpen("link", target)}>
      <Link2 aria-hidden="true" />{compact ? null : link}
    </Button>
    <Button type="button" variant="ghost" size={compact ? "icon-xs" : "sm"} aria-label={create} title={create} onClick={() => onOpen("create", target)}>
      <Plus aria-hidden="true" />{compact ? null : create}
    </Button>
  </>;
}

export function WikiThreadIssue({ thread, projectId, onUnlink, compact = false }: {
  thread: WikiThread; projectId: string; onUnlink?: () => void; compact?: boolean;
}) {
  const { t } = useT("engineering");
  const path = useWorkspacePaths();
  if (!thread.issueId) return null;
  const locate = t(($) => $.wikiIssues.locate);
  const unlink = t(($) => $.wikiIssues.unlink);
  const href = wikiStarMapHref(path.projectDetail(projectId), thread.issueId);
  return <div className={cn("flex min-w-0 flex-wrap items-center gap-1", compact && "[&_[data-issue-chip-title]]:sr-only")} data-wiki-thread-issue>
    <IssueMentionCard issueId={thread.issueId} fallbackLabel={thread.identifier} />
    <Button variant="ghost" size={compact ? "icon-xs" : "xs"} aria-label={locate} title={locate}
      nativeButton={false} render={<AppLink href={href} />}>
      <Compass aria-hidden="true" />{compact ? null : locate}
    </Button>
    {onUnlink ? <Button type="button" variant="ghost" size={compact ? "icon-xs" : "xs"} aria-label={unlink} title={unlink} onClick={onUnlink}>
      <Unlink aria-hidden="true" />{compact ? null : unlink}
    </Button> : null}
  </div>;
}

export function WikiIssueDialog({ mode, target, workspaceId, projectId, pageId, pageSlug, pageTitle, quote, onClose, onBound }: {
  mode: WikiIssueMode;
  target: WikiIssueTarget;
  workspaceId: string;
  projectId: string;
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  quote: string;
  onClose: () => void;
  onBound: (thread: WikiThread) => void;
}) {
  const { t } = useT("engineering");
  const path = useWorkspacePaths();
  const config = useQuery({ ...projectEngineeringConfigOptions(workspaceId, projectId), enabled: mode === "create" });
  const binding = useWikiCommentAction(workspaceId, projectId, pageId, pageSlug);
  const create = useCreateIssue();
  const [title, setTitle] = useState(target.anchor.sectionTitle || pageTitle);
  const [createdId, setCreatedId] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const failure = t(($) => $.wikiIssues.failed);

  async function submit(issueId?: string) {
    if (pending) return;
    setPending(true);
    setFailed(false);
    try {
      let id = issueId ?? createdId;
      if (!id) {
        const href = wikiAnchorHref(path.projectDetail(projectId), pageSlug, target.anchor.sectionAnchor, target.threadId);
        const label = [pageTitle, target.anchor.sectionTitle].filter(Boolean).join(" § ");
        const description = titleLinkPayload(label, href).text
          + (quote ? "\n\n" + quote.split(/\r?\n/).map((line) => `> ${escapeMarkdownLabel(line).replace(/[<>`]/g, "\\$&")}`).join("\n") : "");
        const issue = await create.mutateAsync({
          title: title.trim(), project_id: projectId, stage: config.data?.engineering.currentStage, description,
        });
        id = issue.id;
        setCreatedId(id);
      }
      const result = await binding.mutateAsync(target.threadId
        ? { kind: "bind", id: target.threadId, issueId: id }
        : { kind: "bind-anchor", anchor: target.anchor, issueId: id });
      if (!("thread" in result) || !result.thread) throw new Error("Missing bound Wiki thread");
      onBound(result.thread);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  if (mode === "link") {
    return <IssuePickerModal open onOpenChange={(open) => { if (!open && !pending) onClose(); }}
      title={t(($) => $.wikiIssues.link)} description={t(($) => $.wikiIssues.sameProject)}
      excludeIds={[]} isSelectable={(issue) => issue.project_id === projectId}
      closeOnSelect={false} pending={pending} error={failed ? failure : undefined}
      onSelect={(issue) => void submit(issue.id)} />;
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t(($) => $.wikiIssues.create)}</DialogTitle>
        <DialogDescription>{[pageTitle, target.anchor.sectionTitle].filter(Boolean).join(" § ")}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <Input autoFocus aria-label={t(($) => $.wikiIssues.title)} required value={title} disabled={pending || !!createdId} onChange={(event) => setTitle(event.target.value)} />
        {quote ? <blockquote className="line-clamp-3 border-l-2 pl-2 text-caption text-muted-foreground">{quote}</blockquote> : null}
        {failed ? <p role="alert" className="text-caption text-destructive">{createdId ? t(($) => $.wikiIssues.retryBinding) : failure}</p> : null}
        {(config.isError || (config.isSuccess && !config.data)) ? <Button type="button" variant="ghost" onClick={() => void config.refetch()}>{t(($) => $.actions.retry)}</Button> : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>{t(($) => $.wikiComments.cancel)}</Button>
          <Button type="submit" disabled={pending || !title.trim() || (!createdId && config.data?.engineering.enabled !== true)}>{createdId ? t(($) => $.actions.retry) : t(($) => $.wikiIssues.create)}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
