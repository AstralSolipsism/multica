import { useCallback, useEffect, useRef } from "react";
import type { useRouter } from "next/navigation";
import { clearCommentHighlightMemento, splitInAppPath } from "./labrastro-comment-deep-link";

interface PendingNavigation {
  /** The URL the address bar showed when the navigation started. */
  from: string;
  pathname: string;
  hash: string;
}

/** The URL the address bar shows right now (client-only; called from event handlers). */
function currentUrl(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

/**
 * The adapter's push/replace/replaceCanonical plus the fragment the current
 * route should act on.
 *
 * Next writes history only when the destination commits (HistoryUpdater's
 * useInsertionEffect), so during the destination's FIRST render
 * `window.location` still shows the previous route — and a plain
 * `window.location.hash` read there returns the previous page's fragment.
 * Every navigation through this hook records its target and the URL it
 * started from; the record applies only while the address bar is EXACTLY
 * that URL: any commit (the navigation itself, a redirect, a popstate, a
 * later push) invalidates it, so a stale record can never report an
 * outdated fragment for a route it outlived (OL-270 R5). This is what lets a
 * pushed `#comment-…` deep link reach the destination page's first render
 * instead of arriving one commit late.
 */
export function usePendingHashNavigation(
  router: ReturnType<typeof useRouter>,
  pathname: string,
  rawHash: string,
): {
  hash: string;
  push: (path: string) => void;
  replace: (path: string) => void;
  replaceCanonical: (path: string) => void;
} {
  const pendingNavRef = useRef<PendingNavigation | null>(null);
  const pending = pendingNavRef.current;
  // null on the server: this provider wraps the whole app, and reading
  // `window` during SSR throws every request into client rendering (#419).
  const windowUrl = typeof window === "undefined" ? null : currentUrl();
  const hash =
    pending && pending.from === windowUrl && pending.pathname === pathname
      ? pending.hash
      : rawHash;

  useEffect(() => {
    // The URL moved on — committed, redirected, or superseded; either way the
    // record's `from` premise is gone.
    if (pendingNavRef.current && pendingNavRef.current.from !== windowUrl) {
      pendingNavRef.current = null;
    }
  }, [pathname, rawHash, windowUrl]);

  const push = useCallback(
    (path: string) => {
      pendingNavRef.current = { from: currentUrl(), ...splitInAppPath(path) };
      clearCommentHighlightMemento(path);
      router.push(path);
    },
    [router],
  );
  const replace = useCallback(
    (path: string) => {
      pendingNavRef.current = { from: currentUrl(), ...splitInAppPath(path) };
      router.replace(path);
    },
    [router],
  );
  const replaceCanonical = useCallback(
    (path: string) => {
      clearCommentHighlightMemento(path);
      pendingNavRef.current = { from: currentUrl(), ...splitInAppPath(path) };
      router.replace(path);
    },
    [router],
  );

  return { hash, push, replace, replaceCanonical };
}
