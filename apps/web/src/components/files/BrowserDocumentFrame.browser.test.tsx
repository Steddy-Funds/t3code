import {
  COMPOSER_PANEL_META_CSP,
  asksForFileWindow,
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_STILL_CLEAN_SCRIPT,
  HTML_RENDER_STILL_POLICY,
  HTML_RENDER_STILL_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ComponentProps } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useFramedPage, useStillFramedPages } from "~/hooks/useFramedPage";
import { drawFileStill } from "~/lib/fileStill";
import { holdPagesStill } from "~/lib/framedPages";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { noticeDroppedTyping } from "~/lib/typingPlace";
import { registerCommands } from "~/shortcuts/dispatcher";
import { fakeTimers, render, stubGlobal } from "../../../test/render";

import { shouldRefocusComposerOnWindowFocus } from "../ChatView.logic";
import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { useExpandedImages } from "../chat/useExpandedImages";
import { SecretInput } from "../settings/SecretInput";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";
import { FramedPage } from "./FramedPage";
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
vi.mock(import("~/assets/longLivedAssetUrls"), async (original) => ({
  ...(await original()),
  useLongLivedAssetUrl: (_environmentId, resource) => ({
    _tag: "Success",
    url: resource._tag === "attachment" ? resource.attachmentId : "",
    expiresAt: Date.now() + 3_600_000,
  }),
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

function PageWithImages(props: { readonly src: string; readonly title: string }) {
  const { expandImages, expandedImages } = useExpandedImages();
  return (
    <>
      <HtmlRenderDocument {...props} className="h-72 w-60" onExpandImages={expandImages} />
      {expandedImages}
    </>
  );
}

function OpenablePage(props: Omit<ComponentProps<typeof HtmlRenderDocument>, "frameRef">) {
  const page = useFramedPage();
  return (
    <FramedPage page={page} title={props.title} still={null} className={props.className ?? ""}>
      <HtmlRenderDocument {...props} frameRef={page.frameRef} className="block size-full" />
    </FramedPage>
  );
}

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
    await vi.waitFor(() =>
      expect(frame.element().checkVisibility({ opacityProperty: true })).toBe(true),
    );
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("keeps the fullscreen page running while the reader zooms", async () => {
    const src = URL.createObjectURL(new Blob(["<p>Report</p>"], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using _screen = await render(
      <HtmlRenderDialog
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={() => undefined}
      />,
    );
    const dialog = page.getByRole("dialog");
    const opened = await vi.waitFor(
      () => dialog.element().querySelector(LIVE_PAGE) ?? expect.fail("No page yet."),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Zoom in" }));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(dialog.getByRole("button", { name: "Reset zoom" }))
      .toHaveTextContent("150%");
    expect(dialog.element().querySelector(LIVE_PAGE)).toBe(opened);
    await userEvent.click(dialog.getByText("Report", { exact: true }).last());
    expect(dialog.element().querySelector(LIVE_PAGE)).toBeNull();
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
    await using screen = await render(<PageWithImages src={src} title="Swatches" />);

    await page.frameLocator(screen.getByTitle("Swatches")).getByAltText("Green").click();

    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    await expect.element(viewer.getByAltText("Green")).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Next media" })).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Previous media" })).toBeVisible();
  });

  it("keeps the chat in place until the picture viewer closes", async () => {
    const html = injectHtmlRenderBootstrap(
      '<!doctype html><html><body><img alt="Chart" width="80" height="50" src="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2280%22 height=%2250%22/>"></body></html>',
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onOpenChange = vi.fn();
    await using screen = await render(
      <HtmlRenderFrame
        environmentId={EnvironmentId.make("local")}
        htmlRender={{ attachmentId: src, title: "Report", height: 200 }}
        threadRef={undefined}
        onOpenChange={onOpenChange}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Open Report" }));
    await page.frameLocator(screen.getByTitle("Report")).getByAltText("Chart").click();

    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    await expect.element(viewer.getByAltText("Chart")).toBeVisible();
    await vi.waitFor(() => expect(screen.container.querySelector(LIVE_PAGE)).toBeNull());
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onOpenChange).toHaveBeenLastCalledWith(false));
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
    await using screen = await render(<PageWithImages src={src} title="Gallery" />);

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
    await using screen = await render(<PageWithImages src={src} title="Zoom" />);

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
        <OpenablePage
          src={src}
          title="Schedule panel"
          className="h-44 w-80"
          onComposerFill={(text) => onComposerFill(text)}
        />
        <textarea aria-label="Composer" />
      </>,
    );

    expect(signals).toEqual([]);
    await screen.getByRole("button", { name: "Open Schedule panel" }).click();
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
      expect(onComposerFill).toHaveBeenCalledWith("Run on 1x A100 ($75) tonight."),
    );
    expect(onComposerFill).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("textbox", { name: "Composer" }));
    expect(iframeEl.isConnected).toBe(false);
    expect(onComposerFill).toHaveBeenCalledTimes(1);
  });

  it("opens a part only for the open card, never from a script click or a nested page", async () => {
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
        document.querySelector('button').onclick = () => {
          document.querySelector('section').click();
          parent.postMessage({...message, params:{part:'x', quote:42}}, '*');
          frames[0].postMessage(message, '*');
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
        <OpenablePage src={src} title="Checkout" className="h-72 w-80" onCommentPart={comment} />
        <textarea aria-label="Reply" />
      </>,
    );
    await screen.getByRole("button", { name: "Open Checkout" }).click();
    const card = screen.getByTitle("Checkout");
    const frame = page.frameLocator(card);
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
    expect(card.query()).toBeNull();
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

const LIVE_PAGE = "iframe[sandbox~=allow-forms]";

function openFile(container: ParentNode) {
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Open Report"]');
  (button ?? expect.fail("There is nothing to open.")).click();
}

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
    const iframes = () =>
      Array.from(screen.container.querySelectorAll<HTMLIFrameElement>(LIVE_PAGE));
    openFile(screen.container);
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
    openFile(screen.container);
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("thread-b:report.html", other));
    await screen.rerender(frame("thread-a:report.html", second));
    openFile(screen.container);
    const iframe = screen.container.querySelector<HTMLIFrameElement>(LIVE_PAGE)!;
    expect(iframe.src).toBe(second);
    const shown = iframe.contentWindow;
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
    const popoutWindow = window.open("about:blank", "", "popup,width=400,height=900");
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
    const iframes = () =>
      Array.from(popoutWindow.document.querySelectorAll<HTMLIFrameElement>(LIVE_PAGE));
    openFile(popoutWindow.document);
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
    const onComposerFill = vi.fn(() => true).mockReturnValueOnce(false);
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
    await userEvent.keyboard("{Tab}{Enter}{Enter}{Enter}");

    const pick = (isFirstOfPage: boolean) => ["Chosen option", { isFirstOfPage }];
    await vi.waitFor(() =>
      expect(onComposerFill.mock.calls).toEqual([pick(true), pick(true), pick(false)]),
    );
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
        <HtmlRenderDocument
          src={url}
          title="Panel RTC"
          onComposerFill={(text) => onComposerFill(text)}
        />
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

describe("an agent's page in the chat", () => {
  const FORM = '<input aria-label="First"><input aria-label="Second"><button>Send</button>';
  const WITHOUT_TIMERS = "<script>setTimeout = () => 0;</script>";
  const REPORT_KEYS = `<script>
    addEventListener("keydown", (event) => parent.postMessage({ typed: event.key }, "*"));
    parent.postMessage({ typed: "ran" }, "*");
  </script>`;
  function SecretCard() {
    useStillFramedPages(true);
    return <SecretInput aria-label="Key" value="" onCommit={() => undefined} />;
  }

  function PageWithPicture(props: {
    readonly src: string;
    readonly picture?: string;
    readonly prepare?: () => Promise<boolean>;
  }) {
    const framed = useFramedPage();
    const still = props.picture
      ? { src: props.picture, height: 200, appearance: "dark" as const }
      : null;
    return (
      <FramedPage
        page={framed}
        title="Report"
        still={still}
        className="size-full"
        {...(props.prepare ? { prepare: props.prepare } : {})}
      >
        <HtmlRenderDocument frameRef={framed.frameRef} src={props.src} title="Report" />
      </FramedPage>
    );
  }

  async function openChat(
    script: string,
    options: {
      readonly file?: boolean;
      readonly picture?: string;
      readonly prepare?: () => Promise<boolean>;
    } = {},
  ) {
    await using stack = new AsyncDisposableStack();
    const src = URL.createObjectURL(new Blob([FORM + script], { type: "text/html" }));
    stack.defer(() => URL.revokeObjectURL(src));
    const picture =
      options.picture && URL.createObjectURL(new Blob([options.picture], { type: "text/html" }));
    if (picture) stack.defer(() => URL.revokeObjectURL(picture));
    const typedInPage: Array<string> = [];
    const liveOnFocus = vi.fn<(isLive: boolean) => void>();
    const listener = stack.adopt(new AbortController(), (controller) => controller.abort());
    window.addEventListener(
      "message",
      (event) => event.data.typed && typedInPage.push(event.data.typed),
      {
        signal: listener.signal,
      },
    );
    const chat = (secretCard: boolean) => (
      <>
        <textarea aria-label="Message" />
        <div className="flex h-50 w-100">
          {picture || options.prepare ? (
            <PageWithPicture src={src} {...options} {...(picture ? { picture } : {})} />
          ) : (
            <BrowserDocumentFrame
              src={src}
              title="Report"
              pdf={false}
              documentKey="report"
              htmlRender={options.file !== true}
            />
          )}
        </div>
        <button
          onFocus={(event) =>
            liveOnFocus(event.currentTarget.ownerDocument.querySelector(LIVE_PAGE) !== null)
          }
        >
          After
        </button>
        {secretCard ? <SecretCard /> : null}
      </>
    );
    const screen = stack.use(await render(chat(false)));
    const moved = stack.move();
    return {
      typedInPage,
      liveOnFocus,
      message: screen.getByRole("textbox", { name: "Message" }),
      open: screen.getByRole("button", { name: "Open Report" }),
      after: screen.getByRole("button", { name: "After" }),
      key: screen.getByRole("textbox", { name: "Key" }),
      still: screen.getByTitle("Report"),
      isLive: () => screen.container.querySelector(LIVE_PAGE) !== null,
      isShown: () =>
        screen.container.querySelector(LIVE_PAGE)?.checkVisibility({ opacityProperty: true }),
      askForSecret: () => screen.rerender(chat(true)),
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  }

  it("runs once the reader clicks into it", async () => {
    await using chat = await openChat(REPORT_KEYS);
    await userEvent.click(chat.message);
    await userEvent.keyboard("one");
    expect(chat.isLive()).toBe(false);
    expect(chat.typedInPage).toEqual([]);

    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(chat.isShown()).toBe(true));
    await userEvent.keyboard("k");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "k"]));
    await expect.element(chat.message).toHaveValue("one");
  });

  it("lets Tab through its form and out of it, and is a copy again after", async () => {
    await using chat = await openChat(REPORT_KEYS);
    await userEvent.click(chat.message);
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(chat.isShown()).toBe(true));
    await userEvent.keyboard("{Tab}a{Tab}b{Tab}{Tab}");
    await expect.element(chat.after).toHaveFocus();
    expect(chat.liveOnFocus).toHaveBeenCalledExactlyOnceWith(false);
    expect(chat.typedInPage.filter((key) => key.length === 1)).toEqual(["a", "b"]);
    expect(chat.isLive()).toBe(false);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    await vi.waitFor(() => expect(chat.isLive()).toBe(true));
  });

  it.each([
    ["before the reader leaves the window", false],
    ["while the reader is in another window", true],
  ])("stays a copy when a dialog closes %s", async (_when, isAway) => {
    const chat = (dialog: boolean) => (
      <>
        <div tabIndex={-1}>
          <p>Message</p>
          <div className="flex h-50 w-100">
            <PageWithPicture src="about:blank" prepare={async () => true} />
          </div>
        </div>
        <Dialog open={dialog}>
          <DialogPopup>
            <DialogTitle>Question</DialogTitle>
            <input aria-label="Answer" />
          </DialogPopup>
        </Dialog>
      </>
    );
    await using screen = await render(chat(false));
    await userEvent.click(screen.getByText("Message"));
    await screen.rerender(chat(true));
    await userEvent.fill(screen.getByRole("textbox", { name: "Answer" }), "yes");
    await userEvent.keyboard("{Enter}");
    const cover = screen.getByRole("button", { name: "Open Report" });
    const closeDialog = async () => {
      await screen.rerender(chat(false));
      await expect.element(cover).toHaveFocus();
    };
    if (!isAway) await closeDialog();
    using _away = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    {
      using _timers = fakeTimers();
      window.dispatchEvent(new Event("blur"));
      vi.runAllTimers();
    }
    if (isAway) await closeDialog();
    {
      using _timers = fakeTimers();
      window.dispatchEvent(new Event("focus"));
      cover.element().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      vi.runAllTimers();
    }
    await userEvent.keyboard("on we go{Enter}");
    expect(screen.container.querySelector(LIVE_PAGE)).toBeNull();
    await userEvent.click(cover);
    await vi.waitFor(() => expect(screen.container.querySelector(LIVE_PAGE)).not.toBeNull());
  });

  it("is a copy again once its part of the window is set aside", async () => {
    await using chat = await openChat("");
    await userEvent.click(chat.open);
    expect(chat.isLive()).toBe(true);
    chat.message.element().parentElement!.inert = true;
    await vi.waitFor(() => expect(chat.isLive()).toBe(false));
  });

  it("isn't there while a secret is asked for", async () => {
    await using chat = await openChat("");
    await userEvent.click(chat.open);
    expect(chat.isLive()).toBe(true);
    await chat.askForSecret();
    expect(chat.isLive()).toBe(false);
    await userEvent.click(chat.open);
    expect(chat.isLive()).toBe(false);
  });

  it("is a copy again once the reader clicks elsewhere", async () => {
    await using chat = await openChat("");
    await userEvent.click(chat.open);
    expect(chat.isLive()).toBe(true);
    await userEvent.click(chat.message);
    expect(chat.isLive()).toBe(false);
    await userEvent.keyboard("one");
    await expect.element(chat.message).toHaveValue("one");
  });

  it("types where the reader clicks", async () => {
    await using chat = await openChat(REPORT_KEYS);
    const onNotice = vi.fn<(isDropping: boolean) => void>();
    using _notice = { [Symbol.dispose]: noticeDroppedTyping(onNotice) };
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    chat.message.element().focus();
    await userEvent.keyboard("one");
    await expect.element(chat.message).toHaveValue("");
    expect(onNotice.mock.calls).toEqual([[true]]);
    await userEvent.click(chat.message);
    await userEvent.keyboard("two");
    await expect.element(chat.message).toHaveValue("two");
    expect(onNotice.mock.calls).toEqual([[true], [false]]);
  });

  it("types into what its shortcut opens once Ctrl or Cmd is let go", async () => {
    await using chat = await openChat(`<script>
      addEventListener("keydown", ({ key, code, metaKey, ctrlKey }) => {
        const params = { key, code, metaKey, ctrlKey };
        if (key === "f") {
          parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/keydown", params }, "*");
        }
      });
      parent.postMessage({ typed: "ran" }, "*");
    </script>`);
    using _find = {
      [Symbol.dispose]: registerCommands({ "chat.find": () => chat.message.element().focus() }),
    };
    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await userEvent.keyboard(`{${mod}>}{f>}`);
    await expect.element(chat.message).toHaveFocus();
    await userEvent.keyboard(`{/${mod}}one`);
    await expect.element(chat.message).toHaveValue("one");
  });

  it("goes on after a short absence once the reader clicks into it", async () => {
    await using chat = await openChat(REPORT_KEYS);
    await userEvent.click(chat.message);
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    let stalledAt: number | undefined;
    let leftAt: number | undefined;
    using _absence = vi.spyOn(document, "hasFocus").mockImplementation(() => {
      if (stalledAt === undefined) {
        stalledAt = performance.now();
        while (performance.now() < stalledAt + 250);
        return true;
      }
      leftAt ??= performance.now();
      return performance.now() > leftAt + 20;
    });
    await vi.waitFor(() =>
      expect(document.activeElement?.hasAttribute("data-waiting-page")).toBe(true),
    );
    expect(chat.isLive()).toBe(true);
    await userEvent.click(chat.open);
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "a"]));
  });

  it("types into a page the reader just opened when the app stood still meanwhile", async () => {
    await using chat = await openChat(REPORT_KEYS);
    const now = performance.now.bind(performance);
    using _standstill = vi
      .spyOn(performance, "now")
      .mockImplementation(() => now() + (document.activeElement?.matches(LIVE_PAGE) ? 600 : 0));
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(chat.isShown()).toBe(true));
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "a"]));
  });

  const lacksFocusAfterClick = (cover: Element, from: number, until: number) => {
    let clickedAt = Infinity;
    cover.addEventListener("click", ({ timeStamp }) => (clickedAt = timeStamp), {
      capture: true,
      once: true,
    });
    return vi.spyOn(document, "hasFocus").mockImplementation(() => {
      const sinceClick = performance.now() - clickedAt;
      return !(sinceClick >= from && sinceClick < until);
    });
  };

  it("types into a page the reader just opened when the focus comes late", async () => {
    await using chat = await openChat(REPORT_KEYS);
    using hasFocus = lacksFocusAfterClick(chat.open.element(), 0, 300);
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(hasFocus).toHaveLastReturnedWith(true));
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "a"]));
    expect(chat.isLive()).toBe(true);
  });

  it("is a copy again when the reader leaves right after opening it and stays away", async () => {
    await using chat = await openChat(REPORT_KEYS);
    using _away = lacksFocusAfterClick(chat.open.element(), 300, Infinity);
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(chat.isLive()).toBe(false), { timeout: 3_000 });
  });

  it("waits for a click when a file's new version opens after a standstill", async () => {
    const src = URL.createObjectURL(new Blob([FORM + REPORT_KEYS], { type: "text/html" }));
    using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const version = (number: number) => (
      <div className="flex h-50 w-100">
        <BrowserDocumentFrame
          src={`${src}#${number}`}
          title="Report"
          pdf={false}
          documentKey={`report:${number}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(version(1));
    const livePage = () => screen.container.querySelector<HTMLIFrameElement>(LIVE_PAGE);
    openFile(screen.container);
    await vi.waitFor(() => expect(document.activeElement).toBe(livePage()));
    const first = livePage();
    const now = performance.now.bind(performance);
    using _standstill = vi
      .spyOn(performance, "now")
      .mockImplementation(() => now() + (first?.isConnected === true ? 0 : 600));
    await screen.rerender(version(2));
    await vi.waitFor(() => expect(first?.isConnected).toBe(false));
    await vi.waitFor(() =>
      expect(document.activeElement?.hasAttribute("data-waiting-page")).toBe(true),
    );
    openFile(screen.container);
    expect(document.activeElement).toBe(livePage());
  });

  it("is a copy again once the reader switches to another window", async () => {
    await using chat = await openChat("");
    await userEvent.click(chat.message);
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => expect(chat.isLive()).toBe(true));
    using _away = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await vi.waitFor(() => expect(chat.isLive()).toBe(false));
  });

  it.each([
    ["is a copy again once the reader presses into a site beside the chat", []],
    ["stays open when an agent presses into a site beside the chat", [1]],
  ])("%s", async (_, presses) => {
    await using chat = await openChat(REPORT_KEYS);
    const site = document.createElement("webview");
    site.tabIndex = -1;
    document.body.append(site);
    using _site = { [Symbol.dispose]: () => site.remove() };
    using _presses = stubGlobal("__t3PreviewFocus", { presses });
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    const frame = document.querySelector(LIVE_PAGE);
    const reportPress = () =>
      site.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    reportPress();
    reportPress();
    const isAgent = presses.length > 0;
    expect(chat.isLive()).toBe(isAgent);
    await vi.waitFor(() => expect(document.activeElement).toBe(isAgent ? frame : site));
    if (isAgent) return;
    const comesBackWithoutFocus = () => {
      site.blur();
      window.dispatchEvent(new FocusEvent("focus"));
    };
    comesBackWithoutFocus();
    expect(document.activeElement).toBe(site);
    site.ariaHidden = "true";
    comesBackWithoutFocus();
    expect(document.activeElement).toBe(document.body);
    site.ariaHidden = null;
    using focusSite = vi.spyOn(site, "focus");
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    document.addEventListener(
      "focusout",
      ({ target }) => {
        if (target instanceof HTMLIFrameElement) window.dispatchEvent(new FocusEvent("focus"));
      },
      { signal: listener.signal },
    );
    chat.message.element().focus();
    await userEvent.keyboard("{Tab}");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "ran"]));
    await vi.waitFor(() => expect(chat.isShown()).toBe(true));
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "ran", "a"]));
    expect(focusSite).not.toHaveBeenCalled();
    await userEvent.click(chat.message);
    expect(document.activeElement).toBe(chat.message.element());
  });

  it("stays open while the reader chooses a file for it", async () => {
    await using chat = await openChat(
      `<input type="file" aria-label="Statement">${FILE_PREVIEW_SCROLL_SCRIPT}${REPORT_KEYS}`,
    );
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.isLive()).toBe(true));
    using hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const checks = async (count: number) => {
      const before = hasFocus.mock.calls.length;
      await vi.waitFor(() =>
        expect(hasFocus.mock.calls.length).toBeGreaterThanOrEqual(before + count),
      );
    };
    const asked = new Promise((resolve) =>
      window.addEventListener("message", ({ data }) => asksForFileWindow(data) && resolve(data)),
    );
    await userEvent.click(page.frameLocator(chat.still).getByLabelText("Statement"));
    await asked;
    hasFocus.mockReturnValue(false);
    await checks(5);
    expect(chat.isLive()).toBe(true);
    hasFocus.mockReturnValue(true);
    await checks(2);
    expect(shouldRefocusComposerOnWindowFocus(document.activeElement, null)).toBe(false);
    await userEvent.keyboard("a{Enter}");
    await userEvent.click(chat.open);
    await userEvent.keyboard("b");
    await vi.waitFor(() => expect(chat.typedInPage).toContain("b"));
    expect(chat.typedInPage).toEqual(["ran", "b"]);
    hasFocus.mockReturnValue(false);
    await vi.waitFor(() => expect(chat.isLive()).toBe(false), { timeout: 3_000 });
  });

  it("takes keys again once the reader presses into a page they had left", async () => {
    const typed: Array<string> = [];
    const onMessage = ({ data }: MessageEvent) => data.typed && typed.push(data.typed);
    window.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => window.removeEventListener("message", onMessage),
    };
    await using screen = await render(
      <>
        <iframe
          title="Page"
          sandbox="allow-scripts"
          srcDoc={`${WITHOUT_TIMERS}${FILE_PREVIEW_SCROLL_SCRIPT}${REPORT_KEYS}${FORM}`}
        />
        <button>After</button>
      </>,
    );
    const frame = screen.getByTitle("Page");
    const field = page.frameLocator(frame).getByLabelText("First");
    await userEvent.click(field);
    await userEvent.keyboard("a");
    await vi.waitFor(() => expect(typed).toEqual(["ran", "a"]));
    await userEvent.click(screen.getByRole("button", { name: "After" }));
    (frame.element() as HTMLIFrameElement).contentWindow?.focus();
    await userEvent.keyboard("b");
    await userEvent.click(field);
    await userEvent.keyboard("c");
    await vi.waitFor(() => expect(typed).toEqual(["ran", "a", "c"]));
  });

  it("leaves it to the page whether a click on a file field asks for a file", async () => {
    await using chat = await openChat(
      `<input type="file" aria-label="Statement">${FILE_PREVIEW_SCROLL_SCRIPT}<script>
        document.addEventListener("click", (event) => {
          event.preventDefault();
          setTimeout(() => parent.postMessage({ typed: "held" }, "*"));
        });
      </script>`,
    );
    const asked = vi.fn();
    const onMessage = ({ data }: MessageEvent) => asksForFileWindow(data) && asked();
    window.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => window.removeEventListener("message", onMessage),
    };
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.isLive()).toBe(true));
    await userEvent.click(page.frameLocator(chat.still).getByLabelText("Statement"));
    await vi.waitFor(() => expect(chat.typedInPage).toContain("held"));
    expect(asked).not.toHaveBeenCalled();
  });

  it.each([
    ["the field", '<input type="file" aria-label="Statement" onclick="event.stopPropagation()">'],
    [
      "the box around it",
      '<div onclick="event.stopPropagation()"><input type="file" aria-label="Statement"></div>',
    ],
  ])("asks for a file when %s keeps the click to itself", async (_, field) => {
    await using chat = await openChat(`${field}${FILE_PREVIEW_SCROLL_SCRIPT}`);
    const asked = new Promise((resolve) =>
      window.addEventListener("message", ({ data }) => asksForFileWindow(data) && resolve(data)),
    );
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.isLive()).toBe(true));
    await userEvent.click(page.frameLocator(chat.still).getByLabelText("Statement"));
    await asked;
  });

  it("stays open when the app gets a press on the page's own frame", async () => {
    await using chat = await openChat(REPORT_KEYS);
    await userEvent.click(chat.open);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    const frame = document.querySelector<HTMLIFrameElement>(LIVE_PAGE)!;
    frame.style.border = "10px solid";
    await userEvent.click(frame, { position: { x: -5, y: -5 } });
    expect(chat.isLive()).toBe(true);
    await userEvent.click(chat.message);
    expect(chat.isLive()).toBe(false);
  });

  it("stays a copy when the focus lands in it", async () => {
    await using chat = await openChat("", { picture: "<p>Report</p>" });
    const copy = chat.message.element().ownerDocument.querySelector("iframe")!;
    copy.focus();
    await expect.element(chat.message).not.toHaveFocus();
    expect(chat.isLive()).toBe(false);
  });

  it("stays a copy when the reader has moved on before its address is renewed", async () => {
    const renewed = Promise.withResolvers<boolean>();
    await using chat = await openChat("", { prepare: () => renewed.promise });
    await userEvent.click(chat.open);
    await userEvent.click(chat.message);
    renewed.resolve(true);
    await renewed.promise;
    await userEvent.keyboard("one");
    await expect.element(chat.message).toHaveValue("one");
    expect(chat.isLive()).toBe(false);
  });

  it("shows a file as a copy the reader can click to run", async () => {
    await using chat = await openChat(REPORT_KEYS, { file: true });
    await userEvent.click(chat.still);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
    await vi.waitFor(() => expect(chat.isShown()).toBe(true));
    await userEvent.keyboard("k");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran", "k"]));
    await userEvent.click(chat.message);
    expect(chat.isLive()).toBe(false);
  });

  it("a click opens a file that has text selected in its copy", async () => {
    await using chat = await openChat(`<p>Report</p>${REPORT_KEYS}`, { file: true });
    const text = page.frameLocator(chat.still).getByText("Report");
    const release = holdPagesStill();
    await userEvent.dblClick(text);
    release();
    await userEvent.click(text);
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
  });

  it("a link in a file's copy opens the file", async () => {
    await using chat = await openChat(`<a href="https://example.com/">Report</a>${REPORT_KEYS}`, {
      file: true,
    });
    await userEvent.click(page.frameLocator(chat.still).getByText("Report"));
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
  });

  const touchAt = (frame: Element) => {
    const tester = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const box = frame.getBoundingClientRect();
    return (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
      cdp().send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          y === undefined ? [] : [{ x: tester.left + box.left + 40, y: tester.top + box.top + y }],
      });
  };

  it("a tap on a file's copy opens the file", async () => {
    await using chat = await openChat(REPORT_KEYS, { file: true });
    await userEvent.hover(page.frameLocator(chat.still).getByRole("button", { name: "Send" }));
    const touch = touchAt(chat.still.element());
    await touch("touchStart", 100);
    await touch("touchEnd");
    await vi.waitFor(() => expect(chat.typedInPage).toEqual(["ran"]));
  });

  it("a finger that moves over a file's copy scrolls it", async () => {
    await using chat = await openChat(`<p style="height:2000px">Report</p>${REPORT_KEYS}`, {
      file: true,
    });
    await userEvent.hover(page.frameLocator(chat.still).getByText("Report"));
    const scrolledTo = vi.fn();
    const onMessage = (event: MessageEvent) => {
      const position = readFilePreviewScroll(event.data);
      if (position) scrolledTo(position.y);
    };
    window.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => window.removeEventListener("message", onMessage),
    };
    const touch = touchAt(chat.still.element());
    await touch("touchStart", 180);
    for (const y of [150, 120, 90, 60]) await touch("touchMove", y);
    await vi.waitFor(() => expect(scrolledTo).toHaveBeenCalled());
    await touch("touchEnd");
    await userEvent.hover(page.frameLocator(chat.still).getByText("Report"));
    expect(chat.isLive()).toBe(false);
  });

  it("shows the copy of a changed file without a step in the history", async () => {
    const [first, second] = ["First", "Second"].map((text) =>
      URL.createObjectURL(new Blob([`<p>${text}</p>`], { type: "text/html" })),
    ) as [string, string];
    using _files = {
      [Symbol.dispose]: () => [first, second].forEach((url) => URL.revokeObjectURL(url)),
    };
    const file = (src: string) => (
      <div className="flex h-50 w-100">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={src}
          documentId="report"
          htmlRender={false}
        />
      </div>
    );
    await using screen = await render(file(first));
    const copy = screen.getByTitle("Report");
    await userEvent.hover(page.frameLocator(copy).getByText("First"));
    const firstCopy = copy.element();
    const steps = window.history.length;
    await screen.rerender(file(second));
    await vi.waitFor(() => expect(firstCopy.isConnected).toBe(false));
    await userEvent.hover(page.frameLocator(copy).getByText("Second"));
    expect(window.history.length).toBe(steps);
  });

  it("shows a file's copy again when its frame loads something else", async () => {
    await using chat = await openChat("", { file: true });
    await userEvent.hover(page.frameLocator(chat.still).getByRole("button", { name: "Send" }));
    const copy = chat.still.element() as HTMLIFrameElement;
    const { src } = copy;
    copy.src = "about:blank";
    await vi.waitFor(() => expect(copy.isConnected).toBe(false));
    await expect.element(chat.still).toHaveAttribute("src", src);
    expect(chat.isLive()).toBe(false);
  });
});

describe("a page's still copy", () => {
  async function openFrame(html: string, sandbox?: string) {
    const frame = document.createElement("iframe");
    if (sandbox !== undefined) frame.setAttribute("sandbox", sandbox);
    frame.style.width = "600px";
    const loaded = new Promise((resolve) => frame.addEventListener("load", resolve));
    frame.srcdoc = html;
    document.body.append(frame);
    await loaded;
    const view = frame.contentWindow as Window & {
      eval: (script: string) => unknown;
      t3CleanStill: (markup: string, reference: string, policy: string) => string | null;
      t3Still: {
        freeze: (resources: object) => Promise<ReadonlyArray<object>>;
        copy: (pictures: ReadonlyArray<null>) => string;
      };
    };
    return { view, [Symbol.dispose]: () => frame.remove() };
  }

  async function cleanCopy(markup: string) {
    using frame = await openFrame("<!doctype html>");
    frame.view.eval(HTML_RENDER_STILL_CLEAN_SCRIPT);
    const cleaned = frame.view.t3CleanStill(markup, "t3-still-1-", HTML_RENDER_STILL_POLICY);
    return cleaned ?? expect.fail("The copy did not come out clean.");
  }

  it("shows what the page shows, without its scripts and frames", async () => {
    using live =
      await openFrame(`<!doctype html><html><head><style id="t3-theme">p{color:red}</style></head>
      <body><p>Revenue</p><input id="name"><canvas width="40" height="20"></canvas>
      <iframe srcdoc="<p>Inner</p>" style="border:4px solid"></iframe><div id="badge"></div>
      <script>
        document.getElementById("name").value = "Filled in";
        document.querySelector("canvas").getContext("2d").fillRect(0, 0, 40, 20);
        document.getElementById("badge").attachShadow({ mode: "open", serializable: true })
          .innerHTML = "<b onclick>Badge</b>";
      </script></body></html>`);
    live.view.eval(HTML_RENDER_STILL_SCRIPT);
    const boxes = await live.view.t3Still.freeze({ sheets: {}, files: {}, fonts: [] });
    expect(boxes).toHaveLength(1);
    const markup = await cleanCopy(live.view.t3Still.copy([null]));
    using shown = await openFrame(markup, "allow-same-origin");
    const { document: copy } = shown.view;
    expect(copy.body.innerText).toContain("Revenue");
    expect(copy.querySelector("input")?.value).toBe("Filled in");
    expect(copy.querySelector("canvas")?.style.backgroundImage).toContain("data:image/png");
    expect(copy.getElementById("badge")?.shadowRoot?.textContent).toBe("Badge");
    expect(copy.querySelector("img")?.getBoundingClientRect().height).toBe(158);
    expect(markup).not.toMatch(/<(?:script|iframe)/i);
  });

  it("shows a file with the files beside it", async () => {
    const folder = `${location.origin}/api/assets/token/`;
    const sheets = [
      "styles/page.css",
      "/api/other",
      "https://example.com/page.css",
      "notes.txt",
      "large.css",
    ];
    const page = `<!doctype html>${sheets.map((href) => `<link rel="stylesheet" href="${href}">`).join("")}<p>Report</p>`;
    const css = `p { background: url("../p(1).png") } b { content: 'url(a.png)' } i { background: url(${" ".repeat(200_000)}`;
    const files: Record<string, readonly [string, string]> = {
      [`${folder}page.html`]: [page, "text/html"],
      [`${folder}styles/page.css`]: [css, "text/css"],
      [`${folder}notes.txt`]: ["p { color: red }", "text/plain"],
      [`${folder}large.css`]: ["p { color: red }".repeat(100_000), "text/css"],
    };
    const isServerLookup = (address: string) =>
      new URL(address, location.href).pathname === "/.well-known/t3/environment";
    using asked = vi.spyOn(window, "fetch").mockImplementation(async (address) => {
      if (isServerLookup(String(address))) return new Response(null, { status: 404 });
      const [body, type] = files[String(address)] ?? expect.fail(`Asked for ${String(address)}`);
      return new Response(body, { headers: { "content-type": type } });
    });
    const drawn = await drawFileStill(`${folder}page.html`, new AbortController().signal);
    const askedFor = asked.mock.calls.map(([address]) => String(address));
    expect(askedFor.filter((address) => !isServerLookup(address)).sort()).toEqual(
      Object.keys(files).sort(),
    );
    const copy = new DOMParser().parseFromString((await drawn?.text()) ?? "", "text/html");
    const styles = [...copy.querySelectorAll("base ~ style")].map((style) =>
      style.textContent.trimEnd(),
    );
    expect(styles).toEqual([
      `p { background: url("${folder}p%281%29.png") } b { content: 'url(${folder}styles/a.png)' } i { background: url(`,
    ]);
    expect(copy.querySelector("link")).toBeNull();
    const policy = copy.querySelector("meta[http-equiv]")?.getAttribute("content");
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`img-src data: ${folder};`);
  });

  it("draws a file's links without their addresses", async () => {
    const file = `<style>a { font-weight: bold }</style><a id="a" href="b.html" ping="c">A</a>
      <map><area href="b.html"></map><svg><use href="#mark" />
      <a xlink:href="b.html"><animate attributeName="href" to="b.html" /><set attributeName="href" /></a></svg>
      <math href="b.html"><mi href="b.html">x</mi></math>`;
    const src = URL.createObjectURL(new Blob([file], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const drawn = await drawFileStill(src, new AbortController().signal);
    using shown = await openFrame((await drawn?.text()) ?? "", "allow-same-origin");
    const { document: copy } = shown.view;
    const addressed = [...copy.querySelectorAll("*")].filter((element) =>
      ["href", "xlink:href", "ping"].some((name) => element.hasAttribute(name)),
    );
    expect(addressed.map((element) => element.localName)).toEqual(["use"]);
    expect(copy.querySelector("animate, set")).toBeNull();
    const { cursor, fontWeight } = getComputedStyle(copy.querySelector("#a")!);
    expect({ cursor, fontWeight }).toEqual({ cursor: "pointer", fontWeight: "700" });
    expect([...copy.head.children].slice(0, 4).map((element) => element.localName)).toEqual([
      "meta",
      "meta",
      "script",
      "style",
    ]);
  });

  it("reads its policy before anything the page wrote", async () => {
    const picture = `url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")`;
    const image = "background: url(https://example.com/a.png)";
    const cleaned =
      await cleanCopy(`<!doctype html><!--a--><html lang="en" data-x="${"x".repeat(1_000)}"
      style='list-style: ${picture}; color: blue'>
      <head style="display: block; ${image}"><meta name="color-scheme" content="dark"></head>
      <body style="margin: 0"><img name="documentElement"><p>Report</p></body></html>`);
    const policy = `<meta http-equiv="Content-Security-Policy" content="${HTML_RENDER_STILL_POLICY}">`;
    expect(cleaned.startsWith(`<!doctype html>${policy}<html lang="en" data-x="x`)).toBe(true);
    using shown = await openFrame(cleaned, "allow-same-origin");
    const { document: copy } = shown.view;
    const root = copy.querySelector("html")!;
    expect(root.lang).toBe("en");
    expect(getComputedStyle(root).color).toBe("rgb(0, 0, 255)");
    expect(getComputedStyle(root).listStyleImage).toBe(picture);
    expect(copy.head.attributes).toHaveLength(0);
    expect(copy.body.style.margin).toBe("0px");
  });

  it.each(["html", "body", "p"])(
    "has no copy of a page with thousands of attributes on its %s",
    async (name) => {
      using frame = await openFrame("<!doctype html>");
      frame.view.eval(HTML_RENDER_STILL_CLEAN_SCRIPT);
      const names = Array.from({ length: 2_000 }, (_, index) => `data-${index}`).join(" ");
      const copy = `<!doctype html><html><body><p>Report</p></body></html>`.replace(
        `<${name}`,
        `<${name} ${names}`,
      );
      expect(frame.view.t3CleanStill(copy, "t3-still-1-", HTML_RENDER_STILL_POLICY)).toBeNull();
    },
  );

  it("loads nothing and goes nowhere", async () => {
    const address = new URL("/still-copy-test", location.href).href;
    const markup = await cleanCopy(`<!doctype html><html onload="1"
      style="background: url(${address})"><head><base href="${address}">
      <meta http-equiv="refresh" content="0;url=${address}"><link rel="stylesheet" href="${address}">
      <style>@import "${address}"; body { background: url(${address}) }</style></head>
      <body background="${address}"><img src="${address}" srcset="${address} 2x" onerror="1">
      <svg><image href="${address}" /><use href="${address}#a" /><script></script></svg>
      <picture><source srcset="${address}"><img src="${address}"></picture>
      <video src="${address}" poster="${address}"></video><object data="${address}"></object>
      <embed src="${address}"><iframe src="${address}"></iframe><iframe srcdoc="<p>"></iframe>
      <form action="${address}"><input autofocus><button formaction="${address}">Send</button></form>
      <a href="${address}" ping="${address}">Link</a><a href="javascript:1">Script</a>
      <div><template shadowrootmode="open"><img src="${address}"><script></script></template></div>
      <math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=1&gt;">
      </table></mtext></math><template><img src="${address}"></template></body></html>`);
    using shown = await openFrame(markup, "allow-same-origin");
    const { document: copy, performance } = shown.view;
    await copy.fonts.ready;
    const requests = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
    expect(requests.filter((request) => request.responseStatus !== 0)).toEqual([]);
    expect(copy.location.href).toBe("about:srcdoc");
    const roots = [copy, ...[...copy.querySelectorAll("div")].map((host) => host.shadowRoot!)];
    const elements = roots.flatMap((root) => [...root.querySelectorAll("*")]);
    expect(
      elements.filter((element) =>
        element.matches("script, iframe, object, embed, video, source, link, base, template"),
      ),
    ).toEqual([]);
    expect(
      elements
        .flatMap((element) => [...element.attributes])
        .filter(
          ({ name, value }) =>
            /^on|^autofocus$/.test(name) || (name !== "style" && value.includes(address)),
        ),
    ).toEqual([]);
    expect([...copy.links].map((link) => link.getAttribute("href"))).toEqual([
      "#t3-still",
      "#t3-still",
    ]);
    expect([...copy.querySelectorAll("meta")].map((meta) => meta.getAttribute("content"))).toEqual([
      HTML_RENDER_STILL_POLICY,
    ]);
  });
});
