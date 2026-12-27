import { type ComposerPanelOpeningClick, pagePress } from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import { AppWindowIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import type { FramedPageControl } from "~/hooks/useFramedPage";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { toastManager } from "../ui/toast";

export interface StillFrame {
  readonly src: string;
  readonly height?: number;
  readonly appearance?: "dark" | "light";
  readonly background?: string;
  readonly scrolls?: {
    readonly frameKey: number;
    readonly onLoad: (frame: HTMLIFrameElement) => void;
  };
}

function placeOnCopy(copy: Document, x: number, y: number) {
  try {
    const { elementAt, pressedPlace } = pagePress();
    const pressed = elementAt(copy, x, y);
    return pressed === null ? undefined : pressedPlace(copy, pressed);
  } catch {
    return undefined;
  }
}

function clickOnStill(
  event: MouseEvent<HTMLButtonElement>,
  copyOnScreen: HTMLIFrameElement | null,
): ComposerPanelOpeningClick | undefined {
  if (!event.isTrusted || event.detail === 0) return undefined;
  const cover = event.currentTarget.getBoundingClientRect();
  const x = event.clientX - cover.left;
  const y = event.clientY - cover.top;
  const copy = copyOnScreen?.contentDocument;
  const place = copy ? placeOnCopy(copy, x, y) : undefined;
  if (place === undefined) return undefined;
  const scrollTop = event.currentTarget.parentElement?.parentElement?.scrollTop ?? 0;
  return { x, y, scrollTop, at: Date.now(), ...place };
}

export function useOpenRequestNotice() {
  const gt = useGT();
  return () => toastManager.add({ type: "info", title: gt`Answer the open request first` });
}

export function FramedPage(props: {
  readonly page: FramedPageControl;
  readonly title: string;
  readonly still: StillFrame | null;
  readonly children: ReactNode;
  readonly className?: string;
  readonly prepare?: () => Promise<boolean> | undefined;
  readonly onOpening?: (click: ComposerPanelOpeningClick | undefined) => void;
}) {
  const gt = useGT();
  const { onOpening, page, still, title } = props;
  const { live } = page;
  const copyOnScreen = useRef<HTMLIFrameElement>(null);
  const newestClick = useRef<ComposerPanelOpeningClick>(undefined);
  const showOpenRequestNotice = useOpenRequestNotice();
  const open = async (
    cover: HTMLButtonElement,
    click?: ComposerPanelOpeningClick,
    clickedAt?: number,
  ) => {
    newestClick.current = click;
    const { ownerDocument } = cover;
    const asked = ownerDocument.activeElement;
    const preparing = live ? undefined : props.prepare?.();
    if (preparing !== undefined) {
      if (!(await preparing) || ownerDocument.activeElement !== asked) return true;
    }
    if (onOpening && !live) flushSync(() => onOpening(newestClick.current));
    return page.enter(clickedAt) || !page.isHeld();
  };
  const openFromClick = async (event: MouseEvent<HTMLButtonElement>) => {
    const click = onOpening && !live ? clickOnStill(event, copyOnScreen.current) : undefined;
    const clickedAt = event.isTrusted ? event.timeStamp : undefined;
    if (await open(event.currentTarget, click, clickedAt)) return;
    showOpenRequestNotice();
  };
  const dropKeysMeantElsewhere = (event: KeyboardEvent) => {
    if ((event.key === "Enter" || event.key === " ") && !page.takesKeys()) event.preventDefault();
  };
  const renderCover = () => (
    <button
      ref={live ? page.waitingCoverRef : undefined}
      type="button"
      data-waiting-page={live || undefined}
      aria-label={gt`Open ${{ title }}`}
      className={cn(
        "absolute inset-0 cursor-pointer rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        !live && still?.scrolls && "pointer-events-none",
      )}
      onClick={(event) => void openFromClick(event)}
      onFocus={(event) => {
        if (page.coverFocused(event.currentTarget).byTab) void open(event.currentTarget);
      }}
      onKeyDown={dropKeysMeantElsewhere}
      onKeyUp={dropKeysMeantElsewhere}
    />
  );
  return (
    <div className={cn("relative isolate", props.className)}>
      <div className={cn("absolute inset-0 overflow-y-auto", page.loaded && "invisible")}>
        <div className="relative min-h-full" style={{ height: still?.height }}>
          {still ? (
            <StillCopies
              page={page}
              still={still}
              title={title}
              onScreenRef={copyOnScreen}
              readable={onOpening !== undefined}
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center gap-2 rounded-lg border border-border bg-muted/30 px-4 text-sm text-muted-foreground transition-opacity delay-300 starting:opacity-0">
              <AppWindowIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 truncate" dir={textDirection(title)}>
                {title}
              </span>
            </div>
          )}
          {live ? null : renderCover()}
        </div>
      </div>
      {live ? <LivePage page={page}>{props.children}</LivePage> : null}
      {page.waits ? renderCover() : null}
    </div>
  );
}

const STILL_SWAP_TIMEOUT_MS = 5_000;

function StillCopies(props: {
  readonly page: FramedPageControl;
  readonly still: StillFrame;
  readonly title: string;
  readonly onScreenRef: RefObject<HTMLIFrameElement | null>;
  readonly readable: boolean;
}) {
  const { onScreenRef, page, readable, still, title } = props;
  const { stillRef } = page;
  const view = useOwnerWindow();
  const [shown, setShown] = useState(still);
  const incomingSrc = shown.src === still.src ? null : still.src;
  const isSwapping = incomingSrc !== null;
  if (!isSwapping && shown.scrolls?.frameKey !== still.scrolls?.frameKey) setShown(still);
  const showNow = useEffectEvent(() => setShown(still));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- swaps in a copy whose load event never arrives
  useEffect(() => {
    if (incomingSrc === null) return;
    const timer = view.setTimeout(showNow, STILL_SWAP_TIMEOUT_MS);
    return () => view.clearTimeout(timer);
  }, [incomingSrc, view]);
  const showAfterPainting = (frame: HTMLIFrameElement) =>
    view.requestAnimationFrame(() =>
      view.requestAnimationFrame(() => {
        if (frame.isConnected) setShown(still);
      }),
    );
  const onScreen = isSwapping ? shown : still;
  const attach = (copy: StillFrame) => (frame: HTMLIFrameElement | null) => {
    if (copy === still) stillRef(frame);
    if (copy === onScreen) onScreenRef.current = frame;
  };
  return (isSwapping ? [shown, still] : [still]).map((copy) => (
    <iframe
      key={`${copy.src} ${copy.scrolls?.frameKey ?? 0}`}
      ref={attach(copy)}
      src={copy.src}
      title={title}
      sandbox={copy.scrolls ? "allow-scripts" : readable ? "allow-same-origin" : ""}
      tabIndex={-1}
      aria-hidden={copy !== still || undefined}
      className={cn(
        "absolute inset-0 size-full border-0",
        isSwapping && copy === still && "opacity-0",
      )}
      style={{ colorScheme: copy.appearance, backgroundColor: copy.background }}
      onLoad={(event) => {
        if (copy !== still) return;
        still.scrolls?.onLoad(event.currentTarget);
        if (isSwapping) showAfterPainting(event.currentTarget);
      }}
    />
  ));
}

function LivePage({
  page,
  children,
}: {
  readonly page: FramedPageControl;
  readonly children: ReactNode;
}) {
  const { attach, frameRef } = page;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the mounted live frame to its window's focus guard
  useLayoutEffect(() => {
    const frame = frameRef.current;
    return frame === null ? undefined : attach(frame);
  }, [attach, frameRef]);
  return <div className={cn("absolute inset-0", !page.loaded && "opacity-0")}>{children}</div>;
}
