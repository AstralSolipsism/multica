import { wikiAnchorTarget } from "@multica/core/projects/queries";

export function wikiAnchorHref(projectHref: string, page: string, section?: string, thread?: string) {
  return `${projectHref}?${new URLSearchParams(wikiAnchorTarget(page, section, thread))}`;
}

export function wikiStarMapHref(projectHref: string, issueId: string) {
  return `${projectHref}?${new URLSearchParams({ tab: "star_map", focus: issueId })}`;
}
