import { useEffect, useMemo } from "react";
import { CoreProvider } from "@multica/core/platform";
import { useAuthStore } from "@multica/core/auth";
import { ThemeProvider } from "@multica/ui/components/common/theme-provider";
import { Toaster } from "@multica/ui/components/ui/sonner";
import { MotionProvider } from "@multica/views/common/motion-provider";
import { RESOURCES } from "@multica/views/locales";
import { DesktopAuthSessionBridge } from "../platform/auth-session-bridge";
import { ShanhaiNavigation } from "./navigation";
import { ShanhaiGuard, ShanhaiLoading, ShanhaiLogin } from "./shell";
import { ShanhaiWorkspaceGate } from "./workspace-gate";
import "./shanhai.css";

function ShanhaiAppContent() {
  const user = useAuthStore((state) => state.user);
  const isLoading = useAuthStore((state) => state.isLoading);
  const status = useAuthStore((state) => state.status);
  const retryAuthentication = useAuthStore(
    (state) => state.retryAuthentication,
  );

  if (status === "recovering") {
    return (
      <ShanhaiGuard
        kind="channel"
        title="山海安全连接需要重新验证"
        description="登录状态未能恢复，请重试验证或退出后重新登录。"
        onRetry={() => void retryAuthentication()}
      />
    );
  }
  if (isLoading) return <ShanhaiLoading />;
  return user ? <ShanhaiWorkspaceGate user={user} /> : <ShanhaiLogin />;
}

export default function ShanhaiApp() {
  const { version, os } = window.desktopAPI.appInfo;
  const runtime = window.desktopAPI.runtimeConfig;
  const identity = useMemo(
    () => ({ platform: "desktop", version, os }),
    [version, os],
  );
  const resources = useMemo(() => ({ "zh-Hans": RESOURCES["zh-Hans"] }), []);

  useEffect(() => {
    document.documentElement.lang = "zh-CN";
    document.title = "山海";
  }, []);

  return (
    <MotionProvider>
      <ThemeProvider forcedTheme="light" enableSystem={false}>
        <div className="shanhai-root">
          {runtime.ok ? (
            <CoreProvider
              apiBaseUrl={runtime.config.apiUrl}
              wsUrl={runtime.config.wsUrl}
              identity={identity}
              locale="zh-Hans"
              resources={resources}
              syncUserLocale={false}
            >
              <DesktopAuthSessionBridge />
              <ShanhaiNavigation>
                <ShanhaiAppContent />
              </ShanhaiNavigation>
            </CoreProvider>
          ) : (
            <ShanhaiGuard
              kind="channel"
              title="山海运行配置未就绪"
              description={runtime.error.message}
              onRetry={() => window.location.reload()}
            />
          )}
          <Toaster />
        </div>
      </ThemeProvider>
    </MotionProvider>
  );
}
