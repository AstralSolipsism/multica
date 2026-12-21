import type { IpcMain, Session } from "electron";
import { INSPIRATION_MEDIA_AUTH_CHANNEL } from "../shared/inspiration-media";
import { AUTH_SESSION_STATE_CHANNEL } from "../shared/auth-session";

const MEDIA_PATH_PREFIX = "/api/inspiration/items/";

/** Adds the sender's bearer only to its own inspiration media requests. */
export function installInspirationMediaAuth(
  ipcMain: Pick<IpcMain, "on">,
  mediaSession: Pick<Session, "webRequest">,
  apiBaseUrl: string,
): void {
  const tokens = new Map<number, string>();
  const watchedSenders = new Set<number>();
  const apiOrigin = new URL(apiBaseUrl).origin;

  ipcMain.on(AUTH_SESSION_STATE_CHANNEL, (event, userId: unknown) => {
    if (userId === null) tokens.delete(event.sender.id);
  });

  ipcMain.on(INSPIRATION_MEDIA_AUTH_CHANNEL, (event, token: unknown) => {
    if (token !== null && typeof token !== "string") return;
    const senderId = event.sender.id;
    if (!watchedSenders.has(senderId)) {
      watchedSenders.add(senderId);
      event.sender.once("destroyed", () => {
        tokens.delete(senderId);
        watchedSenders.delete(senderId);
      });
    }
    if (token) tokens.set(senderId, token);
    else tokens.delete(senderId);
  });

  mediaSession.webRequest.onBeforeSendHeaders(
    { urls: ["wss://*/*", "ws://*/*", `${apiOrigin}${MEDIA_PATH_PREFIX}*`] },
    (details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      const url = new URL(details.url);
      // The server origin allowlist rejects the file:// renderer's WebSocket Origin.
      if (url.protocol === "ws:" || url.protocol === "wss:") {
        delete requestHeaders.Origin;
      }
      const token = details.webContentsId === undefined
        ? undefined
        : tokens.get(details.webContentsId);
      if (
        details.method === "GET" &&
        token &&
        url.origin === apiOrigin &&
        url.pathname.startsWith(MEDIA_PATH_PREFIX) &&
        url.pathname.includes("/media/")
      ) {
        requestHeaders.Authorization = `Bearer ${token}`;
      }
      callback({ requestHeaders });
    },
  );
}
