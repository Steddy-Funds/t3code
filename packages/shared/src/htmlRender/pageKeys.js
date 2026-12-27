import { PAGE_ENTERED_METHOD, PAGE_STARTED_METHOD } from "./protocol.ts";

const FOCUS_SETTLES_MS = 50;
const FOCUS_SETTLES_AT_MOST_MS = 200;
const RUN_CHECK_MS = 250;
const HUNG_AFTER_MS = 1_000;
const HANG_SETTLES_MS = 200;
const TYPING_EVENTS = [
  "keydown",
  "keypress",
  "keyup",
  "beforeinput",
  "input",
  "cut",
  "paste",
  "compositionstart",
  "compositionupdate",
  "compositionend",
];

export function takeKeysOnceEntered() {
  const host = window.parent;
  const { preventDefault, stopImmediatePropagation } = Event.prototype;
  let isLeft = false;
  let ranAt;
  let hangSettlesAt = 0;
  const enter = () => {
    isLeft = false;
  };

  const hungJustNow = () => {
    if (ranAt === undefined) return false;
    const now = performance.now();
    if (now - ranAt > HUNG_AFTER_MS) hangSettlesAt = now + HANG_SETTLES_MS;
    ranAt = now;
    return now < hangSettlesAt;
  };
  const watchForHangs = () => {
    ranAt = performance.now();
    setInterval(hungJustNow, RUN_CHECK_MS);
  };
  window.addEventListener("load", () => setTimeout(watchForHangs));

  window.addEventListener("blur", () => {
    isLeft = true;
    if (hungJustNow()) return;
    const leftAt = performance.now();
    const settle = () => {
      if (performance.now() - leftAt >= FOCUS_SETTLES_AT_MOST_MS) return;
      if (document.hasFocus()) enter();
      else setTimeout(settle, FOCUS_SETTLES_MS);
    };
    setTimeout(settle, FOCUS_SETTLES_MS);
  });
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isTrusted) return;
      enter();
      hungJustNow();
      hangSettlesAt = 0;
    },
    true,
  );
  window.addEventListener("message", ({ source, data }) => {
    if (source === host && data?.jsonrpc === "2.0" && data.method === PAGE_ENTERED_METHOD) enter();
  });
  const isTyping = (event) => event.type !== "input" || event instanceof InputEvent;
  for (const type of TYPING_EVENTS) {
    window.addEventListener(
      type,
      (event) => {
        if (!event.isTrusted || !isTyping(event) || !(hungJustNow() || isLeft)) return;
        preventDefault.call(event);
        stopImmediatePropagation.call(event);
      },
      true,
    );
  }
  host.postMessage({ jsonrpc: "2.0", method: PAGE_STARTED_METHOD }, "*");
}
