"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { isEditableShortcutTarget } from "@multica/core/shortcuts";
import type { TipAnchorRect } from "@multica/core/you-should-know/anchors";

// Page-wide conditions the tip bubble reacts to (OL-194): every one of them
// pauses the rotation, and the overlay ones also hide the bubble.

function subscribeVisibility(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/** The page is in a background tab or a minimized window. */
export function useDocumentHidden(): boolean {
  return useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState === "hidden",
    () => false,
  );
}

function subscribeFocus(onChange: () => void) {
  document.addEventListener("focusin", onChange);
  document.addEventListener("focusout", onChange);
  return () => {
    document.removeEventListener("focusin", onChange);
    document.removeEventListener("focusout", onChange);
  };
}

/**
 * The user is typing: focus sits in an input, textarea, select or
 * contenteditable editor — the same test the shortcut layer uses to keep
 * its hands off keystrokes.
 */
export function useEditableFocus(): boolean {
  return useSyncExternalStore(
    subscribeFocus,
    () => isEditableShortcutTarget(document.activeElement),
    () => false,
  );
}

/** Base UI marks everything outside a modal layer (dialog, modal menu). */
const MODAL_MARKER = "data-base-ui-inert";
/** Base UI marks a trigger while its popup (hover card, popover, menu) is open. */
const POPUP_OPEN_MARKER = "data-popup-open";

export interface OverlayState {
  /** A modal layer is open; the bubble hides until it closes. */
  modalOpen: boolean;
  /** The bubble's anchor has its own hover card / popover open; the bubble yields. */
  anchorPopupOpen: boolean;
}

const NO_OVERLAY: OverlayState = { modalOpen: false, anchorPopupOpen: false };

/**
 * Watches for the overlays the bubble must get out of the way of, while a
 * bubble is on screen (`measure` non-null). The anchor answers for its own
 * popup through `isPopupOpen` (it checks its own `[data-popup-open]` ancestry),
 * so there is no page-wide geometry pass. One MutationObserver over the body
 * still notices the attribute flips and modal markers Base UI maintains.
 */
export function useOverlayState(
  measure: (() => TipAnchorRect) | null,
  isPopupOpen?: () => boolean,
): OverlayState {
  const [state, setState] = useState<OverlayState>(NO_OVERLAY);

  useEffect(() => {
    if (!measure) {
      setState(NO_OVERLAY);
      return;
    }
    const check = () => {
      const modalOpen = document.querySelector(`[${MODAL_MARKER}]`) !== null;
      const anchorPopupOpen = isPopupOpen?.() ?? false;
      setState((prev) =>
        prev.modalOpen === modalOpen && prev.anchorPopupOpen === anchorPopupOpen
          ? prev
          : { modalOpen, anchorPopupOpen },
      );
    };
    check();
    // Records are delivered once per microtask checkpoint, so a burst of DOM
    // changes costs a single check.
    const observer = new MutationObserver(check);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [MODAL_MARKER, POPUP_OPEN_MARKER],
    });
    return () => observer.disconnect();
  }, [measure, isPopupOpen]);

  return state;
}
