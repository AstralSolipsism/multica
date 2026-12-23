import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as CoreApi from "@multica/core/api";
import {
  InspirationManagementAgentSchema,
  InspirationStatusSchema,
  type InspirationStatus,
} from "@multica/core/api";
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
  },
}));
vi.mock("./player", () => ({
  InspirationPlayerProvider: ({ children }: { children: ReactNode }) => children,
  InspirationPlayerSurface: () => null,
  useInspirationPlayer: () => ({ activeItem: null, drawerItem: null }),
}));
vi.mock("./inspiration-chat", () => ({
  InspirationAgentPicker: () => null,
  InspirationChat: () => {
    const [open, setOpen] = useState(false);
    return <button onClick={() => setOpen(true)}>{open ? "chat open" : "chat closed"}</button>;
  },
}));
vi.mock("./gallery", () => ({ InspirationGallery: () => null }));
vi.mock("./ingest-control", () => ({ InspirationIngestControl: () => null }));
vi.mock("./review", () => ({ InspirationReview: () => null }));
vi.mock("./submissions", () => ({ InspirationSubmissions: () => null }));
vi.mock("./wiki", () => ({
  InspirationWiki: ({ selectedConceptId, onSelectConcept }: {
    selectedConceptId: string | null;
    onSelectConcept: (conceptId: string) => void;
  }) => <button onClick={() => onSelectConcept("concept-a")}>{selectedConceptId ?? "no concept"}</button>,
}));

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
