import { CLI_INSTALL_SH_URL, DOWNLOAD_BASE_URL, LATEST_MANIFEST_URL } from "@multica/core/deployment";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "@multica/views/i18n";

/**
 * Rendered by the daemon settings tab while the CLI is missing. Points at the
 * internal release source only — never at the upstream repo's install guide,
 * which would install an uncustomized CLI over this deployment's binary.
 */
export function DaemonCliInstallGuide() {
  const { t } = useT("settings");
  const { t: tForkUi } = useT("fork-ui");

  if (window.desktopAPI.appInfo.os === "windows") {
    // The internal install.sh script is macOS/Linux only, so on Windows a
    // button opening it would lead nowhere. Point at the manual archive
    // steps instead.
    return (
      <span
        className="inline-flex items-center text-caption text-muted-foreground"
        title={tForkUi(($) => $.settings.desktop.daemon.cli_install_windows_help, {
          downloadsUrl: DOWNLOAD_BASE_URL,
          latestManifestUrl: LATEST_MANIFEST_URL,
        })}
      >
        {tForkUi(($) => $.settings.desktop.daemon.cli_install_windows_label)}
      </span>
    );
  }
  // The internal release source's installer — the same script the CLI
  // install instructions show.
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => window.desktopAPI.openExternal(CLI_INSTALL_SH_URL)}
    >
      {t(($) => $.desktop.daemon.installation_guide)}
    </Button>
  );
}
