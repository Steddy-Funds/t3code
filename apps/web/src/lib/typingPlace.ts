import { isMacPlatform } from "@t3tools/shared/keybindings";

import { movesFocus } from "./commandFocus";

const ARRIVED_JUST_NOW_MS = 1_000;
const SCROLLED_JUST_NOW_MS = 1_000;
const DROPPED_JUST_NOW_MS = 1_000;
const REPORTED_JUST_NOW_MS = 1_000;
const RELEASE_COUNTS_FOR_MS = 5_000;
const COMMAND_MOVES_FOCUS_WITHIN_MS = 2_000;
const TYPING_KEY = /^(?:.|Enter|Backspace|Delete|Insert|Shift|Dead|Process|Unidentified)$/u;
const EDITING_KEY = /^(?:[asvxyz ]|Enter|Backspace|Delete|Insert)$/i;

const places = new WeakMap<Window, ReturnType<typeof createTypingPlace>>();
let notice: ((isDropping: boolean) => void) | undefined;

export function typingPlace(view: Window) {
  let place = places.get(view);
  if (place === undefined) {
    place = createTypingPlace(view);
    places.set(view, place);
  }
  return place;
}

export function noticeDroppedTyping(show: (isDropping: boolean) => void) {
  notice = show;
  return () => {
    notice = undefined;
  };
}

const runsScripts = (element: Element | null) =>
  element?.tagName === "IFRAME" &&
  (!element.hasAttribute("sandbox") ||
    (element as HTMLIFrameElement).sandbox.contains("allow-scripts"));

function isTyping(event: KeyboardEvent) {
  const { key, ctrlKey, altKey, metaKey } = event;
  if (!TYPING_KEY.test(key)) return false;
  if (event.repeat || event.getModifierState("AltGraph")) return true;
  if (ctrlKey || metaKey) return EDITING_KEY.test(key);
  return !altKey || isMacPlatform(navigator.platform) || EDITING_KEY.test(key);
}

function createTypingPlace(view: Window) {
  const { document } = view;
  const pressedHere = new Set<string>();
  let isInFrame = false;
  let isFrameOutOfView = false;
  let droppedAt = -Infinity;
  let reported: "command" | "Escape" | undefined;
  let reportedAt = -Infinity;
  let commandAt = -Infinity;
  let refusedCaret: (() => void) | undefined;
  let arrivedAt = -Infinity;
  let scrolledAt = -Infinity;
  let whenDropped: (() => void) | undefined;

  const isWithin = (time: number, since: number) => view.performance.now() - since <= time;
  const droppedJustNow = () => isWithin(DROPPED_JUST_NOW_MS, droppedAt);
  const isReported = (within: number) => reported !== undefined && isWithin(within, reportedAt);

  const userIsHere = () => {
    if (droppedAt > -Infinity) notice?.(false);
    isInFrame = false;
    isFrameOutOfView = false;
    droppedAt = -Infinity;
    commandAt = -Infinity;
    reported = undefined;
    refusedCaret = undefined;
  };

  const userIsInFrame = () => {
    isInFrame = true;
    isFrameOutOfView = false;
    commandAt = -Infinity;
  };

  const awaitRelease = (of: "command" | "Escape") => {
    reported = of;
    reportedAt = view.performance.now();
    refusedCaret = undefined;
  };

  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const drop = (event: Event) => {
    if (!event.isTrusted || !isInFrame) return;
    swallow(event);
    if ((event as KeyboardEvent).key === "Shift") return;
    reported = undefined;
    const isNewBurst = !droppedJustNow();
    droppedAt = view.performance.now();
    if (!isNewBurst) return;
    whenDropped?.();
    notice?.(true);
  };

  const isUsersOwn = (event: KeyboardEvent) => {
    if (event.key === "Tab") {
      return (
        !droppedJustNow() &&
        !isReported(REPORTED_JUST_NOW_MS) &&
        document.activeElement !== document.body &&
        document.activeElement?.matches("iframe, webview") === false
      );
    }
    if (!isReported(RELEASE_COUNTS_FOR_MS)) return false;
    if (reported === "Escape") return event.key === "Escape";
    const isModifier = event.key === "Control" || event.key === "Meta";
    return isModifier || event.ctrlKey || event.metaKey;
  };

  const listen = <T extends keyof WindowEventMap>(
    types: ReadonlyArray<T>,
    listener: (event: WindowEventMap[T]) => void,
  ) => {
    for (const type of types)
      view.addEventListener(type, listener, { capture: true, passive: false });
  };

  listen(["keydown"], (event) => {
    if (!event.isTrusted) return;
    if (event.repeat) {
      if (!isInFrame) return;
      if (isReported(REPORTED_JUST_NOW_MS)) reportedAt = view.performance.now();
      if (isTyping(event)) swallow(event);
      return;
    }
    pressedHere.add(event.key);
    if (isTyping(event)) return drop(event);
    const isTab = event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey;
    const mayBeMeantForFrame =
      droppedJustNow() ||
      isReported(REPORTED_JUST_NOW_MS) ||
      isWithin(ARRIVED_JUST_NOW_MS, arrivedAt);
    if (isTab && !mayBeMeantForFrame) userIsHere();
  });
  listen(["keyup"], (event) => {
    const beganElsewhere = !pressedHere.delete(event.key);
    if (!event.isTrusted || !isInFrame || !beganElsewhere || !isUsersOwn(event)) return;
    const place = refusedCaret;
    userIsHere();
    place?.();
  });
  listen(["beforeinput", "cut", "paste"], drop);
  listen(["pointerdown", "mousedown", "click", "drop"], (event) => {
    if (event.isTrusted) userIsHere();
  });
  listen(["focus"], (event) => {
    if (event.target === view) arrivedAt = view.performance.now();
  });
  listen(["focusout"], (event) => {
    if ((event.target as Element).matches("iframe, webview")) arrivedAt = view.performance.now();
  });
  listen(["blur", "focusin"], (event) => {
    if (event.type === "blur" && event.target !== view) return;
    if (event.target === view) pressedHere.clear();
    if (runsScripts(document.activeElement)) return userIsInFrame();
    const isPlace = event.target !== view && !(event.target as Element).matches("iframe, webview");
    if (isInFrame && isPlace && isWithin(COMMAND_MOVES_FOCUS_WITHIN_MS, commandAt)) userIsHere();
  });
  for (const type of ["wheel", "touchmove"]) {
    view.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted) return;
        scrolledAt = view.performance.now();
        if (isFrameOutOfView) userIsHere();
      },
      { capture: true, passive: true },
    );
  }

  const leaveFrame = () => {
    if (document.activeElement?.tagName === "IFRAME") {
      (document.activeElement as HTMLElement).blur();
    }
  };

  const noteCommand = (command: string, event?: Event) => {
    const moves = movesFocus(command);
    if (moves === undefined) return;
    if (event?.isTrusted !== false) {
      if (moves === "always") userIsHere();
      else commandAt = view.performance.now();
      return;
    }
    awaitRelease("command");
    if (moves === "sometimes") return;
    view.queueMicrotask(leaveFrame);
  };
  if (view === window) window.desktopBridge?.onMenuAction?.((action) => noteCommand(action));

  return {
    isInFrame: () => isInFrame,
    userIsHere: () => {
      userIsHere();
      leaveFrame();
    },
    userIsInFrame,
    userPressedSite: () => {
      userIsHere();
      userIsInFrame();
    },
    noteCommand,
    awaitEscape: () => awaitRelease("Escape"),
    frameLeftView: () => {
      isFrameOutOfView = true;
      if (isWithin(SCROLLED_JUST_NOW_MS, scrolledAt)) userIsHere();
    },
    placeCaret: (place: () => void) => {
      if (isInFrame && !isWithin(COMMAND_MOVES_FOCUS_WITHIN_MS, commandAt)) refusedCaret = place;
      else place();
    },
    onDropped: (listener: () => void) => {
      whenDropped = listener;
    },
  };
}
