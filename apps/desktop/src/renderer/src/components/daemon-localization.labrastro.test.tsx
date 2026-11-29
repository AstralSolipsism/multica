import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n, I18nProvider } from "@multica/core/i18n/react";
import { CLI_INSTALL_SH_URL } from "@multica/core/deployment";
import { RESOURCES } from "@multica/views/locales";
import type { DaemonStatus } from "../../../shared/daemon-types";
import { DaemonSettingsTab } from "./daemon-settings-tab";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("../platform/daemon-reauth", () => ({
  reauthenticateDaemon: vi.fn(),
}));

// The workspaces-root row's activity join is covered by daemon-activity.test
// and daemon-workspaces-root-row.test; these tests render the whole tab for
// locale fidelity and don't care about run counts.
vi.mock("./daemon-activity", () => ({
  useLocalDaemonActivity: () => ({ runtimeCount: 0, affectedTasks: [] }),
}));

function installDaemonAPI(status: DaemonStatus) {
  Object.defineProperty(window, "daemonAPI", {
    configurable: true,
    value: {
      getPrefs: vi.fn().mockResolvedValue({ autoStart: true, autoStop: false }),
      setPrefs: vi.fn().mockResolvedValue({ autoStart: true, autoStop: false }),
      isCliInstalled: vi.fn().mockResolvedValue(true),
      getStatus: vi.fn().mockResolvedValue(status),
      onStatusChange: vi.fn(() => () => {}),
      getWorkspacesRoot: vi.fn().mockResolvedValue(null),
      setWorkspacesRoot: vi.fn().mockResolvedValue({ success: true }),
      restart: vi.fn().mockResolvedValue({ success: true }),
      startLogStream: vi.fn(),
      stopLogStream: vi.fn(),
      onLogLine: vi.fn(() => () => {}),
    },
  });
}

function renderWithLocale(element: ReactNode, locale: "en" | "zh-Hans" = "zh-Hans") {
  return render(
    <I18nProvider locale={locale} resources={RESOURCES}>
      {element}
    </I18nProvider>,
  );
}

beforeEach(() => {
  Object.defineProperty(window, "desktopAPI", {
    configurable: true,
    value: { appInfo: { os: "linux" }, openExternal: vi.fn().mockResolvedValue(undefined) },
  });
});

// The CLI installation affordance points at the internal release source only,
// in every locale the fork ships.
describe("Desktop daemon localization with real resources", () => {
  it.each([["en", "<version>"], ["zh-Hans", "<版本>"]] as const)("%s: interpolates both internal download URLs in the Windows CLI installation help", async (locale, version) => {
    installDaemonAPI({ state: "stopped" });
    vi.mocked(window.daemonAPI.isCliInstalled).mockResolvedValue(false);
    window.desktopAPI.appInfo.os = "windows";

    renderWithLocale(<DaemonSettingsTab />, locale);

    const help = await screen.findByText(createI18n(locale, RESOURCES).getResource(
      locale, "fork-ui", "settings.desktop.daemon.cli_install_windows_label",
    ));
    expect(help).toHaveAttribute("title", expect.stringContaining(`https://multica.outlune.com/downloads/cli/v${version}/`));
    expect(help).toHaveAttribute("title", expect.stringContaining("https://multica.outlune.com/downloads/latest.json"));
    expect(help.getAttribute("title")).not.toContain("{{");
  });

  it.each(["linux", "macos"] as const)("opens the internal shell installer on %s when the CLI is missing", async (os) => {
    installDaemonAPI({ state: "stopped" });
    vi.mocked(window.daemonAPI.isCliInstalled).mockResolvedValue(false);
    window.desktopAPI.appInfo.os = os;

    renderWithLocale(<DaemonSettingsTab />);

    fireEvent.click(await screen.findByRole("button", {
      name: createI18n("zh-Hans", RESOURCES).getResource("zh-Hans", "settings", "desktop.daemon.installation_guide"),
    }));
    expect(window.desktopAPI.openExternal).toHaveBeenCalledExactlyOnceWith(CLI_INSTALL_SH_URL);
  });
});
