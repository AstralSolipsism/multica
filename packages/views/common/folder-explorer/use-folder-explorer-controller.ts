"use client";

import { useEffect, useState } from "react";
import { useFolderExplorerExpansion } from "./use-folder-explorer-expansion";

/** Shared expansion and unavailable-tree state for page-specific explorers. */
export function useFolderExplorerController<T>({
  namespace,
  wsId,
  data,
  error,
  failureCount,
  cachedTreeOnError,
}: {
  namespace: string;
  wsId: string;
  data: T | null | undefined;
  error: unknown;
  failureCount: number;
  /** Domains differ on whether a cached tree survives a background error. */
  cachedTreeOnError: "ready" | "unavailable";
}) {
  const expansion = useFolderExplorerExpansion(namespace, wsId);
  const [treeWaitExpired, setTreeWaitExpired] = useState(false);
  useEffect(() => {
    if (data || error) {
      setTreeWaitExpired(false);
      return;
    }
    const timer = setTimeout(() => setTreeWaitExpired(true), 5000);
    return () => clearTimeout(timer);
  }, [data, error]);

  const treeReady = data != null && (cachedTreeOnError === "ready" || !error);
  const treeUnavailable =
    !treeReady &&
    (data === null ||
      !!error ||
      (data === undefined && failureCount > 0) ||
      treeWaitExpired);
  return {
    ...expansion,
    treeReady,
    treeUnavailable,
    treeLoading: !treeReady && !treeUnavailable,
  };
}
