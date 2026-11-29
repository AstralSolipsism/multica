import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
import { configStore } from "@multica/core/config";
import type * as CoreGitHub from "@multica/core/github";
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
// Shared decisions and timing live in github-connect-reuse.test.tsx; these
// two tests prove CodeTab keeps its own account rows and connect wiring.
const appInstallationsRef = vi.hoisted(() => ({
  current: {
    status: "success" as "pending" | "error" | "success",
    data: undefined as ListGitHubAppInstallationsResponse | undefined,
    isFetching: false,
  },
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    const key = JSON.stringify(opts.queryKey);
    if (key.includes("app-installations")) {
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
  const actual = await vi.importActual<typeof CoreGitHub>("@multica/core/github");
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
vi.mock("./repositories-section", () => ({ RepositoriesSection: () => null }));
vi.mock("./code-vcs", () => ({ VCSConnectionRows: () => <div>VCS rows</div> }));
vi.mock("./pr-merge-status-row", () => ({
  PRMergeStatusRow: ({ canManage }: { canManage: boolean }) => (
    <div>{canManage ? "merge rule editable" : "merge rule read-only"}</div>
  ),
}));

import { CodeTab } from "./code-tab";

const TEST_RESOURCES = {
  en: { common: enCommon, settings: enSettings, "fork-ui": enForkUi },
};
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
  configStore.getState().setAuthConfig({ allowSignup: true, vcsIntegrationAvailable: false });
  mockGetConnectURL.mockResolvedValue({ configured: true, url: INSTALL_URL });
});

function offerForReuse(...installations: GitHubAppInstallation[]) {
  appInstallationsRef.current = {
    status: "success",
    data: { installations, configured: true },
    isFetching: false,
  };
}

describe("CodeTab — GitHub", () => {
  it("binds an account managed elsewhere without replacing the account rows", async () => {
    installationsRef.current = { ...installationsRef.current, installations: [acme] };
    offerForReuse(outlune, managedElsewhere("acme", 101), managedElsewhere("gamma", 303, true));
    mockConnectInstallation.mockResolvedValue(
      account({ id: "inst-3", installation_id: 202, account_login: "outlune", account_type: "Organization" }),
    );
    const user = userEvent.setup();
    render(<CodeTab />, { wrapper: Wrapper });

    expect(screen.getByText("acme")).toBeInTheDocument();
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
    expect(screen.getByText("acme")).toBeInTheDocument();
  });

  it("still offers GitHub's install page beside reusable accounts", async () => {
    offerForReuse(outlune);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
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
});
