import { useEffect, useMemo, type ReactNode } from "react";
import { useAuthStore } from "@multica/core/auth";
import {
  NavigationProvider,
  type NavigationAdapter,
} from "@multica/views/navigation";
import { SHANHAI_CHAT_PATH } from "./channel";

function blockWorkbenchNavigation(event: Event): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

export function ShanhaiNavigation({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.documentElement.classList.add("shanhai-active");
    const blockSearchShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("multica:navigate", blockWorkbenchNavigation, true);
    window.addEventListener("keydown", blockSearchShortcut, true);
    return () => {
      document.documentElement.classList.remove("shanhai-active");
      window.removeEventListener(
        "multica:navigate",
        blockWorkbenchNavigation,
        true,
      );
      window.removeEventListener("keydown", blockSearchShortcut, true);
    };
  }, []);

  useEffect(
    () =>
      window.desktopAPI.onCloseActiveTab(() => {
        window.desktopAPI.closeWindow();
      }),
    [],
  );

  const adapter = useMemo<NavigationAdapter>(() => {
    const stayInChat = (path: string) => {
      if (path === "/login") useAuthStore.getState().logout();
    };
    return {
      push: stayInChat,
      replace: stayInChat,
      back: () => undefined,
      pathname: SHANHAI_CHAT_PATH,
      searchParams: new URLSearchParams(),
      hash: "",
      getShareableUrl: (path) => {
        const runtime = window.desktopAPI.runtimeConfig;
        return `${runtime.ok ? runtime.config.appUrl : "https://multica.outlune.com"}${path}`;
      },
    };
  }, []);

  return <NavigationProvider value={adapter}>{children}</NavigationProvider>;
}
