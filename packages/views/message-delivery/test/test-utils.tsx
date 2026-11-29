import type { ReactElement } from "react";
import type { MessageSourceApprovedTarget, MessageSourceRoute } from "@multica/core/types";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";

/** The adapter every delivery-section suite renders under. */
export function testNavigation(pathname = "/ws/settings"): NavigationAdapter {
  return {
    push: () => {},
    replace: () => {},
    back: () => {},
    pathname,
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path: string) => path,
  };
}

/** A local JSON response for the suites that drive the real API parser. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const INBOX_ROUTE: MessageSourceRoute = {
  id: "route-inbox",
  workspace_id: "ws-1",
  autopilot_id: null,
  source_kind: "inbox",
  installation_id: "inst-1",
  channel_type: "feishu",
  target_type: "member",
  target_user_id: "user-1",
  target_chat_id: null,
  target_message_id: null,
  target_thread_id: null,
  target_key: "member:user-1",
  project_id: null,
  event_types: [],
  enabled: true,
  revision: 1,
  created_by: "user-1",
  updated_by: "user-1",
  effective_from: "2026-09-08T02:30:00Z",
  last_disabled_at: null,
  created_at: "2026-09-08T02:30:00Z",
  updated_at: "2026-09-08T02:30:00Z",
};

export function makeSourceRoute(
  overrides: Partial<MessageSourceRoute> = {},
): MessageSourceRoute {
  return { ...INBOX_ROUTE, ...overrides };
}

const APPROVAL: MessageSourceApprovedTarget = {
  id: "t1",
  workspace_id: "ws-1",
  autopilot_id: null,
  source_kind: "activity",
  project_id: "p1",
  installation_id: "inst-1",
  target_key: "group:oc_1",
  target_type: "group",
  approved_by: "user-1",
  approved_at: "2026-09-08T02:30:00Z",
  revoked_at: null,
};

export function makeApproval(
  overrides: Partial<MessageSourceApprovedTarget> = {},
): MessageSourceApprovedTarget {
  return { ...APPROVAL, ...overrides };
}

/** Render a delivery section under i18n + the shared navigation adapter. */
export function renderMessageSection(ui: ReactElement, pathname?: string) {
  return renderWithI18n(
    <NavigationProvider value={testNavigation(pathname)}>{ui}</NavigationProvider>,
  );
}
