"use client";

import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "@multica/ui/icons";
import { githubInstallationsOptions } from "@multica/core/github";
import { useT } from "../../i18n";

export function useQoderGitHubAuth(wsId: string) {
  const { data: installationData } = useQuery({
    ...githubInstallationsOptions(wsId),
    enabled: !!wsId,
  });
  const accountsLabel = (installationData?.installations ?? [])
    .map((installation) => installation.account_login)
    .filter(Boolean)
    .join(", ");
  return { accountsLabel, autoAuthorized: !!accountsLabel };
}

export function QoderGitHubAuthNotice({
  accountsLabel,
  className,
}: {
  accountsLabel: string;
  className: string;
}) {
  const { t } = useT("fork-ui");
  if (!accountsLabel) return null;
  return (
    <div className={className}>
      <ShieldCheck
        aria-hidden="true"
        className="mt-0.5 size-3.5 shrink-0 text-success"
      />
      <p className="leading-relaxed text-caption text-muted-foreground">
        {t(($) => $.runtimes.qoder.page.github_app_auto_auth, {
          accounts: accountsLabel,
        })}{" "}
        {t(($) => $.runtimes.qoder.page.github_app_auto_auth_hint)}
      </p>
    </div>
  );
}
