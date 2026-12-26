import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setApiInstance } from "@multica/core/api";
import { ApiClient } from "@multica/core/api/client";
import { I18nProvider } from "@multica/core/i18n/react";
import { agentTaskSnapshotOptions } from "@multica/core/agents";
import { chatSessionsOptions } from "@multica/core/chat/queries";
import {
  quotaSourceListOptions,
  runtimeHostMetricsRefetchInterval,
  runtimeProfileListOptions,
  workspaceQuotaSourceListOptions,
  workspaceRuntimeRateLimitsOptions,
} from "@multica/core/runtimes";
import { qoderOptions, type QoderConnection } from "@multica/core/runtimes/qoder";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import type { AgentRuntime } from "@multica/core/types";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import enCommon from "../../locales/en/common.json";
import enLayout from "../../locales/en/layout.json";
import enRuntimes from "../../locales/en/runtimes.json";
import enQuota from "../../locales/en/quota.json";
import enForkUi from "../../locales/en/fork-ui.json";
import type { WorkspaceQuotaSource } from "@multica/core/api";
import { RuntimesPage } from "./runtimes-page";

afterEach(() => {
  vi.unstubAllGlobals();
});

const TEST_RESOURCES = {
  en: { common: enCommon, layout: enLayout, runtimes: enRuntimes, quota: enQuota, "fork-ui": enForkUi },
};
const WS = "ws-test";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => WS }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ isLoading: false, user: { id: "user-1" } }),
}));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    runtimeDetail: (id: string) => `/runtimes/${id}`,
    runtimeSettings: (machineId: string, id: string) =>
      `/runtimes/${machineId}/runtime/${id}`,
  }),
  useRequiredWorkspaceSlug: () => "workspace-test",
}));
vi.mock("@multica/core/realtime", () => ({ useWSEvent: () => {} }));
vi.mock("@multica/core/onboarding", () => ({
  memberNeedsMikaSetup: () => false,
  useBootstrapMika: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));
vi.mock("../../navigation", () => ({
  AppLink: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
  rowLinkInteractiveProps: {},
  useNavigation: () => ({ push: vi.fn() }),
  useIntentNavigate: () => vi.fn(),
  useRowLink: () => () => ({
    onClick: vi.fn(), onAuxClick: vi.fn(), onMouseEnter: vi.fn(),
  }),
}));

const NOW = Date.now();
function makeRuntime(overrides: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "rt-claude",
    workspace_id: WS,
    daemon_id: "daemon-1",
    name: "Claude (dev-machine.local)",
    runtime_mode: "local",
    provider: "claude",
    launch_header: "",
    status: "online",
    device_info: "dev-machine.local · claude 1.0.0",
    metadata: {},
    owner_id: "user-1",
    visibility: "private",
    last_seen_at: new Date(NOW - 5_000).toISOString(),
    created_at: new Date(NOW - 60_000).toISOString(),
    updated_at: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  };
}

const qoder: QoderConnection = {
  configured: false,
  available: true,
  name: "",
  baseUrl: "",
  environmentId: "",
  hasToken: false,
  repositories: [],
  enabled: false,
  status: "",
  lastError: "",
  maxConcurrency: 3,
  runTimeoutMinutes: 60,
  activeRuns: 0,
  queuedRuns: 0,
};

function renderPage(runtimes: AgentRuntime[]) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(runtimeListOptions(WS).queryKey, runtimes);
  qc.setQueryData(runtimeProfileListOptions(WS).queryKey, []);
  qc.setQueryData(agentListOptions(WS).queryKey, []);
  qc.setQueryData(memberListOptions(WS).queryKey, []);
  qc.setQueryData(agentTaskSnapshotOptions(WS).queryKey, []);
  qc.setQueryData(chatSessionsOptions(WS).queryKey, []);
  qc.setQueryData(qoderOptions(WS).queryKey, qoder);
  qc.setQueryData(quotaSourceListOptions().queryKey, { encryption_configured: true, sources: [] });
  qc.setQueryData(workspaceQuotaSourceListOptions(WS).queryKey, { sources: [] });
  qc.setQueryData(workspaceRuntimeRateLimitsOptions(WS).queryKey, { rate_limits: {} });
  const view = render(
    <QueryClientProvider client={qc}>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <RuntimesPage />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return { qc, view };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("RuntimesPage on-demand quota refresh", () => {
  const staleOwn: WorkspaceQuotaSource = {
    id: "own-stale-1",
    kind: "glm",
    name: "Stale GLM",
    owner_id: "user-1",
    visibility: "private",
    is_own: true,
    quota: {
      provider: "glm",
      status: "ok",
      source: "subscription",
      observed_at: Math.floor(NOW / 1000) - 20 * 60,
      windows: [{ name: "tokens_300", group: "tokens", used_percent: 40, window_minutes: 300, resets_at: null }],
    },
    last_polled_at: new Date(NOW - 20 * 60_000).toISOString(),
    last_error: null,
  };
  const freshOwn: WorkspaceQuotaSource = {
    ...staleOwn,
    id: "own-fresh-1",
    name: "Fresh GLM",
    quota: { ...staleOwn.quota!, observed_at: Math.floor(NOW / 1000) - 30 },
    last_polled_at: new Date(NOW - 30_000).toISOString(),
  };
  const sharedStale: WorkspaceQuotaSource = {
    ...staleOwn,
    id: "shared-stale-1",
    name: "Shared ZenMux",
    owner_id: "owner-2",
    visibility: "shared",
    is_own: false,
  };

  it("refreshes only own stale sources, once per staleness window", async () => {
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init as RequestInit | undefined)?.method === "POST") {
        return Promise.resolve(jsonResponse({ id: "own-stale-1", kind: "glm", name: "Stale GLM" }));
      }
      return Promise.resolve(jsonResponse({ sources: [freshOwn, sharedStale, staleOwn] }));
    });
    vi.stubGlobal("fetch", fetcher);
    setApiInstance(new ApiClient("https://example.test"));

    const { qc } = renderPage([makeRuntime()]);
    act(() => {
      qc.setQueryData(workspaceQuotaSourceListOptions(WS).queryKey, {
        sources: [staleOwn, freshOwn, sharedStale],
      });
    });

    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources/own-stale-1/refresh"),
      expect.objectContaining({ method: "POST" }),
    ));
    // Fresh own sources and other owners' cards never trigger a call.
    expect(fetcher).not.toHaveBeenCalledWith(
      expect.stringContaining("own-fresh-1"),
      expect.anything(),
    );
    expect(fetcher).not.toHaveBeenCalledWith(
      expect.stringContaining("shared-stale-1"),
      expect.anything(),
    );
  });
});

describe("RuntimesPage host metrics", () => {
  it("re-reads the runtime list for host metrics only while it is on screen", () => {
    const { qc, view } = renderPage([makeRuntime()]);
    expect(
      screen.getByRole("button", { name: "Quota & service status" }),
    ).not.toHaveTextContent("Quota & service status");
    const query = qc.getQueryCache().find({ queryKey: runtimeListOptions(WS).queryKey });
    expect(query?.observers.some(
      (observer) => observer.options.refetchInterval === runtimeHostMetricsRefetchInterval,
    )).toBe(true);

    view.unmount();
    expect(query?.observers).toHaveLength(0);
  });

  it("retains host usage and plan quota in the machine table beside Qoder", () => {
    renderPage([makeRuntime({
      max_concurrent_tasks: 3,
      system_stats: { cpu_percent: 42, memory_percent: 68, captured_at: Math.floor(NOW / 1000), stale: false },
      plan_quota: {
        provider: "claude", status: "ok", source: "api", observed_at: Math.floor(NOW / 1000),
        windows: [{ name: "5h", used_percent: 25, window_minutes: 300, resets_at: null }],
      },
    })]);
    expect(screen.getByText("0/3")).toBeInTheDocument();
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.getByText("68%")).toBeInTheDocument();
    expect(screen.getAllByText("75%").length).toBeGreaterThan(0);
    expect(screen.getByText("Qoder Cloud Agents")).toBeInTheDocument();
  });
});
