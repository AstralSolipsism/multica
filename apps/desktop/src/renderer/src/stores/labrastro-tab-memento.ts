import type { WorkspaceTabGroup } from "./tab-store";

/**
 * View-state entry actions behind the comment deep-link landing records
 * (see platform/navigation): the push paths clear a route's "highlight
 * already landed" record so a second click lands again, and the canonical
 * UUID→identifier rewrite carries the record onto the rewritten route.
 */
export interface TabMementoActions {
  /**
   * Delete every view-state entry of one route whose entry key starts with
   * `entryKeyPrefix`. The navigation layer clears a route's "comment
   * highlight already landed" record this way when a fresh in-app push
   * carries a `#comment-…` deep link — the push is new landing intent, while
   * the record exists only to stop a restore (tab switch back) re-jumping.
   */
  clearViewStateEntries: (
    tabId: string,
    routeKey: string,
    entryKeyPrefix: string,
  ) => void;
  /**
   * Carry a route's view-state entries onto another pathname, scoped to one
   * entry-key prefix and OVERWRITE-style: after the move, the target route's
   * entries under the prefix mirror the source route's — target entries with
   * no source counterpart are deleted. Used by the canonical UUID→identifier
   * rewrite (the adapter's `replaceCanonical`): a landing record written under
   * the UUID spelling must follow the route, and one the fresh push already
   * cleared must not resurrect from the target's older visits.
   */
  migrateViewStateRoute: (
    tabId: string,
    fromRouteKey: string,
    toRouteKey: string,
    entryKeyPrefix: string,
  ) => void;
}

/** Where a tab sits in the store, as the tab store's own lookup resolves it. */
export interface TabLocation {
  slug: string;
  group: WorkspaceTabGroup;
  index: number;
}

/**
 * The store map with one tab's view-state entries replaced by `transform`.
 * Returns null when the transform handed back the same object, so callers
 * skip the write.
 */
export function withTabView(
  byWorkspace: Record<string, WorkspaceTabGroup>,
  { slug, group, index }: TabLocation,
  transform: (view: Record<string, string>) => Record<string, string>,
): Record<string, WorkspaceTabGroup> | null {
  const current = group.tabs[index];
  const view = transform(current.memento.view);
  if (view === current.memento.view) return null;
  const nextTabs = [...group.tabs];
  nextTabs[index] = {
    ...current,
    memento: { ...current.memento, view },
  };
  return {
    ...byWorkspace,
    [slug]: { ...group, tabs: nextTabs },
  };
}

/** Drop every entry whose key starts with `prefix`; the same object when none match. */
export function withoutViewEntries(
  view: Record<string, string>,
  prefix: string,
): Record<string, string> {
  const keys = Object.keys(view);
  if (!keys.some((key) => key.startsWith(prefix))) return view;
  const next = { ...view };
  for (const key of keys) {
    if (key.startsWith(prefix)) delete next[key];
  }
  return next;
}

/**
 * Move every entry under `fromPrefix` onto `toPrefix`, overwrite-style:
 * entries already under `toPrefix` with no source counterpart are deleted.
 * The same object when there is nothing to carry and nothing stale to drop.
 */
export function moveViewEntries(
  view: Record<string, string>,
  fromPrefix: string,
  toPrefix: string,
): Record<string, string> {
  const keys = Object.keys(view);
  const moving = new Map<string, string>();
  for (const key of keys) {
    if (key.startsWith(fromPrefix)) {
      moving.set(`${toPrefix}${key.slice(fromPrefix.length)}`, view[key]!);
    }
  }
  const hasTargetEntries = keys.some(
    (key) => key.startsWith(toPrefix) && !moving.has(key),
  );
  // Nothing to carry and nothing stale to drop — skip the write.
  if (moving.size === 0 && !hasTargetEntries) return view;

  const next: Record<string, string> = {};
  for (const key of keys) {
    if (key.startsWith(fromPrefix)) continue; // moved below (or dropped)
    if (key.startsWith(toPrefix)) continue; // overwritten by the source's
    next[key] = view[key]!;
  }
  for (const [key, value] of moving) next[key] = value;
  return next;
}
