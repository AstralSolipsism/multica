import { describe, expect, it, vi } from "vitest";
import type { IpcMain, Session } from "electron";
import { installInspirationMediaAuth } from "./inspiration-media-auth";
import { INSPIRATION_MEDIA_AUTH_CHANNEL } from "../shared/inspiration-media";

function setup() {
  let onToken!: (event: { sender: { id: number; once: (event: string, listener: () => void) => void } }, token: unknown) => void;
  let onHeaders!: (
    details: {
      method: string;
      url: string;
      webContentsId?: number;
      requestHeaders: Record<string, string>;
    },
    callback: (result: { requestHeaders: Record<string, string> }) => void,
  ) => void;
  const ipcMain = {
    on: vi.fn((channel: string, listener: typeof onToken) => {
      expect(channel).toBe(INSPIRATION_MEDIA_AUTH_CHANNEL);
      onToken = listener;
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
  return { onToken: (...args: Parameters<typeof onToken>) => onToken(...args), onHeaders: (...args: Parameters<typeof onHeaders>) => onHeaders(...args), onBeforeSendHeaders };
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

  it("retains the existing WebSocket Origin cleanup in the shared header hook", () => {
    const bridge = setup();
    const callback = vi.fn();

    bridge.onHeaders({
      method: "GET",
      url: "wss://api.example.test/ws",
      webContentsId: 7,
      requestHeaders: { Origin: "file://", Range: "bytes=12-" },
    }, callback);

    expect(callback).toHaveBeenCalledWith({ requestHeaders: { Range: "bytes=12-" } });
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
