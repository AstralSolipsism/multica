/* eslint-disable no-restricted-syntax -- Approved Shanhai custom comp intentionally uses fixed zh-CN copy. */
import { useState, type ReactNode } from "react";
import { LoginPage } from "@multica/views/auth";
import { useAuthStore } from "@multica/core/auth";
import darkMark from "./shanhai-mark-dark.png";
import lightMark from "./shanhai-mark-light.png";

export function ShanhaiCorners() {
  return (
    <>
      <i className="shanhai-corner shanhai-corner-tl" />
      <i className="shanhai-corner shanhai-corner-tr" />
      <i className="shanhai-corner shanhai-corner-bl" />
      <i className="shanhai-corner shanhai-corner-br" />
    </>
  );
}

export function ShanhaiBrandNotch() {
  return (
    <div className="shanhai-notch">
      <div className="shanhai-notch-in">
        <img src={darkMark} alt="山海标志" />
        <span>山 海</span>
      </div>
    </div>
  );
}

function WindowControlClearance() {
  return (
    <div className="shanhai-window-clearance" aria-hidden="true">
      <span>—</span>
      <span>□</span>
      <span>×</span>
    </div>
  );
}

export function ShanhaiTopBar({
  email,
  online = true,
  onNewChat,
}: {
  email?: string;
  online?: boolean;
  onNewChat?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const logout = useAuthStore((state) => state.logout);
  const initial = email?.trim().charAt(0).toUpperCase() || "S";

  return (
    <header className="shanhai-bar">
      <ShanhaiBrandNotch />
      <div className="shanhai-flank">
        <span className="shanhai-stripes" />
        <div className="shanhai-telemetry">
          <span>SYS // SHANHAI</span>
          <span className={online ? "shanhai-link" : "shanhai-link standby"}>
            <i />◆ LINK // {online ? "ONLINE" : "STANDBY"}
          </span>
        </div>
      </div>
      <div className="shanhai-spacer" />
      {onNewChat && (
        <button className="shanhai-new-chat shanhai-cut" onClick={onNewChat}>
          <span aria-hidden="true">＋</span>新建会话
        </button>
      )}
      {email && (
        <div className="shanhai-account">
          <button
            className="shanhai-avatar"
            aria-label="账号菜单"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {initial}
          </button>
          {menuOpen && (
            <div className="shanhai-account-menu" role="menu">
              <div>
                <small>ACCOUNT</small>
                <span>{email}</span>
              </div>
              <button
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  logout();
                }}
              >
                退出登录
              </button>
            </div>
          )}
        </div>
      )}
      <WindowControlClearance />
    </header>
  );
}

export function ShanhaiLoading({ label = "LINK // 正在连接山海中枢" }) {
  return (
    <main className="shanhai-loading" role="status">
      <ShanhaiCorners />
      <img src={darkMark} alt="山海" />
      <div className="shanhai-loading-segments" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => (
          <i key={index} />
        ))}
      </div>
      <p>{label}</p>
    </main>
  );
}

export function ShanhaiLogin() {
  return (
    <main className="shanhai-login">
      <section className="shanhai-login-brand" aria-label="山海">
        <ShanhaiCorners />
        <img src={darkMark} alt="山海标志" />
        <h1>山 海</h1>
        <p>以人工智能融合机理 · 知识 · 数据</p>
        <span className="shanhai-stripes" />
        <code>SYS // SHANHAI · SECURE ACCESS</code>
      </section>
      <section className="shanhai-login-form shanhai-canvas">
        <div className="shanhai-login-drag" />
        <WindowControlClearance />
        <div className="shanhai-login-center">
          <div className="shanhai-auth-card shanhai-panel">
            <span className="shanhai-tab-label">
              身份验证<small>AUTH</small>
            </span>
            <LoginPage
              logo={null}
              signInTitle="登录 山海"
              onSuccess={() => undefined}
            />
          </div>
        </div>
      </section>
    </main>
  );
}

export function ShanhaiGuard({
  kind,
  email,
  title,
  description,
  onRetry,
}: {
  kind: "access" | "channel";
  email?: string;
  title?: string;
  description?: string;
  onRetry?: () => void;
}) {
  const logout = useAuthStore((state) => state.logout);
  const noAccess = kind === "access";
  return (
    <main className="shanhai-guard-view">
      <ShanhaiTopBar online={false} />
      <section className="shanhai-canvas shanhai-guard-body">
        <ShanhaiCorners />
        <div className="shanhai-panel shanhai-guard-card">
          <span className="shanhai-tab-label warning">
            {noAccess ? "NO ACCESS" : "CHANNEL OFFLINE"}
          </span>
          <img src={lightMark} alt="山海标志" />
          <div className="shanhai-guard-status">
            {noAccess ? "ACCESS // DENIED" : "LINK // STANDBY"}
          </div>
          <h1>
            {title ??
              (noAccess ? "当前席位尚未分配山海访问权限" : "山海中枢通道未就绪")}
          </h1>
          <p>
            {description ??
              (noAccess
                ? "请联系席位管理员开通访问权限，或切换至已授权账号。"
                : "当前席位未获授权或对话通道尚未配置，请稍后重试。")}
          </p>
          {email && <div className="shanhai-guard-account">{email}</div>}
          <div className="shanhai-guard-actions">
            {onRetry ? (
              <button className="primary shanhai-cut" onClick={onRetry}>
                重新连接
              </button>
            ) : (
              <button className="primary shanhai-cut" onClick={logout}>
                切换账号
              </button>
            )}
            <button className="secondary shanhai-cut" onClick={logout}>
              退出登录
            </button>
          </div>
          <small>SECURE CHANNEL // SHANHAI</small>
        </div>
      </section>
    </main>
  );
}

export function ShanhaiStandby() {
  return (
    <div className="shanhai-empty">
      <div className="shanhai-reactor">
        <svg viewBox="0 0 400 313" aria-hidden="true">
          <ellipse className="ring" cx="200" cy="156.5" rx="196" ry="150" />
          <g className="spin">
            <ellipse className="ticks" cx="200" cy="156.5" rx="186" ry="140" />
          </g>
          <path className="cross" d="M200 -14V12M200 301V327M-30 156.5H4M396 156.5H430" />
          <path className="brackets" d="M18 40V8H50M382 40V8H350M18 273V305H50M382 273V305H350" />
        </svg>
        <img src={lightMark} alt="山海标志" />
      </div>
      <h1>山 海</h1>
      <p>
        <span className="shanhai-stripes" />
        以人工智能融合机理 · 知识 · 数据
        <span className="shanhai-stripes" />
      </p>
      <div className="shanhai-ready">
        <span>READY</span>
        <strong>STANDBY // 待命</strong>
        <span>SEAT 01</span>
      </div>
    </div>
  );
}

export function ShanhaiCanvas({ children }: { children: ReactNode }) {
  return (
    <div className="shanhai-main shanhai-canvas">
      <i className="shanhai-ruler left" />
      <i className="shanhai-ruler right" />
      <ShanhaiCorners />
      {children}
    </div>
  );
}
