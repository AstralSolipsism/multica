import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@multica/core/api";
import {
  resolveChatSendAttemptSession,
  sendChatMessageAttempt,
} from "./labrastro-chat-send-attempt";

vi.mock("@multica/core/api", () => ({ api: { sendChatMessage: vi.fn() } }));

describe("chat controller send attempts", () => {
  beforeEach(() => { vi.mocked(api.sendChatMessage).mockReset(); });

  it("retries a lost first-send response with the same session and submission id", async () => {
    const ensureSession = vi.fn().mockResolvedValue("new-session");
    const attempt = { submissionId: "stable-submission-id", sessionId: undefined as string | undefined };
    expect(await resolveChatSendAttemptSession(attempt, ensureSession)).toBe("new-session");
    expect(attempt.sessionId).toBe("new-session");

    vi.mocked(api.sendChatMessage).mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({} as never);
    await expect(sendChatMessageAttempt("new-session", "hello", undefined, attempt)).rejects.toThrow("response lost");
    expect(await resolveChatSendAttemptSession(attempt, ensureSession)).toBe("new-session");
    await sendChatMessageAttempt("new-session", "hello", undefined, attempt);

    expect(ensureSession).toHaveBeenCalledOnce();
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(1, "new-session", "hello", undefined, "stable-submission-id");
    expect(api.sendChatMessage).toHaveBeenNthCalledWith(2, "new-session", "hello", undefined, "stable-submission-id");
  });
});
