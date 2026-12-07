import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@multica/core/i18n/react";
import { configStore } from "@multica/core/config";
import { consumeGoogleOAuthState } from "@multica/views/auth";
import enCommon from "@multica/views/locales/en/common.json";
import enAuth from "@multica/views/locales/en/auth.json";
import enSettings from "@multica/views/locales/en/settings.json";
import type { ReactNode } from "react";

const TEST_RESOURCES = {
  en: { common: enCommon, auth: enAuth, settings: enSettings },
};

function createWrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    </I18nProvider>
  );
}

const {
  mockIssueCliToken,
  mockListWorkspaces,
  mockListMyInvitations,
  mockPush,
  mockReplace,
  searchParamsState,
  authStateRef,
} = vi.hoisted(() => ({
  mockIssueCliToken: vi.fn(),
  mockListWorkspaces: vi.fn(),
  mockListMyInvitations: vi.fn(),
  mockPush: vi.fn(),
  mockReplace: vi.fn(),
  searchParamsState: { params: new URLSearchParams() },
  authStateRef: {
    state: {
      sendCode: vi.fn(),
      verifyCode: vi.fn(),
      user: null as null | { id: string; email: string; onboarded_at?: string | null },
      isLoading: false,
    },
  },
}));

// Mock next/navigation — router spies are hoisted so tests can assert
// which navigation (if any) the page issued.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => "/login",
  useSearchParams: () => searchParamsState.params,
}));

// Mock auth store — shared LoginPage uses getState().sendCode/verifyCode,
// web wrapper uses useAuthStore((s) => s.user/isLoading). Keep the real
// sanitizeNextUrl so the redirect-sanitization rules are exercised rather
// than silently drifting behind a mock reimplementation.
vi.mock("@multica/core/auth", async () => {
  const actual =
    await vi.importActual<typeof import("@multica/core/auth")>(
      "@multica/core/auth",
    );
  const useAuthStore = Object.assign(
    (selector: (s: typeof authStateRef.state) => unknown) =>
      selector(authStateRef.state),
    { getState: () => authStateRef.state },
  );
  return { ...actual, useAuthStore };
});

// Mock auth-cookie
vi.mock("@/features/auth/auth-cookie", () => ({
  setLoggedInCookie: vi.fn(),
}));

// Mock api
vi.mock("@multica/core/api", () => ({
  api: {
    listWorkspaces: mockListWorkspaces,
    listMyInvitations: mockListMyInvitations,
    verifyCode: vi.fn(),
    setToken: vi.fn(),
    getMe: vi.fn(),
    issueCliToken: mockIssueCliToken,
  },
}));

import LoginPage from "./page";

describe("LoginPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    searchParamsState.params = new URLSearchParams();
    authStateRef.state.user = null;
    authStateRef.state.isLoading = false;
    configStore.getState().setAuthConfig({ allowSignup: true, googleClientId: "" });
    mockListWorkspaces.mockResolvedValue([]);
    mockListMyInvitations.mockResolvedValue([]);
  });

  describe("engineering wiki destination", () => {
    const next = "/acme/projects/p1/engineering?page=rev-1";

    it("returns to the exact wiki page after email-code login", async () => {
      searchParamsState.params = new URLSearchParams({ next });
      authStateRef.state.sendCode.mockResolvedValueOnce(undefined);
      authStateRef.state.verifyCode.mockResolvedValueOnce(undefined);
      const user = userEvent.setup();
      render(<LoginPage />, { wrapper: createWrapper() });

      await user.type(screen.getByLabelText(/email/i), "test@example.com");
      await user.click(screen.getByRole("button", { name: /continue/i }));
      await screen.findByText(/check your email/i);
      await user.type(screen.getByRole("textbox", { hidden: true }), "123456");

      await waitFor(() => {
        expect(mockPush).toHaveBeenCalledWith(next);
      });
      expect(authStateRef.state.verifyCode).toHaveBeenCalledWith(
        "test@example.com",
        "123456",
      );
    });

    it("carries the exact wiki page through Google OAuth state", async () => {
      searchParamsState.params = new URLSearchParams({ next });
      configStore.getState().setAuthConfig({
        allowSignup: true,
        googleClientId: "google-client-id",
      });
      const hrefSetter = vi.fn();
      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        value: {
          ...originalLocation,
          set href(value: string) {
            hrefSetter(value);
          },
        },
      });

      try {
        const user = userEvent.setup();
        render(<LoginPage />, { wrapper: createWrapper() });
        await user.click(
          screen.getByRole("button", { name: /continue with google/i }),
        );

        expect(hrefSetter).toHaveBeenCalledOnce();
        const destination = new URL(hrefSetter.mock.calls[0]![0] as string);
        const stateParam = destination.searchParams.get("state");
        expect(stateParam).toMatch(/^[0-9a-f]{48}$/);
        expect(consumeGoogleOAuthState(stateParam)).toMatchObject({ next });
      } finally {
        Object.defineProperty(window, "location", {
          configurable: true,
          value: originalLocation,
        });
      }
    });
  });
});
