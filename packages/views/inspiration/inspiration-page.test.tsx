import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as CoreApi from "@multica/core/api";
import {
  api,
  InspirationItemDetailSchema,
  InspirationItemListSchema,
  InspirationManagementAgentSchema,
  InspirationStatusSchema,
  type InspirationStatus,
} from "@multica/core/api";
import type { InspirationFocus } from "./types";
import contract from "../../core/api/__fixtures__/inspiration-contract.v1.json";
import zhHansInspiration from "../locales/zh-Hans/inspiration.json";
import { InspirationPage } from "./inspiration-page";

let workspaceId = "ws-a";
let callerRole: "admin" | "member" = "member";
let health: InspirationStatus["health"];

vi.mock("@multica/core/paths", () => ({
  useCurrentWorkspace: () => ({ id: workspaceId }),
}));
vi.mock("@multica/core/permissions", () => ({
  useCurrentMember: () => ({ role: "member", isLoading: false }),
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getBaseUrl: vi.fn(() => "https://api.example.test"),
    getInspirationStatus: vi.fn(async () => InspirationStatusSchema.parse({
      caller: { user_id: "u1", name: "Member", role: callerRole },
      categories: [], concepts: [], gallery_total: 0, my_pending_total: 0, ingest_running_total: 0,
      health,
    })),
    getInspirationManagementAgent: vi.fn(async () => InspirationManagementAgentSchema.parse({
      agent_id: "agent-1",
      agent: { id: "agent-1", name: "Manager", avatar_url: null },
      caller: { user_id: "u1", name: "Member", role: "member" },
    })),
    listInspirationItems: vi.fn(),
    getInspirationItem: vi.fn(),
  },
}));
vi.mock("./inspiration-chat", () => ({
  InspirationAgentPicker: () => null,
  InspirationChat: ({ focus }: { focus: InspirationFocus }) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>{open ? "chat open" : "chat closed"}</button>
        <span>chat item: {focus.item ?? "none"}</span>
      </>
    );
  },
}));
vi.mock("./ingest-control", () => ({ InspirationIngestControl: () => null }));
vi.mock("./review", () => ({ InspirationReview: () => null }));
vi.mock("./submissions", () => ({ InspirationSubmissions: () => null }));
vi.mock("./wiki", () => ({
  InspirationWiki: ({ selectedConceptId, onSelectConcept }: {
    selectedConceptId: string | null;
    onSelectConcept: (conceptId: string) => void;
  }) => <button onClick={() => onSelectConcept("concept-a")}>{selectedConceptId ?? "no concept"}</button>,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listInspirationItems).mockImplementation(async () => InspirationItemListSchema.parse({
    total: workspaceId === "ws-a" ? 1 : 0,
    items: workspaceId === "ws-a" ? [contract.items.items[0]] : [],
  }));
  vi.mocked(api.getInspirationItem).mockImplementation(async () =>
    InspirationItemDetailSchema.parse(contract.item_video));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  workspaceId = "ws-a";
  callerRole = "member";
  health = undefined;
});

const degradedHealth: NonNullable<InspirationStatus["health"]> = {
  status: "degraded",
  model_circuits: ["openai"],
  source_circuits: ["douyin"],
  original_error_count: 2,
  derived_missing_count: 1,
  derived_unsynced_count: 3,
  gpu_deferred: { count: 4, since: 1760000000 },
};

it("summarizes every degraded health signal for an administrator", async () => {
  callerRole = "admin";
  health = degradedHealth;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}><InspirationPage /></QueryClientProvider>
    </I18nProvider>,
  );

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("灵感库运行异常");
  expect(alert).toHaveTextContent("模型熔断：openai");
  expect(alert).toHaveTextContent("来源熔断：douyin");
  expect(alert).toHaveTextContent("原件错误：2");
  expect(alert).toHaveTextContent("派生缺件：1");
  expect(alert).toHaveTextContent("派生未同步：3");
  expect(alert).toHaveTextContent("GPU 连续推迟：4");
});

it.each([
  { role: "admin" as const, value: { ...degradedHealth, status: "ok" as const } },
  { role: "member" as const, value: degradedHealth },
])("does not render health details for $role with $value.status status", async ({ role, value }) => {
  callerRole = role;
  health = value;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}><InspirationPage /></QueryClientProvider>
    </I18nProvider>,
  );

  await waitFor(() => expect(screen.queryByLabelText("正在加载灵感库")).not.toBeInTheDocument());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("resets the real player, drawer and chat focus on workspace change but not view change", async () => {
  const anchored = {
    ...contract.items.items[0],
    slice: null,
    anchor: `${contract.item_video.item_key}@12500-17500:L2-3`,
  };
  vi.mocked(api.listInspirationItems).mockImplementation(async () => InspirationItemListSchema.parse({
    total: workspaceId === "ws-a" ? 1 : 0,
    items: workspaceId === "ws-a" ? [anchored] : [],
  }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pageTree = () => (
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}><InspirationPage /></QueryClientProvider>
    </I18nProvider>
  );
  const view = render(pageTree());
  fireEvent.click(await screen.findByRole("button", { name: "播放视频切片：镜头构图" }));
  const video = document.querySelector("video")!;
  fireEvent.loadedMetadata(video);

  expect(video.currentTime).toBe(12.5);
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(screen.getByText(`chat item: ${anchored.item_key}`)).toBeInTheDocument();
  vi.mocked(video.pause).mockClear();
  fireEvent.click(screen.getByRole("button", { name: "概念 Wiki" }));
  expect(document.querySelector("video")).toBe(video);
  fireEvent.click(screen.getByRole("button", { name: "画廊" }));
  expect(document.querySelector("video")).toBe(video);
  expect(video.pause).not.toHaveBeenCalled();

  workspaceId = "ws-b";
  view.rerender(pageTree());

  await waitFor(() => expect(document.querySelector("video")).toBeNull());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText("镜头构图")).not.toBeInTheDocument();
  expect(await screen.findByText("chat item: none")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "chat closed" })).toBeInTheDocument();
  expect(video.pause).toHaveBeenCalled();
  expect(video.load).toHaveBeenCalled();
  expect(api.getInspirationItem).not.toHaveBeenCalledWith("ws-b", "douyin", anchored.platform_item_id);
});

it("resets view, concept selection and chat when the workspace changes in place", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pageTree = () => (
    <I18nProvider locale="zh-Hans" resources={{ "zh-Hans": { inspiration: zhHansInspiration } }}>
      <QueryClientProvider client={queryClient}><InspirationPage /></QueryClientProvider>
    </I18nProvider>
  );
  const view = render(pageTree());
  fireEvent.click(await screen.findByRole("button", { name: "概念 Wiki" }));
  fireEvent.click(screen.getByRole("button", { name: "no concept" }));
  fireEvent.click(screen.getByRole("button", { name: "chat closed" }));
  expect(screen.getByRole("button", { name: "chat open" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "concept-a" })).toBeInTheDocument();

  workspaceId = "ws-b";
  view.rerender(pageTree());

  expect(await screen.findByRole("button", { name: "chat closed" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "画廊" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("button", { name: "概念 Wiki" }));
  expect(screen.getByRole("button", { name: "no concept" })).toBeInTheDocument();
});
