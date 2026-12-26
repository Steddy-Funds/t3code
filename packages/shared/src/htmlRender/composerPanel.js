import {
  COMPOSER_FILL_LIMIT_METHOD,
  HTML_RENDER_MAX_COMPOSER_FILL_CHARS,
  isComposerFillAllowed,
} from "./composerFill.ts";
import { COMPOSER_FILL_METHOD } from "./protocol.ts";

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
      } catch {
        // Ignore non-configurable host properties.
      }
    }
  }
}

function installComposerPanelFill() {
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
  const post = (text) => {
    if (typeof text !== "string") return false;
    if (navigator.userActivation && !navigator.userActivation.isActive) return false;
    const allowed = isComposerFillAllowed(text, maxFillChars);
    const message = {
      jsonrpc: "2.0",
      method: COMPOSER_FILL_METHOD,
      params: { text },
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
  installComposerPanelFill();
}
