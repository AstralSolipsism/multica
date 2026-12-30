// @vitest-environment jsdom

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "@multica/core/api";
import { renderWithI18n } from "../../test/i18n";
import { NavigationProvider } from "../../navigation";

const NAV_ADAPTER = {
  push: () => {},
  replace: () => {},
  back: () => {},
  pathname: "/ws/autopilots/ap-1",
  searchParams: new URLSearchParams(),
  hash: "",
  getShareableUrl: (path: string) => path,
};

import { MessageDeliverySection } from "./message-delivery-section";

type QueryResult = {
  data?: unknown;
  isLoading: boolean;
  isError: boolean;
  isSuccess: boolean;
  error?: unknown;
};

const ok = vi.hoisted(
  () =>
    (data: unknown): QueryResult => ({
      data,
      isLoading: false,
      isError: false,
      isSuccess: true,
    }),
);

const routesRef = vi.hoisted(() => ({ current: ok([]) as QueryResult }));
const approvalsRef = vi.hoisted(() => ({ current: ok([]) as QueryResult }));
const DEFAULT_INSTALLATIONS = {
  installations: [
    { id: "inst-1", agent_id: "agent-1", status: "active", region: "feishu" },
  ],
  configured: true,
};
const installationsRef = vi.hoisted(() => ({
  current: undefined as unknown as QueryResult,
}));
const membersRef = vi.hoisted(() => ({
  current: ok([
    { user_id: "user-1", name: "Alice", email: "alice@example.com" },
    { user_id: "user-2", name: "Bob", email: "bob@example.com" },
  ]) as QueryResult,
}));
const roleRef = vi.hoisted(() => ({ current: "owner" as string }));
const fetchQueryBehavior = vi.hoisted(() => ({ current: "ok" as "ok" | "reject" }));

const mockCreate = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockApprove = vi.hoisted(() => vi.fn());
const mockRevoke = vi.hoisted(() => vi.fn());
const mockSetEnabled = vi.hoisted(() => vi.fn());
const mockDelete = vi.hoisted(() => vi.fn());
const mockTestSend = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    if (opts.enabled === false) {
      return { data: undefined, isLoading: false, isError: false, isSuccess: false };
    }
    const key = JSON.stringify(opts.queryKey);
    if (key.includes("approved-targets")) return approvalsRef.current;
    if (key.includes("routes")) return routesRef.current;
    if (key.includes("installations")) return installationsRef.current;
    if (key.includes("members")) return membersRef.current;
    return { data: undefined, isLoading: false, isError: false, isSuccess: false };
  },
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
    // fetchQuery returns the raw envelope (select is observer-only);
    // fetchQueryBehavior simulates a failing reload on demand.
    fetchQuery: async () => {
      if (fetchQueryBehavior.current === "reject") {
        throw new ApiError("boom", 500, "Internal Server Error");
      }
      return { routes: routesRef.current.data ?? [] };
    },
  }),
  queryOptions: <T,>(opts: T) => opts,
}));

vi.mock("@multica/core/message-delivery", () => ({
  messageRoutesOptions: (_wsId: string, autopilotId: string) => ({
    queryKey: ["message-delivery", "ws-1", "autopilot", autopilotId, "routes"],
  }),
  messageApprovedTargetsOptions: (_wsId: string, autopilotId: string, options?: { enabled?: boolean }) => ({
    queryKey: ["message-delivery", "ws-1", "autopilot", autopilotId, "approved-targets"],
    enabled: options?.enabled ?? true,
  }),
  useCreateMessageRoute: () => ({ mutateAsync: mockCreate, isPending: false }),
  useUpdateMessageRoute: () => ({ mutateAsync: mockUpdate, isPending: false }),
  useApproveMessageTarget: () => ({ mutateAsync: mockApprove, isPending: false }),
  useRevokeMessageTarget: () => ({
    mutate: mockRevoke,
    mutateAsync: mockRevoke,
    isPending: false,
  }),
  useSetMessageRouteEnabled: () => ({ mutate: mockSetEnabled, isPending: false }),
  useDeleteMessageRoute: () => ({ mutate: mockDelete, isPending: false }),
  useTestMessageRoute: () => ({ mutate: mockTestSend, isPending: false }),
}));

vi.mock("@multica/core/lark", () => ({
  larkInstallationsOptions: (wsId: string) => ({
    queryKey: ["lark", wsId, "installations"],
  }),
}));

vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({ queryKey: ["members"] }),
}));

vi.mock("@multica/core/permissions", () => ({
  useCurrentMember: () => ({ role: roleRef.current, isLoading: false }),
}));

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));

vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: (_t: string, id: string) => `Agent ${id}` }),
}));

vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({
    settings: () => "/ws/settings",
    issueDetail: (id: string) => `/ws/issues/${id}`,
  }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

// The Lark pickers' own behavior (search, paging, error states) is covered by
// packages/views/message-delivery/lark/*.test.tsx. Here a stub renders the manual-entry
// fallback by default — matching a pre-discovery server — and a "pick" mode
// commits a canned selection so the dialog's payload threading is testable.
const pickerMode = vi.hoisted(() => ({ current: "fallback" as "fallback" | "pick" }));
vi.mock("../lark", () => ({
  LarkChatPicker: (props: {
    fallback: React.ReactNode;
    onChange: (sel: { chatId: string; name: string } | null) => void;
  }) =>
    pickerMode.current === "pick" ? (
      <button
        type="button"
        onClick={() => props.onChange({ chatId: "oc_picked", name: "Picked Group" })}
      >
        Pick group
      </button>
    ) : (
      <>{props.fallback}</>
    ),
  LarkAnchorPicker: (props: {
    fallback: React.ReactNode;
    onChange: (sel: { messageId: string; summary: string; threadId?: string } | null) => void;
  }) =>
    pickerMode.current === "pick" ? (
      <button
        type="button"
        onClick={() =>
          props.onChange({ messageId: "om_picked", summary: "Picked anchor", threadId: "omt_1" })
        }
      >
        Pick anchor
      </button>
    ) : (
      <>{props.fallback}</>
    ),
}));

const ROUTE = {
  id: "route-1",
  workspace_id: "ws-1",
  autopilot_id: "ap-1",
  installation_id: "inst-1",
  channel_type: "feishu",
  target_type: "member",
  target_user_id: "user-1",
  target_chat_id: null,
  target_message_id: null,
  target_thread_id: null,
  target_key: "member:user-1",
  conditions: "success",
  content_mode: "with_output",
  enabled: true,
  revision: 3,
  created_by: "user-1",
  updated_by: "user-1",
  effective_from: "2026-09-08T02:30:00Z",
  created_at: "2026-09-08T02:30:00Z",
  updated_at: "2026-09-08T02:30:00Z",
};

function renderSection() {
  return renderWithI18n(
    <NavigationProvider value={NAV_ADAPTER}>
      <MessageDeliverySection autopilotId="ap-1" canWrite executionMode="run_only" />
    </NavigationProvider>,
  );
}

describe("MessageDeliverySection", () => {
  beforeEach(() => {
    routesRef.current = ok([]);
    approvalsRef.current = ok([]);
    installationsRef.current = ok(DEFAULT_INSTALLATIONS);
    roleRef.current = "owner";
    mockCreate.mockReset().mockResolvedValue({});
    mockUpdate.mockReset().mockResolvedValue({});
    mockApprove.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
  });

  it("renders a saved route with member, bot, condition and revision", () => {
    routesRef.current = ok([ROUTE]);
    renderSection();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText("Agent agent-1")).toBeInTheDocument();
    expect(screen.getByText("On success")).toBeInTheDocument();
    expect(screen.getByText("Summary + report body")).toBeInTheDocument();
    expect(screen.getByText("v3")).toBeInTheDocument();
  });

  it("shows the restricted state on a real 403 (read-only user)", () => {
    routesRef.current = {
      data: undefined,
      isLoading: false,
      isError: true,
      isSuccess: false,
      error: new ApiError("forbidden", 403, "Forbidden", { code: "autopilot_forbidden" }),
    };
    renderSection();
    expect(screen.getByText(/read-only access/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add target/i })).toBeInTheDocument();
  });

  it("shows the unsupported state on 404 (server without OL-25)", () => {
    routesRef.current = {
      data: undefined,
      isLoading: false,
      isError: true,
      isSuccess: false,
      error: new ApiError("not found", 404, "Not Found"),
    };
    renderSection();
    expect(screen.getByText(/doesn't support result push yet/i)).toBeInTheDocument();
  });

  it("shows the empty state when no routes exist", () => {
    renderSection();
    expect(screen.getByText(/No push targets yet/i)).toBeInTheDocument();
  });

  it("points at integration settings when no active bot exists", () => {
    installationsRef.current = ok({ installations: [], configured: true });
    renderSection();
    expect(screen.getByText(/No Feishu bot is installed/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /integration settings/i })).toHaveAttribute(
      "href",
      "/ws/settings",
    );
  });

  it("hides the approvals list from non-admins", () => {
    roleRef.current = "member";
    routesRef.current = ok([ROUTE]);
    approvalsRef.current = ok([
      {
        id: "t1",
        target_type: "group",
        target_key: "group:oc_1",
        approved_at: "2026-09-08T02:30:00Z",
      },
    ]);
    renderSection();
    expect(screen.queryByText(/Approved external targets/i)).not.toBeInTheDocument();
  });

  it("lists approved targets for admins", () => {
    routesRef.current = ok([ROUTE]);
    approvalsRef.current = ok([
      {
        id: "t1",
        workspace_id: "ws-1",
        autopilot_id: "ap-1",
        installation_id: "inst-1",
        target_type: "group",
        target_key: "group:oc_1",
        approved_by: "user-1",
        approved_at: "2026-09-08T02:30:00Z",
        revoked_at: null,
      },
    ]);
    renderSection();
    expect(screen.getByText(/Approved external targets/i)).toBeInTheDocument();
    expect(screen.getByText("group:oc_1")).toBeInTheDocument();
  });
});

describe("MessageRouteEditorDialog (via section)", () => {
  beforeEach(() => {
    routesRef.current = ok([]);
    approvalsRef.current = ok([]);
    installationsRef.current = ok(DEFAULT_INSTALLATIONS);
    roleRef.current = "owner";
    fetchQueryBehavior.current = "ok";
    pickerMode.current = "fallback";
    mockCreate.mockReset().mockResolvedValue({});
    mockUpdate.mockReset().mockResolvedValue({});
    mockApprove.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    cleanup();
  });

  async function openEditor() {
    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /add target/i }));
    return user;
  }

  it("keeps save disabled until a member is chosen, then creates the route", async () => {
    const user = await openEditor();
    const save = screen.getByRole("button", { name: /^save$/i });
    expect(save).toBeDisabled();

    await user.click(screen.getByRole("combobox", { name: /^member$/i }));
    await user.click(await screen.findByRole("option", { name: "Alice" }));

    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate).toHaveBeenCalledWith({
      autopilotId: "ap-1",
      installation_id: "inst-1",
      target_type: "member",
      target_user_id: "user-1",
      conditions: "success",
      content_mode: "summary",
      enabled: true,
    });
    expect(mockApprove).not.toHaveBeenCalled();
  });

  it("approves an unapproved group target before saving (admin)", async () => {
    const user = await openEditor();
    await user.click(screen.getByRole("combobox", { name: /^target$/i }));
    await user.click(await screen.findByRole("option", { name: /group chat/i }));

    expect(screen.getByText(/hasn't been approved yet/i)).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("oc_..."), "oc_123");
    const save = screen.getByRole("button", { name: /approve and save/i });
    expect(save).toBeEnabled();
    await user.click(save);

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    // Approval runs first: it verifies the target live before the rule saves.
    const approveOrder = mockApprove.mock.invocationCallOrder[0];
    const createOrder = mockCreate.mock.invocationCallOrder[0];
    expect(approveOrder).toBeDefined();
    expect(createOrder).toBeDefined();
    expect(approveOrder!).toBeLessThan(createOrder!);
    expect(mockApprove).toHaveBeenCalledWith({
      autopilotId: "ap-1",
      installation_id: "inst-1",
      target_type: "group",
      target_chat_id: "oc_123",
    });
    expect(mockCreate).toHaveBeenCalledWith({
      autopilotId: "ap-1",
      installation_id: "inst-1",
      target_type: "group",
      target_chat_id: "oc_123",
      conditions: "success",
      content_mode: "summary",
      enabled: true,
    });
  });

  it("threads a picked group, anchor and topic thread into approve + save (OL-74)", async () => {
    pickerMode.current = "pick";
    const user = await openEditor();
    await user.click(screen.getByRole("combobox", { name: /^target$/i }));
    await user.click(await screen.findByRole("option", { name: /topic/i }));

    await user.click(screen.getByRole("button", { name: "Pick group" }));
    await user.click(screen.getByRole("button", { name: "Pick anchor" }));

    await user.click(screen.getByRole("button", { name: /approve and save/i }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    // Approval identity stays chat+message (the server target key); the
    // picked anchor's thread rides along on the save only.
    expect(mockApprove).toHaveBeenCalledWith({
      autopilotId: "ap-1",
      installation_id: "inst-1",
      target_type: "topic",
      target_chat_id: "oc_picked",
      target_message_id: "om_picked",
    });
    expect(mockCreate).toHaveBeenCalledWith({
      autopilotId: "ap-1",
      installation_id: "inst-1",
      target_type: "topic",
      target_chat_id: "oc_picked",
      target_message_id: "om_picked",
      target_thread_id: "omt_1",
      conditions: "success",
      content_mode: "summary",
      enabled: true,
    });
  });

  it("preserves a saved topic's thread id when the route is edited untouched", async () => {
    const TOPIC_ROUTE = {
      ...ROUTE,
      target_type: "topic",
      target_user_id: null,
      target_chat_id: "oc_1",
      target_message_id: "om_anchor",
      target_thread_id: "omt_keep",
      target_key: "topic:oc_1:om_anchor",
    };
    routesRef.current = ok([TOPIC_ROUTE]);
    approvalsRef.current = ok([
      {
        id: "appr-1",
        workspace_id: "ws-1",
        autopilot_id: "ap-1",
        installation_id: "inst-1",
        target_key: "topic:oc_1:om_anchor",
        target_type: "topic",
        approved_by: "user-1",
        approved_at: "2026-09-08T02:30:00Z",
        revoked_at: null,
      },
    ]);

    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await screen.findByText("Edit push target");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        routeId: "route-1",
        target_type: "topic",
        target_chat_id: "oc_1",
        target_message_id: "om_anchor",
        target_thread_id: "omt_keep",
        expected_revision: 3,
      }),
    );
  });

  it("keeps the dialog open with the server error when the save fails", async () => {
    mockCreate.mockRejectedValue(
      new ApiError("conflict", 409, "Conflict", { code: "route_revision_conflict" }),
    );
    const user = await openEditor();
    await user.click(screen.getByRole("combobox", { name: /^member$/i }));
    await user.click(await screen.findByRole("option", { name: "Alice" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    // A failed save must surface inside the dialog — never as a saved push.
    expect(
      await screen.findByText(/updated by someone else/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("recovers from a conflict by adopting the other writer's FULL version", async () => {
    routesRef.current = ok([ROUTE]); // revision 3, success, member user-1
    mockUpdate
      .mockImplementationOnce(() => {
        // The other writer committed v4: failure condition AND a different
        // target member. A revision-only reload would silently overwrite both.
        routesRef.current = ok([
          { ...ROUTE, revision: 4, conditions: "failure", target_user_id: "user-2", target_key: "member:user-2" },
        ]);
        return Promise.reject(
          new ApiError("conflict", 409, "Conflict", { code: "route_revision_conflict" }),
        );
      })
      .mockResolvedValueOnce({ ...ROUTE, revision: 5 });

    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await screen.findByText("Edit push target");

    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByText(/updated by someone else/i)).toBeInTheDocument();
    expect(mockUpdate.mock.calls[0]?.[0].expected_revision).toBe(3);
    expect(mockUpdate.mock.calls[0]?.[0].conditions).toBe("success");

    // The dialog adopted the committed version — every field, not just the
    // revision lock. The re-save carries the other writer's v4 values.
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]?.[0].expected_revision).toBe(4);
    expect(mockUpdate.mock.calls[1]?.[0].conditions).toBe("failure");
    expect(mockUpdate.mock.calls[1]?.[0].target_user_id).toBe("user-2");
  });

  it("ends the adopted notice when a NEW save reports its own error", async () => {
    routesRef.current = ok([ROUTE]);
    mockUpdate
      .mockImplementationOnce(() => {
        routesRef.current = ok([{ ...ROUTE, revision: 4, conditions: "failure" }]);
        return Promise.reject(
          new ApiError("conflict", 409, "Conflict", { code: "route_revision_conflict" }),
        );
      })
      // The re-save on the adopted v4 fails for its own reason.
      .mockRejectedValueOnce(
        new ApiError("bad request", 400, "Bad Request", { code: "route_member_not_bound" }),
      );

    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await screen.findByText("Edit push target");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByText(/updated by someone else/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^save$/i }));
    // The new attempt's own error replaces the stale adopted notice.
    expect(await screen.findByText(/hasn't bound/i)).toBeInTheDocument();
    expect(screen.queryByText(/updated by someone else/i)).not.toBeInTheDocument();
  });

  it("409 + failed reload: no freshness claim, save stays blocked, reload retryable", async () => {
    routesRef.current = ok([ROUTE]);
    fetchQueryBehavior.current = "reject";
    mockUpdate.mockRejectedValue(
      new ApiError("conflict", 409, "Conflict", { code: "route_revision_conflict" }),
    );

    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await screen.findByText("Edit push target");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    // The reload failed: NO "latest version loaded" claim, and the stale
    // draft cannot be submitted.
    expect(
      await screen.findByText(/couldn't load the latest version/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/updated by someone else/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    // The explicit reload recovers: latest version adopted, save re-enabled.
    fetchQueryBehavior.current = "ok";
    routesRef.current = ok([{ ...ROUTE, revision: 4, conditions: "failure" }]);
    mockUpdate.mockReset().mockResolvedValue({ ...ROUTE, revision: 5 });
    await user.click(screen.getByRole("button", { name: /^reload$/i }));
    expect(await screen.findByText(/updated by someone else/i)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: /^save$/i });
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    expect(mockUpdate.mock.calls[0]?.[0].expected_revision).toBe(4);
    expect(mockUpdate.mock.calls[0]?.[0].conditions).toBe("failure");
  });

  it("409 + route gone from the list: says so, never resubmits the stale draft", async () => {
    routesRef.current = ok([ROUTE]);
    mockUpdate.mockRejectedValue(
      new ApiError("conflict", 409, "Conflict", { code: "route_revision_conflict" }),
    );
    // The other actor deleted the rule; the reload finds nothing.
    const user = userEvent.setup();
    renderSection();
    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await screen.findByText("Edit push target");
    routesRef.current = ok([]);
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(
      await screen.findByText(/deleted elsewhere/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/updated by someone else/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it("tells collaborators that external targets need admin approval", async () => {
    roleRef.current = "member";
    const user = await openEditor();
    await user.click(screen.getByRole("combobox", { name: /^target$/i }));
    await user.click(await screen.findByRole("option", { name: /topic/i }));
    expect(
      screen.getByText(/require approval by a workspace owner\/admin/i),
    ).toBeInTheDocument();
  });
});
