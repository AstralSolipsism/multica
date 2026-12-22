import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { inspirationKeys } from "../api";
import type * as WorkspaceStorage from "../platform/workspace-storage";
import type { WSMessage } from "../types/events";
import { createLabrastroRealtimeMessageHandler } from "./labrastro-realtime-patches";

vi.mock("../platform/workspace-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof WorkspaceStorage>()),
  getCurrentWsId: () => "ws-a",
}));

it.each([
  { payload: { via: "web" as const, detail: "items", workspace_id: "ws-b" }, target: "ws-b" },
  { payload: { via: "web" as const, detail: "items" }, target: "ws-a" },
])("invalidates the event workspace instead of assuming the open workspace", ({ payload, target }) => {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  const handle = createLabrastroRealtimeMessageHandler(queryClient, vi.fn(), vi.fn(), vi.fn());

  handle({ type: "inspiration:updated", payload } as WSMessage);

  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: inspirationKeys.all(target) });
});
