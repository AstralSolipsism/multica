import type { InspirationFocus } from "./types";

const KB_CONTEXT_PREFIX = "<!--kb-ctx:";
const KB_CONTEXT_SUFFIX = "-->";
const CARD_FENCE = "```kb-card";
const RECEIPT_FENCE = "```kb-receipt";
const CLOSING_FENCE = "```";

export interface InspirationKbCard {
  item_key: string;
}

export interface InspirationKbReceipt {
  operation_id: string;
  summary: string[];
  undone?: boolean;
}

export type InspirationChatBlock =
  | { kind: "text"; content: string }
  | { kind: "card"; card: InspirationKbCard }
  | { kind: "receipt"; receipt: InspirationKbReceipt };

export function appendKbContext(content: string, focus: InspirationFocus): string {
  return `${content.trim()}\n${KB_CONTEXT_PREFIX}${JSON.stringify(focus)}${KB_CONTEXT_SUFFIX}`;
}

export function stripKbContext(content: string): string {
  if (!content.includes(KB_CONTEXT_PREFIX)) return content;
  return content
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return !(
        trimmed.startsWith(KB_CONTEXT_PREFIX) &&
        trimmed.endsWith(KB_CONTEXT_SUFFIX)
      );
    })
    .join("\n");
}

/** Split at the first colon only: platform ids may themselves contain colons. */
export function parseKbItemKey(itemKey: string): { platform: string; id: string } | null {
  const colon = itemKey.indexOf(":");
  if (colon <= 0 || colon === itemKey.length - 1) return null;
  return {
    platform: itemKey.slice(0, colon),
    id: itemKey.slice(colon + 1),
  };
}

function parseCard(value: unknown): InspirationKbCard | null {
  if (!value || typeof value !== "object" || !("item_key" in value)) return null;
  const itemKey = value.item_key;
  return typeof itemKey === "string" && parseKbItemKey(itemKey) ? { item_key: itemKey } : null;
}

function parseReceipt(value: unknown): InspirationKbReceipt | null {
  if (!value || typeof value !== "object" || !("operation_id" in value) || !("summary" in value)) return null;
  if (typeof value.operation_id !== "string" || value.operation_id.length === 0) return null;
  if (!Array.isArray(value.summary) || !value.summary.every((line) => typeof line === "string")) return null;
  const undone = "undone" in value ? value.undone : undefined;
  if (undone !== undefined && typeof undone !== "boolean") return null;
  return {
    operation_id: value.operation_id,
    summary: value.summary,
    ...(undone === undefined ? {} : { undone }),
  };
}

function lineEnd(content: string, start: number): number {
  const newline = content.indexOf("\n", start);
  return newline < 0 ? content.length : newline;
}

function afterLine(content: string, start: number): number {
  const end = lineEnd(content, start);
  return end < content.length ? end + 1 : content.length;
}

/**
 * Deterministic line scanner for the two inspiration fences. An unfinished
 * fence is streaming output: keep the prose before it and do not JSON.parse.
 * A closed but malformed fence remains ordinary Markdown, verbatim.
 */
export function parseInspirationChatBlocks(content: string): InspirationChatBlock[] {
  const blocks: InspirationChatBlock[] = [];
  let textStart = 0;
  let cursor = 0;

  const pushText = (end: number) => {
    if (end <= textStart) return;
    const text = content.slice(textStart, end);
    const previous = blocks[blocks.length - 1];
    if (previous?.kind === "text") previous.content += text;
    else blocks.push({ kind: "text", content: text });
  };

  while (cursor < content.length) {
    const end = lineEnd(content, cursor);
    const line = content.slice(cursor, end).trim();
    const kind = line === CARD_FENCE ? "card" : line === RECEIPT_FENCE ? "receipt" : null;
    if (!kind) {
      cursor = afterLine(content, cursor);
      continue;
    }

    pushText(cursor);
    const bodyStart = afterLine(content, cursor);
    let closingStart = bodyStart;
    while (closingStart < content.length) {
      const closingEnd = lineEnd(content, closingStart);
      if (content.slice(closingStart, closingEnd).trim() === CLOSING_FENCE) break;
      closingStart = afterLine(content, closingStart);
    }
    if (closingStart >= content.length) return blocks;

    const closingEnd = lineEnd(content, closingStart);
    const blockEnd = afterLine(content, closingStart);
    const raw = content.slice(bodyStart, closingStart);
    let parsed: InspirationKbCard | InspirationKbReceipt | null = null;
    try {
      const json: unknown = JSON.parse(raw);
      if (kind === "card") {
        parsed = parseCard(json);
      } else {
        parsed = parseReceipt(json);
      }
    } catch {
      // The verbatim fallback below also covers invalid JSON.
    }

    if (parsed && kind === "card") {
      blocks.push({ kind, card: parsed as InspirationKbCard });
      textStart = blockEnd;
    } else if (parsed && kind === "receipt") {
      blocks.push({ kind, receipt: parsed as InspirationKbReceipt });
      textStart = blockEnd;
    } else {
      // Include the opening and closing fences in the Markdown fallback.
      textStart = cursor;
      pushText(blockEnd);
      textStart = blockEnd;
    }
    cursor = blockEnd;
    if (closingEnd === content.length) break;
  }

  pushText(content.length);
  return blocks;
}
