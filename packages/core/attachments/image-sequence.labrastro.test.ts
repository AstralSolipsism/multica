// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Attachment } from "../types/attachment";
import { matchAttachmentByURL, selectStandaloneAttachments } from "./image-sequence";

function attachment(over: Partial<Attachment> & { id: string }): Attachment {
  return {
    workspace_id: "ws",
    issue_id: null,
    comment_id: null,
    chat_session_id: null,
    chat_message_id: null,
    uploader_type: "member",
    uploader_id: "u1",
    filename: "shot.png",
    url: `https://cdn.example.com/${over.id}.png`,
    download_url: `/api/attachments/${over.id}/download`,
    markdown_url: `https://api.example.com/api/attachments/${over.id}/download`,
    content_type: "image/png",
    size_bytes: 100,
    created_at: "2026-08-05T00:00:00Z",
    ...over,
  } as Attachment;
}

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

describe("Labrastro relative attachment filenames", () => {
  it("falls back to relative filename matching for attached files", () => {
    const failShot = attachment({ id: UUID_A, filename: "s-fail.png" });
    const unicodeShot = attachment({ id: UUID_B, filename: "图 v2.png" });
    const list = [failShot, unicodeShot];

    expect(matchAttachmentByURL("s-fail.png", list)).toBe(failShot);
    expect(matchAttachmentByURL("./s-fail.png", list)).toBe(failShot);
    expect(matchAttachmentByURL("screenshots/s-fail.png", list)).toBe(failShot);
    expect(matchAttachmentByURL("%E5%9B%BE%20v2.png", list)).toBe(unicodeShot);

    expect(matchAttachmentByURL("/s-fail.png", list)).toBeUndefined();
    expect(matchAttachmentByURL("https://example.com/s-fail.png", list)).toBeUndefined();
    expect(matchAttachmentByURL("file:///tmp/s-fail.png", list)).toBeUndefined();
    expect(matchAttachmentByURL("s-fail.png?v=1", list)).toBeUndefined();
    expect(matchAttachmentByURL("s-fail.png#section", list)).toBeUndefined();
    expect(matchAttachmentByURL("../s-fail.png", list)).toBeUndefined();

    const dupA = attachment({ id: UUID_A, filename: "shot.png" });
    const dupB = attachment({ id: UUID_B, filename: "shot.png" });
    expect(matchAttachmentByURL("before/shot.png", [dupA, dupB])).toBeUndefined();
    expect(matchAttachmentByURL("shot.png", [dupA, dupB])).toBeUndefined();
  });

  it("drops attachments referenced inline by relative filename without hiding prose or code mentions", () => {
    const inlineRel = attachment({ id: UUID_A, filename: "s-fail.png" });
    const proseMentioned = attachment({ id: UUID_B, filename: "alone.png" });
    const content = [
      "See alone.png and `![code](alone.png)` below:",
      "![failure](./s-fail.png)",
    ].join("\n\n");
    expect(selectStandaloneAttachments(content, [inlineRel, proseMentioned]).map((a) => a.id)).toEqual([UUID_B]);
  });
});
