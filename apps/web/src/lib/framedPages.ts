import { flushSync } from "react-dom";

const FOCUS_CHECK_MS = 150;
const LOAD_TIMEOUT_MS = 3_000;
const SECRET_FIELD = "input[type=password], [data-secret-field]";

export type FramedPagePhase = "still" | "open" | "left" | "hovered";

export interface FramedPageState {
  readonly phase: FramedPagePhase;
  readonly loaded: boolean;
}

export interface FramedPage {
  readonly state: () => FramedPageState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly enter: () => boolean;
  readonly hover: () => void;
  readonly unhover: () => void;
  readonly register: () => () => void;
  readonly attach: (frame: HTMLIFrameElement) => () => void;
  readonly attachStill: (frame: HTMLIFrameElement) => () => void;
}

interface PageEntry {
  state: FramedPageState;
  frame: HTMLIFrameElement | null;
  still: HTMLIFrameElement | null;
  readonly listeners: Set<() => void>;
}

interface FramedPageGuard {
  readonly createPage: (openAtOnce: boolean) => FramedPage;
  readonly holdStill: () => () => void;
}

const STILL: FramedPageState = { phase: "still", loaded: false };
const OPEN: FramedPageState = { phase: "open", loaded: false };
const guards = new WeakMap<Window, FramedPageGuard>();

export function framedPageGuard(view: Window): FramedPageGuard {
  let guard = guards.get(view);
  if (guard === undefined) {
    guard = createGuard(view);
    guards.set(view, guard);
  }
  return guard;
}

function createGuard(view: Window): FramedPageGuard {
  const { document } = view;
  const pages = new Set<PageEntry>();
  let owner: HTMLElement | null = null;
  let restoreOnFocus = false;
  let holds = 0;
  let timer: number | undefined;
  let handingOver = false;

  const handOver = (moveFocus: () => void) => {
    const outer = handingOver;
    handingOver = true;
    moveFocus();
    handingOver = outer;
  };

  const focusFrame = (frame: HTMLIFrameElement) =>
    handOver(() => {
      frame.blur();
      frame.focus({ preventScroll: true });
      frame.contentWindow?.focus();
    });

  const isUserActive = () => view.navigator.userActivation?.isActive ?? true;
  const isSecretField = (element: Element | null) => element?.matches(SECRET_FIELD) === true;
  const mustStayStill = () => holds > 0 || isSecretField(document.activeElement);
  const isFramed = (element: Element | null) =>
    [...pages].some((page) => page.frame === element || page.still === element);

  const setPhase = (page: PageEntry, phase: FramedPagePhase) => {
    if (page.state.phase === phase) return;
    page.state = phase === "still" ? STILL : { phase, loaded: page.state.loaded };
    if (page.frame !== null) page.frame.tabIndex = phase === "open" ? 0 : -1;
    for (const listener of page.listeners) listener();
    watch();
  };

  const watch = () => {
    if ([...pages].some(({ state }) => state.phase !== "still")) {
      timer ??= view.setInterval(check, FOCUS_CHECK_MS);
    } else {
      view.clearInterval(timer);
      timer = undefined;
    }
  };

  const leaveAllBut = (entered: PageEntry | null) => {
    for (const page of pages) {
      if (page !== entered && page.state.phase !== "still") setPhase(page, "left");
    }
  };

  const unhover = (page: PageEntry) => {
    if (page.state.phase === "hovered") setPhase(page, "left");
  };

  const markOpen = (page: PageEntry) => {
    leaveAllBut(page);
    setPhase(page, "open");
    owner = page.frame;
  };

  const closeAll = () => {
    for (const page of pages) setPhase(page, "still");
  };

  const enter = (page: PageEntry) => {
    if (holds > 0) return false;
    flushSync(() => markOpen(page));
    if (page.frame !== null) {
      owner = page.frame;
      focusFrame(page.frame);
    }
    return true;
  };

  const restoreFocus = () => {
    restoreOnFocus = false;
    if (owner === null || !owner.isConnected) return;
    const page = [...pages].find((candidate) => candidate.frame === owner);
    if (page?.frame) focusFrame(page.frame);
    else owner.focus({ preventScroll: true });
  };

  const regainWindowFocus = () => {
    if (document.hasFocus() || document.activeElement !== owner) return;
    view.focus();
    restoreFocus();
  };

  const takeOut = (page: PageEntry) => {
    const inFront = document.hasFocus();
    flushSync(() => setPhase(page, "still"));
    if (inFront) {
      restoreFocus();
      view.setTimeout(regainWindowFocus, 0);
    } else restoreOnFocus = true;
  };

  function check() {
    if (handingOver) return;
    const active = document.activeElement;
    const page = [...pages].find(({ frame, still }) => frame === active || still === active);
    if (page === undefined) {
      if (active?.tagName === "IFRAME") leaveAllBut(null);
      return;
    }
    const { phase } = page.state;
    if (page.still === active) enter(page);
    else if (phase === "still") return;
    else if (phase === "open" || (phase === "hovered" && isUserActive())) markOpen(page);
    else takeOut(page);
  }

  view.addEventListener("blur", () => {
    check();
    view.setTimeout(check, 0);
  });
  view.addEventListener("focus", () => {
    if (handingOver) return;
    if (isFramed(document.activeElement)) return check();
    leaveAllBut(null);
    if (restoreOnFocus) restoreFocus();
    else if (document.activeElement === document.body) owner = null;
  });
  document.addEventListener("focusin", (event) => {
    const target = event.composedPath()[0] as HTMLElement;
    if (isFramed(target)) return check();
    if (!target.isConnected) return;
    owner = target;
    restoreOnFocus = false;
    leaveAllBut(null);
    if (isSecretField(target)) closeAll();
  });
  document.addEventListener("focusout", () => {
    view.setTimeout(() => {
      if (document.activeElement === document.body && document.hasFocus()) owner = null;
    }, 0);
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.isTrusted && !isFramed(document.activeElement)) leaveAllBut(null);
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    () => {
      for (const page of pages) unhover(page);
    },
    true,
  );

  const createPage = (openAtOnce: boolean): FramedPage => {
    const page: PageEntry = {
      state: openAtOnce && !mustStayStill() ? OPEN : STILL,
      frame: null,
      still: null,
      listeners: new Set(),
    };
    return {
      state: () => page.state,
      subscribe: (listener) => {
        page.listeners.add(listener);
        return () => page.listeners.delete(listener);
      },
      enter: () => enter(page),
      hover: () => {
        const usable = !isUserActive() && document.activeElement?.tagName !== "IFRAME";
        if (page.state.phase === "left" && usable) setPhase(page, "hovered");
      },
      unhover: () => unhover(page),
      register: () => {
        pages.add(page);
        if (page.state.phase === "open") leaveAllBut(page);
        watch();
        return () => {
          pages.delete(page);
          watch();
        };
      },
      attach: (frame) => {
        page.frame = frame;
        frame.tabIndex = page.state.phase === "open" ? 0 : -1;
        const focus = frame.focus.bind(frame);
        frame.focus = (options) => {
          if (mustStayStill()) return;
          markOpen(page);
          handOver(() => focus(options));
        };
        const show = () => {
          if (page.frame !== frame) return;
          if (page.state.phase === "open" && document.activeElement === frame) focusFrame(frame);
          if (page.state.loaded) return;
          page.state = { ...page.state, loaded: true };
          for (const listener of page.listeners) listener();
        };
        let shownBeforeLoad = false;
        const timeout = view.setTimeout(() => {
          shownBeforeLoad = true;
          show();
        }, LOAD_TIMEOUT_MS);
        const onLoad = () => {
          view.clearTimeout(timeout);
          if (!shownBeforeLoad) show();
          shownBeforeLoad = false;
        };
        frame.addEventListener("load", onLoad);
        return () => {
          view.clearTimeout(timeout);
          frame.removeEventListener("load", onLoad);
          if (page.frame === frame) page.frame = null;
        };
      },
      attachStill: (frame) => {
        page.still = frame;
        return () => {
          if (page.still === frame) page.still = null;
        };
      },
    };
  };

  return {
    createPage,
    holdStill: () => {
      holds++;
      closeAll();
      return () => {
        holds--;
      };
    },
  };
}
