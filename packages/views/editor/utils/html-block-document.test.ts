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
      innerWidth: 640,
      innerHeight,
      addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener),
      requestAnimationFrame: (callback: () => void) => { scheduled = callback; return 1; },
      cancelAnimationFrame: () => {},
    },
    performance: { now: () => 0 },
    requestAnimationFrame: (callback: () => void) => { scheduled = callback; return 1; },
    cancelAnimationFrame: () => {},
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

  function interactionBridge(initial = 200) {
    let bottom = initial;
    let now = 0;
    const frames: Array<() => void> = [];
    const listeners = new Map<string, (event?: unknown) => void>();
    const parent = { postMessage: vi.fn() };
    const window = {
      innerWidth: 640,
      innerHeight: initial,
      location: { hash: "" },
      addEventListener(type: string, listener: (event?: unknown) => void) {
        // load has both a capture listener and a final measurement.
        const previous = listeners.get(type);
        listeners.set(type, (event) => {
          previous?.(event);
          listener(event);
        });
      },
    };
    let measure!: () => void;
    const getElementsByName = vi.fn();
    runInNewContext(__HTML_BLOCK_BRIDGE__, {
      parent,
      window,
      performance: { now: () => now },
      requestAnimationFrame: (fn: () => void) => frames.push(fn),
      cancelAnimationFrame: vi.fn(),
      ResizeObserver: class {
        constructor(callback: () => void) { measure = callback; }
        observe() {}
      },
      document: {
        readyState: "complete",
        querySelector: () => null,
        getElementsByName,
        body: { children: [], childNodes: [{ nodeType: 3 }] },
        createRange: () => ({
          selectNodeContents: () => {},
          getBoundingClientRect: () => ({ width: 100, height: bottom, bottom }),
        }),
      },
      getComputedStyle: () => ({}),
    });
    return {
      getElementsByName,
      listeners,
      parent,
      window,
      advance(ms: number) { now += ms; },
      layout(height: number) { bottom = height; },
      resize(height: number) { bottom = height; measure(); },
      follow(height: number) { window.innerHeight = bottom; bottom = height; measure(); },
      flush() { while (frames.length) frames.shift()!(); },
    };
  }

  it("reveals a named anchor when the browser has no :target match", () => {
    const { listeners, parent, window, getElementsByName } = interactionBridge();
    const anchor = { tagName: "A", scrollIntoView: vi.fn() };
    window.location.hash = "#last%20row";
    getElementsByName.mockReturnValue([{ tagName: "INPUT" }, anchor]);
    listeners.get("message")!({ source: parent, data: { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "reveal" } });
    expect(getElementsByName).toHaveBeenCalledWith("last row");
    expect(anchor.scrollIntoView).toHaveBeenCalledOnce();
  });

  it("ignores deferred resize notifications without swallowing the first script error", () => {
    const { listeners, parent, window } = interactionBridge();
    const onError = listeners.get("error")!;
    onError({ target: window, message: "ResizeObserver loop completed with undelivered notifications." });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    onError({ target: window, message: "Chart failed", lineno: 3, error: new Error("Chart failed") });
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "error", message: "Chart failed", line: 3 }), "*",
    );
  });

  it("repeats an unchanged height only when its parent requests a measurement", () => {
    const { parent, listeners } = bridge({ children: [], childNodes: [{ nodeType: 3 }] });
    const height = { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", reset: true, height: 200, bodyHeight: 200 };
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
    const { parent, listeners, range } = bridge({ children: [flow], childNodes: [flow] });
    const height = (total: number, body = total) => ({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", reset: true, height: total, bodyHeight: body });
    expect(parent.postMessage).toHaveBeenLastCalledWith(height(300), "*");
    expect(range).not.toHaveBeenCalled(); // A body Range would include the hidden card's text.
    parent.postMessage.mockClear();
    card.style.opacity = "1";
    listeners.get("message")!({ source: parent, data: { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "measure" } });
    expect(parent.postMessage).toHaveBeenCalledExactlyOnceWith(height(608, 300), "*");
    card.style.display = "none";
    listeners.get("message")!({ source: parent, data: { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "measure" } });
    expect(parent.postMessage).toHaveBeenLastCalledWith(height(300), "*");
  });

  it("measures a standalone visible absolute canvas as main content", () => {
    const canvas = {
      nodeType: 1, children: [],
      style: { position: "absolute", display: "block", visibility: "visible", opacity: "1" },
      getBoundingClientRect: () => ({ top: 0, bottom: 300, width: 320, height: 300 }),
    };
    const { parent } = bridge({ children: [canvas], childNodes: [canvas] }, 120);
    expect(parent.postMessage).toHaveBeenLastCalledWith({ [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", reset: true, height: 300, bodyHeight: 300 }, "*");
  });

  it.each([[512, 440], [464, 536], [592, 520]])(
    "holds a hover resize from %i to %i until exit, independent of the clamp",
    (initial, transient) => {
      const { listeners, parent, resize, flush } = interactionBridge(initial);
      listeners.get("pointerover")!({ pointerType: "mouse" });
      resize(transient);
      flush();
      resize(transient);
      listeners.get("pointerout")!({ relatedTarget: {} });
      expect(parent.postMessage).toHaveBeenCalledTimes(1);
      listeners.get("pointerout")!({ relatedTarget: null });
      resize(initial);
      flush();
      expect(parent.postMessage).toHaveBeenCalledTimes(1);
    },
  );

  it("separates a fast click from its hover before the first observer delivery", () => {
    const { listeners, parent, layout, resize, follow } = interactionBridge(512);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    layout(440);
    listeners.get("pointerdown")!({ isTrusted: true });
    listeners.get("click")!({ isTrusted: true });
    resize(440);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    // A real filter passes through. Only its first resize resets the guard.
    listeners.get("keydown")!({ isTrusted: true });
    resize(160);
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ height: 160, reset: true }), "*",
    );
    follow(200);
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 200, bodyHeight: 200 }, "*",
    );
  });

  it.each(["click", "input", "keydown"])("keeps an async %s resize through pointer retargeting", (type) => {
    const { listeners, parent, resize, follow, advance } = interactionBridge();
    listeners.get(type)!({ isTrusted: true });
    advance(60);
    listeners.get("pointerover")!({ pointerType: "mouse", buttons: 0 });
    resize(240);
    // A transition can move another child under the pointer. Only the first
    // new height should start a new growth sequence.
    advance(80);
    listeners.get("pointerover")!({ pointerType: "mouse", buttons: 0 });
    follow(320);
    expect(parent.postMessage.mock.calls.slice(1).map(([data]) => data)).toEqual([
      { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 240, bodyHeight: 240, reset: true },
      { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 320, bodyHeight: 320 },
    ]);
  });

  it("expires an idle click without publishing a held hover height", () => {
    const { listeners, parent, resize, advance, flush } = interactionBridge(512);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    resize(440);
    listeners.get("click")!({ isTrusted: true });
    resize(440);
    flush();
    advance(1000);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    resize(420);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    flush();
    resize(560);
    expect(parent.postMessage).toHaveBeenLastCalledWith(
      { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", reset: true, height: 560, bodyHeight: 560 }, "*",
    );
  });

  it("settles a short user transition even if equal steps tripped the viewport guard", () => {
    const { listeners, parent, follow, advance, window } = interactionBridge();
    const state = () => parent.postMessage.mock.calls.reduce(
      (previous, [data]) => nextHtmlBlockHeight(
        data.reset ? INITIAL_HTML_BLOCK_HEIGHT : previous, data.height,
      ),
      INITIAL_HTML_BLOCK_HEIGHT,
    );
    listeners.get("click")!({ isTrusted: true });
    for (const height of [280, 289, 299, 308, 319, 330, 336]) follow(height);
    expect(state().height).toBe(299);
    window.innerHeight = state().height!;
    // The last frame already rounded to 336 before transitionend.
    advance(180);
    listeners.get("transitionend")!({ isTrusted: false });
    expect(state().height).toBe(299);
    listeners.get("transitionend")!({ isTrusted: true });
    expect(state().height).toBe(336);
    advance(500);
    for (const height of [346, 356, 366, 376]) follow(height);
    listeners.get("transitionend")!({ isTrusted: true });
    expect(state().height).toBe(356);
  });

  it("distinguishes repeated asynchronous batches from feedback and recovers after a freeze", () => {
    const { parent, window, listeners, resize, follow } = interactionBridge(220);
    const state = () => parent.postMessage.mock.calls.reduce(
      (previous, [data]) => nextHtmlBlockHeight(data.reset ? INITIAL_HTML_BLOCK_HEIGHT : previous, data.height),
      INITIAL_HTML_BLOCK_HEIGHT,
    );
    for (const height of [320, 420, 520, 620, 720]) {
      resize(height);
      expect(state().height).toBe(height);
      window.innerHeight = height;
      listeners.get("resize")!();
    }
    for (const height of [760, 800, 840, 880]) follow(height);
    expect(state().frozen).toBe(true);
    resize(160);
    expect(state().height).toBe(160);
    expect(state().frozen).toBe(false);
  });

  it("remeasures a decoded image even when hover held its exact height before load", () => {
    const { listeners, parent, resize, flush } = interactionBridge();
    listeners.get("pointerover")!({ pointerType: "mouse" });
    resize(384);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    listeners.get("load")!();
    flush();
    expect(parent.postMessage.mock.calls.map(([data]) => data.height)).toEqual([200, 384]);
  });

  it("keeps measuring touch, delayed content under a parked mouse and width changes", () => {
    const { listeners, parent, window, resize, flush } = interactionBridge();
    listeners.get("pointerover")!({ pointerType: "touch" });
    resize(240);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    flush();
    resize(320);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    resize(380);
    flush();
    resize(380);
    resize(400);
    listeners.get("pointerover")!({ pointerType: "mouse" });
    resize(410);
    window.innerWidth = 400;
    resize(420);
    expect(parent.postMessage.mock.calls.map(([data]) => data.height)).toEqual([200, 240, 320, 400, 420]);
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
    expect(readHtmlBlockMessage(msg({ type: "height", height: 1e9, reset: true }))).toEqual({
      type: "height",
      height: HTML_BLOCK_MAX_CONTENT_PX,
      reset: true,
    });
    expect(readHtmlBlockMessage(msg({ type: "height", height: 240, reset: "true" }))).toEqual({
      type: "height", height: 240,
    });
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
