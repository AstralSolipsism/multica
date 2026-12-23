import type { InfiniteData, QueryFunctionContext } from "@tanstack/react-query";
import { api } from "../api";
import type { ChatMessagesPage } from "../types/chat";

type ChatMessagesCursor = { created_at: string; id: string };
type ChatMessagesPageContext = QueryFunctionContext<readonly unknown[], ChatMessagesCursor | null>;

// Maximum accepted by parseChatMessagesPageParams on the server.
const REFRESH_LIMIT = 100;

export async function fetchChatMessagesPage(
  sessionId: string,
  limit: number,
  queryKey: readonly unknown[],
  { pageParam, client }: ChatMessagesPageContext,
): Promise<ChatMessagesPage> {
  // Infinite refetches replay a fixed number of pages. Give the newest
  // page room for new turns in one request, then resume at the old boundary
  // when it's still visible. Otherwise slide forward with the server cursor.
  const oldest = pageParam == null
    ? client.getQueryData<InfiniteData<ChatMessagesPage>>(queryKey)?.pages[0]?.messages[0]
    : undefined;
  const page = await api.listChatMessagesPage(sessionId, {
    before: pageParam,
    limit: oldest ? REFRESH_LIMIT : limit,
  });
  if (!oldest) return page;
  const boundary = page.messages.findIndex((message) => message.id === oldest.id);
  if (boundary <= 0) return page;
  const { id, created_at } = page.messages[boundary]!;
  return {
    ...page,
    messages: page.messages.slice(boundary),
    has_more: true,
    next_cursor: { id, created_at },
  };
}
