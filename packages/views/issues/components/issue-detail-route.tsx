"use client";

import { useCallback, useEffect, useRef } from "react";
import { recordCanonicalPathRewrite } from "@multica/core/desktop-handoff";
import { useCanonicalIssue } from "@multica/core/issues/canonical-id";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths, issueRouteRef } from "@multica/core/paths";
import { parseCommentHighlightHash } from "../comment-deep-link";
import { useNavigation } from "../../navigation";
import { useT } from "../../i18n";
import { IssueDetail, IssueDetailSkeleton, IssueNotFound, IssueLoadError } from "./issue-detail";
import { IssuePeekHost } from "./issue-peek";

export { parseCommentHighlightHash } from "../comment-deep-link";

interface IssueDetailRouteProps {
  /**
   * Raw `/{ws}/issues/{segment}` parameter. Either a UUID (older links, and
   * anything the app itself linked before the issue row was in hand) or a
   * human-readable identifier such as `MUL-123`.
   */
  routeId: string;
  onDelete?: () => void;
  /**
   * The decoded file name of a `/{ws}/issues/{segment}/deliverables/{name}`
   * link: open the newest version of that deliverable.
   */
  deliverable?: string;
}

/**
 * Rewrite `/{ws}/issues/{uuid}` to `/{ws}/issues/{identifier}` once the issue
 * is known, so the address bar and any copied URL read as `MUL-123`.
 *
 * A replace, not a push: the UUID URL is the same page, and a history entry
 * for it would make Back bounce the user between two spellings of one issue.
 * The adapter's `replaceCanonical` hook lets each platform fix up deep-link
 * landing records for the respelling (web clears so the remounted instance
 * re-lands; desktop migrates so the surviving instance stays landed).
 */
export function useCanonicalIssueUrl(
  routeId: string,
  identifier: string | undefined,
  hash = "",
  deliverable?: string,
) {
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  // A deliverable link keeps its `/deliverables/{name}` tail: dropping it
  // would turn the address into a plain issue link while the file is open.
  const fromRef = issueRouteRef({ id: routeId, identifier: null });
  const canonicalRef = identifier ? issueRouteRef({ id: routeId, identifier }) : null;
  const fromPathname = deliverable
    ? paths.issueDeliverable(fromRef, deliverable)
    : paths.issueDetail(fromRef);
  const canonicalPathname = canonicalRef
    ? deliverable
      ? paths.issueDeliverable(canonicalRef, deliverable)
      : paths.issueDetail(canonicalRef)
    : null;
  const canonicalHref = canonicalPathname ? `${canonicalPathname}${hash}` : null;
  // `useWorkspacePaths()` and the navigation adapter are both rebuilt on
  // render, so this ref — not the dependency array — is what guarantees the
  // replace runs once per target instead of on every commit. Desktop reuses
  // the route instance across issues (param changes do not remount it and it
  // has no key), so the guard is scoped to the routeId stint that produced
  // it: once the routeId moves on — to the identifier spelling this rewrite
  // committed, or to another issue — a later UUID arrival for the SAME issue
  // is a new visit and must rewrite again (OL-302).
  const replacedRef = useRef<string | null>(null);
  const routeIdRef = useRef(routeId);

  useEffect(() => {
    if (routeIdRef.current !== routeId) {
      routeIdRef.current = routeId;
      replacedRef.current = null;
    }
    if (!canonicalHref || !canonicalPathname || routeId === identifier) return;
    if (replacedRef.current === canonicalHref) return;
    replacedRef.current = canonicalHref;
    recordCanonicalPathRewrite(fromPathname, canonicalPathname);
    (navigation.replaceCanonical ?? navigation.replace)(canonicalHref);
  }, [canonicalHref, canonicalPathname, fromPathname, identifier, routeId, navigation]);
}

/** `#app-request-<id>`: an app's confirmation request on the issue, as a notification links it. */
export function parseAppRequestHighlightHash(hash: string): string | undefined {
  const match = /^#app-request-([A-Za-z0-9_-]+)$/.exec(hash);
  return match?.[1];
}

/**
 * The `#comment-…` fragment the current URL carries, read through the
 * navigation adapter rather than `window.location`.
 *
 * `window.location.hash` is wrong here on both platforms:
 *  - web: an in-app `router.push` commits the new URL only after the new page
 *    renders (Next's HistoryUpdater), and a same-page push fires no
 *    `hashchange` — a mount-time read sees the PREVIOUS page's fragment, or
 *    never sees the new one. The web adapter compensates: it records every
 *    push/replace target and reports ITS fragment while the URL commit is
 *    still pending, so the value is accurate from the destination's first
 *    render. Hydration is the one frame-late case left (the server snapshot
 *    is "") — `IssueDetail` captures its deep-link arrival when the issue
 *    and timeline first become ready, never at mount, so it still lands.
 *  - desktop: the renderer is a MemoryRouter over a `file://` page, so
 *    `window.location.hash` is always empty; the adapter's hash comes from
 *    the tab URL and is frame-accurate.
 */
function useHighlightHash(): { hash: string; commentId?: string; appRequestId?: string } {
  const { hash } = useNavigation();

  return { hash, commentId: parseCommentHighlightHash(hash), appRequestId: parseAppRequestHighlightHash(hash) };
}

/**
 * Route-level wrapper around `IssueDetail` for `/{ws}/issues/{id}`.
 *
 * Two jobs the panel-embedded `IssueDetail` must not do:
 *  - resolve an identifier segment to the issue's UUID before rendering, so
 *    every cache key below stays UUID-keyed and realtime updates land (see
 *    `useCanonicalIssue`);
 *  - rewrite the address bar to the canonical identifier URL. That belongs to
 *    the route and only the route — the inbox renders `IssueDetail` in a side
 *    panel, where replacing the URL would navigate the user out of the inbox.
 */
export function IssueDetailRoute({ routeId, onDelete, deliverable }: IssueDetailRouteProps) {
  const wsId = useWorkspaceId();
  const {
    canonicalId, issue, isResolving, notFound, loadFailed, isRetrying, retry,
  } = useCanonicalIssue(wsId, routeId);
  const highlight = useHighlightHash();
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  const { t } = useT("issues");

  useCanonicalIssueUrl(routeId, issue?.identifier, highlight.hash, deliverable);
  // A UUID or differently-cased address is about to be rewritten, which mounts
  // a new page (a new route segment on web). Landing here would scroll a page
  // that is about to go, and record the landing as done for the next one.
  const landsHere = routeId === issue?.identifier;

  // Once the link has opened its file and the viewer has closed (or the file
  // is missing), the address becomes the plain issue page. A replace: Back
  // should leave the issue, not re-open the file.
  const issueRef = issueRouteRef({ id: routeId, identifier: issue?.identifier });
  const latestNav = useRef({ paths, navigation });
  latestNav.current = { paths, navigation };
  const onDeliverableLinkDone = useCallback(() => {
    const { paths, navigation } = latestNav.current;
    navigation.replace(paths.issueDetail(issueRef));
  }, [issueRef]);

  if (loadFailed) {
    return <IssueLoadError showBackLink={!onDelete} onRetry={retry} isRetrying={isRetrying} />;
  }

  if (isResolving || (!issue && !notFound)) {
    return (
      <IssueDetailSkeleton />
    );
  }

  // Render not-found here rather than handing the unresolved segment down.
  // `IssueDetail` would mount a second observer on the query that just failed,
  // refetch it, and restart this component's resolve/remount cycle — an
  // unbounded request loop that never settles. See `CanonicalIssue.notFound`.
  if (notFound || !canonicalId) return <IssueNotFound showBackLink={!onDelete} />;

  // The page hosts a docked side preview so Shift+Click on an issue mention in
  // the description or comments opens it beside the page. Keyed so moving to
  // another issue closes the preview.
  return (
    <IssuePeekHost
      key={canonicalId}
      scopeLabel={t(($) => $.peek.issue_scope)}
      highlightStepMention
    >
      <IssueDetail
        issueId={canonicalId}
        onDelete={onDelete}
        highlightCommentId={landsHere ? highlight.commentId : undefined}
        highlightAppRequestId={landsHere ? highlight.appRequestId : undefined}
        openDeliverable={deliverable}
        onDeliverableLinkDone={deliverable ? onDeliverableLinkDone : undefined}
      />
    </IssuePeekHost>
  );
}
