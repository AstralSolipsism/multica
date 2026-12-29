"use client";

import type { WikiCommentAnchor } from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Link2, Plus } from "@multica/ui/icons";
import { useT } from "../../../i18n";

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
