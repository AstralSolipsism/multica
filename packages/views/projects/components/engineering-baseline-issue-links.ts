export function wikiAnchorHref(projectHref: string, page: string, section?: string, thread?: string) {
  const params = new URLSearchParams({ tab: "wiki", page });
  if (section) params.set("section", section);
  if (thread) params.set("thread", thread);
  return `${projectHref}?${params}`;
}

export function wikiStarMapHref(projectHref: string, issueId: string) {
  return `${projectHref}?${new URLSearchParams({ tab: "star_map", focus: issueId })}`;
}
