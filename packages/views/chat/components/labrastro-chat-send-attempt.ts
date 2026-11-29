import { useMemo, useRef } from "react";
import { api } from "@multica/core/api";
import { DRAFT_NEW_SESSION } from "@multica/core/chat";
import type { ChatSendAttempt } from "@multica/core/types";
import { createSafeId } from "@multica/core/utils";

interface PendingChatSend {
  target: string;
  draftKey: string;
  /** Raw draft body at send — the draft-edit check compares it. */
  content: string;
  /** Full payload actually sent, including the page-context mention. */
  sent: string;
  attachments: string;
  attempt: ChatSendAttempt;
}

/** Retains one in-flight submission identity per send target. */
export function useChatSendAttempt(
  draftKey: string,
  selectedAgentId: string | null,
  projectId: string | null | undefined,
) {
  const sends = useRef(new Map<string, PendingChatSend>());
  const target = useRef("");
  // A new-session draft keys by agent AND project — both pick the session lazily.
  target.current = JSON.stringify([
    draftKey,
    draftKey === DRAFT_NEW_SESSION ? selectedAgentId : null,
    draftKey === DRAFT_NEW_SESSION ? projectId : null,
  ]);

  return useMemo(() => ({
    retireDraft(key: string, markdown: string) {
      // Editing the draft makes its retry a new logical send.
      for (const [sendTarget, submission] of sends.current) {
        if (submission.draftKey === key && submission.content !== markdown.trim()) {
          sends.current.delete(sendTarget);
        }
      }
    },
    begin(input: {
      draftKey: string;
      content: string;
      sent: string;
      attachmentIds: string[];
    }) {
      const attachmentKey = JSON.stringify([...input.attachmentIds].sort());
      let submission = sends.current.get(target.current);
      if (!submission || submission.sent !== input.sent || submission.attachments !== attachmentKey) {
        submission = {
          target: target.current,
          draftKey: input.draftKey,
          content: input.content,
          sent: input.sent,
          attachments: attachmentKey,
          attempt: { submissionId: createSafeId() },
        };
        sends.current.set(target.current, submission);
      }
      return submission;
    },
    accepted(submission: PendingChatSend) {
      // A later deliberate repeat of the same text must take a fresh identity.
      if (sends.current.get(submission.target) === submission) {
        sends.current.delete(submission.target);
      }
    },
  }), []);
}

export function createChatSendAttempt(): ChatSendAttempt {
  return { submissionId: createSafeId() };
}

/** Pins lazy session creation so a lost response retries against the same receipt. */
export async function resolveChatSendAttemptSession(
  attempt: ChatSendAttempt,
  ensureSession: () => Promise<string | null>,
): Promise<string | null> {
  const sessionId = attempt.sessionId ?? await ensureSession();
  if (sessionId) attempt.sessionId = sessionId;
  return sessionId;
}

export function sendChatMessageAttempt(
  sessionId: string,
  content: string,
  attachmentIds: string[] | undefined,
  attempt: ChatSendAttempt,
) {
  return api.sendChatMessage(sessionId, content, attachmentIds, attempt.submissionId);
}
