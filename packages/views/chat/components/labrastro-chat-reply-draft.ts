interface FillChatReplyDraftOptions {
  submitting: boolean;
  draftKey: string;
  loadedDraftKey: string;
  content: string;
  commitDraft: (key: string, markdown: string) => void;
  adoptContent: (markdown: string) => void;
  setEmpty: (empty: boolean) => void;
  focus: () => void;
}

export function fillChatReplyDraft({
  submitting,
  draftKey,
  loadedDraftKey,
  content,
  commitDraft,
  adoptContent,
  setEmpty,
  focus,
}: FillChatReplyDraftOptions) {
  if (submitting) return;
  commitDraft(draftKey, content);
  // While an upload pins another draft, the deferred switch adopts this slot.
  if (loadedDraftKey !== draftKey) return;
  // Card fills must bypass the focused-and-dirty synchronized-value guard.
  adoptContent(content);
  setEmpty(!content.trim());
  focus();
}
