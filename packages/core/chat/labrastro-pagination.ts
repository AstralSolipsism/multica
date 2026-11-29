import type { InfiniteData, QueryFunctionContext } from "@tanstack/react-query";
import { api } from "../api";
import type { ChatMessagesPage } from "../types/chat";

type ChatMessagesCursor = { created_at: string; id: string };
type ChatMessagesPageContext = QueryFunctionContext<readonly unknown[], ChatMessagesCursor | null>;

export async function fetchChatMessagesPage(
  sessionId: string,
  limit: number,
  queryKey: readonly unknown[],
  { pageParam, client, signal }: ChatMessagesPageContext,
): Promise<ChatMessagesPage> {
  // Infinite-query refetches rebuild a fixed NUMBER of pages. New turns
  // otherwise push the oldest loaded rows out of that window, including
  // the row someone is reading. Refill the newest page through its former
  // oldest row before replaying the remaining cursors. Only authoritative
  // responses are retained, so deleted/redacted rows are not resurrected.
  const oldest = pageParam == null
    ? client.getQueryData<InfiniteData<ChatMessagesPage>>(queryKey)?.pages[0]?.messages[0]
    : undefined;
  let page = await api.listChatMessagesPage(sessionId, { before: pageParam, limit });
  while (oldest && !signal.aborted) {
    const boundary = page.messages.findIndex((message) => message.id === oldest.id);
    if (boundary >= 0) {
      const hasMore = page.has_more || boundary > 0;
      return {
        ...page,
        messages: page.messages.slice(boundary),
        has_more: hasMore,
        next_cursor: hasMore ? { id: oldest.id, created_at: oldest.created_at } : null,
      };
    }
    const first = page.messages[0];
    if (!first || !page.has_more || !page.next_cursor ||
      Date.parse(first.created_at) < Date.parse(oldest.created_at)) break;
    const older = await api.listChatMessagesPage(sessionId, { before: page.next_cursor, limit });
    page = { ...older, messages: [...older.messages, ...page.messages] };
  }
  return page;
}
