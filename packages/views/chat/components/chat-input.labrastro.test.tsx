import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import { DRAFT_NEW_SESSION } from "@multica/core/chat";
import { useChatSendAttempt } from "./labrastro-chat-send-attempt";

const draft = {
  draftKey: DRAFT_NEW_SESSION,
  content: "hello",
  sent: "hello",
  attachmentIds: [] as string[],
};

function renderAttempts() {
  return renderHook(() => useChatSendAttempt(DRAFT_NEW_SESSION, "agent-1", null));
}

describe("chat send identity", () => {
  it("reuses failed submissions and retires the id after success or edited input", () => {
    const { result } = renderAttempts();
    const first = result.current.begin(draft);
    expect(first.attempt.submissionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.current.begin(draft)).toBe(first);

    result.current.retireDraft(DRAFT_NEW_SESSION, "changed");
    result.current.retireDraft(DRAFT_NEW_SESSION, "hello");
    const edited = result.current.begin(draft);
    expect(edited.attempt.submissionId).not.toBe(first.attempt.submissionId);

    result.current.accepted(edited);
    expect(result.current.begin(draft).attempt.submissionId).not.toBe(edited.attempt.submissionId);
  });
});

describe("chat send identity with page context", () => {
  const withPage = {
    ...draft,
    content: "why now?",
    sent: "[MUL-1](mention://issue/issue-1)\n\nwhy now?",
  };

  it("reuses the id when the full payload is unchanged across a lost response", () => {
    const { result } = renderAttempts();
    const first = result.current.begin(withPage);
    expect(result.current.begin(withPage)).toBe(first);
  });

  it("mints a fresh id when the page context is removed before the retry", () => {
    const { result } = renderAttempts();
    const first = result.current.begin(withPage);
    const retried = result.current.begin({ ...withPage, sent: "why now?" });
    expect(retried.attempt.submissionId).not.toBe(first.attempt.submissionId);
  });

  it("mints a fresh id when a page context is added before the retry", () => {
    const { result } = renderAttempts();
    const plain = { ...withPage, sent: "why now?" };
    const first = result.current.begin(plain);
    expect(result.current.begin(withPage).attempt.submissionId).not.toBe(first.attempt.submissionId);
  });

  it("mints a fresh id when a page context is swapped before the retry", () => {
    const { result } = renderAttempts();
    const first = result.current.begin(withPage);
    const swapped = { ...withPage, sent: "[MUL-2](mention://issue/issue-2)\n\nwhy now?" };
    expect(result.current.begin(swapped).attempt.submissionId).not.toBe(first.attempt.submissionId);
  });
});
