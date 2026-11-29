import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
import { ApiError } from "@multica/core/api";
import type * as CoreApi from "@multica/core/api";
import type { GitHubAppInstallation, ListGitHubAppInstallationsResponse } from "@multica/core/types";
import { getTestResources } from "../../test/i18n";

const mockGetGitHubConnectURL = vi.hoisted(() => vi.fn());
const mockConnectInstallation = vi.hoisted(() => vi.fn());
const mockInvalidateQueries = vi.hoisted(() => vi.fn());
const mockFetchQuery = vi.hoisted(() => vi.fn());
const mockToastSuccess = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const workspaceRef = vi.hoisted(() => ({
  current: {
    id: "workspace-1",
    name: "Test Workspace",
    slug: "test-workspace",
    repos: [] as { url: string; description?: string }[],
  },
}));
const githubRef = vi.hoisted(() => ({
  current: {
    installations: [] as { id: string; installation_id?: number; account_login: string }[],
    configured: true,
    repository_browse_configured: true,
    can_manage: true,
  },
}));
// The reusable-installation query as useQuery reports it to the shared
// connect decision. code-github.test.tsx covers the same rules against a real
// QueryClient.
const appInstallationsRef = vi.hoisted(() => ({
  current: {
    status: "success" as "pending" | "error" | "success",
    data: { configured: true, installations: [] } as
      | ListGitHubAppInstallationsResponse
      | undefined,
    isFetching: false,
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: unknown[] }) => {
    const key = JSON.stringify(options.queryKey);
    if (key.includes("app-installations")) return appInstallationsRef.current;
    return { data: githubRef.current, isPending: false, isFetching: false };
  },
  useInfiniteQuery: () => ({
    data: {
      pages: [
        {
          repository_selection: "unknown",
          repositories: [],
          total_count: 0,
          next_page: null,
        },
      ],
    },
    isPending: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
  }),
  useQueryClient: () => ({
    setQueryData: vi.fn(),
    invalidateQueries: mockInvalidateQueries,
    fetchQuery: mockFetchQuery,
  }),
  queryOptions: <T,>(options: T) => options,
  infiniteQueryOptions: <T,>(options: T) => options,
}));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "workspace-1" }));
vi.mock("@multica/core/permissions", () => ({
  useCurrentMember: () => ({ role: "owner", isLoading: false }),
}));
vi.mock("@multica/core/paths", () => ({
  useCurrentWorkspace: () => workspaceRef.current,
}));
vi.mock("@multica/core/workspace/queries", () => ({
  workspaceKeys: { list: () => ["workspaces"] },
}));
vi.mock("@multica/core/api", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreApi>()),
  api: {
    getGitHubConnectURL: mockGetGitHubConnectURL,
    connectGitHubInstallation: mockConnectInstallation,
  },
}));
vi.mock("sonner", () => ({ toast: { success: mockToastSuccess, error: mockToastError } }));
vi.mock("../../platform", async (importOriginal) => ({
  ...await importOriginal(),
  isDesktopShell: () => false,
}));
vi.mock("../../navigation", () => ({
  useNavigation: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    pathname: "/acme/settings",
    searchParams: new URLSearchParams("tab=code"),
  }),
}));

const mockConnectGitHub = vi.hoisted(() => vi.fn());
const connection = {
  connecting: false,
  connect: mockConnectGitHub,
  connectedInstallationID: "",
  reset: vi.fn(),
};

import { RepositoriesSection } from "./repositories-section";

const TEST_RESOURCES = getTestResources();
const APP_INSTALLATIONS_KEY = ["github", "workspace-1", "app-installations"];
const INSTALL_URL = "https://github.com/apps/multica/installations/new";

const outlune: GitHubAppInstallation = {
  installation_id: 202,
  account_login: "outlune",
  account_type: "Organization",
  account_avatar_url: null,
  connected: false,
};

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      {children}
    </I18nProvider>
  );
}

function offerForReuse(...installations: GitHubAppInstallation[]) {
  appInstallationsRef.current = {
    status: "success",
    data: { configured: true, installations },
    isFetching: false,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  connection.connectedInstallationID = "";
  workspaceRef.current = {
    id: "workspace-1",
    name: "Test Workspace",
    slug: "test-workspace",
    repos: [{ url: "https://github.com/multica-ai/multica", description: "Main app" }],
  };
  githubRef.current = {
    installations: [],
    configured: true,
    repository_browse_configured: true,
    can_manage: true,
  };
  offerForReuse();
  mockGetGitHubConnectURL.mockResolvedValue({ configured: true, url: INSTALL_URL });
  mockInvalidateQueries.mockResolvedValue(undefined);
});

async function openAddMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: /Add repository/ }));
}

// Pointer hover closes the submenu before user-event can move into it (Base
// UI's safe-polygon needs real layout); the keyboard path is the one the
// accessibility contract promises anyway. Focusing goes through act because
// Base UI updates menu state from the focus event.
async function openGitHubSubmenu(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
  act(() => trigger.focus());
  await user.keyboard("{ArrowRight}");
}

async function activateMenuItem(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  const item = await screen.findByRole("menuitem", { name });
  act(() => item.focus());
  await user.keyboard("{Enter}");
}

describe("RepositoriesSection", () => {
  it("reuses another workspace's GitHub account from Add account or organization when one is already connected", async () => {
    githubRef.current.installations = [{ id: "existing", installation_id: 101, account_login: "alice" }];
    offerForReuse(
      {
        installation_id: 101,
        account_login: "alice",
        account_type: "User",
        account_avatar_url: null,
        connected: false,
      },
      outlune,
    );
    mockConnectInstallation.mockResolvedValue({
      id: "inst-9",
      installation_id: 202,
      account_login: "outlune",
      account_type: "Organization",
    });
    mockInvalidateQueries.mockImplementation(async () => {
      githubRef.current = {
        ...githubRef.current,
        installations: [
          { id: "existing", installation_id: 101, account_login: "alice" },
          { id: "inst-9", installation_id: 202, account_login: "outlune" },
        ],
      };
    });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    expect(await screen.findByRole("menuitem", { name: "Choose from GitHub" })).toBeInTheDocument();
    const trigger = screen.getByRole("menuitem", { name: "Add account or organization" });
    act(() => trigger.focus());
    await user.keyboard("{ArrowRight}");

    expect(await screen.findByText("From other workspaces you manage")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /alice/ })).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Install on another GitHub account" }),
    ).toBeInTheDocument();
    await activateMenuItem(user, /outlune/);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("outlune connected"));
    expect(mockConnectInstallation).toHaveBeenCalledWith("workspace-1", 202);
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
    expect(mockConnectGitHub).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Choose GitHub repositories" });
    expect(within(dialog).getByRole("combobox", { name: "GitHub account" })).toHaveTextContent(
      "outlune",
    );
    open.mockRestore();
  });

  it("disables Add account or organization when GitHub connect is not configured", async () => {
    githubRef.current = {
      ...githubRef.current,
      configured: false,
      installations: [{ id: "existing", installation_id: 101, account_login: "alice" }],
    };
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    expect(await screen.findByRole("menuitem", { name: "Choose from GitHub" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const addAccount = screen.getByRole("menuitem", { name: "Add account or organization" });
    expect(addAccount).toHaveAttribute("aria-disabled", "true");
    await user.click(addAccount);
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
  });

  it("disables Add account or organization while a GitHub connect check is in flight", async () => {
    githubRef.current.installations = [{ id: "existing", installation_id: 101, account_login: "alice" }];
    appInstallationsRef.current = { status: "pending", data: undefined, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const addAccount = await screen.findByRole("menuitem", { name: "Add account or organization" });
    await user.click(addAccount);

    expect(addAccount).toHaveAttribute("aria-busy", "true");
    expect(addAccount).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitem", { name: "Choose from GitHub" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "Add account or organization" }),
    ).not.toHaveAttribute("aria-disabled", "true");
  });

  it("binds a reusable account in place and opens the picker on it", async () => {
    offerForReuse(outlune);
    mockConnectInstallation.mockResolvedValue({
      id: "inst-9",
      installation_id: 202,
      account_login: "outlune",
      account_type: "Organization",
    });
    // The invalidated installations query would report the new binding.
    mockInvalidateQueries.mockImplementation(async () => {
      githubRef.current = {
        ...githubRef.current,
        installations: [{ id: "inst-9", account_login: "outlune" }],
      };
    });
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);
    await activateMenuItem(user, /outlune/);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("outlune connected"));
    expect(mockConnectInstallation).toHaveBeenCalledWith("workspace-1", 202);
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Choose GitHub repositories" });
    expect(within(dialog).getByText("outlune")).toBeInTheDocument();
    open.mockRestore();
  });

  it("still offers GitHub's install page next to the accounts it can reuse", async () => {
    offerForReuse(outlune);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);
    await activateMenuItem(user, "Install on another GitHub account");

    await waitFor(() => {
      expect(mockGetGitHubConnectURL).toHaveBeenCalledWith("workspace-1", "repositories");
    });
    expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener");
    expect(mockConnectInstallation).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it.each([
    [
      "the caller manages no GitHub accounts reusable here",
      () => {
        offerForReuse();
      },
    ],
    [
      "the reusable list failed to load, even with accounts cached",
      () => {
        appInstallationsRef.current = {
          status: "error",
          data: { configured: true, installations: [outlune] },
          isFetching: false,
        };
      },
    ],
  ])("goes straight to GitHub when %s", async (_case, arrange) => {
    arrange();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await user.click(await screen.findByRole("menuitem", { name: /Connect GitHub/ }));

    await waitFor(() => {
      expect(mockGetGitHubConnectURL).toHaveBeenCalledWith("workspace-1", "repositories");
    });
    expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener");
    expect(mockConnectInstallation).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("waits for a refresh in flight instead of offering the cached account", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);

    // The open request was refused; the trigger shows the wait, and the
    // cached account stays hidden until the refresh decides.
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();
    const trigger = screen.getByRole("menuitem", { name: /Connect GitHub/ });
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(trigger).toHaveAttribute("aria-disabled", "true");
    expect(mockFetchQuery).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: APP_INSTALLATIONS_KEY }),
    );
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
  });

  it("goes to GitHub when the refresh the submenu waited on comes back empty", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();

    appInstallationsRef.current = {
      status: "success",
      data: { configured: true, installations: [] },
      isFetching: false,
    };
    await act(async () => refresh.resolve({ configured: true, installations: [] }));

    await waitFor(() => {
      expect(mockGetGitHubConnectURL).toHaveBeenCalledWith("workspace-1", "repositories");
    });
    expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener");
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();
    open.mockRestore();
  });

  // Base UI fires a hover open request after ~100ms at rest, so the wait has
  // to outlast it. Hovering is not confirming: the preview waits out the
  // refresh but never reaches for GitHub, whatever the refresh says.
  it("only previews on hover: no jump and no menu close when the refresh comes back empty", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const trigger = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    await user.hover(trigger);
    await act(() => new Promise<void>((done) => setTimeout(done, 250)));

    await waitFor(() => expect(mockFetchQuery).toHaveBeenCalled());
    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();

    appInstallationsRef.current = {
      status: "success",
      data: { configured: true, installations: [] },
      isFetching: false,
    };
    await act(async () => refresh.resolve({ configured: true, installations: [] }));

    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    // The menu stayed open; the emptied list turned the entry back into the
    // plain item, so jumping is the user's click to make.
    expect(screen.getByRole("menuitem", { name: "Enter a URL..." })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Connect GitHub/ })).not.toHaveAttribute(
      "aria-haspopup",
    );
    open.mockRestore();
  });

  it("only previews on hover: no jump when the refresh fails", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    mockFetchQuery.mockRejectedValue(new ApiError("bad gateway", 502, "Bad Gateway"));
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await user.hover(await screen.findByRole("menuitem", { name: /Connect GitHub/ }));
    await act(() => new Promise<void>((done) => setTimeout(done, 250)));

    await waitFor(() => expect(mockFetchQuery).toHaveBeenCalled());
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole("menuitem", { name: "Enter a URL..." })).toBeInTheDocument();
    open.mockRestore();
  });

  it("opens the submenu on hover once the refresh confirms accounts", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await user.hover(await screen.findByRole("menuitem", { name: /Connect GitHub/ }));
    await act(() => new Promise<void>((done) => setTimeout(done, 250)));
    await waitFor(() => expect(mockFetchQuery).toHaveBeenCalled());
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
  });

  it("jumps to GitHub when the refresh Enter waited on comes back empty", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const trigger = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    act(() => trigger.focus());
    await user.keyboard("{Enter}");

    expect(trigger).toHaveAttribute("aria-busy", "true");
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();

    appInstallationsRef.current = {
      status: "success",
      data: { configured: true, installations: [] },
      isFetching: false,
    };
    await act(async () => refresh.resolve({ configured: true, installations: [] }));

    await waitFor(() => {
      expect(mockGetGitHubConnectURL).toHaveBeenCalledWith("workspace-1", "repositories");
    });
    expect(open).toHaveBeenCalledWith(INSTALL_URL, "_blank", "noopener");
    expect(screen.queryByRole("menuitem", { name: "Enter a URL..." })).toBeNull();
    open.mockRestore();
  });

  it("stays put when the menu was closed while the refresh was pending", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const trigger = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    act(() => trigger.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(mockFetchQuery).toHaveBeenCalled());

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Enter a URL..." })).toBeNull(),
    );

    appInstallationsRef.current = {
      status: "success",
      data: { configured: true, installations: [] },
      isFetching: false,
    };
    await act(async () => refresh.resolve({ configured: true, installations: [] }));
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));

    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("does not pop the account submenu after the menu was closed during the wait", async () => {
    offerForReuse(outlune);
    appInstallationsRef.current = { ...appInstallationsRef.current, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const trigger = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    act(() => trigger.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(mockFetchQuery).toHaveBeenCalled());

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menuitem", { name: "Enter a URL..." })).toBeNull(),
    );

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));
    await act(() => new Promise<void>((done) => setTimeout(done, 50)));

    // Reopening the add menu shows the entry, not an already-open submenu.
    await user.click(screen.getByRole("button", { name: /Add repository/ }));
    expect(await screen.findByRole("menuitem", { name: /Connect GitHub/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /outlune/ })).toBeNull();
  });

  it("keeps the menu open and busy while a pending list decides, then offers the accounts", async () => {
    appInstallationsRef.current = { status: "pending", data: undefined, isFetching: true };
    const refresh = deferred<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const item = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    await user.click(item);

    expect(item).toHaveAttribute("aria-busy", "true");
    expect(item).toHaveAttribute("aria-disabled", "true");
    // The menu stays open for the wait and its morph into the account choice.
    expect(screen.getByRole("menuitem", { name: "Enter a URL..." })).toBeInTheDocument();
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    // The plain item was replaced by the submenu trigger; focus moved with it.
    expect(screen.getByRole("menuitem", { name: /Connect GitHub/ })).toHaveFocus();
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
  });

  it("selects the newly bound account even when another installation sorts first", async () => {
    offerForReuse(outlune);
    mockConnectInstallation.mockResolvedValue({
      id: "inst-9",
      installation_id: 202,
      account_login: "outlune",
      account_type: "Organization",
    });
    // The invalidated installations query would report the new binding, but
    // not necessarily as the first row.
    mockInvalidateQueries.mockImplementation(async () => {
      githubRef.current = {
        ...githubRef.current,
        installations: [
          { id: "inst-1", account_login: "first-account" },
          { id: "inst-9", account_login: "outlune" },
        ],
      };
    });
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);
    await activateMenuItem(user, /outlune/);

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith("outlune connected"));
    const dialog = await screen.findByRole("dialog", { name: "Choose GitHub repositories" });
    expect(within(dialog).getByRole("combobox", { name: "GitHub account" })).toHaveTextContent(
      "outlune",
    );
  });

  it("does not restart a pending GitHub connection after the menu is closed and reopened", async () => {
    const pending = deferred<{ configured: boolean; url: string }>();
    mockGetGitHubConnectURL.mockReturnValue(pending.promise);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });
    const addButton = screen.getByRole("button", { name: /Add repository/ });

    await openAddMenu(user);
    await user.click(await screen.findByRole("menuitem", { name: /Connect GitHub/ }));
    await waitFor(() => expect(mockGetGitHubConnectURL).toHaveBeenCalledTimes(1));
    expect(addButton).toHaveAttribute("aria-busy", "true");

    await user.click(addButton);
    const retry = await screen.findByRole("menuitem", { name: /Connect GitHub/ });
    expect(retry).toHaveAttribute("aria-disabled", "true");
    await user.click(retry);
    expect(mockGetGitHubConnectURL).toHaveBeenCalledTimes(1);
    expect(addButton).toHaveAttribute("aria-busy", "true");

    await act(async () => pending.resolve({ configured: true, url: INSTALL_URL }));
    await waitFor(() => expect(addButton).not.toHaveAttribute("aria-busy"));
    expect(mockGetGitHubConnectURL).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });

  it.each([
    [
      "404",
      new ApiError("github installation not found", 404, "Not Found"),
      "outlune is no longer available to reuse. It may have just been disconnected elsewhere or uninstalled on GitHub.",
      true,
    ],
    [
      "502",
      new ApiError("failed to verify github installation", 502, "Bad Gateway"),
      "Could not connect outlune. Try again.",
      false,
    ],
  ])("explains a binding refused with %s", async (_code, error, message, refreshesList) => {
    offerForReuse(outlune);
    mockConnectInstallation.mockRejectedValue(error);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    await openGitHubSubmenu(user);
    await activateMenuItem(user, /outlune/);

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(message));
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Choose GitHub repositories" })).toBeNull();
    expect(
      mockInvalidateQueries.mock.calls.some(
        ([filters]) =>
          JSON.stringify(filters.queryKey) === JSON.stringify(APP_INSTALLATIONS_KEY),
      ),
    ).toBe(refreshesList);
  });

});
