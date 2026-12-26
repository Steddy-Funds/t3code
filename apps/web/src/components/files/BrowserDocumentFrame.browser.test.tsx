import {
  COMPOSER_PANEL_META_CSP,
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";
import { PreviewPositionKey } from "./previewPosition";

const links = vi.hoisted(() => ({
  openLink: vi.fn(async () => undefined),
  openChangeRequestLink: vi.fn(() => false),
  openIssueLink: vi.fn(() => true),
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => links.openLink }));
vi.mock("~/lib/openPullRequestLink", () => ({
  useOpenChangeRequestLink: () => links.openChangeRequestLink,
}));
vi.mock("~/lib/openIssueLink", () => ({ useOpenIssueLink: () => links.openIssueLink }));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    ...DEFAULT_KEYBINDINGS,
    { key: "mod+shift+]", command: "thread.next" },
    { key: "mod+f", command: "preview.find", when: "previewFocus" },
    { key: "mod+f", command: "chat.find", when: "!previewFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

async function registerComposerPanel(
  html: string,
  options?: { readonly csp?: boolean },
): Promise<string> {
  const withCsp = options?.csp !== false;
  const response = await fetch("/__test-panel/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      html: injectHtmlRenderBootstrap(html, { composerPanel: withCsp }),
      ...(withCsp ? { csp: `${COMPOSER_PANEL_META_CSP}; sandbox allow-scripts` } : {}),
    }),
  });
  const { url } = (await response.json()) as { url: string };
  return url;
}

const composerPanelFrame = (outer: ReturnType<typeof page.getByTitle>, title: string) =>
  page.frameLocator(page.frameLocator(outer).getByTitle(title));

describe("HtmlRenderDocument", () => {
  it("focuses the fullscreen document and closes on an unhandled Escape", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body><script>
      parent.postMessage("Preview loaded", "*");
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || document.body.dataset.escaped) return;
        event.preventDefault();
        document.body.dataset.escaped = "true";
        parent.postMessage("Preview handled Escape", "*");
      });
    </script></body></html>`) + HTML_RENDER_ESCAPE_SCRIPT;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <HtmlRenderDialog
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={onClose}
      />,
    );

    const frame = page.getByRole("dialog").getByTitle("Report");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview loaded"));
    await expect.element(frame).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("reports the page's first height and ignores messages from other windows", async () => {
    using pageUrl = (() => {
      const page = `<script>parent.postMessage(${JSON.stringify(sizeChanged(321))}, "*");</script>`;
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    await using _screen = await render(
      <HtmlRenderDocument src={pageUrl.url} title="Report" onContentHeight={onContentHeight} />,
    );

    await vi.waitFor(() => expect(onContentHeight).toHaveBeenCalledWith(321));

    // Listeners run in registration order, so once this one sees the message the frame's has too.
    const delivered = new Promise<void>((resolve) =>
      window.addEventListener("message", () => resolve(), { once: true }),
    );
    window.postMessage(sizeChanged(999), "*");
    await delivered;
    expect(onContentHeight).toHaveBeenCalledTimes(1);
  });

  it("replays an app shortcut whose key a code shortcut shares", async () => {
    const mac = isMacPlatform(navigator.platform);
    // What the page's bootstrap reports for a mod+b the page left unused.
    const modB = {
      jsonrpc: "2.0",
      method: "t3/notifications/keydown",
      params: { key: "b", code: "KeyB", metaKey: mac, ctrlKey: !mac },
    };
    using pageUrl = (() => {
      const page = `<script>
        addEventListener("message", function (event) {
          if (event.data === "press") parent.postMessage(${JSON.stringify(modB)}, "*");
        });
        parent.postMessage(${JSON.stringify(sizeChanged(120))}, "*");
      </script>`;
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    const replayed = vi.fn();
    const keys = new AbortController();
    using _keys = { [Symbol.dispose]: () => keys.abort() };
    window.addEventListener("keydown", (event) => replayed(event.key, event.target), {
      signal: keys.signal,
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Keys"] { display: block; width: 300px; height: 120px; }`}</style>
        <HtmlRenderDocument src={pageUrl.url} title="Keys" onContentHeight={onContentHeight} />
      </>,
    );
    await vi.waitFor(() => expect(onContentHeight).toHaveBeenCalled());
    const frame = screen.getByTitle("Keys").element() as HTMLIFrameElement;

    // The frame replays keys only while it has the focus and the reader was just active.
    await userEvent.click(frame);
    await vi.waitFor(() => expect(document.activeElement).toBe(frame));
    frame.contentWindow?.postMessage("press", "*");

    await vi.waitFor(() => expect(replayed).toHaveBeenCalledWith("b", frame));
  });

  it("leaves desktop-only shortcuts with the page in a browser tab", async () => {
    using pageUrl = (() => {
      // The page reports back the shortcuts it was told to hand over.
      const page = `<script>
        addEventListener("message", function (event) {
          var data = event.data;
          if (data && data.method === "t3/notifications/shortcuts") {
            parent.postMessage({ handedOver: data.params.shortcuts }, "*");
          }
        });
      </script>`;
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const handedOver: Array<ReadonlyArray<{ key: string; altKey: boolean }>> = [];
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (Array.isArray(event.data?.handedOver)) handedOver.push(event.data.handedOver);
      },
      { signal: messages.signal },
    );
    await using _screen = await render(<HtmlRenderDocument src={pageUrl.url} title="Keys" />);

    await vi.waitFor(() => expect(handedOver.length).toBeGreaterThan(0));
    const takes = (key: string, altKey: boolean) =>
      handedOver.at(-1)?.some((shortcut) => shortcut.key === key && shortcut.altKey === altKey);
    expect(takes("b", false)).toBe(true);
    // Back and Forward on mod+alt+arrows and the mod+1 jumps run only in the desktop app.
    expect(takes("arrowleft", true)).toBe(false);
    expect(takes("1", false)).toBe(false);
  });

  it("opens a clicked image with the other images of its block in the viewer", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="50"><rect width="80" height="50" fill="${color}"/></svg>`,
      )}`;
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><div>${["Red", "Green", "Blue"]
        .map((name) => `<img alt="${name}" src="${swatch(name.toLowerCase())}">`)
        .join("")}</div></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(<HtmlRenderDocument src={src} title="Swatches" />);

    await page.frameLocator(screen.getByTitle("Swatches")).getByAltText("Green").click();

    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    await expect.element(viewer.getByAltText("Green")).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Next media" })).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Previous media" })).toBeVisible();
  });

  it("opens a clicked issue link beside the thread, as chat Markdown does", async () => {
    const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><a href="${issueUrl}">Issue #41939</a></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Links" threadRef={threadRef} />,
    );

    await page.frameLocator(screen.getByTitle("Links")).getByRole("link").click();

    // The frame tries the pull request handler first, then settles the click in the same call.
    await vi.waitFor(() => expect(links.openChangeRequestLink).toHaveBeenCalled());
    expect(links.openLink).not.toHaveBeenCalled();
    expect(links.openIssueLink).toHaveBeenCalledWith(
      expect.anything(),
      issueUrl,
      threadRef.environmentId,
    );
  });

  it("forwards Ctrl+Shift+] typed as } on a Japanese keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Loading</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) document.querySelector("p").textContent = "Ready";
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const forwarded = vi.fn();
    await using screen = await render(<HtmlRenderDocument src={src} title="Keys" />);
    const frame = screen.getByTitle("Keys");
    (frame.element() as HTMLIFrameElement).addEventListener("keydown", (event) =>
      forwarded(event.key),
    );

    await page.frameLocator(frame).getByText("Ready").click();
    // JIS types "}" on the Backslash key with Shift; ctrl (2) + shift (8).
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 10,
        key: "}",
        code: "Backslash",
        windowsVirtualKeyCode: 221,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("}"));
  });

  it("forwards Ctrl+F from a focused HTML render inside a thread pop-out", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Ready</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) parent.postMessage("shortcuts-received", "*");
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const popout = document.createElement("iframe");
    popout.title = "Pop-out";
    popout.style.cssText = "width: 400px; height: 300px; border: 0;";
    document.body.append(popout);
    using _popout = { [Symbol.dispose]: () => popout.remove() };
    const popoutWindow = popout.contentWindow;
    if (popoutWindow === null) throw new Error("expected pop-out iframe window");
    const receivedShortcuts = vi.fn();
    const onPopoutMessage = (event: MessageEvent) => {
      if (event.data === "shortcuts-received") receivedShortcuts();
    };
    popoutWindow.addEventListener("message", onPopoutMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onPopoutMessage),
    };
    const forwarded = vi.fn();
    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <HtmlRenderDocument src={src} title="Pop-out keys" />
        </OwnerWindowContext>,
        popoutWindow.document.body,
      ),
    );
    const renderFrame = popoutWindow.document.querySelector<HTMLIFrameElement>(
      'iframe[title="Pop-out keys"]',
    );
    if (renderFrame === null) throw new Error("expected HTML render iframe");
    renderFrame.addEventListener("keydown", (event) => forwarded(event.key));

    await vi.waitFor(() => expect(receivedShortcuts).toHaveBeenCalled());
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popoutBox = popout.getBoundingClientRect();
    const renderBox = renderFrame.getBoundingClientRect();
    const clickX = outer.left + popoutBox.left + renderBox.left + 20;
    const clickY = outer.top + popoutBox.top + renderBox.top + 20;
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: clickX,
        y: clickY,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(popoutWindow.document.activeElement).toBe(renderFrame));
    // Ctrl (2); as by default, mod+f is bound to both chat.find and preview.find.
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 2,
        key: "f",
        code: "KeyF",
        windowsVirtualKeyCode: 70,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("f"));
  });

  it("opens the visible image beneath opacity-zero stacked images", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      .stage { position: relative; width: 80px; height: 80px; }
      .stage > img, .stage > div { position: absolute; inset: 0; width: 80px; height: 80px; }
      .slide { opacity: 0; }
      .slide.on { opacity: 1; }
      .slide img { width: 80px; height: 80px; }
    </style></head><body>
      <div id="wrapped" class="stage">
        <div class="slide on"><img alt="Riviera" src="${swatch("#1b7a8c")}"></div>
        <div class="slide"><img alt="Hidden" src="${swatch("#333333")}"></div>
      </div>
      <div id="mutating" class="stage">
        <img alt="Underneath" src="${swatch("#2d6a4f")}">
        <img id="fader" alt="Top" src="${swatch("#d97706")}">
      </div>
      <script>
        document.getElementById("fader").addEventListener("click", (event) => {
          event.currentTarget.style.opacity = "0";
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Gallery" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Gallery"));
    await frame.getByAltText("Hidden").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Riviera" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Close image preview" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await frame.getByAltText("Top").click();
    await expect.element(page.getByRole("dialog").getByRole("img", { name: "Top" })).toBeVisible();
  });

  it("leaves images the page zooms in place to the page", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      img { display: block; width: 40px; height: 40px; }
      #eased { transition: transform 1s 200ms; }
      #eased.zoomed { transform: scale(2); }
      #faded { transition: filter 1s; }
      #faded.selected { filter: brightness(0.5); }
    </style></head><body>
      <img id="resized" alt="Resized" src="${swatch("#1b7a8c")}">
      <img id="eased" alt="Eased" src="${swatch("#d97706")}">
      <img id="faded" alt="Faded" src="${swatch("#2d6a4f")}">
      <script>
        document.getElementById("resized").addEventListener("click", (event) => {
          event.currentTarget.style.width = "80px";
          parent.postMessage("zoomed resized", "*");
        });
        document.getElementById("eased").addEventListener("click", (event) => {
          event.currentTarget.classList.add("zoomed");
          parent.postMessage("zoomed eased", "*");
        });
        document.getElementById("faded").addEventListener("click", (event) => {
          event.currentTarget.classList.add("selected");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Zoom" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Zoom"));
    await frame.getByAltText("Resized").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed resized"));
    await frame.getByAltText("Eased").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed eased"));
    await frame.getByAltText("Faded").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Faded" }))
      .toBeVisible();
  });

  it("blocks panel fills without a real click, script clicks, forged messages, and nested frames", async () => {
    links.openLink.mockClear();
    links.openIssueLink.mockClear();
    links.openChangeRequestLink.mockClear();
    const onComposerFill = vi.fn();
    const replayed = vi.fn();
    const keys = new AbortController();
    using _keys = { [Symbol.dispose]: () => keys.abort() };
    window.addEventListener("keydown", (event) => replayed(event.key), { signal: keys.signal });
    const swatch = `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#1b7a8c"/></svg>`,
    )}`;
    const nestedSrcdoc =
      `<!doctype html><html><body style="margin:0"><button id="inner" type="button" style="width:120px;height:40px">Inner</button><script>
      const send = (text) => {
        const msg = { jsonrpc: "2.0", method: "t3/notifications/composer-fill", params: { text } };
        parent.parent.postMessage(msg, "*");
        parent.parent.parent.postMessage(msg, "*");
        top.postMessage(msg, "*");
      };
      send("nested-on-load");
      document.getElementById("inner").addEventListener("click", () => {
        send("nested-clicked");
        parent.postMessage({ type: "nested-done" }, "*");
      });
    </script></body></html>`.replaceAll('"', "&quot;");
    const src = await registerComposerPanel(
      `<!doctype html><html><body style="margin:0">
      <iframe id="nested" title="Nested" srcdoc="${nestedSrcdoc}" style="display:block;width:120px;height:40px;border:0"></iframe>
      <button id="real" type="button">Pick 1x A100</button>
      <button id="forged" type="button">Forged actions</button>
      <button id="script-btn" type="button">Script button</button>
      <script>
        const signal = (type) => parent.parent.postMessage({ type }, "*");
        const rawFill = (text) =>
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/composer-fill", params: { text } }, "*");
        window.t3Fill("load-via-helper");
        rawFill("load-via-postMessage");
        document.getElementById("script-btn").addEventListener("click", () => {
          window.t3Fill("script-click-helper");
          rawFill("script-click-raw");
        });
        document.getElementById("script-btn").focus();
        document.getElementById("script-btn").click();
        document.getElementById("real").addEventListener("click", () => {
          window.t3Fill("Run on 1x A100 ($75) tonight.");
        });
        document.getElementById("forged").addEventListener("click", () => {
          parent.postMessage({ jsonrpc: "2.0", id: "1", method: "ui/open-link", params: { url: "https://example.com" } }, "*");
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/open-image", params: { src: ${JSON.stringify(swatch)}, name: "Swatch" } }, "*");
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/keydown", params: { key: "Enter", code: "Enter" } }, "*");
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/composer-fill", params: { text: "bad\\0null" } }, "*");
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/composer-fill", params: { text: 123 } }, "*");
          parent.postMessage("fill in: raw-string", "*");
          signal("done-forged");
        });
        window.addEventListener("message", (event) => {
          if (event.data?.type === "nested-done") {
            signal("nested-done");
          }
          if (event.data === "post-after-blur") {
            document.getElementById("script-btn").focus();
            rawFill("after-blur");
            signal("done-blur");
          }
        });
        signal("panel-ready");
      </script>
    </body></html>`,
      { csp: false },
    );
    const signals: string[] = [];
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data?.type === "string") signals.push(event.data.type);
    };
    window.addEventListener("message", onMessage);
    using _messages = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    await using screen = await render(
      <>
        <HtmlRenderDocument
          src={src}
          title="Schedule panel"
          className="h-44 w-80"
          onComposerFill={onComposerFill}
        />
        <textarea aria-label="Composer" />
      </>,
    );

    await vi.waitFor(() => expect(signals).toContain("panel-ready"));
    expect(onComposerFill).not.toHaveBeenCalled();

    const iframeEl = screen.getByTitle("Schedule panel").element() as HTMLIFrameElement;
    expect(iframeEl.sandbox.contains("allow-forms")).toBe(false);
    expect(iframeEl.referrerPolicy).toBe("no-referrer");
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const box = iframeEl.getBoundingClientRect();
    const innerX = outer.left + box.left + 40;
    const innerY = outer.top + box.top + 24;
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: innerX,
        y: innerY,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(signals).toContain("nested-done"));
    expect(onComposerFill).not.toHaveBeenCalled();

    const frame = composerPanelFrame(screen.getByTitle("Schedule panel"), "Schedule panel");
    await frame.getByRole("button", { name: "Forged actions" }).click();
    await vi.waitFor(() => expect(signals).toContain("done-forged"));
    expect(onComposerFill).not.toHaveBeenCalled();
    expect(links.openLink).not.toHaveBeenCalled();
    expect(replayed).not.toHaveBeenCalled();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await frame.getByRole("button", { name: "Pick 1x A100" }).click();
    await vi.waitFor(() =>
      expect(onComposerFill).toHaveBeenCalledWith("Run on 1x A100 ($\u206075) tonight."),
    );
    expect(onComposerFill).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
    iframeEl.contentWindow?.frames[0]?.postMessage("post-after-blur", "*");
    await vi.waitFor(() => expect(signals).toContain("done-blur"));
    expect(onComposerFill).toHaveBeenCalledTimes(1);
  });

  it("opens a part only for the focused card, never from a nested or inactive page", async () => {
    const comment = vi.fn();
    const html = injectHtmlRenderBootstrap(`<!doctype html><body>
      <section data-comment="header"><span>Cart totals</span></section>
      <a data-comment="link" href="https://example.org/">Tax rate</a>
      <button id="script">Try script</button>
      <iframe title="Child" srcdoc="<script>onmessage = e => {
        parent.parent.postMessage(e.data, '*'); parent.parent.postMessage('nested', '*');
      }</script>"></iframe>
      <script>
        const message = {jsonrpc:'2.0', method:'t3/notifications/comment-part', params:{part:'forged'}};
        parent.postMessage(message, '*');
        parent.postMessage('ready', '*');
        document.querySelector('button').onclick = () => {
          document.querySelector('section').click();
          parent.postMessage({...message, params:{part:'x', quote:42}}, '*');
          frames[0].postMessage(message, '*');
        };
        onmessage = e => {
          if (e.data !== 'try-after-blur') return;
          document.querySelector('button').focus();
          parent.postMessage(message, '*');
          parent.postMessage('after-blur', '*');
        };
      </script>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const signals: string[] = [];
    const listener = (event: MessageEvent) => {
      if (typeof event.data === "string") signals.push(event.data);
    };
    window.addEventListener("message", listener);
    using _messages = { [Symbol.dispose]: () => window.removeEventListener("message", listener) };
    await using screen = await render(
      <>
        <HtmlRenderDocument src={src} title="Checkout" onCommentPart={comment} />
        <textarea aria-label="Reply" />
      </>,
    );
    const card = screen.getByTitle("Checkout");
    const frame = page.frameLocator(card);
    await vi.waitFor(() => expect(signals).toContain("ready"));
    expect(comment).not.toHaveBeenCalled();
    await frame.getByRole("button", { name: "Try script" }).click();
    await vi.waitFor(() => expect(signals).toContain("nested"));
    expect(comment).not.toHaveBeenCalled();
    await frame.getByText("Cart totals").click();
    await vi.waitFor(() =>
      expect(comment).toHaveBeenCalledWith({ part: "header", quote: "Cart totals" }),
    );
    await frame.getByText("Tax rate").click();
    await vi.waitFor(() =>
      expect(comment).toHaveBeenCalledWith({ part: "link", quote: "Tax rate" }),
    );
    await screen.getByRole("textbox").click();
    (card.element() as HTMLIFrameElement).contentWindow?.postMessage("try-after-blur", "*");
    await vi.waitFor(() => expect(signals).toContain("after-blur"));
    expect(comment).toHaveBeenCalledTimes(2);
  });
});

const scrollIntoViewPage = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
  .fill { height: 1400px; }
  .panel { height: 200px; overflow: auto; }
  .card { height: 100px; overflow: hidden; }
  .gap { height: 600px; }
  .card .gap { height: 300px; }
</style></head><body>
  <nav id="top">Index</nav>
  <div class="fill"></div>
  <div class="panel" id="panel"><div class="gap"></div>
    <div class="card" id="card"><div class="gap"></div><p id="deep">Deep</p></div>
  </div>
<script>
  addEventListener("message", function(event) {
    if (event.data?.type !== "scroll-into-view") return;
    document.getElementById(event.data.id).scrollIntoView({ block: "nearest" });
    parent.postMessage({
      type: "scrolled",
      id: event.data.id,
      card: document.getElementById("card").scrollTop,
      panel: document.getElementById("panel").scrollTop,
      page: document.scrollingElement.scrollTop,
    }, "*");
  });
</script></body></html>`);

// Inline chat frames are fitted and contained; the expanded view keeps native scrolling, since
// its dialog scroller is how the page's own navigation reaches a section.
it.each([{ name: "a fitted inline frame", containScroll: true, fitted: true }])(
  "scrolls only what it should when a page script scrolls into view in $name",
  async (frameCase) => {
    const src = URL.createObjectURL(new Blob([scrollIntoViewPage], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
    const scrolled = vi.fn();
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "scrolled") scrolled(event.data);
      },
      { signal: messages.signal },
    );
    const contentHeight = vi.fn((height: number) => {
      if (frameCase.fitted) scroller.style.setProperty("--content-height", `${height}px`);
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Index"] {
        display: block; width: 100%; height: var(--content-height, 300px); border: 0;
      }`}</style>
        <div style={{ height: 600 }} />
        <HtmlRenderDocument
          src={src}
          title="Index"
          containScroll={frameCase.containScroll}
          onContentHeight={contentHeight}
        />
        <div style={{ height: 100 }} />
      </>,
      { container: scroller },
    );

    const frame = screen.getByTitle("Index").element() as HTMLIFrameElement;
    await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
    if (frameCase.fitted) {
      await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
    }
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = scroller.scrollTop;

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "deep" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "deep" })),
    );
    const deep = scrolled.mock.lastCall?.[0];
    // Every scroller inside the page moves, as the browser would: the clipped card, its panel,
    // and in a capped frame the page itself.
    expect(deep.card).toBeGreaterThan(0);
    expect(deep.panel).toBeGreaterThan(0);
    if (!frameCase.fitted) expect(deep.page).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(scrollTop);

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "top" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "top" })),
    );
    if (frameCase.containScroll) expect(scroller.scrollTop).toBe(scrollTop);
    else expect(scroller.scrollTop).toBeLessThan(scrollTop);
  },
);

describe("BrowserDocumentFrame", () => {
  it("opens the next revision where the reader left the page", async () => {
    // The first page scrolls itself, as a reader would; the second is served without scrolling.
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(screen.container.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });

  it("reopens a page where the reader left it after switching threads", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second, other] = pages.urls as [string, string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    // Each visit mints a new URL, so only the preview's position key identifies the file.
    const frame = (positionKey: string, src: string) => (
      <PreviewPositionKey key={src} value={positionKey}>
        <div className="flex h-75 w-100 flex-col">
          <BrowserDocumentFrame
            src={src}
            title="Report"
            pdf={false}
            documentKey={`${src}:1`}
            documentId={src}
          />
        </div>
      </PreviewPositionKey>
    );
    await using screen = await render(frame("thread-a:report.html", first));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("thread-b:report.html", other));
    const iframe = () => screen.container.querySelector("iframe")!;
    await vi.waitFor(() => expect(iframe().src).toBe(other));
    await screen.rerender(frame("thread-a:report.html", second));
    await vi.waitFor(() => expect(iframe().src).toBe(second));
    const shown = iframe().contentWindow;
    await vi.waitFor(() =>
      expect(
        reports.filter((report) => report.source === shown).map((report) => report.y),
        "the reopened page started from the top",
      ).toContain(1200),
    );
  });

  it("opens the next revision where the reader left the page in a thread pop-out", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const popoutWindow = window.open("about:blank", "", "popup,width=400,height=300");
    if (popoutWindow === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    popoutWindow.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onMessage),
    };
    const frame = (revision: string, src: string) =>
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <div
            style={{ display: "flex", flexDirection: "column", height: "300px", width: "400px" }}
          >
            <BrowserDocumentFrame
              src={src}
              title="Report"
              pdf={false}
              documentKey={`report:${revision}`}
              documentId="report"
            />
          </div>
        </OwnerWindowContext>,
        popoutWindow.document.body,
      );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(popoutWindow.document.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });

  it("keeps composer panel keyboard fills working after clicking in and moving the pointer off", async () => {
    const src = await registerComposerPanel(`<!doctype html><html><body>
      <button id="first" type="button">First</button>
      <button id="second" type="button" onclick="window.t3Fill('Chosen option')">Second</button>
    </body></html>`);
    const onComposerFill = vi.fn();
    await using screen = await render(
      <>
        <style>{`iframe[title="Panel"] { display: block; width: 300px; height: 120px; }`}</style>
        <button type="button">Outside</button>
        <HtmlRenderDocument src={src} title="Panel" onComposerFill={onComposerFill} />
      </>,
    );

    const panel = composerPanelFrame(screen.getByTitle("Panel"), "Panel");
    await panel.getByRole("button", { name: "First" }).click();
    await userEvent.hover(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Tab}{Enter}");

    await vi.waitFor(() => expect(onComposerFill).toHaveBeenCalledWith("Chosen option"));
  });

  it("reports a load error and ignores fills if a composer panel navigates to a second document", async () => {
    const firstSrc = await registerComposerPanel(`<!doctype html><html><body>
      <button id="go" type="button">Navigate</button>
      <script>
        if (location.search === "?second=1") {
          window.t3Fill("After navigation");
        } else {
          document.getElementById("go").addEventListener("click", () => {
            location.replace(location.pathname + "?second=1");
          });
        }
      </script>
    </body></html>`);
    const onComposerFill = vi.fn();
    const onLoadError = vi.fn();
    await using screen = await render(
      <>
        <style>{`iframe[title="Panel"] { display: block; width: 300px; height: 120px; }`}</style>
        <HtmlRenderDocument
          src={firstSrc}
          title="Panel"
          onComposerFill={onComposerFill}
          onLoadError={onLoadError}
        />
      </>,
    );

    const panel = composerPanelFrame(screen.getByTitle("Panel"), "Panel");
    await panel.getByRole("button", { name: "Navigate" }).click();
    await vi.waitFor(() => expect(onLoadError).toHaveBeenCalledOnce());
    expect(onComposerFill).not.toHaveBeenCalled();
  });

  it("keeps a composer panel from requesting a 204 route or a hanging document", async () => {
    const readHits = async () => {
      const response = await fetch("/__test-panel/hits");
      return (await response.json()) as { hits204: number; hitsHanging: number };
    };

    await fetch("/__test-panel/reset", { method: "POST" });
    const src204 = await registerComposerPanel(`<!doctype html><html><body>
      <button id="go" type="button" onclick="location.href='/__test-panel/204'">Go 204</button>
      <button id="fill" type="button" onclick="window.t3Fill('After 204')">Fill</button>
    </body></html>`);
    const onFill204 = vi.fn();
    const onError204 = vi.fn();
    {
      await using screen = await render(
        <>
          <style>{`iframe[title="Panel 204"] { display: block; width: 300px; height: 120px; }`}</style>
          <HtmlRenderDocument
            src={src204}
            title="Panel 204"
            onComposerFill={onFill204}
            onLoadError={onError204}
          />
        </>,
      );
      const panel = composerPanelFrame(screen.getByTitle("Panel 204"), "Panel 204");
      await panel.getByRole("button", { name: "Go 204" }).click();
      await vi.waitFor(() => expect(onError204).toHaveBeenCalledOnce());
    }
    expect((await readHits()).hits204).toBe(0);
    expect(onFill204).not.toHaveBeenCalled();

    await fetch("/__test-panel/reset", { method: "POST" });
    const srcHanging = await registerComposerPanel(`<!doctype html><html><body>
      <button id="go" type="button" onclick="location.href='/__test-panel/hanging'">Go hanging</button>
    </body></html>`);
    const onFillHanging = vi.fn();
    const onErrorHanging = vi.fn();
    {
      await using screen = await render(
        <>
          <style>{`iframe[title="Panel hanging"] { display: block; width: 300px; height: 120px; }`}</style>
          <HtmlRenderDocument
            src={srcHanging}
            title="Panel hanging"
            onComposerFill={onFillHanging}
            onLoadError={onErrorHanging}
          />
        </>,
      );
      const panel = composerPanelFrame(screen.getByTitle("Panel hanging"), "Panel hanging");
      await panel.getByRole("button", { name: "Go hanging" }).click();
      await vi.waitFor(() => expect(onErrorHanging).toHaveBeenCalledOnce());
    }
    expect((await readHits()).hitsHanging).toBe(0);
    expect(onFillHanging).not.toHaveBeenCalled();
  });

  it("does not send UDP STUN packets from a composer panel", async () => {
    const startResponse = await fetch("/__test-panel/stun/start", { method: "POST" });
    const stun = (await startResponse.json()) as { id: string; port: number };
    await using _stun = {
      [Symbol.asyncDispose]: async () => {
        await fetch(`/__test-panel/stun/${stun.id}/stop`, { method: "POST" });
      },
    };
    const url = await registerComposerPanel(`<!doctype html><html><body>
      <button id="probe" type="button">Probe RTC</button>
      <script>
        document.getElementById("probe").addEventListener("click", async () => {
          let direct = "blocked";
          try {
            const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${stun.port}" }] });
            pc.createDataChannel("d");
            await pc.setLocalDescription(await pc.createOffer());
            direct = "opened";
          } catch {}
          let nested = "blocked";
          try {
            const child = document.createElement("iframe");
            document.body.append(child);
            const Ctor = child.contentWindow.RTCPeerConnection;
            const pc = new Ctor({ iceServers: [{ urls: "stun:127.0.0.1:${stun.port}" }] });
            pc.createDataChannel("d");
            await pc.setLocalDescription(await pc.createOffer());
            nested = "opened";
          } catch {}
          window.t3Fill(direct + ":" + nested);
        });
      </script>
    </body></html>`);
    const onComposerFill = vi.fn();
    await using screen = await render(
      <>
        <style>{`iframe[title="Panel RTC"] { display: block; width: 300px; height: 120px; }`}</style>
        <HtmlRenderDocument src={url} title="Panel RTC" onComposerFill={onComposerFill} />
      </>,
    );
    const panel = composerPanelFrame(screen.getByTitle("Panel RTC"), "Panel RTC");
    await panel.getByRole("button", { name: "Probe RTC" }).click();
    await vi.waitFor(() => expect(onComposerFill).toHaveBeenCalledWith("blocked:blocked"));
    const packetsResponse = await fetch(`/__test-panel/stun/${stun.id}`);
    const { packets } = (await packetsResponse.json()) as { packets: number };
    expect(packets).toBe(0);
  });
});
