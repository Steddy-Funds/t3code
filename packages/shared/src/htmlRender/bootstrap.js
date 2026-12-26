import { isComposerFillAllowed } from "./composerFill.ts";
import { listenForImages } from "./openImage.js";
import { containedScrollIntoView } from "./scrollIntoView.js";
import { listenForShortcuts } from "./shortcuts.js";
import {
  COMPOSER_FILL_LIMIT_METHOD,
  COMPOSER_FILL_METHOD,
  COMPOSER_PANEL_FRAGMENT_KEY,
  COMMENT_PART_METHOD,
  COMMENT_PART_FRAGMENT_KEY,
  COMMENT_PART_LIMIT,
  COMMENT_QUOTE_LIMIT,
  CONTAIN_SCROLL_FRAGMENT_KEY,
  HOST_CONTEXT_CHANGED_METHOD,
  HTML_RENDER_MAX_COMPOSER_FILL_CHARS,
  OPEN_LINK_METHOD,
  SIZE_CHANGED_METHOD,
  THEME_FRAGMENT_KEY,
} from "./protocol.ts";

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

function applyTheme(sheet, theme) {
  if (!theme?.variables || typeof theme.variables !== "object") return;
  const scheme = theme.appearance === "light" ? "light" : "dark";
  let css = `:root{color-scheme:${scheme};`;
  for (const [name, value] of Object.entries(theme.variables)) {
    if (/^--[a-z0-9-]+$/.test(name))
      css += name + ":" + String(value).replace(/[;{}<>]/g, "") + ";";
  }
  sheet.textContent = css + "}";
}

function installTheme(sheet) {
  // Apply the theme before first paint and strip the fragment before page routing starts.
  const match = new RegExp(`[#&]${THEME_FRAGMENT_KEY}=([^&]*)`).exec(location.hash);
  if (match) {
    try {
      applyTheme(sheet, JSON.parse(decodeURIComponent(match[1])));
      history.replaceState(history.state, "", location.pathname + location.search);
    } catch {
      // A malformed fragment or a sandbox that blocks replaceState must not disable the bridge.
    }
  }
  window.addEventListener("message", ({ data }) => {
    if (
      data?.jsonrpc === "2.0" &&
      data.method === HOST_CONTEXT_CHANGED_METHOD &&
      data.params?.styles
    ) {
      applyTheme(sheet, { appearance: data.params.theme, variables: data.params.styles.variables });
    }
  });
}

function listenForLinks(commentParts) {
  let nextId = 0;
  document.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted) return;
      const link = event.composedPath().find((node) => node.matches?.("a[href]"));
      if (!link || (commentParts && link.getAttribute("data-comment")?.trim())) return;
      let url;
      try {
        url = new URL(link.getAttribute("href"), document.baseURI);
      } catch {
        return;
      }
      if (!/^https?:$/.test(url.protocol) || url.href.split("#")[0] === location.href.split("#")[0])
        return;
      if (window.parent === window) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        return;
      }
      event.preventDefault();
      window.parent.postMessage(
        {
          jsonrpc: "2.0",
          id: "t3-link-" + ++nextId,
          method: OPEN_LINK_METHOD,
          params: { url: url.href, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
        },
        "*",
      );
    },
    true,
  );
}

function reportHeight() {
  let lastHeight;
  function measure() {
    const root = document.documentElement;
    const height = Math.ceil(
      root.scrollHeight > root.clientHeight
        ? root.scrollHeight
        : root.getBoundingClientRect().height,
    );
    if (height === lastHeight) return;
    lastHeight = height;
    window.parent.postMessage(
      { jsonrpc: "2.0", method: SIZE_CHANGED_METHOD, params: { height } },
      "*",
    );
  }

  const observer = window.ResizeObserver && new ResizeObserver(measure);
  observer?.observe(document.documentElement);
  document.addEventListener("DOMContentLoaded", () => {
    if (document.body) observer?.observe(document.body);
    measure();
  });
  window.addEventListener("load", measure);
}

function installComposerFill() {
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
  if (window.parent === window && typeof window.ReactNativeWebView?.postMessage === "function") {
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (
        data?.jsonrpc === "2.0" &&
        data.method === COMPOSER_FILL_METHOD &&
        typeof data.params?.text === "string"
      ) {
        post(data.params.text);
      }
    });
  }
}

function listenForCommentParts() {
  document.documentElement.setAttribute("data-t3-comment-parts", "");
  document.addEventListener("DOMContentLoaded", () => {
    for (const part of document.querySelectorAll("[data-comment]:not([tabindex])")) {
      if (part.tabIndex < 0) part.tabIndex = 0;
    }
  });
  const post = (event, element) => {
    if (navigator.userActivation?.isActive === false) return;
    const part = element
      .getAttribute("data-comment")
      .trim()
      .slice(0, 2 * COMMENT_PART_LIMIT);
    if (!part) return;
    const quote = (element.innerText ?? element.getAttribute("alt") ?? element.textContent ?? "")
      .trim()
      .slice(0, 2 * COMMENT_QUOTE_LIMIT);
    event.preventDefault();
    window.parent.postMessage(
      { jsonrpc: "2.0", method: COMMENT_PART_METHOD, params: { part, quote } },
      "*",
    );
  };
  const controls = "a[href],button,input,select,textarea,label,summary";
  document.addEventListener("click", (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    const target = event.composedPath()[0];
    const element = target?.closest?.("[data-comment]");
    if (!element) return;
    const control = target.closest(controls);
    if (control && control !== element && element.contains(control)) return;
    post(event, element);
  });
  document.addEventListener("keydown", (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.repeat) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.composedPath()[0];
    if (target?.matches?.("[data-comment]") && !target.matches(controls)) post(event, target);
  });
}

const sheet = document.getElementById("t3-theme");
if (sheet) {
  const isComposerPanel =
    new RegExp(`[#&]${COMPOSER_PANEL_FRAGMENT_KEY}(?:&|$)`).test(location.hash) ||
    Array.from(document.querySelectorAll("meta[http-equiv]")).some((meta) =>
      meta.getAttribute("content")?.includes("webrtc"),
    );
  if (isComposerPanel) disableWebRtc();
  const containScroll = new RegExp(`[#&]${CONTAIN_SCROLL_FRAGMENT_KEY}(?:&|$)`).test(location.hash);
  const commentParts = new RegExp(`[#&]${COMMENT_PART_FRAGMENT_KEY}(?:&|$)`).test(location.hash);
  installTheme(sheet);
  installComposerFill();
  if (commentParts && window.parent !== window) listenForCommentParts();
  listenForLinks(commentParts && window.parent !== window);
  document.addEventListener(
    "click",
    (event) => {
      const control = event
        .composedPath()[0]
        ?.closest?.("label,a[href],button,input,select,textarea");
      if (
        event.isTrusted &&
        control?.tagName === "LABEL" &&
        control.control &&
        document.activeElement !== control.control
      ) {
        control.control.focus({ preventScroll: true });
      }
    },
    true,
  );
  if (window.parent !== window) {
    if (containScroll) Element.prototype.scrollIntoView = containedScrollIntoView;
    reportHeight();
    listenForImages((message) => window.parent.postMessage(message, "*"));
    listenForShortcuts();
  }
}
