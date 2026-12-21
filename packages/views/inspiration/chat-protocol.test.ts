import { describe, expect, it } from "vitest";
import {
  appendKbContext,
  parseInspirationChatBlocks,
  parseKbItemKey,
  stripKbContext,
} from "./chat-protocol";

const focus = { view: "review", item: "bilibili:abc" } as const;

describe("inspiration chat context protocol", () => {
  it("appends one hidden context line and strips it from either bubble", () => {
    const wire = appendKbContext("  找几段赋格样例\n", focus);
    expect(wire).toBe(
      '找几段赋格样例\n<!--kb-ctx:{"view":"review","item":"bilibili:abc"}-->',
    );
    expect(stripKbContext(wire)).toBe("找几段赋格样例");
    expect(stripKbContext(`回答\n${wire.split("\n")[1]}`)).toBe("回答");
  });

  it("keeps non-protocol comments and ordinary text intact", () => {
    const text = "before <!--kb-ctx:not-a-line--> after\n<!-- ordinary -->";
    expect(stripKbContext(text)).toBe(text);
  });
});

describe("inspiration chat fence scanner", () => {
  it("dispatches cards and receipts while preserving surrounding Markdown", () => {
    const blocks = parseInspirationChatBlocks(
      '先看这条：\n```kb-card\n{"item_key":"bilibili:BV:123"}\n```\n已经办妥。\n```kb-receipt\n{"operation_id":"op-1","summary":["已通过审批","已上架"]}\n```',
    );
    expect(blocks).toEqual([
      { kind: "text", content: "先看这条：\n" },
      { kind: "card", card: { item_key: "bilibili:BV:123" } },
      { kind: "text", content: "已经办妥。\n" },
      {
        kind: "receipt",
        receipt: { operation_id: "op-1", summary: ["已通过审批", "已上架"] },
      },
    ]);
  });

  it("hides an unfinished streaming fence without parsing its partial JSON", () => {
    expect(
      parseInspirationChatBlocks('可见文字\n```kb-card\n{"item_key":'),
    ).toEqual([{ kind: "text", content: "可见文字\n" }]);
    expect(parseInspirationChatBlocks("```kb-receipt\n{")).toEqual([]);
  });

  it("degrades invalid closed JSON and invalid payloads to verbatim Markdown", () => {
    const invalidJson = '```kb-card\n{not json}\n```';
    const invalidReceipt = '```kb-receipt\n{"operation_id":"op-1","summary":[42]}\n```';
    const invalidCard = '```kb-card\n{"item_key":"missing-colon"}\n```';
    expect(parseInspirationChatBlocks(invalidJson)).toEqual([
      { kind: "text", content: invalidJson },
    ]);
    expect(parseInspirationChatBlocks(invalidReceipt)).toEqual([
      { kind: "text", content: invalidReceipt },
    ]);
    expect(parseInspirationChatBlocks(invalidCard)).toEqual([
      { kind: "text", content: invalidCard },
    ]);
  });

  it("splits item keys at the first colon and rejects incomplete keys", () => {
    expect(parseKbItemKey("bilibili:BV:123")).toEqual({
      platform: "bilibili",
      id: "BV:123",
    });
    expect(parseKbItemKey("missing-colon")).toBeNull();
    expect(parseKbItemKey("platform:")).toBeNull();
  });
});
