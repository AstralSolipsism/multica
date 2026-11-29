// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFolderExplorerController } from "./use-folder-explorer-controller";

afterEach(() => {
  window.localStorage.clear();
  vi.useRealTimers();
});

interface ControllerProps {
  namespace: string;
  wsId: string;
  data: { id: string } | null | undefined;
  error: unknown;
  failureCount: number;
  cachedTreeOnError: "ready" | "unavailable";
}

function props(overrides: Partial<ControllerProps> = {}): ControllerProps {
  return {
    namespace: "test",
    wsId: "ws-1",
    data: undefined,
    error: null,
    failureCount: 0,
    cachedTreeOnError: "ready",
    ...overrides,
  };
}

describe("useFolderExplorerController", () => {
  it("degrades after five seconds without data and recovers when data arrives", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(
      (current) => useFolderExplorerController(current),
      { initialProps: props() },
    );
    expect(result.current.treeLoading).toBe(true);
    act(() => vi.advanceTimersByTime(4999));
    expect(result.current.treeLoading).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(result.current.treeUnavailable).toBe(true);
    expect(result.current.treeLoading).toBe(false);

    rerender(props({ data: { id: "tree" } }));
    expect(result.current.treeReady).toBe(true);
    expect(result.current.treeUnavailable).toBe(false);
  });

  it.each([
    { data: null, error: null, failureCount: 0 },
    { data: undefined, error: new Error("failed"), failureCount: 0 },
    { data: undefined, error: null, failureCount: 1 },
  ])("degrades immediately for missing data, errors, or failures", ({ data, error, failureCount }) => {
    const { result } = renderHook(() =>
      useFolderExplorerController(props({ data, error, failureCount })),
    );
    expect(result.current.treeUnavailable).toBe(true);
  });

  it("supports each domain's cached-tree error policy", () => {
    const ready = renderHook(() =>
      useFolderExplorerController(props({ data: { id: "tree" }, error: new Error("failed") })),
    );
    expect(ready.result.current.treeReady).toBe(true);
    const unavailable = renderHook(() =>
      useFolderExplorerController({
        ...props({ data: { id: "tree" }, error: new Error("failed") }),
        cachedTreeOnError: "unavailable",
      }),
    );
    expect(unavailable.result.current.treeUnavailable).toBe(true);
  });

  it("still owns namespaced expansion state", () => {
    const { result } = renderHook(() => useFolderExplorerController(props()));
    act(() => result.current.expandFolder("a"));
    expect([...result.current.expandedFolderIds]).toEqual(["a"]);
    expect(window.localStorage.getItem("multica.folder_explorer.expanded.test.ws-1")).toBe('["a"]');
  });
});
