import {
  asksForFileWindow,
  PAGE_ENTERED_MESSAGE,
  saysPageStarted,
} from "@t3tools/shared/htmlRender";
import { flushSync } from "react-dom";

import { postMessageFrom } from "./postMessageFrom";
import { typingPlace } from "./typingPlace";

const FOCUS_CHECK_MS = 50;
const AWAY_AFTER_MS = 100;
const SURELY_STAYED_WITHIN_MS = 200;
const NEVER_FOCUSED_AFTER_MS = 1_500;
const CHECK_IS_LATE_AFTER_MS = 1_000;
const OPENING_CLICK_COUNTS_FOR_MS = 1_000;
const FILE_WINDOW_OPENS_WITHIN_MS = 5_000;
const LOAD_TIMEOUT_MS = 3_000;
const SITE_REPORTS_PRESS_WITHIN_MS = 1_000;
const SITE_HAS_FOCUS_WITHIN_MS = 100;
const SITE_KEEPS_FOCUS_FOR_MS = 5_000;
const FRAME_TAGS: ReadonlySet<string> = new Set(["IFRAME", "WEBVIEW"]);
const TYPING_PLACE =
  "input, textarea, select, iframe, webview, [contenteditable]:not([contenteditable=false])";

export interface FramedPageState {
  readonly live: boolean;
  readonly loaded: boolean;
  readonly keepsHeight: boolean;
  readonly waits: boolean;
}

export interface FramedPage {
  readonly state: () => FramedPageState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly enter: (clickedAt?: number) => boolean;
  readonly isHeld: () => boolean;
  readonly register: () => () => void;
  readonly attach: (frame: HTMLIFrameElement, isIncoming?: boolean) => () => void;
  readonly attachStill: (frame: HTMLIFrameElement | null) => void;
  readonly still: () => HTMLIFrameElement | null;
  readonly attachControls: (controls: HTMLElement | null) => void;
  readonly coverFocused: (cover: HTMLElement) => { readonly byTab: boolean };
  readonly takesKeys: () => boolean;
  readonly attachWaitingCover: (cover: HTMLElement | null) => void;
}

interface PageEntry {
  state: FramedPageState;
  readonly frames: Set<HTMLIFrameElement>;
  still: HTMLIFrameElement | null;
  controls: HTMLElement | null;
  waitingCover: HTMLElement | null;
  takesKeys: boolean;
  wasEntered: boolean;
  handsFocusOver: boolean;
  readonly listeners: Set<() => void>;
}

interface FileWindow {
  readonly page: PageEntry;
  readonly opensBefore: number;
  isOpen: boolean;
}

const STILL: FramedPageState = { live: false, loaded: false, keepsHeight: false, waits: false };
const LEFT_BY_POINTER: FramedPageState = { ...STILL, keepsHeight: true };
const LOADING: FramedPageState = { ...STILL, live: true, keepsHeight: true };

const hasModifier = (event: KeyboardEvent) => event.ctrlKey || event.altKey || event.metaKey;

const guards = new WeakMap<Window, ReturnType<typeof createGuard>>();
const livePages = new Set<PageEntry>();
let holds = 0;

function setState(page: PageEntry, state: FramedPageState) {
  page.state = state;
  page.wasEntered &&= state.live;
  if (state.live) livePages.add(page);
  else livePages.delete(page);
  for (const listener of page.listeners) listener();
}

export function holdPagesStill() {
  holds++;
  for (const page of livePages) setState(page, STILL);
  return () => {
    holds--;
  };
}

export function framedPageGuard(view: Window) {
  let guard = guards.get(view);
  if (guard === undefined) {
    guard = createGuard(view);
    guards.set(view, guard);
  }
  return guard;
}

const shownFrame = (page: PageEntry) => [...page.frames].find((frame) => !frame.inert) ?? null;

function focusedElement(document: Document) {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element;
}

function createGuard(view: Window) {
  const { document } = view;
  const typing = typingPlace(view);
  const pages = new Set<PageEntry>();
  const loadingFrames = new Set<Element>();
  let lastFocused: HTMLElement | null = null;
  let pointerIsDown = false;
  let pressedControlsOf: PageEntry | undefined;
  let entering = false;
  let timer: number | undefined;
  let wasAway = false;
  let focusedWhenLeft: Element | null = null;
  let focusedWhileAway: Element | null = null;
  let hadFocus = false;
  let withoutFocusSince: number | undefined;
  let checkedAt = 0;
  let focusedAt = 0;
  let fileWindow: FileWindow | undefined;
  let tookFocusAt = -Infinity;
  let openingClick: { readonly page: PageEntry; readonly at: number } | undefined;
  let siteLacksFocus: number | undefined;
  let pressedSite: { readonly element: HTMLElement; readonly until: number } | undefined;
  let usersMove: "tab" | "other" | null = null;
  let usersMoveEnds: number | undefined;

  const endUsersMove = () => {
    usersMove = null;
  };

  const endUsersMoveSoon = () => {
    view.clearTimeout(usersMoveEnds);
    usersMoveEnds = view.setTimeout(endUsersMove, 0);
  };

  const noteUsersMove = (move: "tab" | "other") => {
    usersMove = move;
    if (move === "other") endUsersMoveSoon();
    else view.clearTimeout(usersMoveEnds);
  };

  const hasFrame = (page: PageEntry, element: Element | null) =>
    page.frames.has(element as HTMLIFrameElement);

  const closeAllBut = (kept: PageEntry | undefined) => {
    for (const page of pages) {
      if (page !== kept && page.state.live) setState(page, pointerIsDown ? LEFT_BY_POINTER : STILL);
    }
  };

  const leaveAllBut = (kept: PageEntry | undefined) => {
    if ([...pages].some((page) => page !== kept && page.state.live)) {
      flushSync(() => closeAllBut(kept));
    }
  };

  const controlledBy = (element: Element | null) =>
    [...pages].find(
      (page) =>
        page.state.live &&
        (page.controls?.contains(element) === true ||
          (element !== null && page.waitingCover === element)),
    );

  const leaveFor = (element: Element | null) => {
    const isTyping = element?.matches(TYPING_PLACE) === true;
    leaveAllBut(
      controlledBy(element) ??
        (isTyping
          ? undefined
          : (pressedControlsOf ?? [...pages].find((page) => page.state.live && !page.wasEntered))),
    );
  };

  const isOutOfReach = (page: PageEntry) =>
    page.state.live && shownFrame(page)?.closest("[inert]") != null;

  const resume = (page: PageEntry) => {
    page.wasEntered = true;
    typing.userIsInFrame();
    if (page.state.waits) flushSync(() => setState(page, { ...page.state, waits: false }));
  };

  const clearTypingCaret = () => {
    const selection = document.getSelection();
    const anchor = selection?.anchorNode;
    const place = anchor?.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;
    if ((place as HTMLElement | null | undefined)?.isContentEditable) selection?.removeAllRanges();
  };

  const makeWait = (page: PageEntry) => {
    if (page.state.waits) return;
    page.wasEntered = false;
    page.takesKeys = false;
    flushSync(() => setState(page, { ...page.state, waits: true }));
    page.waitingCover?.focus({ preventScroll: true });
    clearTypingCaret();
  };

  const check = () => {
    if (entering) return;
    for (const page of pages) if (isOutOfReach(page)) setState(page, STILL);
    const active = document.activeElement;
    if (active === null || !FRAME_TAGS.has(active.tagName)) return;
    const still = [...pages].find((page) => page.still === active)?.still;
    const entered = [...pages].find((page) => hasFrame(page, active));
    if (entered?.state.waits && usersMove !== "tab") {
      return view.queueMicrotask(() => leaveAllBut(undefined));
    }
    if (entered !== undefined) resume(entered);
    leaveAllBut(entered);
    if (!still || still.sandbox.contains("allow-scripts")) return;
    still.blur();
    if (lastFocused?.isConnected) lastFocused.focus({ preventScroll: true });
  };

  const isTouchDevice = () => view.matchMedia("(pointer: coarse)").matches;

  const isAway = (now: number) => {
    if (document.hidden) return true;
    if (document.hasFocus()) {
      hadFocus = true;
      withoutFocusSince = undefined;
      focusedAt = now;
      return false;
    }
    withoutFocusSince ??= now;
    const isAwayAfter = hadFocus ? AWAY_AFTER_MS : NEVER_FOCUSED_AFTER_MS;
    return !isTouchDevice() && now - withoutFocusSince >= isAwayAfter;
  };

  const isLoadingFocused = () =>
    document.activeElement !== null && loadingFrames.has(document.activeElement);

  const regainsFocus = (now: number, isJustClicked: boolean) => {
    const frame = document.activeElement as HTMLIFrameElement;
    entering = true;
    frame.blur();
    const away = isAway(now);
    if (away && isJustClicked) frame.focus({ preventScroll: true });
    entering = false;
    if (away) {
      tookFocusAt = now;
      return false;
    }
    focusFrame(frame);
    return true;
  };

  const mayHaveLeft = (now: number, since: number) =>
    now - since > SURELY_STAYED_WITHIN_MS && !isTouchDevice();

  const wasJustClicked = (page: PageEntry, now: number) =>
    openingClick?.page === page && now - openingClick.at < OPENING_CLICK_COUNTS_FOR_MS;

  const loadingUnwatched = (now: number) =>
    mayHaveLeft(now, checkedAt)
      ? [...pages].find(
          (page) =>
            page.state.live &&
            !wasJustClicked(page, now) &&
            [...page.frames].some(
              (frame) => loadingFrames.has(frame) && frame === document.activeElement,
            ),
        )
      : undefined;

  const noteLook = (now: number) => {
    checkedAt = now;
    if (!mayHaveLeft(now, focusedAt)) isAway(now);
  };

  const leaveWhenAway = () => {
    const now = view.performance.now();
    const unwatched = loadingUnwatched(now);
    if (unwatched !== undefined) {
      checkedAt = now;
      return makeWait(unwatched);
    }
    const lastFocusedAt = focusedAt;
    const hadNoFocus = withoutFocusSince !== undefined;
    const isJustClicked =
      fileWindow === undefined &&
      [...pages].some(
        (page) => hasFrame(page, document.activeElement) && wasJustClicked(page, now),
      );
    const lacksFocus = isAway(now) && !(isLoadingFocused() && regainsFocus(now, isJustClicked));
    const away = lacksFocus && (document.hidden || !isJustClicked);
    const isLate = now - checkedAt > CHECK_IS_LATE_AFTER_MS;
    checkedAt = now;
    if (fileWindow !== undefined) {
      const isDue = fileWindow.isOpen || now < fileWindow.opensBefore;
      if (lacksFocus && isDue) fileWindow.isOpen = true;
      else if (lacksFocus || !isDue || (fileWindow.isOpen && document.hasFocus()))
        fileWindow = undefined;
    }
    if (away) leaveAllBut(fileWindow?.page);
    const unsure = away
      ? fileWindow?.page
      : [...pages].find(
          (page) => isLate && page.state.loaded && hasFrame(page, document.activeElement),
        );
    if (unsure?.state.live) return makeWait(unsure);
    const isFocusBack = hadNoFocus && withoutFocusSince === undefined;
    const entered = [...pages].find((page) => hasFrame(page, document.activeElement));
    if (!isFocusBack || entered === undefined || entered.state.waits) return;
    if (mayHaveLeft(now, lastFocusedAt) && !isJustClicked) makeWait(entered);
    else tellEntered(document.activeElement as HTMLIFrameElement);
  };

  const watch = () => {
    if ([...pages].some((page) => page.state.live)) {
      if (timer !== undefined) return;
      hadFocus = document.hasFocus();
      withoutFocusSince = undefined;
      checkedAt = view.performance.now();
      focusedAt = checkedAt;
      timer = view.setInterval(() => {
        leaveWhenAway();
        check();
      }, FOCUS_CHECK_MS);
    } else {
      view.clearInterval(timer);
      timer = undefined;
      fileWindow = undefined;
    }
  };

  const tellEntered = ({ contentWindow }: HTMLIFrameElement) => {
    if (contentWindow !== null) postMessageFrom(view, contentWindow, PAGE_ENTERED_MESSAGE);
  };

  const focusFrame = (frame: HTMLIFrameElement, isLook = true) => {
    entering = true;
    frame.blur();
    if (isLook) noteLook(view.performance.now());
    frame.focus({ preventScroll: true });
    frame.contentWindow?.focus();
    tellEntered(frame);
    entering = false;
  };

  const enter = (page: PageEntry, clickedAt?: number) => {
    if (holds > 0) return false;
    pressedSite = undefined;
    if (clickedAt !== undefined) isAway(view.performance.now());
    openingClick =
      clickedAt === undefined
        ? undefined
        : { page, at: Math.min(clickedAt, view.performance.now()) };
    leaveAllBut(page);
    if (!page.state.live) flushSync(() => setState(page, LOADING));
    const frame = shownFrame(page);
    resume(page);
    if (frame !== null) focusFrame(frame);
    return true;
  };

  const handFocusOver = (page: PageEntry) => {
    page.handsFocusOver = true;
    entering = true;
    view.queueMicrotask(() => {
      page.handsFocusOver = false;
      entering = false;
      if (!isInLivePage()) leaveAllBut(undefined);
    });
  };

  const isInLivePage = () => [...pages].some((page) => hasFrame(page, document.activeElement));

  const focusSite = (site: HTMLElement) => {
    if (site.ariaHidden === "true") return;
    site.blur();
    site.focus({ preventScroll: true });
  };

  const keepsFocusInSite = () => {
    if (entering || pressedSite === undefined) return false;
    if (document.activeElement !== document.body) return false;
    if (view.performance.now() > pressedSite.until) return false;
    const site = pressedSite.element;
    focusSite(site);
    return document.activeElement === site;
  };

  typing.onDropped(() => {
    if (!isInLivePage()) leaveAllBut(controlledBy(document.activeElement));
  });

  view.addEventListener("blur", () => {
    if (usersMove === "tab" && isInLivePage()) {
      tellEntered(document.activeElement as HTMLIFrameElement);
    }
    endUsersMove();
    focusedWhenLeft = focusedElement(document);
    check();
    view.setTimeout(() => {
      wasAway = !document.hasFocus();
      check();
    }, 0);
  });
  view.addEventListener("focus", () => {
    if (keepsFocusInSite()) return;
    const cameFromPage = [...pages].some((page) => page.state.live && page.wasEntered);
    const focused = focusedElement(document);
    if (wasAway || cameFromPage) noteUsersMove("other");
    if (wasAway && focused !== focusedWhenLeft) focusedWhileAway = focused;
    wasAway = false;
    view.setTimeout(() => {
      focusedWhenLeft = null;
      focusedWhileAway = null;
    }, 0);
    if (!entering && !isInLivePage()) leaveFor(focused);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) leaveWhenAway();
  });
  const focusStartedFrame = (source: MessageEventSource | null) => {
    const frame = document.activeElement as HTMLIFrameElement | null;
    if (frame === null || !loadingFrames.has(frame) || frame.contentWindow !== source) return;
    const now = view.performance.now();
    const unwatched = loadingUnwatched(now);
    if (unwatched !== undefined) return makeWait(unwatched);
    entering = true;
    frame.blur();
    entering = false;
    tookFocusAt = now;
    noteLook(now);
    if (document.hasFocus()) focusFrame(frame);
    else frame.focus({ preventScroll: true });
  };

  view.addEventListener("message", (event) => {
    if (saysPageStarted(event.data)) return focusStartedFrame(event.source);
    if (!asksForFileWindow(event.data)) return;
    const page = [...pages].find(
      ({ state, frames }) =>
        state.live && [...frames].some((frame) => frame.contentWindow === event.source),
    );
    const isUsersMove = document.hasFocus() && view.navigator.userActivation?.isActive !== false;
    if (page !== undefined && isUsersMove) {
      const opensBefore = view.performance.now() + FILE_WINDOW_OPENS_WITHIN_MS;
      fileWindow = { page, opensBefore, isOpen: false };
    }
    event.ports[0]?.postMessage(null);
  });
  view.addEventListener(
    "focusin",
    (event) => {
      if (usersMove !== null) endUsersMoveSoon();
      if (isInLivePage()) return check();
      const target = event.composedPath()[0] as HTMLElement;
      if (!FRAME_TAGS.has(target.tagName)) lastFocused = target;
      leaveFor(target);
    },
    true,
  );
  const pressed = (event: Event) => event.composedPath()[0] as Element;
  document.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted) return;
      if (event.key === "Tab" && !hasModifier(event)) noteUsersMove("tab");
      else endUsersMove();
      if (!isInLivePage()) leaveAllBut(controlledBy(pressed(event)));
    },
    true,
  );

  document.addEventListener("keyup", endUsersMove, true);

  const releaseHeights = () => {
    pointerIsDown = false;
    pressedControlsOf = undefined;
    for (const page of pages) {
      if (page.state === LEFT_BY_POINTER) setState(page, STILL);
    }
  };
  const isAgentsPress = (site: HTMLElement) => {
    const presses = view.__t3PreviewFocus?.presses ?? [];
    if (presses.length === 0) return false;
    try {
      return presses.includes((site as HTMLElementTagNameMap["webview"]).getWebContentsId());
    } catch {
      return true;
    }
  };
  const leaveForSite = (site: HTMLElement) => {
    if (isAgentsPress(site)) return;
    const active = document.activeElement;
    if (active === site || !active?.matches(TYPING_PLACE)) typing.userPressedSite();
    if (pressedSite?.element !== site) pressedSite = undefined;
    const sinceFocusTaken = view.performance.now() - tookFocusAt;
    const mayLackFocus =
      sinceFocusTaken < SITE_REPORTS_PRESS_WITHIN_MS || [...pages].some((page) => page.state.live);
    if (!mayLackFocus) return;
    noteUsersMove("other");
    leaveAllBut(undefined);
    pressedSite = undefined;
    view.clearTimeout(siteLacksFocus);
    siteLacksFocus = view.setTimeout(() => {
      if (document.activeElement?.matches("input, textarea, select")) return;
      if (document.activeElement !== site || document.hasFocus()) focusSite(site);
      pressedSite = { element: site, until: view.performance.now() + SITE_KEEPS_FOCUS_FOR_MS };
    }, SITE_HAS_FOCUS_WITHIN_MS);
  };
  const leaveOnPress = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    view.clearTimeout(siteLacksFocus);
    pressedSite = undefined;
    pointerIsDown = true;
    noteUsersMove("other");
    const isScrollGesture = "pointerType" in event && event.pointerType === "touch";
    if (isScrollGesture) return;
    const element = pressed(event);
    pressedControlsOf = controlledBy(element);
    leaveAllBut(pressedControlsOf ?? [...pages].find((page) => hasFrame(page, element)));
  };
  document.addEventListener(
    "pointerdown",
    (event) => {
      const target = pressed(event);
      if (event.isTrusted) releaseHeights();
      else if (target.tagName === "WEBVIEW") leaveForSite(target as HTMLElement);
      leaveOnPress(event);
    },
    true,
  );
  document.addEventListener("mousedown", leaveOnPress, true);
  for (const type of ["pointerup", "pointercancel", "mouseup"]) {
    document.addEventListener(type, () => view.setTimeout(releaseHeights, 0), true);
  }

  const afterPainting = (callback: () => void) =>
    view.requestAnimationFrame(() => view.requestAnimationFrame(callback));

  const createPage = (openAtOnce: boolean): FramedPage => {
    const isTyping = focusedElement(document)?.matches(TYPING_PLACE) === true;
    const page: PageEntry = {
      state: openAtOnce && holds === 0 && !isTyping ? LOADING : STILL,
      frames: new Set(),
      still: null,
      controls: null,
      waitingCover: null,
      takesKeys: true,
      wasEntered: false,
      handsFocusOver: false,
      listeners: new Set([watch]),
    };
    const goStillWhenScrolledAway = (frame: HTMLIFrameElement) => {
      let seen = false;
      const observer = new (document.defaultView ?? window).IntersectionObserver((entries) => {
        const isShown = entries.at(-1)?.isIntersecting === true;
        if (seen && !isShown && page.state.live) {
          if (page.wasEntered) typing.frameLeftView();
          setState(page, STILL);
        }
        seen = isShown;
      });
      observer.observe(frame);
      return observer;
    };
    return {
      state: () => page.state,
      subscribe: (listener) => {
        page.listeners.add(listener);
        return () => page.listeners.delete(listener);
      },
      enter: (clickedAt) => enter(page, clickedAt),
      isHeld: () => holds > 0,
      register: () => {
        pages.add(page);
        if (page.state.live && holds > 0) setState(page, STILL);
        if (page.state.live) {
          livePages.add(page);
          closeAllBut(page);
        }
        watch();
        return () => {
          pages.delete(page);
          livePages.delete(page);
          watch();
        };
      },
      attach: (frame, isIncoming = false) => {
        page.frames.add(frame);
        loadingFrames.add(frame);
        if (page.handsFocusOver && !isIncoming) {
          openingClick = undefined;
          focusFrame(frame, false);
        }
        const show = () => {
          if (!page.frames.has(frame)) return;
          const now = view.performance.now();
          const unwatched = loadingUnwatched(now);
          noteLook(now);
          if (unwatched === page) makeWait(page);
          if (document.activeElement === frame) {
            tookFocusAt = now;
            focusFrame(frame);
          }
          afterPainting(() => {
            if (!page.frames.has(frame) || !page.state.live || page.state.loaded) return;
            setState(page, { ...page.state, loaded: true });
          });
        };
        let shownBeforeLoad = false;
        const timeout = page.state.loaded
          ? undefined
          : view.setTimeout(() => {
              shownBeforeLoad = true;
              show();
            }, LOAD_TIMEOUT_MS);
        const onLoad = () => {
          view.clearTimeout(timeout);
          if (!shownBeforeLoad) show();
          loadingFrames.delete(frame);
          shownBeforeLoad = false;
        };
        frame.addEventListener("load", onLoad);
        const observer = goStillWhenScrolledAway(frame);
        return () => {
          view.clearTimeout(timeout);
          observer.disconnect();
          frame.removeEventListener("load", onLoad);
          page.frames.delete(frame);
          loadingFrames.delete(frame);
          if (page.state.live && document.activeElement === frame) handFocusOver(page);
        };
      },
      attachStill: (frame) => {
        page.still = frame;
      },
      still: () => page.still,
      attachControls: (controls) => {
        page.controls = controls;
      },
      coverFocused: (cover) => {
        if (cover === focusedWhenLeft) return { byTab: false };
        page.takesKeys = usersMove !== null && cover !== focusedWhileAway;
        return { byTab: usersMove === "tab" };
      },
      takesKeys: () => page.takesKeys,
      attachWaitingCover: (cover) => {
        page.waitingCover = cover;
      },
    };
  };

  return {
    createPage,
    noteUsersMove: () => {
      pressedSite = undefined;
      noteUsersMove("other");
    },
  };
}
