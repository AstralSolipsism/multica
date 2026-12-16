// @vitest-environment node
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  HTML_BLOCK_EMBED_OPTIONS,
  HTML_BLOCK_MAX_CONTENT_PX,
  HTML_BLOCK_MESSAGE_KEY,
  INITIAL_HTML_BLOCK_HEIGHT,
  __HTML_BLOCK_BRIDGE__,
  buildHtmlBlockDocument,
  htmlBlockTheme,
  nextHtmlBlockHeight,
  readHtmlBlockMessage,
  mentionsThemeTokens,
  usesThemeTokens,
} from "./html-block-document";
import { __FRAGMENT_NAV_SHIM__ } from "./iframe-fragment-nav";

const THEME = { declarations: "--foreground:black;--chart-1:blue", colorScheme: "dark" as const };

describe("HTML block bridge", () => {
  it("announces in-frame navigation so the host can re-measure", () => {
    const listeners = new Map<string, (event?: unknown) => void>();
    const parent = { postMessage: vi.fn() };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: { addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener) },
      document: {
        readyState: "complete",
        body: { children: [], childNodes: [{ nodeType: 3 }] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 200, bottom: 200 }),
        }),
      },
      getComputedStyle: () => ({}),
    });
    parent.postMessage.mockClear();

    listeners.get("hashchange")!();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "navigate" }, "*");
    listeners.get("popstate")!();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("repeats an unchanged height only when its parent requests a measurement", () => {
    const listeners = new Map<string, (event?: unknown) => void>();
    const parent = { postMessage: vi.fn() };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: { addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener) },
      document: {
        readyState: "complete",
        body: { children: [], childNodes: [{ nodeType: 3 }] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 200, bottom: 200 }),
        }),
      },
      getComputedStyle: () => ({}),
    });
    const height = { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 200, bodyHeight: 200, overlayHeight: 0, viewportHeight: 0 };
    expect(parent.postMessage).toHaveBeenLastCalledWith(height, "*");
    listeners.get("load")!();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);

    const request = { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "measure" };
    listeners.get("message")!({ source: {}, data: request });
    listeners.get("message")!({ source: parent, data: { type: "measure" } });
    listeners.get("message")!({ source: parent, data: { ...request, type: "other" } });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);

    listeners.get("message")!({ source: parent, data: request });
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
    expect(parent.postMessage).toHaveBeenLastCalledWith(height, "*");
    listeners.get("load")!();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("includes nested absolute overlays and ignores hidden or fullscreen layers", () => {
    const absolute = {
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "1" },
      children: [],
      getBoundingClientRect: () => ({ top: 300, bottom: 540, width: 200, height: 240 }),
    };
    const hidden = {
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "0" },
      children: [],
      getBoundingClientRect: () => ({ top: 700, bottom: 900, width: 200, height: 200 }),
    };
    const backdrop = {
      style: { position: "fixed", display: "block", visibility: "visible", opacity: "1" },
      children: [],
      getBoundingClientRect: () => ({ top: 0, bottom: 480, width: 800, height: 480 }),
    };
    const canvas = {
      nodeType: 1,
      style: { position: "relative", display: "block", visibility: "visible", opacity: "1", marginBottom: "0" },
      children: [absolute, hidden, backdrop],
      getBoundingClientRect: () => ({ top: 0, bottom: 200, width: 300, height: 200 }),
    };
    const parent = { postMessage: vi.fn() };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: { innerHeight: 480, scrollY: 25, addEventListener: vi.fn() },
      document: {
        readyState: "complete",
        body: { style: {}, children: [canvas], childNodes: [canvas] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 180, bottom: 180 }),
        }),
      },
      getComputedStyle: (element: { style?: Record<string, string> }) => element.style ?? {},
    });

    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 573, bodyHeight: 225, overlayHeight: 573, viewportHeight: 480 }, "*");
  });

  it("measures a standalone visible positioned canvas instead of treating it as a backdrop", () => {
    const canvas = {
      nodeType: 1,
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "1", marginBottom: "0" },
      children: [],
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 320, height: 300 }),
    };
    const parent = { postMessage: vi.fn() };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: { innerHeight: 120, scrollY: 0, addEventListener: vi.fn() },
      document: {
        readyState: "complete",
        body: { style: {}, children: [canvas], childNodes: [canvas] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 0, height: 0, bottom: 0 }),
        }),
      },
      getComputedStyle: (element: { style?: Record<string, string> }) => element.style ?? {},
    });

    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 300, bodyHeight: 300, overlayHeight: 0, viewportHeight: 120 }, "*");
  });

  it("remeasures fixed overlays once per animation frame after interactions", () => {
    const listeners = new Map<string, (event?: unknown) => void>();
    let scheduled: (() => void) | undefined;
    const requestAnimationFrame = vi.fn((callback: () => void) => {
      scheduled = callback;
      return 1;
    });
    const card = {
      style: { position: "fixed", display: "none", visibility: "visible", opacity: "1" },
      children: [],
      getBoundingClientRect: () => ({ top: 400, bottom: 500, width: 200, height: 100 }),
    };
    const canvas = {
      nodeType: 1,
      style: { position: "relative", display: "block", visibility: "visible", opacity: "1", marginBottom: "0" },
      children: [card],
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 300, height: 300 }),
    };
    const parent = { postMessage: vi.fn() };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: {
        innerHeight: 480,
        scrollY: 40,
        addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener),
        requestAnimationFrame,
      },
      document: {
        readyState: "complete",
        body: { style: {}, children: [canvas], childNodes: [canvas] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 300, bottom: 300 }),
        }),
      },
      getComputedStyle: (element: { style?: Record<string, string> }) => element.style ?? {},
    });
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 340, bodyHeight: 340, overlayHeight: 0, viewportHeight: 480 }, "*");
    for (const type of ["pointerover", "pointerout", "focusin", "focusout", "click", "transitionend"]) {
      expect(listeners.has(type)).toBe(true);
    }

    parent.postMessage.mockClear();
    card.style.display = "block";
    listeners.get("pointerover")!();
    listeners.get("click")!();
    listeners.get("transitionend")!();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    scheduled!();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 508, bodyHeight: 340, overlayHeight: 508, viewportHeight: 480 }, "*");
  });

  it("excludes a transparent positioned card and its text until shown, then removes it again", () => {
    const listeners = new Map<string, (event?: unknown) => void>();
    let scheduled: (() => void) | undefined;
    const card = {
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "0" },
      children: [],
      getBoundingClientRect: () => ({ top: 300, bottom: 600, width: 200, height: 300 }),
    };
    const canvas = {
      nodeType: 1,
      style: { position: "relative", display: "block", visibility: "visible", opacity: "1", marginBottom: "0" },
      children: [card],
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 300, height: 300 }),
    };
    const body = { style: {}, children: [canvas], childNodes: [canvas] };
    const parent = { postMessage: vi.fn() };
    let rangeNode: unknown;
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window: {
        innerHeight: 480,
        scrollY: 0,
        addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener),
        requestAnimationFrame: (callback: () => void) => { scheduled = callback; return 1; },
      },
      document: {
        readyState: "complete",
        body,
        createRange: () => ({
          selectNodeContents: (node: unknown) => { rangeNode = node; },
          // A whole-body Range includes the transparent card's text. The
          // bridge must measure only flow children and direct body text.
          getBoundingClientRect: () => ({ width: 100, height: 300, bottom: rangeNode === body ? 579 : 300 }),
        }),
      },
      getComputedStyle: (element: { style?: Record<string, string> }) => element.style ?? {},
    });
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 300, bodyHeight: 300, overlayHeight: 0, viewportHeight: 480 }, "*");

    card.style.opacity = "1";
    listeners.get("pointerover")!();
    scheduled!();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 608, bodyHeight: 300, overlayHeight: 608, viewportHeight: 480 }, "*");

    card.style.display = "none";
    listeners.get("pointerout")!();
    scheduled!();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 300, bodyHeight: 300, overlayHeight: 0, viewportHeight: 480 }, "*");
  });
});

describe("HTML block bridge storage", () => {
  it("gives a sandboxed origin private in-memory storage instead of throwing", () => {
    const windowStub: { addEventListener: (type: string, fn: () => void) => void; localStorage: Storage; sessionStorage: Storage } = {
      addEventListener: vi.fn(),
      get localStorage(): Storage {
        throw new Error("SecurityError: sandboxed origin");
      },
      get sessionStorage(): Storage {
        throw new Error("SecurityError: sandboxed origin");
      },
    };
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent: { postMessage: vi.fn() },
      window: windowStub,
      document: {
        readyState: "complete",
        body: { children: [], childNodes: [{ nodeType: 3 }] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 200, bottom: 200 }),
        }),
      },
      getComputedStyle: () => ({}),
    });

    windowStub.localStorage.setItem("view", "index");
    expect(windowStub.localStorage.getItem("view")).toBe("index");
    expect(windowStub.localStorage.length).toBe(1);
    expect(windowStub.sessionStorage.getItem("view")).toBeNull();
    windowStub.localStorage.removeItem("view");
    expect(windowStub.localStorage.getItem("view")).toBeNull();
  });
});

describe("HTML block bridge history", () => {
  it("applies a fragment when the sandbox rejects a host-origin history entry", () => {
    const hash: string[] = [];
    const replaceState = vi.fn((_state?: unknown, _title?: string, _url?: string) => {
      throw new Error("SecurityError: origin is opaque");
    });
    const windowStub = {
      addEventListener: vi.fn(),
      history: { replaceState },
      location: { hash: "" },
    };
    Object.defineProperty(windowStub.location, "hash", {
      get: () => hash[hash.length - 1] ?? "",
      set: (value: string) => {
        hash.push(value);
      },
    });
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent: { postMessage: vi.fn() },
      window: windowStub,
      location: windowStub.location,
      document: {
        readyState: "complete",
        body: { children: [], childNodes: [{ nodeType: 3 }] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: 200, bottom: 200 }),
        }),
      },
      getComputedStyle: () => ({}),
    });

    expect(() => windowStub.history.replaceState({}, "", "srcdoc#/view")).not.toThrow();
    expect(replaceState).toHaveBeenCalledWith({}, "", "srcdoc#/view");
    expect(hash).toEqual(["#/view"]);
  });
});

describe("HTML block messages", () => {
  it("parses a navigation notice", () => {
    expect(readHtmlBlockMessage({ __multicaHtmlBlock: 1, type: "navigate" })).toEqual({ type: "navigate" });
  });
});

describe("buildHtmlBlockDocument", () => {
  it("puts the theme and bridge in front of the markup and the fragment shim after it", () => {
    const doc = buildHtmlBlockDocument("<p>hi</p>", THEME);
    expect(doc.startsWith("<style>:root{--foreground:black;--chart-1:blue}</style><script>")).toBe(true);
    expect(doc).toContain(__HTML_BLOCK_BRIDGE__);
    expect(doc).toContain("</script><p>hi</p>");
    expect(doc.endsWith(__FRAGMENT_NAV_SHIM__)).toBe(true);
  });

  it("keeps a leading doctype first", () => {
    const doc = buildHtmlBlockDocument("<!DOCTYPE html>\n<html><body>x</body></html>", THEME);
    expect(doc.startsWith("<!DOCTYPE html><style>")).toBe(true);
    expect(doc).toContain("</script>\n<html>");
  });

  // Error line numbers come from the srcdoc; the prefix must not shift them.
  it("adds no line breaks in front of the author's markup", () => {
    expect(__HTML_BLOCK_BRIDGE__).not.toContain("\n");
    const doc = buildHtmlBlockDocument("line1\nline2", THEME);
    expect(doc.split("\n")[1]!.startsWith("line2")).toBe(true);
  });

  it("gives the app's color scheme only to HTML that uses a theme token", () => {
    expect(buildHtmlBlockDocument('<p style="color:var(--foreground)">x</p>', THEME)).toContain(
      ";color-scheme:dark}",
    );
    expect(buildHtmlBlockDocument('<p style="color:#333">x</p>', THEME)).not.toContain(
      "color-scheme",
    );
  });
});

describe("mentionsThemeTokens", () => {
  it("finds a token named in CSS or in a script", () => {
    expect(mentionsThemeTokens("fill: var(--chart-2)")).toBe(true);
    expect(mentionsThemeTokens("style.getPropertyValue('--foreground')")).toBe(true);
    expect(mentionsThemeTokens('<input value="initial">')).toBe(false);
    expect(mentionsThemeTokens("color: var(--chart-20)")).toBe(false);
  });
});

describe("usesThemeTokens", () => {
  it("matches whole token names only", () => {
    expect(usesThemeTokens("fill: var(--chart-2)")).toBe(true);
    expect(usesThemeTokens("color: var( --muted-foreground )")).toBe(true);
    expect(usesThemeTokens("font-family: var(--font-sans)")).toBe(true);
    expect(usesThemeTokens("stroke: var(--status-done)")).toBe(true);
    expect(usesThemeTokens("color: var(--code-keyword)")).toBe(true);
    expect(usesThemeTokens("border-radius: var(--border-radius)")).toBe(false);
    expect(usesThemeTokens("--foreground: red")).toBe(false);
  });
});

describe("htmlBlockTheme", () => {
  const embed = (tokens: Record<string, string>, colorScheme: "light" | "dark" = "light") => ({ tokens, colorScheme });

  it("declares the resolved tokens in contract order", () => {
    const theme = htmlBlockTheme(embed({ "--chart-1": "blue", "--foreground": " oklch(0.2 0 0) ", "--font-sans": "Inter, sans-serif" }));
    expect(theme.declarations).toBe("--foreground:oklch(0.2 0 0);--chart-1:blue;--font-sans:Inter, sans-serif");
  });

  it("drops a value that could break out of the style rule or reach outside the frame", () => {
    const theme = htmlBlockTheme(
      embed({
        "--foreground": "red}</style><script>",
        "--muted": "url(https://evil.test/x)",
        "--border": "var(--secret)",
        "--brand": "blue",
        "--not-in-the-contract": "red",
      }),
    );
    expect(theme.declarations).toBe("--brand:blue");
  });

  it("passes the host's scheme through", () => {
    expect(htmlBlockTheme(embed({}, "dark")).colorScheme).toBe("dark");
  });

  it("reads --background from the block's surface", () => {
    expect(HTML_BLOCK_EMBED_OPTIONS.background).toBe("--surface");
  });
});

describe("readHtmlBlockMessage", () => {
  const msg = (data: Record<string, unknown>) => ({ [HTML_BLOCK_MESSAGE_KEY]: 1, ...data });

  it("reads height and error messages", () => {
    expect(readHtmlBlockMessage(msg({ type: "height", height: 240.2 }))).toEqual({
      type: "height",
      height: 241,
    });
    expect(readHtmlBlockMessage(msg({ type: "height", height: 608.2, bodyHeight: 480.2, overlayHeight: 608.2, viewportHeight: 608.2 }))).toEqual({
      type: "height",
      height: 609,
      bodyHeight: 481,
      overlayHeight: 609,
      viewportHeight: 609,
    });
    expect(readHtmlBlockMessage(msg({ type: "error", message: "boom", line: 9 }))).toEqual({
      type: "error",
      message: "boom",
      line: 9,
    });
  });

  it("clamps what the sandbox sends", () => {
    expect(readHtmlBlockMessage(msg({ type: "height", height: 1e9 }))).toEqual({
      type: "height",
      height: HTML_BLOCK_MAX_CONTENT_PX,
    });
    expect(readHtmlBlockMessage(msg({ type: "height", height: -5 }))).toEqual({ type: "height", height: 0 });
    const long = readHtmlBlockMessage(msg({ type: "error", message: "x".repeat(2000), line: "9" }));
    expect(long).toEqual({ type: "error", message: "x".repeat(500), line: 0 });
  });

  it("ignores anything else", () => {
    expect(readHtmlBlockMessage({ type: "height", height: 10 })).toBeNull();
    expect(readHtmlBlockMessage(msg({ type: "height", height: "10" }))).toBeNull();
    expect(readHtmlBlockMessage(msg({ type: "resize" }))).toBeNull();
    expect(readHtmlBlockMessage("height")).toBeNull();
    expect(readHtmlBlockMessage(null)).toBeNull();
  });
});

describe("nextHtmlBlockHeight", () => {
  const run = (reports: number[]) => reports.reduce(nextHtmlBlockHeight, INITIAL_HTML_BLOCK_HEIGHT);

  it("follows the content up and down", () => {
    expect(run([40, 320]).height).toBe(320);
    expect(run([40, 320, 180]).height).toBe(180);
  });

  // A document sized in `vh` grows by the same step each time the frame
  // grows. Three equal steps in a row stop it.
  it("stops a document whose height follows the frame", () => {
    const state = run([300, 316, 332, 348, 364, 380]);
    expect(state.frozen).toBe(true);
    expect(state.height).toBe(332);
    expect(nextHtmlBlockHeight(state, 100).height).toBe(332);
  });

  it("does not stop content that grows by different amounts", () => {
    const state = run([100, 180, 300, 330, 480]);
    expect(state.frozen).toBe(false);
    expect(state.height).toBe(480);
  });
});
