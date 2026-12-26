import { useGT } from "gt-react";
import {
  createContext,
  type ReactNode,
  type Ref,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { isGlintDialogOpen } from "../../lib/glint";

import {
  onWindowControlsOverlayGeometryChange,
  windowControlsOverlayHeight,
} from "../../lib/windowControlsOverlay";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { AttachmentImage } from "../media/AttachmentImage";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import { Button } from "../ui/button";
import { isPressMove } from "~/lib/pressPointer";

const MAX_ZOOM = 8;

// Subtract the caption strip, matching dialog CSS's --native-titlebar-height.
function readViewerSize(view: Window) {
  return { width: view.innerWidth, height: view.innerHeight - windowControlsOverlayHeight(view) };
}

const viewerSizes = new WeakMap<Window, ReturnType<typeof readViewerSize>>();

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function getViewerSize(view: Window) {
  const next = readViewerSize(view);
  const viewerSize = viewerSizes.get(view);
  if (next.width === viewerSize?.width && next.height === viewerSize.height) return viewerSize;
  viewerSizes.set(view, next);
  return next;
}

function subscribeViewerSize(view: Window, onChange: () => void) {
  view.addEventListener("resize", onChange);
  // Fullscreen caption-strip changes may not emit resize.
  const stopOverlayListener = onWindowControlsOverlayGeometryChange(onChange, view);
  return () => {
    view.removeEventListener("resize", onChange);
    stopOverlayListener();
  };
}

/** The shown image's natural size, for an overlay drawn in its pixel space. */
export const ZoomableImageNaturalSize = createContext({ width: 0, height: 0 });

export interface ZoomableImageHandle {
  pan: (key: string) => boolean;
}

export function ZoomableImage({
  src,
  name,
  mimeType,
  onError,
  onPin,
  children,
  overlay,
  widthShare = 1,
  maxWidth,
  ref,
}: {
  src: string;
  name: string;
  mimeType?: string | undefined;
  onError: () => void;
  /** Set to drop a pin on click, at fractions of the image; zoom then moves to its control. */
  onPin?: ((point: { readonly x: number; readonly y: number }) => void) | undefined;
  /** Drawn over the image and scaled with it: place children by percent. */
  children?: ReactNode;
  /** Covers the image at its fitted size; zoom and pan are off while it is shown. */
  overlay?: ReactNode;
  widthShare?: number;
  maxWidth?: number | undefined;
  ref?: Ref<ZoomableImageHandle>;
}) {
  const gt = useGT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(false);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const view = useOwnerWindow();
  const viewerSize = useSyncExternalStore(
    (onChange) => subscribeViewerSize(view, onChange),
    () => getViewerSize(view),
  );
  const [zoomState, setZoom] = useState(1);
  const zoom = overlay ? 1 : zoomState;
  // A resized viewer refits the image.
  const [zoomViewerSize, setZoomViewerSize] = useState(viewerSize);
  if (zoomViewerSize !== viewerSize) {
    setZoomViewerSize(viewerSize);
    setZoom(1);
  }
  const dragRef = useRef<{
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  // In short windows, move the image down to make room for the toolbar without shrinking it as much.
  const toolbarSpace = overlay && viewerSize.width < 768 ? 128 : 0;
  const availableHeight = viewerSize.height - 160 - toolbarSpace;
  const toolbarOffset = Math.min(toolbarSpace, Math.max(0, 100 - availableHeight));
  const fittedHeight = Math.min(viewerSize.height * 0.86, availableHeight + toolbarOffset);
  const maxHeight = Math.max(1, fittedHeight);
  // A vector scales without loss, and an SVG without width and height reports a tiny default size.
  const fitWidth =
    maxWidth !== undefined
      ? Math.max(1, maxWidth)
      : (viewerSize.width * 0.92 - (viewerSize.width >= 640 ? 96 : 0)) * widthShare;
  const fit = Math.min(
    mimeType === "image/svg+xml" ? Infinity : 1,
    fitWidth / (naturalSize.width || 1),
    maxHeight / (naturalSize.height || 1),
  );
  const width = naturalSize.width * fit * zoom;
  const height = naturalSize.height * fit * zoom;

  useImperativeHandle(
    ref,
    () => ({
      pan(key) {
        const viewport = viewportRef.current;
        if (!viewport || zoom <= 1) return false;
        // A vertical scrollbar alone must not swallow gallery navigation.
        if (
          (key === "ArrowLeft" || key === "ArrowRight") &&
          viewport.scrollWidth <= viewport.offsetWidth
        )
          return false;
        switch (key) {
          case "ArrowLeft":
            viewport.scrollLeft -= 40;
            break;
          case "ArrowRight":
            viewport.scrollLeft += 40;
            break;
          case "ArrowUp":
            viewport.scrollTop -= 40;
            break;
          case "ArrowDown":
            viewport.scrollTop += 40;
            break;
          default:
            return false;
        }
        return true;
      },
    }),
    [zoom],
  );

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next));
    if (!viewport || overlay || zoom === clamped) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / zoom;
    const anchorY = (viewport.scrollTop + y) / zoom;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    // The new size must be laid out before the scroll position can keep the anchor in place.
    flushSync(() => setZoom(clamped));
    const resized = viewport.getBoundingClientRect();
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left);
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top);
  };

  const attachViewport = (viewport: HTMLDivElement) => {
    viewportRef.current = viewport;
    setMounted(true);
    // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow scrolling.
    // React's onWheel is passive and cannot stop the browser's own page zoom.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0 || isGlintDialogOpen()) return;
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoom * Math.exp(-delta * 0.01), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewportRef.current = null;
    };
  };

  const pinAt = (event: { clientX: number; clientY: number; currentTarget: HTMLElement }) => {
    const image = event.currentTarget.querySelector("img");
    if (!image || !onPin) return;
    const bounds = image.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return;
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    onPin({ x, y });
  };

  return (
    <div className={cn("min-w-0", overlay && "relative")} style={{ marginTop: toolbarOffset }}>
      <div
        ref={attachViewport}
        role="region"
        aria-label={gt`${{ name }}, zoomable image`}
        aria-description={
          onPin
            ? gt`Click to pin a comment. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.`
            : gt`Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.`
        }
        tabIndex={0}
        className="max-w-[var(--media-width)] overflow-auto overscroll-contain rounded-lg bg-background shadow-2xl ring-1 ring-border/70 outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
        style={{
          width: width || undefined,
          height: height || undefined,
          maxHeight,
          cursor: dragging ? "grabbing" : onPin ? "crosshair" : zoom > 1 ? "grab" : "zoom-in",
        }}
        onClick={(event) => {
          // Pointer capture emits a click after dragging; preserve zoom.
          if (suppressClickRef.current || event.detail > 1) return;
          if (onPin) {
            if (event.target instanceof Element && event.target.closest("[data-pin-layer-item]")) {
              return;
            }
            pinAt(event);
            return;
          }
          changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          // Keys on a pin or its card belong to them, not to the zoom.
          if (event.target !== event.currentTarget) return;
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!event.repeat) changeZoom(zoom > 1 ? 1 : 2);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            changeZoom(zoom * 1.5);
          } else if (event.key === "-") {
            event.preventDefault();
            changeZoom(zoom / 1.5);
          } else if (event.key === "0") {
            event.preventDefault();
            changeZoom(1);
          }
        }}
        onPointerDown={(event) => {
          if (dragRef.current) return;
          suppressClickRef.current = false;
          if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
          const viewport = event.currentTarget;
          const bounds = viewport.getBoundingClientRect();
          if (
            event.clientX - bounds.left >= viewport.clientWidth ||
            event.clientY - bounds.top >= viewport.clientHeight
          )
            return;
          dragRef.current = {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          };
          viewport.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || !isPressMove(drag, event)) return;
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
            suppressClickRef.current = true;
          }
          event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
          event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          dragRef.current = null;
          setDragging(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <div className="relative w-fit">
          <AttachmentImage
            ref={cancelDetachedImage}
            name={name}
            mimeType={mimeType}
            // A discarded render never attaches the ref that cancels the download.
            src={mounted ? src : undefined}
            alt={name}
            draggable={false}
            className="block max-w-none select-none"
            style={
              naturalSize.width ? { width, height } : { maxWidth: "var(--media-width)", maxHeight }
            }
            onLoad={(event) => {
              setNaturalSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
            onError={onError}
          />
          {naturalSize.width ? children : null}
        </div>
      </div>
      {onPin ? (
        // Under the image, not over it: on a small image an overlay would cover where pins go.
        <div className="mx-auto mt-1.5 flex w-fit items-center gap-0.5 rounded-md bg-black/60 p-0.5 text-white text-xs">
          <Button
            type="button"
            size="icon-xs"
            variant="overlay"
            aria-label={gt`Zoom out`}
            onClick={() => changeZoom(zoom / 1.5)}
          >
            −
          </Button>
          <button
            type="button"
            className="min-w-10 px-1 tabular-nums"
            aria-label={gt`Fit to window`}
            onClick={() => changeZoom(1)}
          >
            {Math.round(zoom * 100)}%
          </button>
          <Button
            type="button"
            size="icon-xs"
            variant="overlay"
            aria-label={gt`Zoom in`}
            onClick={() => changeZoom(zoom * 1.5)}
          >
            +
          </Button>
        </div>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {gt`${{ percent: Math.round(zoom * 100) }}% zoom`}
      </span>
      {overlay && naturalSize.width ? (
        <ZoomableImageNaturalSize value={naturalSize}>{overlay}</ZoomableImageNaturalSize>
      ) : null}
    </div>
  );
}
