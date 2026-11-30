"use client";

import { useEffect } from "react";
import { paths } from "@multica/core/paths";
import { useNavigation } from "../../navigation";

const WIKI_PARAMS = ["page", "section", "thread", "history", "rev"] as const;

export function projectEngineeringRedirect(
  workspaceSlug: string,
  projectId: string,
  searchParams: URLSearchParams,
): string {
  const oldTab = searchParams.get("tab");
  const hasWikiTarget = WIKI_PARAMS.some((key) => (searchParams.get(key) ?? "").length > 0);
  const tab = oldTab === "wiki" || (!oldTab && (hasWikiTarget || searchParams.has("candidate")))
    ? "wiki"
    : oldTab === "activity" ? "activity" : "overview";
  const query = new URLSearchParams({ tab });

  if (tab === "wiki") {
    for (const key of WIKI_PARAMS) {
      const value = searchParams.get(key);
      if (value) query.set(key, value);
    }
  } else if (tab === "activity") {
    query.set("feed", "wiki");
  } else if (oldTab === "stages") {
    for (const key of ["stage", "group"] as const) {
      const value = searchParams.get(key);
      if (value) query.set(key, value);
    }
  }

  return `${paths.workspace(workspaceSlug).projectDetail(projectId)}?${query.toString()}`;
}

export function EngineeringOverview({
  workspaceSlug,
  projectId,
}: {
  workspaceSlug: string;
  projectId: string;
}) {
  const navigation = useNavigation();
  const destination = projectEngineeringRedirect(workspaceSlug, projectId, navigation.searchParams);
  useEffect(() => navigation.replace(destination), [destination, navigation]);
  return null;
}
