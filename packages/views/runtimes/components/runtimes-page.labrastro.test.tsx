import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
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

// cachedQuotaSources seeds the workspace quota-source list as a cache left
// by an earlier visit (cachedQuotaSourcesAgeMs old); without it the page
// fetches the list on mount like a first visit does.
function renderPage(
  runtimes: AgentRuntime[],
  cachedQuotaSources?: WorkspaceQuotaSource[],
  cachedQuotaSourcesAgeMs = 0,
) {
  // The app's defaults (packages/core/query-client.ts): only queries that
  // opt in refetch when the page comes back into view.
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false } },
  });
  qc.setQueryData(runtimeListOptions(WS).queryKey, runtimes);
  qc.setQueryData(runtimeProfileListOptions(WS).queryKey, []);
  qc.setQueryData(agentListOptions(WS).queryKey, []);
  qc.setQueryData(memberListOptions(WS).queryKey, []);
  qc.setQueryData(agentTaskSnapshotOptions(WS).queryKey, []);
  qc.setQueryData(chatSessionsOptions(WS).queryKey, []);
  qc.setQueryData(qoderOptions(WS).queryKey, qoder);
  qc.setQueryData(quotaSourceListOptions().queryKey, { encryption_configured: true, sources: [] });
  if (cachedQuotaSources) {
    qc.setQueryData(workspaceQuotaSourceListOptions(WS).queryKey, { sources: cachedQuotaSources }, { updatedAt: Date.now() - cachedQuotaSourcesAgeMs });
  }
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

// A quota source as the workspace list returns it: stale when its last
// observation is `minutesAgo` old.
function quotaSource(id: string, minutesAgo: number, isOwn = true): WorkspaceQuotaSource {
  const polled = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    id,
    kind: "glm",
    name: id,
    owner_id: isOwn ? "user-1" : "owner-2",
    visibility: isOwn ? "private" : "shared",
    is_own: isOwn,
    quota: {
      provider: "glm",
      status: "ok",
      source: "subscription",
      observed_at: Math.floor(NOW / 1000) - minutesAgo * 60,
      windows: [{ name: "tokens_300", group: "tokens", used_percent: 40, window_minutes: 300, resets_at: null }],
    },
    last_polled_at: polled,
    last_error: null,
  };
}

function refreshCalls(fetcher: Mock) {
  return fetcher.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
}

// The page's reads of the workspace quota-source list.
function listCalls(fetcher: Mock) {
  return fetcher.mock.calls.filter(
    ([url, init]) => String(url).includes("/quota-sources") && (init as RequestInit | undefined)?.method !== "POST",
  );
}

// Moves the page clock forward: the system time and the 30s tick that
// re-evaluates staleness.
function elapse(minutes: number) {
  act(() => {
    vi.setSystemTime(Date.now() + minutes * 60_000);
    vi.advanceTimersByTime(30_000);
  });
}

// The browser fires visibilitychange at the document and lets it bubble to
// the window, where the query client listens.
function showPage(visible: boolean) {
  Object.defineProperty(document, "visibilityState", {
    value: visible ? "visible" : "hidden",
    configurable: true,
  });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

// Serves the page's network: the workspace quota-source list from `list`
// (replaceable through setList), refresh POSTs, and an empty body for every
// other route the page reads.
function stubApi(list: () => unknown) {
  let serve = list;
  const fetcher = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    if ((init as RequestInit | undefined)?.method === "POST") {
      return Promise.resolve(jsonResponse({ id: "refreshed" }));
    }
    const url = String(input);
    return Promise.resolve(jsonResponse(url.includes("/quota-sources") ? serve() : []));
  });
  vi.stubGlobal("fetch", fetcher);
  setApiInstance(new ApiClient("https://example.test"));
  return { fetcher, setList: (next: () => unknown) => { serve = next; } };
}

describe("RuntimesPage on-demand quota refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    showPage(true);
  });

  it("refreshes own stale sources once per staleness window and leaves the rest alone", async () => {
    const { fetcher } = stubApi(() => ({
      sources: [quotaSource("own-stale-a", 20), quotaSource("own-fresh-a", 0.5), quotaSource("shared-stale-a", 20, false)],
    }));

    renderPage([makeRuntime()]);
    await waitFor(() => expect(refreshCalls(fetcher)).toHaveLength(1));
    expect(String(refreshCalls(fetcher)[0]?.[0])).toContain("/api/me/quota-sources/own-stale-a/refresh");
    // Fresh own sources (a manual refresh just now) and other owners' cards
    // never trigger a call.
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("own-fresh-a"))).toBe(false);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes("shared-stale-a"))).toBe(false);

    // Inside the window the list is re-read and re-evaluated, but the source
    // is not asked again.
    elapse(7);
    elapse(7);
    expect(refreshCalls(fetcher)).toHaveLength(1);
  });

  it("never refreshes while the page is hidden, and does once it is back in view", async () => {
    const { fetcher, setList } = stubApi(() => ({ sources: [quotaSource("own-b", 0.5)] }));

    renderPage([makeRuntime()]);
    await waitFor(() => expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(1));
    expect(refreshCalls(fetcher)).toHaveLength(0);

    // Hidden: the source goes stale, three ticks pass, nothing is sent.
    showPage(false);
    elapse(15);
    elapse(15);
    elapse(15);
    expect(refreshCalls(fetcher)).toHaveLength(0);

    // Back in view the list is read again (the cached copy is 45 minutes
    // old); the source it still lists is stale now, so it is refreshed once.
    setList(() => ({ sources: [quotaSource("own-b", 46)] }));
    showPage(true);
    await waitFor(() => expect(refreshCalls(fetcher)).toHaveLength(1));
  });

  it("does not act on a cached list from an earlier visit", async () => {
    const { fetcher } = stubApi(() => ({ sources: [] }));

    // The cache is two minutes old and still lists a source that has since
    // been removed; the current list no longer has it.
    renderPage([makeRuntime()], [quotaSource("own-c", 18)], 2 * 60_000);
    await waitFor(() => expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(1));
    expect(refreshCalls(fetcher)).toHaveLength(0);

    // A later visit finds the same stale cache; again only the fresh list
    // decides, and it is still empty.
    showPage(false);
    elapse(15);
    showPage(true);
    await waitFor(() => expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(2));
    expect(refreshCalls(fetcher)).toHaveLength(0);
  });

  it("gets this visit's list after a trip away shorter than the cache's fresh window", async () => {
    const { fetcher } = stubApi(() => ({ sources: [quotaSource("own-d", 14.9)] }));

    renderPage([makeRuntime()]);
    await waitFor(() => expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(1));
    expect(refreshCalls(fetcher)).toHaveLength(0);

    // Ten seconds away: the list read on mount is still inside its fresh
    // window, yet coming back must read the list again instead of keeping
    // it — the next tick finds the source past the staleness window.
    showPage(false);
    act(() => vi.advanceTimersByTime(10_000));
    showPage(true);
    await waitFor(() => expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(2));
    elapse(0.5);
    await waitFor(() => expect(refreshCalls(fetcher)).toHaveLength(1));
    expect(String(refreshCalls(fetcher)[0]?.[0])).toContain("/api/me/quota-sources/own-d/refresh");
    // One attempt per window for the rest of the visit.
    elapse(0.5);
    elapse(0.5);
    expect(refreshCalls(fetcher)).toHaveLength(1);
  });

  it("reads the list again on a remount inside the cache's fresh window", async () => {
    const { fetcher } = stubApi(() => ({ sources: [quotaSource("own-e", 15.05)] }));

    // The list was read ten seconds ago and already holds a source past the
    // staleness window; the cached copy is not acted on, the fresh one is.
    renderPage([makeRuntime()], [quotaSource("own-e", 15.05)], 10_000);
    await waitFor(() => expect(refreshCalls(fetcher)).toHaveLength(1));
    expect(String(refreshCalls(fetcher)[0]?.[0])).toContain("/api/me/quota-sources/own-e/refresh");
    expect(listCalls(fetcher).length).toBeGreaterThanOrEqual(1);
    elapse(1);
    elapse(1);
    expect(refreshCalls(fetcher)).toHaveLength(1);
  });
});

describe("RuntimesPage host metrics", () => {
  it("re-reads the runtime list for host metrics only while it is on screen", () => {
    const { qc, view } = renderPage([makeRuntime()], []);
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
    })], []);
    expect(screen.getByText("0/3")).toBeInTheDocument();
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.getByText("68%")).toBeInTheDocument();
    expect(screen.getAllByText("75%").length).toBeGreaterThan(0);
    expect(screen.getByText("Qoder Cloud Agents")).toBeInTheDocument();
  });
});
