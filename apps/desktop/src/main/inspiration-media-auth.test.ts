import { describe, expect, it, vi } from "vitest";
import type { IpcMain, Session } from "electron";
import { installInspirationMediaAuth } from "./inspiration-media-auth";
import { INSPIRATION_MEDIA_AUTH_CHANNEL } from "../shared/inspiration-media";
import { AUTH_SESSION_STATE_CHANNEL } from "../shared/auth-session";
import { ApiClient } from "../../../../packages/core/api/client";
import { createAuthStore } from "../../../../packages/core/auth/store";
import { createSessionRenewal } from "../../../../packages/core/platform/session-renewal";
import type { StorageAdapter, User } from "../../../../packages/core/types";
import { tearDownOnLogout } from "../renderer/src/platform/session-teardown";

type AuthEvent = {
  sender: { id: number; once: (event: string, listener: () => void) => void };
};
type HeaderDetails = {
  method: string;
  url: string;
  webContentsId?: number;
  requestHeaders: Record<string, string>;
};
type HeaderCallback = (result: { requestHeaders: Record<string, string> }) => void;
interface MediaAuthHarness {
  onToken: (event: AuthEvent, token: unknown) => void;
  onAuthState: (event: AuthEvent, userId: unknown) => void;
  onHeaders: (details: HeaderDetails, callback: HeaderCallback) => void;
  onBeforeSendHeaders: (
    filter: { urls: string[] },
    listener: (details: HeaderDetails, callback: HeaderCallback) => void,
  ) => void;
}

function setup(): MediaAuthHarness {
  let onToken!: (event: AuthEvent, token: unknown) => void;
  let onAuthState!: (event: AuthEvent, userId: unknown) => void;
  let onHeaders!: (details: HeaderDetails, callback: HeaderCallback) => void;
  const ipcMain = {
    on: vi.fn((channel: string, listener: typeof onToken) => {
      if (channel === INSPIRATION_MEDIA_AUTH_CHANNEL) onToken = listener;
      else if (channel === AUTH_SESSION_STATE_CHANNEL) onAuthState = listener;
      else throw new Error(`Unexpected channel: ${channel}`);
    }),
  };
  const onBeforeSendHeaders = vi.fn((
    _filter: { urls: string[] },
    listener: typeof onHeaders,
  ) => {
    onHeaders = listener;
  });
  const mediaSession = { webRequest: { onBeforeSendHeaders } };
  installInspirationMediaAuth(
    ipcMain as unknown as IpcMain,
    mediaSession as unknown as Session,
    "https://api.example.test",
  );
  return {
    onToken: (...args: Parameters<typeof onToken>) => onToken(...args),
    onAuthState: (...args: Parameters<typeof onAuthState>) => onAuthState(...args),
    onHeaders: (...args: Parameters<typeof onHeaders>) => onHeaders(...args),
    onBeforeSendHeaders,
  };
}

const MEDIA_URL = "https://api.example.test/api/inspiration/items/bili/1/media/cover";

function authorization(bridge: MediaAuthHarness, webContentsId = 7) {
  const callback = vi.fn();
  bridge.onHeaders({
    method: "GET",
    url: MEDIA_URL,
    webContentsId,
    requestHeaders: {},
  }, callback);
  return callback.mock.calls[0][0].requestHeaders.Authorization as string | undefined;
}

function realAuth(bridge: MediaAuthHarness, initialToken: string) {
  const sender = { id: 7, once: vi.fn() };
  const values = new Map<string, string>([["multica_token", initialToken]]);
  const storage: StorageAdapter = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const api = new ApiClient("https://api.example.test", {
    onTokenChange: (token) => bridge.onToken({ sender }, token),
  });
  // CoreProvider hydrates through setToken on startup, including a null clear.
  api.setToken(storage.getItem("multica_token"));
  return { api, storage };
}

describe("inspiration native media authentication", () => {
  it("keeps Range streaming intact and scopes bearer auth to the requesting renderer and API URL", () => {
    const bridge = setup();
    const sender = { id: 7, once: vi.fn() };
    bridge.onToken({ sender }, "secret-token");

    const callback = vi.fn();
    bridge.onHeaders({
      method: "GET",
      url: "https://api.example.test/api/inspiration/items/bili/video%2F1/media/video?workspace_id=ws-1&fallback=1",
      webContentsId: 7,
      requestHeaders: { Range: "bytes=12-", Accept: "video/*" },
    }, callback);

    expect(callback).toHaveBeenCalledWith({
      requestHeaders: {
        Range: "bytes=12-",
        Accept: "video/*",
        Authorization: "Bearer secret-token",
      },
    });
    expect(bridge.onBeforeSendHeaders).toHaveBeenCalledWith(
      { urls: ["wss://*/*", "ws://*/*", "https://api.example.test/api/inspiration/items/*"] },
      expect.any(Function),
    );

    callback.mockClear();
    bridge.onHeaders({
      method: "GET",
      url: "https://other.example.test/api/inspiration/items/bili/video/media/video",
      webContentsId: 7,
      requestHeaders: { Range: "bytes=20-" },
    }, callback);
    expect(callback).toHaveBeenCalledWith({ requestHeaders: { Range: "bytes=20-" } });
  });

  it("removes both WebSocket Origins but preserves HTTPS media Origin", () => {
    const bridge = setup();

    for (const protocol of ["ws", "wss"]) {
      const callback = vi.fn();
      bridge.onHeaders({
        method: "GET",
        url: `${protocol}://api.example.test/ws`,
        webContentsId: 7,
        requestHeaders: { Origin: "file://", Range: "bytes=12-" },
      }, callback);
      expect(callback).toHaveBeenCalledWith({ requestHeaders: { Range: "bytes=12-" } });
    }

    const callback = vi.fn();
    bridge.onHeaders({
      method: "GET",
      url: MEDIA_URL,
      webContentsId: 7,
      requestHeaders: { Origin: "file://" },
    }, callback);
    expect(callback).toHaveBeenCalledWith({ requestHeaders: { Origin: "file://" } });
  });

  it("invalidates only the renderer reporting an auth-session clear", () => {
    const bridge = setup();
    bridge.onToken({ sender: { id: 7, once: vi.fn() } }, "token-a");
    bridge.onToken({ sender: { id: 8, once: vi.fn() } }, "token-b");

    bridge.onAuthState({ sender: { id: 7, once: vi.fn() } }, null);

    expect(authorization(bridge, 7)).toBeUndefined();
    expect(authorization(bridge, 8)).toBe("Bearer token-b");
  });

  it("clears a real auth store token on logout without generating a media URL", () => {
    const bridge = setup();
    const { api, storage } = realAuth(bridge, "fixture-A");
    const report = vi.fn();
    const store = createAuthStore({
      api,
      storage,
      onLogout: () => void tearDownOnLogout({
        reportAuthSession: report,
        resetTabs: vi.fn(),
        closeOverlay: vi.fn(),
        clearDaemonToken: vi.fn(),
        stopDaemon: vi.fn(),
      }),
    });
    expect(authorization(bridge)).toBe("Bearer fixture-A");

    store.getState().logout();

    expect(api.getToken()).toBeNull();
    expect(report).toHaveBeenCalledWith(null);
    expect(authorization(bridge)).toBeUndefined();
  });

  it("clears a real auth store token when its session expires", () => {
    const bridge = setup();
    const { api, storage } = realAuth(bridge, "fixture-A");
    const store = createAuthStore({ api, storage });
    expect(authorization(bridge)).toBe("Bearer fixture-A");

    store.getState().sessionExpired();

    expect(authorization(bridge)).toBeUndefined();
  });

  it("replaces the token during a real auth store account switch", async () => {
    const bridge = setup();
    const { api, storage } = realAuth(bridge, "fixture-A");
    vi.spyOn(api, "getMe").mockResolvedValue({
      id: "user-b",
      name: "Bob",
      email: "bob@example.test",
      avatar_url: null,
    } as User);
    const store = createAuthStore({ api, storage });

    bridge.onAuthState({ sender: { id: 7, once: vi.fn() } }, null);
    expect(authorization(bridge)).toBeUndefined();
    await store.getState().loginWithToken("fixture-B");

    expect(authorization(bridge)).toBe("Bearer fixture-B");
  });

  it("publishes a renewed token to native media headers", async () => {
    const bridge = setup();
    const oldToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2MSJ9.c2lnLXYx";
    const newToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2MiJ9.c2lnLXYy";
    const { api, storage } = realAuth(bridge, oldToken);
    vi.spyOn(api, "refreshSession").mockResolvedValue({
      token: newToken,
      expires_at: "2026-12-22T00:00:00Z",
      renewed: true,
      check_again_in_seconds: 3600,
    });

    await createSessionRenewal({
      api,
      storage,
      isAuthenticated: () => true,
    }).renewNow();

    expect(authorization(bridge)).toBe(`Bearer ${newToken}`);
  });

  it("synchronizes same-account renewal per renderer without adopting tokens while logged out", () => {
    const bridge = setup();
    const values = new Map<string, string>([["multica_token", "token-v1"]]);
    const storage: StorageAdapter = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    };
    const client = (webContentsId: number) => {
      const api = new ApiClient("https://api.example.test", {
        getToken: () => storage.getItem("multica_token"),
        onTokenChange: (token) => bridge.onToken({
          sender: { id: webContentsId, once: vi.fn() },
        }, token),
      });
      api.setToken("token-v1");
      return api;
    };
    const windowA = client(7);
    const windowB = client(8);

    storage.setItem("multica_token", "token-v2");
    windowA.setToken("token-v2");
    windowB.getToken();

    expect(authorization(bridge, 7)).toBe("Bearer token-v2");
    expect(authorization(bridge, 8)).toBe("Bearer token-v2");

    storage.removeItem("multica_token");
    windowA.getToken();
    windowB.getToken();
    expect(authorization(bridge, 7)).toBeUndefined();
    expect(authorization(bridge, 8)).toBeUndefined();

    storage.setItem("multica_token", "token-v3");
    expect(windowB.getToken()).toBe("token-v3");
    expect(authorization(bridge, 8)).toBeUndefined();
  });

  it("does not share a renderer token and clears it on logout", () => {
    const bridge = setup();
    bridge.onToken({ sender: { id: 7, once: vi.fn() } }, "secret-token");
    const callback = vi.fn();
    const details = {
      method: "GET",
      url: "https://api.example.test/api/inspiration/items/bili/video/media/audio",
      requestHeaders: { Range: "bytes=0-1023" },
    };

    bridge.onHeaders({ ...details, webContentsId: 8 }, callback);
    expect(callback).toHaveBeenCalledWith({ requestHeaders: details.requestHeaders });

    callback.mockClear();
    bridge.onToken({ sender: { id: 7, once: vi.fn() } }, null);
    bridge.onHeaders({ ...details, webContentsId: 7 }, callback);
    expect(callback).toHaveBeenCalledWith({ requestHeaders: details.requestHeaders });
  });
});
