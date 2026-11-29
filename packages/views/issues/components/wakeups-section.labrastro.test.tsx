import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { IssueWakeup } from "@multica/core/types";
import { renderWithI18n } from "../../test/i18n";
import { WakeupsSection } from "./wakeups-section";

const mutate = vi.fn();
const enable = vi.fn();
const trigger = vi.fn();
const remove = vi.fn();
let empty = false;
let wakeupsError = false;
const refetch = vi.fn();
let pending = false;
let wakeup: IssueWakeup;
let observedQueryOptions: { queryKey: string[]; enabled?: boolean; refetchInterval?: unknown; staleTime?: number }[] = [];
let status = "queued";
vi.mock("./wakeup-condition-names", () => ({
  useConditionNames: () => ({ status: (key: string) => key, label: () => undefined, property: () => undefined, actor: (_type: string, id: string) => id }),
}));
vi.mock("../../navigation", () => ({
  AppLink: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock("@multica/core/paths", () => ({
  useWorkspacePaths: () => ({ autopilots: () => "/acme/autopilots" }),
  useCurrentWorkspace: () => ({ id: "ws" }),
}));
vi.mock("@multica/core/issues", () => ({
  issueWakeupsOptions: () => ({ queryKey: ["wakeups"] }),
  issueTasksOptions: () => ({ queryKey: ["tasks"] }),
  useDisableIssueWakeup: () => ({ mutate, isPending: false }),
  useEnableIssueWakeup: () => ({ mutateAsync: enable, isPending: pending }),
  useCreateIssueWakeup: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useTriggerIssueWakeup: () => ({ mutate: trigger, isPending: false }),
  useDeleteIssueWakeup: () => ({ mutate: remove, isPending: false }),
  issueWakeupRunsOptions: () => ({ queryKey: ["runs"] }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: string[]; enabled?: boolean; refetchInterval?: unknown; staleTime?: number }) => {
    observedQueryOptions.push(options);
    const { queryKey } = options;
    return {
      isError: queryKey[0] === "wakeups" && wakeupsError,
      refetch,
      data: queryKey[0] === "wakeups"
        ? empty || wakeupsError ? [] : [wakeup]
        : queryKey[0] === "tasks" ? [{ id: "task", status }] : [],
    };
  },
}));
vi.mock("../../common/use-viewing-timezone", () => ({ useViewingTimezone: () => "UTC" }));
vi.mock("../../common/task-transcript", () => ({ TranscriptButton: () => <button>Transcript</button> }));
vi.mock("./wakeup-create", () => ({ WakeupCreate: () => null }));
vi.mock("./wakeup-instruction-editor", () => ({ WakeupInstructionEditor: () => null }));

beforeEach(() => {
  mutate.mockReset();
  trigger.mockReset();
  remove.mockReset();
  empty = false;
  wakeupsError = false;
  refetch.mockReset();
  enable.mockReset().mockResolvedValue(undefined);
  pending = false;
  observedQueryOptions = [];
  status = "queued";
  wakeup = {
    id: "wake", revision: 2, issue_id: "issue", agent_id: "agent", agent_name: "Emacs",
    instruction: "Check CI", kind: "every", mode: "continuous", event_types: [], interval_seconds: 3600,
    enabled: true, disabled_at: null, last_task_id: "task", last_error: null, timezone: "UTC",
    next_fire_at: null, cron_expression: null, filter_agent_id: null, filter_task_id: null,
  };
});

type IntervalQuery = { state: { status: "pending" | "error" | "success"; data?: IssueWakeup[] } };
function wakeupsInterval() {
  return observedQueryOptions.findLast((options) => options.queryKey[0] === "wakeups")?.refetchInterval as (
    query: IntervalQuery,
  ) => number | false;
}

describe("Wakeups query gating", () => {
  it("disables wakeups and task queries while collapsed", () => {
    renderWithI18n(<WakeupsSection issueId="issue" />);
    for (const key of ["wakeups", "tasks"]) {
      expect(observedQueryOptions.findLast((options) => options.queryKey[0] === key)?.enabled).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: /^Wakeups/ }));
    for (const key of ["wakeups", "tasks"]) {
      expect(observedQueryOptions.findLast((options) => options.queryKey[0] === key)?.enabled).toBe(false);
    }
  });

  it("stops polling and skips run details when a closed issue has no wakeups", () => {
    empty = true;
    renderWithI18n(<WakeupsSection issueId="issue" closed />);
    expect(screen.queryByRole("button", { name: /^Wakeups/ })).toBeNull();
    expect(wakeupsInterval()({ state: { status: "success", data: [] } })).toBe(false);
    expect(observedQueryOptions.findLast((options) => options.queryKey[0] === "tasks")?.enabled).toBe(false);
  });

  it("keeps a closed issue's finished history visible without polling it", () => {
    wakeup = { ...wakeup, enabled: false, disabled_at: "2026-11-01T00:00:00Z", last_task_status: "completed" };
    renderWithI18n(<WakeupsSection issueId="issue" closed />);
    expect(screen.getByRole("button", { name: /^Wakeups/ })).toBeTruthy();
    const wakeupsOptions = observedQueryOptions.findLast((options) => options.queryKey[0] === "wakeups");
    expect(wakeupsOptions?.enabled).toBe(true);
    expect(wakeupsInterval()({ state: { status: "success", data: [wakeup] } })).toBe(false);
    expect(wakeupsInterval()({ state: { status: "success", data: [{ ...wakeup, last_task_status: "running" }] } })).toBe(10_000);
    expect(wakeupsInterval()({ state: { status: "success", data: [{ ...wakeup, enabled: true }] } })).toBe(10_000);
    expect(wakeupsInterval()({ state: { status: "error" } })).toBe(10_000);
    expect(wakeupsInterval()({ state: { status: "error", data: [wakeup] } })).toBe(10_000);
    expect(observedQueryOptions.findLast((options) => options.queryKey[0] === "tasks")?.enabled).toBe(true);
  });

  it("resumes polling when the issue reopens", () => {
    wakeup = { ...wakeup, enabled: false, last_task_status: "completed" };
    const view = renderWithI18n(<WakeupsSection issueId="issue" closed />);
    expect(wakeupsInterval()({ state: { status: "success", data: [wakeup] } })).toBe(false);
    view.rerender(<WakeupsSection issueId="issue" closed={false} />);
    expect(wakeupsInterval()({ state: { status: "success", data: [wakeup] } })).toBe(10_000);
  });

  it("stops every query while the sidebar holding it is collapsed", () => {
    const view = renderWithI18n(<WakeupsSection issueId="issue" visible={false} />);
    for (const key of ["wakeups", "tasks"]) {
      expect(observedQueryOptions.findLast((options) => options.queryKey[0] === key)?.enabled).toBe(false);
    }
    view.rerender(<WakeupsSection issueId="issue" visible />);
    const options = observedQueryOptions.findLast((entry) => entry.queryKey[0] === "wakeups");
    expect(options?.enabled).toBe(true);
    expect(options?.staleTime).toBe(10_000);
    expect(observedQueryOptions.findLast((options) => options.queryKey[0] === "tasks")?.enabled).toBe(true);
  });
});
