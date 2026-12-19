import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { api } from "@multica/core/api";
import { resolveChatSendAttemptSession } from "./labrastro-chat-send-attempt";
import { useChatResumeFollow } from "./labrastro-chat-resume-follow";

vi.mock("@multica/core/api", () => ({ api: { sendChatMessage: vi.fn() } }));

describe("chat controller send attempts", () => {
  beforeEach(() => { vi.mocked(api.sendChatMessage).mockReset(); });

  it("retries a lost first-send response with the same session and submission id", async () => {
    const ensureSession = vi.fn().mockResolvedValue("new-session");
    const attempt = { submissionId: "stable-submission-id", sessionId: undefined as string | undefined };
    expect(await resolveChatSendAttemptSession(attempt, ensureSession)).toBe("new-session");
    expect(attempt.sessionId).toBe("new-session");

    vi.mocked(api.sendChatMessage).mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({} as never);
    const options = { queue: true, workspace: { workspaceId: "ws-1" } };
    await expect(
      api.sendChatMessage("new-session", "hello", undefined, attempt.submissionId, options),
    ).rejects.toThrow("response lost");
    expect(await resolveChatSendAttemptSession(attempt, ensureSession)).toBe("new-session");
    await api.sendChatMessage("new-session", "hello", undefined, attempt.submissionId, options);

    expect(ensureSession).toHaveBeenCalledOnce();
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(1, "new-session", "hello", undefined, "stable-submission-id", options);
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(2, "new-session", "hello", undefined, "stable-submission-id", options);
  });
});

describe("chat controller follow resume", () => {
  it("bumps the follow-resume nonce when the send's session stays in view", () => {
    const { result } = renderHook(() => useChatResumeFollow());
    act(() => result.current.resumeFollow(true));
    expect(result.current.resumeFollowNonce).toBe(1);
  });

  it("keeps the follow alone when the user navigated to another session mid-send", () => {
    const { result } = renderHook(() => useChatResumeFollow());
    act(() => result.current.resumeFollow(false));
    expect(result.current.resumeFollowNonce).toBe(0);
  });
});
