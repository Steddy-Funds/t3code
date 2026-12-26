import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import { type FramedPage, framedPageGuard, type FramedPageState } from "~/lib/framedPages";
import { useOwnerWindow } from "~/lib/ownerWindow";

export interface FramedPageControl extends FramedPageState {
  readonly live: boolean;
  readonly frameRef: RefObject<HTMLIFrameElement | null>;
  readonly attach: FramedPage["attach"];
  readonly stillRef: FramedPage["attachStill"];
  readonly enter: FramedPage["enter"];
  readonly hover: FramedPage["hover"];
  readonly unhover: FramedPage["unhover"];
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
    live: state.phase !== "still",
    frameRef,
    attach: page.attach,
    stillRef: page.attachStill,
    enter: page.enter,
    hover: page.hover,
    unhover: page.unhover,
  };
}

export function useStillFramedPages() {
  const guard = framedPageGuard(useOwnerWindow());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the window's pages still from the commit that shows the secret card
  useLayoutEffect(() => guard.holdStill(), [guard]);
}
