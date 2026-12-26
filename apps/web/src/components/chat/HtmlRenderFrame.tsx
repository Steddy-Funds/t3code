import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";

import { useFramedPage } from "~/hooks/useFramedPage";
import { useHtmlRenderStill } from "~/hooks/useHtmlRenderStill";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { FramedPage } from "../files/FramedPage";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { HtmlRenderDialog } from "./HtmlRenderDialog";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useExpandedImages } from "./useExpandedImages";

const MIN_URL_LIFE_MS = 5 * 60_000;
const REFRESHED_URL_LIFE_MS = 2 * MIN_URL_LIFE_MS;

export function HtmlRenderFrame(props: {
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  // Client fonts can exceed the server-measured height and cause nested scrolling.
  const [contentHeight, setContentHeight] = useState<number>();
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const [loaded, setLoaded] = useState<{ src: string; expiresAt: number } | null>(null);
  const assetUrl = useLongLivedAssetUrl(props.environmentId, resource);
  if (assetUrl._tag === "Success" && (loaded?.expiresAt ?? 0) < assetUrl.expiresAt) {
    setLoaded({ src: assetUrl.url, expiresAt: assetUrl.expiresAt });
  }
  const src = loaded?.src ?? null;
  const failed = loaded === null && assetUrl._tag === "Failure";
  const refresh = useAssetUrlRefresh(props.environmentId, resource);
  const page = useFramedPage();
  const still = useHtmlRenderStill(attachmentId, src, width, () => refresh().catch(() => null));
  const height = htmlRenderFrameHeight(
    props.htmlRender,
    width,
    (page.keepsHeight ? contentHeight : undefined) ?? still?.height,
  );
  const isFresh = () => loaded !== null && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS;
  const freshSrc = async () => {
    if (isFresh()) return src;
    const url = await refresh().catch(() => null);
    if (url !== null) setLoaded({ src: url, expiresAt: Date.now() + REFRESHED_URL_LIFE_MS });
    else {
      toastManager.add({
        type: "error",
        title: gt`Page unavailable`,
        description: gt`Reconnect to the environment and try again.`,
      });
    }
    return url;
  };
  const [expandedSrc, setExpandedSrc] = useState<string | null>(null);
  const { onOpenChange } = props;
  const { expandImages, expandedImages } = useExpandedImages();
  const isOpen = page.live || expandedSrc !== null || expandedImages !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the timeline in place while the page is open and lets it follow its end again on close or unmount
  useEffect(() => {
    if (!isOpen) return;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [isOpen, onOpenChange]);

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {src !== null ? (
        <>
          <FramedPage
            page={page}
            title={title}
            still={still}
            className="size-full"
            prepare={() => (isFresh() ? undefined : freshSrc().then((url) => url !== null))}
          >
            <HtmlRenderDocument
              frameRef={page.frameRef}
              src={src}
              title={title}
              threadRef={props.threadRef}
              className="block size-full"
              containScroll
              onContentHeight={setContentHeight}
              onExpandImages={expandImages}
            />
          </FramedPage>
          {expandedImages}
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="glass"
                  onClick={async ({ currentTarget: { ownerDocument } }) => {
                    const asked = ownerDocument.activeElement;
                    const url = await freshSrc();
                    if (url === null || ownerDocument.activeElement !== asked) return;
                    const fullscreenUrl = new URL(url, window.location.href);
                    fullscreenUrl.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
                    setExpandedSrc(fullscreenUrl.href);
                  }}
                />
              }
              label={
                <>
                  <T>Open full screen</T>
                </>
              }
              side="left"
            >
              <Maximize2Icon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
          {expandedSrc !== null ? (
            <HtmlRenderDialog
              src={expandedSrc}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onClose={() => setExpandedSrc(null)}
            />
          ) : null}
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
          <T>
            Unable to load <Var>{title}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}
