import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { ApiError } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import { githubKeys } from "@multica/core/github";
import type {
  GitHubConnectResponse,
  ListGitHubAppInstallationsResponse,
  ListGitHubInstallationsResponse,
} from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enForkUi from "../../locales/en/fork-ui.json";
import enSettings from "../../locales/en/settings.json";

const mockListAppInstallations = vi.hoisted(() => vi.fn());
const mockGetConnectURL = vi.hoisted(() => vi.fn());
const mockConnectInstallation = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    listGitHubAppInstallations: mockListAppInstallations,
    getGitHubConnectURL: mockGetConnectURL,
    connectGitHubInstallation: mockConnectInstallation,
  },
}));
vi.mock("sonner", () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

import { GitHubConnectButton } from "./code-github";

// Exercise the shared decision and menu coordination against TanStack's real
// cache: a disabled or failed query retains data that must not be offered.
const LIST_KEY = githubKeys.appInstallations("workspace-1");
const INSTALL_URL = "https://github.com/apps/x";
const RESOURCES = { en: { common: enCommon, settings: enSettings, "fork-ui": enForkUi } };
const EMPTY_LIST = { configured: true, installations: [] };
const outluneList: ListGitHubAppInstallationsResponse = {
  configured: true,
  installations: [
    {
      installation_id: 202,
      account_login: "outlune",
      account_type: "Organization",
      account_avatar_url: null,
      connected: false,
    },
  ],
};

let qc: QueryClient;
let windowOpen: MockInstance<typeof window.open>;

beforeEach(() => {
  vi.clearAllMocks();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockListAppInstallations.mockResolvedValue(EMPTY_LIST);
  mockGetConnectURL.mockResolvedValue({ configured: true, url: INSTALL_URL });
  windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
});

afterEach(() => {
  qc.clear();
  windowOpen.mockRestore();
});

function renderButton(overrides: Partial<ListGitHubInstallationsResponse> = {}) {
  const installationData: ListGitHubInstallationsResponse = {
    installations: [],
    configured: true,
    repository_browse_configured: true,
    can_manage: true,
    ...overrides,
  };
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={qc}>
        <I18nProvider locale="en" resources={RESOURCES}>
          {children}
        </I18nProvider>
      </QueryClientProvider>
    );
  }
  return render(<GitHubConnectButton installationData={installationData} />, { wrapper: Wrapper });
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

async function expectGitHubInstallOpened() {
  await waitFor(() =>
    expect(windowOpen).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener"),
  );
  expect(mockGetConnectURL).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("menu")).toBeNull();
}

describe("GitHub reuse connection", () => {
  beforeEach(() => {
    qc.setQueryData(LIST_KEY, outluneList);
  });

  it("offers a cached account only after a successful refresh", async () => {
    mockListAppInstallations.mockResolvedValue(outluneList);
    const user = userEvent.setup();
    renderButton();
    await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(mockGetConnectURL).not.toHaveBeenCalled();
  });

  it("goes to GitHub without offering stale cache after a refresh fails", async () => {
    mockListAppInstallations.mockRejectedValue(new ApiError("bad gateway", 502, "Bad Gateway"));
    const user = userEvent.setup();
    renderButton();
    await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.status).toBe("error"));
    expect(qc.getQueryData(LIST_KEY)).toEqual(outluneList);

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));

    await expectGitHubInstallOpened();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it("waits for a refresh in flight and follows its result", async () => {
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockListAppInstallations.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    renderButton();
    await waitFor(() => expect(mockListAppInstallations).toHaveBeenCalledTimes(1));

    const button = screen.getByRole("button", { name: "Connect GitHub" });
    await user.click(button);
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toBeDisabled();
    expect(mockGetConnectURL).not.toHaveBeenCalled();

    await act(async () => refresh.resolve(EMPTY_LIST));
    await expectGitHubInstallOpened();
  });

  it("ignores cached accounts when App credentials for reuse are missing", async () => {
    const user = userEvent.setup();
    renderButton({ repository_browse_configured: false });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));

    await expectGitHubInstallOpened();
    expect(mockListAppInstallations).not.toHaveBeenCalled();
  });

  it.each(["{Enter}", "[Space]", "{ArrowDown}", "{ArrowUp}"])(
    "opens the account menu from the keyboard with %s",
    async (key) => {
      mockListAppInstallations.mockResolvedValue(outluneList);
      const user = userEvent.setup();
      renderButton();
      await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

      screen.getByRole("button", { name: "Connect GitHub" }).focus();
      await user.keyboard(key);

      expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
      expect(mockGetConnectURL).not.toHaveBeenCalled();
    },
  );

  it("keeps GitHub's install page beside the reusable accounts", async () => {
    mockListAppInstallations.mockResolvedValue(outluneList);
    const user = userEvent.setup();
    renderButton();
    await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Install on another GitHub account" }),
    );

    await expectGitHubInstallOpened();
  });
});

it("keeps the button disabled while GitHub's install URL loads", async () => {
  qc.setQueryData(LIST_KEY, EMPTY_LIST);
  const url = deferred<GitHubConnectResponse>();
  mockGetConnectURL.mockReturnValue(url.promise);
  const user = userEvent.setup();
  renderButton();
  await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

  const button = screen.getByRole("button", { name: "Connect GitHub" });
  await user.click(button);
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("aria-busy", "true");
  await user.click(button);
  expect(mockGetConnectURL).toHaveBeenCalledTimes(1);

  await act(async () => url.resolve({ configured: true, url: INSTALL_URL }));
  expect(windowOpen).toHaveBeenCalledTimes(1);
  expect(button).toBeEnabled();
});

it("blocks a second account binding while one is in flight", async () => {
  mockListAppInstallations.mockResolvedValue(outluneList);
  const binding = deferred<unknown>();
  mockConnectInstallation.mockReturnValue(binding.promise);
  const user = userEvent.setup();
  renderButton();
  await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

  await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
  await user.click(await screen.findByRole("menuitem", { name: /outlune/ }));
  const busy = await screen.findByRole("button", { name: "Connecting..." });
  expect(busy).toBeDisabled();
  await user.click(busy);
  expect(mockConnectInstallation).toHaveBeenCalledTimes(1);

  await act(async () =>
    binding.resolve({
      id: "inst-3",
      installation_id: 202,
      account_login: "outlune",
      account_type: "Organization",
    }),
  );
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("outlune connected"));
});

it.each([
  [
    404,
    new ApiError("github installation not found", 404, "Not Found"),
    "outlune is no longer available to reuse. It may have just been disconnected elsewhere or uninstalled on GitHub.",
    true,
  ],
  [
    422,
    new ApiError("github installation is suspended", 422, "Unprocessable Entity"),
    "The installation on outlune is suspended on GitHub. Unsuspend it there, then try again.",
    true,
  ],
  [
    403,
    new ApiError("github app authentication is not configured", 403, "Forbidden", {
      code: "github_app_auth_not_configured",
    }),
    "GitHub integration is not configured for this deployment",
    false,
  ],
  [
    502,
    new ApiError("failed to verify github installation", 502, "Bad Gateway"),
    "Could not connect outlune. Try again.",
    false,
  ],
])("explains a binding refused with %i", async (_status, error, message, refreshesList) => {
  mockListAppInstallations.mockResolvedValue(outluneList);
  mockConnectInstallation.mockRejectedValue(error);
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  const user = userEvent.setup();
  renderButton();
  await waitFor(() => expect(qc.getQueryState(LIST_KEY)?.fetchStatus).toBe("idle"));

  await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
  await user.click(await screen.findByRole("menuitem", { name: /outlune/ }));

  await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(message));
  expect(mockToastSuccess).not.toHaveBeenCalled();
  expect(
    invalidate.mock.calls.some(
      ([filters]) => JSON.stringify(filters?.queryKey) === JSON.stringify(LIST_KEY),
    ),
  ).toBe(refreshesList);
});
