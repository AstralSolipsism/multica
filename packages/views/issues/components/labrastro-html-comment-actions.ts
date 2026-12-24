import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { useCommentDraftStore } from "@multica/core/issues/stores";
import type { HtmlBlockHostActions } from "../../editor/html-block-host-actions";
import type { CommentInputRef } from "./comment-input";

export function useLabrastroHtmlCommentActions({
  issueId,
  submitComment,
  scrollToTimelineBottom,
  commentInputRef,
  commentInputReady,
  composerRef,
  commentDraftRequest,
  loading,
  landingChromeHeld,
  onCommentDraftRequestHandled,
}: {
  issueId: string;
  submitComment: (content: string) => Promise<string | false | null | undefined>;
  scrollToTimelineBottom: (commentId: string) => void;
  commentInputRef: RefObject<CommentInputRef | null>;
  commentInputReady: boolean;
  composerRef: RefObject<HTMLDivElement | null>;
  commentDraftRequest?: { content: string; token: number } | null;
  loading: boolean;
  landingChromeHeld: boolean;
  onCommentDraftRequestHandled?: () => void;
}): HtmlBlockHostActions {
  const submitHtmlComment = useCallback(async (content: string) => {
    const commentId = await submitComment(content);
    if (!commentId) return false;
    scrollToTimelineBottom(commentId);
    return true;
  }, [submitComment, scrollToTimelineBottom]);

  const fillHtmlCommentDraft = useCallback((content: string) => {
    commentInputRef.current?.adoptContent(content);
    useCommentDraftStore.getState().setDraft(`new:${issueId}`, content);
    composerRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    commentInputRef.current?.focus();
  }, [commentInputRef, composerRef, issueId]);

  const handledCommentDraftToken = useRef(0);
  useEffect(() => {
    if (!commentDraftRequest || loading || landingChromeHeld || !commentInputReady || !commentInputRef.current
      || handledCommentDraftToken.current === commentDraftRequest.token) return;
    handledCommentDraftToken.current = commentDraftRequest.token;
    fillHtmlCommentDraft(commentDraftRequest.content);
    onCommentDraftRequestHandled?.();
  }, [commentDraftRequest, loading, landingChromeHeld, commentInputReady, commentInputRef, fillHtmlCommentDraft, onCommentDraftRequestHandled]);

  return useMemo(() => ({
    submitComment: submitHtmlComment,
    fillComment: fillHtmlCommentDraft,
  }), [submitHtmlComment, fillHtmlCommentDraft]);
}
