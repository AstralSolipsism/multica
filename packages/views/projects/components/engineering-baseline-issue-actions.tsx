"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WikiCommentAnchor, WikiThread } from "@multica/core/api";
import { useCreateIssue } from "@multica/core/issues/mutations";
import { useWorkspacePaths } from "@multica/core/paths";
import { projectEngineeringConfigOptions, useWikiCommentAction } from "@multica/core/projects/queries";
import { Button, buttonVariants } from "@multica/ui/components/ui/button";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { TooltipHint } from "@multica/ui/components/common/tooltip-hint";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Compass, Link2, Plus, Unlink } from "@multica/ui/icons";
import { useT } from "../../i18n";
import { IssueMentionCard } from "../../issues/components/issue-mention-card";
import { IssuePickerModal } from "../../modals/issue-picker-modal";
import { AppLink } from "../../navigation";
import { wikiStarMapHref } from "./engineering-baseline-issue-links";

export type WikiIssueMode = "link" | "create";
export type WikiIssueTarget = { anchor: WikiCommentAnchor; threadId?: string };
export type OpenWikiIssue = (mode: WikiIssueMode, target: WikiIssueTarget) => void;

export function WikiIssueButtons({ target, onOpen, compact = false, variant = "ghost", size }: {
  target: WikiIssueTarget;
  onOpen: OpenWikiIssue;
  compact?: boolean;
  variant?: "ghost" | "outline";
  size?: "xs" | "sm";
}) {
  const { t } = useT("engineering");
  const link = t(($) => $.wikiIssues.link);
  const create = t(($) => $.wikiIssues.create);
  const buttonSize = compact ? "icon-xs" : (size ?? "sm");
  return <>
    <Button type="button" variant={variant} size={buttonSize} aria-label={link} title={compact ? link : undefined} onClick={() => onOpen("link", target)}>
      <Link2 aria-hidden="true" />{compact ? null : link}
    </Button>
    <Button type="button" variant={variant} size={buttonSize} aria-label={create} title={compact ? create : undefined} onClick={() => onOpen("create", target)}>
      <Plus aria-hidden="true" />{compact ? null : create}
    </Button>
  </>;
}

export function WikiThreadIssue({ thread, projectId, onRelink, onUnlink }: {
  thread: WikiThread; projectId: string; onRelink?: () => void; onUnlink?: () => void;
}) {
  const { t } = useT("engineering");
  const path = useWorkspacePaths();
  if (!thread.issueId) return null;
  const locate = t(($) => $.wikiIssues.locate);
  const replace = t(($) => $.wikiIssues.replace);
  const unlink = t(($) => $.wikiIssues.unlink);
  const href = wikiStarMapHref(path.projectDetail(projectId), thread.issueId);
  return <div className="flex min-w-0 items-center gap-1 rounded-md bg-muted/40 px-2 py-1.5" data-wiki-thread-issue>
    <div className="min-w-0 flex-1 overflow-hidden [&_.issue-mention]:mx-0 [&_.issue-mention]:max-w-full">
      <IssueMentionCard issueId={thread.issueId} fallbackLabel={thread.identifier} />
    </div>
    <div className="flex shrink-0 items-center gap-0.5">
      <TooltipHint label={locate}>
        <AppLink href={href} aria-label={locate} className={buttonVariants({ variant: "ghost", size: "icon-xs" })}>
          <Compass aria-hidden="true" />
        </AppLink>
      </TooltipHint>
      {onRelink ? <IconButton size="icon-xs" label={replace} onClick={onRelink}>
        <Link2 aria-hidden="true" />
      </IconButton> : null}
      {onUnlink ? <IconButton size="icon-xs" label={unlink} onClick={onUnlink}>
        <Unlink aria-hidden="true" />
      </IconButton> : null}
    </div>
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
        const issue = await create.mutateAsync({
          title: title.trim(), project_id: projectId, stage: config.data?.engineering.currentStage,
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
