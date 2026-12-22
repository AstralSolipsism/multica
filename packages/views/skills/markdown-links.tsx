"use client";

import { useCallback, type ReactNode } from "react";
import { toast } from "sonner";
import { useT } from "../i18n";
import {
  RichLinkContext,
  type ResolveRichLink,
} from "../rich-content/link-context";

export type SkillMarkdownLink =
  | { path: string; anchor?: string }
  | "invalid"
  | "out-of-bounds"
  | null;

/** Resolve a package-relative Markdown link without letting `..` escape the package root. */
export function resolveSkillMarkdownLink(
  href: string,
  currentPath: string,
): SkillMarkdownLink {
  const value = href.trim();
  if (!value || value.startsWith("/") || value.startsWith("?")) return null;

  // Absolute URLs and explicit schemes retain the shared link behavior.
  try {
    new URL(value);
    return null;
  } catch {
    // A relative package link has no parseable scheme of its own.
  }

  if (value.includes("\\") || value.includes("\0")) return "invalid";

  const hashIndex = value.indexOf("#");
  const rawPath = hashIndex < 0 ? value : value.slice(0, hashIndex);
  let anchor: string | undefined;
  if (hashIndex >= 0) {
    try {
      anchor = decodeURIComponent(value.slice(hashIndex + 1));
    } catch {
      return "invalid";
    }
    if (!anchor) return "invalid";
  }

  if (hashIndex === 0) return { path: currentPath, anchor };
  if (rawPath.includes("?") || rawPath.endsWith("/")) return "invalid";

  const stack = currentPath.split("/").slice(0, -1);
  for (const rawSegment of rawPath.split("/")) {
    if (!rawSegment || rawSegment === ".") continue;
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return "invalid";
    }
    if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) {
      return "invalid";
    }
    if (segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return "out-of-bounds";
      stack.pop();
      continue;
    }
    stack.push(segment);
  }

  if (stack.length === 0) return "invalid";
  if (stack.length === 1 && stack[0]!.toUpperCase() === "SKILL.MD") {
    stack[0] = "SKILL.md";
  }
  return { path: stack.join("/"), anchor };
}

export function skillMarkdownFileHref(
  pathname: string,
  path: string,
  anchor?: string,
): string {
  const params = new URLSearchParams();
  params.set("view", "files");
  if (path !== "SKILL.md") params.set("file", path);
  return `${pathname}?${params.toString()}${anchor ? `#${encodeURIComponent(anchor)}` : ""}`;
}

export function decodeSkillMarkdownHash(hash: string): string | undefined {
  if (!hash.startsWith("#") || hash.length === 1) return undefined;
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return undefined;
  }
}

/** Scroll only the target's nearest scrolling ancestor, never the whole application shell. */
export function scrollToSkillMarkdownHeading(
  root: HTMLElement | null,
  anchor: string,
): boolean {
  const target = root?.querySelector<HTMLElement>(
    `[data-heading-slug="${CSS.escape(anchor)}"]`,
  );
  if (!root || !target) return false;

  let container = target.parentElement;
  while (container) {
    const overflowY = getComputedStyle(container).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") break;
    container = container.parentElement;
  }
  if (!container) return false;

  const top =
    container.scrollTop +
    target.getBoundingClientRect().top -
    container.getBoundingClientRect().top;
  container.scrollTo({ top, behavior: "auto" });
  return true;
}

export function SkillMarkdownLinkProvider({
  currentPath,
  fileMap,
  hrefFor,
  onNavigate,
  onSameFileAnchor,
  onOpen,
  children,
}: {
  currentPath: string;
  fileMap: ReadonlyMap<string, string>;
  hrefFor?: (path: string, anchor?: string) => string;
  /** Runs only for an unmodified in-place open of a real href. */
  onNavigate?: (path: string, anchor?: string) => void;
  /** Keeps an anchor in the current preview instead of changing file routes. */
  onSameFileAnchor?: (anchor: string) => void;
  /** Snapshot previews handle every package link locally. */
  onOpen?: (path: string, anchor?: string) => void;
  children: ReactNode;
}) {
  const { t } = useT("skills");

  const resolve = useCallback<ResolveRichLink>((href) => {
    const result = resolveSkillMarkdownLink(href, currentPath);
    if (result === null) return null;

    if (typeof result === "string" || !fileMap.has(result.path)) {
      const unavailable = (event: React.SyntheticEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        toast.error(t(($) => $.detail.files.link_unavailable));
      };
      return {
        onClick: unavailable,
        onAuxClick: (event) => {
          if (event.button === 1) unavailable(event);
        },
        onKeyDown: (event) => {
          if (event.key === "Enter") unavailable(event);
        },
      };
    }

    const { path, anchor } = result;
    const sameFileAnchor =
      !onOpen && onSameFileAnchor && anchor && path === currentPath
        ? onSameFileAnchor
        : undefined;
    if (onOpen || sameFileAnchor) {
      const open = () => {
        if (onOpen) onOpen(path, anchor);
        else sameFileAnchor!(anchor!);
      };
      return {
        onClick: (event) => {
          event.preventDefault();
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          open();
        },
        onAuxClick: (event) => {
          if (event.button === 1) event.preventDefault();
        },
        onKeyDown: (event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          open();
        },
      };
    }

    if (!hrefFor) return null;
    return {
      href: hrefFor(path, anchor),
      onClick: onNavigate
        ? (event) => {
            if (
              event.button === 0 &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              onNavigate(path, anchor);
            }
          }
        : undefined,
    };
  }, [currentPath, fileMap, hrefFor, onNavigate, onOpen, onSameFileAnchor, t]);

  return <RichLinkContext.Provider value={resolve}>{children}</RichLinkContext.Provider>;
}
