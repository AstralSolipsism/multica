"use client";

import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

export interface RichLinkOverride {
  /** A real destination, or no href for an in-page action / unavailable target. */
  href?: string;
  onClick?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
  onAuxClick?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLAnchorElement>) => void;
}

export type ResolveRichLink = (href: string) => RichLinkOverride | null;

/** Optional surface behavior without making the cached Markdown tree surface-specific. */
export const RichLinkContext = createContext<ResolveRichLink | null>(null);
