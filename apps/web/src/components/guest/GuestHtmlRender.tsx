import { GUEST_RENDER_ROUTE, GUEST_SHARE_PARAM } from "@t3tools/contracts";
import {
  type HtmlRenderReference,
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderFrameHeight,
  htmlRenderHeightFollower,
  htmlRenderResult,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderContentHeight,
  readHtmlRenderLinkRequest,
} from "@t3tools/shared/htmlRender";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useFramedPage } from "~/hooks/useFramedPage";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";
import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { observeResize } from "~/lib/observeResize";

import { FramedPage } from "../files/FramedPage";

/**
 * A visual the agent published, as the guest sees it. The server sends it with a sandbox CSP and
 * the frame is sandboxed too, so the page runs scripts in an opaque origin. It can size itself
 * and ask to open a web link; it cannot reach the guest's session.
 */
export function GuestHtmlRender({
  itemId,
  reference,
  shareId,
}: {
  readonly itemId: string;
  readonly reference: HtmlRenderReference;
  readonly shareId: string;
}) {
  const page = useFramedPage();
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [contentHeight, setContentHeight] = useState<number>();
  const src = `${GUEST_RENDER_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}&item=${encodeURIComponent(itemId)}`;
  const still = useHtmlRenderStill(src, src, width);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the frame box and follows its width with a ResizeObserver before paint
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  }, []);
  return (
    <div
      ref={boxRef}
      style={{
        height: htmlRenderFrameHeight(
          reference,
          width,
          (page.keepsHeight ? contentHeight : undefined) ?? still?.height,
        ),
      }}
    >
      <FramedPage page={page} title={reference.title} still={still} className="size-full">
        <GuestHtmlRenderDocument
          frameRef={page.frameRef}
          src={src}
          title={reference.title}
          onContentHeight={setContentHeight}
        />
      </FramedPage>
    </div>
  );
}

function GuestHtmlRenderDocument(props: {
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly src: string;
  readonly title: string;
  readonly onContentHeight: (height: number) => void;
}) {
  const { frameRef, onContentHeight } = props;
  const theme = useHtmlRenderTheme();
  // The theme rides in the fragment for the first paint; later changes are posted. The page sits
  // inline among the shared messages, so its scrollIntoView calls are contained.
  const [src] = useState(
    () => `${props.src}${htmlRenderThemeFragment(theme)}${HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}`,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes to the iframe's window
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
  }, [frameRef, theme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window message listener for the iframe's height reports and link requests
  useEffect(() => {
    const followHeight = htmlRenderHeightFollower();
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      const height = readHtmlRenderContentHeight(event.data);
      if (height !== undefined) {
        onContentHeight(followHeight(height, event.timeStamp));
        return;
      }
      // Only while the reader is using this frame, so a page cannot open links on its own.
      const link = readHtmlRenderLinkRequest(event.data);
      if (
        link === undefined ||
        document.activeElement !== frame ||
        navigator.userActivation?.isActive === false
      ) {
        return;
      }
      window.open(link.url, "_blank", "noopener,noreferrer");
      frame.contentWindow?.postMessage(htmlRenderResult(link.id), "*");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameRef, onContentHeight]);

  return (
    <iframe
      ref={frameRef}
      src={src}
      title={props.title}
      sandbox="allow-scripts allow-forms allow-popups allow-downloads"
      className="block size-full rounded-lg border border-border"
      onLoad={(event) => {
        const frame = event.currentTarget;
        if (document.activeElement === frame) frame.contentWindow?.focus();
      }}
    />
  );
}
