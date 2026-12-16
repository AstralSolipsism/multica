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

function bridge(body: { children: unknown[]; childNodes: unknown[] }, innerHeight = 480) {
  const listeners = new Map<string, (event?: unknown) => void>();
  const parent = { postMessage: vi.fn() };
  const range = vi.fn(() => ({
    selectNodeContents: () => {},
    getBoundingClientRect: () => ({ width: 100, height: 200, bottom: 200 }),
  }));
  let scheduled: (() => void) | undefined;
  runInNewContext(__HTML_BLOCK_BRIDGE__, {
    parent,
    window: {
      innerHeight,
      addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener),
      requestAnimationFrame: (callback: () => void) => { scheduled = callback; return 1; },
    },
    document: { readyState: "complete", body: { style: {}, ...body }, createRange: range },
    getComputedStyle: (node: { style?: Record<string, string> }) => node.style ?? {},
  });
  return { parent, listeners, range, flush: () => scheduled?.() };
}

describe("HTML block bridge", () => {
  it("announces in-frame navigation so the host can re-measure", () => {
    const { parent, listeners } = bridge({ children: [], childNodes: [{ nodeType: 3 }] });
    parent.postMessage.mockClear();
    listeners.get("hashchange")!();
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "navigate" }, "*");
    listeners.get("popstate")!();
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("repeats an unchanged height only when its parent requests a measurement", () => {
    const { parent, listeners } = bridge({ children: [], childNodes: [{ nodeType: 3 }] });
    const height = { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 200, bodyHeight: 200 };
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

  it("measures visible overlays on interaction without hidden layers or their text", () => {
    const layer = (position: string, opacity: string, bottom: number) => ({
      style: { position, display: "block", visibility: "visible", opacity }, children: [],
      getBoundingClientRect: () => ({ top: position === "fixed" ? 0 : 300, bottom, width: 200, height: bottom }),
    });
    const card = layer("absolute", "0", 600);
    const flow = {
      nodeType: 1, children: [card, layer("fixed", "1", 480)],
      style: { position: "relative", display: "block", visibility: "visible", opacity: "1" },
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 300, height: 300 }),
    };
    const { parent, listeners, range, flush } = bridge({ children: [flow], childNodes: [flow] });
    const height = (total: number, body = total) => ({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: total, bodyHeight: body });
    expect(parent.postMessage).toHaveBeenLastCalledWith(height(300), "*");
    expect(range).not.toHaveBeenCalled(); // A body Range would include the hidden card's text.
    parent.postMessage.mockClear();
    card.style.opacity = "1";
    for (const event of ["pointerover", "pointerout", "focusin", "focusout", "click", "transitionend"]) listeners.get(event)!();
    flush();
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(height(608, 300), "*");
    card.style.display = "none";
    listeners.get("pointerout")!();
    flush();
    expect(parent.postMessage).toHaveBeenLastCalledWith(height(300), "*");
  });

  it("measures a standalone visible absolute canvas as main content", () => {
    const canvas = {
      nodeType: 1, children: [],
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "1" },
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 320, height: 300 }),
    };
    const { parent } = bridge({ children: [canvas], childNodes: [canvas] }, 120);
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 300, bodyHeight: 300 }, "*");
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
    expect(readHtmlBlockMessage(msg({ type: "height", height: 608.2, bodyHeight: 480.2 }))).toEqual({
      type: "height", height: 609, bodyHeight: 481,
    });
    expect(readHtmlBlockMessage(msg({ type: "height", height: 300, bodyHeight: 1e9 }))).toEqual({
      type: "height", height: 300, bodyHeight: HTML_BLOCK_MAX_CONTENT_PX,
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
