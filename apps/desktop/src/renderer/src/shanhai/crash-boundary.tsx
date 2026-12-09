/* eslint-disable no-restricted-syntax -- Approved Shanhai custom comp intentionally uses fixed zh-CN copy. */
import type { ReactNode } from "react";
import { ErrorBoundary } from "@multica/ui/components/common/error-boundary";
import { captureException } from "@multica/core/analytics";
import mark from "./shanhai-mark-light.png";

export function ShanhaiCrashBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      onError={(error) => {
        captureException(error, { source: "shanhai-renderer-boundary" });
      }}
      fallback={({ error }) => (
        <main className="shanhai-crash" role="alert">
          <img src={mark} alt="山海标志" />
          <small>SYSTEM // RECOVERY</small>
          <h1>山海界面需要重新连接</h1>
          <p>当前界面遇到异常，重新载入即可恢复安全连接。</p>
          <pre>{error.message || "UNKNOWN RENDER ERROR"}</pre>
          <button className="shanhai-cut" onClick={() => window.location.reload()}>
            重新载入
          </button>
        </main>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}
