import {
  ISSUE_HIGHLIGHT_MEMENTO_PREFIX,
  parseCommentHighlightHash,
} from "@multica/views/issues/comment-deep-link";
import { workspaceSlugForPath } from "@multica/core/paths";
import { useTabStore, getActiveTab, splitTabUrl } from "@/stores/tab-store";

/**
 * A push carrying a `#comment-…` deep link is fresh landing intent: clear the
 * destination route's "highlight already landed" memento in the active tab,
 * or a previous landing on that same route suppresses this one. The record
 * exists to stop a RESTORE (tab switch back) from re-jumping — restores never
 * pass through here, so clearing is safe.
 */
export function clearCommentHighlightMemento(path: string): void {
  const { pathname, suffix } = splitTabUrl(path);
  const hashIdx = suffix.indexOf("#");
  const hash = hashIdx === -1 ? "" : suffix.slice(hashIdx);
  if (!parseCommentHighlightHash(hash)) return;
  const state = useTabStore.getState();
  const active = getActiveTab(state);
  if (!active) return;
  state.clearViewStateEntries(active.id, pathname, ISSUE_HIGHLIGHT_MEMENTO_PREFIX);
}

/**
 * A cross-workspace route plus the deep-link record clear: the switch
 * activates (or creates) the destination tab, so the clear runs after it and
 * targets that tab. Deliberately NOT inside the store's `switchWorkspace` —
 * that also serves non-push flows where clearing would be wrong.
 */
export function withFreshCommentLanding(
  path: string,
  routeToOtherWorkspace: (path: string) => boolean,
): boolean {
  if (!routeToOtherWorkspace(path)) return false;
  if (useTabStore.getState().activeWorkspaceSlug === workspaceSlugForPath(path)) {
    clearCommentHighlightMemento(path);
  }
  return true;
}

/**
 * Replace the active session's address with the canonical spelling of the
 * same issue (the adapter's `replaceCanonical`).
 *
 * The canonical UUID→identifier rewrite re-spells the same issue's URL while
 * the SAME detail instance survives (desktop does not remount): carry the
 * route's landing record over, overwrite-style — a record the fresh push
 * already cleared must not resurrect from the identifier spelling's older
 * visits, or the second click never lands. (Web instead clears on rewrite: it
 * remounts and must re-land.)
 */
export function replaceCanonicalIssueAddress(path: string): void {
  const store = useTabStore.getState();
  const active = getActiveTab(store);
  const fromPathname = active ? splitTabUrl(active.url).pathname : null;
  const toPathname = splitTabUrl(path).pathname;
  store.navigateActiveSession(path, { replace: true });
  if (active && fromPathname && fromPathname !== toPathname) {
    useTabStore
      .getState()
      .migrateViewStateRoute(
        active.id,
        fromPathname,
        toPathname,
        ISSUE_HIGHLIGHT_MEMENTO_PREFIX,
      );
  }
}
