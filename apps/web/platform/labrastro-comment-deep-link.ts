import {
  ISSUE_HIGHLIGHT_MEMENTO_PREFIX,
  parseCommentHighlightHash,
} from "@multica/views/issues/comment-deep-link";
import { clearViewStateEntries } from "./scroll-restoration";

/** Split an in-app path into its pathname and fragment ("" when none). */
export function splitInAppPath(path: string): { pathname: string; hash: string } {
  const hashIdx = path.indexOf("#");
  const hash = hashIdx === -1 ? "" : path.slice(hashIdx);
  const beforeHash = hashIdx === -1 ? path : path.slice(0, hashIdx);
  const queryIdx = beforeHash.indexOf("?");
  return {
    pathname: queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx),
    hash,
  };
}

/**
 * A push carrying a `#comment-…` deep link is fresh landing intent: clear the
 * destination route's "highlight already landed" memento, or a previous
 * landing on that same route suppresses this one. Restores (tab switch
 * back, browser back) never pass through the push paths and keep their record.
 *
 * The canonical UUID→identifier rewrite REMOUNTS the issue detail on web, and
 * the new instance must re-land its deep link, so the rewrite clears the same
 * record synchronously before navigating. (Desktop instead carries the record
 * over — its detail instance survives the rewrite.) A path without a comment
 * anchor touches nothing.
 */
export function clearCommentHighlightMemento(path: string): void {
  const { pathname, hash } = splitInAppPath(path);
  if (!parseCommentHighlightHash(hash)) return;
  clearViewStateEntries(pathname, ISSUE_HIGHLIGHT_MEMENTO_PREFIX);
}
