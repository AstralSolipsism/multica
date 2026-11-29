import { act, fireEvent, screen, within, type RenderResult } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { expect, vi, type Mock } from "vitest";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { notificationPreferenceKeys } from "@multica/core/notification-preferences/queries";
import type { SupportedLocale } from "@multica/core/i18n";
import type { NotificationPreferenceResponse, Workspace } from "@multica/core/types";
import { workspaceKeys } from "@multica/core/workspace/queries";
import {
  youShouldKnowKeys,
  type IssueTip,
  type IssueTipList,
  type IssueTipUserState,
  type SetTipStateRequest,
} from "@multica/core/you-should-know";
import type { TipAnchorDescriptor } from "@multica/core/you-should-know/anchors";
import { AgentAvatarStack } from "../../agents/components/agent-avatar-stack";
import { NavigationProvider, type NavigationAdapter } from "../../navigation";
import { renderWithI18n } from "../../test/i18n";
import { YouShouldKnowProvider } from "../you-should-know-provider";
import { TIP_SYNC_SETTLE_MS } from "../bubble/tip-bubble-host";

// Shared harness for the You-should-know provider/anchor suites (OL-194,
// OL-196). Each suite still mocks `@multica/core/api` (the tips request),
// `@multica/core/auth`, actor names and anything else it renders — vi.mock is
// per file.

export const WS_ID = "ws-1";
export const WS_SLUG = "acme";

export function makeTip(overrides: Partial<IssueTip> = {}): IssueTip {
  return {
    id: "tip-1",
    workspace_id: WS_ID,
    issue_id: "issue-1",
    issue_identifier: "OL-1",
    task_id: "task-1",
    agent_id: "agent-1",
    anchor_comment_id: null,
    tag: "you_should_know",
    line: "The agent put the feature behind a flag",
    title: null,
    explanation: null,
    status: "valid",
    overturned_by_task_id: null,
    overturned_by_comment_id: null,
    overturned_reason: null,
    user_state: null,
    created_at: "2026-10-11T08:00:00Z",
    updated_at: "2026-10-11T08:00:00Z",
    ...overrides,
  };
}

/**
 * A QueryClient seeded with the two switches the provider reads: the
 * workspace setting (in the workspace list) and the personal preference.
 * Tips are NOT seeded — they come from the mocked API, so a suite can assert
 * whether the request was made at all.
 */
export function createYskQueryClient({
  workspaceEnabled = true,
  personal = "all",
}: {
  workspaceEnabled?: boolean;
  personal?: "all" | "muted";
} = {}): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  const workspace: Workspace = {
    id: WS_ID,
    name: "Acme",
    slug: WS_SLUG,
    description: null,
    context: null,
    settings: workspaceEnabled ? { you_should_know_enabled: true } : {},
    repos: [],
    issue_prefix: "OL",
    avatar_url: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
  client.setQueryData(workspaceKeys.list(), [workspace]);
  client.setQueryData<NotificationPreferenceResponse>(
    notificationPreferenceKeys.all(WS_ID),
    { workspace_id: WS_ID, preferences: { you_should_know: personal } },
  );
  return client;
}

export function createNavigation(
  overrides: Partial<NavigationAdapter> = {},
): NavigationAdapter {
  return {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    pathname: `/${WS_SLUG}/issues`,
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path) => `https://app.example${path}`,
    ...overrides,
  };
}

export interface YskRenderResult extends Omit<RenderResult, "rerender"> {
  queryClient: QueryClient;
  navigation: NavigationAdapter;
  /** Re-renders inside the same providers. */
  rerender: (next: ReactElement) => void;
}

export function renderWithYsk(
  ui: ReactElement,
  {
    queryClient = createYskQueryClient(),
    navigation = createNavigation(),
    openSideChat,
    locale,
  }: {
    queryClient?: QueryClient;
    navigation?: NavigationAdapter;
    /** The provider's side-chat opener (a desktop issue window passes one). */
    openSideChat?: (sessionId: string) => void;
    locale?: SupportedLocale;
  } = {},
): YskRenderResult {
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={queryClient}>
      <WorkspaceSlugProvider slug={WS_SLUG}>
        <NavigationProvider value={navigation}>
          <YouShouldKnowProvider openSideChat={openSideChat}>{node}</YouShouldKnowProvider>
        </NavigationProvider>
      </WorkspaceSlugProvider>
    </QueryClientProvider>
  );
  const view = renderWithI18n(wrap(ui), { locale });
  return {
    ...view,
    queryClient,
    navigation,
    rerender: (next: ReactElement) => view.rerender(wrap(next)),
  };
}

/** Flushes effects, query results and floating-ui positioning, without moving the clock. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

/**
 * Flushes effects and the tips query, lets the provider's re-scheduling
 * settle window pass (TIP_SYNC_SETTLE_MS on the fake clock), then flushes
 * floating-ui's async positioning.
 */
export async function settle(): Promise<void> {
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(TIP_SYNC_SETTLE_MS);
  });
  await flush();
}

/** Moves the fake clock forward (dwell timers, animation frames). */
export async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/**
 * jsdom has no layout. Elements inside a `[data-test-rect="left,top,width,height"]`
 * box report that box; everything else is zero-sized. Also gives the viewport
 * a size, which floating-ui's `hide()` measures against.
 */
export function mockLayout(): void {
  Object.defineProperty(document.documentElement, "clientWidth", {
    configurable: true,
    value: 1280,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: 800,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const box = this.closest<HTMLElement>("[data-test-rect]");
      if (!box?.dataset.testRect) return new DOMRect(0, 0, 0, 0);
      const [left = 0, top = 0, width = 0, height = 0] = box.dataset.testRect
        .split(",")
        .map(Number);
      return new DOMRect(left, top, width, height);
    },
  );
}

/** The page's bubble root, or null. */
export function getBubble(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-ysk-bubble]");
}

// --- Fake server ------------------------------------------------------------

/**
 * Answers the tips list with the states it was sent, like the real server:
 * after a successful setTipState, the refetch that follows no longer offers
 * the tip. Install after resetting the mocks.
 */
export function installFakeTipServer(api: { listActiveTips: Mock; setTipState: Mock }) {
  let tips: IssueTip[] = [];
  const states = new Map<string, IssueTipUserState>();
  api.listActiveTips.mockImplementation(async () => ({
    tips: tips.map((tip) => ({ ...tip, user_state: states.get(tip.id) ?? tip.user_state })),
  }));
  api.setTipState.mockImplementation(async (tipId: string, request: SetTipStateRequest) => {
    states.set(tipId, { state: request.state, feedback: request.feedback });
  });
  const serveTips = (...served: IssueTip[]) => {
    tips = served;
    states.clear();
  };
  return {
    serveTips,
    /** A new tip on the server, keeping the states already sent. */
    addTip: (tip: IssueTip) => {
      tips = [...tips, tip];
    },
    /** Two tips on issue-1, "First line" shown first. */
    servePair: () =>
      serveTips(
        makeTip({ id: "first", line: "First line", created_at: "2026-10-11T08:00:00Z" }),
        makeTip({ id: "second", line: "Second line", created_at: "2026-10-11T09:00:00Z" }),
      ),
  };
}

/** The viewer's cached state of a tip in the active list. */
export function cachedState(
  queryClient: QueryClient,
  tipId: string,
): IssueTipUserState | null | undefined {
  return queryClient
    .getQueryData<IssueTipList>(youShouldKnowKeys.active(WS_ID))
    ?.tips.find((tip) => tip.id === tipId)?.user_state;
}

// --- Page fixtures ----------------------------------------------------------

/** A real AgentAvatarStack anchor inside a `[data-test-rect]` box (see mockLayout). */
export function Anchor({
  testId,
  rect,
  descriptor,
}: {
  testId: string;
  rect: string;
  descriptor: TipAnchorDescriptor;
}) {
  return (
    <div data-testid={testId} data-test-rect={rect}>
      <AgentAvatarStack agentIds={["agent-1"]} tipAnchor={descriptor} />
    </div>
  );
}

export function RowAnchor({ issueId, top = 300 }: { issueId: string; top?: number }) {
  return (
    <Anchor
      testId={`row-${issueId}`}
      rect={`100,${top},40,16`}
      descriptor={{ level: "row", issueId }}
    />
  );
}

export function HeaderAnchor({ issueId }: { issueId: string }) {
  return (
    <Anchor
      testId="header"
      rect="1000,40,60,20"
      descriptor={{ level: "detail_header", issueId }}
    />
  );
}

/**
 * IntersectionObserver stand-in whose entries the test emits: anchors stay
 * invisible until reported. Undo with vi.unstubAllGlobals().
 */
export function controllableIntersectionObserver() {
  const live = new Set<{ callback: IntersectionObserverCallback; targets: Set<Element> }>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly entry: { callback: IntersectionObserverCallback; targets: Set<Element> };
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, targets: new Set() };
        live.add(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        live.delete(this.entry);
      }
    },
  );
  const emit = (visible: boolean, matches: (target: Element) => boolean) => {
    act(() => {
      for (const { callback, targets } of live) {
        const hits = [...targets].filter(matches);
        if (hits.length === 0) continue;
        callback(
          hits.map(
            (target) => ({ isIntersecting: visible, target }) as IntersectionObserverEntry,
          ),
          {} as IntersectionObserver,
        );
      }
    });
  };
  return {
    showAll: () => emit(true, () => true),
    /** Report the anchor inside `[data-testid=testId]` as on or off screen. */
    set: (testId: string, visible: boolean) =>
      emit(visible, (target) => target.closest(`[data-testid="${testId}"]`) !== null),
  };
}

/** Makes `prefers-reduced-motion` match; restore window.matchMedia afterwards. */
export function preferReducedMotion() {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

// --- Layer queries ----------------------------------------------------------

export function bubbleText(): string {
  return getBubble()?.textContent ?? "";
}

/** The bubble line: the button that opens and closes the card. */
export function bubbleToggle(): HTMLButtonElement {
  const toggle = getBubble()?.querySelector<HTMLButtonElement>("button[aria-expanded]");
  if (!toggle) throw new Error("no bubble on the page");
  return toggle;
}

export function openCard() {
  fireEvent.click(bubbleToggle());
  expect(bubbleToggle()).toHaveAttribute("aria-expanded", "true");
}

export function cardButton(name: string): HTMLElement {
  return within(getBubble()!).getByRole("button", { name });
}

export function cardButtonNames(): string[] {
  const card = within(getBubble()!).queryByRole("group");
  return card ? within(card).getAllByRole("button").map((button) => button.textContent ?? "") : [];
}

/** The page's feedback row, or null. */
export function feedbackRow(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-ysk-feedback]");
}

export function feedbackButton(name: string): HTMLElement {
  return within(feedbackRow()!).getByRole("button", { name });
}

export function dotIn(testId: string): HTMLElement | null {
  return within(screen.getByTestId(testId)).queryByTestId("tip-anchor-dot");
}
