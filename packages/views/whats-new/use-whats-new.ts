"use client";

import { useCallback, useMemo } from "react";
import { useAuthStore } from "@multica/core/auth";
import { useConfigStore, useFeatureEnabled } from "@multica/core/config";
import { BILLING_WORKSPACE_SUBSCRIPTIONS_FLAG } from "@multica/core/feature-flags";
import { createLogger } from "@multica/core/logger";
import { markWhatsNewSeen, unreadReleases, visibleReleases } from "@multica/core/whats-new";
import { WHATS_NEW_RELEASES, type WhatsNewRelease } from "./releases";
import { filterLabrastroWhatsNewReleases } from "./labrastro-releases";

const logger = createLogger("whats-new");

export function useWhatsNew(releases: readonly WhatsNewRelease[] = WHATS_NEW_RELEASES) {
  const user = useAuthStore((s) => s.user);
  const serverVersion = useConfigStore((s) => s.serverVersion);
  const billingEnabled = useFeatureEnabled(BILLING_WORKSPACE_SUBSCRIPTIONS_FLAG, false);

  const visible = useMemo(
    () => visibleReleases(filterLabrastroWhatsNewReleases(releases, { billingEnabled }).filter((r) => r.highlights.length > 0), serverVersion),
    [releases, serverVersion, billingEnabled],
  );
  const unread = useMemo(() => unreadReleases(visible, user), [visible, user]);

  const newest = visible[0]?.version;
  const hasUnread = unread.length > 0;
  const markSeen = useCallback(() => {
    if (!newest || !hasUnread) return;
    markWhatsNewSeen(newest).catch((err) => {
      logger.warn("failed to persist seen version", err);
    });
  }, [newest, hasUnread]);

  return { visible, unread, markSeen };
}
