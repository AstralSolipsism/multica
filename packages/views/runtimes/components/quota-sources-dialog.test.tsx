// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setApiInstance, type QuotaSource } from "@multica/core/api";
import { ApiClient } from "@multica/core/api/client";
import { quotaSourceListOptions } from "@multica/core/runtimes";
import { renderWithI18n } from "../../test/i18n";
import {
  QuotaSourcesDialog,
  quotaSourceRefreshCooldownSeconds,
} from "./quota-sources-dialog";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const source: QuotaSource = {
  id: "source-1",
  kind: "glm",
  name: "Primary GLM",
  base_url: "https://open.bigmodel.cn",
  credential_hint: "a3f9",
  retired: false,
  enabled: true,
  visibility: "private",
  quota: null,
  last_polled_at: new Date(NOW - 60_000).toISOString(),
  last_error: null,
  created_at: new Date(NOW - 120_000).toISOString(),
  updated_at: new Date(NOW - 120_000).toISOString(),
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setup(
  sources: QuotaSource[] | null = [source],
  fetcher = vi.fn(),
) {
  vi.stubGlobal("fetch", fetcher);
  setApiInstance(new ApiClient("https://example.test"));
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (sources) {
    qc.setQueryData(quotaSourceListOptions().queryKey, {
      encryption_configured: true,
      sources,
    });
  }
  const user = userEvent.setup();
  renderWithI18n(
    <QueryClientProvider client={qc}>
      <QuotaSourcesDialog open onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
  return { qc, user, fetcher };
}

async function fillNewSource(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/^Name/), "ZenMux Pro");
  await user.click(screen.getByRole("button", { name: /ZenMux/ }));
  await user.type(screen.getByLabelText("Management API Key"), "zenmux-secret-key");
  await user.click(screen.getByRole("radio", { name: /Shared/ }));
}

describe("QuotaSourcesDialog", () => {
  it("opens the empty state and creates a ZenMux source with only the finalized fields", async () => {
    const created = {
      ...source,
      id: "created-1",
      kind: "zenmux",
      name: "ZenMux Pro",
      visibility: "shared",
      credential_hint: "-key",
    };
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse(created, 201));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [created] }));
    });
    const { user } = setup([], fetcher);

    await user.click(screen.getByRole("button", { name: "Add source" }));
    // Exactly the four live channels: the retired free-channel monitor is
    // not offered anymore.
    const channels = within(screen.getByRole("region", { name: "1. Channel" }))
      .getAllByRole("button")
      .map((button) => button.textContent?.trim());
    expect(channels).toEqual(["Zhipu GLM Coding Plan", "ZenMux", "DeepSeek API balance", "OpenCode account"]);
    expect(screen.queryByText(/Generic HTTP/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Binding target|Mount target/)).not.toBeInTheDocument();

    await fillNewSource(user);
    await user.click(screen.getByRole("button", { name: "Save and verify" }));

    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources"),
      expect.objectContaining({ method: "POST" }),
    ));
    const post = fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    // An empty base_url is omitted on create: the server defaults it, and
    // re-sending "unchanged" values must never trigger a re-probe.
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
      kind: "zenmux",
      name: "ZenMux Pro",
      credential: "zenmux-secret-key",
      visibility: "shared",
    });
    expect(await screen.findByText("ZenMux Pro")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save and verify" })).not.toBeInTheDocument();
  });

  it.each([
    {
      status: 422,
      body: { code: "quota_source_probe_failed", reason: "invalid_credential", message: "401" },
      expected: "The provider rejected this credential",
    },
    {
      status: 503,
      body: { code: "quota_source_encryption_unconfigured", message: "not configured" },
      expected: "MULTICA_QUOTA_SOURCE_SECRET_KEY",
    },
  ])("keeps the draft and shows a specific $status failure in the form", async ({ status, body, expected }) => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse(body, status));
    const { user } = setup([], fetcher);

    await user.click(screen.getByRole("button", { name: "Add source" }));
    await user.type(screen.getByLabelText(/^Name/), "Primary GLM");
    await user.type(screen.getByLabelText("API Key"), "original-secret");
    await user.click(screen.getByRole("button", { name: "Save and verify" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.getByLabelText(/^Name/)).toHaveValue("Primary GLM");
    expect(screen.getByLabelText("API Key")).toHaveValue("original-secret");
    expect(screen.getByRole("button", { name: "Save and verify" })).toBeInTheDocument();
  });

  it("shows only a masked saved credential and reveals the input after Replace key", async () => {
    const { user } = setup();
    await user.click(screen.getByRole("button", { name: "Edit Primary GLM" }));

    const masked = screen.getByLabelText("Saved credential (masked)");
    expect(masked).toHaveValue("•••• •••• •••• a3f9");
    expect(masked).toHaveAttribute("readonly");
    expect(screen.queryByDisplayValue(/actual-secret/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Replace key" }));
    expect(screen.getByLabelText("API Key")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("API Key")).toHaveValue("");
  });

  it("sends an enable/disable patch from the row switch", async () => {
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") return Promise.resolve(jsonResponse({ ...source, enabled: false }));
      return Promise.resolve(jsonResponse({
        encryption_configured: true,
        sources: [{ ...source, enabled: false }],
      }));
    });
    const { user } = setup([source], fetcher);

    await user.click(screen.getByRole("switch", { name: "Toggle Primary GLM" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources/source-1"),
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: false }) }),
    ));
  });

  it("does not mount a ticker without a positive cooldown", () => {
    const interval = vi.spyOn(globalThis, "setInterval");

    setup([source]);

    expect(interval).not.toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(screen.getByRole("button", { name: "Refresh Primary GLM" })).toBeEnabled();
  });

  it("uses current time when a fresh source arrives after an idle list", async () => {
    let current = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => current);
    const { qc } = setup([source]);
    expect(screen.queryByText(/Refresh available in/)).not.toBeInTheDocument();

    current += 5 * 60_000;
    const fresh = { ...source, last_polled_at: new Date(current).toISOString() };
    act(() => {
      qc.setQueryData(quotaSourceListOptions().queryKey, {
        encryption_configured: true,
        sources: [fresh],
      });
    });

    expect(await screen.findByText("Refresh available in 30s")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Primary GLM" })).toBeDisabled();
  });

  it("enforces the 30-second cooldown and stops ticking when refresh becomes available", () => {
    let current = Date.now();
    const recent = { ...source, last_polled_at: new Date(current - 10_000).toISOString() };
    vi.spyOn(Date, "now").mockImplementation(() => current);
    const interval = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    setup([recent]);

    expect(quotaSourceRefreshCooldownSeconds(recent, current)).toBe(20);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(screen.getByRole("button", { name: "Refresh Primary GLM" })).toBeDisabled();
    expect(screen.getByText("Refresh available in 20s")).toBeInTheDocument();
    const tick = interval.mock.calls.find(([, delay]) => delay === 1000)?.[0] as () => void;

    current += 20_000;
    act(() => tick());

    expect(screen.getByRole("button", { name: "Refresh Primary GLM" })).toBeEnabled();
    expect(screen.queryByText(/Refresh available in/)).not.toBeInTheDocument();
    expect(clear).toHaveBeenCalled();
  });

  it("refreshes an eligible source through the refresh endpoint", async () => {
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse(source));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [source] }));
    });
    const { user } = setup([source], fetcher);

    await user.click(screen.getByRole("button", { name: "Refresh Primary GLM" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources/source-1/refresh"),
      expect.objectContaining({ method: "POST" }),
    ));
  });

  it("requires confirmation before deleting a source", async () => {
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [] }));
    });
    const { user } = setup([source], fetcher);

    await user.click(screen.getByRole("button", { name: "Delete Primary GLM" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete monitor" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources/source-1"),
      expect.objectContaining({ method: "DELETE" }),
    ));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("offers retry when the list fails to load", async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponse({ error: "unavailable" }, 500));
    const { user } = setup(null, fetcher);

    expect(await screen.findByText("Couldn't load quota sources.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  });

  it("reveals the OpenCode key guidance only when its help icon is hovered", async () => {
    const { user } = setup([], vi.fn());
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await user.click(screen.getByRole("button", { name: /OpenCode account/ }));

    expect(screen.queryByText(/Sign in at https:\/\/opencode\.ai/)).not.toBeInTheDocument();
    await user.hover(screen.getByRole("button", { name: "How to get Zen API Key" }));
    expect(await screen.findByText(/API Keys section/)).toBeInTheDocument();
  });

  it("creates an OpenCode source with the Zen API key", async () => {
    const created = {
      ...source,
      id: "created-oc",
      kind: "opencode",
      name: "OpenCode",
    };
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse(created, 201));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [created] }));
    });
    const { user } = setup([], fetcher);

    await user.click(screen.getByRole("button", { name: "Add source" }));
    await user.click(screen.getByRole("button", { name: /OpenCode account/ }));
    expect(screen.getByLabelText("Zen API Key")).toBeInTheDocument();
    expect(screen.queryByLabelText("Session Cookie")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Workspace ID (optional)")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Zen API Key"), "sk-zen-123456");
    await user.click(screen.getByRole("button", { name: "Save and verify" }));

    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources"),
      expect.objectContaining({ method: "POST" }),
    ));
    const post = fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
      kind: "opencode",
      name: "OpenCode",
      credential: "sk-zen-123456",
      visibility: "private",
    });
  });

  it("falls back to the channel's short default name when the optional name is left blank", async () => {
    const created = { ...source, id: "created-ds", kind: "deepseek", name: "DeepSeek" };
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Promise.resolve(jsonResponse(created, 201));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [created] }));
    });
    const { user } = setup([], fetcher);

    await user.click(screen.getByRole("button", { name: "Add source" }));
    await user.click(screen.getByRole("button", { name: /DeepSeek API balance/ }));
    // No name typed.
    await user.type(screen.getByLabelText("API Key"), "sk-deepseek-123456");
    await user.click(screen.getByRole("button", { name: "Save and verify" }));

    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources"),
      expect.objectContaining({ method: "POST" }),
    ));
    const post = fetcher.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({
      kind: "deepseek",
      name: "DeepSeek",
      credential: "sk-deepseek-123456",
      visibility: "private",
    });
  });

  it("shows a retired row as unsupported, keeps only its delete action, and deletes it", async () => {
    const retired: QuotaSource = {
      ...source,
      id: "source-jev",
      kind: "jev_free",
      name: "免费通道",
      credential_hint: "",
      retired: true,
    };
    const fetcher = vi.fn().mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(jsonResponse({ encryption_configured: true, sources: [retired] }));
    });
    const { user } = setup([retired], fetcher);

    expect(await screen.findByText("No longer supported")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Toggle 免费通道" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Refresh 免费通道" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Edit 免费通道" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete 免费通道" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Delete 免费通道" }));
    await user.click(await screen.findByRole("button", { name: "Delete monitor" }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining("/api/me/quota-sources/source-jev"),
      expect.objectContaining({ method: "DELETE" }),
    ));
  });
});
