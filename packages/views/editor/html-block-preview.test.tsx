import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { mockNativeDialog } from "./test-utils/native-dialog";

vi.mock("../i18n", async () => {
  const editor = (await import("../locales/en/editor.json")).default;
  return {
    useT: () => ({
      t: (select: (bundle: typeof editor) => string, values?: Record<string, unknown>) =>
        select(editor).replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values?.[key] ?? "")),
    }),
  };
});

// CodeBlockStatic depends on lowlight which has a heavy import surface and a
// jsdom-incompatible code path. Stub to keep the source-view test focused on
// the toggle wiring rather than highlighting.
vi.mock("./code-block-static", () => ({
  CodeBlockStatic: ({ body }: { body: string }) => (
    <pre data-testid="code-block-static">{body}</pre>
  ),
}));

import { HtmlBlockPreview, reservedHtmlBlockHeightPx } from "./html-block-preview";
import { HTML_BLOCK_MESSAGE_KEY } from "./utils/html-block-document";
import { HtmlBlockHostActionsProvider } from "./html-block-host-actions";

let restoreDialog: () => void;
beforeEach(() => {
  window.sessionStorage.clear();
  restoreDialog = mockNativeDialog();
});
afterEach(() => {
  cleanup();
  restoreDialog();
  vi.restoreAllMocks();
});

function inlineFrame(): HTMLIFrameElement {
  const frame = document.querySelector<HTMLIFrameElement>('[data-dynamic-block="html"] iframe');
  expect(frame).not.toBeNull();
  return frame!;
}

/** What the bridge inside the sandbox posts to the page. */
function post(frame: HTMLIFrameElement, data: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { [HTML_BLOCK_MESSAGE_KEY]: 1, ...data },
        source: frame.contentWindow,
      }),
    );
  });
}

describe("HtmlBlockPreview — comment actions", () => {
  const activation = { isActive: false };
  beforeEach(() => {
    activation.isActive = false;
    Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
  });
  afterEach(() => { delete (navigator as { userActivation?: unknown }).userActivation; });

  function mount(submitComment = vi.fn().mockResolvedValue(true), fillComment = vi.fn()) {
    const view = render(
      <HtmlBlockHostActionsProvider value={{ submitComment, fillComment }}>
        <HtmlBlockPreview html="<p>decision</p>" />
      </HtmlBlockHostActionsProvider>,
    );
    const frame = inlineFrame();
    const reply = vi.spyOn(frame.contentWindow!, "postMessage");
    return { ...view, frame, reply, submitComment, fillComment };
  }
  const result = (action: string, ok: boolean) => ({ __multicaHtmlBlock: 1, type: "action-result", action, ok });

  it.each(["submit-comment", "fill-comment"])("rejects %s without transient activation", (type) => {
    const { frame, reply, submitComment, fillComment } = mount();
    post(frame, { type, content: "answer" });
    expect(submitComment).not.toHaveBeenCalled();
    expect(fillComment).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith(result(type, false), "*");
  });

  it.each(["submit-comment", "fill-comment"])("bounds %s text and acknowledges the host action", async (type) => {
    activation.isActive = true;
    const { frame, reply, submitComment, fillComment } = mount();
    const content = "**Decision** <b>literal text</b>".padEnd(20_000, "x");
    post(frame, { type, content });
    const bounded = content.slice(0, 16 * 1024);
    if (type === "submit-comment") {
      expect(submitComment).toHaveBeenCalledExactlyOnceWith(bounded, expect.any(String));
      expect(fillComment).not.toHaveBeenCalled();
    } else {
      expect(fillComment).toHaveBeenCalledExactlyOnceWith(bounded);
      expect(submitComment).not.toHaveBeenCalled();
    }
    await waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith(result(type, true), "*"));
  });

  it("reports a failed submission and permits retry", async () => {
    activation.isActive = true;
    const submit = vi.fn().mockRejectedValueOnce(new Error("send failed")).mockResolvedValue(true);
    const { frame, reply } = mount(submit);
    post(frame, { type: "submit-comment", content: "answer" });
    await waitFor(() => expect(reply).toHaveBeenCalledWith(result("submit-comment", false), "*"));
    post(frame, { type: "submit-comment", content: "retry" });
    await waitFor(() => expect(reply).toHaveBeenCalledWith(result("submit-comment", true), "*"));
    expect(submit.mock.calls.map(([content]) => content)).toEqual(["answer", "retry"]);
  });

  it("ignores repeated and competing requests in flight without freezing card height", async () => {
    activation.isActive = true;
    let finish!: (ok: boolean) => void;
    const submit = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const { frame, reply, fillComment } = mount(submit);
    post(frame, { type: "height", height: 400 });
    post(frame, { type: "submit-comment", content: "original" });
    post(frame, { type: "submit-comment", content: "duplicate" });
    post(frame, { type: "fill-comment", content: "competing" });
    post(frame, { type: "height", height: 250 });
    expect(frame.parentElement).toHaveStyle({ height: "250px" });
    expect(submit).toHaveBeenCalledExactlyOnceWith("original", expect.any(String));
    expect(fillComment).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    await act(async () => finish(true));
    expect(reply).toHaveBeenCalledExactlyOnceWith(result("submit-comment", true), "*");
    post(frame, { type: "fill-comment", content: "after completion" });
    await waitFor(() => expect(reply).toHaveBeenCalledWith(result("fill-comment", true), "*"));
  });

  it("reloads without letting the old completion acknowledge or unlock a new request", async () => {
    activation.isActive = true;
    const finishes: ((ok: boolean) => void)[] = [];
    const submit = vi.fn<(content: string, cardKey: string) => Promise<boolean>>(
      () => new Promise(resolve => finishes.push(resolve)),
    );
    const { frame, reply } = mount(submit);
    post(frame, { type: "submit-comment", content: "old" });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    const fresh = inlineFrame();
    const freshReply = vi.spyOn(fresh.contentWindow!, "postMessage");
    freshReply.mockClear();
    post(fresh, { type: "submit-comment", content: "new" });
    await act(async () => finishes[0]!(true));
    expect(reply).not.toHaveBeenCalledWith(result("submit-comment", true), "*");
    expect(freshReply).not.toHaveBeenCalledWith(result("submit-comment", true), "*");
    post(fresh, { type: "submit-comment", content: "still in flight" });
    expect(submit.mock.calls.map(([content]) => content)).toEqual(["old", "new"]);
    await act(async () => finishes[1]!(true));
    expect(freshReply).toHaveBeenCalledExactlyOnceWith(result("submit-comment", true), "*");
  });

  it("falls back to the host clipboard action when no composer is mounted", async () => {
    activation.isActive = true;
    const fillComment = vi.fn().mockResolvedValue(true);
    render(
      <HtmlBlockHostActionsProvider value={{ fillComment }}>
        <HtmlBlockPreview html="<p>canvas</p>" />
      </HtmlBlockHostActionsProvider>,
    );
    const frame = inlineFrame();
    const reply = vi.spyOn(frame.contentWindow!, "postMessage");
    post(frame, { type: "fill-comment", content: "**Refine** cloud.api" });
    expect(fillComment).toHaveBeenCalledExactlyOnceWith("**Refine** cloud.api");
    await waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith(result("fill-comment", true), "*"));
  });

  it("reports a refused host copy so the canvas can retry", async () => {
    activation.isActive = true;
    const fillComment = vi.fn().mockResolvedValue(false);
    render(
      <HtmlBlockHostActionsProvider value={{ fillComment }}>
        <HtmlBlockPreview html="<p>canvas</p>" />
      </HtmlBlockHostActionsProvider>,
    );
    const frame = inlineFrame();
    const reply = vi.spyOn(frame.contentWindow!, "postMessage");
    post(frame, { type: "fill-comment", content: "instruction" });
    await waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith(result("fill-comment", false), "*"));
  });

  it("executes directly in fullscreen without reloading the frame", async () => {
    activation.isActive = true;
    const { frame, reply, submitComment } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(frame);
    post(frame, { type: "submit-comment", content: "answer" });
    expect(submitComment).toHaveBeenCalledExactlyOnceWith("answer", expect.any(String));
    await waitFor(() => expect(reply).toHaveBeenCalledWith(result("submit-comment", true), "*"));
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(frame);
  });

  it("closes fullscreen before focusing the draft and restores the source tab", async () => {
    activation.isActive = true;
    render(<textarea aria-label="Comment draft" />);
    const editor = screen.getByRole("textbox", { name: "Comment draft" });
    const beforeFill: { modalOpen: boolean; overflow: string }[] = [];
    const fill = vi.fn(() => {
      beforeFill.push({ modalOpen: !!document.querySelector("dialog[open]"), overflow: document.body.style.overflow });
      editor.focus();
    });
    const { frame, reply } = mount(undefined, fill);
    const srcDoc = frame.getAttribute("srcdoc");
    const sourceToggle = screen.getByRole("button", { name: "Source" });
    fireEvent.click(sourceToggle);
    const fullscreenButton = screen.getByRole("button", { name: "Fullscreen" });
    act(() => fullscreenButton.focus());
    fireEvent.click(fullscreenButton);
    expect(document.body.style.overflow).toBe("hidden");

    post(frame, { type: "fill-comment", content: "answer" });

    expect(beforeFill).toEqual([{ modalOpen: false, overflow: "" }]);
    expect(fill).toHaveBeenCalledExactlyOnceWith("answer");
    await waitFor(() => expect(reply).toHaveBeenCalledWith(result("fill-comment", true), "*"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(editor);
    expect(sourceToggle).toHaveAccessibleName("Preview");
    fireEvent.click(fullscreenButton);
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(frame);
    expect(frame.getAttribute("srcdoc")).toBe(srcDoc);
  });

  it("keeps fullscreen open when a draft request fails activation validation", () => {
    const { frame, reply, fillComment } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));

    post(frame, { type: "fill-comment", content: "answer" });

    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(frame);
    expect(fillComment).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith(result("fill-comment", false), "*");
  });

  it("ignores unmarked, non-string and blank action payloads", () => {
    activation.isActive = true;
    const { frame, reply, fillComment } = mount();
    post(frame, { [HTML_BLOCK_MESSAGE_KEY]: 0, type: "fill-comment", content: "unmarked" });
    post(frame, { type: "fill-comment", content: { text: "invalid" } });
    post(frame, { type: "fill-comment", content: "  " });
    expect(fillComment).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  it("ignores another frame even when activation, marker and action are valid", () => {
    activation.isActive = true;
    const { submitComment, fillComment, reply } = mount();
    const foreign = document.createElement("iframe");
    document.body.append(foreign);
    for (const type of ["submit-comment", "fill-comment"]) post(foreign, { type, content: "answer" });
    expect(submitComment).not.toHaveBeenCalled();
    expect(fillComment).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
    foreign.remove();
  });

  it("ignores actions without a host so the card can offer copyable text", () => {
    activation.isActive = true;
    render(<HtmlBlockPreview html="<p>decision</p>" />);
    const frame = inlineFrame();
    const reply = vi.spyOn(frame.contentWindow!, "postMessage");
    for (const type of ["submit-comment", "fill-comment"]) post(frame, { type, content: "answer" });
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("HtmlBlockPreview — frame", () => {
  it("shows a quiet title bar with the fence title and single-icon source toggle", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" title="Weekly p95" />);
    expect(screen.getByText("Weekly p95")).toBeTruthy();
    expect(screen.queryByText("HTML")).toBeNull();
    expect(screen.getByRole("button", { name: "Source" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fullscreen" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy source" })).toBeTruthy();
  });

  it("hides placeholder kind text when the fence has no title while keeping actions outside the preview", () => {
    const { container } = render(<HtmlBlockPreview html="<p>hi</p>" />);
    const header = container.querySelector("[data-dynamic-block-header]");
    const actions = container.querySelector("[data-dynamic-block-actions]");
    expect(header?.contains(actions)).toBe(true);
    expect(screen.queryByText("HTML")).toBeNull();
    expect(screen.getByRole("button", { name: "Source" })).toBeTruthy();
  });

  it("renders the HTML in a scripts-only sandbox with the theme, bridge and fragment shim", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    expect(frame.getAttribute("title")).toBe("HTML preview");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc.startsWith("<style>:root{")).toBe(true);
    expect(srcdoc).toContain(HTML_BLOCK_MESSAGE_KEY);
    expect(srcdoc).toContain("<p>hi</p>");
    expect(srcdoc).toContain("scrollIntoView");
  });

  it("switches to source in the same frame and keeps the preview mounted", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByTestId("code-block-static").textContent).toBe("<p>hi</p>");
    // Hidden, not torn down: going back must not rerun the document.
    expect(frame.isConnected).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(inlineFrame()).toBe(frame);
    expect(screen.queryByTestId("code-block-static")).toBeNull();
  });
});

describe("HtmlBlockPreview — height", () => {
  const body = (frame: HTMLIFrameElement) => frame.parentElement as HTMLElement;

  it("shows a loading skeleton until the document reports, then takes its height", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    expect(screen.getByText("Rendering...")).toBeTruthy();
    expect(frame.className).toContain("invisible");

    post(frame, { type: "height", height: 264 });
    expect(body(frame).style.height).toBe("264px");
    expect(screen.queryByText("Rendering...")).toBeNull();
    expect(frame.className).not.toContain("invisible");
  });

  it("re-measures from a fresh viewport after in-frame navigation", async () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 900 });
    expect(body(frame).style.height).toBe("900px");

    // A gallery → single-view route change must not keep the gallery height:
    // the document reports its old 100vh box otherwise.
    post(frame, { type: "navigate" });
    expect(body(frame).style.height).toBe("480px");

    // The pre-resize height can still arrive while the document settles; it
    // must not regrow the block, and the post-settle measurement wins.
    post(frame, { type: "height", height: 900 });
    expect(body(frame).style.height).toBe("480px");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    post(frame, { type: "height", height: 420 });
    expect(body(frame).style.height).toBe("420px");
  });

  it("accepts equal user additions but still arrests a viewport feedback loop", () => {
    render(<HtmlBlockPreview html="<p>tasks</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 160 });
    for (const height of [200, 240, 280, 320]) {
      post(frame, { type: "height", height, reset: true });
      expect(body(frame).style.height).toBe(`${height}px`);
    }
    for (const height of [360, 400, 440, 480]) {
      post(frame, { type: "height", height });
    }
    expect(body(frame).style.height).toBe("400px");
    post(frame, { type: "height", height: 160, reset: true });
    expect(body(frame).style.height).toBe("160px");
  });

  it("never goes below the minimum body height", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 30 });
    expect(body(frame).style.height).toBe("120px");
  });

  it("ignores messages that do not come from its own frame", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "height", height: 400 },
          source: window,
        }),
      );
    });
    expect(screen.getByText("Rendering...")).toBeTruthy();
    expect(body(frame).style.height).toBe("120px");
  });

  it("starts from the height this HTML had earlier in the session", () => {
    const first = render(<HtmlBlockPreview html="<p>chart</p>" />);
    post(inlineFrame(), { type: "height", height: 300 });
    first.unmount();

    render(<HtmlBlockPreview html="<p>chart</p>" />);
    expect(body(inlineFrame()).style.height).toBe("300px");
  });

  it.each([0, 300])("collapses ordinary content that grows from %i to a tall document", (initial) => {
    render(<HtmlBlockPreview html="<p>growing</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: initial, bodyHeight: initial });
    post(frame, { type: "height", height: 740, bodyHeight: 740 });
    expect(body(frame).style.height).toBe("740px");
    expect(frame.closest<HTMLElement>("[data-collapsed]")?.style.maxHeight).toBe("672px");
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
  });

  // Regression: the reported height used to land a frame before the frame's
  // collapse clip did, so a tall document painted unclipped and then folded
  // back — a total-height shock wave virtualized timelines render as flicker
  // when a scroll jump lands on the block. The clip must apply in the same
  // render the height arrives.
  it("clips a tall document in the same render its height arrives", () => {
    render(<HtmlBlockPreview html="<p>tall</p>" />);
    const frame = inlineFrame();

    post(frame, { type: "height", height: 3000 });
    // The body keeps the document's full height; the frame's clip decides the
    // visible box right away.
    expect(body(frame).style.height).toBe("3000px");
    const clip = frame.closest<HTMLElement>("[data-collapsed]");
    expect(clip).not.toBeNull();
    expect(clip!.style.maxHeight).toBe("672px");
    expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(frame.closest("[data-collapsed]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("keeps a stabilized 480px document open when an interactive overlay grows it", () => {
    render(<HtmlBlockPreview html="<p>interactive</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 480, bodyHeight: 480 });
    post(frame, { type: "height", height: 608, bodyHeight: 480 });
    expect(body(frame).style.height).toBe("608px");
    expect(frame.closest("[data-collapsed]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  it("reserves the disclosure inside 720px and remembers manual expansion across reflow", () => {
    const html = "<p>changing</p>";
    render(<HtmlBlockPreview html={html} />);
    const frame = inlineFrame();
    const resize = (height: number) => post(frame, { type: "height", height });
    resize(720);
    expect(frame.closest("[data-collapsed]")).toBeNull();
    resize(721);
    const toggle = screen.getByRole("button", { name: "Show all" });
    expect(frame.closest("[data-collapsed]")!.contains(toggle)).toBe(false);
    expect(reservedHtmlBlockHeightPx(html)).toBe(754);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    resize(567);
    expect(reservedHtmlBlockHeightPx(html)).toBe(601);
    resize(900);
    expect(frame.closest("[data-collapsed]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(frame.closest("[data-collapsed]")).not.toBeNull();
    expect(inlineFrame()).toBe(frame);
  });

  it("starts a tall cached document clipped too, not unclipped", () => {
    const first = render(<HtmlBlockPreview html="<p>tall</p>" />);
    post(inlineFrame(), { type: "height", height: 3000 });
    first.unmount();

    render(<HtmlBlockPreview html="<p>tall</p>" />);
    const clip = inlineFrame().closest<HTMLElement>("[data-collapsed]");
    expect(clip).not.toBeNull();
    expect(clip!.style.maxHeight).toBe("672px");
  });

  // Regression: re-authoring a block must restart measurement. The body used
  // to keep its measurement state across a content change, so a stale
  // `frozen` runaway guard ignored every report from the new document
  // forever, and stale `loaded`/`timedOut` could reveal it unmeasured.
  it("measures re-authored content again, starting clean", () => {
    const view = render(<HtmlBlockPreview html="<p>first</p>" />);
    const frame = inlineFrame();
    // Three equal steps trip the runaway guard, which pins the height and
    // ignores every further report — here at 400 forever.
    post(frame, { type: "height", height: 200 });
    post(frame, { type: "height", height: 300 });
    post(frame, { type: "height", height: 400 });
    post(frame, { type: "height", height: 500 });
    expect(body(frame).style.height).toBe("400px");

    view.rerender(<HtmlBlockPreview html="<p>second</p>" />);
    const next = inlineFrame();
    expect(next).not.toBe(frame);
    post(next, { type: "height", height: 250 });
    expect(body(next).style.height).toBe("250px");
  });
});

describe("HtmlBlockPreview — errors", () => {
  it("explains a script error in place and offers the source", () => {
    render(<HtmlBlockPreview html="<script>boom()</script>" />);
    post(inlineFrame(), { type: "error", message: "ReferenceError: boom is not defined", line: 1 });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The preview hit a script error");
    expect(alert.textContent).toContain("ReferenceError: boom is not defined (line 1)");

    fireEvent.click(screen.getByRole("button", { name: "View source" }));
    expect(screen.getByTestId("code-block-static").textContent).toBe("<script>boom()</script>");
  });
});

describe("HtmlBlockPreview — reload", () => {
  it("reloads only the requested frame and restarts height measurement after a script error", () => {
    render(
      <>
        <HtmlBlockPreview html="<p>first</p>" title="First" />
        <HtmlBlockPreview html="<p>second</p>" title="Second" />
      </>,
    );
    const frames = document.querySelectorAll("iframe");
    const first = frames[0]!;
    const second = frames[1]!;
    const block = first.closest('[data-dynamic-block="html"]') as HTMLElement;
    for (const height of [200, 300, 400, 500]) post(first, { type: "height", height });
    post(first, { type: "error", message: "Network unavailable" });
    expect(within(block).getByRole("alert").textContent).toContain("Network unavailable");
    const staleWindow = first.contentWindow;
    const srcDoc = first.getAttribute("srcdoc");

    fireEvent.click(within(block).getByRole("button", { name: "Reload" }));

    const fresh = block.querySelector("iframe")!;
    expect(fresh).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(second.isConnected).toBe(true);
    expect(fresh.getAttribute("srcdoc")).toBe(srcDoc);
    expect(fresh.getAttribute("sandbox")).toBe("allow-scripts");
    expect(within(block).queryByRole("alert")).toBeNull();
    expect(within(block).getByText("Rendering...")).toBeTruthy();
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        source: staleWindow,
        data: { [HTML_BLOCK_MESSAGE_KEY]: 1, type: "error", message: "Stale error" },
      }));
    });
    expect(within(block).queryByRole("alert")).toBeNull();
    post(fresh, { type: "height", height: 600 });
    expect(fresh.parentElement?.style.height).toBe("600px");
    expect(within(block).queryByText("Rendering...")).toBeNull();
  });

  // Regression: the height handed up to the frame decides the inline collapse,
  // so it must be re-reported after a reload — otherwise the collapse decision
  // would keep describing the document that was replaced.
  it("tracks the reloaded document with the collapse decision", () => {
    render(<HtmlBlockPreview html="<p>tall</p>" />);
    const clip = () => inlineFrame().closest<HTMLElement>("[data-collapsed]");

    post(inlineFrame(), { type: "height", height: 3000 });
    expect(clip()).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    // Unknown until the fresh document reports: the session cache holds the
    // collapse in place so the reload itself moves nothing.
    expect(clip()).not.toBeNull();
    post(inlineFrame(), { type: "height", height: 200 });
    expect(clip()).toBeNull();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(clip()).toBeNull();
    post(inlineFrame(), { type: "height", height: 3000 });
    expect(clip()).not.toBeNull();
    expect(clip()!.style.maxHeight).toBe("672px");
  });

  it("waits for the reloaded document before restarting the missing-bridge timeout", () => {
    vi.useFakeTimers();
    try {
      render(<HtmlBlockPreview html="<p>no bridge reports</p>" />);
      fireEvent.load(inlineFrame());
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByText("Rendering...")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.getByText("Rendering...")).toBeTruthy();
      fireEvent.load(inlineFrame());
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByText("Rendering...")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads inside the same enlarged surface and retains source selection on close", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const original = inlineFrame();
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    const source = screen.getByTestId("code-block-static");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    const dialog = screen.getByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Reload" }));

    expect(screen.getByRole("dialog")).toBe(dialog);
    const fresh = dialog.querySelector("iframe");
    expect(fresh).not.toBe(original);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(source.isConnected).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(inlineFrame()).toBe(fresh);
  });
});

describe("HtmlBlockPreview — fullscreen", () => {
  it("enlarges the loaded iframe without creating another document", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const original = inlineFrame();
    expect(document.querySelectorAll("iframe")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));

    const frames = document.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(original);
    expect(original.getAttribute("sandbox")).toBe("allow-scripts");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(original);
  });

  it("ignores enlarged viewport measurements and restores the inline height", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 264 });
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    post(frame, { type: "height", height: 972 });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(frame.parentElement?.style.height).toBe("264px");
  });

  it("reveals the loaded preview from source and restores source on close", () => {
    render(<HtmlBlockPreview html="<p>hi</p>" />);
    const frame = inlineFrame();
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    expect(screen.getByRole("dialog").querySelector("iframe")).toBe(frame);
    expect(frame.closest("[hidden]")).toBeNull();
    expect(frame.closest("[inert]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
  });

  it("keeps expanded source mounted and selected while enlarging the preview", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(900);
    render(<HtmlBlockPreview html={"<p>long source</p>\n".repeat(100)} />);
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    const source = screen.getByTestId("code-block-static");
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    expect(source.isConnected).toBe(true);
    expect(screen.getByRole("button", { name: "Preview" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.getByTestId("code-block-static")).toBe(source);
    expect(source.closest("[data-collapsed]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
  });

  // Regression: enlarging a collapsed tall block used to reserve the full
  // document height inline (and lift the clip), re-expanding the timeline for
  // as long as the dialog was open — the same total-height jump the reported
  // height exists to prevent. The in-place footprint must stay at the clamp;
  // the dialog fills its own box.
  it("reserves the collapsed inline height while enlarged", () => {
    render(<HtmlBlockPreview html="<p>tall</p>" />);
    const frame = inlineFrame();
    post(frame, { type: "height", height: 3000 });
    const clip = frame.closest<HTMLElement>("[data-collapsed]");
    expect(clip).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));

    const dialog = screen.getByRole("dialog");
    const reserved = dialog.parentElement as HTMLElement;
    expect(reserved.style.height).toBe("672px");
    expect(frame.closest("[data-collapsed]")).toBe(clip);
    expect(clip!.style.maxHeight).toBe("672px");
    // The enlarged surface fills its own box; closing restores the inline
    // layout, which keeps the document's full height under the clip.
    expect(frame.parentElement?.style.height).toBe("100%");
    expect(dialog.querySelector("iframe")).toBe(frame);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect((dialog.parentElement as HTMLElement).style.height).toBe("");
    expect(frame.closest("[data-collapsed]")).toBe(clip);
    expect(frame.parentElement?.style.height).toBe("3000px");
  });
});
