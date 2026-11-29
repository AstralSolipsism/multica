import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
import { configStore } from "@multica/core/config";
import type * as CoreGitHub from "@multica/core/github";
import { ApiError } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import type {
  GitHubAppInstallation,
  GitHubInstallation,
  ListGitHubAppInstallationsResponse,
} from "@multica/core/types";
import enCommon from "../../locales/en/common.json";
import enForkUi from "../../locales/en/fork-ui.json";
import enSettings from "../../locales/en/settings.json";

const mockGetConnectURL = vi.hoisted(() => vi.fn());
const mockConnectInstallation = vi.hoisted(() => vi.fn());
const mockInvalidate = vi.hoisted(() => vi.fn());
const mockFetchQuery = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());

const workspaceRef = vi.hoisted(() => ({
  current: {
    id: "workspace-1",
    name: "Acme",
    slug: "acme",
    issue_prefix: "ACM",
    settings: {} as Record<string, unknown>,
  },
}));
const roleRef = vi.hoisted(() => ({
  current: "owner" as "owner" | "admin" | "member",
}));
const installationsRef = vi.hoisted(() => ({
  current: {
    installations: [] as GitHubInstallation[],
    configured: true,
    repository_browse_configured: true,
    can_manage: true as boolean,
  },
}));
// The reusable-installation query as useQuery reports it, and every set of
// options it was declared with. code-github.test.tsx covers the same decision
// against a real QueryClient.
const appInstallationsRef = vi.hoisted(() => ({
  current: {
    status: "success" as "pending" | "error" | "success",
    data: undefined as ListGitHubAppInstallationsResponse | undefined,
    isFetching: false,
  },
}));
const appInstallationsOptions = vi.hoisted(() => ({
  calls: [] as { enabled?: boolean }[],
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    const key = JSON.stringify(opts.queryKey);
    if (key.includes("app-installations")) {
      appInstallationsOptions.calls.push(opts);
      // Like TanStack, a disabled query keeps whatever list it cached; it just
      // never fetches.
      return opts.enabled === false
        ? { ...appInstallationsRef.current, isFetching: false }
        : appInstallationsRef.current;
    }
    return key.includes("installations") ? { data: installationsRef.current } : { data: [] };
  },
  useQueryClient: () => ({
    setQueryData: vi.fn(),
    invalidateQueries: mockInvalidate,
    fetchQuery: mockFetchQuery,
  }),
  queryOptions: <T,>(opts: T) => opts,
}));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/paths", () => ({ useCurrentWorkspace: () => workspaceRef.current }));
vi.mock("@multica/core/permissions", () => ({
  useCurrentMember: () => ({
    role: roleRef.current,
    member: { role: roleRef.current },
    isLoading: false,
  }),
}));
vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({ queryKey: ["members"] }),
  workspaceKeys: { list: () => ["workspaces"] },
}));
vi.mock("@multica/core/github", async () => {
  const actual = await vi.importActual<typeof CoreGitHub>(
    "@multica/core/github",
  );
  return {
    ...actual,
    githubInstallationsOptions: () => ({ queryKey: ["github", "installations"] }),
  };
});
vi.mock("@multica/core/api", async (importOriginal) => {
  const actual = await importOriginal<typeof CoreApi>();
  return {
    ...actual,
    api: {
      getGitHubConnectURL: mockGetConnectURL,
      connectGitHubInstallation: mockConnectInstallation,
    },
  };
});
vi.mock("sonner", () => ({ toast: { success: mockToastSuccess, error: mockToastError } }));
vi.mock("../../platform", async (importOriginal) => ({
  ...await importOriginal(),
  isDesktopShell: () => false,
}));
// The repository list and self-hosted rows have their own tests.
vi.mock("./repositories-section", () => ({ RepositoriesSection: () => null }));
vi.mock("./code-vcs", () => ({ VCSConnectionRows: () => <div>VCS rows</div> }));
// The merge rule editor has its own test on the statuses it offers.
vi.mock("./pr-merge-status-row", () => ({
  PRMergeStatusRow: ({ canManage }: { canManage: boolean }) => (
    <div>{canManage ? "merge rule editable" : "merge rule read-only"}</div>
  ),
}));

import { CodeTab } from "./code-tab";

const TEST_RESOURCES = {
  en: { common: enCommon, settings: enSettings, "fork-ui": enForkUi },
};
const APP_INSTALLATIONS_KEY = ["github", "workspace-1", "app-installations"];
const INSTALL_URL = "https://github.com/apps/x";

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      {children}
    </I18nProvider>
  );
}

function account(
  fields: Pick<GitHubInstallation, "id" | "installation_id" | "account_login" | "account_type"> &
    Partial<GitHubInstallation>,
): GitHubInstallation {
  return {
    workspace_id: "workspace-1",
    account_avatar_url: null,
    created_at: "2026-10-01T00:00:00Z",
    ...fields,
  };
}

const acme = account({
  id: "inst-1",
  installation_id: 101,
  account_login: "acme",
  account_type: "Organization",
  connected_by: "Ada",
});
function managedElsewhere(
  login: string,
  installationId: number,
  connected = false,
): GitHubAppInstallation {
  return {
    installation_id: installationId,
    account_login: login,
    account_type: "Organization",
    account_avatar_url: null,
    connected,
  };
}

const outlune = managedElsewhere("outlune", 202);

beforeEach(() => {
  vi.clearAllMocks();
  workspaceRef.current = {
    id: "workspace-1",
    name: "Acme",
    slug: "acme",
    issue_prefix: "ACM",
    settings: { pr_merge_status: "done" },
  };
  roleRef.current = "owner";
  installationsRef.current = {
    installations: [],
    configured: true,
    repository_browse_configured: true,
    can_manage: true,
  };
  appInstallationsRef.current = {
    status: "success",
    data: { installations: [], configured: true },
    isFetching: false,
  };
  appInstallationsOptions.calls = [];
  configStore
    .getState()
    .setAuthConfig({ allowSignup: true, vcsIntegrationAvailable: false });
  mockGetConnectURL.mockResolvedValue({ configured: true, url: INSTALL_URL });
});

function connect(...accounts: GitHubInstallation[]) {
  installationsRef.current = {
    ...installationsRef.current,
    installations: accounts.length > 0 ? accounts : [acme],
  };
}

function offerForReuse(...installations: GitHubAppInstallation[]) {
  appInstallationsRef.current = {
    status: "success",
    data: { installations, configured: true },
    isFetching: false,
  };
}

function spyOnWindowOpen() {
  return vi.spyOn(window, "open").mockImplementation(() => null);
}

describe("CodeTab — GitHub", () => {
  it("binds an account managed in another workspace without leaving for GitHub", async () => {
    connect();
    // Already here (by id, or as reported by the server): not offered again.
    offerForReuse(outlune, managedElsewhere("acme", 101), managedElsewhere("gamma", 303, true));
    mockConnectInstallation.mockResolvedValue(
      account({ id: "inst-3", installation_id: 202, account_login: "outlune", account_type: "Organization" }),
    );
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    expect(appInstallationsOptions.calls.at(-1)?.enabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Add account" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("From other workspaces you manage")).toBeInTheDocument();
    const items = within(menu).getAllByRole("menuitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName("outlune Organization");
    expect(items[1]).toHaveAccessibleName("Install on another GitHub account");
    await user.click(within(menu).getByRole("menuitem", { name: /outlune/ }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("outlune connected"));
    expect(mockConnectInstallation).toHaveBeenCalledWith("workspace-1", 202);
    expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ["github", "workspace-1"] });
    expect(mockGetConnectURL).not.toHaveBeenCalled();
  });

  it("still offers GitHub's install page next to the accounts it can reuse", async () => {
    offerForReuse(outlune);
    const open = spyOnWindowOpen();
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await user.click(
      await screen.findByRole("menuitem", { name: "Install on another GitHub account" }),
    );

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener"),
    );
    expect(mockConnectInstallation).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it.each([
    [
      "the App credentials for reuse are missing",
      () => {
        installationsRef.current.repository_browse_configured = false;
        offerForReuse(outlune);
      },
    ],
    ["nothing is managed elsewhere", () => offerForReuse()],
    [
      "refreshing the reusable list failed, even with an older list cached",
      () => {
        appInstallationsRef.current = {
          status: "error",
          data: { installations: [outlune], configured: true },
          isFetching: false,
        };
      },
    ],
  ])("goes straight to GitHub's install page when %s", async (_case, arrange) => {
    arrange();
    const open = spyOnWindowOpen();
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener"),
    );
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("does not read the reusable list without the App credentials it needs", () => {
    installationsRef.current.repository_browse_configured = false;
    render(<CodeTab />, { wrapper: Wrapper });

    expect(appInstallationsOptions.calls.length).toBeGreaterThan(0);
    expect(appInstallationsOptions.calls.every((options) => options.enabled === false)).toBe(true);
  });

  it("lets a list still loading decide between the menu and GitHub", async () => {
    connect();
    appInstallationsRef.current = { status: "pending", data: undefined, isFetching: true };
    let finishLoading!: (response: ListGitHubAppInstallationsResponse) => void;
    mockFetchQuery.mockImplementation(
      () =>
        new Promise<ListGitHubAppInstallationsResponse>((resolve) => {
          finishLoading = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    const button = screen.getByRole("button", { name: "Add account" });
    await user.click(button);
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(mockFetchQuery).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: APP_INSTALLATIONS_KEY }),
    );

    const loaded = { installations: [outlune], configured: true };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => finishLoading(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(mockGetConnectURL).not.toHaveBeenCalled();
  });

  it.each([
    ["turns out empty", () => mockFetchQuery.mockResolvedValue({ installations: [], configured: true })],
    ["fails", () => mockFetchQuery.mockRejectedValue(new ApiError("bad gateway", 502, "Bad Gateway"))],
  ])("goes to GitHub when a list still loading %s", async (_case, arrange) => {
    appInstallationsRef.current = { status: "pending", data: undefined, isFetching: true };
    arrange();
    const open = spyOnWindowOpen();
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));

    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener"),
    );
    expect(mockToastError).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("blocks a second binding while one is in flight", async () => {
    offerForReuse(outlune, managedElsewhere("gamma", 303));
    let finishBinding!: (installation: GitHubInstallation) => void;
    mockConnectInstallation.mockImplementation(
      () =>
        new Promise<GitHubInstallation>((resolve) => {
          finishBinding = resolve;
        }),
    );
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await user.click(await screen.findByRole("menuitem", { name: /outlune/ }));
    const busy = await screen.findByRole("button", { name: "Connecting..." });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).toBeDisabled();
    await user.click(busy);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(mockConnectInstallation).toHaveBeenCalledTimes(1);

    await act(async () =>
      finishBinding(
        account({ id: "inst-3", installation_id: 202, account_login: "outlune", account_type: "Organization" }),
      ),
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
    offerForReuse(outlune);
    mockConnectInstallation.mockRejectedValue(error);
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
    await user.click(await screen.findByRole("menuitem", { name: /outlune/ }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(message));
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(
      mockInvalidate.mock.calls.some(
        ([filters]) =>
          JSON.stringify(filters.queryKey) === JSON.stringify(APP_INSTALLATIONS_KEY),
      ),
    ).toBe(refreshesList);
  });

});
