import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import {
  type FramedPage,
  framedPageGuard,
  type FramedPageState,
  holdPagesStill,
} from "~/lib/framedPages";
import { useOwnerWindow } from "~/lib/ownerWindow";

export interface FramedPageControl extends FramedPageState {
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly attach: FramedPage["attach"];
  readonly stillRef: FramedPage["attachStill"];
  readonly still: FramedPage["still"];
  readonly enter: FramedPage["enter"];
  readonly isHeld: FramedPage["isHeld"];
  readonly controlsRef: FramedPage["attachControls"];
  readonly coverFocused: FramedPage["coverFocused"];
  readonly takesKeys: FramedPage["takesKeys"];
  readonly waitingCoverRef: FramedPage["attachWaitingCover"];
}

export function useFramedPage(options?: { readonly openAtOnce?: boolean }): FramedPageControl {
  const guard = framedPageGuard(useOwnerWindow());
  const [page] = useState(() => guard.createPage(options?.openAtOnce === true));
  const state = useSyncExternalStore(page.subscribe, page.state);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the mounted page with its window's focus guard
  useLayoutEffect(() => page.register(), [page]);
  return {
    ...state,
    frameRef,
    attach: page.attach,
    stillRef: page.attachStill,
    still: page.still,
    enter: page.enter,
    isHeld: page.isHeld,
    controlsRef: page.attachControls,
    coverFocused: page.coverFocused,
    takesKeys: page.takesKeys,
    waitingCoverRef: page.attachWaitingCover,
  };
}

export function useStillFramedPages(active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds every page still while a request for a secret is open
  useLayoutEffect(() => (active ? holdPagesStill() : undefined), [active]);
}
