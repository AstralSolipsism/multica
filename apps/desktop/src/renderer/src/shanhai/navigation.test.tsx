import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShanhaiNavigation } from "./navigation";
import { useOptionalNavigation } from "@multica/views/navigation";

beforeEach(() => {
  window.desktopAPI = {
    onCloseActiveTab: vi.fn(() => () => undefined),
    closeWindow: vi.fn(),
    runtimeConfig: {
      ok: true,
      config: { appUrl: "https://multica.outlune.com" },
    },
  } as unknown as Window["desktopAPI"];
});

describe("Shanhai navigation isolation", () => {
  it("blocks workbench navigation events and the search shortcut", () => {
    const { unmount } = render(<ShanhaiNavigation><div /></ShanhaiNavigation>);
    const navigateListener = vi.fn();
    window.addEventListener("multica:navigate", navigateListener);

    const navigate = new CustomEvent("multica:navigate", {
      detail: { path: "/ppt-master/issues/OL-1" },
      cancelable: true,
    });
    window.dispatchEvent(navigate);
    expect(navigate.defaultPrevented).toBe(true);
    expect(navigateListener).not.toHaveBeenCalled();

    const search = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(search);
    expect(search.defaultPrevented).toBe(true);
    expect(document.documentElement).toHaveClass("shanhai-active");
    unmount();
    expect(document.documentElement).not.toHaveClass("shanhai-active");
  });

  it("provides working shareable URLs for attachment preview actions", () => {
    const capture = vi.fn();
    function CaptureNavigation() {
      capture(useOptionalNavigation());
      return null;
    }
    render(<ShanhaiNavigation><CaptureNavigation /></ShanhaiNavigation>);

    const adapter = capture.mock.calls[0]![0];
    expect(adapter.getShareableUrl("/ppt-master/attachments/att-1/preview")).toBe(
      "https://multica.outlune.com/ppt-master/attachments/att-1/preview",
    );
  });
});
