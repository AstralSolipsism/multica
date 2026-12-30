/**
 * @vitest-environment jsdom
 */
import { expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { setApiInstance } from "../api";
import type { ApiClient } from "../api/client";
import type { InboxItem } from "../types";
import {
  useArchiveInbox,
  useMarkInboxRead,
  useMarkInboxUnread,
} from "./mutations";
import { inboxKeys } from "./queries";
import { createQueryClient } from "../query-client";

vi.mock("../hooks", () => ({
  useWorkspaceId: () => "workspace-1",
}));

const WORKSPACE_ID = "workspace-1";

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "inbox-1",
    workspace_id: WORKSPACE_ID,
    recipient_type: "member",
    recipient_id: "member-1",
    actor_type: "agent",
    actor_id: "agent-1",
    type: "new_comment",
    severity: "info",
    issue_id: "issue-1",
    title: "Issue title",
    body: null,
    issue_status: null,
    read: false,
    archived: true,
    created_at: "2026-06-15T08:00:00Z",
    details: null,
    ...overrides,
  };
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

it.each([useMarkInboxRead, useMarkInboxUnread, useArchiveInbox])(
  "restores a refresh interrupted by a single-item optimistic write (%s)", async (useWrite) => {
    const qc = createQueryClient();
    const old = item({ archived: false });
    const added = item({ id: "new", issue_id: "new-issue", archived: false });
    let release!: (rows: InboxItem[]) => void;
    const listInbox = vi.fn<() => Promise<InboxItem[]>>()
      .mockResolvedValueOnce([old])
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValue([added, old]);
    const write = vi.fn(async () => old);
    setApiInstance({ markInboxRead: async () => ({ count: 1 }), markInboxUnread: write, archiveInbox: write } as unknown as ApiClient);
    const { result, unmount } = renderHook(() => ({
      list: useQuery({ queryKey: inboxKeys.list(WORKSPACE_ID), queryFn: listInbox }),
      write: useWrite(),
    }), { wrapper: createWrapper(qc) });
    try {
      await waitFor(() => expect(result.current.list.data).toEqual([old]));
      let refetch!: Promise<void>;
      act(() => { refetch = qc.refetchQueries({ queryKey: inboxKeys.list(WORKSPACE_ID) }); });
      await act(async () => { await result.current.write.mutateAsync(old.id); });
      await act(async () => { release([old]); await refetch; });
      await waitFor(() => expect(result.current.list.data).toEqual([added, old]));
      expect(listInbox).toHaveBeenCalledTimes(3);
    } finally { unmount(); qc.clear(); }
  },
);


it("reconciles a refresh started while a read mutation is pending, without requiring a WS echo", async () => {
  const qc = createQueryClient();
  const old = item({ archived: false, read: false });
  let releaseWrite!: () => void;
  let releaseRead!: (rows: InboxItem[]) => void;
  let server = [old];
  const listInbox = vi.fn<() => Promise<InboxItem[]>>()
    .mockResolvedValueOnce([old])
    .mockImplementationOnce(() => new Promise((resolve) => { releaseRead = resolve; }))
    .mockImplementation(async () => server);
  const markInboxRead = vi.fn(async () => {
    await new Promise<void>((resolve) => { releaseWrite = resolve; });
    server = [{ ...old, read: true }];
    return { count: 1 };
  });
  setApiInstance({ markInboxRead } as unknown as ApiClient);
  const { result, unmount } = renderHook(() => ({
    list: useQuery({ queryKey: inboxKeys.list(WORKSPACE_ID), queryFn: listInbox }),
    write: useMarkInboxRead(),
  }), { wrapper: createWrapper(qc) });
  try {
    await waitFor(() => expect(result.current.list.data).toEqual([old]));
    act(() => result.current.write.mutate(old.id));
    await waitFor(() => expect(markInboxRead).toHaveBeenCalledTimes(1));
    let refetch!: Promise<void>;
    act(() => { refetch = qc.invalidateQueries({ queryKey: inboxKeys.list(WORKSPACE_ID) }); });
    await act(async () => { releaseWrite(); });
    await waitFor(() => expect(result.current.write.isSuccess).toBe(true));
    await act(async () => { releaseRead([old]); await refetch; });
    await waitFor(() => expect(result.current.list.data).toEqual([{ ...old, read: true }]));
    await waitFor(() => expect(listInbox).toHaveBeenCalledTimes(3));
  } finally { unmount(); qc.clear(); }
});
