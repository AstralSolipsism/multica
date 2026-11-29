import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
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
// Shared timing and cache decisions have canonical real-QueryClient coverage
// in github-connect-reuse.test.tsx; this host suite retains its own wiring.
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

async function openAddMenu(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: /Add repository/ }));
}

// Base UI's hover safe-polygon needs real layout; keyboard is the promised
// accessibility path and also exercises the shared controlled-menu wiring.
async function openGitHubSubmenu(user: UserEvent) {
  const trigger = await screen.findByRole("menuitem", {
    name: /Connect GitHub|Add account or organization/,
  });
  act(() => trigger.focus());
  await user.keyboard("{ArrowRight}");
}

async function activateMenuItem(user: UserEvent, name: string | RegExp) {
  const item = await screen.findByRole("menuitem", { name });
  act(() => item.focus());
  await user.keyboard("{Enter}");
}

describe("RepositoriesSection", () => {
  it("reuses an eligible account and selects it even when another account sorts first", async () => {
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
    await openGitHubSubmenu(user);
    expect(await screen.findByText("From other workspaces you manage")).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /alice/ })).toBeNull();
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

  it("keeps the host menu open while loading and restores focus after the trigger morphs", async () => {
    githubRef.current.installations = [{ id: "existing", installation_id: 101, account_login: "alice" }];
    appInstallationsRef.current = { status: "pending", data: undefined, isFetching: true };
    const refresh = Promise.withResolvers<ListGitHubAppInstallationsResponse>();
    mockFetchQuery.mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    render(<RepositoriesSection connection={connection} />, { wrapper: Wrapper });

    await openAddMenu(user);
    const item = await screen.findByRole("menuitem", { name: "Add account or organization" });
    await user.click(item);
    expect(item).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("menuitem", { name: "Enter a URL..." })).toBeInTheDocument();

    const loaded = { configured: true, installations: [outlune] };
    appInstallationsRef.current = { status: "success", data: loaded, isFetching: false };
    await act(async () => refresh.resolve(loaded));

    expect(await screen.findByRole("menuitem", { name: /outlune/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Add account or organization" })).toHaveFocus();
    expect(mockGetGitHubConnectURL).not.toHaveBeenCalled();
  });
});
