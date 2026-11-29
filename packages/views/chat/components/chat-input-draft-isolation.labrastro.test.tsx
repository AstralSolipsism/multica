import { describe, expect, it, vi } from "vitest";
import { fillChatReplyDraft } from "./labrastro-chat-reply-draft";

describe("chat reply draft fill", () => {
  it("replaces unflushed typing without leaking into a newly selected draft", () => {
    const commitDraft = vi.fn();
    const adoptContent = vi.fn();
    const setEmpty = vi.fn();
    const focus = vi.fn();
    const fill = (draftKey: string, loadedDraftKey: string) => fillChatReplyDraft({
      submitting: false,
      draftKey,
      loadedDraftKey,
      content: "card answer",
      commitDraft,
      adoptContent,
      setEmpty,
      focus,
    });

    fill("__new__", "__new__");
    expect(commitDraft).toHaveBeenLastCalledWith("__new__", "card answer");
    expect(adoptContent).toHaveBeenCalledWith("card answer");
    expect(setEmpty).toHaveBeenCalledWith(false);
    expect(focus).toHaveBeenCalledOnce();

    // An upload-pinned editor must not adopt into the newly selected session.
    fill("session-b", "__new__");
    expect(commitDraft).toHaveBeenLastCalledWith("session-b", "card answer");
    expect(adoptContent).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });
});
