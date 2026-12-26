import {
  COMPOSER_FILL_LIMIT_METHOD,
  HTML_RENDER_MAX_COMPOSER_FILL_CHARS,
  HTML_RENDER_MAX_COMPOSER_PANEL_STATE_CHARS,
  isComposerFillAllowed,
} from "./composerFill.ts";
import { pagePress } from "./pagePress.ts";
import { COMPOSER_FILL_METHOD, COMPOSER_PANEL_OPENING_CLICK_METHOD } from "./protocol.ts";

const SAME_PLACE_WITHIN_MS = 500;
const OPENING_FILL_WITHIN_MS = 1_000;
const { closestAcross, elementAt, isDisabled, pressedPlace } = pagePress();
const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";

function disableWebRtc() {
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
    "RTCDataChannel",
    "RTCSessionDescription",
    "RTCIceCandidate",
  ]) {
    if (!(name in window)) continue;
    try {
      Object.defineProperty(window, name, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {
      try {
        delete window[name];
      } catch {}
    }
  }
}

function clickElement(target, clientX, clientY) {
  const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX, clientY };
  const pointer = { ...at, isPrimary: true, pointerType: "mouse", detail: 1 };
  target.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, detail: 0, buttons: 1 }));
  target.dispatchEvent(new MouseEvent("mousedown", { ...at, detail: 1, buttons: 1 }));
  closestAcross(target, FOCUSABLE)?.focus({ preventScroll: true });
  target.dispatchEvent(new PointerEvent("pointerup", { ...pointer, detail: 0 }));
  target.dispatchEvent(new MouseEvent("mouseup", { ...at, detail: 1 }));
  target.dispatchEvent(new PointerEvent("click", pointer));
}

function installOpeningClick(hasPicks) {
  let mayFill = false;
  let pressedByUser = false;
  const clickSamePlace = ({ x, y, place, placeApartFromPicks }) => {
    const clientX = x - window.scrollX;
    const clientY = y - window.scrollY;
    const target = elementAt(document, clientX, clientY);
    if (target === null || isDisabled(target)) return false;
    const now = pressedPlace(document, target);
    const isTheSame = hasPicks
      ? now.placeApartFromPicks === placeApartFromPicks
      : now.place === place;
    if (!isTheSame) return false;
    if (closestAcross(target, "a[href]")) return true;
    mayFill = true;
    setTimeout(() => {
      mayFill = false;
    }, OPENING_FILL_WITHIN_MS);
    clickElement(target, clientX, clientY);
    return true;
  };
  const listener = ({ source, data }) => {
    if (source !== window.parent || data?.method !== COMPOSER_PANEL_OPENING_CLICK_METHOD) return;
    window.removeEventListener("message", listener);
    window.scrollTo(0, data.params.scrollTop);
    const lastTry = performance.now() + SAME_PLACE_WITHIN_MS;
    const clickOnceTheSame = () => {
      if (pressedByUser) return;
      if (!clickSamePlace(data.params) && performance.now() < lastTry) {
        requestAnimationFrame(clickOnceTheSame);
      }
    };
    clickOnceTheSame();
    source.postMessage({ jsonrpc: "2.0", method: COMPOSER_PANEL_OPENING_CLICK_METHOD }, "*");
  };
  if (window.parent !== window) {
    window.addEventListener("message", listener);
    const noteUsersPress = ({ isTrusted }) => {
      if (isTrusted) pressedByUser = true;
    };
    window.addEventListener("pointerdown", noteUsersPress, { capture: true });
  }
  return () => {
    const allowed = mayFill;
    mayFill = false;
    return allowed;
  };
}

function installPanelState() {
  const kept = window.name;
  window.name = "";
  try {
    window.t3State = JSON.parse(kept);
    return true;
  } catch {
    return false;
  }
}

function keptState(state) {
  try {
    const kept = JSON.stringify(state ?? undefined);
    return kept?.length <= HTML_RENDER_MAX_COMPOSER_PANEL_STATE_CHARS ? kept : undefined;
  } catch {
    return undefined;
  }
}

function installComposerPanelFill(takeOpeningFill) {
  let maxFillChars = HTML_RENDER_MAX_COMPOSER_FILL_CHARS;
  if (window.parent !== window) {
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (
        data?.jsonrpc === "2.0" &&
        data.method === COMPOSER_FILL_LIMIT_METHOD &&
        typeof data.params?.maxChars === "number" &&
        Number.isFinite(data.params.maxChars) &&
        data.params.maxChars >= 0
      ) {
        maxFillChars = Math.min(
          HTML_RENDER_MAX_COMPOSER_FILL_CHARS,
          Math.floor(data.params.maxChars),
        );
      }
    });
  }
  const post = (text, state) => {
    if (typeof text !== "string") return false;
    if (navigator.userActivation && !navigator.userActivation.isActive && !takeOpeningFill()) {
      return false;
    }
    const allowed = isComposerFillAllowed(text, maxFillChars);
    const message = {
      jsonrpc: "2.0",
      method: COMPOSER_FILL_METHOD,
      params: { text, state: keptState(state) },
    };
    if (window.parent !== window) {
      window.parent.postMessage(message, "*");
      return allowed;
    }
    if (typeof window.ReactNativeWebView?.postMessage === "function") {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
      window.ReactNativeWebView.postMessage(JSON.stringify(message));
      return allowed;
    }
    return false;
  };
  window.t3Fill = post;
}

if (document.getElementById("t3-theme")) {
  disableWebRtc();
  installComposerPanelFill(installOpeningClick(installPanelState()));
}
